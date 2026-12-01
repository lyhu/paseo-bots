import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CoordinatorStore } from "../server/fleet/coordinator-store";
import { FleetCoordinator, publishRequestId } from "../server/fleet/coordinator";
import { downSample, okSample, simulatedWorld, type SimulatedWorld } from "../server/fleet/simulated";

// A drill: one production alert becomes a development attempt, a tested
// artifact, a release, an observation, a rollback, and a closing probe. Every
// outside system is simulated, so the same script runs after a restart.

let root: string;

const alert = () => ({
  source: "alertmanager",
  projectKey: "checkout",
  environment: "prod",
  symptom: "payment callback timeout",
  service: "payments",
  severity: "critical" as const,
  productionRevision: "rev-A",
  deliveryId: "drill-1",
});

function coordinator(store: CoordinatorStore, world: SimulatedWorld, extra: { autoPublish?: boolean } = {}) {
  return new FleetCoordinator({
    store,
    development: world.development,
    ci: world.ci,
    publish: world.publish,
    probe: world.probe,
    autoPublish: extra.autoPublish ?? true,
  });
}

describe("incident drill", () => {
  beforeEach(async () => {
    root = await mkdtemp(join(process.env.HS_TEMP || join(homedir(), "Temp"), "paseo-bots-drill-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("carries one alert through development, release, rollback and a closing probe", async () => {
    const store = new CoordinatorStore(join(root, "fleet", "coordinator.json"));
    const world = simulatedWorld({ commit: "abc123", artifactDigest: "sha256:B", probe: [okSample()] });
    const run = coordinator(store, world);

    const { incident } = await run.ingestAlert(alert());
    await run.enqueue(incident.id, "dispatch-development", {});
    await run.run();
    expect(world.development.dispatches).toHaveLength(1);
    expect(world.development.dispatches[0]!.baseRef).toBe("rev-A");
    expect(world.development.dispatches[0]!.branch).toBe(`fix/${incident.id}`);

    // The pipeline built the commit; the coordinator binds the artifact.
    await run.recordCandidate(incident.id, { commit: "abc123", artifactDigest: "sha256:B", branch: `fix/${incident.id}`, prUrl: null, ciUrl: null, at: new Date().toISOString() });
    await run.run();
    expect((await run.incident(incident.id))!.stage).toBe("testing");

    await run.recordTest(incident.id, { attemptId: `${incident.id}:request-test`, commit: "abc123", artifactDigest: "sha256:B", runId: "test-1", passed: true, reportUrl: null, logsUrl: null, at: new Date().toISOString() });
    await run.run();

    const requestId = publishRequestId(incident.id, "sha256:B");
    expect(world.publish.dispatches).toHaveLength(1);
    expect(world.publish.dispatches[0]).toMatchObject({ requestId, artifactDigest: "sha256:B", environment: "prod", fromDigest: "rev-A" });

    world.publish.settle(requestId, "succeeded");
    await run.run();
    const observing = (await run.incident(incident.id))!;
    expect(observing.stage).toBe("observing");
    expect(world.publish.dispatches).toHaveLength(1);

    // The first observation is bad: roll back to the last healthy artifact.
    await run.observe(incident.id, downSample());
    await run.run();
    expect(world.publish.rollbacks).toEqual([{ requestId: `${incident.id}:rollback`, deploymentId: "dep_1", targetDigest: "rev-A" }]);
    expect((await run.incident(incident.id))!.stage).toBe("rolled-back");

    // The post-rollback probe is healthy and closes the incident.
    await run.run();
    const closed = (await run.incident(incident.id))!;
    expect(closed.stage).toBe("closed");
    expect(closed.status).toBe("closed");
    expect(closed.evidence.some((entry) => entry.kind === "publish")).toBe(true);
    expect(closed.evidence.some((entry) => entry.kind === "rollback")).toBe(true);
  });

  it("resumes after a restart without sending a second release", async () => {
    const store = new CoordinatorStore(join(root, "fleet", "coordinator.json"));
    const world = simulatedWorld({ commit: "abc123", artifactDigest: "sha256:B" });
    world.publish.dispatchMode = "unknown";
    const first = coordinator(store, world);

    const { incident } = await first.ingestAlert(alert());
    await first.recordCandidate(incident.id, { commit: "abc123", artifactDigest: "sha256:B", branch: null, prUrl: null, ciUrl: null, at: new Date().toISOString() });
    await first.recordTest(incident.id, { attemptId: `${incident.id}:request-test`, commit: "abc123", artifactDigest: "sha256:B", runId: "test-1", passed: true, reportUrl: null, logsUrl: null, at: new Date().toISOString() });
    await first.run();
    expect(world.publish.dispatches).toHaveLength(1);
    expect((await first.incident(incident.id))!.publish!.status).toBe("unknown");

    // A new process reads the same store and must not re-release.
    const second = coordinator(store, world);
    await second.run();
    expect(world.publish.dispatches).toHaveLength(1);

    const requestId = publishRequestId(incident.id, "sha256:B");
    world.publish.requests.set(requestId, { status: "succeeded", deploymentId: "dep_1", detail: null });
    await second.run();
    expect((await second.incident(incident.id))!.stage).toBe("observing");
    expect(world.publish.dispatches).toHaveLength(1);
  });

  it("does not release an artifact whose test failed", async () => {
    const store = new CoordinatorStore(join(root, "fleet", "coordinator.json"));
    const world = simulatedWorld({ commit: "abc123", artifactDigest: "sha256:B" });
    const run = coordinator(store, world);

    const { incident } = await run.ingestAlert(alert());
    await run.recordCandidate(incident.id, { commit: "abc123", artifactDigest: "sha256:B", branch: null, prUrl: null, ciUrl: null, at: new Date().toISOString() });
    await run.recordTest(incident.id, { attemptId: `${incident.id}:request-test`, commit: "abc123", artifactDigest: "sha256:B", runId: "test-1", passed: false, reportUrl: null, logsUrl: null, at: new Date().toISOString() });
    await run.run();

    expect(world.publish.dispatches).toHaveLength(0);
    const after = (await run.incident(incident.id))!;
    expect(after.stage).toBe("developing");
    expect(after.publish).toBeNull();
  });

  it("blocks instead of releasing when the release system rejects the request", async () => {
    const store = new CoordinatorStore(join(root, "fleet", "coordinator.json"));
    const world = simulatedWorld({ commit: "abc123", artifactDigest: "sha256:B" });
    world.publish.dispatchMode = "rejected";
    const run = coordinator(store, world);

    const { incident } = await run.ingestAlert(alert());
    await run.recordCandidate(incident.id, { commit: "abc123", artifactDigest: "sha256:B", branch: null, prUrl: null, ciUrl: null, at: new Date().toISOString() });
    await run.recordTest(incident.id, { attemptId: `${incident.id}:request-test`, commit: "abc123", artifactDigest: "sha256:B", runId: "test-1", passed: true, reportUrl: null, logsUrl: null, at: new Date().toISOString() });
    await run.run();

    const blocked = (await run.incident(incident.id))!;
    expect(blocked.stage).toBe("blocked");
    expect(blocked.blockedReason).toContain("拒绝");
    expect(world.publish.dispatches).toHaveLength(1);
  });
});
