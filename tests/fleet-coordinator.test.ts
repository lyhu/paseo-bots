import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CiAdapter, DevelopmentExecutor, ProbeAdapter, ProbeSample, PublishAdapter, PublishDispatch, PublishLookup } from "../server/fleet/adapters";
import { CoordinatorStore } from "../server/fleet/coordinator-store";
import {
  FleetCoordinator,
  IncidentStageError,
  IncidentStaleError,
  publishRequestId,
} from "../server/fleet/coordinator";

let root: string;
let tick: number;
const now = () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString();

const alert = () => ({
  source: "alertmanager",
  projectKey: "shop",
  environment: "prod",
  symptom: "5xx on checkout",
  service: "checkout",
  severity: "critical" as const,
  region: "cn-east",
  productionRevision: "rev-old",
  deliveryId: "d1",
});

class FakePublish implements PublishAdapter {
  dispatched: string[] = [];
  rolls: { requestId: string; deploymentId: string; targetDigest: string | null }[] = [];
  lookups = new Map<string, PublishLookup>();
  dispatch: PublishDispatch = { status: "accepted", deploymentId: "dep_1", detail: null };

  async request(input: { requestId: string; artifactDigest: string; environment: string; fromDigest: string | null }): Promise<PublishDispatch> {
    this.dispatched.push(input.requestId);
    return this.dispatch;
  }

  async getRequest(requestId: string): Promise<PublishLookup | null> {
    return this.lookups.get(requestId) ?? null;
  }

  async rollback(input: { requestId: string; deploymentId: string; targetDigest: string | null }): Promise<PublishDispatch> {
    this.rolls.push(input);
    return { status: "accepted", deploymentId: input.deploymentId, detail: null };
  }
}

class FakeCi implements CiAdapter {
  calls = 0;
  constructor(private readonly digest: string) {}
  async result(commit: string) {
    this.calls += 1;
    return { commit, passed: true, artifactDigest: this.digest, pipelineUrl: "https://ci/run/1", reportUrl: "https://ci/run/1/report" };
  }
}

function development(counter: { count: number }): DevelopmentExecutor {
  return {
    async dispatch() {
      counter.count += 1;
      return { agentId: "agent_1", detail: "已分派开发复现" };
    },
  };
}

function probeAdapter(sample: ProbeSample): ProbeAdapter {
  return { check: async () => sample };
}

function makeCoordinator(options: { publish?: FakePublish; ci?: CiAdapter; explore?: { count: number }; autoPublish?: boolean } = {}) {
  const store = new CoordinatorStore(join(root, "fleet", "coordinator.json"));
  const coordinator = new FleetCoordinator({
    store,
    development: options.explore ? development(options.explore) : undefined,
    ci: options.ci,
    publish: options.publish,
    probe: undefined,
    autoPublish: options.autoPublish,
    now,
  });
  return { coordinator, store };
}

describe("fleet coordinator", () => {
  beforeEach(async () => {
    root = await mkdtemp(join(process.env.HS_TEMP || join(homedir(), "Temp"), "paseo-bots-coordinator-"));
    tick = 0;
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("merges repeated alerts into one incident and ignores a repeated delivery", async () => {
    const { coordinator } = makeCoordinator();
    const first = await coordinator.ingestAlert(alert());
    expect(first.created).toBe(true);
    expect(first.incident.stage).toBe("detected");

    const second = await coordinator.ingestAlert({ ...alert(), deliveryId: "d2" });
    expect(second.created).toBe(false);
    expect(second.incident.id).toBe(first.incident.id);
    expect(second.incident.observations).toHaveLength(2);
    expect(second.incident.version).toBe(first.incident.version + 1);

    const repeat = await coordinator.ingestAlert({ ...alert(), deliveryId: "d2" });
    expect(repeat.duplicate).toBe(true);
    expect(repeat.incident.version).toBe(second.incident.version);
    expect(await coordinator.incidents()).toHaveLength(1);

    const other = await coordinator.ingestAlert({ ...alert(), symptom: "slow checkout", deliveryId: "d3" });
    expect(other.created).toBe(true);
    expect(await coordinator.incidents()).toHaveLength(2);
  });

  it("refuses a jump the state machine does not allow and rejects a stale callback", async () => {
    const { coordinator } = makeCoordinator();
    const { incident } = await coordinator.ingestAlert(alert());
    await expect(coordinator.transition(incident.id, "publishing")).rejects.toBeInstanceOf(IncidentStageError);

    const moved = await coordinator.transition(incident.id, "developing", { expectedVersion: incident.version });
    expect(moved.stage).toBe("developing");
    await expect(coordinator.transition(incident.id, "testing", { expectedVersion: incident.version })).rejects.toBeInstanceOf(IncidentStaleError);

    const forced = await coordinator.transition(incident.id, "publishing", { reason: "人工决定直接上线" });
    expect(forced.stage).toBe("publishing");
    expect(forced.evidence.some((entry) => entry.summary === "人工决定直接上线")).toBe(true);
  });

  it("dispatches development once even when the outbox is replayed", async () => {
    const explore = { count: 0 };
    const { coordinator, store } = makeCoordinator({ explore });
    const { incident } = await coordinator.ingestAlert(alert());
    await coordinator.enqueue(incident.id, "dispatch-development", {});

    await coordinator.run();
    expect(explore.count).toBe(1);
    expect((await coordinator.incident(incident.id))!.attempts[0]!.status).toBe("running");

    // A restart after the hand-off but before the ack: the entry is pending
    // again, and the saved attempt proves the agent was already dispatched.
    await store.change((state) => {
      const entry = state.outbox.find((item) => item.action === "dispatch-development")!;
      entry.status = "pending";
    });
    await coordinator.run();
    expect(explore.count).toBe(1);
  });

  it("keeps a release waiting when dispatch is unknown, then reconciles it without a second release", async () => {
    const publish = new FakePublish();
    publish.dispatch = { status: "unknown", deploymentId: null, detail: "gateway timeout" };
    const digest = "sha256:deadbeef";
    const { coordinator } = makeCoordinator({ publish, ci: new FakeCi(digest), autoPublish: true });
    const { incident } = await coordinator.ingestAlert(alert());
    await coordinator.recordCandidate(incident.id, { commit: "abc123", artifactDigest: digest, branch: "fix/x", prUrl: null, ciUrl: "https://ci/run/1", at: now() });
    await coordinator.recordTest(incident.id, { attemptId: `${incident.id}:request-test`, commit: "abc123", artifactDigest: digest, runId: "test-1", passed: true, reportUrl: null, logsUrl: null, at: now() });

    const requestId = publishRequestId(incident.id, digest);
    const first = await coordinator.run();
    expect(first.reconciled).toHaveLength(0);
    const afterDispatch = (await coordinator.incident(incident.id))!;
    expect(afterDispatch.stage).toBe("publishing");
    expect(afterDispatch.publish!.status).toBe("unknown");
    expect(publish.dispatched).toEqual([requestId]);

    publish.lookups.set(requestId, { status: "succeeded", deploymentId: "dep_1", detail: null });
    const second = await coordinator.run();
    expect(second.reconciled).toEqual([{ incidentId: incident.id, status: "succeeded" }]);
    const observed = (await coordinator.incident(incident.id))!;
    expect(observed.stage).toBe("observing");
    expect(observed.healthyDigest).toBe("rev-old");
    expect(publish.dispatched).toEqual([requestId]);

    // Running again asks the release system, never sends a second release.
    await coordinator.run();
    expect(publish.dispatched).toEqual([requestId]);
  });

  it("rolls back to the healthy artifact when observation fails, then blocks if the probe is still bad", async () => {
    const publish = new FakePublish();
    publish.dispatch = { status: "accepted", deploymentId: "dep_2", detail: null };
    const digest = "sha256:feedface";
    const store = new CoordinatorStore(join(root, "fleet", "coordinator.json"));
    const coordinator = new FleetCoordinator({ store, ci: new FakeCi(digest), publish, autoPublish: true, now });
    const { incident } = await coordinator.ingestAlert(alert());
    await coordinator.recordCandidate(incident.id, { commit: "def456", artifactDigest: digest, branch: "fix/y", prUrl: null, ciUrl: null, at: now() });
    await coordinator.recordTest(incident.id, { attemptId: `${incident.id}:request-test`, commit: "def456", artifactDigest: digest, runId: "test-2", passed: true, reportUrl: null, logsUrl: null, at: now() });
    await coordinator.run();
    const requestId = publishRequestId(incident.id, digest);
    publish.lookups.set(requestId, { status: "succeeded", deploymentId: "dep_2", detail: null });
    await coordinator.run();
    expect((await coordinator.incident(incident.id))!.stage).toBe("observing");

    await coordinator.observe(incident.id, { state: "down", latencyP95Ms: 2_000, errorRate: 0.4, detail: "5xx 40%", sampledAt: now() });
    const pendingRollback = (await coordinator.incident(incident.id))!;
    expect(pendingRollback.nextAction).toBe("回滚到 rev-old");

    await coordinator.run();
    expect(publish.rolls).toEqual([{ requestId: `${incident.id}:rollback`, deploymentId: "dep_2", targetDigest: "rev-old" }]);
    expect((await coordinator.incident(incident.id))!.stage).toBe("rolled-back");

    // The post-rollback probe is still bad: a second rollback needs a human.
    const second = new FleetCoordinator({
      store,
      publish,
      probe: probeAdapter({ state: "down", latencyP95Ms: 1_500, errorRate: 0.3, detail: "5xx 30%", sampledAt: now() }),
      now,
    });
    await second.run();
    const blocked = (await second.incident(incident.id))!;
    expect(blocked.stage).toBe("blocked");
    expect(blocked.blockedReason).toContain("回滚后");
    expect(publish.rolls).toHaveLength(1);
  });

  it("treats a collector with no data as a blocked incident, not as a service outage", async () => {
    const { coordinator } = makeCoordinator();
    const { incident } = await coordinator.ingestAlert(alert());
    for (const stage of ["developing", "testing", "ready", "publishing", "observing"] as const) {
      await coordinator.transition(incident.id, stage);
    }

    const blocked = await coordinator.observe(incident.id, { state: "no-data", latencyP95Ms: null, errorRate: null, detail: "collector offline", sampledAt: now() });
    expect(blocked.stage).toBe("blocked");
    expect(blocked.status).toBe("open");
    expect(blocked.blockedReason).toContain("采集无数据");
  });

  it("closes an incident when the probe recovers and remembers when the job was last healthy", async () => {
    const { coordinator, store } = makeCoordinator();
    const { incident } = await coordinator.ingestAlert(alert());
    for (const stage of ["developing", "testing", "ready", "publishing", "observing"] as const) {
      await coordinator.transition(incident.id, stage);
    }
    const sampledAt = now();
    const closed = await coordinator.observe(incident.id, { state: "ok", latencyP95Ms: 120, errorRate: 0.001, detail: null, sampledAt }, "checkout");
    expect(closed.stage).toBe("closed");
    expect(closed.status).toBe("closed");
    expect((await store.read()).jobSuccess["shop|prod|checkout"]).toBe(sampledAt);
  });
});
