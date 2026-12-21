import { foldText, localTime, redactSecrets } from "../../shared/activity";
import { countedNames, isActiveDispatch, linkLabel, type Activity, type Dispatch, type ProjectLink } from "../../shared/projects";
import { botDataPath } from "../bot-home";
import { atomicWrite, ensureRealDirectory, readRegularText } from "../files";
import { appendDailyLog, memoryFilePath } from "../memory";

// What a project bot remembers about its projects: a "Projects" prompt section
// rebuilt for every chat, the generated topic file memory/projects.md, and one
// daily-log line per notable event. Notes the bot or the user wrote live on the
// links themselves, so they survive the file being regenerated.

export const PROJECTS_TOPIC = "projects.md";
const PROMPT_MAX = 7_000;
const NOTES_IN_PROMPT = 400;

function ago(at: string, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(at)) / 60_000));
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

function statusText(link: ProjectLink, now: Date): string {
  if (link.status === "ok") return "online";
  if (link.status === "unverified") return "not checked yet";
  return `${link.status}${link.statusReason ? `: ${foldText(link.statusReason, 80)}` : ""}${link.verifiedAt ? `, checked ${ago(link.verifiedAt, now)}` : ""}`;
}

/** Links of one project (same key or name) together, in a stable order. */
function byProject(links: readonly ProjectLink[]): [string, ProjectLink[]][] {
  const groups = new Map<string, ProjectLink[]>();
  for (const link of links) {
    const key = link.projectKey ?? `name:${link.projectName.toLowerCase()}`;
    groups.set(key, [...(groups.get(key) ?? []), link]);
  }
  const envOrder = ["dev", "test", "staging", "prod"];
  const rank = (link: ProjectLink) => { const index = envOrder.indexOf(link.env.toLowerCase()); return index < 0 ? envOrder.length : index; };
  return [...groups.entries()].map(([key, group]) => [key, group.sort((a, b) => rank(a) - rank(b) || a.hostLabel.localeCompare(b.hostLabel))] as [string, ProjectLink[]]);
}

export function activityLine(entry: Activity, now?: Date): string {
  const when = now ? ago(entry.at, now) : localTime(new Date(entry.at));
  const where = `${entry.projectName || "project"}@${entry.env || entry.hostLabel || "host"}`;
  const ws = entry.workspaceName ? ` · workspace "${entry.workspaceName}"` : "";
  const what = entry.summary ? `${entry.title}: ${entry.summary}` : entry.title;
  return `- ${when} · ${where}${ws} · ${entry.source === "bot" ? "you" : "direct"} · ${foldText(what, 300)}`;
}

/** The "Projects" section of a bot's system prompt; null when it has nothing to say. */
export function projectsPrompt(input: { links: readonly ProjectLink[]; dispatches: readonly Dispatch[]; activity: readonly Activity[]; fleetAdmin: boolean; now?: Date }): string | null {
  const now = input.now ?? new Date();
  if (input.links.length === 0 && !input.fleetAdmin) return null;
  const lines: string[] = [];
  if (input.links.length === 0) {
    lines.push("You have no linked projects yet. When the user says which project a bot owns, call discover_projects with words from its name, then link_projects for its copies on each host (dev, test, prod).");
  } else {
    lines.push(
      "You lead the projects below. Each copy lives on a Paseo host; you work on it by starting coding agents there with delegate_task, continue with message_agent, read progress with check_agent or list_my_agents, and end one with stop_agent. Reports from those agents arrive in this chat as messages starting \"[Remote agent report\"; wait for them instead of polling. Tell the user briefly what you dispatched and where. When you learn what a project copy or workspace is for, or how to build, test or deploy it, save it with update_project_notes. Full notes: memory/projects.md.",
    );
    for (const [, group] of byProject(input.links)) {
      const head = group[0]!;
      lines.push(`\n${head.projectName || "project"}${head.projectKey ? ` (${head.projectKey})` : ""}`);
      for (const link of group) {
        const allow = ["read", ...link.allow].join("+");
        lines.push(`- ${linkLabel(link)} [link ${link.id}] host ${link.hostLabel || link.serverId} (${statusText(link, now)}), ${link.rootPath ?? "no folder"}, allows ${allow}.${link.purpose ? ` Purpose: ${foldText(link.purpose, 200)}` : ""}${link.notes ? ` Notes: ${foldText(link.notes, NOTES_IN_PROMPT)}` : ""}`);
        const workspaces = link.workspaces.filter((workspace) => !workspace.archived).slice(0, 8);
        if (workspaces.length) lines.push(`  workspaces: ${countedNames(workspaces.map((workspace) => `${workspace.name}${workspace.branch ? ` (${workspace.branch})` : ""}${workspace.notes ? ` — ${foldText(workspace.notes, 120)}` : ""}`), "; ")}`);
      }
    }
  }
  const active = input.dispatches.filter((row) => isActiveDispatch(row.state) || (row.state === "done" && now.getTime() - Date.parse(row.updatedAt) < 3_600_000));
  if (active.length) {
    lines.push("\nYour agents on other hosts:");
    for (const row of active.slice(-12)) lines.push(`- ${row.id} · ${row.projectName}@${row.env || row.hostLabel} · "${foldText(row.title, 60)}" · ${row.state}${row.pendingPermission ? ` (waiting for approval: ${foldText(row.pendingPermission.title, 60)})` : ""} · ${ago(row.updatedAt, now)}`);
  }
  const recent = input.activity.slice(-12).reverse();
  if (recent.length) {
    lines.push("\nRecent project activity (newest first; \"direct\" means someone worked on the host without you):");
    for (const entry of recent) lines.push(activityLine(entry, now));
  }
  let text = lines.join("\n");
  if (text.length > PROMPT_MAX) text = `${text.slice(0, PROMPT_MAX - 40)}\n[cut; see memory/projects.md]`;
  return text;
}

/** memory/projects.md: everything the bot knows about its projects, regenerated from the links and activity. */
export function projectsTopic(input: { botName: string; links: readonly ProjectLink[]; activity: readonly Activity[] }): string {
  const lines = [
    `# Projects of ${input.botName}`,
    "",
    "Generated by paseo-bots from your project links. Don't edit this file: save notes with update_project_notes (or in the bot's Projects settings) and they appear here.",
  ];
  for (const [, group] of byProject(input.links)) {
    const head = group[0]!;
    lines.push("", `## ${head.projectName || "project"}`, head.projectKey ? `Key: ${head.projectKey}` : "");
    for (const link of group) {
      lines.push("", `### ${linkLabel(link)} — host ${link.hostLabel || link.serverId}`);
      lines.push(`- Link: ${link.id} · project ${link.projectId} · folder ${link.rootPath ?? "?"} · allows ${["read", ...link.allow].join(", ")}`);
      if (link.purpose) lines.push(`- Purpose: ${link.purpose}`);
      if (link.notes) lines.push("- Notes:", ...link.notes.split("\n").map((line) => `  ${line}`));
      const workspaces = link.workspaces.filter((workspace) => !workspace.archived);
      if (workspaces.length) {
        lines.push("- Workspaces:");
        for (const workspace of workspaces) lines.push(`  - ${workspace.name} (${workspace.id})${workspace.branch ? ` branch ${workspace.branch}` : ""}${workspace.directory ? ` · ${workspace.directory}` : ""}${workspace.notes ? ` — ${workspace.notes}` : ""}`);
      }
      const history = input.activity.filter((entry) => entry.linkId === link.id).slice(-10).reverse();
      if (history.length) lines.push("- Recent activity:", ...history.map((entry) => `  ${activityLine(entry).replace(/^- /, "- " + entry.at.slice(0, 10) + " ")}`));
    }
  }
  if (input.links.length === 0) lines.push("", "No linked projects yet.");
  return redactSecrets(lines.filter((line, index, all) => !(line === "" && all[index - 1] === "")).join("\n")) + "\n";
}

/** Writes memory/projects.md when its text changed; a missing bot folder is created. */
export async function writeProjectsTopic(botId: string, text: string): Promise<boolean> {
  const path = memoryFilePath(botId, PROJECTS_TOPIC);
  if ((await readRegularText(path, 2 * 1024 * 1024).catch(() => null)) === text) return false;
  await ensureRealDirectory(botDataPath(botId), path.replace(/\/[^/]+$/, ""));
  await atomicWrite(path, text);
  return true;
}

/** One daily-log line for a project event, in a shape the chat brief doesn't mistake for a reply. */
export function projectLogLine(entry: Activity): string {
  return `- ${localTime(new Date(entry.at))} · project "${entry.projectName || "project"}@${entry.env || entry.hostLabel || "host"}" · ${entry.source === "bot" ? "your agent" : "direct"} · ${foldText(redactSecrets(entry.summary ? `${entry.title}: ${entry.summary}` : entry.title), 400)}`;
}

export async function logActivity(entries: readonly Activity[]): Promise<void> {
  for (const entry of entries) {
    await appendDailyLog(entry.botId, projectLogLine(entry), new Date(entry.at)).catch((error: unknown) => console.error("paseo-bots: couldn't write a project log line", error));
  }
}
