import { address, fingerprint, workspacePath, type FleetApplyResult, type FleetBinding, type FleetEnvironment, type FleetInstance, type FleetManifest, type FleetPlanAction, type FleetPlanResult, type FleetProject, type FleetSchedule, type FleetWorkspace } from "../../shared/fleet";
import type { FleetStateStore } from "./state";
import type { FleetTarget, ProjectInfo, ScheduleInfo, WorkspaceInfo } from "./target";

// plan / apply for one manifest: read what the daemons actually have, decide
// create / update / reuse / conflict / unreachable per logical resource, then
// write in dependency order and save a receipt immediately after each write.
// Running plan again on an unchanged manifest must report zero creates and
// zero updates.

export type ActionOp = FleetPlanAction["op"];
export type ResourceKind = FleetPlanAction["kind"];
export type PlanAction = FleetPlanAction;
export type PlanProblem = FleetPlanResult["conflicts"][number];
export type PlanResult = FleetPlanResult;
export type ApplyResult = FleetApplyResult;

interface EndpointSnapshot {
  reachable: boolean;
  serverId: string | null;
  error: string | null;
  projects: ProjectInfo[];
  workspaces: WorkspaceInfo[];
  schedules: ScheduleInfo[];
}

const normalizePath = (path: string) => path.replace(/\/+$/, "") || "/";

function desiredWorkspace(instance: FleetInstance, workspace: FleetWorkspace): Record<string, unknown> {
  return {
    path: workspace.isolation === "worktree" ? normalizePath(workspace.path ?? instance.rootPath) : normalizePath(workspacePath(instance, workspace)),
    title: workspace.title ?? workspace.key,
    isolation: workspace.isolation,
    ...(workspace.branch ? { branch: workspace.branch } : {}),
    ...(workspace.baseRef ? { baseRef: workspace.baseRef } : {}),
    ...(workspace.worktreeSlug ? { worktreeSlug: workspace.worktreeSlug } : {}),
  };
}

function desiredSchedule(schedule: FleetSchedule): Record<string, unknown> {
  return {
    cron: schedule.cron ?? null,
    every: schedule.every ?? null,
    timezone: schedule.timezone ?? null,
    provider: schedule.provider ?? null,
    cwd: schedule.cwd ?? null,
    prompt: schedule.prompt ?? null,
    enabled: schedule.enabled,
  };
}

function scheduleMatches(desired: Record<string, unknown>, actual: ScheduleInfo): boolean {
  return (desired.cron ?? null) === (actual.cron ?? null)
    && (desired.every ?? null) === (actual.every ?? null)
    && (desired.timezone ?? null) === (actual.timezone ?? null)
    && (desired.provider ?? null) === (actual.provider ?? null)
    && (desired.cwd ?? null) === (actual.cwd ?? null)
    && (desired.prompt ?? null) === (actual.prompt ?? null)
    && desired.enabled === !actual.paused;
}

async function snapshot(endpoint: string, cache: Map<string, Promise<EndpointSnapshot>>, target: FleetTarget): Promise<EndpointSnapshot> {
  const existing = cache.get(endpoint);
  if (existing) return existing;
  const loading = (async () => {
    const status = await target.status(endpoint);
    if (!status.reachable) return { reachable: false, serverId: null, error: status.error ?? "unreachable", projects: [], workspaces: [], schedules: [] };
    const [projects, workspaces, schedules] = await Promise.all([target.projects(endpoint), target.workspaces(endpoint), target.schedules(endpoint)]);
    return { reachable: true, serverId: status.serverId, error: null, projects, workspaces, schedules };
  })();
  cache.set(endpoint, loading);
  return loading;
}

function bindingAddress(entry: FleetBinding): string {
  return address(entry.projectKey, entry.environment, entry.serverId, entry.kind === "project" ? undefined : entry.key);
}

/** Computes what this manifest needs on each daemon, without writing anything. */
export async function planFleet(manifest: FleetManifest, target: FleetTarget, store: FleetStateStore): Promise<PlanResult> {
  const actions: PlanAction[] = [];
  const conflicts: PlanProblem[] = [];
  const unreachable: PlanResult["unreachable"] = [];
  const snapshots = new Map<string, Promise<EndpointSnapshot>>();
  const receipts = await store.snapshot();
  const receiptFor = (projectKey: string, environment: string, serverId: string, kind: ResourceKind, key: string) =>
    receipts.find((entry) => entry.projectKey === projectKey && entry.environment === environment && entry.serverId === serverId && entry.kind === kind && entry.key === key);

  const order = dependencyOrderProjects(manifest);
  for (const project of order) {
    for (const environment of project.environments) {
      for (const instance of environment.instances) {
        const environmentAddress = address(project.projectKey, environment.environment, instance.serverId);
        const snap = await snapshot(instance.endpointRef, snapshots, target);
        if (!snap.reachable) {
          unreachable.push({ address: environmentAddress, endpointRef: instance.endpointRef, error: snap.error ?? "unreachable" });
          continue;
        }
        if (snap.serverId && snap.serverId !== instance.serverId) {
          // Never write to a daemon that is not the one the manifest names:
          // endpoints move between hosts, and a wrong write creates resources
          // in an environment nobody asked for.
          conflicts.push({ address: environmentAddress, reason: `endpoint ${instance.endpointRef} reports serverId ${snap.serverId}, but the manifest expects ${instance.serverId}` });
          continue;
        }
        const projectAddress = address(project.projectKey, environment.environment, instance.serverId);
        const projectReceipt = receiptFor(project.projectKey, environment.environment, instance.serverId, "project", "project");
        const desiredPath = normalizePath(instance.rootPath);
        const matches = snap.projects.filter((entry) => normalizePath(entry.path) === desiredPath);
        const byReceipt = projectReceipt ? snap.projects.find((entry) => entry.id === projectReceipt.resourceId) : undefined;
        if (byReceipt && normalizePath(byReceipt.path) !== desiredPath) {
          conflicts.push({ address: projectAddress, reason: `project ${byReceipt.id} moved to ${byReceipt.path}; the manifest expects ${desiredPath}` });
          continue;
        }
        if (!byReceipt && matches.length > 1) {
          conflicts.push({ address: projectAddress, reason: `${matches.length} projects are registered at ${desiredPath}; refusing to choose one` });
          continue;
        }
        const projectMatch = byReceipt ?? matches[0];
        if (projectMatch) {
          const drift = projectReceipt && projectReceipt.resourceId !== projectMatch.id;
          actions.push({ op: drift || !projectReceipt ? "update" : "reuse", kind: "project", address: projectAddress, projectKey: project.projectKey, environment: environment.environment, serverId: instance.serverId, endpointRef: instance.endpointRef, key: "project", dependsOn: [], resourceId: projectMatch.id, reason: drift ? `the receipt pointed at another id; reusing ${projectMatch.id}` : `project ${projectMatch.id} is registered at ${desiredPath}`, desired: { path: desiredPath }, actual: { path: projectMatch.path } });
        } else {
          actions.push({ op: "create", kind: "project", address: projectAddress, projectKey: project.projectKey, environment: environment.environment, serverId: instance.serverId, endpointRef: instance.endpointRef, key: "project", dependsOn: [], resourceId: null, reason: `no project is registered at ${desiredPath}`, desired: { path: desiredPath } });
        }
        const projectId = projectMatch?.id ?? null;

        for (const workspace of instance.workspaces) {
          const workspaceAddress = address(project.projectKey, environment.environment, instance.serverId, workspace.key);
          const desired = desiredWorkspace(instance, workspace);
          const receipt = receiptFor(project.projectKey, environment.environment, instance.serverId, "workspace", workspace.key);
          const byId = receipt ? snap.workspaces.find((entry) => entry.id === receipt.resourceId) : undefined;
          const candidates = byId ? [byId] : snap.workspaces.filter((entry) => normalizePath(entry.path) === String(desired.path) && entry.projectName === (projectMatch?.name ?? ""));
          if (candidates.length > 1) {
            conflicts.push({ address: workspaceAddress, reason: `${candidates.length} workspaces match ${desired.path}; a receipt or a unique path is needed` });
            continue;
          }
          const actual = candidates[0];
          if (!actual) {
            actions.push({ op: "create", kind: "workspace", address: workspaceAddress, projectKey: project.projectKey, environment: environment.environment, serverId: instance.serverId, endpointRef: instance.endpointRef, key: workspace.key, dependsOn: [projectAddress], resourceId: null, reason: `no workspace at ${desired.path}`, desired });
            continue;
          }
          if (normalizePath(actual.path) !== String(desired.path)) {
            conflicts.push({ address: workspaceAddress, reason: `workspace ${actual.id} is at ${actual.path}, not ${desired.path}` });
            continue;
          }
          if (desired.isolation === "worktree") {
            // A managed worktree's directory is chosen by the daemon; a local
            // workspace at the same source path is a different resource.
            if (actual.isolation !== "worktree") {
              conflicts.push({ address: workspaceAddress, reason: `workspace ${actual.id} is ${actual.isolation ?? "local"}, but the manifest asks for a worktree` });
              continue;
            }
          }
          const titleDrift = actual.title !== String(desired.title);
          actions.push({ op: titleDrift ? "update" : "reuse", kind: "workspace", address: workspaceAddress, projectKey: project.projectKey, environment: environment.environment, serverId: instance.serverId, endpointRef: instance.endpointRef, key: workspace.key, dependsOn: [projectAddress], resourceId: actual.id, reason: titleDrift ? `title is "${actual.title}", not "${desired.title}"` : `workspace ${actual.id} matches`, desired: { ...desired, title: desired.title, path: desired.path }, actual: { path: actual.path, title: actual.title, isolation: actual.isolation } });
        }

        for (const schedule of instance.schedules) {
          const scheduleAddress = address(project.projectKey, environment.environment, instance.serverId, schedule.key);
          if (schedule.scheduler === "external") {
            actions.push({ op: "reuse", kind: "schedule", address: scheduleAddress, projectKey: project.projectKey, environment: environment.environment, serverId: instance.serverId, endpointRef: instance.endpointRef, key: schedule.key, dependsOn: [projectAddress], resourceId: schedule.triggerRef ?? null, reason: `owned by ${schedule.triggerRef}; checked by reference only`, desired: desiredSchedule(schedule) });
            continue;
          }
          const desired = desiredSchedule(schedule);
          const receipt = receiptFor(project.projectKey, environment.environment, instance.serverId, "schedule", schedule.key);
          const byId = receipt ? snap.schedules.find((entry) => entry.id === receipt.resourceId) : undefined;
          const candidates = byId ? [byId] : snap.schedules.filter((entry) => entry.name === schedule.key);
          if (candidates.length > 1) {
            conflicts.push({ address: scheduleAddress, reason: `${candidates.length} schedules are named ${schedule.key}; delete one or add a receipt` });
            continue;
          }
          const actual = candidates[0];
          if (!actual) {
            actions.push({ op: "create", kind: "schedule", address: scheduleAddress, projectKey: project.projectKey, environment: environment.environment, serverId: instance.serverId, endpointRef: instance.endpointRef, key: schedule.key, dependsOn: [projectAddress], resourceId: null, reason: `no schedule named ${schedule.key}`, desired });
            continue;
          }
          const same = scheduleMatches(desired, actual);
          actions.push({ op: same ? "reuse" : "update", kind: "schedule", address: scheduleAddress, projectKey: project.projectKey, environment: environment.environment, serverId: instance.serverId, endpointRef: instance.endpointRef, key: schedule.key, dependsOn: [projectAddress], resourceId: actual.id, reason: same ? `schedule ${actual.id} matches` : "the daemon's schedule differs from the manifest", desired, actual: { cron: actual.cron, every: actual.every, timezone: actual.timezone, provider: actual.provider, cwd: actual.cwd, prompt: actual.prompt, paused: actual.paused } });
        }
      }
    }
  }

  return {
    manifestRevision: manifest.manifestRevision,
    actions,
    conflicts,
    unreachable,
    counts: {
      create: actions.filter((entry) => entry.op === "create").length,
      update: actions.filter((entry) => entry.op === "update").length,
      reuse: actions.filter((entry) => entry.op === "reuse").length,
      conflict: conflicts.length,
      unreachable: unreachable.length,
    },
  };
}

function dependencyOrderProjects(manifest: FleetManifest): FleetProject[] {
  const byKey = new Map(manifest.projects.map((project) => [project.projectKey, project]));
  const ordered: FleetProject[] = [];
  const seen = new Set<string>();
  const visit = (project: FleetProject, stack: Set<string>) => {
    if (seen.has(project.projectKey)) return;
    if (stack.has(project.projectKey)) throw new Error(`Dependency cycle at ${project.projectKey}`);
    stack.add(project.projectKey);
    for (const dependency of project.dependsOn) { const next = byKey.get(dependency); if (next) visit(next, stack); }
    stack.delete(project.projectKey);
    seen.add(project.projectKey);
    ordered.push(project);
  };
  for (const project of manifest.projects) visit(project, new Set());
  return ordered;
}

/**
 * Executes the plan's creates and updates in order, saving a receipt after
 * every write. A resource whose parent failed is skipped rather than created
 * somewhere ambiguous. Independent environments continue after a failure.
 */
export async function applyFleet(manifest: FleetManifest, plan: PlanResult, target: FleetTarget, store: FleetStateStore): Promise<ApplyResult> {
  const applied: ApplyResult["applied"] = [];
  const failed: ApplyResult["failed"] = [];
  const skipped: ApplyResult["skipped"] = [];
  const byAddress = new Map(plan.actions.map((entry) => [entry.address, entry]));
  const broken = new Set<string>();
  const fresh = new Map<string, ProjectInfo>();
  const findInstance = (projectKey: string, environment: string, serverId: string): { project: FleetProject; environment: FleetEnvironment; instance: FleetInstance } | null => {
    const project = manifest.projects.find((entry) => entry.projectKey === projectKey);
    const env = project?.environments.find((entry) => entry.environment === environment);
    const instance = env?.instances.find((entry) => entry.serverId === serverId);
    return project && env && instance ? { project, environment: env, instance } : null;
  };
  const receipt = (action: PlanAction, resourceId: string, path: string | null, desired: Record<string, unknown>): FleetBinding => ({
    manifestRevision: manifest.manifestRevision,
    projectKey: action.projectKey,
    environment: action.environment,
    serverId: action.serverId,
    endpointRef: action.endpointRef,
    kind: action.kind,
    key: action.key,
    resourceId,
    path,
    fingerprint: fingerprint(desired),
    verifiedAt: new Date().toISOString(),
  });

  for (const action of plan.actions) {
    if (action.op === "reuse") {
      // Refreshing the receipt keeps its verification time honest.
      if (action.resourceId) await store.put(receipt(action, action.resourceId, action.actual?.path ? String(action.actual.path) : null, action.desired));
      continue;
    }
    const blocker = action.dependsOn.find((dependency) => broken.has(dependency));
    if (blocker) {
      broken.add(action.address);
      skipped.push({ address: action.address, reason: `its dependency ${blocker} failed` });
      continue;
    }
    try {
      if (action.kind === "project") {
        if (action.op === "update" && action.resourceId) {
          // The project exists; only the receipt was stale.
          await store.put(receipt(action, action.resourceId, String(action.desired.path), action.desired));
          applied.push({ address: action.address, kind: action.kind, resourceId: action.resourceId });
          continue;
        }
        const found = await target.createProject(action.endpointRef, String(action.desired.path));
        fresh.set(action.address, found);
        await store.put(receipt(action, found.id, found.path, action.desired));
        applied.push({ address: action.address, kind: action.kind, resourceId: found.id });
        continue;
      }
      const parent = byAddress.get(action.dependsOn[0]!);
      const context = findInstance(action.projectKey, action.environment, action.serverId);
      if (!context) throw new Error("The instance is no longer in the manifest.");
      const parentId = action.kind === "workspace" ? await projectIdFor(action, parent, context.instance.rootPath, fresh, target) : null;
      if (action.kind === "workspace") {
        if (!parentId) throw new Error("The project this workspace belongs to is not resolved.");
        const workspace = context.instance.workspaces.find((entry) => entry.key === action.key);
        if (!workspace) throw new Error("The workspace is no longer in the manifest.");
        if (action.op === "update") {
          const id = action.resourceId!;
          await target.renameWorkspace(action.endpointRef, id, String(action.desired.title));
          await store.put(receipt(action, id, String(action.desired.path), action.desired));
          applied.push({ address: action.address, kind: action.kind, resourceId: id });
          continue;
        }
        const created = await target.createWorkspace(action.endpointRef, {
          projectId: parentId,
          path: String(action.desired.path),
          title: String(action.desired.title),
          isolation: workspace.isolation,
          branch: workspace.branch,
          baseRef: workspace.baseRef,
          worktreeSlug: workspace.worktreeSlug,
        });
        await store.put(receipt(action, created.id, created.path, action.desired));
        applied.push({ address: action.address, kind: action.kind, resourceId: created.id });
        continue;
      }
      // schedule
      const schedule = context.instance.schedules.find((entry) => entry.key === action.key);
      if (!schedule) throw new Error("The schedule is no longer in the manifest.");
      const input = {
        key: schedule.key,
        cron: schedule.cron,
        every: schedule.every,
        timezone: schedule.timezone,
        provider: schedule.provider,
        cwd: schedule.cwd,
        prompt: schedule.prompt ?? "",
        enabled: schedule.enabled,
      };
      const saved = action.op === "update" && action.resourceId
        ? await target.updateSchedule(action.endpointRef, action.resourceId, input)
        : await target.createSchedule(action.endpointRef, input);
      await store.put(receipt(action, saved.id, null, action.desired));
      applied.push({ address: action.address, kind: action.kind, resourceId: saved.id });
    } catch (error) {
      broken.add(action.address);
      failed.push({ address: action.address, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { plan, applied, failed, skipped };
}

/** The project id for a workspace, from the plan's own resolution or a fresh read. */
async function projectIdFor(action: PlanAction, parent: PlanAction | undefined, rootPath: string, fresh: Map<string, ProjectInfo>, target: FleetTarget): Promise<string | null> {
  if (parent?.resourceId) return parent.resourceId;
  const created = fresh.get(action.dependsOn[0]!);
  if (created) return created.id;
  const projects = await target.projects(action.endpointRef);
  const match = projects.find((entry) => normalizePath(entry.path) === normalizePath(rootPath));
  return match?.id ?? null;
}

export { bindingAddress };
