import { posix } from "node:path";
import { isGitHubHost, parseGitRemoteLocation } from "@getpaseo/protocol/git-remote";
import { z } from "zod";
import { foldText, redactSecrets } from "../../shared/activity";
import { isBotActive, isBotLocal, type Bot } from "../../shared/bot";
import { LINK_ACTIONS, countedNames, isActiveDispatch, linkLabel, type Dispatch, type ProjectLink } from "../../shared/projects";
import { bestGroup, byIdOrName, candidateRef, findHostWorkspace, groupCandidates, readHostProjects, resolveHost, visibleWorkspaces, workspaceName } from "../remote/discovery";
import { checkDispatch, describeDispatch, messageDispatch, resolveLink, startDispatch, stopDispatch, type DispatchTarget } from "../remote/dispatch";
import { sha } from "../remote/states";
import { RemoteError } from "../remote/hosts";
import { guardDefaults, type RemoteServices } from "../remote/index";
import { activityLine } from "../remote/memory";
import { capWorkspaces } from "../remote/observer";
import { defineTool, type ToolCaller } from "./mcp";

// Project tools: a bot leads a project whose copies live on several Paseo hosts.
// It finds and links them, starts and steers coding agents there, and keeps
// what it learns in notes that feed its memory. Fleet admins (the Bot Builder)
// can also create projects and workspaces anywhere and link projects to other bots.

const REPLY_MAX = 6_000;

const local = ({ bot }: ToolCaller) => isBotLocal(bot);
const fleetAdmin = ({ bot }: ToolCaller) => isBotLocal(bot) && bot.fleetAdmin === true;

function services(caller: ToolCaller): RemoteServices {
  return caller.host.requireRemote();
}

/** A fleet admin may act for another bot; everyone else only for themselves. */
async function subject(caller: ToolCaller, ref: string | undefined): Promise<Bot> {
  if (!ref?.trim()) return caller.bot;
  const bots = (await caller.host.bots()).filter(isBotActive);
  const found = byIdOrName(bots, ref, (bot) => [bot.name]);
  if (!found) throw new RemoteError("NO_BOT", `There's no bot "${ref}". Bots: ${bots.map((bot) => bot.name).join(", ")}.`);
  if (found.id !== caller.bot.id && caller.bot.fleetAdmin !== true) throw new RemoteError("NOT_ALLOWED", "Only a fleet admin bot (the Bot Builder) can manage another bot's projects.");
  const name = found.name;
  if (!isBotLocal(found)) throw new RemoteError("NOT_ALLOWED", `${name} runs on another host; its projects are managed there.`);
  return found;
}

function linkLine(link: ProjectLink, rows: readonly Dispatch[]): string {
  const active = rows.filter((row) => row.linkId === link.id && isActiveDispatch(row.state)).length;
  const workspaces = link.workspaces.filter((workspace) => !workspace.archived);
  return [
    `- ${linkLabel(link)} [${link.id}] · host ${link.hostLabel || link.serverId} (${link.status}${link.statusReason ? `: ${foldText(link.statusReason, 80)}` : ""}) · ${link.rootPath ?? "?"} · allows ${["read", ...link.allow].join("+")} · agents ${active}/${link.maxConcurrentAgents}${link.defaults.provider ? ` · provider ${link.defaults.provider}${link.defaults.model ? `/${link.defaults.model}` : ""}` : ""}`,
    link.purpose ? `  purpose: ${link.purpose}` : "",
    link.notes ? `  notes: ${foldText(link.notes, 600)}` : "",
    workspaces.length ? `  workspaces: ${workspaces.map((workspace) => `${workspace.name} [${workspace.id}]${workspace.branch ? ` (${workspace.branch})` : ""}${workspace.notes ? ` — ${foldText(workspace.notes, 400)}` : ""}`).join("; ")}` : "",
  ].filter(Boolean).join("\n");
}

function dispatchJson(row: Dispatch, extra: Record<string, unknown> = {}): string {
  return "```json\n" + JSON.stringify({ dispatchId: row.id, agent: { serverId: row.serverId, agentId: row.agentId }, project: `${row.projectName}@${row.env || row.hostLabel}`, workspace: row.workspaceName || row.workspaceId, state: row.state, provider: row.provider, thinking: row.thinking, ...extra }, null, 2) + "\n```";
}

function clipReply(reply: string | null | undefined): string {
  const text = redactSecrets(reply?.trim() ?? "");
  if (!text) return "(no reply yet)";
  return text.length > REPLY_MAX ? `${text.slice(0, REPLY_MAX)}\n[cut at ${REPLY_MAX} characters]` : text;
}

// ---------------------------------------------------------------- read

export const listProjects = defineTool({
  name: "list_projects",
  description: "List the project copies linked to you (or, for a fleet admin, to another bot): host, env (dev/test/prod), status, workspaces, notes and active agents.",
  input: z.object({ bot: z.string().max(100).optional().describe("Fleet admins only: another bot's name or id.") }),
  available: local,
  async run({ bot: ref }, caller) {
    const target = await subject(caller, ref);
    const remote = services(caller);
    const links = await remote.links.forBot(target.id);
    if (links.length === 0) return `${target.id === caller.bot.id ? "You have" : `${target.name} has`} no linked projects. Use discover_projects, then link_projects.`;
    const rows = await remote.dispatches.all();
    return links.map((link) => linkLine(link, rows)).join("\n");
  },
});

export const discoverProjects = defineTool({
  name: "discover_projects",
  description: "Search the Paseo projects on this host and every connected host. Copies of one project on different hosts (same git remote or folder name) are grouped, with a ref for each copy to pass to link_projects. Omit query to list everything.",
  input: z.object({
    query: z.string().max(200).optional().describe("Words from the project's name, repo or folder."),
    hosts: z.array(z.string().max(100)).max(20).optional().describe("Only these hosts (label or server id)."),
  }),
  available: local,
  async run({ query, hosts }, caller) {
    const result = await services(caller).discover({ ...(query ? { query } : {}), ...(hosts ? { hosts } : {}) });
    const lines: string[] = [];
    lines.push(`Hosts: ${result.hosts.map((host) => `${host.hostLabel}${host.self ? " (this host)" : ""} ${host.status}${host.error ? ` (${foldText(host.error, 80)})` : ""}`).join("; ") || "none"}`);
    const groups = groupCandidates(result.candidates).filter((group) => !query || group.score > 0);
    if (groups.length === 0) return `${lines[0]}\nNo matching projects${query ? ` for "${query}"` : ""}.`;
    for (const group of groups.slice(0, 15)) {
      lines.push(`\n${group.name}${query ? ` (match ${Math.round(group.score * 100)}%)` : ""} — ${group.copies.length} cop${group.copies.length === 1 ? "y" : "ies"}${group.key.startsWith("remote:") ? ` · ${group.key}` : ""}`);
      for (const copy of group.copies) {
        lines.push(`- ref ${candidateRef(copy)} · host ${copy.hostLabel}${copy.self ? " (this host)" : ""} · ${copy.rootPath ?? "?"}${copy.envGuess ? ` · looks like ${copy.envGuess}` : ""} · workspaces: ${countedNames(copy.workspaces.map((workspace) => workspace.name)) || "none"}${copy.linkedBy.length ? ` · linked to ${copy.linkedBy.join(", ")}` : ""}`);
      }
    }
    lines.push("\nLink the copies you own with link_projects (refs plus env such as dev/test/prod, and a short purpose).");
    return lines.join("\n");
  },
});

export const projectActivity = defineTool({
  name: "project_activity",
  description: "Recent activity in your linked projects: your agents' results, and what people did directly on the hosts (new workspaces, agent chats).",
  input: z.object({ project: z.string().max(100).optional().describe("Link id or name@env; omit for all."), limit: z.number().int().min(1).max(100).optional() }),
  available: local,
  async run({ project, limit = 30 }, caller) {
    const remote = services(caller);
    const links = await remote.links.forBot(caller.bot.id);
    const link = project ? resolveLink(links, project) : null;
    const entries = (await remote.activity.forBot(caller.bot.id, 500)).filter((entry) => !link || entry.linkId === link.id).slice(-limit).reverse();
    if (entries.length === 0) return "No project activity recorded yet.";
    const now = new Date();
    return entries.map((entry) => activityLine(entry, now)).join("\n");
  },
});

// ---------------------------------------------------------------- links

export const linkProjects = defineTool({
  name: "link_projects",
  description: "Link project copies to you (or, for a fleet admin, to another bot) so you can work on them: pass refs from discover_projects with an env label (dev, test, prod...) and purpose, or pass query for the single best match. Multiple copies without a shared Git remote require explicit refs.",
  input: z.object({
    projects: z.array(z.object({
      ref: z.string().min(3).max(300).describe("The ref from discover_projects (serverId:projectId)."),
      name: z.string().max(100).optional().describe("Name shared by all copies (shop for shop@dev and shop@prod). Defaults to the repository or folder name."),
      env: z.string().max(24).optional().describe("Role of this copy: dev, test, staging, prod..."),
      purpose: z.string().max(1000).optional().describe("What this copy is for."),
      allow: z.array(z.enum(LINK_ACTIONS)).optional().describe("dispatch: start agents; manage: create workspaces. Default both, except read-only for a copy another bot already leads (only the user or a fleet admin can grant more there)."),
      provider: z.string().max(100).optional().describe("Provider for agents started there, if not your own."),
      model: z.string().max(200).optional(),
    })).max(30).optional(),
    query: z.string().max(200).optional().describe("Instead of refs: link every copy of the best match for these words."),
    bot: z.string().max(100).optional().describe("Fleet admins only: the bot to link them to."),
  }),
  available: local,
  async run({ projects, query, bot: ref }, caller) {
    const target = await subject(caller, ref);
    const remote = services(caller);
    let requests = (projects ?? []).map((project) => ({ ref: project.ref, ...(project.name ? { name: project.name } : {}), ...(project.env ? { env: project.env } : {}), ...(project.purpose ? { purpose: project.purpose } : {}), ...(project.allow ? { allow: project.allow } : {}), ...(project.provider || project.model ? { defaults: { provider: project.provider ?? null, model: project.model ?? null } } : {}) }));
    if (requests.length === 0) {
      if (!query?.trim()) throw new RemoteError("INVALID", "Pass projects (refs from discover_projects) or a query.");
      const found = await remote.discover({ query });
      const group = bestGroup(found.candidates);
      if (!group) {
        const groups = groupCandidates(found.candidates).filter((candidate) => candidate.score > 0).slice(0, 5);
        return groups.length
          ? `"${query}" doesn't pick one project clearly. Candidates: ${groups.map((candidate) => `${candidate.name} (${Math.round(candidate.score * 100)}%: ${candidate.copies.map((copy) => `${candidateRef(copy)} on ${copy.hostLabel}`).join(", ")})`).join("; ")}. Call link_projects again with refs.`
          : `No project matches "${query}". Use discover_projects without a query to see everything.`;
      }
      if (group.key.startsWith("name:") && group.copies.length > 1) {
        return `These folders share a name but have no shared Git remote. Nothing linked. Call link_projects with explicit refs: ${group.copies.map((copy) => `${candidateRef(copy)} on ${copy.hostLabel} (${copy.rootPath ?? "?"})`).join(", ")}.`;
      }
      requests = group.copies.map((copy) => ({ ref: candidateRef(copy), name: group.name }));
    }
    const result = await remote.link(target, requests, { canGrant: fleetAdmin(caller) });
    const who = target.id === caller.bot.id ? "You now lead" : `${target.name} now leads`;
    const lines = result.linked.length ? [`${who} ${result.linked.length} project cop${result.linked.length === 1 ? "y" : "ies"} (${result.created} new):`, ...result.linked.map((link) => `- ${linkLabel(link)} [${link.id}] on ${link.hostLabel} · ${link.rootPath ?? "?"}${link.env ? "" : " · no env label yet (set one with update_project_notes)"}`)] : ["Nothing was linked."];
    if (result.warnings.length) lines.push("Note:", ...result.warnings.map((warning) => `- ${warning}`));
    if (result.errors.length) lines.push("Problems:", ...result.errors.map((error) => `- ${error}`));
    if (result.linked.length) lines.push("Record what each copy is for with update_project_notes as you learn it.");
    return lines.join("\n");
  },
});

export const unlinkProject = defineTool({
  name: "unlink_project",
  description: "Remove one of your project links (a fleet admin can remove another bot's). Only fleet admins may force removal while agents are active or remove links with restricted permissions, non-default agent limits or pinned providers/models.",
  input: z.object({ project: z.string().min(1).max(100).describe("Link id or name@env."), force: z.boolean().optional(), bot: z.string().max(100).optional() }),
  available: local,
  async run({ project, force = false, bot: ref }, caller) {
    const target = await subject(caller, ref);
    const remote = services(caller);
    const link = resolveLink(await remote.links.forBot(target.id), project);
    await remote.unlink(target, link.id, force, { canGrant: fleetAdmin(caller) });
    return `Unlinked ${linkLabel(link)} (${link.id}). Its notes were removed with it.`;
  },
});

export const updateProjectNotes = defineTool({
  name: "update_project_notes",
  description: "Remember what a project copy or one of its workspaces is for: purpose, notes (how to build, test, deploy; caveats), env label, the default workspace, and the provider for its agents. These feed your project memory and every new chat. The agent limit can only be lowered here, and a provider or model already set can only be changed by the user (or a fleet admin).",
  input: z.object({
    project: z.string().min(1).max(100).describe("Link id or name@env."),
    purpose: z.string().max(1000).optional(),
    notes: z.string().max(6000).optional().describe("Replaces the notes."),
    append_notes: z.string().max(2000).optional().describe("Adds a line to the notes."),
    env: z.string().max(24).optional(),
    workspace: z.string().max(200).optional().describe("A workspace (id or name) whose notes to set."),
    workspace_notes: z.string().max(1000).optional(),
    default_workspace: z.string().max(200).optional().describe("Workspace (id or name) delegate_task uses by default."),
    provider: z.string().max(100).optional(),
    model: z.string().max(200).optional(),
    max_agents: z.number().int().min(1).max(8).optional().describe("Lower the number of agents allowed at once; raising it is up to the user."),
  }),
  available: local,
  async run(args, caller) {
    const remote = services(caller);
    const link = resolveLink(await remote.links.forBot(caller.bot.id), args.project);
    const limits = { ...(args.max_agents ? { maxConcurrentAgents: args.max_agents } : {}), defaults: { ...(args.provider !== undefined ? { provider: args.provider } : {}), ...(args.model !== undefined ? { model: args.model } : {}) } };
    const findWorkspace = (ref: string) => {
      const found = byIdOrName(link.workspaces, ref, (workspace) => [workspace.name]);
      if (!found) throw new RemoteError("NO_WORKSPACE", `No workspace "${ref}" known in ${linkLabel(link)}: ${link.workspaces.map((workspace) => workspace.name).join(", ") || "none yet"}.`);
      return found;
    };
    const workspace = args.workspace ? findWorkspace(args.workspace) : null;
    const defaultWorkspace = args.default_workspace ? findWorkspace(args.default_workspace) : null;
    if (args.workspace_notes !== undefined && !workspace) throw new RemoteError("INVALID", "Name the workspace whose notes to set.");
    const updated = await remote.links.update(link.id, (current) => {
      // Checked against the link inside the write, so the user's latest panel values are what count.
      if (!fleetAdmin(caller)) guardDefaults(current, limits);
      let notes = args.notes ?? current.notes;
      if (args.append_notes?.trim()) notes = `${notes ? `${notes}\n` : ""}- ${args.append_notes.trim()}`.slice(-6000);
      return {
        ...(args.purpose !== undefined ? { purpose: args.purpose } : {}),
        notes,
        ...(args.env !== undefined ? { env: args.env.trim() } : {}),
        ...(defaultWorkspace ? { defaultWorkspaceId: defaultWorkspace.id } : {}),
        ...(args.provider !== undefined || args.model !== undefined ? { defaults: { ...current.defaults, ...(args.provider !== undefined ? { provider: args.provider || null } : {}), ...(args.model !== undefined ? { model: args.model || null } : {}) } } : {}),
        ...(args.max_agents ? { maxConcurrentAgents: args.max_agents } : {}),
        ...(workspace && args.workspace_notes !== undefined ? { workspaces: current.workspaces.map((entry) => (entry.id === workspace.id ? { ...entry, notes: args.workspace_notes! } : entry)) } : {}),
      };
    });
    if (!updated) throw new RemoteError("NOT_LINKED", "The link was removed before the notes could be saved.");
    remote.touch(caller.bot.id);
    return `Saved notes for ${linkLabel(updated)}${workspace ? ` (workspace ${workspace.name})` : ""}. They're in project memory and in your next chats.`;
  },
});

// ---------------------------------------------------------------- agents

async function hostTarget(caller: ToolCaller, remote: RemoteServices, hostRef: string, workspaceRef: string | undefined): Promise<DispatchTarget> {
  if (caller.bot.fleetAdmin !== true) throw new RemoteError("NOT_ALLOWED", "Only a fleet admin can start agents outside linked projects. Pass project instead.");
  const entry = resolveHost(await remote.hosts.list(), hostRef);
  if (!workspaceRef?.trim()) throw new RemoteError("INVALID", "Name the workspace (id or name) on that host.");
  const { workspace, known } = await remote.hosts.use(entry.serverId, async (api) => {
    const all = await visibleWorkspaces(api);
    return { workspace: findHostWorkspace(all, workspaceRef), known: all };
  });
  if (!workspace) {
    const listed = known.slice(0, 20).map((item) => `${workspaceName(item)} (${item.workspaceDirectory ?? "?"}, id ${item.id})`).join("; ");
    throw new RemoteError("NO_WORKSPACE", `No workspace "${workspaceRef}" on ${entry.label}. Workspaces there: ${listed || "none"}${known.length > 20 ? "; …" : ""}.`);
  }
  const name = workspace.title || workspace.name || workspace.id;
  const link = (await remote.links.forBot(caller.bot.id)).find((link) => link.serverId === entry.serverId && link.projectId === workspace.projectId) ?? null;
  return { link, serverId: entry.serverId, hostLabel: entry.label, projectName: link?.projectName ?? workspace.projectDisplayName ?? name, env: link?.env ?? "", workspace: { id: workspace.id, name }, maxConcurrent: link?.maxConcurrentAgents ?? 4 };
}

export const delegateTask = defineTool({
  name: "delegate_task",
  description: "Start a coding agent in one of your linked project copies (on whatever host it lives) with a self-contained task. Returns at once with a dispatch id; the agent's report arrives in this chat when it finishes, needs approval, fails or is interrupted. Reuse the same request_key to retry safely after an unclear failure.",
  input: z.object({
    project: z.string().max(100).optional().describe("Link id or name@env (e.g. shop@prod). Optional when you have one link."),
    workspace: z.string().max(200).optional().describe("Workspace id or name in that project; default is the project's main workspace. With host: a workspace id, name, folder path, folder name or project name on that host."),
    host: z.string().max(100).optional().describe("Fleet admins only, with workspace: a host label or id, for work outside linked projects."),
    task: z.string().min(1).max(20_000).describe("What the agent should do, written so it can act without this chat."),
    title: z.string().max(80).optional(),
    request_key: z.string().trim().min(1).max(300).optional().describe("Stable key for this request; reuse it exactly when retrying."),
    provider: z.string().max(100).optional(),
    model: z.string().max(200).optional(),
    thinking: z.string().trim().min(1).max(100).optional().describe("Thinking option ID for this model, e.g. low. Omit to use its default."),
    wait: z.boolean().optional().describe("Wait up to about 50 seconds for the first result (default false)."),
  }),
  available: local,
  async run(args, caller) {
    const remote = services(caller);
    let target: DispatchTarget;
    if (args.host !== undefined && args.project !== undefined) throw new RemoteError("INVALID", "Use either host with workspace or a linked project.");
    if (args.host !== undefined) target = await hostTarget(caller, remote, args.host, args.workspace);
    else {
      const link = resolveLink(await remote.links.forBot(caller.bot.id), args.project);
      target = { link, serverId: link.serverId, hostLabel: link.hostLabel, projectName: link.projectName, env: link.env, maxConcurrent: link.maxConcurrentAgents };
    }
    if (target.link && !target.link.allow.includes("dispatch")) throw new RemoteError("NOT_ALLOWED", `${linkLabel(target.link)} doesn't allow starting agents. The user can allow it in the bot's Projects settings.`);
    const result = await startDispatch(remote, { bot: caller.bot, chatId: caller.agentId }, target, {
      task: args.task,
      wait: args.wait ?? false,
      ...(args.workspace && !args.host ? { workspace: args.workspace } : {}),
      ...(args.title ? { title: args.title } : {}),
      ...(args.request_key ? { requestKey: args.request_key } : {}),
      ...(args.provider ? { provider: args.provider } : {}),
      ...(args.model ? { model: args.model } : {}),
      ...(args.thinking ? { thinking: args.thinking } : {}),
    });
    const where = `${result.row.projectName || "project"}@${result.row.env || result.row.hostLabel} (host ${result.row.hostLabel})`;
    if (result.note === "OUTCOME_UNKNOWN") return `[OUTCOME_UNKNOWN] The request to ${where} was sent but not confirmed. Don't send it again with a new key: the watcher will find it by its label and report, or retry with the same request_key.\n${dispatchJson(result.row)}`;
    if (result.note === "AGENT_ID_UNSAVED") return `Started an agent in ${where}, but saving its id failed. Do not resend. Wait for reconciliation.\n${dispatchJson(result.row)}`;
    if (result.reused) return `This request_key already has a dispatch (${result.row.state}).\n${dispatchJson(result.row, { reply: result.row.state === "done" && result.row.lastReply ? clipReply(result.row.lastReply) : undefined })}`;
    const notes = [result.note, args.request_key ? null : "No request_key was given, so a lost response can't be retried safely."].filter(Boolean);
    const suffix = notes.length ? ` ${notes.join(" ")}` : "";
    if (args.wait) {
      const { row } = result;
      if (row.state === "done") return `The agent in ${where} finished:${suffix}\n\n${clipReply(row.lastReply)}\n\n${dispatchJson(row)}`;
      if (row.state === "needs_input" || !isActiveDispatch(row.state)) return `${describeDispatch(row)}${suffix}\n${dispatchJson(row)}`;
      return `Started an agent in ${where}; it's ${row.state}. Its report will arrive in this chat.${suffix}\n${dispatchJson(row)}`;
    }
    return `Started an agent in ${where}. Its report will arrive in this chat; meanwhile tell the user what you dispatched.${suffix}\n${dispatchJson(result.row)}`;
  },
});

export const messageAgent = defineTool({
  name: "message_agent",
  description: "Send a follow-up to an agent you started (answer its question, add instructions, continue the work). It queues behind a running turn instead of interrupting; the next report goes to the chat that originally dispatched the agent.",
  input: z.object({
    agent: z.string().min(1).max(100).describe("Dispatch id (dsp_…) or the remote agent id."),
    message: z.string().min(1).max(20_000),
    request_key: z.string().trim().min(1).max(300).optional(),
  }),
  available: local,
  async run({ agent, message, request_key }, caller) {
    const row = await messageDispatch(services(caller), caller.bot, agent, message, request_key);
    return `Sent. Reports for ${row.projectName}@${row.env || row.hostLabel} go to ${row.chatId === caller.agentId ? "this chat" : `the original chat (${row.chatId})`}.\n${dispatchJson(row)}`;
  },
});

export const checkAgent = defineTool({
  name: "check_agent",
  description: "Read an agent you started: state, pending approval and its latest reply. With wait, waits up to about 50 seconds for a running turn.",
  input: z.object({ agent: z.string().min(1).max(100), wait: z.boolean().optional() }),
  available: local,
  async run({ agent, wait = false }, caller) {
    const { row, reply, stale } = await checkDispatch(services(caller), caller.bot, agent, wait, caller.agentId);
    const head = `${row.projectName}@${row.env || row.hostLabel} · "${row.title}" · ${row.state}${stale ? " (host unreachable; last known state)" : ""}${row.pendingPermission ? ` · waiting for approval: ${row.pendingPermission.title}` : ""}${row.stateReason && row.state !== "done" ? ` · ${row.stateReason}` : ""}`;
    const label = row.state !== "done" && reply && reply === row.lastReply ? `Previous reply (turn ${row.turns})` : "Latest reply";
    const result = row.wake ? "Still waiting for follow-up to start." : `${label}:\n${clipReply(reply)}`;
    return `${head}\n${result}\n${dispatchJson(row, { turns: row.turns })}`;
  },
});

export const listMyAgents = defineTool({
  name: "list_my_agents",
  description: "List the agents you started in your projects (from the ledger; works while hosts are offline). By default only active ones and those finished in the last day.",
  input: z.object({ project: z.string().max(100).optional(), include_finished: z.boolean().optional() }),
  available: local,
  async run({ project, include_finished = false }, caller) {
    const remote = services(caller);
    const link = project ? resolveLink(await remote.links.forBot(caller.bot.id), project) : null;
    const day = Date.now() - 24 * 3_600_000;
    const rows = (await remote.dispatches.all()).filter((row) => row.botId === caller.bot.id && (!link || row.linkId === link.id) && (include_finished || isActiveDispatch(row.state) || Date.parse(row.updatedAt) > day));
    if (rows.length === 0) return "No agents.";
    rows.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    return rows.filter((row, i) => i >= rows.length - 40 || isActiveDispatch(row.state)).map(describeDispatch).join("\n");
  },
});

export const stopAgent = defineTool({
  name: "stop_agent",
  description: "Stop an agent you started: denies its pending approval or interrupts its turn. With archive, also archives it on its host.",
  input: z.object({ agent: z.string().min(1).max(100), archive: z.boolean().optional() }),
  available: local,
  async run({ agent, archive = false }, caller) {
    const row = await stopDispatch(services(caller), caller.bot, agent, archive);
    return `Stopped ${row.id} in ${row.projectName}@${row.env || row.hostLabel}${archive ? " and archived it" : ""}. No more reports will come from it.`;
  },
});

// Serialize branch lookup + creation across bots sharing a host and project.
interface BranchWrite { done: Promise<void>; workspaceId?: string }
const branchWrites = new Map<string, BranchWrite>();

async function onBranch(key: string, work: (batch: BranchWrite) => Promise<string>): Promise<string> {
  const batch = branchWrites.get(key) ?? { done: Promise.resolve() };
  const result = batch.done.then(() => work(batch));
  const done = result.then(() => {}, () => {});
  batch.done = done;
  branchWrites.set(key, batch);
  try {
    return await result;
  } finally {
    if (batch.done === done) branchWrites.delete(key);
  }
}

export const createWorkspace = defineTool({
  name: "create_workspace",
  description: "Create a workspace in a linked project (requires manage). Fleet admins can specify another bot. With branch, it's a git worktree on a new branch cut from base; otherwise another workspace on the project folder.",
  input: z.object({
    bot: z.string().max(100).optional().describe("Fleet admins only: the bot that owns the link."),
    project: z.string().max(100).optional(),
    title: z.string().max(100).optional(),
    branch: z.string().max(200).optional().describe("New branch for an isolated worktree."),
    base: z.string().max(200).optional().describe("Base ref for the new branch (default: the project's default branch)."),
    purpose: z.string().max(1000).optional().describe("What the workspace is for; saved as its notes."),
  }),
  available: local,
  async run({ bot, project, title, branch, base, purpose }, caller) {
    const remote = services(caller);
    const target = await subject(caller, bot);
    const link = resolveLink(await remote.links.forBot(target.id), project);
    branch = branch?.trim();
    const create = async (batch?: BranchWrite) => {
      const currentLink = await remote.links.get(link.id);
      if (!currentLink) throw new RemoteError("NOT_LINKED", "The project was unlinked.");
      if (!currentLink.allow.includes("manage")) throw new RemoteError("NOT_ALLOWED", `${linkLabel(link)} doesn't allow creating workspaces.`);
      if (!link.rootPath) throw new RemoteError("NO_WORKSPACE", `${linkLabel(link)} has no project folder.`);
      if (branch) {
        // Asking again for a branch that already has a workspace returns that workspace, instead of
        // Paseo quietly cutting a renamed branch (hotfix-1) next to it.
        const existing = await remote.hosts.use(link.serverId, async (api) => (await visibleWorkspaces(api, link.projectId)).find((workspace) => batch?.workspaceId ? workspace.id === batch.workspaceId : workspace.branch === branch));
        if (batch?.workspaceId && !existing) throw new RemoteError("NO_WORKSPACE", "The concurrent creation returned a workspace that is no longer visible. Check the host before retrying.");
        if (existing) {
          const actual = existing.branch ?? branch;
          const name = workspaceName(existing);
          const now = new Date().toISOString();
          const saved = await remote.links.update(link.id, (current) => {
            const known = current.workspaces.find((workspace) => workspace.id === existing.id);
            const refreshed = { id: existing.id, name, directory: existing.workspaceDirectory ?? null, branch: actual, notes: known?.notes || purpose || "", firstSeenAt: known?.firstSeenAt ?? now, lastSeenAt: now, archived: false };
            return { workspaces: capWorkspaces([...current.workspaces.filter((workspace) => workspace.id !== existing.id), refreshed]) };
          });
          if (saved) remote.touch(target.id);
          const note = !saved ? " The project was unlinked." : purpose && saved.workspaces.find((workspace) => workspace.id === existing.id)?.notes !== purpose ? " Existing notes kept. Use update_project_notes to change them." : "";
          return `Workspace "${name}" [${existing.id}] in ${linkLabel(link)} is already on branch ${actual}; use it. No new workspace was created.${note}`;
        }
      }
      const handle = await remote.hosts.use(link.serverId, (api) => api.workspaces.create({
        ...(title ? { title } : {}),
        source: branch
          ? { kind: "worktree", cwd: link.rootPath!, projectId: link.projectId, action: "branch-off", branchName: branch, ...(base ? { refName: base } : {}) }
          : { kind: "directory", path: link.rootPath!, projectId: link.projectId },
      } as never));
      // Paseo may have renamed the branch. Concurrent callers must reuse the returned id.
      if (batch) batch.workspaceId = handle.id;
      const snapshot = handle.current() ?? (await handle.refresh().catch(() => null));
      const name = snapshot?.title || snapshot?.name || title || handle.id;
      const now = new Date().toISOString();
      // Paseo picks another branch name when the asked one already exists in git; say which one it used.
      const actualBranch = snapshot?.branch ?? branch ?? null;
      const renamed = branch && actualBranch && actualBranch !== branch ? ` (branch ${branch} already exists, so Paseo used ${actualBranch})` : "";
      const created = `Created workspace "${name}" [${handle.id}] in ${linkLabel(link)}${actualBranch && branch ? ` on branch ${actualBranch}` : ""}${renamed}.`;
      try {
        const updated = await remote.links.update(link.id, (current) => ({ workspaces: capWorkspaces([...current.workspaces.filter((workspace) => workspace.id !== handle.id), { id: handle.id, name, directory: snapshot?.workspaceDirectory ?? null, branch: snapshot?.branch ?? branch ?? null, notes: purpose ?? "", firstSeenAt: now, lastSeenAt: now, archived: false }]) }));
        if (!updated) return `${created} The project was unlinked before notes could be saved.`;
        // The observer shouldn't report the bot's own workspace as someone else's.
        await remote.activity.change((state) => { const seen = state.seen[link.id]; if (seen && !seen.workspaces.includes(handle.id)) seen.workspaces.push(handle.id); });
        await remote.record([{ botId: target.id, linkId: link.id, serverId: link.serverId, hostLabel: link.hostLabel, projectName: link.projectName, env: link.env, kind: "workspace_created", workspaceId: handle.id, workspaceName: name, agentId: null, source: "bot", title: `created workspace "${name}"${branch && actualBranch ? ` on branch ${actualBranch}` : ""}`, summary: foldText(redactSecrets(purpose ?? ""), 800), at: now }]);
      } catch (error) {
        return `${created} Local records may be incomplete: ${redactSecrets(String(error))}. Do not recreate it.`;
      }
      return created;
    };
    return branch ? onBranch(JSON.stringify([link.serverId, link.projectId, branch]), create) : create();
  },
});

// ---------------------------------------------------------------- fleet admin

export const fleetOverview = defineTool({
  name: "fleet_overview",
  description: "Fleet admins: every host with its status and projects, which bots lead which project copies, and how many agents each bot has running.",
  input: z.object({}),
  available: fleetAdmin,
  async run(_args, caller) {
    const remote = services(caller);
    const found = await remote.discover({});
    const bots = new Map((await caller.host.bots()).map((bot) => [bot.id, bot.name]));
    const links = await remote.links.all();
    const rows = await remote.dispatches.all();
    const lines: string[] = [];
    for (const host of found.hosts) {
      lines.push(`\n${host.hostLabel}${host.self ? " (this host)" : ""} · ${host.status}${host.error ? ` (${foldText(host.error, 100)})` : ""} · ${host.serverId}`);
      for (const copy of found.candidates.filter((candidate) => candidate.serverId === host.serverId).sort((a, b) => a.projectName.localeCompare(b.projectName))) {
        lines.push(`- ${copy.projectName} · ref ${candidateRef(copy)} · ${copy.rootPath ?? "?"} · ${copy.workspaces.length} workspace(s)${copy.linkedBy.length ? ` · led by ${copy.linkedBy.join(", ")}` : " · no bot"}`);
      }
    }
    const byBot = new Map<string, number>();
    for (const link of links) byBot.set(link.botId, (byBot.get(link.botId) ?? 0) + 1);
    lines.push("\nBots with projects:", ...[...byBot].map(([botId, count]) => `- ${bots.get(botId) ?? botId}: ${count} link(s), ${rows.filter((row) => row.botId === botId && isActiveDispatch(row.state)).length} active agent(s)`));
    return lines.join("\n").trim();
  },
});

export const createProject = defineTool({
  name: "create_project",
  description: "Fleet admins: create a Paseo project on any host from a folder (opening its first workspace), and optionally link it to a bot. If the folder doesn't exist and bootstrap is set, a setup agent creates it (and clones clone_url) first; call create_project again after its report confirms success.",
  input: z.object({
    host: z.string().min(1).max(100).describe("Host label or server id."),
    path: z.string().min(1).max(1000).describe("Absolute folder on that host."),
    clone_url: z.string().max(1000).optional().describe("Git URL to clone into the folder when bootstrapping."),
    bootstrap: z.boolean().optional().describe("Create the folder with a setup agent when it's missing."),
    link_to: z.string().max(100).optional().describe("Bot (name or id) to link the new project to."),
    env: z.string().max(24).optional(),
    purpose: z.string().max(1000).optional(),
  }),
  available: fleetAdmin,
  async run(args, caller) {
    const remote = services(caller);
    if (!args.path.startsWith("/") || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(args.path)) throw new RemoteError("INVALID", "Give a single-line absolute folder path.");
    args = { ...args, path: posix.resolve(args.path) };
    if (args.clone_url && (args.clone_url.startsWith("-") || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(args.clone_url) || redactSecrets(args.clone_url) !== args.clone_url)) {
      throw new RemoteError("INVALID", "Give a single-line repository URL without embedded credentials or command options.");
    }
    const entry = resolveHost(await remote.hosts.list(), args.host);
    const bot = args.link_to ? await subject(caller, args.link_to) : null;
    const pathHash = sha(args.path);
    const remoteHash = args.clone_url ? sha(cloneRemote(args.clone_url)) : null;
    const forFolder = (row: Dispatch) => row.serverId === entry.serverId && row.setup?.pathHash === pathHash;
    const busy = (row: Dispatch) => `Setup agent ${row.id} for ${args.path} is still working. No new agent was started. Its report goes to the original chat.`;
    const pending = (await remote.dispatches.all()).find((row) => forFolder(row) && isActiveDispatch(row.state));
    if (pending) return busy(pending);
    let handle;
    try {
      // open() is idempotent: calling again (after a bootstrap, or to link it) returns the folder's workspace
      // instead of adding another, and it fails with "Directory not found" when the folder is missing.
      handle = await remote.hosts.use(entry.serverId, (api) => api.workspaces.open(args.path));
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (!/directory_not_found|directory not found|does not exist or is not a directory/i.test(text)) throw error;
      if (!args.bootstrap) throw new RemoteError("NO_FOLDER", `${args.path} doesn't exist on ${entry.label}. Call again with bootstrap: true (and clone_url to clone a repo) to create it with a setup agent.`);
      // The setup agent runs in an existing workspace on that host (the commands use absolute paths). Plugins can't open
      // projectless (managed) workspaces on other hosts, and opening the parent folder would register it as a project.
      const setup = await remote.hosts.use(entry.serverId, async (api) => setupWorkspace((await readHostProjects(api, entry.self)).workspaces, args.path));
      if (!setup) throw new RemoteError("NO_FOLDER", `${args.path} doesn't exist on ${entry.label}, and that host has no open workspace to run a setup agent in. Create the folder there (or open any project on it), then call create_project again.`);
      const commands = [`$ mkdir -p '${args.path.replace(/'/g, "'\\''")}'`, ...(args.clone_url ? [`$ git clone '${args.clone_url.replace(/'/g, "'\\''")}' '${args.path.replace(/'/g, "'\\''")}'`] : [])];
      const task = `Prepare a project folder on this machine. Run exactly these shell commands, then report whether they succeeded and list the folder's top-level files:\n${commands.join("\n")}`;
      const result = await startDispatch(remote, { bot: caller.bot, chatId: caller.agentId }, { link: null, serverId: entry.serverId, hostLabel: entry.label, projectName: args.path.split("/").pop() || "setup", env: "", workspace: { id: setup.id, name: setup.name }, maxConcurrent: 4, purpose: "bootstrap", setup: { pathHash, remoteHash } }, { task, title: `Set up ${args.path}`, requestKey: `bootstrap:${entry.serverId}:${args.path}:${args.clone_url ?? ""}` });
      const status = `Project setup agent dispatch ${result.row.id} for ${args.path} on ${entry.label}: ${result.row.state}.`;
      const retried = result.retryOf ? ` The previous setup attempt (${result.retryOf.id}) ended ${result.retryOf.state} without creating the folder, so a new setup agent was started.` : "";
      if (result.reused) return busy(result.row);
      if (result.note === "AGENT_ID_UNSAVED") return `${status}${retried} Agent ${result.row.agentId} started, but saving its id failed. Do not resend. Wait for reconciliation.`;
      if (result.note === "OUTCOME_UNKNOWN" || ["unknown", "pending"].includes(result.row.state)) return `${status}${retried} Creation is unconfirmed. Wait for reconciliation or use check_agent.`;
      return `${status}${retried} After its report confirms success, call create_project again with the same host and path${args.link_to ? " and link_to" : ""}. If it fails, fix the cause (say, the clone URL) and call again: a new setup agent is started.`;
    }
    // mkdir can finish before clone. Re-read the claim after opening, before linking the folder.
    const setups = (await remote.dispatches.all()).filter(forFolder);
    const active = setups.find((row) => isActiveDispatch(row.state));
    if (active) return busy(active);
    const lastDoneSetup = [...setups].reverse().find((row) => row.state === "done");
    const expected = remoteHash ?? lastDoneSetup?.setup?.remoteHash;
    const snapshot = handle.current() ?? (await handle.refresh().catch(() => null));
    const projectId = snapshot?.projectId ?? handle.projectId;
    if (expected) {
      const project = await remote.hosts.use(entry.serverId, async (api) => (await api.projects.list()).projects.find((item) => item.projectId === projectId));
      if (!project?.projectRootPath?.startsWith("/") || posix.resolve(project.projectRootPath) !== args.path || !project.projectKey?.startsWith("remote:") || sha(project.projectKey.slice(7)) !== expected) {
        throw new RemoteError("CLONE_UNVERIFIED", "The folder opened, but its project root or Git remote does not confirm the requested clone. No link was added. Check the setup report and repository before retrying.");
      }
    }
    const lines = [`Project ${snapshot?.projectDisplayName ?? args.path} on ${entry.label}${projectId ? ` (ref ${entry.serverId}:${projectId})` : ""} is open with workspace "${snapshot?.title || snapshot?.name || handle.id}".`];
    if (bot && projectId) {
      const result = await remote.link(bot, [{ ref: `${entry.serverId}:${projectId}`, ...(args.env ? { env: args.env } : {}), ...(args.purpose ? { purpose: args.purpose } : {}) }], { canGrant: fleetAdmin(caller) });
      if (result.linked.length) lines.push(`Linked it to ${bot.name} as ${linkLabel(result.linked[0]!)}.`, ...result.errors);
      else lines.push(`Couldn't link it to ${bot.name}: ${result.errors.join("; ")}`);
    }
    if (bot && !projectId) lines.push(`Could not link to ${bot.name}: no project id was returned.`);
    return lines.join(" ");
  },
});

function cloneRemote(url: string): string {
  const location = parseGitRemoteLocation(url);
  if (!location) throw new RemoteError("INVALID", "Give an HTTP(S), SSH or scp-style repository URL recognized by Paseo.");
  const host = location.port ? `${location.host}:${location.port}` : location.host;
  return `${host}/${isGitHubHost(location.host) ? location.path.toLowerCase() : location.path}`;
}

/** The workspace to run a bootstrap agent in: the closest one above the target folder, else the most general (shortest path). */
function setupWorkspace(workspaces: readonly { id: string; workspaceDirectory?: string | null; title?: string | null; name?: string | null }[], target: string): { id: string; name: string } | null {
  const scored = workspaces
    .filter((workspace) => workspace.workspaceDirectory)
    .map((workspace) => {
      const directory = workspace.workspaceDirectory!.replace(/\/+$/, "");
      return { workspace, directory, above: target.startsWith(`${directory}/`) };
    })
    // Workspaces in the missing folder itself are stale (it was deleted): their agents can't start.
    .filter(({ directory }) => directory !== target.replace(/\/+$/, "") && !directory.startsWith(`${target.replace(/\/+$/, "")}/`))
    .sort((a, b) => Number(b.above) - Number(a.above) || (a.above ? b.directory.length - a.directory.length : a.directory.length - b.directory.length));
  const best = scored[0];
  return best ? { id: best.workspace.id, name: workspaceName(best.workspace) } : null;
}

export const PROJECT_TOOLS = [listProjects, discoverProjects, linkProjects, unlinkProject, updateProjectNotes, delegateTask, messageAgent, checkAgent, listMyAgents, stopAgent, createWorkspace, projectActivity, fleetOverview, createProject];
