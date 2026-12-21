import type { Bot } from "../../shared/bot";
import { defaultModelId } from "../../shared/bot";
import { foldText } from "../../shared/activity";
import { DISPATCHED_BY_LABEL, DISPATCH_LABEL, DISPATCH_METADATA, LINK_LABEL, ORIGIN_LABEL, PURPOSE_LABEL, isActiveDispatch, linkLabel, type Dispatch, type ProjectLink } from "../../shared/projects";
import { newUuid } from "../../shared/uuid";
import type { PaseoApi } from "../paseo";
import { workspaceName } from "./discovery";
import { RemoteError, classifyRemoteError } from "./hosts";
import type { RemoteServices } from "./index";
import { dispatchIdentity, sha, type AgentView } from "./states";
import { lastReply } from "./watcher";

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
  const exact = links.find((link) => link.id.toLowerCase() === wanted || linkLabel(link).toLowerCase() === wanted || `${link.projectName}@${link.hostLabel}`.toLowerCase() === wanted);
  if (exact) return exact;
  const matches = links.filter((link) => [link.env, link.hostLabel, link.projectName, link.serverId].some((value) => value && value.toLowerCase() === wanted));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) throw new RemoteError("AMBIGUOUS", `"${ref}" matches ${matches.map((link) => `${linkLabel(link)} (${link.id})`).join(", ")}. Use one of those.`);
  throw new RemoteError("NOT_LINKED", `No linked project copy "${ref}". Yours: ${links.map((link) => `${linkLabel(link)} (${link.id})`).join(", ")}.`);
}

interface ResolvedWorkspace { id: string; name: string }

/** The workspace to run in: the named one, the link's default, the project root's, or a new one at the root. */
export async function resolveWorkspace(api: PaseoApi, link: ProjectLink, ref: string | undefined, allowCreate: boolean): Promise<ResolvedWorkspace> {
  const { entries } = await api.workspaces.list({ filter: { projectId: link.projectId, includeBackground: false } });
  const live = (entries as unknown as { id: string; projectId: string | null; title?: string | null; name?: string | null; workspaceDirectory?: string | null; archivedAt?: string | null }[]).filter((workspace) => workspace.projectId === link.projectId && !workspace.archivedAt);
  const named = (workspace: (typeof live)[number]) => ({ id: workspace.id, name: workspaceName(workspace) });
  if (ref?.trim()) {
    const key = ref.trim().toLowerCase();
    const found = live.find((workspace) => workspace.id === ref.trim()) ?? live.find((workspace) => workspaceName(workspace).toLowerCase() === key || (workspace.name ?? "").toLowerCase() === key);
    if (!found) throw new RemoteError("NO_WORKSPACE", `No workspace "${ref}" in ${linkLabel(link)}. Its workspaces: ${live.map((workspace) => workspaceName(workspace)).join(", ") || "none"}.`);
    return named(found);
  }
  const preferred = live.find((workspace) => workspace.id === link.defaultWorkspaceId)
    ?? live.find((workspace) => (workspace.workspaceDirectory ?? "").replace(/\/+$/, "") === (link.rootPath ?? "").replace(/\/+$/, ""))
    ?? live[0];
  if (preferred) return named(preferred);
  if (!allowCreate || !link.rootPath) throw new RemoteError("NO_WORKSPACE", `${linkLabel(link)} has no open workspace.`);
  const handle = await api.workspaces.open(link.rootPath);
  return { id: handle.id, name: handle.name ?? link.projectName ?? "main" };
}

/** provider/model for the remote agent: explicit, the link's default, the bot's own provider, else the host's first. */
export async function resolveProvider(api: PaseoApi, wanted: { provider?: string | null; model?: string | null }, link: Pick<ProjectLink, "defaults"> | null, bot: Bot): Promise<{ provider: string; model: string; note: string | null }> {
  let snapshot = await api.providers.snapshot();
  // Right after a daemon starts, provider discovery may still be running.
  if (!snapshot.entries.some((entry) => ((entry as { models?: unknown[] }).models?.length ?? 0) > 0)) snapshot = await api.providers.waitForReady({ timeoutMs: 15_000 }).catch(() => snapshot);
  const entries = snapshot.entries as unknown as { provider: string; enabled?: boolean; status?: string; models?: { id: string; isDefault?: boolean; isSelectable?: boolean }[] }[];
  const usable = entries.filter((entry) => entry.enabled !== false && (entry.models?.length ?? 0) > 0);
  const order = [wanted.provider, link?.defaults.provider, bot.provider].filter((value): value is string => Boolean(value));
  let note: string | null = null;
  let chosen = order.map((name) => usable.find((entry) => entry.provider === name)).find(Boolean);
  if (!chosen) {
    if (wanted.provider) throw new RemoteError("NO_PROVIDER", `Provider ${wanted.provider} isn't available on that host. Available: ${usable.map((entry) => entry.provider).join(", ") || "none"}.`);
    chosen = usable[0];
    if (!chosen) throw new RemoteError("NO_PROVIDER", "That host has no agent provider with models.");
    note = `Used provider ${chosen.provider}: ${order.join(", ") || "the default"} isn't available on that host.`;
  }
  const model = (wanted.model && chosen.provider === (wanted.provider ?? chosen.provider) ? wanted.model : null)
    ?? (link?.defaults.provider === chosen.provider ? link.defaults.model : null)
    ?? (bot.provider === chosen.provider ? bot.model : null)
    ?? defaultModelId(chosen.models ?? []);
  if (!model) throw new RemoteError("NO_PROVIDER", `${chosen.provider} has no models on that host.`);
  return { provider: chosen.provider, model, note };
}

export function workerPrompt(input: { botName: string; hostLabel: string; where: string; task: string; purpose?: "task" | "bootstrap" }): string {
  return `[Task from ${input.botName}, a Paseo bot on host ${input.hostLabel}, not from a human. Work only in ${input.where}. When you finish, end with a short summary of what you did and the result. If you need a decision, end your turn with the question stated clearly; the bot will answer here.]\n\n${input.task.trim()}`;
}

export interface DelegateInput {
  project?: string;
  workspace?: string;
  task: string;
  title?: string;
  requestKey?: string;
  provider?: string;
  model?: string;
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
}

export interface DelegateResult {
  row: Dispatch;
  reused: boolean;
  note: string | null;
}

/** Starts a remote agent for a target. The guard has already passed. */
export async function startDispatch(services: RemoteServices, requester: Requester, target: DispatchTarget, input: DelegateInput): Promise<DelegateResult> {
  const { hosts, dispatches } = services;
  const self = await hosts.selfInfo();
  const prepared = await hosts.use(target.serverId, async (api) => {
    // Opening the project root workspace when none is open is part of dispatching, not "manage".
    const workspace = target.workspace ?? (target.link ? await resolveWorkspace(api, target.link, input.workspace, true) : { id: target.workspaceId!, name: "" });
    const provider = await resolveProvider(api, { provider: input.provider ?? null, model: input.model ?? null }, target.link, requester.bot);
    return { workspace, provider };
  });
  const requestKey = input.requestKey?.trim() || `auto:${newUuid()}`;
  const targetKey = target.link?.id ?? `${target.serverId}/${prepared.workspace.id}`;
  const { id, idempotencyKey } = dispatchIdentity({ botId: requester.bot.id, chatId: requester.chatId, target: targetKey, requestKey });
  const digest = sha([input.task, prepared.workspace.id, input.title ?? ""].join("\0"));
  const title = foldText(input.title?.trim() || input.task, 80);
  const now = new Date().toISOString();

  // Claim the identity and a concurrency slot in one write.
  const claim = await dispatches.change((rows): { kind: "new" | "existing"; row: Dispatch } => {
    const existing = rows.find((row) => row.id === id);
    if (existing) {
      if (existing.digest !== digest) throw new RemoteError("REQUEST_KEY_CONFLICT", "This request_key was already used for a different task. Use a new request_key for new work.");
      return { kind: "existing", row: existing };
    }
    const busy = rows.filter((row) => isActiveDispatch(row.state) && (target.link ? row.linkId === target.link.id : row.serverId === target.serverId && row.workspaceId === prepared.workspace.id)).length;
    if (busy >= target.maxConcurrent) throw new RemoteError("MAX_CONCURRENT", `${busy} of ${target.maxConcurrent} agents are already active there. Wait for a report, or stop one with stop_agent.`);
    const row: Dispatch = {
      id, idempotencyKey, digest, botId: requester.bot.id, chatId: requester.chatId, linkId: target.link?.id ?? null,
      serverId: target.serverId, hostLabel: target.hostLabel, workspaceId: prepared.workspace.id, workspaceName: prepared.workspace.name,
      projectName: target.projectName, env: target.env, agentId: null, title, task: foldText(input.task, 2000), purpose: target.purpose ?? "task",
      state: "pending", stateReason: null, turns: 0, lastReply: null, pendingPermission: null, misses: 0, offlineSince: null, offlineNotified: false,
      provider: `${prepared.provider.provider}/${prepared.provider.model}`, notices: [], createdAt: now, updatedAt: now,
    };
    rows.push(row);
    return { kind: "new", row };
  });
  if (claim.kind === "existing" && !["pending", "unknown"].includes(claim.row.state)) return { row: claim.row, reused: true, note: null };

  const where = `${target.projectName || "the project"}${target.env ? ` (${target.env})` : ""}, workspace ${prepared.workspace.name || prepared.workspace.id}`;
  try {
    const handle = await hosts.use(target.serverId, (api) => api.workspaces.ref(prepared.workspace.id).agents.create({
      idempotencyKey,
      config: { provider: `${prepared.provider.provider}/${prepared.provider.model}`, ...(target.link?.defaults.modeId ? { modeId: target.link.defaults.modeId } : {}) },
      prompt: workerPrompt({ botName: requester.bot.name, hostLabel: self.label, where, task: input.task, purpose: target.purpose }),
      title: `${requester.bot.name}: ${title}`.slice(0, 200),
      labels: { [DISPATCH_LABEL]: id, [DISPATCHED_BY_LABEL]: requester.bot.id, [ORIGIN_LABEL]: self.serverId, ...(target.link ? { [LINK_LABEL]: target.link.id } : {}), ...(target.purpose === "bootstrap" ? { [PURPOSE_LABEL]: "bootstrap" } : {}) },
      metadata: { [DISPATCH_METADATA]: { dispatchId: id, botId: requester.bot.id, botName: requester.bot.name, chatId: requester.chatId, linkId: target.link?.id ?? null, title } },
      parent: { serverId: self.serverId, agentId: requester.chatId },
      background: false,
    }), { checkOnline: false });
    const row = await dispatches.patch(id, (current) => ({ ...current, agentId: handle.id, state: current.state === "pending" || current.state === "unknown" ? "dispatched" : current.state, stateReason: null }));
    await services.record([{ botId: requester.bot.id, linkId: target.link?.id ?? null, serverId: target.serverId, hostLabel: target.hostLabel, projectName: target.projectName, env: target.env, kind: "dispatch_started", workspaceId: prepared.workspace.id, workspaceName: prepared.workspace.name || null, agentId: handle.id, source: "bot", title: `dispatched "${title}"`, summary: foldText(input.task, 300), at: now }]).catch(() => undefined);
    services.watcher.track(id);
    return { row: row ?? claim.row, reused: claim.kind === "existing", note: prepared.provider.note };
  } catch (error) {
    const kind = classifyRemoteError(error);
    if (kind === "key_conflict") throw new RemoteError("REQUEST_KEY_CONFLICT", "The host already has this request with different content. Use a new request_key.");
    if (["outcome_unknown", "transport", "host_offline", "local_disconnected"].includes(kind)) {
      const row = await dispatches.patch(id, (current) => ({ ...current, state: "unknown", stateReason: error instanceof Error ? error.message : String(error) }));
      return { row: row ?? claim.row, reused: false, note: "OUTCOME_UNKNOWN" };
    }
    // The host refused it (bad provider, missing workspace...): nothing was started.
    await dispatches.patch(id, (current) => ({ ...current, state: "failed", stateReason: error instanceof Error ? error.message : String(error) }));
    throw error;
  }
}

/** A dispatch of this bot by dispatch id or remote agent id. */
export async function myDispatch(services: RemoteServices, bot: Bot, ref: string): Promise<Dispatch> {
  const key = ref.trim();
  const rows = await services.dispatches.all();
  const row = rows.find((candidate) => candidate.id === key) ?? rows.find((candidate) => candidate.agentId === key);
  if (!row) throw new RemoteError("NOT_FOUND", `There's no dispatch "${ref}". list_my_agents shows yours.`);
  if (row.botId !== bot.id) throw new RemoteError("NOT_MINE", "That agent was started by another bot. Don't retry.");
  return row;
}

/** Sends a follow-up to a dispatched agent; waits until the host takes it so the watcher sees the new turn. */
export async function messageDispatch(services: RemoteServices, bot: Bot, ref: string, text: string, requestKey?: string): Promise<Dispatch> {
  const row = await myDispatch(services, bot, ref);
  if (["interrupted", "stopped", "lost"].includes(row.state)) throw new RemoteError("AGENT_CLOSED", `That agent is ${row.state}. Start a new one with delegate_task.`);
  if (!row.agentId) throw new RemoteError("OUTCOME_UNKNOWN", "That dispatch isn't confirmed on its host yet. Wait for its report.");
  if (row.linkId) {
    const link = await services.links.get(row.linkId);
    if (link && !link.allow.includes("dispatch")) throw new RemoteError("NOT_ALLOWED", `${linkLabel(link)} doesn't allow starting or steering agents.`);
  }
  const agentId = row.agentId;
  const messageId = `${row.id}:msg:${sha(requestKey?.trim() || newUuid()).slice(0, 16)}`;
  await services.hosts.use(row.serverId, async (api) => {
    const ref = api.agents.ref(agentId);
    const before = (await ref.refresh())?.agent as (AgentView & { lastUserMessageAt?: string | null }) | undefined;
    if (!before) throw new RemoteError("NOT_FOUND", "The remote agent no longer exists.");
    try {
      await ref.send(`[Follow-up from ${bot.name}, not from a human.]\n\n${text.trim()}`, { activeTurnBehavior: "queue", messageId });
    } catch (error) {
      if (classifyRemoteError(error) === "key_conflict") throw new RemoteError("MESSAGE_KEY_CONFLICT", "This request_key was already used for a different message. Use a new one.");
      throw error;
    }
    // Wait (briefly) until the host has taken the message, so a finished-turn read isn't the previous turn.
    for (let attempt = 0; attempt < 20; attempt++) {
      const now = (await ref.refresh().catch(() => null))?.agent as (AgentView & { lastUserMessageAt?: string | null }) | undefined;
      if (!now || now.lastUserMessageAt !== before.lastUserMessageAt || now.status === "running" || now.status === "initializing") break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  });
  const saved = await services.dispatches.patch(row.id, (current) => ({ ...current, state: "running", pendingPermission: null, stateReason: null, misses: 0 }));
  services.watcher.track(row.id);
  return saved ?? row;
}

/** Reads the agent now and folds it into the ledger; with `wait`, up to 50 s for its turn to finish. */
export async function checkDispatch(services: RemoteServices, bot: Bot, ref: string, wait: boolean): Promise<{ row: Dispatch; reply: string | null; stale: boolean }> {
  let row = await myDispatch(services, bot, ref);
  if (!row.agentId) return { row, reply: row.lastReply, stale: true };
  const agentId = row.agentId;
  try {
    const result = await services.hosts.use(row.serverId, async (api) => {
      if (wait && ["dispatched", "running"].includes(row.state)) {
        const finished = await api.agents.ref(agentId).waitForFinish(WAIT_MS);
        if (finished.status !== "timeout") {
          const reply = finished.status === "idle" ? finished.lastMessage ?? (await lastReply(api, agentId).catch(() => null)) : null;
          return { kind: "finished" as const, status: finished.status, reply, error: finished.error, agent: (finished.final as AgentView | null) ?? null };
        }
      }
      const snapshot = (await api.agents.ref(agentId).refresh())?.agent as AgentView | undefined;
      if (!snapshot) return { kind: "missing" as const };
      const reply = await lastReply(api, agentId).catch(() => null);
      return { kind: "snapshot" as const, agent: snapshot, reply };
    });
    // The tool shows the reply itself, so a report for the same turn is marked delivered.
    const applied = await services.watcher.apply(row.id, result, { inline: true });
    row = applied ?? row;
    return { row, reply: "reply" in result ? result.reply ?? row.lastReply : row.lastReply, stale: false };
  } catch (error) {
    if (classifyRemoteError(error) !== "host_offline" && !(error instanceof RemoteError)) throw error;
    return { row, reply: row.lastReply, stale: true };
  }
}

/** Stops a dispatched agent: denies a pending permission with interrupt, else reloads to cut the turn. */
export async function stopDispatch(services: RemoteServices, bot: Bot, ref: string, archive: boolean): Promise<Dispatch> {
  const row = await myDispatch(services, bot, ref);
  if (row.state === "stopped") return row;
  if (row.agentId) {
    const agentId = row.agentId;
    await services.hosts.use(row.serverId, async (api) => {
      const handle = api.agents.ref(agentId);
      const snapshot = (await handle.refresh())?.agent as AgentView | undefined;
      const permission = snapshot?.pendingPermissions?.[0];
      if (permission) await handle.respondToPermission({ requestId: permission.id, response: { behavior: "deny", message: `Stopped by ${bot.name}.`, interrupt: true } as never });
      else if (snapshot && (snapshot.status === "running" || snapshot.status === "initializing")) await handle.reload();
      if (archive && snapshot && !snapshot.archivedAt) await handle.archive();
    });
  }
  const saved = await services.dispatches.patch(row.id, (current) => ({ ...current, state: "stopped", stateReason: `Stopped by ${bot.name}.`, pendingPermission: null }));
  return saved ?? row;
}

/** One line per dispatch for tools and prompts. */
export function describeDispatch(row: Dispatch): string {
  const age = Math.round((Date.now() - Date.parse(row.updatedAt)) / 60_000);
  return `- ${row.id} · ${row.projectName || "project"}@${row.env || row.hostLabel} · "${row.title}" · ${row.state}${row.pendingPermission ? ` (needs approval: ${row.pendingPermission.title})` : ""}${row.stateReason && row.state !== "done" ? ` — ${foldText(row.stateReason, 120)}` : ""} · agent ${row.agentId ?? "?"} · ${age}m ago`;
}
