import type { Bot } from "../../shared/bot";
import { defaultModelId } from "../../shared/bot";
import { foldText, redactSecrets } from "../../shared/activity";
import { DISPATCHED_BY_LABEL, DISPATCH_LABEL, DISPATCH_METADATA, LINK_LABEL, ORIGIN_LABEL, PURPOSE_LABEL, isActiveDispatch, linkLabel, type Dispatch, type ProjectLink } from "../../shared/projects";
import { providerEntries } from "../../shared/providers";
import { newUuid } from "../../shared/uuid";
import type { PaseoApi } from "../paseo";
import { byIdOrName, visibleWorkspaces, workspaceName } from "./discovery";
import { RemoteError, classifyRemoteError } from "./hosts";
import type { RemoteServices } from "./index";
import { dispatchIdentity, recoverLost, sha, type AgentView } from "./states";
import { lastReply, waitForTurn } from "./watcher";

// Starting and steering coding agents in linked projects on any host. Rules from
// the spike: the parent is an address on this host (F1), retries reuse the same
// idempotency key and never resend on their own (D-8), and an uncertain create
// is reconciled by its label instead of repeated.

export const WAIT_MS = 50_000;

export interface Requester {
  bot: Bot;
  /** The bot chat asking; it receives the reports. */
  chatId: string;
}

/** Finds a link of the bot by id, "name@env", "name@host", env, host or project name. */
export function resolveLink(links: readonly ProjectLink[], ref: string | undefined): ProjectLink {
  if (links.length === 0) throw new RemoteError("NOT_LINKED", "You have no linked projects. Use discover_projects and link_projects first.");
  const wanted = (ref ?? "").trim().toLowerCase();
  if (!wanted) {
    if (links.length === 1) return links[0]!;
    throw new RemoteError("AMBIGUOUS", `Say which project copy: ${links.map((link) => linkLabel(link)).join(", ")}.`);
  }
  const match = byIdOrName(links, wanted, (link) => [linkLabel(link), `${link.projectName}@${link.hostLabel}`, link.env, link.hostLabel, link.projectName, link.serverId]);
  if (match) return match;
  throw new RemoteError("NOT_LINKED", `No linked project copy "${ref}". Yours: ${links.map((link) => `${linkLabel(link)} (${link.id})`).join(", ")}.`);
}

interface ResolvedWorkspace { id: string; name: string }

/** The workspace to run in: the named one, the link's default, the project root's, or a new one at the root. */
export async function resolveWorkspace(api: PaseoApi, link: ProjectLink, ref: string | undefined, allowCreate: boolean): Promise<ResolvedWorkspace> {
  const live = await visibleWorkspaces(api, link.projectId);
  const named = (workspace: (typeof live)[number]) => ({ id: workspace.id, name: workspaceName(workspace) });
  if (ref?.trim()) {
    const found = byIdOrName(live, ref, (workspace) => [workspaceName(workspace), workspace.name]);
    if (!found) throw new RemoteError("NO_WORKSPACE", `No workspace "${ref}" in ${linkLabel(link)}. Its workspaces: ${live.map((workspace) => workspaceName(workspace)).join(", ") || "none"}.`);
    return named(found);
  }
  if (link.defaultWorkspaceId) {
    const preferred = live.find((workspace) => workspace.id === link.defaultWorkspaceId);
    if (!preferred) throw new RemoteError("NO_WORKSPACE", "The default workspace is unavailable. Specify a workspace id.");
    return named(preferred);
  }
  const roots = live.filter((workspace) => link.rootPath && workspace.workspaceDirectory?.replace(/\/+$/, "") === link.rootPath.replace(/\/+$/, ""));
  const choices = roots.length ? roots : live;
  if (choices.length === 1) return named(choices[0]!);
  if (choices.length > 1) {
    const main = byIdOrName(choices, "main", (workspace) => [workspaceName(workspace)]);
    if (main) return named(main);
    throw new RemoteError("AMBIGUOUS", `Specify a workspace id: ${choices.map((workspace) => workspace.id).join(", ")}.`);
  }
  if (!allowCreate || !link.rootPath) throw new RemoteError("NO_WORKSPACE", `${linkLabel(link)} has no open workspace.`);
  const handle = await api.workspaces.open(link.rootPath);
  return { id: handle.id, name: handle.name ?? link.projectName ?? "main" };
}

/** provider/model for the remote agent: explicit, the link's default, the bot's own provider, else the host's first. */
export async function resolveProvider(api: PaseoApi, wanted: { provider?: string | null; model?: string | null; thinking?: string }, link: Pick<ProjectLink, "defaults"> | null, bot: Bot): Promise<{ provider: string; model: string; thinking?: string; note: string | null }> {
  const selectable = (entry: { enabled?: boolean; models?: readonly { id: string; isSelectable?: boolean }[] }) =>
    entry.enabled !== false && defaultModelId(entry.models ?? []) !== null;
  let snapshot = await api.providers.snapshot();
  // Right after a daemon starts, provider discovery may still be running.
  if (!providerEntries(snapshot).some(selectable)) snapshot = await api.providers.waitForReady({ timeoutMs: 15_000 }).catch(() => snapshot);
  const usable = providerEntries(snapshot).filter(selectable);
  const available = usable.map((entry) => entry.provider).join(", ") || "none";
  // A provider pinned on the link is a decision for that copy (say, prod), like an explicit one: never swapped silently.
  const pinned = wanted.provider || link?.defaults.provider || null;
  const order = pinned ? [pinned] : [bot.provider].filter((value): value is string => Boolean(value));
  const notes: string[] = [];
  let chosen = order.map((name) => usable.find((entry) => entry.provider === name)).find(Boolean);
  if (!chosen) {
    if (wanted.provider) throw new RemoteError("NO_PROVIDER", `Provider ${wanted.provider} isn't available on that host. Available: ${available}.`);
    if (pinned) throw new RemoteError("NO_PROVIDER", `This project copy is set to use provider ${pinned}, which isn't available on that host. Available: ${available}. Pass provider explicitly for this task, or ask the user to change the project's provider.`);
    chosen = usable[0];
    if (!chosen) throw new RemoteError("NO_PROVIDER", "That host has no agent provider with models.");
    notes.push(`Used provider ${chosen.provider}: ${order.join(", ") || "the default"} isn't available on that host.`);
  }
  const models = chosen.models ?? [];
  const preferences = [
    wanted.model,
    !link?.defaults.provider || link.defaults.provider === chosen.provider ? link?.defaults.model : null,
    bot.provider === chosen.provider ? bot.model : null,
  ];
  const skipped = new Set<string>();
  let model = defaultModelId(models);
  let thinking = wanted.thinking;
  for (const candidate of preferences) {
    if (!candidate) continue;
    if (models.some((entry) => entry.id === candidate && entry.isSelectable !== false)) {
      model = candidate;
      break;
    }
    // Paseo's Antigravity provider also accepts legacy IDs such as gemini-helium-low.
    const legacy = chosen.provider === "antigravity" && /^(.*)-(xhigh|high|medium|low|minimal)$/.exec(candidate);
    if (legacy && !models.some((entry) => entry.id === candidate)) {
      const base = models.find((entry) => entry.id === legacy[1] && entry.isSelectable !== false);
      if (!base) throw new RemoteError("NO_PROVIDER", `Model ${candidate} isn't offered by antigravity on this host.`);
      model = base.id;
      thinking ??= legacy[2];
      break;
    }
    skipped.add(candidate);
  }
  if (!model) throw new RemoteError("NO_PROVIDER", `${chosen.provider} has no models on that host.`);
  if (thinking && !models.find((entry) => entry.id === model)?.thinkingOptions?.some((option) => option.id === thinking)) {
    throw new RemoteError("NO_THINKING_OPTION", `${chosen.provider}/${model} does not offer thinking option ${thinking} on this host.`);
  }
  for (const id of skipped) notes.push(`Model ${id} isn't offered by ${chosen.provider} there; used ${chosen.provider}/${model}.`);
  return { provider: chosen.provider, model, ...(thinking ? { thinking } : {}), note: notes.join(" ") || null };
}

export function workerPrompt(input: { botName: string; hostLabel: string; targetHost: string; where: string; task: string; purpose?: "task" | "bootstrap" }): string {
  if (input.purpose === "bootstrap") {
    return `[Setup request from ${input.botName}, a Paseo bot on host ${input.hostLabel}. The current workspace is only a launch point. Leave its files untouched. Only prepare the requested absolute destination and report success or failure.]\n\n${input.task.trim()}`;
  }
  return `[Task from ${input.botName}, a Paseo bot on host ${input.hostLabel}, not from a human. You are already running on target host ${input.targetHost} in the assigned workspace. Use the local shell here. Do not look up or reconnect to the host via Paseo. Work only in ${input.where}. When you finish, end with a short summary of what you did and the result. If you need a decision, end your turn with the question stated clearly; the bot will answer here.]\n\n${input.task.trim()}`;
}

export interface DelegateInput {
  project?: string;
  workspace?: string;
  task: string;
  title?: string;
  requestKey?: string;
  provider?: string;
  model?: string;
  thinking?: string;
  wait?: boolean;
}

export interface DispatchTarget {
  link: ProjectLink | null;
  serverId: string;
  hostLabel: string;
  projectName: string;
  env: string;
  workspace?: ResolvedWorkspace;
  /** Explicit workspace id (fleet admin targets without a link). */
  workspaceId?: string;
  maxConcurrent: number;
  purpose?: "task" | "bootstrap";
  setup?: Dispatch["setup"];
}

export interface DelegateResult {
  row: Dispatch;
  reused: boolean;
  note: string | null;
  /** For a setup agent started again: the earlier attempt that had ended. */
  retryOf?: Dispatch | null;
}

/** Starts a remote agent for a target. The guard has already passed. */
export async function startDispatch(services: RemoteServices, requester: Requester, target: DispatchTarget, input: DelegateInput): Promise<DelegateResult> {
  const { hosts, dispatches } = services;
  const self = await hosts.selfInfo();
  const prepared = await hosts.use(target.serverId, async (api) => {
    const provider = await resolveProvider(api, input, target.link, requester.bot);
    // Opening the project root workspace when none is open is part of dispatching, not "manage".
    const workspace = target.workspace ?? (target.link ? await resolveWorkspace(api, target.link, input.workspace, true) : { id: target.workspaceId!, name: "" });
    return { workspace, provider };
  });
  const requestKey = input.requestKey?.trim() || `auto:${newUuid()}`;
  const targetKey = target.link?.id ?? `${target.serverId}/${prepared.workspace.id}`;
  const identity = (attempt: number) => dispatchIdentity({ botId: requester.bot.id, chatId: requester.chatId, target: targetKey, requestKey: attempt ? `${requestKey}#retry-${attempt}` : requestKey });
  const { thinking } = prepared.provider;
  const provider = `${prepared.provider.provider}/${prepared.provider.model}`;
  const digest = sha([input.task, prepared.workspace.id, input.title ?? "", ...(thinking ? [thinking] : [])].join("\0"));
  const task = redactSecrets(input.task);
  const title = foldText(redactSecrets(input.title?.trim() || task), 80);
  const now = new Date().toISOString();

  // Claim the identity and a concurrency slot in one write.
  const claim = await dispatches.change((rows): { kind: "new" | "existing"; row: Dispatch; retryOf: Dispatch | null } => {
    const setup = target.setup;
    if (setup) {
      const active = rows.find((row) => row.serverId === target.serverId && row.setup?.pathHash === setup.pathHash && isActiveDispatch(row.state));
      if (active) return { kind: "existing", row: active, retryOf: null };
    }
    let attempt = 0;
    let ident = identity(0);
    let existing = rows.find((row) => row.id === ident.id);
    if (existing && existing.digest !== digest) throw new RemoteError("REQUEST_KEY_CONFLICT", "This request_key was already used for a different task. Use a new request_key for new work.");
    // A setup agent that has ended (failed, finished without creating the folder, stopped, lost) may be
    // retried by calling again: each retry is a new remote request. An active one is never doubled.
    let retryOf: Dispatch | null = null;
    while (existing && target.purpose === "bootstrap" && !isActiveDispatch(existing.state) && attempt < 100) {
      retryOf = existing;
      ident = identity(++attempt);
      existing = rows.find((row) => row.id === ident.id);
    }
    if (existing) return { kind: "existing", row: existing, retryOf: null };
    const busy = rows.filter((row) => isActiveDispatch(row.state) && (target.link ? row.linkId === target.link.id : row.serverId === target.serverId && row.workspaceId === prepared.workspace.id)).length;
    if (busy >= target.maxConcurrent) throw new RemoteError("MAX_CONCURRENT", `${busy} of ${target.maxConcurrent} agents are already active there. Wait for a report, or stop one with stop_agent.`);
    const row: Dispatch = {
      id: ident.id, idempotencyKey: ident.idempotencyKey, digest, botId: requester.bot.id, chatId: requester.chatId, linkId: target.link?.id ?? null,
      serverId: target.serverId, hostLabel: target.hostLabel, workspaceId: prepared.workspace.id, workspaceName: prepared.workspace.name,
      projectName: target.projectName, env: target.env, agentId: null, title, task: foldText(task, 2000), purpose: target.purpose ?? "task", setup: target.setup,
      state: "pending", stateReason: null, turns: 0, followUps: 0, lastReply: null, pendingPermission: null, misses: 0, offlineSince: null, offlineNotified: false,
      provider, ...(thinking ? { thinking } : {}), notices: [], createdAt: now, updatedAt: now,
    };
    rows.push(row);
    return { kind: "new", row, retryOf };
  });
  if (claim.kind === "existing") {
    if (claim.row.agentId || claim.row.state !== "unknown" || target.purpose === "bootstrap") return { row: claim.row, reused: true, note: null, retryOf: null };
    if (claim.row.provider !== provider) throw new RemoteError("REQUEST_KEY_CONFLICT", `Dispatch ${claim.row.id} already requested ${claim.row.provider}. Check that dispatch before changing models.`);
  }
  const { id, idempotencyKey } = claim.row;

  const where = `${target.projectName || "the project"}${target.env ? ` (${target.env})` : ""}, workspace ${prepared.workspace.name || prepared.workspace.id}`;
  // Keep the first inline wait under the same ownership as creation. Otherwise
  // the background loop can deliver a second copy of the result to this chat.
  services.watcher.beginCreate(id);
  let confirmed = false;
  try {
    let handle;
    try {
      handle = await hosts.use(target.serverId, (api) => api.workspaces.ref(prepared.workspace.id).agents.create({
        idempotencyKey,
        config: { provider, ...(thinking ? { thinkingOptionId: thinking } : {}), ...(target.link?.defaults.modeId ? { modeId: target.link.defaults.modeId } : {}) },
        prompt: workerPrompt({ botName: requester.bot.name, hostLabel: self.label, targetHost: target.hostLabel, where, task: input.task, purpose: target.purpose }),
        title: `${requester.bot.name}: ${title}`.slice(0, 200),
        labels: { [DISPATCH_LABEL]: id, [DISPATCHED_BY_LABEL]: requester.bot.id, [ORIGIN_LABEL]: self.serverId, ...(target.link ? { [LINK_LABEL]: target.link.id } : {}), ...(target.purpose === "bootstrap" ? { [PURPOSE_LABEL]: "bootstrap" } : {}) },
        metadata: { [DISPATCH_METADATA]: { dispatchId: id, botId: requester.bot.id, botName: requester.bot.name, chatId: requester.chatId, linkId: target.link?.id ?? null, title } },
        parent: { serverId: self.serverId, agentId: requester.chatId },
        background: false,
      }), { checkOnline: false });
    } catch (error) {
      const kind = classifyRemoteError(error);
      if (kind === "key_conflict") {
        const reason = redactSecrets(error instanceof Error ? error.message : String(error));
        await dispatches.patch(id, (current) => (current.agentId ? null : { ...current, state: "failed", stateReason: reason })).catch(() => undefined);
        throw new RemoteError("REQUEST_KEY_CONFLICT", "The host already has this request with different content. Use a new request_key.");
      }
      if (["outcome_unknown", "transport", "host_offline", "local_disconnected"].includes(kind)) {
        const row = await dispatches.patch(id, (current) => ({ ...current, state: "unknown", stateReason: redactSecrets(error instanceof Error ? error.message : String(error)) }));
        return { row: row ?? claim.row, reused: false, note: "OUTCOME_UNKNOWN", retryOf: claim.retryOf };
      }
      // The host refused it (bad provider, missing workspace...): nothing was started.
      const reason = redactSecrets(error instanceof Error ? error.message : String(error));
      await dispatches.patch(id, (current) => ({ ...current, state: "failed", stateReason: reason }));
      throw new RemoteError("CREATE_FAILED", `Dispatch ${id} on ${target.hostLabel} failed to start (${provider}): ${reason}`);
    }
    const confirmedAt = new Date().toISOString();
    const row = await dispatches.patch(id, (current) => {
      // The host confirmed the agent. A row a reconcile pass gave up on meanwhile is active again.
      if (current.state === "lost") return recoverLost(current, handle.id, confirmedAt);
      return { ...current, agentId: handle.id, state: current.state === "pending" || current.state === "unknown" ? "dispatched" : current.state, stateReason: current.state === "pending" || current.state === "unknown" ? null : current.stateReason, misses: 0 };
    }, confirmedAt).catch(() => null);
    // The host accepted the request. Keep the original claim active so the watcher can recover the id by label.
    if (!row) return { row: { ...claim.row, state: "dispatched", agentId: handle.id }, reused: false, note: "AGENT_ID_UNSAVED", retryOf: claim.retryOf };
    confirmed = true;
    if (row.notices.some((notice) => !notice.sent && !notice.orphaned)) await services.watcher.deliver(row).catch(() => undefined);
    if (target.purpose !== "bootstrap") await services.record([{ botId: requester.bot.id, linkId: target.link?.id ?? null, serverId: target.serverId, hostLabel: target.hostLabel, projectName: target.projectName, env: target.env, kind: "dispatch_started", workspaceId: prepared.workspace.id, workspaceName: prepared.workspace.name || null, agentId: handle.id, source: "bot", title: `dispatched "${title}"`, summary: foldText(task, 300), at: now }]).catch(() => undefined);
    const result = input.wait && claim.kind === "new"
      ? await checkDispatch(services, requester.bot, id, true, requester.chatId).then((checked) => checked.row, () => row)
      : row;
    return { row: result, reused: claim.kind === "existing", note: prepared.provider.note, retryOf: claim.retryOf };
  } finally {
    services.watcher.endCreate(id);
    if (confirmed) services.watcher.track(id);
  }
}

/** A dispatch of this bot by dispatch id or remote agent id. */
export async function myDispatch(services: RemoteServices, bot: Bot, ref: string): Promise<Dispatch> {
  const key = ref.trim();
  const rows = await services.dispatches.all();
  const matches = rows.filter((candidate) => candidate.agentId === key);
  const exact = rows.find((candidate) => candidate.id === key);
  if (!exact && matches.length > 1) throw new RemoteError("AMBIGUOUS", "More than one dispatch has this remote agent id. Use a dispatch id.");
  const row = exact ?? matches[0];
  if (!row) throw new RemoteError("NOT_FOUND", `There's no dispatch "${ref}". list_my_agents shows yours.`);
  if (row.botId !== bot.id) throw new RemoteError("NOT_MINE", "That agent was started by another bot. Don't retry.");
  return row;
}

/** Sends a follow-up to a dispatched agent; the watcher confirms when a new turn starts. */
export async function messageDispatch(services: RemoteServices, bot: Bot, ref: string, text: string, requestKey?: string): Promise<Dispatch> {
  const { id } = await myDispatch(services, bot, ref);
  return services.watcher.steer(id, () => sendFollowUp(services, bot, id, text, requestKey));
}

async function sendFollowUp(services: RemoteServices, bot: Bot, ref: string, text: string, requestKey?: string): Promise<Dispatch> {
  const row = await myDispatch(services, bot, ref);
  if (["interrupted", "stopped", "lost"].includes(row.state)) throw new RemoteError("AGENT_CLOSED", `That agent is ${row.state}. Start a new one with delegate_task.`);
  if (!row.agentId) throw new RemoteError("OUTCOME_UNKNOWN", "That dispatch isn't confirmed on its host yet. Wait for its report.");
  let maxConcurrent = 4;
  if (row.linkId) {
    const link = await services.links.get(row.linkId);
    if (!link || link.botId !== bot.id || link.serverId !== row.serverId) throw new RemoteError("NOT_ALLOWED", "The original project link is no longer available.");
    if (!link.allow.includes("dispatch")) throw new RemoteError("NOT_ALLOWED", `${linkLabel(link)} doesn't allow starting or steering agents.`);
    maxConcurrent = link.maxConcurrentAgents;
  } else if (!bot.fleetAdmin) {
    throw new RemoteError("NOT_ALLOWED", "Steering agents outside linked projects requires fleet admin access.");
  }
  const agentId = row.agentId;
  const key = requestKey?.trim();
  const messageId = `${row.id}:msg:${sha(key || newUuid()).slice(0, 16)}`;
  const digest = sha(text.trim());
  const unknown = () => new RemoteError("OUTCOME_UNKNOWN", "The host may have accepted this follow-up. Check the agent and its queue before sending another message.");

  const previous = row.followUpKeys?.[messageId];
  if (previous) {
    if (previous.digest !== digest) throw new RemoteError("MESSAGE_KEY_CONFLICT", "This request_key was already used for a different message. Use a new one.");
    if (!previous.confirmed) throw unknown();
    return row;
  }
  if (row.wake) throw unknown();
  const before = await services.hosts.use(row.serverId, async (api) => (await api.agents.ref(agentId).refresh())?.agent as AgentView | undefined);
  if (!before) throw new RemoteError("NOT_FOUND", "The remote agent no longer exists.");

  // Reserve both a slot and the report identity before the remote call can take effect.
  const claim = await services.dispatches.change((rows) => {
    const current = rows.find((item) => item.id === row.id);
    if (!current || ["stopped", "lost", "interrupted"].includes(current.state)) throw new RemoteError("AGENT_CLOSED", "This dispatch is closed.");
    if (!isActiveDispatch(current.state)) {
      const busy = rows.filter((other) => isActiveDispatch(other.state) && (row.linkId ? other.linkId === row.linkId : other.serverId === row.serverId && other.workspaceId === row.workspaceId)).length;
      if (busy >= maxConcurrent) throw new RemoteError("MAX_CONCURRENT", `${busy} of ${maxConcurrent} agents are already active there. Wait for a report, or stop one with stop_agent.`);
    }
    const original = { state: current.state, followUps: current.followUps, followUpKeys: current.followUpKeys, wake: current.wake };
    if (current.state === "done" || current.state === "failed") {
      current.wake = { previous: current.state, lastUserMessageAt: before.lastUserMessageAt ?? null };
      current.state = "unknown";
    } else if (current.state !== "needs_input") current.state = "running";
    current.followUps++;
    if (key) current.followUpKeys = { ...current.followUpKeys, [messageId]: { digest, confirmed: false } };
    current.updatedAt = new Date().toISOString();
    return original;
  });
  let attempted = false;
  try {
    await services.hosts.use(row.serverId, async (api) => {
      const ref = api.agents.ref(agentId);
      try {
        attempted = true;
        await ref.send(`[Follow-up from ${bot.name}, not from a human.]\n\n${text.trim()}`, { activeTurnBehavior: "queue", messageId });
      } catch (error) {
        if (classifyRemoteError(error) === "key_conflict") throw new RemoteError("MESSAGE_KEY_CONFLICT", "This request_key was already used for a different message. Use a new one.");
        throw error;
      }
    });
  } catch (error) {
    if (!attempted || !["outcome_unknown", "transport", "host_offline", "local_disconnected"].includes(classifyRemoteError(error))) {
      await services.dispatches.patch(row.id, (current) => ({ ...current, ...claim }));
    } else {
      services.watcher.track(row.id);
      throw unknown();
    }
    throw error;
  }
  const saved = await services.dispatches.patch(row.id, (current) => ({
    // A queue receipt confirms delivery, not the start of a new turn. Keep the
    // previous timestamp until the watcher sees that the agent has advanced.
    ...current, stateReason: null, misses: 0,
    ...(current.wake ? { wake: { ...current.wake, confirmed: true } } : {}),
    ...(key ? { followUpKeys: { ...current.followUpKeys, [messageId]: { digest, confirmed: true } } } : {}),
  })).catch(() => null);
  services.watcher.track(row.id);
  if (!saved) throw unknown();
  return saved;
}

/** Reads the agent now and folds it into the ledger; with `wait`, up to 50 s for its turn to finish. */
export async function checkDispatch(services: RemoteServices, bot: Bot, ref: string, wait: boolean, chatId?: string): Promise<{ row: Dispatch; reply: string | null; stale: boolean }> {
  let row = await myDispatch(services, bot, ref);
  if (!row.agentId) return { row, reply: row.lastReply, stale: false };
  const agentId = row.agentId;
  try {
    const result = await services.hosts.use(row.serverId, async (api) => {
      if (wait && ["dispatched", "running"].includes(row.state)) {
        const finished = await waitForTurn(api, agentId, WAIT_MS);
        if (finished) return finished;
      }
      const snapshot = (await api.agents.ref(agentId).refresh())?.agent as AgentView | undefined;
      if (!snapshot) return { kind: "missing" as const };
      const reply = await lastReply(api, agentId).catch(() => null);
      return { kind: "snapshot" as const, agent: snapshot, reply };
    });
    // An inline result only replaces a report to the same chat.
    const applied = await services.watcher.apply(row.id, result, { inline: chatId === row.chatId, followUps: row.followUps });
    row = applied ?? row;
    if (row.wake) return { row, reply: null, stale: false };
    const reply = "reply" in result ? result.reply ?? row.lastReply : row.lastReply;
    return { row, reply: reply && redactSecrets(reply), stale: false };
  } catch (error) {
    if (!["host_offline", "transport", "local_disconnected", "outcome_unknown"].includes(classifyRemoteError(error)) && !(error instanceof RemoteError)) throw error;
    return { row, reply: row.wake ? null : row.lastReply, stale: true };
  }
}

/** Stops a dispatched agent: withdraws this bot's queued follow-ups, denies a pending permission with interrupt, else reloads to cut the turn. */
export async function stopDispatch(services: RemoteServices, bot: Bot, ref: string, archive: boolean): Promise<Dispatch> {
  const { id } = await myDispatch(services, bot, ref);
  return services.watcher.steer(id, () => stopConfirmed(services, bot, id, archive));
}

async function stopConfirmed(services: RemoteServices, bot: Bot, ref: string, archive: boolean): Promise<Dispatch> {
  const row = await myDispatch(services, bot, ref);
  if (!row.agentId) throw new RemoteError("OUTCOME_UNKNOWN", "No confirmed remote agent id. Nothing was stopped or archived. Check again after reconciliation.");
  const agentId = row.agentId;
  await services.hosts.use(row.serverId, async (api) => {
    const handle = api.agents.ref(agentId);
    const snapshot = (await handle.refresh())?.agent as AgentView | undefined;
    if (!snapshot) throw new RemoteError("NOT_FOUND", "The remote agent could not be found. Stop and archive are unconfirmed.");
    if (snapshot.archivedAt) return;
    let current = snapshot;
    for (let attempt = 0; attempt < 3; attempt++) {
      const withdrawn = await withdrawFollowUps(handle, row.id);
      const permission = current.pendingPermissions?.[0];
      if (permission) await handle.respondToPermission({ requestId: permission.id, response: { behavior: "deny", message: `Stopped by ${bot.name}.`, interrupt: true } as never });
      else if (current.status === "running" || current.status === "initializing") await handle.reload();
      if (!withdrawn) throw new RemoteError("STOP_UNCONFIRMED", "Could not verify or withdraw queued follow-ups. They may still run. Check the host and retry stop_agent.");
      const after = (await handle.refresh())?.agent as AgentView | undefined;
      if (!after) throw new RemoteError("STOP_UNCONFIRMED", "The agent disappeared before its stop could be confirmed.");
      current = after;
      if (!current.pendingPermissions?.length && ["idle", "error", "closed"].includes(current.status ?? "")) break;
      if (attempt === 2) throw new RemoteError("STOP_UNCONFIRMED", "The agent may still be running. Check the host and retry stop_agent.");
    }
    if (!(await withdrawFollowUps(handle, row.id, true))) throw new RemoteError("STOP_UNCONFIRMED", "Could not confirm an empty follow-up queue after interrupt. Retry stop_agent.");
    if (archive) await handle.archive();
  });
  const saved = await services.dispatches.patch(row.id, (current) => ({ ...current, state: "stopped", wake: undefined, stateReason: `Stopped by ${bot.name}.`, pendingPermission: null }));
  return saved ?? row;
}

/** Always attempt the interrupt even if the queue API fails. */
async function withdrawFollowUps(handle: unknown, dispatchId: string, verifyOnly = false): Promise<boolean> {
  const queue = (handle as { queue?: { list(): Promise<{ items: { id: string }[] }>; withdraw(id: string): Promise<{ withdrawn: boolean }> } }).queue;
  if (!queue) return false;
  const ours = (item: { id: string }) => item.id.startsWith(`${dispatchId}:msg:`);
  try {
    const items = (await queue.list()).items.filter(ours);
    if (verifyOnly) return items.length === 0;
    for (const item of items) if (!(await queue.withdraw(item.id)).withdrawn) return false;
    return true;
  } catch {
    return false;
  }
}

/** One line per dispatch for tools and prompts. */
export function describeDispatch(row: Dispatch): string {
  const age = Math.round((Date.now() - Date.parse(row.updatedAt)) / 60_000);
  return `- ${row.id} · ${row.projectName || "project"}@${row.env || row.hostLabel} · "${row.title}" · ${row.state}${row.pendingPermission ? ` (needs approval: ${row.pendingPermission.title})` : ""}${row.stateReason && row.state !== "done" ? ` — ${foldText(row.stateReason, 120)}` : ""} · agent ${row.agentId ?? "?"} · ${age}m ago`;
}
