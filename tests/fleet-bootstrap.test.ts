import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseManifest } from "../shared/fleet";
import { applyFleet, planFleet } from "../server/fleet/bootstrap";
import { FleetStateStore } from "../server/fleet/state";
import type { FleetTarget, ProjectInfo, ScheduleInfo, ScheduleInput, WorkspaceCreateInput, WorkspaceInfo } from "../server/fleet/target";

// An in-memory daemon: enough of the target surface for plan/apply. Ids are
// generated per endpoint so the receipts are real ids, not names.

interface Endpoint {
  serverId: string | null;
  reachable: boolean;
  projects: ProjectInfo[];
  workspaces: WorkspaceInfo[];
  projectOf: Map<string, string>;
  schedules: ScheduleInfo[];
}

class FakeTarget implements FleetTarget {
  endpoints = new Map<string, Endpoint>();
  counter = 0;

  add(endpoint: string, serverId: string | null, reachable = true): Endpoint {
    const state: Endpoint = { serverId, reachable, projects: [], workspaces: [], projectOf: new Map(), schedules: [] };
    this.endpoints.set(endpoint, state);
    return state;
  }

  private state(endpoint: string): Endpoint {
    const state = this.endpoints.get(endpoint);
    if (!state) throw new Error(`Unknown endpoint ${endpoint}`);
    if (!state.reachable) throw new Error(`${endpoint} is unreachable`);
    return state;
  }

  private id(prefix: string): string {
    this.counter += 1;
    return `${prefix}_${this.counter}`;
  }

  async status(endpoint: string) {
    const state = this.endpoints.get(endpoint);
    if (!state || !state.reachable) return { reachable: false, serverId: null, version: null, error: "unreachable" };
    return { reachable: true, serverId: state.serverId, version: "0.18.2", error: null };
  }

  async projects(endpoint: string): Promise<ProjectInfo[]> {
    return [...this.state(endpoint).projects];
  }

  async workspaces(endpoint: string): Promise<WorkspaceInfo[]> {
    return [...this.state(endpoint).workspaces];
  }

  async schedules(endpoint: string): Promise<ScheduleInfo[]> {
    return [...this.state(endpoint).schedules];
  }

  async createProject(endpoint: string, rootPath: string): Promise<ProjectInfo> {
    const state = this.state(endpoint);
    const project = { id: this.id("proj"), path: rootPath, name: rootPath.split("/").filter(Boolean).at(-1) ?? rootPath };
    state.projects.push(project);
    state.projectOf.set(project.id, project.name);
    return project;
  }

  async createWorkspace(endpoint: string, input: WorkspaceCreateInput): Promise<WorkspaceInfo> {
    const state = this.state(endpoint);
    const workspace: WorkspaceInfo = {
      id: this.id("ws"),
      path: input.path,
      title: input.title ?? "",
      projectName: state.projectOf.get(input.projectId) ?? "",
      isolation: input.isolation,
    };
    state.workspaces.push(workspace);
    return workspace;
  }

  async renameWorkspace(endpoint: string, id: string, title: string): Promise<void> {
    const workspace = this.state(endpoint).workspaces.find((entry) => entry.id === id);
    if (!workspace) throw new Error(`No workspace ${id}`);
    workspace.title = title;
  }

  private schedule(input: ScheduleInput, id: string): ScheduleInfo {
    return {
      id,
      name: input.key,
      prompt: input.prompt ?? null,
      cron: input.cron ?? null,
      every: input.every ?? null,
      timezone: input.timezone ?? null,
      provider: input.provider ?? null,
      cwd: input.cwd ?? null,
      paused: !input.enabled,
    };
  }

  async createSchedule(endpoint: string, input: ScheduleInput): Promise<ScheduleInfo> {
    const state = this.state(endpoint);
    const schedule = this.schedule(input, this.id("sch"));
    state.schedules.push(schedule);
    return schedule;
  }

  async updateSchedule(endpoint: string, id: string, input: ScheduleInput): Promise<ScheduleInfo> {
    const state = this.state(endpoint);
    const index = state.schedules.findIndex((entry) => entry.id === id);
    if (index < 0) throw new Error(`No schedule ${id}`);
    const updated = this.schedule(input, id);
    state.schedules[index] = updated;
    return updated;
  }

  async setSchedulePaused(): Promise<void> { throw new Error("not used by bootstrap"); }
  async scriptList() { return []; }
  async startScript(): Promise<void> { throw new Error("not used by bootstrap"); }
  async runAgent() { return { agentId: "agent_1" }; }
  async inspectAgent() { return { status: "idle", labels: {}, archivedAt: null }; }
}

const MANIFEST = [
  "apiVersion: fleet/v1",
  "manifestRevision: rev-1",
  "projects:",
  "  - projectKey: checkout",
  "    owner: ops",
  "    environments:",
  "      - environment: dev",
  "        purpose: 修复",
  "        policyRef: dev-write",
  "        instances:",
  "          - serverId: srv-dev",
  "            endpointRef: paseo-dev",
  "            rootPath: /srv/dev/checkout",
  "            workspaces:",
  "              - {key: source, title: checkout-dev, isolation: local}",
  "            schedules: []",
  "      - environment: prod",
  "        purpose: 观察",
  "        policyRef: prod-observe",
  "        instances:",
  "          - serverId: srv-prod",
  "            endpointRef: paseo-prod",
  "            rootPath: /srv/ops/checkout",
  "            workspaces:",
  "              - {key: ops, title: checkout-ops, isolation: local}",
  "            schedules:",
  "              - key: checkout-daily",
  "                cron: '0 9 * * *'",
  "                timezone: Asia/Shanghai",
  "                cwd: /srv/ops/checkout",
  "                prompt: 汇总昨日事件。",
].join("\n");

let root: string;

describe("fleet bootstrap", () => {
  beforeEach(async () => {
    root = await mkdtemp(join(process.env.HS_TEMP || join(homedir(), "Temp"), "paseo-bots-bootstrap-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("creates only what is missing, skips an unreachable daemon, and converges on a second plan", async () => {
    const { manifest, issues } = parseManifest(MANIFEST);
    expect(issues).toEqual([]);
    const target = new FakeTarget();
    const dev = target.add("paseo-dev", "srv-dev");
    target.add("paseo-prod", "srv-prod", false);
    dev.projects.push({ id: "proj_existing", path: "/srv/dev/checkout", name: "checkout" });
    dev.projectOf.set("proj_existing", "checkout");
    const store = new FleetStateStore(join(root, "fleet", "state.json"));

    const first = await planFleet(manifest!, target, store);
    // The project exists but has no receipt yet, so its first visit records one.
    expect(first.counts).toMatchObject({ create: 1, update: 1, reuse: 0, unreachable: 1 });
    const created = first.actions.find((action) => action.op === "create")!;
    expect(created).toMatchObject({ kind: "workspace", key: "source", dependsOn: ["checkout/dev@srv-dev"] });
    expect(first.unreachable[0]).toMatchObject({ address: "checkout/prod@srv-prod", endpointRef: "paseo-prod" });

    const applied = await applyFleet(manifest!, first, target, store);
    expect(applied.failed).toEqual([]);
    // The existing project records its receipt; the workspace is created.
    expect(applied.applied.map((entry) => `${entry.kind}:${entry.address}`)).toEqual([
      "project:checkout/dev@srv-dev",
      "workspace:checkout/dev@srv-dev/source",
    ]);
    expect(dev.workspaces[0]).toMatchObject({ path: "/srv/dev/checkout", title: "checkout-dev", projectName: "checkout" });

    const second = await planFleet(manifest!, target, store);
    expect(second.counts).toMatchObject({ create: 0, update: 0, reuse: 2, unreachable: 1 });
  });

  it("keeps the receipts readable when a schedule's prompt is long", async () => {
    const prompt = "汇总昨日演练结果与未恢复事件。".repeat(120);
    const { manifest } = parseManifest(MANIFEST.replace("prompt: 汇总昨日事件。", `prompt: ${prompt}`));
    const target = new FakeTarget();
    target.add("paseo-dev", "srv-dev");
    const prod = target.add("paseo-prod", "srv-prod");
    prod.projects.push({ id: "proj_prod", path: "/srv/ops/checkout", name: "checkout" });
    prod.projectOf.set("proj_prod", "checkout");
    const store = new FleetStateStore(join(root, "fleet", "state.json"));

    const plan = await planFleet(manifest!, target, store);
    const applied = await applyFleet(manifest!, plan, target, store);
    expect(applied.failed).toEqual([]);
    expect(applied.applied.some((entry) => entry.kind === "schedule")).toBe(true);
    // Reading again validates the file: a desired shape held verbatim (the
    // schedule prompt) used to outgrow FleetBindingSchema's fingerprint bound,
    // so the next plan could not read back what apply had written.
    const receipts = await store.read();
    expect(receipts.bindings.some((entry) => entry.kind === "schedule")).toBe(true);
    // 回执只保存身份；期望值不再进入文件，长 prompt 不会让下一次读取失败。
    expect(receipts.bindings.every((entry) => !("fingerprint" in entry))).toBe(true);
    const again = await planFleet(manifest!, target, store);
    expect(again.counts).toMatchObject({ create: 0, update: 0 });
  });

  it("refuses to write to a daemon whose serverId is not the one the manifest names", async () => {
    const { manifest } = parseManifest(MANIFEST);
    const target = new FakeTarget();
    target.add("paseo-dev", "srv-someone-else");
    target.add("paseo-prod", "srv-prod", false);
    const store = new FleetStateStore(join(root, "fleet", "state.json"));

    const plan = await planFleet(manifest!, target, store);
    expect(plan.actions.some((action) => action.serverId === "srv-dev")).toBe(false);
    expect(plan.conflicts[0]).toMatchObject({ address: "checkout/dev@srv-dev" });
    expect(plan.conflicts[0]!.reason).toContain("srv-someone-else");

    const applied = await applyFleet(manifest!, plan, target, store);
    expect(applied.applied).toEqual([]);
  });

  it("updates a schedule whose cadence drifted and creates the missing one", async () => {
    const { manifest } = parseManifest(MANIFEST);
    const target = new FakeTarget();
    target.add("paseo-dev", "srv-dev");
    const prod = target.add("paseo-prod", "srv-prod");
    prod.projects.push({ id: "proj_prod", path: "/srv/ops/checkout", name: "checkout" });
    prod.projectOf.set("proj_prod", "checkout");
    prod.schedules.push({ id: "sch_old", name: "checkout-daily", prompt: "old prompt", cron: "0 1 * * *", every: null, timezone: "UTC", provider: null, cwd: "/srv/ops/checkout", paused: false });
    const store = new FleetStateStore(join(root, "fleet", "state.json"));

    const plan = await planFleet(manifest!, target, store);
    const update = plan.actions.find((action) => action.kind === "schedule" && action.op === "update");
    expect(update).toMatchObject({ kind: "schedule", resourceId: "sch_old" });

    await applyFleet(manifest!, plan, target, store);
    expect(prod.schedules[0]).toMatchObject({ cron: "0 9 * * *", timezone: "Asia/Shanghai", prompt: "汇总昨日事件。" });
  });
});
