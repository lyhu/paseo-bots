import { foldText, redactSecrets } from "../../shared/activity";
import { isBotLocal, type Bot } from "../../shared/bot";
import { groupName, isActiveDispatch, linkLabel, projectGroup, type Activity, type LinkAction, type LinkDefaults, type ProjectLink } from "../../shared/projects";
import type { BotsHost } from "../host";
import { candidatesOf, discoverProjects, parseCandidateRef, readHostProjects, resolveHost, type DiscoveryResult } from "./discovery";
import { RemoteError, RemoteHosts } from "./hosts";
import { cleanProjectsTopic, logActivity, projectsPrompt, projectsTopic, writeProjectsTopic } from "./memory";
import { ActivityObserver } from "./observer";
import { ActivityStore, DispatchStore, LinkStore } from "./stores";
import { RemoteWatcher, type WatcherOptions } from "./watcher";

// The project-fleet feature behind one object: hosts, links, the dispatch
// ledger with its watcher, the activity observer, and the memory they feed.
// BotsHost carries it (attachRemote/requireRemote) so tools and RPCs reach it
// without changing the relay.

export interface LinkRequest {
  ref: string;
  /** Name shared by every copy of the project ("shop" for shop@dev, shop@prod); defaults to the repository or folder name. */
  name?: string;
  env?: string;
  purpose?: string;
  allow?: LinkAction[];
  defaults?: Partial<LinkDefaults>;
  maxConcurrentAgents?: number;
}

export interface RemoteServicesOptions {
  watcher?: WatcherOptions;
  observerMs?: number;
  stores?: { links?: LinkStore; dispatches?: DispatchStore; activity?: ActivityStore };
}

export class RemoteServices {
  readonly hosts: RemoteHosts;
  readonly links: LinkStore;
  readonly dispatches: DispatchStore;
  readonly activity: ActivityStore;
  readonly watcher: RemoteWatcher;
  readonly observer: ActivityObserver;
  private readonly memoryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private started = false;
  private unsubscribe?: () => void;
  private first?: ReturnType<typeof setTimeout>;

  constructor(private readonly host: BotsHost, options: RemoteServicesOptions = {}) {
    this.hosts = new RemoteHosts(host);
    this.links = options.stores?.links ?? new LinkStore();
    this.dispatches = options.stores?.dispatches ?? new DispatchStore();
    this.activity = options.stores?.activity ?? new ActivityStore();
    const record = (entries: Omit<Activity, "id">[]) => this.record(entries);
    this.watcher = new RemoteWatcher({ host, hosts: this.hosts, dispatches: this.dispatches, record }, options.watcher);
    this.observer = new ActivityObserver({ host, hosts: this.hosts, links: this.links, activity: this.activity, record, touched: (botIds) => botIds.forEach((botId) => this.touch(botId)) }, options.observerMs);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.watcher.start();
    this.observer.start();
    let observed = false;
    const prune = (state: Awaited<ReturnType<BotsHost["settings"]["read"]>>) => {
      if (this.started && state.status === "ready") {
        void this.prune(state.values.bots).catch((error) => console.error("paseo-bots: couldn't prune project links", error));
      }
    };
    this.unsubscribe = this.host.settings.subscribe((state) => { observed = true; prune(state); });
    void this.host.settings.read().then((state) => { if (!observed) prune(state); })
      .catch((error) => console.error("paseo-bots: couldn't load bots for project links", error));
    // The first pass waits for a Paseo API (fallback or borrowed).
    this.first = setTimeout(() => void this.watcher.resume().then(() => this.observer.tick())
      .catch((error) => console.error("paseo-bots: couldn't resume remote dispatches", error)), 5_000);
    this.first.unref?.();
  }

  async stop(): Promise<void> {
    this.started = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    clearTimeout(this.first);
    this.observer.stop();
    await this.watcher.stop();
    for (const timer of this.memoryTimers.values()) clearTimeout(timer);
    this.memoryTimers.clear();
    this.hosts.dispose();
  }

  /** Adds activity, writes the daily log lines, and schedules the memory files to be rebuilt. */
  async record(entries: Omit<Activity, "id">[]): Promise<void> {
    const added = await this.activity.add(entries.map((entry) => ({
      ...entry, title: redactSecrets(entry.title), summary: foldText(redactSecrets(entry.summary), 800),
    })));
    await logActivity(added);
    for (const botId of new Set(added.map((entry) => entry.botId))) this.touch(botId);
  }

  /** Rebuilds the bot's memory/projects.md shortly (bursts of changes coalesce). */
  touch(botId: string): void {
    const existing = this.memoryTimers.get(botId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.memoryTimers.delete(botId);
      void this.writeMemory(botId).catch((error: unknown) => console.error(`paseo-bots: couldn't update memory/projects.md for ${botId}`, error));
    }, 1_500);
    timer.unref?.();
    this.memoryTimers.set(botId, timer);
  }

  async writeMemory(botId: string): Promise<boolean> {
    const bot = await this.host.bot(botId);
    if (!bot || !isBotLocal(bot)) return false;
    const links = await this.links.forBot(botId);
    if (links.length === 0) return cleanProjectsTopic(botId);
    const activity = await this.activity.forBot(botId, 200);
    return writeProjectsTopic(botId, projectsTopic({ botName: bot.name, links, activity }));
  }

  /** The "Projects" prompt section for a local bot; null when it has no links. */
  async prompt(bot: Bot): Promise<string | null> {
    const links = await this.links.forBot(bot.id);
    if (links.length === 0 && !bot.fleetAdmin) return null;
    const dispatches = (await this.dispatches.all()).filter((row) => row.botId === bot.id);
    const activity = await this.activity.forBot(bot.id, 30);
    return projectsPrompt({ links, dispatches, activity, fleetAdmin: bot.fleetAdmin === true });
  }

  /** Only a successfully parsed settings snapshot can establish deletion, including the last bot. */
  private async prune(bots: readonly Bot[]): Promise<void> {
    const live = new Set(bots.map((bot) => bot.id));
    const stale = await this.links.pruneBots(live);
    if (!stale.length) return;
    await this.activity.change((state) => {
      for (const id of stale) delete state.seen[id];
    });
  }

  async discover(input: { query?: string; hosts?: string[] }): Promise<DiscoveryResult> {
    const bots = await this.host.bots();
    return discoverProjects(this.hosts, { ...input, links: await this.links.all(), botNames: new Map(bots.map((bot) => [bot.id, bot.name])) });
  }

  /** Links project copies (refs "serverId:projectId") to a bot after checking them on their hosts. */
  async link(bot: Bot, requests: LinkRequest[], options: { canGrant?: boolean } = {}): Promise<{ linked: ProjectLink[]; created: number; errors: string[] }> {
    const linked: ProjectLink[] = [];
    const errors: string[] = [];
    let created = 0;
    const entries = await this.hosts.list();
    for (const request of requests) {
      const ref = parseCandidateRef(request.ref);
      if (!ref) { errors.push(`${request.ref}: not a project reference (use the "ref" from discover_projects).`); continue; }
      try {
        const entry = resolveHost(entries, ref.serverId);
        if (entry.status !== "online") { errors.push(`${request.ref}: host ${entry.label} is ${entry.status}.`); continue; }
        const data = await this.hosts.use(entry.serverId, (api) => readHostProjects(api, entry.self), { checkOnline: false });
        const candidate = candidatesOf(entry, data, [], new Map(), "").find((item) => item.projectId === ref.projectId);
        if (!candidate) { errors.push(`${request.ref}: no such project on ${entry.label}.`); continue; }
        const now = new Date().toISOString();
        const mine = await this.links.forBot(bot.id);
        const existing = mine.find((link) => link.serverId === entry.serverId && link.projectId === candidate.projectId);
        // Another copy of the same project already linked: reuse its name so they read shop@dev, shop@prod.
        const sameProject = mine.find((link) => projectGroup(link) === projectGroup(candidate));
        const result = await this.links.upsert({
          ...(existing ?? {}),
          botId: bot.id,
          serverId: entry.serverId,
          hostLabel: entry.label,
          projectId: candidate.projectId,
          projectKey: candidate.projectKey,
          projectName: (request.name?.trim() || existing?.projectName || sameProject?.projectName || groupName(candidate)).slice(0, 100),
          rootPath: candidate.rootPath,
          env: (request.env ?? existing?.env ?? candidate.envGuess).trim().slice(0, 24),
          purpose: foldText(request.purpose ?? existing?.purpose ?? "", 1000),
          notes: existing?.notes ?? "",
          allow: request.allow ?? existing?.allow ?? ["dispatch", "manage"],
          defaultWorkspaceId: existing?.defaultWorkspaceId ?? null,
          defaults: { provider: null, model: null, modeId: null, ...existing?.defaults, ...request.defaults },
          maxConcurrentAgents: request.maxConcurrentAgents ?? existing?.maxConcurrentAgents ?? 3,
          status: "ok",
          statusReason: null,
          verifiedAt: now,
          workspaces: existing?.workspaces.length ? existing.workspaces : candidate.workspaces.slice(0, 100).map((workspace) => ({ ...workspace, notes: "", firstSeenAt: now, lastSeenAt: now, archived: false })),
        }, now, options.canGrant);
        linked.push(result.link);
        if (result.created) {
          created++;
          await this.observer.baseline(result.link, entry.self).catch((error) => {
            errors.push(`${request.ref}: linked, but couldn't establish the activity baseline. Will retry on the next scan. ${redactSecrets(String(error))}`);
          });
          await this.record([{ botId: bot.id, linkId: result.link.id, serverId: entry.serverId, hostLabel: entry.label, projectName: result.link.projectName, env: result.link.env, kind: "linked", workspaceId: null, workspaceName: null, agentId: null, source: "bot", title: `linked ${linkLabel(result.link)} on host ${entry.label}`, summary: result.link.rootPath ?? "", at: now }])
            .catch((error) => errors.push(`${request.ref}: linked, but the activity log could not be saved. ${redactSecrets(String(error))}`));
        }
      } catch (error) {
        errors.push(`${request.ref}: ${redactSecrets(error instanceof Error ? error.message : String(error))}`);
      }
    }
    if (linked.length) this.touch(bot.id);
    return { linked, created, errors };
  }

  async unlink(bot: Bot, linkId: string, force = false): Promise<ProjectLink> {
    const link = await this.links.get(linkId);
    if (!link || link.botId !== bot.id) throw new RemoteError("NOT_LINKED", `No link ${linkId} for ${bot.name}.`);
    const active = (await this.dispatches.all()).filter((row) => row.linkId === linkId && isActiveDispatch(row.state)).length;
    if (active && !force) throw new RemoteError("ACTIVE_AGENTS", `${active} agent(s) are still active in ${linkLabel(link)}. Stop them first, or unlink with force.`);
    await this.links.remove(linkId);
    if (!(await this.links.forBot(bot.id)).length) {
      await cleanProjectsTopic(bot.id).catch((error) => console.error("paseo-bots: couldn't clean project memory", error));
    }
    await this.activity.change((state) => { delete state.seen[linkId]; });
    await this.record([{ botId: bot.id, linkId: null, serverId: link.serverId, hostLabel: link.hostLabel, projectName: link.projectName, env: link.env, kind: "unlinked", workspaceId: null, workspaceName: null, agentId: null, source: "bot", title: `unlinked ${linkLabel(link)}`, summary: "", at: new Date().toISOString() }]);
    return link;
  }

  /** Re-reads a link's host: online, project present, workspaces. */
  async verify(linkId: string): Promise<ProjectLink | null> {
    const link = await this.links.get(linkId);
    if (!link) return null;
    const entry = await this.hosts.entry(link.serverId).catch(() => null);
    const now = new Date().toISOString();
    if (!entry || entry.status !== "online") return this.links.update(linkId, () => ({ status: "offline", statusReason: entry ? `host is ${entry.status}` : "host isn't registered", verifiedAt: now }));
    try {
      const data = await this.hosts.use(link.serverId, (api) => readHostProjects(api, entry.self), { checkOnline: false });
      const project = data.projects.find((candidate) => candidate.projectId === link.projectId);
      return this.links.update(linkId, () => (project ? { status: "ok", statusReason: null, verifiedAt: now, hostLabel: entry.label } : { status: "missing", statusReason: "The project is no longer on this host.", verifiedAt: now }));
    } catch (error) {
      return this.links.update(linkId, () => ({ status: "offline", statusReason: error instanceof Error ? error.message : String(error), verifiedAt: now }));
    }
  }
}
