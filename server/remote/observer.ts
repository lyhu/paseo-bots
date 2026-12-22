import { foldText } from "../../shared/activity";
import { BOT_LABEL } from "../../shared/bot";
import { DISPATCHED_BY_LABEL, PURPOSE_LABEL, type Activity, type LinkWorkspace, type ProjectLink } from "../../shared/projects";
import type { BotsHost } from "../host";
import { allEntries, readHostProjects, workspaceName } from "./discovery";
import { classifyRemoteError, type RemoteHosts } from "./hosts";
import type { ActivityStore, LinkStore } from "./stores";
import { lastReply } from "./watcher";

// Notices what happens in linked projects without the bot: someone opening a
// workspace or chatting with an agent directly on the host. Each pass reads
// every host with links once, compares with what it saw last time, and records
// new workspaces, agents starting and agents finishing into the owning bot's
// activity (and so its memory). The first pass of a new link only takes a
// baseline, so linking an old project doesn't flood the log.

export interface ObserverDeps {
  host: Pick<BotsHost, "paseo">;
  hosts: RemoteHosts;
  links: LinkStore;
  activity: ActivityStore;
  record(entries: Omit<Activity, "id">[]): Promise<void>;
  /** Bots whose memory file should be rebuilt (links or workspaces changed). */
  touched(botIds: string[]): void;
}

interface RawAgent { id: string; title?: string | null; status?: string; workspaceId?: string; labels?: Record<string, string>; archivedAt?: string | null; lastUserMessageAt?: string | null }

const VERIFY_EVERY_MS = 10 * 60_000;
const BUSY = new Set(["running", "initializing"]);

export class ActivityObserver {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;

  constructor(private readonly deps: ObserverDeps, private readonly intervalMs = 60_000) {}

  start(): void {
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  tick(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.scan().catch((error: unknown) => {
      if (classifyRemoteError(error) !== "local_disconnected") console.error("paseo-bots: project activity scan failed", error);
    }).finally(() => { this.running = null; });
    return this.running;
  }

  private async scan(): Promise<void> {
    if (!this.deps.host.paseo) return;
    const links = await this.deps.links.all();
    if (links.length === 0) return this.forgetRemoved();
    const entries = await this.deps.hosts.list();
    const servers = new Map<string, ProjectLink[]>();
    for (const link of links) servers.set(link.serverId, [...(servers.get(link.serverId) ?? []), link]);
    const touched = new Set<string>();
    for (const [serverId, group] of servers) {
      const entry = entries.find((candidate) => candidate.serverId === serverId);
      if (!entry || entry.status !== "online") {
        const reason = entry ? `host is ${entry.status}` : "host isn't registered";
        for (const link of group) if (await this.setStatus(link, "offline", reason)) touched.add(link.botId);
        continue;
      }
      let data: HostData;
      let agents: RawAgent[];
      try {
        [data, agents] = await this.readHost(serverId, entry.self);
      } catch (error) {
        const offline = classifyRemoteError(error) === "host_offline";
        for (const link of group) if (await this.setStatus(link, offline ? "offline" : link.status, error instanceof Error ? error.message : String(error))) touched.add(link.botId);
        continue;
      }
      for (const link of group) {
        const changed = await this.scanLink(link, entry.label, data, agents, serverId);
        if (changed) touched.add(link.botId);
      }
    }
    if (touched.size) this.deps.touched([...touched]);
    await this.forgetRemoved();
  }

  /** Drops observer state of links that no longer exist (removed by a crash between unlink steps, or older versions). */
  private async forgetRemoved(): Promise<void> {
    const state = await this.deps.activity.read();
    const known = new Set((await this.deps.links.all()).map((link) => link.id));
    if (Object.keys(state.seen).every((id) => known.has(id))) return;
    await this.deps.activity.change(async (current) => {
      const live = new Set((await this.deps.links.all()).map((link) => link.id));
      for (const id of Object.keys(current.seen)) if (!live.has(id)) delete current.seen[id];
    });
  }

  /**
   * Takes the baseline of a just-linked project right away, so direct work that happens before the next
   * pass is recorded instead of being swallowed into the baseline. No-op when a baseline exists.
   */
  async baseline(link: ProjectLink, self: boolean): Promise<void> {
    const [data, agents] = await this.readHost(link.serverId, self);
    const { ids, mine } = linkView(link, data, agents);
    await this.deps.activity.change(async (state) => {
      // Unlinked meanwhile: its observer state was (or is about to be) removed; don't bring it back.
      if (state.seen[link.id] || !(await this.deps.links.get(link.id))) return;
      state.seen[link.id] = {
        workspaces: [...ids],
        agents: Object.fromEntries(mine.map((agent) => [agent.id, agent.status ?? "idle"])),
        messages: Object.fromEntries(mine.map((agent) => [agent.id, agent.lastUserMessageAt ?? ""])),
      };
    });
  }

  private readHost(serverId: string, self: boolean): Promise<readonly [HostData, RawAgent[]]> {
    return this.deps.hosts.use(serverId, async (api) => {
      const projects = await readHostProjects(api, self);
      const entries = await allEntries((page) => api.agents.list({
        filter: { includeArchived: false, includeBackground: false },
        sort: [{ key: "updated_at", direction: "desc" }], page,
      }));
      return [projects, entries.map(({ agent }) => agent as RawAgent)] as const;
    }, { checkOnline: false });
  }

  private async setStatus(link: ProjectLink, status: ProjectLink["status"], reason: string | null): Promise<boolean> {
    const stale = !link.verifiedAt || Date.now() - Date.parse(link.verifiedAt) > VERIFY_EVERY_MS;
    if (link.status === status && link.statusReason === reason && !stale) return false;
    const changed = link.status !== status;
    await this.deps.links.update(link.id, () => ({ status, statusReason: reason, verifiedAt: new Date().toISOString() }));
    return changed;
  }

  /** Returns whether the bot's memory file should be rebuilt. */
  private async scanLink(link: ProjectLink, hostLabel: string, data: HostData, agents: RawAgent[], serverId: string): Promise<boolean> {
    const project = data.projects.find((candidate) => candidate.projectId === link.projectId);
    if (!project) return this.setStatus(link, "missing", "The project is no longer on this host.");
    let changed = await this.setStatus(link, "ok", null);
    const now = new Date().toISOString();
    const { workspaces, ids, names, mine } = linkView(link, data, agents);
    const base = { botId: link.botId, linkId: link.id, serverId, hostLabel: hostLabel || link.hostLabel, projectName: link.projectName, env: link.env, source: "direct" as const, at: now };
    const found: Omit<Activity, "id">[] = [];
    const replies: { index: number; agentId: string }[] = [];

    let removed = false;
    await this.deps.activity.change(async (state) => {
      // The link may have been removed while its host was read. Unlinking deletes its state after
      // removing the link, in this same write queue: checking here never re-creates it.
      if (!(await this.deps.links.get(link.id))) {
        removed = true;
        return;
      }
      // If the initial host read failed, recover from the link snapshot and
      // creation time instead of swallowing all work since linking.
      const recovering = !state.seen[link.id];
      const seen = state.seen[link.id] ??= { workspaces: link.workspaces.filter((w) => !w.archived).map((w) => w.id), agents: {} };
      // Replace the snapshot after each complete scan. Truncating it by count
      // made agents on later pages look newly created on every poll.
      const prior = seen.agents;
      const priorMessages = seen.messages ?? {};
      seen.agents = {};
      seen.messages = {};
      for (const workspace of workspaces) {
        if (seen.workspaces.includes(workspace.id)) continue;
        seen.workspaces.push(workspace.id);
        found.push({ ...base, kind: "workspace_created", workspaceId: workspace.id, workspaceName: names.get(workspace.id) ?? null, agentId: null, title: `workspace "${names.get(workspace.id)}" opened${workspace.branch ? ` on branch ${workspace.branch}` : ""}`, summary: workspace.workspaceDirectory ?? "" });
      }
      for (const id of seen.workspaces.filter((id) => !ids.has(id))) {
        const known = link.workspaces.find((workspace) => workspace.id === id);
        found.push({ ...base, kind: "workspace_archived", workspaceId: id, workspaceName: known?.name ?? null, agentId: null, title: `workspace "${known?.name ?? id}" archived or removed`, summary: "" });
      }
      seen.workspaces = seen.workspaces.filter((id) => ids.has(id));
      for (const agent of mine) {
        const status = agent.status ?? "idle";
        const previous = prior[agent.id];
        const lastMessage = agent.lastUserMessageAt ?? "";
        const newTurn = !!lastMessage && priorMessages[agent.id] !== undefined && priorMessages[agent.id] !== lastMessage;
        seen.agents[agent.id] = status;
        seen.messages[agent.id] = lastMessage;
        if (recovering && !(Date.parse(lastMessage) >= Date.parse(link.createdAt))) continue;
        const title = `agent "${foldText(agent.title || "untitled", 80)}"`;
        const ws = { workspaceId: agent.workspaceId ?? null, workspaceName: names.get(agent.workspaceId ?? "") ?? null, agentId: agent.id };
        if (previous === undefined || (newTurn && !BUSY.has(previous))) {
          if (BUSY.has(status)) found.push({ ...base, ...ws, kind: "agent_started", title: `${title} started`, summary: "" });
          else if (agent.lastUserMessageAt) {
            replies.push({ index: found.length, agentId: agent.id });
            found.push({ ...base, ...ws, kind: "agent_finished", title: `${title} worked and finished`, summary: "" });
          }
        } else if (BUSY.has(previous) && status === "idle") {
          replies.push({ index: found.length, agentId: agent.id });
          found.push({ ...base, ...ws, kind: "agent_finished", title: `${title} finished`, summary: "" });
        } else if (BUSY.has(previous) && status === "error") {
          found.push({ ...base, ...ws, kind: "agent_finished", title: `${title} stopped with an error`, summary: "" });
        }
      }
    });

    if (removed) return changed;

    // What finished agents said, for the memory (outside the store's write queue).
    if (replies.length) {
      await this.deps.hosts.use(serverId, async (api) => {
        for (const { index, agentId } of replies) {
          const text = await lastReply(api, agentId).catch(() => null);
          if (text) found[index] = { ...found[index]!, summary: foldText(text, 500) };
        }
      }, { checkOnline: false }).catch(() => undefined);
    }

    // Keep the link's workspace list (with notes) in step with the host.
    const latest = workspaces.map((workspace) => ({ id: workspace.id, name: names.get(workspace.id) ?? workspace.id, directory: workspace.workspaceDirectory ?? null, branch: workspace.branch ?? null }));
    const merged = mergeWorkspaces(link.workspaces, latest, now);
    if (JSON.stringify(stripSeen(merged)) !== JSON.stringify(stripSeen(link.workspaces))) {
      await this.deps.links.update(link.id, (current) => ({
        workspaces: mergeWorkspaces(current.workspaces, latest, now),
      }));
      changed = true;
    }
    if (found.length) {
      await this.deps.record(found);
      changed = true;
    }
    return changed;
  }
}

type HostData = Awaited<ReturnType<typeof readHostProjects>>;

/** Direct work excludes agents dispatched by any bot. */
function linkView(link: ProjectLink, data: HostData, agents: readonly RawAgent[]) {
  const workspaces = data.workspaces.filter((workspace) => workspace.projectId === link.projectId);
  const ids = new Set(workspaces.map((workspace) => workspace.id));
  const names = new Map(workspaces.map((workspace) => [workspace.id, workspaceName(workspace)]));
  const mine = agents.filter((agent) => agent.workspaceId && ids.has(agent.workspaceId) && !agent.labels?.[BOT_LABEL] && !agent.labels?.[DISPATCHED_BY_LABEL] && agent.labels?.[PURPOSE_LABEL] !== "bootstrap");
  return { workspaces, ids, names, mine };
}

function stripSeen(list: readonly LinkWorkspace[]) {
  return list.map(({ lastSeenAt: _seen, ...rest }) => rest);
}

/** Adds new workspaces, refreshes names and branches, and marks missing ones archived; notes are kept. */
export function mergeWorkspaces(known: readonly LinkWorkspace[], current: readonly { id: string; name: string; directory: string | null; branch: string | null }[], now: string): LinkWorkspace[] {
  const ids = new Set(current.map((workspace) => workspace.id));
  const out: LinkWorkspace[] = known.map((workspace) => (ids.has(workspace.id) ? workspace : { ...workspace, archived: true }));
  for (const workspace of current) {
    const index = out.findIndex((entry) => entry.id === workspace.id);
    if (index >= 0) out[index] = { ...out[index]!, name: workspace.name, directory: workspace.directory, branch: workspace.branch, archived: false, lastSeenAt: now };
    else out.push({ ...workspace, notes: "", firstSeenAt: now, lastSeenAt: now, archived: false });
  }
  return capWorkspaces(out);
}

/** Keeps at most 100 workspaces, dropping archived ones without notes first. */
export function capWorkspaces(list: readonly LinkWorkspace[]): LinkWorkspace[] {
  const priority = (workspace: LinkWorkspace) => (!workspace.archived ? 0 : workspace.notes ? 1 : 2);
  return [...list].sort((a, b) => priority(a) - priority(b)).slice(0, 100);
}
