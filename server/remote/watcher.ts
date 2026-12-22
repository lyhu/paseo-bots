import { foldText } from "../../shared/activity";
import { DISPATCH_LABEL, ORIGIN_LABEL, isActiveDispatch, type Activity, type Dispatch } from "../../shared/projects";
import { readChatReply } from "../chat-inspection";
import type { BotsHost } from "../host";
import type { PaseoApi } from "../paseo";
import { classifyRemoteError, type RemoteHosts } from "./hosts";
import { canRecoverLost, nextState, recoverLost, reportable, withReport, type AgentView, type Observation } from "./states";
import type { DispatchStore } from "./stores";

// Keeps the dispatch ledger in step with the hosts and tells the bot chat what
// happened. Two signals only (spike E3: cross-host subscribe delivers nothing):
// one waitForFinish loop per running dispatch, and a reconcile pass every 20 s
// that reads each agent by id or dispatch label. Reports go to the bot
// chat with activeTurnBehavior "queue" and a deterministic message id, so a
// busy chat isn't interrupted and a replay is never a second message (E4).

export interface WatcherDeps {
  host: Pick<BotsHost, "requirePaseo" | "onAttach" | "paseo">;
  hosts: RemoteHosts;
  dispatches: DispatchStore;
  /** Records project activity (memory, daily log) for finished dispatches. */
  record(entries: Omit<Activity, "id">[]): Promise<void>;
}

export interface WatcherOptions {
  reconcileMs?: number;
  waitMs?: number;
  offlineReportMs?: number;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function lastReply(api: PaseoApi, agentId: string): Promise<string | null> {
  const { text } = await readChatReply(api, agentId, { limit: 60 });
  return text.trim() ? text : null;
}

// Paseo may signal lost connectivity as a returned error instead of a rejected wait.
export async function waitForTurn(api: PaseoApi, agentId: string, waitMs: number): Promise<Extract<Observation, { kind: "finished" }> | null> {
  const result = await api.agents.ref(agentId).waitForFinish(waitMs);
  if (result.status === "timeout") return null;
  const finalStatus = (result.final as AgentView | null)?.status;
  if (result.status === "error" && result.error && finalStatus !== "error" && ["host_offline", "local_disconnected", "transport", "outcome_unknown"].includes(classifyRemoteError(new Error(result.error)))) throw new Error(result.error);
  const reply = result.status === "idle" ? result.lastMessage ?? (await lastReply(api, agentId).catch(() => null)) : null;
  return { kind: "finished", status: result.status, reply, error: result.error, agent: (result.final as AgentView | null) ?? null };
}

export class RemoteWatcher {
  private readonly steering = new Map<string, Promise<void>>();
  private readonly loops = new Map<string, Promise<void>>();
  /** Dispatches whose create call is still in flight in this process: their tool call owns them. */
  private readonly creating = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private detach: (() => void) | null = null;
  private stopped = false;
  private nextLostScan = 0;
  private ticking: Promise<void> | null = null;
  private readonly reconcileMs: number;
  private readonly waitMs: number;
  private readonly offlineReportMs: number;

  constructor(private readonly deps: WatcherDeps, options: WatcherOptions = {}) {
    this.reconcileMs = options.reconcileMs ?? 20_000;
    this.waitMs = options.waitMs ?? 10 * 60_000;
    this.offlineReportMs = options.offlineReportMs ?? 60_000;
  }

  start(): void {
    this.stopped = false;
    this.timer = setInterval(() => void this.tick(), this.reconcileMs);
    this.timer.unref?.();
    // A new API (fallback → borrowed) restarts the loops on the new connection.
    this.detach = this.deps.host.onAttach(() => {
      const kick = setTimeout(() => void this.resume(), 500);
      kick.unref?.();
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.detach?.();
    this.detach = null;
  }

  /** Starts loops for every running dispatch, then reconciles once. */
  async resume(): Promise<void> {
    if (this.stopped || !this.deps.host.paseo) return;
    for (const row of await this.deps.dispatches.all()) if (row.agentId && ["dispatched", "running"].includes(row.state)) this.track(row.id);
    await this.tick();
  }

  /** Watches one dispatch until its turn finishes. One loop per dispatch. */
  track(id: string): void {
    if (this.stopped || this.creating.has(id) || this.loops.has(id)) return;
    const run = this.loop(id).catch((error: unknown) => console.error(`paseo-bots: watching dispatch ${id} failed`, error)).finally(() => this.loops.delete(id));
    this.loops.set(id, run);
  }

  get watching(): number {
    return this.loops.size;
  }

  /** Marks a create call in flight, so a reconcile pass doesn't count the not-yet-created agent as missing. */
  beginCreate(id: string): void {
    this.creating.add(id);
  }

  endCreate(id: string): void {
    this.creating.delete(id);
  }

  /** Serialize stop and send for one dispatch without holding the ledger lock across network I/O. */
  async steer(id: string, action: () => Promise<Dispatch>): Promise<Dispatch> {
    const previous = this.steering.get(id);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    this.steering.set(id, gate);
    try {
      await previous;
      return await action();
    } finally {
      if (this.steering.get(id) === gate) this.steering.delete(id);
      release();
    }
  }

  private async loop(id: string): Promise<void> {
    for (let round = 0; !this.stopped; round++) {
      await this.steering.get(id);
      const row = await this.deps.dispatches.get(id);
      if (!row?.agentId) return;
      if (!row.wake && !["dispatched", "running"].includes(row.state)) return;
      const agentId = row.agentId;
      let observation: Observation | null;
      try {
        observation = await this.deps.hosts.use(row.serverId, async (api): Promise<Observation | null> => {
          if (row.wake) {
            const agent = (await api.agents.ref(agentId).refresh())?.agent as AgentView | undefined;
            if (!agent) return { kind: "missing" };
            const reply = agent.status === "idle" ? await lastReply(api, agentId).catch(() => null) : null;
            return { kind: "snapshot", agent, reply };
          }
          return waitForTurn(api, agentId, this.waitMs);
        }, { checkOnline: false });
      } catch (error) {
        const kind = classifyRemoteError(error);
        if (kind === "host_offline") await this.apply(id, { kind: "host_offline", reason: message(error) });
        // Our own connection closing changes nothing; the next attach resumes the loops (K9).
        return;
      }
      if (!observation) continue;
      const updated = await this.apply(id, observation, { followUps: row.followUps });
      if (updated?.wake) return; // No new turn yet. Let periodic reconciliation retry.
    }
  }

  /** Applies an observation to a row, queues a report when it matters, records activity, and delivers. */
  async apply(id: string, observation: Observation, options: { inline?: boolean; followUps?: number } = {}): Promise<Dispatch | null> {
    let before: Dispatch | null = null;
    const now = new Date().toISOString();
    const after = await this.deps.dispatches.patch(id, (row) => {
      if (this.steering.has(id) || (options.followUps !== undefined && row.followUps !== options.followUps)) return null;
      // A crash after reserving a slot can leave the previous turn as the only result.
      if (row.wake && observation.kind === "finished") return null;
      if (row.wake && observation.kind === "snapshot") {
        const { agent } = observation;
        const advanced = agent.lastUserMessageAt && agent.lastUserMessageAt !== row.wake.lastUserMessageAt;
        const newlyFailed = row.wake.previous === "done" && agent.status === "error";
        if (!advanced && !newlyFailed && !agent.pendingPermissions?.length && !agent.archivedAt && agent.status !== "closed" && agent.status !== "running" && agent.status !== "initializing") {
          // Only an online, unchanged snapshot can expire a send without an acknowledgement.
          if (row.wake.confirmed || Date.now() - Date.parse(row.updatedAt) < 10 * 60_000) {
            if (row.state !== "host_offline" && !row.misses) return null;
            return { ...row, state: "unknown", stateReason: null, misses: 0, offlineSince: null, offlineNotified: false };
          }
          return { ...row, state: row.wake.previous, wake: undefined, stateReason: "Follow-up unconfirmed. Check the host before retrying." };
        }
        row = { ...row, wake: undefined };
      }
      before = row;
      let next = nextState(row, observation, now);
      if (next === row) return null;
      if (next.state === "lost" && next.wake) next = { ...next, wake: undefined };
      if (reportable(row, next)) next = withReport(next, "state", now, options.inline === true);
      return next;
    }, now);
    if (!after || !before) return after;
    const previous: Dispatch = before;
    if (after.purpose !== "bootstrap" && reportable(previous, after) && after.state !== "needs_input") {
      await this.deps.record([{
        botId: after.botId,
        linkId: after.linkId,
        serverId: after.serverId,
        hostLabel: after.hostLabel,
        projectName: after.projectName,
        env: after.env,
        kind: "dispatch_finished",
        workspaceId: after.workspaceId,
        workspaceName: after.workspaceName || null,
        agentId: after.agentId,
        source: "bot",
        title: `"${foldText(after.title, 80)}" ${after.state}${after.state === "done" && after.turns > 1 ? ` (turn ${after.turns})` : ""}`,
        summary: foldText(after.state === "done" ? after.lastReply ?? "" : after.stateReason ?? "", 500),
        at: now,
      }]).catch((error: unknown) => console.error("paseo-bots: couldn't record dispatch activity", error));
    }
    if (["dispatched", "running"].includes(after.state)) this.track(id);
    await this.deliver(after);
    return after;
  }

  /** Sends the row's unsent reports to its bot chat; a gone or archived chat orphans them. */
  async deliver(row: Dispatch): Promise<void> {
    const unsent = row.notices.filter((notice) => !notice.sent && !notice.orphaned);
    if (unsent.length === 0) return;
    const paseo = this.deps.host.paseo;
    if (!paseo) return;
    const chat = await paseo.agents.ref(row.chatId).refresh().catch(() => undefined);
    if (chat === undefined) return; // unreachable now; the next pass retries
    const orphaned = chat === null || Boolean(chat.agent.archivedAt);
    const delivered = new Set<string>();
    if (!orphaned) {
      for (const notice of unsent) {
        try {
          await paseo.agents.ref(row.chatId).send(notice.text, { activeTurnBehavior: "queue", messageId: notice.messageId });
          delivered.add(notice.messageId);
        } catch (error) {
          // The same id was already accepted: the report is there.
          if (classifyRemoteError(error) === "key_conflict") delivered.add(notice.messageId);
          else { console.error(`paseo-bots: couldn't deliver a report for ${row.id}`, error); break; }
        }
      }
    }
    await this.deps.dispatches.patch(row.id, (current) => ({
      ...current,
      notices: current.notices.map((notice) => (delivered.has(notice.messageId) ? { ...notice, sent: true } : orphaned && !notice.sent ? { ...notice, orphaned: true } : notice)),
    }), new Date().toISOString());
  }

  /** One reconcile pass; concurrent calls share it. */
  tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    this.ticking = this.reconcile().catch((error: unknown) => {
      if (classifyRemoteError(error) !== "local_disconnected") console.error("paseo-bots: dispatch reconcile failed", error);
    }).finally(() => { this.ticking = null; });
    return this.ticking;
  }

  private async reconcile(): Promise<void> {
    if (this.stopped || !this.deps.host.paseo) return;
    const rows = await this.deps.dispatches.all();
    // A timed-out create has no live promise after restart. Probe its label once a
    // minute for a day after the lost report, without occupying a concurrency slot.
    const now = Date.now();
    const scanLost = now >= this.nextLostScan;
    const watched = rows.filter((row) => isActiveDispatch(row.state) || (scanLost && canRecoverLost(row, now)));
    if (watched.some((row) => row.state === "lost")) this.nextLostScan = now + 60_000;
    if (watched.length > 0) {
      const entries = await this.deps.hosts.list();
      const self = await this.deps.hosts.selfServerId();
      const servers = new Map<string, Dispatch[]>();
      for (const row of watched) servers.set(row.serverId, [...(servers.get(row.serverId) ?? []), row]);
      for (const [serverId, group] of servers) {
        const entry = entries.find((candidate) => candidate.serverId === serverId);
        if (!entry || entry.status !== "online") {
          const reason = entry ? `Host ${entry.label} is ${entry.status}${entry.error ? ` (${entry.error})` : ""}.` : `Host ${serverId} isn't registered any more.`;
          for (const row of group) await this.offline(row.id, reason);
          continue;
        }
        await this.reconcileHost(serverId, self, group);
      }
    }
    // Reports that couldn't be delivered earlier.
    for (const row of await this.deps.dispatches.all()) if (row.notices.some((notice) => !notice.sent && !notice.orphaned)) await this.deliver(row);
  }

  private async offline(id: string, reason: string): Promise<void> {
    const row = await this.apply(id, { kind: "host_offline", reason });
    if (!row || row.state !== "host_offline" || row.offlineNotified || !row.offlineSince) return;
    if (Date.now() - Date.parse(row.offlineSince) < this.offlineReportMs) return;
    const now = new Date().toISOString();
    const saved = await this.deps.dispatches.patch(id, (current) => (current.state === "host_offline" && !current.offlineNotified ? withReport({ ...current, offlineNotified: true }, "offline", now) : null), now);
    if (saved) await this.deliver(saved);
  }

  private async reconcileHost(serverId: string, self: string, group: Dispatch[]): Promise<void> {
    for (const row of group) {
      // A dispatch still being created belongs to its tool call (in this process, however slow the
      // host is; after a restart, for a minute), and a watched one to its loop: a snapshot read
      // before its turn ended would be stale.
      if (this.creating.has(row.id)) continue;
      if (row.state === "pending" && Date.now() - Date.parse(row.createdAt) < 60_000) continue;
      if (this.loops.has(row.id)) continue;
      try {
        await this.deps.hosts.use(serverId, async (api) => {
          // An uncertain create may be older than the first page of the host's agents.
          const agent = row.agentId
            ? (await api.agents.ref(row.agentId).refresh())?.agent as AgentView | undefined
            : (await api.agents.list({ filter: { labels: { [ORIGIN_LABEL]: self, [DISPATCH_LABEL]: row.id }, includeArchived: true, includeBackground: true } })).entries[0]?.agent as AgentView | undefined;
          if (!agent) {
            if (row.state !== "lost") await this.apply(row.id, { kind: "missing" });
            return;
          }
          if (!row.agentId && agent.id) {
            const agentId = agent.id;
            await this.deps.dispatches.patch(row.id, (current) => {
              if (current.agentId) return null;
              if (current.state === "lost") return recoverLost(current, agentId, new Date().toISOString());
              if (!isActiveDispatch(current.state)) return null;
              return { ...current, agentId, state: "dispatched", misses: 0 };
            });
          }
          const agentId = row.agentId ?? agent.id ?? null;
          const idle = (agent.status ?? "idle") === "idle" && !agent.archivedAt && !(agent.pendingPermissions?.length);
          const reply = idle && agentId ? await lastReply(api, agentId).catch(() => null) : null;
          await this.apply(row.id, { kind: "snapshot", agent, reply }, { followUps: row.followUps });
        }, { checkOnline: false });
      } catch (error) {
        if (classifyRemoteError(error) === "host_offline") await this.offline(row.id, message(error));
      }
    }
  }
}
