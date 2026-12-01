// What the bootstrap engine needs from a Paseo daemon. The CLI adapter is the
// real implementation; tests and demos use an in-memory one. Every call takes
// the endpoint explicitly, and every workspace/agent/schedule is addressed
// together with the server it belongs to.

export interface TargetStatus {
  reachable: boolean;
  serverId: string | null;
  version: string | null;
  error: string | null;
}

export interface ProjectInfo { id: string; path: string; name: string }

export interface WorkspaceInfo {
  id: string;
  path: string;
  title: string;
  /** The project's display name; a daemon's workspace listing has no project id. */
  projectName: string;
  isolation: string | null;
}

export interface ScheduleInfo {
  id: string;
  name: string;
  prompt: string | null;
  cron: string | null;
  every: string | null;
  timezone: string | null;
  provider: string | null;
  cwd: string | null;
  paused: boolean;
}

export interface WorkspaceCreateInput {
  projectId: string;
  path: string;
  title?: string;
  isolation: "local" | "worktree";
  branch?: string;
  baseRef?: string;
  worktreeSlug?: string;
}

export interface ScheduleInput {
  key: string;
  cron?: string;
  every?: string;
  timezone?: string;
  provider?: string;
  cwd?: string;
  prompt: string;
  enabled: boolean;
}

export interface ScriptInfo { name: string; command: string | null; running: boolean }

export interface AgentRunInput {
  workspaceId?: string;
  cwd?: string;
  provider?: string;
  prompt: string;
  title?: string;
  labels?: Record<string, string>;
}

export interface FleetTarget {
  status(endpoint: string): Promise<TargetStatus>;
  projects(endpoint: string): Promise<ProjectInfo[]>;
  workspaces(endpoint: string): Promise<WorkspaceInfo[]>;
  schedules(endpoint: string): Promise<ScheduleInfo[]>;
  createProject(endpoint: string, rootPath: string): Promise<ProjectInfo>;
  createWorkspace(endpoint: string, input: WorkspaceCreateInput): Promise<WorkspaceInfo>;
  renameWorkspace(endpoint: string, id: string, title: string): Promise<void>;
  createSchedule(endpoint: string, input: ScheduleInput): Promise<ScheduleInfo>;
  updateSchedule(endpoint: string, id: string, input: ScheduleInput): Promise<ScheduleInfo>;
  setSchedulePaused(endpoint: string, id: string, paused: boolean): Promise<void>;
  scriptList(endpoint: string, workspaceId: string): Promise<ScriptInfo[]>;
  startScript(endpoint: string, name: string, workspaceId: string): Promise<void>;
  runAgent(endpoint: string, input: AgentRunInput): Promise<{ agentId: string }>;
  inspectAgent(endpoint: string, agentId: string): Promise<{ status: string | null; labels: Record<string, string>; archivedAt: string | null }>;
}
