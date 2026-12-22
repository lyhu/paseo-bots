import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isGitHubHost, parseGitRemoteLocation } from "@getpaseo/protocol/git-remote";
import { foldText, redactSecrets } from "../../shared/activity";
import type { Bot } from "../../shared/bot";
import { isActiveDispatch, linkLabel, type Activity, type Dispatch, type LinkAction, type ProjectLink } from "../../shared/projects";
import { byIdOrName, findHostWorkspace, readHostProjects, resolveHost, visibleWorkspaces, workspaceName } from "./discovery";
import { resolveLink, startDispatch, type DispatchTarget, type Requester } from "./dispatch";
import { RemoteError } from "./hosts";
import { guardDefaults, type RemoteServices } from "./index";
import { capWorkspaces } from "./observer";
import { sha } from "./states";

// 跨机项目的复合用例实现（建工作区、建项目、面板/工具笔记更新、视图聚合）。
// 全部经由 RemoteServices 门面对外暴露，避免工具和 RPC 穿透内部 store 与子模块。

export interface BranchWrite {
  done: Promise<void>;
  workspaceId?: string;
}

export interface PanelLinkPatch {
  env?: string;
  purpose?: string;
  notes?: string;
  allow?: LinkAction[];
  maxConcurrentAgents?: number;
  provider?: string | null;
  model?: string | null;
  defaultWorkspaceId?: string | null;
  workspaceNotes?: Record<string, string>;
}

export interface UpdateNotesInput {
  project: string;
  purpose?: string;
  notes?: string;
  appendNotes?: string;
  env?: string;
  workspace?: string;
  workspaceNotes?: string;
  defaultWorkspace?: string;
  provider?: string;
  model?: string;
  maxAgents?: number;
}

export interface CreateWorkspaceInput {
  project?: string;
  title?: string;
  branch?: string;
  base?: string;
  purpose?: string;
}

export interface CreateProjectInput {
  host: string;
  path: string;
  cloneUrl?: string;
  bootstrap?: boolean;
  env?: string;
  purpose?: string;
}

export async function listBotProjectsView(
  remote: RemoteServices,
  botId: string,
): Promise<{ links: ProjectLink[]; dispatches: Dispatch[]; activity: Activity[] }> {
  const [links, dispatches, activity] = await Promise.all([
    remote.links.forBot(botId),
    remote.dispatches.all(),
    remote.activity.forBot(botId, 60),
  ]);
  const rows = dispatches.filter((row) => row.botId === botId).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  const visible = rows
    .filter((row, index) => index >= rows.length - 50 || isActiveDispatch(row.state) || row.notices.some((notice) => notice.orphaned))
    .map((row) => ({ ...row, notices: row.notices.filter((notice, index) => notice.orphaned || index >= row.notices.length - 3) }));
  return { links, dispatches: visible, activity: activity.reverse() };
}

export async function updateLinkFromPanelOperation(
  remote: RemoteServices,
  id: string,
  patch: PanelLinkPatch,
  expected: PanelLinkPatch,
): Promise<ProjectLink> {
  const updated = await remote.links.update(id, (current) => {
    // Observation changes updatedAt and workspace data even while the edited fields stay the same.
    const values = { ...current, ...current.defaults };
    for (const key of Object.keys(patch) as (keyof PanelLinkPatch)[]) {
      if (key === "workspaceNotes") {
        const edited = patch.workspaceNotes ?? {};
        const opening = expected.workspaceNotes ?? {};
        for (const wsId of Object.keys(edited)) {
          const currentNotes = current.workspaces.find((ws) => ws.id === wsId)?.notes ?? "";
          if (!isDeepStrictEqual(currentNotes, opening[wsId] ?? "")) {
            throw new Error("Project workspaceNotes changed. Reopen the project to review the latest values before saving.");
          }
        }
        continue;
      }
      if (!isDeepStrictEqual(values[key], expected[key])) {
        throw new Error(`Project ${key} changed. Reopen the project to review the latest values before saving.`);
      }
    }
    const { provider, model, workspaceNotes, defaultWorkspaceId, ...fields } = patch;
    if (fields.env !== undefined) fields.env = fields.env.trim();
    const defaults = { ...current.defaults };
    if (provider !== undefined) defaults.provider = provider || null;
    if (model !== undefined) defaults.model = model || null;
    let workspaces = current.workspaces;
    if (workspaceNotes) {
      workspaces = current.workspaces.map((ws) => (ws.id in workspaceNotes ? { ...ws, notes: workspaceNotes[ws.id]!.trim() } : ws));
    }
    let nextDefault = current.defaultWorkspaceId;
    if (defaultWorkspaceId !== undefined) {
      if (defaultWorkspaceId === null || defaultWorkspaceId === "") {
        nextDefault = null;
      } else {
        const exists = workspaces.some((ws) => ws.id === defaultWorkspaceId && !ws.archived);
        if (!exists) throw new Error("Selected default workspace no longer exists.");
        nextDefault = defaultWorkspaceId;
      }
    }
    return { ...fields, defaults, workspaces, defaultWorkspaceId: nextDefault };
  });
  if (!updated) throw new Error("That project link no longer exists.");
  remote.touch(updated.botId);
  return updated;
}

export async function updateLinkNotesOperation(
  remote: RemoteServices,
  bot: Bot,
  input: UpdateNotesInput,
  options: { canGrant?: boolean } = {},
): Promise<{ updated: ProjectLink; workspaceName: string | null }> {
  const link = resolveLink(await remote.links.forBot(bot.id), input.project);
  const limits = {
    ...(input.maxAgents ? { maxConcurrentAgents: input.maxAgents } : {}),
    defaults: {
      ...(input.provider !== undefined ? { provider: input.provider } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
    },
  };
  const findWorkspace = (ref: string) => {
    const found = byIdOrName(link.workspaces, ref, (workspace) => [workspace.name]);
    if (!found) {
      throw new RemoteError("NO_WORKSPACE", `No workspace "${ref}" known in ${linkLabel(link)}: ${link.workspaces.map((workspace) => workspace.name).join(", ") || "none yet"}.`);
    }
    return found;
  };
  const workspace = input.workspace ? findWorkspace(input.workspace) : null;
  const defaultWorkspace = input.defaultWorkspace ? findWorkspace(input.defaultWorkspace) : null;
  if (input.workspaceNotes !== undefined && !workspace) throw new RemoteError("INVALID", "Name the workspace whose notes to set.");
  const canGrant = options.canGrant ?? bot.fleetAdmin === true;
  const updated = await remote.links.update(link.id, (current) => {
    // Checked against the link inside the write, so the user's latest panel values are what count.
    if (!canGrant) guardDefaults(current, limits);
    let notes = input.notes ?? current.notes;
    if (input.appendNotes?.trim()) notes = `${notes ? `${notes}\n` : ""}- ${input.appendNotes.trim()}`.slice(-6000);
    return {
      ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
      notes,
      ...(input.env !== undefined ? { env: input.env.trim() } : {}),
      ...(defaultWorkspace ? { defaultWorkspaceId: defaultWorkspace.id } : {}),
      ...(input.provider !== undefined || input.model !== undefined
        ? { defaults: { ...current.defaults, ...(input.provider !== undefined ? { provider: input.provider || null } : {}), ...(input.model !== undefined ? { model: input.model || null } : {}) } }
        : {}),
      ...(input.maxAgents ? { maxConcurrentAgents: input.maxAgents } : {}),
      ...(workspace && input.workspaceNotes !== undefined
        ? { workspaces: current.workspaces.map((entry) => (entry.id === workspace.id ? { ...entry, notes: input.workspaceNotes! } : entry)) }
        : {}),
    };
  });
  if (!updated) throw new RemoteError("NOT_LINKED", "The link was removed before the notes could be saved.");
  remote.touch(bot.id);
  return { updated, workspaceName: workspace?.name ?? null };
}

export async function resolveHostTargetOperation(
  remote: RemoteServices,
  bot: Bot,
  hostRef: string,
  workspaceRef: string | undefined,
): Promise<DispatchTarget> {
  if (bot.fleetAdmin !== true) throw new RemoteError("NOT_ALLOWED", "Only a fleet admin can start agents outside linked projects. Pass project instead.");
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
  const link = (await remote.links.forBot(bot.id)).find((item) => item.serverId === entry.serverId && item.projectId === workspace.projectId) ?? null;
  return {
    link,
    serverId: entry.serverId,
    hostLabel: entry.label,
    projectName: link?.projectName ?? workspace.projectDisplayName ?? name,
    env: link?.env ?? "",
    workspace: { id: workspace.id, name },
    maxConcurrent: link?.maxConcurrentAgents ?? 4,
  };
}

/** 串行化同一 (serverId, projectId, branch) 上的分支检查与 worktree 创建，锁挂在 RemoteServices 实例上。 */
async function onBranch(branchWrites: Map<string, BranchWrite>, key: string, work: (batch: BranchWrite) => Promise<string>): Promise<string> {
  const batch = branchWrites.get(key) ?? { done: Promise.resolve() };
  const result = batch.done.then(() => work(batch));
  const done = result.then(() => {}, () => {});
  batch.done = done;
  branchWrites.set(key, batch);
  try {
    return await result;
  } finally {
    if (branchWrites.get(key)?.done === done) branchWrites.delete(key);
  }
}

export async function createWorkspaceOperation(
  remote: RemoteServices,
  branchWrites: Map<string, BranchWrite>,
  target: Bot,
  input: CreateWorkspaceInput,
): Promise<string> {
  const link = resolveLink(await remote.links.forBot(target.id), input.project);
  const branch = input.branch?.trim();
  const create = async (batch?: BranchWrite) => {
    const currentLink = await remote.links.get(link.id);
    if (!currentLink) throw new RemoteError("NOT_LINKED", "The project was unlinked.");
    if (!currentLink.allow.includes("manage")) throw new RemoteError("NOT_ALLOWED", `${linkLabel(link)} doesn't allow creating workspaces.`);
    if (!link.rootPath) throw new RemoteError("NO_WORKSPACE", `${linkLabel(link)} has no project folder.`);
    if (branch) {
      // Asking again for a branch that already has a workspace returns that workspace, instead of
      // Paseo quietly cutting a renamed branch (hotfix-1) next to it.
      const existing = await remote.hosts.use(link.serverId, async (api) =>
        (await visibleWorkspaces(api, link.projectId)).find((workspace) => (batch?.workspaceId ? workspace.id === batch.workspaceId : workspace.branch === branch)),
      );
      if (batch?.workspaceId && !existing) throw new RemoteError("NO_WORKSPACE", "The concurrent creation returned a workspace that is no longer visible. Check the host before retrying.");
      if (existing) {
        const actual = existing.branch ?? branch;
        const name = workspaceName(existing);
        const now = new Date().toISOString();
        const saved = await remote.links.update(link.id, (current) => {
          const known = current.workspaces.find((workspace) => workspace.id === existing.id);
          const refreshed = { id: existing.id, name, directory: existing.workspaceDirectory ?? null, branch: actual, notes: known?.notes || input.purpose || "", firstSeenAt: known?.firstSeenAt ?? now, lastSeenAt: now, archived: false };
          return { workspaces: capWorkspaces([...current.workspaces.filter((workspace) => workspace.id !== existing.id), refreshed]) };
        });
        if (saved) remote.touch(target.id);
        const note = !saved ? " The project was unlinked." : input.purpose && saved.workspaces.find((workspace) => workspace.id === existing.id)?.notes !== input.purpose ? " Existing notes kept. Use update_project_notes to change them." : "";
        return `Workspace "${name}" [${existing.id}] in ${linkLabel(link)} is already on branch ${actual}; use it. No new workspace was created.${note}`;
      }
    }
    const handle = await remote.hosts.use(link.serverId, (api) => {
      const source = branch
        ? ({ kind: "worktree", cwd: link.rootPath!, projectId: link.projectId, action: "branch-off", branchName: branch, ...(input.base ? { refName: input.base } : {}) } as const)
        : ({ kind: "directory", path: link.rootPath!, projectId: link.projectId } as const);
      return api.workspaces.create({ ...(input.title ? { title: input.title } : {}), source } as Parameters<typeof api.workspaces.create>[0]);
    });
    // Paseo may have renamed the branch. Concurrent callers must reuse the returned id.
    if (batch) batch.workspaceId = handle.id;
    const snapshot = handle.current() ?? (await handle.refresh().catch(() => null));
    const name = snapshot?.title || snapshot?.name || input.title || handle.id;
    const now = new Date().toISOString();
    // Paseo picks another branch name when the asked one already exists in git; say which one it used.
    const actualBranch = snapshot?.branch ?? branch ?? null;
    const renamed = branch && actualBranch && actualBranch !== branch ? ` (branch ${branch} already exists, so Paseo used ${actualBranch})` : "";
    const created = `Created workspace "${name}" [${handle.id}] in ${linkLabel(link)}${actualBranch && branch ? ` on branch ${actualBranch}` : ""}${renamed}.`;
    try {
      const updated = await remote.links.update(link.id, (current) => ({
        workspaces: capWorkspaces([
          ...current.workspaces.filter((workspace) => workspace.id !== handle.id),
          { id: handle.id, name, directory: snapshot?.workspaceDirectory ?? null, branch: snapshot?.branch ?? branch ?? null, notes: input.purpose ?? "", firstSeenAt: now, lastSeenAt: now, archived: false },
        ]),
      }));
      if (!updated) return `${created} The project was unlinked before notes could be saved.`;
      // The observer shouldn't report the bot's own workspace as someone else's.
      await remote.activity.change((state) => {
        const seen = state.seen[link.id];
        if (seen && !seen.workspaces.includes(handle.id)) seen.workspaces.push(handle.id);
      });
      await remote.record([{
        botId: target.id,
        linkId: link.id,
        serverId: link.serverId,
        hostLabel: link.hostLabel,
        projectName: link.projectName,
        env: link.env,
        kind: "workspace_created",
        workspaceId: handle.id,
        workspaceName: name,
        agentId: null,
        source: "bot",
        title: `created workspace "${name}"${branch && actualBranch ? ` on branch ${actualBranch}` : ""}`,
        summary: foldText(redactSecrets(input.purpose ?? ""), 800),
        at: now,
      }]);
    } catch (error) {
      return `${created} Local records may be incomplete: ${redactSecrets(String(error))}. Do not recreate it.`;
    }
    return created;
  };
  return branch ? onBranch(branchWrites, JSON.stringify([link.serverId, link.projectId, branch]), create) : create();
}

export async function createProjectOperation(
  remote: RemoteServices,
  requester: Requester,
  linkToBot: Bot | null,
  input: CreateProjectInput,
  options: { canGrant?: boolean } = {},
): Promise<string> {
  if (!input.path.startsWith("/") || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(input.path)) {
    throw new RemoteError("INVALID", "Give a single-line absolute folder path.");
  }
  const path = posix.resolve(input.path);
  if (input.cloneUrl && (input.cloneUrl.startsWith("-") || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(input.cloneUrl) || redactSecrets(input.cloneUrl) !== input.cloneUrl)) {
    throw new RemoteError("INVALID", "Give a single-line repository URL without embedded credentials or command options.");
  }
  const entry = resolveHost(await remote.hosts.list(), input.host);
  const pathHash = sha(path);
  const remoteHash = input.cloneUrl ? sha(cloneRemote(input.cloneUrl)) : null;
  const forFolder = (row: Dispatch) => row.serverId === entry.serverId && row.setup?.pathHash === pathHash;
  const busy = (row: Dispatch) => `Setup agent ${row.id} for ${path} is still working. No new agent was started. Its report goes to the original chat.`;
  const pending = (await remote.dispatches.all()).find((row) => forFolder(row) && isActiveDispatch(row.state));
  if (pending) return busy(pending);
  let handle;
  try {
    // open() is idempotent: calling again (after a bootstrap, or to link it) returns the folder's workspace
    // instead of adding another, and it fails with "Directory not found" when the folder is missing.
    handle = await remote.hosts.use(entry.serverId, (api) => api.workspaces.open(path));
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (!/directory_not_found|directory not found|does not exist or is not a directory/i.test(text)) throw error;
    if (!input.bootstrap) throw new RemoteError("NO_FOLDER", `${path} doesn't exist on ${entry.label}. Call again with bootstrap: true (and clone_url to clone a repo) to create it with a setup agent.`);
    const setup = await remote.hosts.use(entry.serverId, async (api) => setupWorkspace((await readHostProjects(api, entry.self)).workspaces, path));
    if (!setup) throw new RemoteError("NO_FOLDER", `${path} doesn't exist on ${entry.label}, and that host has no open workspace to run a setup agent in. Create the folder there (or open any project on it), then call create_project again.`);
    const commands = [`$ mkdir -p '${path.replace(/'/g, "'\\''")}'`, ...(input.cloneUrl ? [`$ git clone '${input.cloneUrl.replace(/'/g, "'\\''")}' '${path.replace(/'/g, "'\\''")}'`] : [])];
    const task = `Prepare a project folder on this machine. Run exactly these shell commands, then report whether they succeeded and list the folder's top-level files:\n${commands.join("\n")}`;
    const result = await startDispatch(
      remote,
      requester,
      { link: null, serverId: entry.serverId, hostLabel: entry.label, projectName: path.split("/").pop() || "setup", env: "", workspace: { id: setup.id, name: setup.name }, maxConcurrent: 4, purpose: "bootstrap", setup: { pathHash, remoteHash } },
      { task, title: `Set up ${path}`, requestKey: `bootstrap:${entry.serverId}:${path}:${input.cloneUrl ?? ""}` },
    );
    const status = `Project setup agent dispatch ${result.row.id} for ${path} on ${entry.label}: ${result.row.state}.`;
    const retried = result.retryOf ? ` The previous setup attempt (${result.retryOf.id}) ended ${result.retryOf.state} without creating the folder, so a new setup agent was started.` : "";
    if (result.reused) return busy(result.row);
    if (result.note === "AGENT_ID_UNSAVED") return `${status}${retried} Agent ${result.row.agentId} started, but saving its id failed. Do not resend. Wait for reconciliation.`;
    if (result.note === "OUTCOME_UNKNOWN" || ["unknown", "pending"].includes(result.row.state)) return `${status}${retried} Creation is unconfirmed. Wait for reconciliation or use check_agent.`;
    return `${status}${retried} After its report confirms success, call create_project again with the same host and path${linkToBot ? " and link_to" : ""}. If it fails, fix the cause (say, the clone URL) and call again: a new setup agent is started.`;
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
    if (!project?.projectRootPath?.startsWith("/") || posix.resolve(project.projectRootPath) !== path || !project.projectKey?.startsWith("remote:") || sha(project.projectKey.slice(7)) !== expected) {
      throw new RemoteError("CLONE_UNVERIFIED", "The folder opened, but its project root or Git remote does not confirm the requested clone. No link was added. Check the setup report and repository before retrying.");
    }
  }
  const lines = [`Project ${snapshot?.projectDisplayName ?? path} on ${entry.label}${projectId ? ` (ref ${entry.serverId}:${projectId})` : ""} is open with workspace "${snapshot?.title || snapshot?.name || handle.id}".`];
  if (linkToBot && projectId) {
    const result = await remote.link(linkToBot, [{ ref: `${entry.serverId}:${projectId}`, ...(input.env ? { env: input.env } : {}), ...(input.purpose ? { purpose: input.purpose } : {}) }], { canGrant: options.canGrant });
    if (result.linked.length) lines.push(`Linked it to ${linkToBot.name} as ${linkLabel(result.linked[0]!)}.`, ...result.errors);
    else lines.push(`Couldn't link it to ${linkToBot.name}: ${result.errors.join("; ")}`);
  }
  if (linkToBot && !projectId) lines.push(`Could not link to ${linkToBot.name}: no project id was returned.`);
  return lines.join(" ");
}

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
