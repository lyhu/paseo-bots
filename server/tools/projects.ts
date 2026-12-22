import { z } from "zod";
import { foldText, redactSecrets } from "../../shared/activity";
import { isBotActive, isBotLocal, type Bot } from "../../shared/bot";
import { LINK_ACTIONS, countedNames, isActiveDispatch, linkLabel, type Dispatch, type ProjectLink } from "../../shared/projects";
import { bestGroup, byIdOrName, candidateRef, groupCandidates } from "../remote/discovery";
import { describeDispatch, type DispatchTarget } from "../remote/dispatch";
import { RemoteError } from "../remote/hosts";
import type { RemoteServices } from "../remote/index";
import { activityLine } from "../remote/memory";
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
    const link = project ? await remote.resolveBotLink(caller.bot.id, project) : null;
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
    const link = await remote.resolveBotLink(target.id, project);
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
    const { updated, workspaceName } = await services(caller).updateLinkNotes(
      caller.bot,
      {
        project: args.project,
        purpose: args.purpose,
        notes: args.notes,
        appendNotes: args.append_notes,
        env: args.env,
        workspace: args.workspace,
        workspaceNotes: args.workspace_notes,
        defaultWorkspace: args.default_workspace,
        provider: args.provider,
        model: args.model,
        maxAgents: args.max_agents,
      },
      { canGrant: fleetAdmin(caller) },
    );
    return `Saved notes for ${linkLabel(updated)}${workspaceName ? ` (workspace ${workspaceName})` : ""}. They're in project memory and in your next chats.`;
  },
});

// ---------------------------------------------------------------- agents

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
    if (args.host !== undefined) target = await remote.resolveHostTarget(caller.bot, args.host, args.workspace);
    else {
      const link = await remote.resolveBotLink(caller.bot.id, args.project);
      target = { link, serverId: link.serverId, hostLabel: link.hostLabel, projectName: link.projectName, env: link.env, maxConcurrent: link.maxConcurrentAgents };
    }
    if (target.link && !target.link.allow.includes("dispatch")) throw new RemoteError("NOT_ALLOWED", `${linkLabel(target.link)} doesn't allow starting agents. The user can allow it in the bot's Projects settings.`);
    const result = await remote.delegate({ bot: caller.bot, chatId: caller.agentId }, target, {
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
    const row = await services(caller).messageAgent(caller.bot, agent, message, request_key);
    return `Sent. Reports for ${row.projectName}@${row.env || row.hostLabel} go to ${row.chatId === caller.agentId ? "this chat" : `the original chat (${row.chatId})`}.\n${dispatchJson(row)}`;
  },
});

export const checkAgent = defineTool({
  name: "check_agent",
  description: "Read an agent you started: state, pending approval and its latest reply. With wait, waits up to about 50 seconds for a running turn.",
  input: z.object({ agent: z.string().min(1).max(100), wait: z.boolean().optional() }),
  available: local,
  async run({ agent, wait = false }, caller) {
    const { row, reply, stale } = await services(caller).checkAgent(caller.bot, agent, wait, caller.agentId);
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
    const link = project ? await remote.resolveBotLink(caller.bot.id, project) : null;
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
    const row = await services(caller).stopAgent(caller.bot, agent, archive);
    return `Stopped ${row.id} in ${row.projectName}@${row.env || row.hostLabel}${archive ? " and archived it" : ""}. No more reports will come from it.`;
  },
});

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
    const target = await subject(caller, bot);
    return services(caller).createWorkspace(target, { project, title, branch, base, purpose });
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
    const bot = args.link_to ? await subject(caller, args.link_to) : null;
    return services(caller).createProject(
      { bot: caller.bot, chatId: caller.agentId },
      bot,
      {
        host: args.host,
        path: args.path,
        cloneUrl: args.clone_url,
        bootstrap: args.bootstrap,
        env: args.env,
        purpose: args.purpose,
      },
      { canGrant: fleetAdmin(caller) },
    );
  },
});

export const PROJECT_TOOLS = [listProjects, discoverProjects, linkProjects, unlinkProject, updateProjectNotes, delegateTask, messageAgent, checkAgent, listMyAgents, stopAgent, createWorkspace, projectActivity, fleetOverview, createProject];
