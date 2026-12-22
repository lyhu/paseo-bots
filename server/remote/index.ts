import { foldText, redactSecrets } from "../../shared/activity";
import { isBotLocal, type Bot } from "../../shared/bot";
import { LINK_ACTIONS, groupName, isActiveDispatch, linkLabel, projectGroup, type Activity, type LinkAction, type LinkDefaults, type ProjectLink } from "../../shared/projects";
import type { BotsHost } from "../host";
import { candidatesOf, discoverProjects, parseCandidateRef, readHostProjects, resolveHost, type DiscoveryResult } from "./discovery";
import { RemoteError, RemoteHosts } from "./hosts";
import { cleanProjectsTopic, logActivity, projectsPrompt, projectsTopic, writeProjectsTopic } from "./memory";
import { ActivityObserver } from "./observer";
import {
  createProjectOperation,
  createWorkspaceOperation,
  listBotProjectsView,
  resolveHostTargetOperation,
  updateLinkFromPanelOperation,
  updateLinkNotesOperation,
  type BranchWrite,
  type CreateProjectInput,
  type CreateWorkspaceInput,
  type PanelLinkPatch,
  type UpdateNotesInput,
} from "./operations";
import { checkDispatch, messageDispatch, resolveLink, startDispatch, stopDispatch, type DelegateInput, type DelegateResult, type DispatchTarget, type Requester } from "./dispatch";
import { ActivityStore, DispatchStore, LinkStore } from "./stores";
import { RemoteWatcher, type WatcherOptions } from "./watcher";

// The project-fleet feature behind one object: hosts, links, the dispatch
// ledger with its watcher, the activity observer, and the memory they feed.
// BotsHost carries it (attachRemote/requireRemote) so tools and RPCs reach it
// without changing the relay.

type LinkOptions = { canGrant?: boolean; source?: "bot" | "panel" };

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

/**
 * Settings the user chose for a link that a bot (other than a fleet admin) may not loosen or replace:
 * it can lower the agent limit and fill in an empty provider or model, not raise or overwrite them.
 */
export function guardDefaults(current: ProjectLink, change: { maxConcurrentAgents?: number; defaults?: Partial<LinkDefaults> }): void {
  if (change.maxConcurrentAgents !== undefined && change.maxConcurrentAgents > current.maxConcurrentAgents) {
    throw new RemoteError("NOT_ALLOWED", `Only the user (in the bot's Projects settings) or a fleet admin can raise the agent limit of ${linkLabel(current)} above ${current.maxConcurrentAgents}. You can lower it.`);
  }
  for (const key of ["provider", "model"] as const) {
    const wanted = change.defaults?.[key];
    if (wanted === undefined) continue;
    const previous = current.defaults[key];
    if (previous && (wanted || null) !== previous) {
      throw new RemoteError("NOT_ALLOWED", `${linkLabel(current)} is set to ${key} ${previous}. Only the user (in the bot's Projects settings) or a fleet admin can change that; for a single task, pass ${key} to delegate_task.`);
    }
  }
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
  private readonly branchWrites = new Map<string, BranchWrite>();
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
  async link(bot: Bot, requests: LinkRequest[], options: LinkOptions = {}): Promise<{ linked: ProjectLink[]; created: number; errors: string[]; warnings: string[] }> {
    const linked: ProjectLink[] = [];
    const errors: string[] = [];
    const warnings: string[] = [];
    let created = 0;
    const entries = await this.hosts.list();
    const botNames = new Map((await this.host.bots().catch(() => [] as Bot[])).map((entry) => [entry.id, entry.name]));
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
        const all = await this.links.all();
        const mine = all.filter((link) => link.botId === bot.id);
        // Another copy of the same project already linked: reuse its name so they read shop@dev, shop@prod.
        const sameProject = mine.find((link) => projectGroup(link) === projectGroup(candidate));
        // A copy another bot already leads: without the user or a fleet admin, a second bot only gets to read it.
        let leaders: string[] = [];
        let readOnly = false;
        const result = await this.links.upsert((previous, links) => {
          if (!previous && !options.canGrant) {
            leaders = [...new Set(links.filter((link) => link.botId !== bot.id && link.serverId === entry.serverId && link.projectId === candidate.projectId).map((link) => botNames.get(link.botId) ?? link.botId))];
          }
          readOnly = !previous && leaders.length > 0 && !options.canGrant;
          if (previous && !options.canGrant) guardDefaults(previous, request);
          const allow = readOnly ? [] : request.allow ?? previous?.allow ?? (["dispatch", "manage"] as LinkAction[]);
          return {
            botId: bot.id,
            serverId: entry.serverId,
            hostLabel: entry.label,
            projectId: candidate.projectId,
            projectKey: candidate.projectKey,
            projectName: (request.name?.trim() || previous?.projectName || sameProject?.projectName || groupName(candidate)).slice(0, 100),
            rootPath: candidate.rootPath,
            env: (request.env ?? previous?.env ?? candidate.envGuess).trim().slice(0, 24),
            purpose: foldText(request.purpose ?? previous?.purpose ?? "", 1000),
            notes: previous?.notes ?? "",
            allow,
            defaultWorkspaceId: previous?.defaultWorkspaceId ?? null,
            defaults: { provider: null, model: null, modeId: null, ...previous?.defaults, ...request.defaults },
            maxConcurrentAgents: request.maxConcurrentAgents ?? previous?.maxConcurrentAgents ?? 3,
            status: "ok",
            statusReason: null,
            verifiedAt: now,
            workspaces: previous?.workspaces.length ? previous.workspaces : candidate.workspaces.slice(0, 100).map((workspace) => ({ ...workspace, notes: "", firstSeenAt: now, lastSeenAt: now, archived: false })),
          };
        }, now, options.canGrant);
        linked.push(result.link);
        if (readOnly) warnings.push(`${linkLabel(result.link)} on ${entry.label} is already led by ${leaders.join(", ")}, so it was linked read-only. The user can allow starting agents in the bot's Projects settings.`);
        if (result.created) {
          created++;
          await this.observer.baseline(result.link, entry.self).catch((error) => {
            errors.push(`${request.ref}: linked, but couldn't establish the activity baseline. Will retry on the next scan. ${redactSecrets(String(error))}`);
          });
          await this.record([{ botId: bot.id, linkId: result.link.id, serverId: entry.serverId, hostLabel: entry.label, projectName: result.link.projectName, env: result.link.env, kind: "linked", workspaceId: null, workspaceName: null, agentId: null, source: options.source ?? "bot", title: `linked ${linkLabel(result.link)} on host ${entry.label}`, summary: result.link.rootPath ?? "", at: now }])
            .catch((error) => errors.push(`${request.ref}: linked, but the activity log could not be saved. ${redactSecrets(String(error))}`));
        }
      } catch (error) {
        errors.push(`${request.ref}: ${redactSecrets(error instanceof Error ? error.message : String(error))}`);
      }
    }
    if (linked.length) this.touch(bot.id);
    return { linked, created, errors, warnings };
  }

  async unlink(bot: Bot, linkId: string, force = false, options: LinkOptions = {}): Promise<ProjectLink> {
    const link = await this.links.get(linkId);
    if (!link || link.botId !== bot.id) throw new RemoteError("NOT_LINKED", `No link ${linkId} for ${bot.name}.`);
    const canGrant = options.canGrant ?? bot.fleetAdmin === true;
    const active = (await this.dispatches.all()).filter((row) => row.linkId === linkId && isActiveDispatch(row.state)).length;
    if (active && !(force && canGrant)) throw new RemoteError("ACTIVE_AGENTS", `${active} agent(s) are still active in ${linkLabel(link)}. Stop them first.`);
    const removed = await this.links.remove(linkId, (current) => {
      // Re-linking would discard pins and restore the default limit, even when both actions are allowed.
      if (!canGrant && (!LINK_ACTIONS.every((action) => current.allow.includes(action)) || current.maxConcurrentAgents !== 3 || current.defaults.provider || current.defaults.model)) {
        throw new RemoteError("NOT_ALLOWED", "Only a fleet admin or the user can remove a restricted project link.");
      }
    });
    if (!removed) throw new RemoteError("NOT_LINKED", `No link ${linkId} for ${bot.name}.`);
    if (!(await this.links.forBot(bot.id)).length) {
      await cleanProjectsTopic(bot.id).catch((error) => console.error("paseo-bots: couldn't clean project memory", error));
    }
    await this.activity.change((state) => { delete state.seen[linkId]; });
    await this.record([{ botId: bot.id, linkId: null, serverId: link.serverId, hostLabel: link.hostLabel, projectName: link.projectName, env: link.env, kind: "unlinked", workspaceId: null, workspaceName: null, agentId: null, source: options.source ?? "bot", title: `unlinked ${linkLabel(link)}`, summary: "", at: new Date().toISOString() }]);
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

  /** 面板视图聚合：返回指定 Bot 的关联、可见派发与最近活动。 */
  listBotProjects(botId: string) {
    return listBotProjectsView(this, botId);
  }

  /** 面板保存项目关联编辑（含字段级乐观锁与工作区笔记/默认工作区更新）。 */
  updateLinkFromPanel(id: string, patch: PanelLinkPatch, expected: PanelLinkPatch): Promise<ProjectLink> {
    return updateLinkFromPanelOperation(this, id, patch, expected);
  }

  /** 工具端更新项目/工作区笔记、用途、环境与默认设置。 */
  updateLinkNotes(bot: Bot, input: UpdateNotesInput, options?: { canGrant?: boolean }) {
    return updateLinkNotesOperation(this, bot, input, options);
  }

  /** 在已关联项目中创建工作区或 git worktree（同分支串行防重并同步 observer seen）。 */
  createWorkspace(target: Bot, input: CreateWorkspaceInput): Promise<string> {
    return createWorkspaceOperation(this, this.branchWrites, target, input);
  }

  /** 在指定主机打开/初始化项目目录，可选关联给指定 Bot。 */
  createProject(requester: Requester, linkToBot: Bot | null, input: CreateProjectInput, options?: { canGrant?: boolean }): Promise<string> {
    return createProjectOperation(this, requester, linkToBot, input, options);
  }

  /** 按主机与工作区定位机群管理员派发目标。 */
  resolveHostTarget(bot: Bot, hostRef: string, workspaceRef: string | undefined): Promise<DispatchTarget> {
    return resolveHostTargetOperation(this, bot, hostRef, workspaceRef);
  }

  /** 按引用查找某个 Bot 的项目关联。 */
  async resolveBotLink(botId: string, ref: string | undefined): Promise<ProjectLink> {
    return resolveLink(await this.links.forBot(botId), ref);
  }

  /** 在目标项目/工作区启动远端 Agent。 */
  delegate(requester: Requester, target: DispatchTarget, input: DelegateInput): Promise<DelegateResult> {
    return startDispatch(this, requester, target, input);
  }

  messageAgent(bot: Bot, ref: string, text: string, requestKey?: string) {
    return messageDispatch(this, bot, ref, text, requestKey);
  }

  checkAgent(bot: Bot, ref: string, wait: boolean, chatId?: string) {
    return checkDispatch(this, bot, ref, wait, chatId);
  }

  stopAgent(bot: Bot, ref: string, archive: boolean) {
    return stopDispatch(this, bot, ref, archive);
  }
}
