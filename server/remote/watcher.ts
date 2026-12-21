import { foldText } from "../../shared/activity";
import { DISPATCH_LABEL, ORIGIN_LABEL, isActiveDispatch, type Activity, type Dispatch } from "../../shared/projects";
import { readChatReply } from "../chat-inspection";
import type { BotsHost } from "../host";
import type { PaseoApi } from "../paseo";
import { classifyRemoteError, type RemoteHosts } from "./hosts";
import { nextState, reportable, withReport, type AgentView, type Observation } from "./states";
import type { DispatchStore } from "./stores";

// Keeps the dispatch ledger in step with the hosts and tells the bot chat what
// happened. Two signals only (spike E3: cross-host subscribe delivers nothing):
// one waitForFinish loop per running dispatch, and a reconcile pass every 20 s
// that lists this host's agents on each host by label. Reports go to the bot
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

export class RemoteWatcher {
  private readonly loops = new Map<string, Promise<void>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private detach: (() => void) | null = null;
  private stopped = false;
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
    if (this.stopped || this.loops.has(id)) return;
    const run = this.loop(id).catch((error: unknown) => console.error(`paseo-bots: watching dispatch ${id} failed`, error)).finally(() => this.loops.delete(id));
    this.loops.set(id, run);
  }

  get watching(): number {
    return this.loops.size;
  }

  private async loop(id: string): Promise<void> {
    for (let round = 0; !this.stopped; round++) {
      const row = await this.deps.dispatches.get(id);
      if (!row?.agentId || !["dispatched", "running"].includes(row.state)) return;
      const agentId = row.agentId;
      let observation: Observation | null;
      try {
        observation = await this.deps.hosts.use(row.serverId, async (api): Promise<Observation | null> => {
          const result = await api.agents.ref(agentId).waitForFinish(this.waitMs);
          if (result.status === "timeout") return null;
          if (result.status === "error" && result.error && ["host_offline", "local_disconnected", "transport"].includes(classifyRemoteError(new Error(result.error)))) throw new Error(result.error);
          const reply = result.status === "idle" ? result.lastMessage ?? (await lastReply(api, agentId).catch(() => null)) : null;
          return { kind: "finished", status: result.status, reply, error: result.error, agent: (result.final as AgentView | null) ?? null };
        }, { checkOnline: false });
      } catch (error) {
        const kind = classifyRemoteError(error);
        if (kind === "host_offline") await this.apply(id, { kind: "host_offline", reason: message(error) });
        // Our own connection closing changes nothing; the next attach resumes the loops (K9).
        return;
      }
      if (!observation) continue;
      await this.apply(id, observation);
    }
  }

  /** Applies an observation to a row, queues a report when it matters, records activity, and delivers. */
  async apply(id: string, observation: Observation, options: { inline?: boolean } = {}): Promise<Dispatch | null> {
    let before: Dispatch | null = null;
    const now = new Date().toISOString();
    const after = await this.deps.dispatches.patch(id, (row) => {
      before = row;
      let next = nextState(row, observation, now);
      if (next === row) return null;
      if (reportable(row, next)) next = withReport(next, "state", now, options.inline === true);
      return next;
    }, now);
    if (!after || !before) return after;
    const previous: Dispatch = before;
    if (reportable(previous, after) && after.state !== "needs_input") {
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
    const watched = rows.filter((row) => isActiveDispatch(row.state));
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
    let found: Map<string, AgentView>;
    try {
      found = await this.deps.hosts.use(serverId, async (api) => {
        const page = await api.agents.list({ filter: { labels: { [ORIGIN_LABEL]: self }, includeArchived: true, includeBackground: true }, sort: [{ key: "updated_at", direction: "desc" }], page: { limit: 200 } });
        const map = new Map<string, AgentView>();
        for (const { agent } of page.entries) {
          const dispatchId = agent.labels?.[DISPATCH_LABEL];
          if (dispatchId && !map.has(dispatchId)) map.set(dispatchId, agent as AgentView);
        }
        return map;
      }, { checkOnline: false });
    } catch (error) {
      if (classifyRemoteError(error) === "host_offline") for (const row of group) await this.offline(row.id, message(error));
      return;
    }
    for (const row of group) {
      // A dispatch still being created belongs to its tool call for a minute, and a
      // watched one to its loop: a list read before its turn ended would be stale.
      if (row.state === "pending" && Date.now() - Date.parse(row.createdAt) < 60_000) continue;
      if (this.loops.has(row.id)) continue;
      try {
        await this.deps.hosts.use(serverId, async (api) => {
          let agent = found.get(row.id) ?? null;
          if (!agent && row.agentId) agent = ((await api.agents.ref(row.agentId).refresh())?.agent as AgentView | undefined) ?? null;
          if (!agent) {
            await this.apply(row.id, { kind: "missing" });
            return;
          }
          if (!row.agentId && agent.id) {
            await this.deps.dispatches.patch(row.id, (current) => ({ ...current, agentId: agent!.id!, state: current.state === "pending" || current.state === "unknown" ? "dispatched" : current.state, misses: 0 }));
          }
          const agentId = row.agentId ?? agent.id ?? null;
          const idle = (agent.status ?? "idle") === "idle" && !agent.archivedAt && !(agent.pendingPermissions?.length);
          const reply = idle && agentId ? await lastReply(api, agentId).catch(() => null) : null;
          await this.apply(row.id, { kind: "snapshot", agent, reply });
        }, { checkOnline: false });
      } catch (error) {
        if (classifyRemoteError(error) === "host_offline") await this.offline(row.id, message(error));
      }
    }
  }
}
