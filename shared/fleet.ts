import { z } from "zod";
import { parseManifestYaml } from "./fleet-yaml";

// The environment manifest: one versioned description of every project's
// development, test and production Paseo instances. Logical keys
// (project/environment/workspace) are what people and bots talk about; the
// ids a daemon hands back are recorded separately as bindings, so a moved or
// re-created resource is visible as drift instead of silently wrong.

const Key = z.string().min(1).max(80).regex(/^[a-z0-9][a-z0-9-]*$/, "Use lowercase letters, numbers and dashes");
const Ref = z.string().min(1).max(400);

export const FleetWorkspaceSchema = z.object({
  key: Key,
  title: z.string().min(1).max(200).optional(),
  isolation: z.enum(["local", "worktree"]).default("local"),
  /** Defaults to the instance's rootPath. */
  path: z.string().min(1).max(4_096).optional(),
  branch: z.string().min(1).max(200).optional(),
  baseRef: z.string().min(1).max(200).optional(),
  worktreeSlug: z.string().min(1).max(200).optional(),
}).strict();
export type FleetWorkspace = z.infer<typeof FleetWorkspaceSchema>;

export const FleetScheduleSchema = z.object({
  key: Key,
  /** Exactly one trigger source: the daemon's schedule, or a system that owns it (CI, monitoring). */
  scheduler: z.enum(["paseo", "external"]).default("paseo"),
  cron: z.string().min(1).max(200).optional(),
  every: z.string().min(1).max(50).optional(),
  timezone: z.string().min(1).max(100).optional(),
  provider: z.string().min(1).max(100).optional(),
  cwd: z.string().min(1).max(4_096).optional(),
  prompt: z.string().min(1).max(20_000).optional(),
  enabled: z.boolean().default(true),
  /** For scheduler: external, the system's job id, checked by reference only. */
  triggerRef: z.string().min(1).max(200).optional(),
}).strict();
export type FleetSchedule = z.infer<typeof FleetScheduleSchema>;

export const FleetInstanceSchema = z.object({
  /** The daemon's server id, as `status --json` reports it. */
  serverId: z.string().min(1).max(200),
  /** Where the runner looks up the daemon endpoint; never a credential. */
  endpointRef: Ref,
  rootPath: z.string().min(1).max(4_096),
  workspaces: z.array(FleetWorkspaceSchema).default([]),
  schedules: z.array(FleetScheduleSchema).default([]),
}).strict();
export type FleetInstance = z.infer<typeof FleetInstanceSchema>;

export const FleetPublishPolicySchema = z.object({
  mode: z.enum(["auto", "manual"]).default("manual"),
  window: z.object({
    startHour: z.number().int().min(0).max(23),
    endHour: z.number().int().min(0).max(23),
    timezone: z.string().min(1).max(100),
  }).strict().optional(),
  approvalRef: z.string().min(1).max(200).optional(),
  rollbackRef: z.string().min(1).max(200).optional(),
}).strict();
export type FleetPublishPolicy = z.infer<typeof FleetPublishPolicySchema>;

export const FleetEnvironmentSchema = z.object({
  environment: Key,
  purpose: z.string().min(1).max(1_000),
  policyRef: z.string().min(1).max(200),
  publish: FleetPublishPolicySchema.optional(),
  instances: z.array(FleetInstanceSchema).min(1),
}).strict();
export type FleetEnvironment = z.infer<typeof FleetEnvironmentSchema>;

export const FleetProjectSchema = z.object({
  projectKey: Key,
  owner: z.string().min(1).max(200),
  repository: z.string().min(1).max(1_000).optional(),
  /** Other projects in this manifest that must be released together or first. */
  dependsOn: z.array(Key).default([]),
  /** Services catalogued elsewhere; resolved by reference, not created here. */
  externalDependencies: z.array(Key).default([]),
  environments: z.array(FleetEnvironmentSchema).min(1),
}).strict();
export type FleetProject = z.infer<typeof FleetProjectSchema>;

export const FleetManifestSchema = z.object({
  apiVersion: z.literal("fleet/v1"),
  manifestRevision: z.string().min(1).max(200),
  externalDependencies: z.array(z.object({ key: Key, catalogRef: Ref }).strict()).default([]),
  projects: z.array(FleetProjectSchema).min(1),
}).strict();
export type FleetManifest = z.infer<typeof FleetManifestSchema>;

/** A receipt: the real id a daemon gave a logical resource, and what it was asked to be. */
export const FleetBindingSchema = z.object({
  manifestRevision: z.string().max(200),
  projectKey: Key,
  environment: Key,
  serverId: z.string().max(200),
  endpointRef: Ref,
  kind: z.enum(["project", "workspace", "schedule"]),
  /** Workspace or schedule key; "project" for a project binding. */
  key: z.string().max(200),
  resourceId: z.string().min(1).max(400),
  path: z.string().max(4_096).nullable(),
  fingerprint: z.string().max(128),
  verifiedAt: z.string(),
}).strict();
export type FleetBinding = z.infer<typeof FleetBindingSchema>;

export const FleetStateSchema = z.object({
  version: z.literal(1),
  bindings: z.array(FleetBindingSchema),
}).strict();
export type FleetState = z.infer<typeof FleetStateSchema>;

/** What a plan proposes for one logical resource; running it again must converge. */
export const FleetPlanActionSchema = z.object({
  op: z.enum(["create", "update", "reuse"]),
  kind: z.enum(["project", "workspace", "schedule"]),
  address: z.string(),
  projectKey: z.string(),
  environment: z.string(),
  serverId: z.string(),
  endpointRef: z.string(),
  key: z.string(),
  dependsOn: z.array(z.string()),
  resourceId: z.string().nullable(),
  reason: z.string(),
  desired: z.record(z.string(), z.unknown()),
  actual: z.record(z.string(), z.unknown()).optional(),
});
export type FleetPlanAction = z.infer<typeof FleetPlanActionSchema>;

export const FleetPlanResultSchema = z.object({
  manifestRevision: z.string(),
  actions: z.array(FleetPlanActionSchema),
  conflicts: z.array(z.object({ address: z.string(), reason: z.string() })),
  unreachable: z.array(z.object({ address: z.string(), endpointRef: z.string(), error: z.string() })),
  counts: z.object({ create: z.number().int(), update: z.number().int(), reuse: z.number().int(), conflict: z.number().int(), unreachable: z.number().int() }),
});
export type FleetPlanResult = z.infer<typeof FleetPlanResultSchema>;

export const FleetApplyResultSchema = z.object({
  plan: FleetPlanResultSchema,
  applied: z.array(z.object({ address: z.string(), kind: z.enum(["project", "workspace", "schedule"]), resourceId: z.string() })),
  failed: z.array(z.object({ address: z.string(), reason: z.string() })),
  skipped: z.array(z.object({ address: z.string(), reason: z.string() })),
});
export type FleetApplyResult = z.infer<typeof FleetApplyResultSchema>;

export interface ManifestIssue { severity: "error" | "warning"; message: string; address: string }

/** Parses JSON or the YAML subset and validates the schema and cross-references. */
export function parseManifest(text: string): { manifest: FleetManifest | null; issues: ManifestIssue[] } {
  let raw: unknown;
  try {
    raw = text.trimStart().startsWith("{") ? JSON.parse(text) : parseManifestYaml(text);
  } catch (error) {
    return { manifest: null, issues: [{ severity: "error", address: "manifest", message: `Could not read the manifest: ${error instanceof Error ? error.message : String(error)}` }] };
  }
  const parsed = FleetManifestSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      manifest: null,
      issues: parsed.error.issues.map((issue) => ({ severity: "error" as const, address: issue.path.join(".") || "manifest", message: issue.message })),
    };
  }
  return { manifest: parsed.data, issues: validateManifest(parsed.data) };
}

/** Cross-reference checks the schema can't express: dependencies exist and don't cycle, keys are unique. */
export function validateManifest(manifest: FleetManifest): ManifestIssue[] {
  const issues: ManifestIssue[] = [];
  const projects = new Map<string, FleetProject>();
  for (const project of manifest.projects) {
    if (projects.has(project.projectKey)) issues.push({ severity: "error", address: project.projectKey, message: "Duplicate projectKey" });
    projects.set(project.projectKey, project);
    const environments = new Set<string>();
    for (const environment of project.environments) {
      if (environments.has(environment.environment)) issues.push({ severity: "error", address: address(project.projectKey, environment.environment), message: "Duplicate environment" });
      environments.add(environment.environment);
      const servers = new Set<string>();
      for (const instance of environment.instances) {
        if (servers.has(instance.serverId)) issues.push({ severity: "error", address: address(project.projectKey, environment.environment, instance.serverId), message: "Duplicate serverId in this environment" });
        servers.add(instance.serverId);
        const workspaceKeys = new Set<string>();
        for (const workspace of instance.workspaces) {
          if (workspaceKeys.has(workspace.key)) issues.push({ severity: "error", address: address(project.projectKey, environment.environment, instance.serverId, workspace.key), message: "Duplicate workspace key" });
          workspaceKeys.add(workspace.key);
          if (workspace.isolation === "worktree" && !workspace.branch && !workspace.baseRef) issues.push({ severity: "warning", address: address(project.projectKey, environment.environment, instance.serverId, workspace.key), message: "A worktree workspace needs a branch or a base ref for a reproducible checkout" });
        }
        const scheduleKeys = new Set<string>();
        for (const schedule of instance.schedules) {
          if (scheduleKeys.has(schedule.key)) issues.push({ severity: "error", address: address(project.projectKey, environment.environment, instance.serverId, schedule.key), message: "Duplicate schedule key" });
          scheduleKeys.add(schedule.key);
          const owned = schedule.scheduler === "external";
          if (owned && !schedule.triggerRef) issues.push({ severity: "error", address: address(project.projectKey, environment.environment, instance.serverId, schedule.key), message: "An external schedule needs triggerRef so it is checked, not recreated" });
          if (!owned && !schedule.cron && !schedule.every) issues.push({ severity: "error", address: address(project.projectKey, environment.environment, instance.serverId, schedule.key), message: "A Paseo schedule needs cron or every" });
          if (!owned && !schedule.prompt) issues.push({ severity: "error", address: address(project.projectKey, environment.environment, instance.serverId, schedule.key), message: "A Paseo schedule needs a prompt" });
          if (!owned && !schedule.cwd) issues.push({ severity: "error", address: address(project.projectKey, environment.environment, instance.serverId, schedule.key), message: "A cross-machine schedule needs an explicit cwd on the target" });
        }
      }
    }
  }
  const external = new Set(manifest.externalDependencies.map((entry) => entry.key));
  for (const project of manifest.projects) {
    for (const dependency of project.dependsOn) {
      if (!projects.has(dependency)) issues.push({ severity: "error", address: project.projectKey, message: `dependsOn "${dependency}" is not a project in this manifest` });
      if (dependency === project.projectKey) issues.push({ severity: "error", address: project.projectKey, message: "A project cannot depend on itself" });
    }
    for (const dependency of project.externalDependencies) {
      if (external.has(dependency)) continue;
      if (projects.has(dependency)) continue;
      issues.push({ severity: "warning", address: project.projectKey, message: `external dependency "${dependency}" is not catalogued in externalDependencies` });
    }
  }
  for (const cycle of dependencyCycles(manifest)) issues.push({ severity: "error", address: cycle.join(" → "), message: "Dependency cycle" });
  return issues;
}

function dependencyCycles(manifest: FleetManifest): string[][] {
  const graph = new Map(manifest.projects.map((project) => [project.projectKey, project.dependsOn]));
  const cycles: string[][] = [];
  const visiting = new Set<string>();
  const done = new Set<string>();
  const path: string[] = [];
  const walk = (key: string) => {
    if (visiting.has(key)) { cycles.push([...path.slice(path.indexOf(key)), key]); return; }
    if (done.has(key)) return;
    visiting.add(key);
    path.push(key);
    for (const next of graph.get(key) ?? []) if (graph.has(next)) walk(next);
    path.pop();
    visiting.delete(key);
    done.add(key);
  };
  for (const key of graph.keys()) walk(key);
  return cycles;
}

/** `project/environment`, `project/environment@serverId`, and `project/environment@serverId/workspace`. */
export function address(projectKey: string, environment: string, serverId?: string, key?: string): string {
  const base = `${projectKey}/${environment}${serverId ? `@${serverId}` : ""}`;
  return key ? `${base}/${key}` : base;
}

/** A workspace's directory: its own `path`, else the instance's root. */
export function workspacePath(instance: FleetInstance, workspace: FleetWorkspace): string {
  return (workspace.path ?? instance.rootPath).replace(/\/+$/, "") || "/";
}

/** What a resource must look like, for detecting drift without comparing names. */
export function fingerprint(value: unknown): string {
  const stable = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(stable);
    if (input && typeof input === "object") {
      return Object.fromEntries(Object.entries(input as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, entry]) => [key, stable(entry)]));
    }
    return input;
  };
  // A digest, not the shape itself: a schedule's prompt is arbitrary text, and
  // a receipt holding the whole body would stop fitting its own schema.
  const text = JSON.stringify(stable(value));
  let first = 0x811c9dc5;
  let second = 0x01000193;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193) >>> 0;
    second = Math.imul((second + code) >>> 0, 0x85ebca6b) >>> 0;
    second = (second ^ (second >>> 13)) >>> 0;
  }
  return `fp:${first.toString(16).padStart(8, "0")}${second.toString(16).padStart(8, "0")}`;
}

/** Projects in dependency order (dependencies first); throws on a cycle. */
export function dependencyOrder(manifest: FleetManifest): FleetProject[] {
  const byKey = new Map(manifest.projects.map((project) => [project.projectKey, project]));
  const ordered: FleetProject[] = [];
  const seen = new Set<string>();
  const visit = (project: FleetProject, stack: Set<string>) => {
    if (seen.has(project.projectKey)) return;
    if (stack.has(project.projectKey)) throw new Error(`Dependency cycle at ${project.projectKey}`);
    stack.add(project.projectKey);
    for (const dependency of project.dependsOn) {
      const next = byKey.get(dependency);
      if (next) visit(next, stack);
    }
    stack.delete(project.projectKey);
    seen.add(project.projectKey);
    ordered.push(project);
  };
  for (const project of manifest.projects) visit(project, new Set());
  return ordered;
}
