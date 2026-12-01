import { spawn } from "node:child_process";
import type {
  AgentRunInput, FleetTarget, ProjectInfo, ScheduleInfo, ScheduleInput, ScriptInfo, TargetStatus, WorkspaceCreateInput, WorkspaceInfo,
} from "./target";

// The real Paseo CLI, called with argument arrays only: manifest values are
// data, never shell. Every command names its target with --host and asks for
// --json, because a table is for people and a diff needs fields.

export interface CommandResult { code: number; stdout: string; stderr: string }
export type CommandRunner = (argv: string[], options: { timeoutMs: number }) => Promise<CommandResult>;

export class FleetCliError extends Error {
  constructor(readonly what: string, readonly code: number, readonly stderr: string) {
    super(`${what} failed (exit ${code}): ${stderr.trim().slice(0, 400) || "no output"}`);
  }
}

/** Runs one command without a shell, capturing stdout/stderr and killing it on timeout. */
export const nodeRunner: CommandRunner = (argv, { timeoutMs }) => new Promise((resolve, reject) => {
  const child = spawn(argv[0]!, argv.slice(1), { stdio: ["ignore", "pipe", "pipe"], shell: false });
  let stdout = "";
  let stderr = "";
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  child.on("error", (error) => { clearTimeout(timer); reject(error); });
  child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }); });
});

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function list(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  const object = record(value);
  for (const key of ["entries", "items", "projects", "workspaces", "schedules", "data"]) {
    if (Array.isArray(object[key])) return object[key] as unknown[];
  }
  return [];
}

function projectOf(raw: unknown): ProjectInfo | null {
  const entry = record(raw);
  const id = text(entry.projectId) ?? text(entry.id);
  const path = text(entry.path) ?? text(entry.rootPath) ?? text(entry.projectRootPath);
  if (!id || !path) return null;
  return { id, path, name: text(entry.name) ?? path.split("/").filter(Boolean).at(-1) ?? path };
}

function workspaceOf(raw: unknown): WorkspaceInfo | null {
  const entry = record(raw);
  const id = text(entry.workspaceId) ?? text(entry.id);
  const path = text(entry.cwd) ?? text(entry.workspaceDirectory) ?? text(entry.path);
  if (!id || !path) return null;
  return {
    id,
    path,
    title: text(entry.name) ?? text(entry.title) ?? "",
    projectName: text(entry.project) ?? text(entry.projectDisplayName) ?? "",
    isolation: text(entry.isolation),
  };
}

function scheduleOf(raw: unknown): ScheduleInfo | null {
  const entry = record(raw);
  const id = text(entry.id) ?? text(entry.scheduleId);
  if (!id) return null;
  const cadence = record(entry.cadence);
  const target = record(entry.target);
  const config = record(target.config);
  const display = text(entry.cadence);
  // `ls` prints "cron:0 9 * * * (Asia/Shanghai)"; `inspect` returns fields.
  const parsed = display?.match(/^cron:(.+?)(?:\s+\((.+)\))?$/);
  return {
    id,
    name: text(entry.name) ?? "",
    prompt: text(entry.prompt),
    cron: text(cadence.expression) ?? parsed?.[1] ?? null,
    every: text(cadence.duration) ?? text(cadence.every) ?? null,
    timezone: text(cadence.timezone) ?? parsed?.[2] ?? null,
    provider: text(config.provider) ?? (text(target.type)?.startsWith("new-agent:") ? text(target.type)!.slice("new-agent:".length) : null),
    cwd: text(config.cwd) ?? null,
    paused: text(entry.status) === "paused" || entry.paused === true,
  };
}

export class PaseoCli implements FleetTarget {
  constructor(private readonly options: { runner?: CommandRunner; binary?: string; timeoutMs?: number; hosts?: Record<string, string> } = {}) {}

  private get runner(): CommandRunner { return this.options.runner ?? nodeRunner; }
  private get binary(): string { return this.options.binary ?? "paseo"; }
  private get timeoutMs(): number { return this.options.timeoutMs ?? 60_000; }

  /** A manifest's endpointRef is a logical name; the runner holds the actual host. */
  private host(endpoint: string): string {
    const resolved = this.options.hosts?.[endpoint];
    if (this.options.hosts && !resolved) throw new Error(`No host is configured for endpoint ${endpoint}`);
    return resolved ?? endpoint;
  }

  /** One CLI call with an explicit target and JSON output. */
  async exec(endpoint: string, args: string[], what: string): Promise<{ json: unknown; stdout: string }> {
    const argv = [this.binary, ...args, "--json", "--host", this.host(endpoint)];
    const result = await this.runner(argv, { timeoutMs: this.timeoutMs });
    if (result.code !== 0) throw new FleetCliError(what, result.code, result.stderr);
    const trimmed = result.stdout.trim();
    if (!trimmed) return { json: null, stdout: "" };
    try {
      return { json: JSON.parse(trimmed) as unknown, stdout: trimmed };
    } catch {
      throw new FleetCliError(`${what} (unreadable JSON)`, result.code, trimmed.slice(0, 300));
    }
  }

  async version(): Promise<string | null> {
    const result = await this.runner([this.binary, "--version"], { timeoutMs: this.timeoutMs });
    return result.code === 0 ? result.stdout.trim().split(/\s+/)[0] ?? null : null;
  }

  async status(endpoint: string): Promise<TargetStatus> {
    try {
      const { json } = await this.exec(endpoint, ["status"], "paseo status");
      const entry = record(json);
      const serverId = text(entry.serverId) ?? text(record(entry.daemon).serverId);
      return { reachable: true, serverId, version: text(entry.daemonVersion) ?? text(entry.version), error: null };
    } catch (error) {
      return { reachable: false, serverId: null, version: null, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async projects(endpoint: string): Promise<ProjectInfo[]> {
    const { json } = await this.exec(endpoint, ["project", "ls"], "paseo project ls");
    return list(json).map(projectOf).filter((entry): entry is ProjectInfo => entry !== null);
  }

  async workspaces(endpoint: string): Promise<WorkspaceInfo[]> {
    const { json } = await this.exec(endpoint, ["workspace", "ls", "--background"], "paseo workspace ls");
    return list(json).map(workspaceOf).filter((entry): entry is WorkspaceInfo => entry !== null);
  }

  async schedules(endpoint: string): Promise<ScheduleInfo[]> {
    const { json } = await this.exec(endpoint, ["schedule", "ls", "--all"], "paseo schedule ls");
    const listed = list(json).map(scheduleOf).filter((entry): entry is ScheduleInfo => entry !== null);
    // The list has a display cadence; inspect gives the fields a diff needs.
    const detailed: ScheduleInfo[] = [];
    for (const schedule of listed) {
      try {
        const { json: inspected } = await this.exec(endpoint, ["schedule", "inspect", schedule.id], "paseo schedule inspect");
        detailed.push(scheduleOf(inspected) ?? schedule);
      } catch {
        detailed.push(schedule);
      }
    }
    return detailed;
  }

  async createProject(endpoint: string, rootPath: string): Promise<ProjectInfo> {
    const { json } = await this.exec(endpoint, ["project", "create", rootPath], "paseo project create");
    const project = projectOf(json);
    if (!project) throw new FleetCliError("paseo project create (no projectId)", 0, JSON.stringify(json).slice(0, 300));
    return project;
  }

  async createWorkspace(endpoint: string, input: WorkspaceCreateInput): Promise<WorkspaceInfo> {
    const args = ["workspace", "create", "--project", input.projectId, "--path", input.path, "--isolation", input.isolation, "--background"];
    if (input.title) args.push("--title", input.title);
    if (input.isolation === "worktree") {
      args.push("--mode", "branch-off");
      if (input.branch) args.push("--new-branch", input.branch);
      if (input.baseRef) args.push("--base", input.baseRef);
      if (input.worktreeSlug) args.push("--worktree-slug", input.worktreeSlug);
    }
    const { json } = await this.exec(endpoint, args, "paseo workspace create");
    const workspace = workspaceOf(json);
    if (!workspace) throw new FleetCliError("paseo workspace create (no workspaceId)", 0, JSON.stringify(json).slice(0, 300));
    return workspace;
  }

  async renameWorkspace(endpoint: string, id: string, title: string): Promise<void> {
    await this.exec(endpoint, ["workspace", "rename", id, title], "paseo workspace rename");
  }

  async createSchedule(endpoint: string, input: ScheduleInput): Promise<ScheduleInfo> {
    const args = ["schedule", "create", input.prompt, "--name", input.key];
    if (input.cron) args.push("--cron", input.cron);
    if (input.every) args.push("--every", input.every);
    if (input.timezone) args.push("--timezone", input.timezone);
    if (input.provider) args.push("--provider", input.provider);
    if (input.cwd) args.push("--cwd", input.cwd);
    const { json } = await this.exec(endpoint, args, "paseo schedule create");
    const schedule = scheduleOf(json);
    if (!schedule) throw new FleetCliError("paseo schedule create (no id)", 0, JSON.stringify(json).slice(0, 300));
    if (!input.enabled) await this.setSchedulePaused(endpoint, schedule.id, true);
    return { ...schedule, paused: !input.enabled };
  }

  async updateSchedule(endpoint: string, id: string, input: ScheduleInput): Promise<ScheduleInfo> {
    const args = ["schedule", "update", id, "--name", input.key, "--prompt", input.prompt];
    if (input.cron) args.push("--cron", input.cron);
    if (input.timezone) args.push("--timezone", input.timezone);
    if (input.provider) args.push("--provider", input.provider);
    if (input.cwd) args.push("--cwd", input.cwd);
    const { json } = await this.exec(endpoint, args, "paseo schedule update");
    const schedule = scheduleOf(json);
    if (!schedule) throw new FleetCliError("paseo schedule update (no id)", 0, JSON.stringify(json).slice(0, 300));
    await this.setSchedulePaused(endpoint, id, !input.enabled);
    return { ...schedule, paused: !input.enabled };
  }

  async setSchedulePaused(endpoint: string, id: string, paused: boolean): Promise<void> {
    await this.exec(endpoint, ["schedule", paused ? "pause" : "resume", id], `paseo schedule ${paused ? "pause" : "resume"}`);
  }

  async scriptList(endpoint: string, workspaceId: string): Promise<ScriptInfo[]> {
    const { json } = await this.exec(endpoint, ["script", "ls", "--workspace", workspaceId], "paseo script ls");
    return list(json).map((raw) => {
      const entry = record(raw);
      return { name: text(entry.name) ?? "", command: text(entry.command), running: entry.running === true || text(entry.status) === "running" };
    }).filter((entry) => entry.name);
  }

  async startScript(endpoint: string, name: string, workspaceId: string): Promise<void> {
    await this.exec(endpoint, ["script", "start", name, "--workspace", workspaceId], "paseo script start");
  }

  async runAgent(endpoint: string, input: AgentRunInput): Promise<{ agentId: string }> {
    const args = ["run", "--no-wait", "--json"];
    // `run` takes its own --json; the shared tail would duplicate it, so this one is built by hand.
    if (input.workspaceId) args.push("--workspace", input.workspaceId);
    if (input.cwd) args.push("--cwd", input.cwd);
    if (input.provider) args.push("--provider", input.provider);
    if (input.title) args.push("--title", input.title);
    for (const [key, value] of Object.entries(input.labels ?? {})) args.push("--label", `${key}=${value}`);
    args.push("--host", endpoint, input.prompt);
    const result = await this.runner([this.binary, ...args], { timeoutMs: this.timeoutMs });
    if (result.code !== 0) throw new FleetCliError("paseo run", result.code, result.stderr);
    let json: unknown = null;
    try { json = JSON.parse(result.stdout.trim()); } catch { /* fall through */ }
    const entry = record(json);
    const agentId = text(entry.agentId) ?? text(entry.id) ?? text(record(entry.agent).id);
    if (!agentId) throw new FleetCliError("paseo run (no agentId)", 0, result.stdout.slice(0, 300));
    return { agentId };
  }

  async inspectAgent(endpoint: string, agentId: string): Promise<{ status: string | null; labels: Record<string, string>; archivedAt: string | null }> {
    const { json } = await this.exec(endpoint, ["inspect", agentId], "paseo inspect");
    const entry = record(json);
    const agent = record(entry.agent);
    const rawLabels = record(agent.labels ?? entry.labels);
    return {
      status: text(agent.status) ?? text(entry.status),
      labels: Object.fromEntries(Object.entries(rawLabels).flatMap(([key, value]) => typeof value === "string" ? [[key, value]] : [])),
      archivedAt: text(agent.archivedAt) ?? text(entry.archivedAt),
    };
  }
}
