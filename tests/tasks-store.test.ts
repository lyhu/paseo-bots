import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InboxDelivery, Task } from "../shared/tasks";
import { Tasks, tasksEnabled } from "../server/tasks";

let dir: string;
let tasksFile: string;
let inboxFile: string;
const previousTasksFlag = process.env.PASEO_BOTS_TASKS;

beforeEach(async () => {
  const temporary = process.env.HS_TEMP || join(homedir(), "Temp");
  await mkdir(temporary, { recursive: true });
  dir = await mkdtemp(join(temporary, "paseo-bots-tasks-"));
  tasksFile = join(dir, "tasks.json");
  inboxFile = join(dir, "inbox.json");
});

afterEach(async () => {
  if (previousTasksFlag === undefined) delete process.env.PASEO_BOTS_TASKS;
  else process.env.PASEO_BOTS_TASKS = previousTasksFlag;
  await rm(dir, { recursive: true, force: true });
});

const bot = { kind: "bot" as const, botId: "boss", agentId: "agent-boss" };
const AT = "2026-01-01T00:00:00.000Z";

function store(): Tasks {
  return new Tasks(tasksFile, inboxFile);
}

function input(patch: Record<string, unknown> = {}) {
  return { objective: "Ship the release", targetBotId: "worker", requester: bot, ...patch };
}

function taskId(index: number): string {
  return `t-${String(index).padStart(12, "0")}`;
}

function taskRecord(index: number, patch: Partial<Task> = {}): Task {
  return {
    taskId: taskId(index),
    objective: `Objective ${index}`,
    context: "",
    targetBotId: "worker",
    requester: bot,
    requestKey: null,
    dependsOn: [],
    maxAttempts: 3,
    status: "completed",
    blockedReason: null,
    result: { summary: "done", evidence: [], files: [] },
    acceptance: null,
    activeDispatchId: null,
    attempts: [],
    gates: [],
    createdAt: AT,
    updatedAt: new Date(Date.parse(AT) + index).toISOString(),
    ...patch,
  };
}

function deliveryRecord(index: number, patch: Partial<InboxDelivery> = {}): InboxDelivery {
  return {
    deliveryId: `dlv-seed-${index}`,
    kind: "worker_done",
    taskId: null,
    dispatchId: null,
    subject: `Subject ${index}`,
    body: "Body",
    createdAt: new Date(Date.parse(AT) + index).toISOString(),
    ackedAt: null,
    ...patch,
  };
}

async function seed(tasks: unknown[], deliveries: unknown[] = []): Promise<void> {
  await writeFile(tasksFile, JSON.stringify({ version: 1, tasks, receipts: [] }), "utf8");
  await writeFile(inboxFile, JSON.stringify({ version: 1, deliveries }), "utf8");
}

describe("task creation and listing", () => {
  it("creates a ready task, reads it back, and filters the list", async () => {
    const tasks = store();
    const created = await tasks.create(input({ requestKey: "release-1" }));
    expect(created.taskId).toMatch(/^t-[a-z0-9]{12}$/);
    expect(created.status).toBe("ready");
    expect(created.maxAttempts).toBe(3);
    expect(created.context).toBe("");
    expect(created.dependsOn).toEqual([]);
    expect(created.attempts).toEqual([]);
    expect(created.activeDispatchId).toBeNull();

    expect(await tasks.get(created.taskId)).toEqual(created);
    expect(await tasks.get("t-ffffffffffff")).toBeNull();

    await tasks.create(input({ objective: "Other bot", targetBotId: "other" }));
    expect(await tasks.list()).toHaveLength(2);
    expect((await tasks.list({ botId: "worker" })).map((task) => task.taskId)).toEqual([created.taskId]);
    expect(await tasks.list({ statuses: ["completed"] })).toEqual([]);
    expect(await tasks.list({ statuses: ["ready"] })).toHaveLength(2);
  });

  it("persists across instances", async () => {
    const created = await store().create(input());
    expect(await store().get(created.taskId)).toEqual(created);
  });

  it("makes requestKey idempotent per requester and rejects conflicting content", async () => {
    const tasks = store();
    const first = await tasks.create(input({ requestKey: "same-key" }));
    const again = await tasks.create(input({ requestKey: "same-key" }));
    expect(again.taskId).toBe(first.taskId);

    await expect(tasks.create(input({ requestKey: "same-key", objective: "Different" }))).rejects.toThrow("requestKey");
    const otherRequester = await tasks.create(input({ requestKey: "same-key", requester: { kind: "user" } }));
    expect(otherRequester.taskId).not.toBe(first.taskId);
    expect(await tasks.list()).toHaveLength(2);
  });

  it("reads the tasks flag from the environment", () => {
    delete process.env.PASEO_BOTS_TASKS;
    expect(tasksEnabled()).toBe(false);
    process.env.PASEO_BOTS_TASKS = "1";
    expect(tasksEnabled()).toBe(true);
    process.env.PASEO_BOTS_TASKS = "yes";
    expect(tasksEnabled()).toBe(false);
  });
});

describe("dispatch and report state machine", () => {
  it("moves ready -> dispatched -> running -> completed and refuses a second dispatch", async () => {
    const tasks = store();
    const created = await tasks.create(input());
    const { task, attempt } = await tasks.dispatch({ taskId: created.taskId, agentId: "agent-worker" });
    expect(task.status).toBe("dispatched");
    expect(task.activeDispatchId).toBe(attempt.dispatchId);
    expect(attempt).toMatchObject({ index: 1, state: "dispatched", agentId: "agent-worker", retryOf: null, settledAt: null });
    expect(attempt.placement).toEqual({ kind: "bot-home" });

    await expect(tasks.dispatch({ taskId: created.taskId, agentId: "agent-worker" })).rejects.toThrow("not ready");

    await tasks.markRunning(attempt.dispatchId);
    expect((await tasks.get(created.taskId))!.attempts[0]!.state).toBe("running");

    const result = await tasks.report({
      taskId: created.taskId,
      dispatchId: attempt.dispatchId,
      outcome: "succeeded",
      summary: "Release is live",
      files: ["dist/app.js"],
      evidence: [{ kind: "test", text: "vitest passed" }],
    });
    expect(result.duplicate).toBe(false);
    expect(result.task.status).toBe("completed");
    expect(result.task.activeDispatchId).toBeNull();
    expect(result.task.result).toEqual({ summary: "Release is live", evidence: ["vitest passed"], files: ["dist/app.js"] });
    expect(result.receipt).toMatchObject({ outcome: "succeeded", reported: true, remaining: null });
    expect(result.delivery.kind).toBe("worker_done");
    expect(result.delivery.taskId).toBe(created.taskId);

    const saved = await tasks.get(created.taskId);
    expect(saved!.attempts[0]!.state).toBe("succeeded");
    expect(saved!.attempts[0]!.settledAt).not.toBeNull();
    expect(await tasks.listReceipts(created.taskId)).toEqual([result.receipt]);
    expect(await tasks.listReceipts("t-ffffffffffff")).toEqual([]);

    await expect(tasks.dispatch({ taskId: created.taskId, agentId: "agent-worker" })).rejects.toThrow("completed");
  });

  it("returns to ready after a failure, then fails with an escalation when attempts run out", async () => {
    const tasks = store();
    const created = await tasks.create(input({ maxAttempts: 2 }));

    const first = await tasks.dispatch({ taskId: created.taskId, agentId: "worker-a" });
    const failedOnce = await tasks.report({ taskId: created.taskId, dispatchId: first.attempt.dispatchId, outcome: "failed", summary: "first failure" });
    expect(failedOnce.task.status).toBe("ready");
    expect(failedOnce.task.activeDispatchId).toBeNull();
    expect(failedOnce.task.attempts).toHaveLength(1);
    expect(failedOnce.task.attempts[0]!.state).toBe("failed");

    const second = await tasks.dispatch({ taskId: created.taskId, agentId: "worker-b", retryOf: first.attempt.dispatchId });
    expect(second.attempt.index).toBe(2);
    expect(second.attempt.retryOf).toBe(first.attempt.dispatchId);

    const failedTwice = await tasks.report({ taskId: created.taskId, dispatchId: second.attempt.dispatchId, outcome: "failed", summary: "second failure" });
    expect(failedTwice.task.status).toBe("failed");
    expect(failedTwice.task.attempts).toHaveLength(2);

    const escalations = await tasks.listInbox({ kinds: ["escalation"] });
    expect(escalations).toHaveLength(1);
    expect(escalations[0]!.dispatchId).toBe(second.attempt.dispatchId);
    expect(escalations[0]!.body).toContain("second failure");

    await expect(tasks.cancel(created.taskId)).rejects.toThrow("already failed");
  });

  it("rejects retryOf that is unknown, belongs to another task, or is the active attempt", async () => {
    const tasks = store();
    const target = await tasks.create(input({ objective: "Target" }));
    await expect(tasks.dispatch({ taskId: target.taskId, agentId: "worker", retryOf: "d-ffffffffffff" })).rejects.toThrow("not an attempt");

    const other = await tasks.create(input({ objective: "Other" }));
    const otherRun = await tasks.dispatch({ taskId: other.taskId, agentId: "worker" });
    await expect(tasks.dispatch({ taskId: target.taskId, agentId: "worker", retryOf: otherRun.attempt.dispatchId })).rejects.toThrow("not an attempt");

    const run = await tasks.dispatch({ taskId: target.taskId, agentId: "worker" });
    await expect(tasks.dispatch({ taskId: target.taskId, agentId: "worker", retryOf: run.attempt.dispatchId })).rejects.toThrow("active attempt");

    await tasks.report({ taskId: target.taskId, dispatchId: run.attempt.dispatchId, outcome: "failed", summary: "first" });
    const retry = await tasks.dispatch({ taskId: target.taskId, agentId: "worker", retryOf: run.attempt.dispatchId });
    expect(retry.attempt.retryOf).toBe(run.attempt.dispatchId);
    expect(retry.attempt.index).toBe(2);
  });

  it("does not auto-fail an exhausted task that is dispatched, gated or blocked", async () => {
    const tasks = store();

    const live = await tasks.create(input({ objective: "Live", maxAttempts: 1 }));
    const run = await tasks.dispatch({ taskId: live.taskId, agentId: "worker" });
    await expect(tasks.dispatch({ taskId: live.taskId, agentId: "worker" })).rejects.toThrow("dispatched");
    const liveSaved = (await tasks.get(live.taskId))!;
    expect(liveSaved.status).toBe("dispatched");
    expect(liveSaved.activeDispatchId).toBe(run.attempt.dispatchId);
    expect(liveSaved.attempts[0]!.state).toBe("dispatched");

    const gated = await tasks.create(input({ objective: "Gated", maxAttempts: 1 }));
    await tasks.dispatch({ taskId: gated.taskId, agentId: "worker" });
    await tasks.createGate({ taskId: gated.taskId, question: "ok?", interactionId: "int-safe" });
    await expect(tasks.dispatch({ taskId: gated.taskId, agentId: "worker" })).rejects.toThrow("waiting-gate");
    const gatedSaved = (await tasks.get(gated.taskId))!;
    expect(gatedSaved.status).toBe("waiting-gate");
    expect(gatedSaved.activeDispatchId).toBeNull();
    expect(gatedSaved.gates[0]!.status).toBe("pending");

    const blocked = await tasks.create(input({ objective: "Blocked", maxAttempts: 1 }));
    await tasks.dispatch({ taskId: blocked.taskId, agentId: "worker" });
    await tasks.block(blocked.taskId, "paused");
    await expect(tasks.dispatch({ taskId: blocked.taskId, agentId: "worker" })).rejects.toThrow("blocked");
    const blockedSaved = (await tasks.get(blocked.taskId))!;
    expect(blockedSaved.status).toBe("blocked");
    expect(blockedSaved.activeDispatchId).toBeNull();
  });

  it("still auto-fails a ready task whose attempts were already exhausted", async () => {
    const spent = taskRecord(1, {
      status: "ready",
      result: null,
      maxAttempts: 1,
      attempts: [{
        dispatchId: "d-000000000001",
        taskId: taskId(1),
        index: 1,
        agentId: "worker",
        placement: { kind: "bot-home" },
        state: "abandoned",
        retryOf: null,
        startedAt: AT,
        settledAt: AT,
        heartbeatAt: null,
      }],
    });
    await seed([spent]);
    const tasks = store();
    const result = await tasks.dispatch({ taskId: taskId(1), agentId: "worker" });
    expect(result.task.status).toBe("failed");
    expect(result.attempt.dispatchId).toBe("d-000000000001");
    expect(await tasks.listInbox({ kinds: ["escalation"] })).toHaveLength(1);
  });

  it("ignores a stale dispatch without changing the live task", async () => {
    const tasks = store();
    const created = await tasks.create(input());
    const first = await tasks.dispatch({ taskId: created.taskId, agentId: "worker-a" });
    const gated = await tasks.createGate({ taskId: created.taskId, question: "Continue?", interactionId: "int-1" });
    expect(gated.task.status).toBe("waiting-gate");
    expect(gated.task.attempts[0]!.state).toBe("abandoned");

    await tasks.resolveGate({ gateId: gated.gate.gateId, value: "yes" });
    const second = await tasks.dispatch({ taskId: created.taskId, agentId: "worker-b" });

    const stale = await tasks.report({ taskId: created.taskId, dispatchId: first.attempt.dispatchId, outcome: "succeeded", summary: "late" });
    expect(stale.duplicate).toBe(true);
    const afterStale = await tasks.get(created.taskId);
    expect(afterStale!.status).toBe("dispatched");
    expect(afterStale!.activeDispatchId).toBe(second.attempt.dispatchId);
    expect(afterStale!.attempts[0]!.state).toBe("abandoned");

    const live = await tasks.report({ taskId: created.taskId, dispatchId: second.attempt.dispatchId, outcome: "succeeded", summary: "fresh" });
    expect(live.task.status).toBe("completed");
  });

  it("treats a repeated report as an idempotent duplicate", async () => {
    const tasks = store();
    const created = await tasks.create(input());
    const { attempt } = await tasks.dispatch({ taskId: created.taskId, agentId: "worker" });
    const first = await tasks.report({ taskId: created.taskId, dispatchId: attempt.dispatchId, outcome: "succeeded", summary: "done" });
    const second = await tasks.report({ taskId: created.taskId, dispatchId: attempt.dispatchId, outcome: "succeeded", summary: "done" });
    expect(second.duplicate).toBe(true);
    expect(second.receipt.dispatchId).toBe(first.receipt.dispatchId);
    expect(second.delivery.deliveryId).toBe(first.delivery.deliveryId);
    expect((await tasks.get(created.taskId))!.attempts).toHaveLength(1);
    expect(await tasks.listInbox({ kinds: ["worker_done"] })).toHaveLength(1);
  });

  it("settles an agent that ends without a report", async () => {
    const tasks = store();
    const created = await tasks.create(input({ maxAttempts: 1 }));
    const { attempt } = await tasks.dispatch({ taskId: created.taskId, agentId: "worker" });
    const settled = await tasks.settleFromAgent({ dispatchId: attempt.dispatchId, state: "succeeded", summary: "agent finished" });
    expect(settled).not.toBeNull();
    expect(settled!.receipt.reported).toBe(false);
    expect(settled!.task.status).toBe("completed");
    expect(await tasks.settleFromAgent({ dispatchId: attempt.dispatchId, state: "succeeded" })).toBeNull();

    const again = await tasks.create(input({ objective: "Will fail", maxAttempts: 1 }));
    const second = await tasks.dispatch({ taskId: again.taskId, agentId: "worker" });
    const failed = await tasks.settleFromAgent({ dispatchId: second.attempt.dispatchId, state: "timed-out", error: "no heartbeat" });
    expect(failed!.receipt.outcome).toBe("failed");
    expect(failed!.task.status).toBe("failed");
    expect(await tasks.listInbox({ kinds: ["escalation"] })).toHaveLength(1);
    expect(await tasks.settleFromAgent({ dispatchId: "d-ffffffffffff", state: "failed" })).toBeNull();
  });

  it("records one heartbeat delivery per dispatch and keeps refreshing the timestamp", async () => {
    const tasks = store();
    const created = await tasks.create(input());
    const { attempt } = await tasks.dispatch({ taskId: created.taskId, agentId: "worker" });
    await tasks.heartbeat(attempt.dispatchId, "still working");
    const first = await tasks.get(created.taskId);
    expect(first!.attempts[0]!.heartbeatAt).not.toBeNull();
    await tasks.heartbeat(attempt.dispatchId, "still working");
    const saved = await tasks.get(created.taskId);
    expect(saved!.attempts[0]!.heartbeatAt).not.toBeNull();

    const heartbeats = await tasks.listInbox({ kinds: ["heartbeat"] });
    expect(heartbeats).toHaveLength(1);
    expect(heartbeats[0]).toMatchObject({ taskId: created.taskId, dispatchId: attempt.dispatchId, body: "still working" });

    await tasks.heartbeat("d-ffffffffffff");
    expect((await tasks.get(created.taskId))!.attempts).toHaveLength(1);
  });
});

describe("acceptance", () => {
  it("requires evidence, accepts a completed task, and is idempotent", async () => {
    const tasks = store();
    const empty = await tasks.create(input({ objective: "Empty evidence" }));
    const emptyRun = await tasks.dispatch({ taskId: empty.taskId, agentId: "worker" });
    await tasks.report({ taskId: empty.taskId, dispatchId: emptyRun.attempt.dispatchId, outcome: "succeeded", summary: "done" });
    await expect(tasks.accept(empty.taskId, { by: "coordinator" })).rejects.toThrow("No evidence to accept");

    const created = await tasks.create(input({ objective: "With evidence" }));
    const run = await tasks.dispatch({ taskId: created.taskId, agentId: "worker" });
    await tasks.report({
      taskId: created.taskId,
      dispatchId: run.attempt.dispatchId,
      outcome: "succeeded",
      summary: "done",
      evidence: [{ kind: "test", text: "suite passed" }],
    });
    const accepted = await tasks.accept(created.taskId, {
      by: "coordinator",
      evidence: [{ kind: "test", text: "suite passed" }, { kind: "command", text: "make check" }],
      note: "checked by hand",
    });
    expect(accepted.acceptance.evidence.map((entry) => entry.text)).toEqual(["suite passed", "make check"]);
    expect(accepted.acceptance).toMatchObject({ by: "coordinator", note: "checked by hand" });
    expect(accepted.task.acceptance).toEqual(accepted.acceptance);

    const again = await tasks.accept(created.taskId, { by: "someone-else", note: "ignored" });
    expect(again.acceptance).toEqual(accepted.acceptance);

    const notDone = await tasks.create(input({ objective: "Not done" }));
    await expect(tasks.accept(notDone.taskId, { by: "coordinator", evidence: [{ kind: "note", text: "n" }] })).rejects.toThrow("only completed");
  });

  it("rejects acceptance evidence that exceeds the 50 item cap after merging", async () => {
    const tasks = store();
    const created = await tasks.create(input({ objective: "Many evidence items" }));
    const run = await tasks.dispatch({ taskId: created.taskId, agentId: "worker" });
    await tasks.report({
      taskId: created.taskId,
      dispatchId: run.attempt.dispatchId,
      outcome: "succeeded",
      summary: "done",
      evidence: Array.from({ length: 50 }, (_, index) => ({ kind: "note" as const, text: `receipt-${index}` })),
    });
    await expect(tasks.accept(created.taskId, { by: "coordinator", evidence: [{ kind: "note", text: "extra" }] })).rejects.toThrow("Acceptance evidence exceeds 50 items");
  });
});

describe("gates, dependencies and cancellation", () => {
  it("blocks dispatch while a gate is pending, then returns to ready on resolution", async () => {
    const tasks = store();
    const created = await tasks.create(input());
    const { gate } = await tasks.createGate({ taskId: created.taskId, question: "Deploy now?", options: ["yes", "no"], interactionId: "int-1", chatId: "chat-1" });
    expect(gate).toMatchObject({ status: "pending", resolution: null, chatId: "chat-1", options: ["yes", "no"] });

    await expect(tasks.dispatch({ taskId: created.taskId, agentId: "worker" })).rejects.toThrow("waiting-gate");

    const resolved = await tasks.resolveGate({ gateId: gate.gateId, value: "yes", note: "ship it", by: "coordinator" });
    expect(resolved.task.status).toBe("ready");
    expect(resolved.gate.status).toBe("resolved");
    expect(resolved.gate.resolution).toMatchObject({ value: "yes", note: "ship it", by: "coordinator" });
    expect(resolved.delivery.kind).toBe("gate_resolved");

    const repeated = await tasks.resolveGate({ gateId: gate.gateId, value: "yes" });
    expect(repeated.delivery.deliveryId).toBe(resolved.delivery.deliveryId);
    expect(await tasks.listInbox({ kinds: ["gate_resolved"] })).toHaveLength(1);

    await expect(tasks.dispatch({ taskId: created.taskId, agentId: "worker" })).resolves.toBeDefined();
  });

  it("writes a question delivery when a gate opens", async () => {
    const tasks = store();
    const created = await tasks.create(input());
    await tasks.createGate({ taskId: created.taskId, question: "Deploy to production?", interactionId: "int-q" });
    const questions = await tasks.listInbox({ kinds: ["question"] });
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatchObject({ taskId: created.taskId, dispatchId: null, subject: "Deploy to production?", body: "Deploy to production?" });
  });

  it("stays waiting-gate until every gate is resolved", async () => {
    const tasks = store();
    const created = await tasks.create(input());
    const first = await tasks.createGate({ taskId: created.taskId, question: "First?", interactionId: "int-a" });
    const second = await tasks.createGate({ taskId: created.taskId, question: "Second?", interactionId: "int-b" });

    const partial = await tasks.resolveGate({ gateId: first.gate.gateId, value: "yes" });
    expect(partial.task.status).toBe("waiting-gate");
    expect(partial.task.gates.filter((gate) => gate.status === "pending")).toHaveLength(1);
    await expect(tasks.dispatch({ taskId: created.taskId, agentId: "worker" })).rejects.toThrow("waiting-gate");

    const all = await tasks.resolveGate({ gateId: second.gate.gateId, value: "no" });
    expect(all.task.status).toBe("ready");
    await expect(tasks.dispatch({ taskId: created.taskId, agentId: "worker" })).resolves.toBeDefined();
  });

  it("refuses dispatch until every dependency is completed, without auto-unlocking", async () => {
    const tasks = store();
    const dependency = await tasks.create(input({ objective: "First" }));
    const dependent = await tasks.create(input({ objective: "Second", dependsOn: [dependency.taskId] }));

    await expect(tasks.dispatch({ taskId: dependent.taskId, agentId: "worker" })).rejects.toThrow("not completed");
    expect((await tasks.get(dependent.taskId))!.status).toBe("ready");

    const run = await tasks.dispatch({ taskId: dependency.taskId, agentId: "worker" });
    await tasks.report({ taskId: dependency.taskId, dispatchId: run.attempt.dispatchId, outcome: "succeeded", summary: "done", evidence: [{ kind: "test", text: "dependency suite passed" }] });

    await expect(tasks.dispatch({ taskId: dependent.taskId, agentId: "worker" })).rejects.toThrow("not accepted");
    await tasks.accept(dependency.taskId, { by: "coordinator" });

    const unlocked = await tasks.dispatch({ taskId: dependent.taskId, agentId: "worker" });
    expect(unlocked.task.status).toBe("dispatched");

    const unknown = await tasks.create(input({ objective: "Third", dependsOn: ["t-aaaaaaaaaaaa"] }));
    await expect(tasks.dispatch({ taskId: unknown.taskId, agentId: "worker" })).rejects.toThrow("unknown task");
  });

  it("cancels a live task, abandons its attempt and expires its gates", async () => {
    const tasks = store();
    const created = await tasks.create(input());
    const { attempt } = await tasks.dispatch({ taskId: created.taskId, agentId: "worker" });
    const cancelled = await tasks.cancel(created.taskId);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.activeDispatchId).toBeNull();
    expect(cancelled.attempts[0]!.state).toBe("abandoned");
    expect(cancelled.attempts[0]!.dispatchId).toBe(attempt.dispatchId);
    await expect(tasks.cancel(created.taskId)).rejects.toThrow("already cancelled");

    const gated = await tasks.create(input({ objective: "Gated" }));
    await tasks.createGate({ taskId: gated.taskId, question: "ok?", interactionId: "int-2" });
    const cancelledGate = await tasks.cancel(gated.taskId);
    expect(cancelledGate.gates[0]!.status).toBe("expired");
  });

  it("refuses to open a gate on a terminal task", async () => {
    const tasks = store();
    const created = await tasks.create(input());
    const { attempt } = await tasks.dispatch({ taskId: created.taskId, agentId: "worker" });
    await tasks.report({ taskId: created.taskId, dispatchId: attempt.dispatchId, outcome: "succeeded", summary: "done" });
    await expect(tasks.createGate({ taskId: created.taskId, question: "late?", interactionId: "int-3" })).rejects.toThrow("completed");
  });
});

describe("blocking", () => {
  it("blocks and unblocks a task, abandoning its open attempt", async () => {
    const tasks = store();
    const created = await tasks.create(input());
    const { attempt } = await tasks.dispatch({ taskId: created.taskId, agentId: "worker" });
    const blocked = await tasks.block(created.taskId, "waiting on credentials");
    expect(blocked.status).toBe("blocked");
    expect(blocked.blockedReason).toBe("waiting on credentials");
    expect(blocked.activeDispatchId).toBeNull();
    expect(blocked.attempts[0]).toMatchObject({ dispatchId: attempt.dispatchId, state: "abandoned" });
    await expect(tasks.dispatch({ taskId: created.taskId, agentId: "worker" })).rejects.toThrow("blocked");

    const ready = await tasks.unblock(created.taskId);
    expect(ready.status).toBe("ready");
    expect(ready.blockedReason).toBeNull();
    await expect(tasks.dispatch({ taskId: created.taskId, agentId: "worker" })).resolves.toBeDefined();
  });

  it("refuses to unblock while a gate is pending or no attempts remain", async () => {
    const tasks = store();
    const gated = await tasks.create(input({ objective: "Gated" }));
    await tasks.createGate({ taskId: gated.taskId, question: "ok?", interactionId: "int-g" });
    await tasks.block(gated.taskId, "paused");
    await expect(tasks.unblock(gated.taskId)).rejects.toThrow("pending gate");

    const spent = await tasks.create(input({ objective: "Spent", maxAttempts: 1 }));
    await tasks.dispatch({ taskId: spent.taskId, agentId: "worker" });
    const blocked = await tasks.block(spent.taskId, "paused");
    expect(blocked.attempts).toHaveLength(1);
    await expect(tasks.unblock(spent.taskId)).rejects.toThrow("all 1 attempts");
  });

  it("refuses to block a terminal task and clears the reason on cancel", async () => {
    const tasks = store();
    const done = await tasks.create(input({ objective: "Done" }));
    const run = await tasks.dispatch({ taskId: done.taskId, agentId: "worker" });
    await tasks.report({ taskId: done.taskId, dispatchId: run.attempt.dispatchId, outcome: "succeeded", summary: "done" });
    await expect(tasks.block(done.taskId, "late")).rejects.toThrow("completed");

    const blocked = await tasks.create(input({ objective: "Blocked" }));
    await tasks.block(blocked.taskId, "hold");
    const cancelled = await tasks.cancel(blocked.taskId);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.blockedReason).toBeNull();
  });

  it("rejects a block reason outside 1-2000 trimmed characters", async () => {
    const tasks = store();
    const created = await tasks.create(input());
    await expect(tasks.block(created.taskId, "   ")).rejects.toThrow("1-2000");
    await expect(tasks.block(created.taskId, "x".repeat(2001))).rejects.toThrow("1-2000");
    const blocked = await tasks.block(created.taskId, "  waiting for the API key  ");
    expect(blocked.blockedReason).toBe("waiting for the API key");
  });
});

describe("inbox, trimming and recovery", () => {
  it("acknowledges deliveries idempotently and filters unacked ones", async () => {
    const tasks = store();
    for (const objective of ["one", "two"]) {
      const created = await tasks.create(input({ objective }));
      const { attempt } = await tasks.dispatch({ taskId: created.taskId, agentId: "worker" });
      await tasks.report({ taskId: created.taskId, dispatchId: attempt.dispatchId, outcome: "succeeded", summary: objective });
    }
    const unacked = await tasks.listInbox({ unackedOnly: true });
    expect(unacked).toHaveLength(2);
    expect(await tasks.ack(unacked.map((delivery) => delivery.deliveryId))).toBe(2);
    expect(await tasks.ack(unacked.map((delivery) => delivery.deliveryId))).toBe(0);
    expect(await tasks.ack(["dlv-missing"])).toBe(0);
    expect(await tasks.listInbox({ unackedOnly: true })).toEqual([]);
    expect(await tasks.listInbox({ kinds: ["worker_done"] })).toHaveLength(2);
  });

  it("evicts the oldest terminal task when the store is full", async () => {
    const terminal = Array.from({ length: 500 }, (_, index) => taskRecord(index + 1));
    await seed(terminal);
    const tasks = store();
    const created = await tasks.create(input({ objective: "Newest" }));
    const all = await tasks.list();
    expect(all).toHaveLength(500);
    expect(all.some((task) => task.taskId === taskId(1))).toBe(false);
    expect(all.some((task) => task.taskId === created.taskId)).toBe(true);
  });

  it("throws instead of silently dropping a task when every slot is non-terminal", async () => {
    const live = Array.from({ length: 500 }, (_, index) => taskRecord(index + 1, { status: "ready", result: null }));
    await seed(live);
    await expect(store().create(input())).rejects.toThrow("full");
  });

  it("skips corrupt rows and rewrites a clean file on the next change", async () => {
    await seed([taskRecord(1), { nonsense: true }, { ...taskRecord(2), taskId: "t-bad" }, taskRecord(3)], [deliveryRecord(1), { broken: true }]);
    const tasks = store();
    expect((await tasks.list()).map((task) => task.taskId)).toEqual([taskId(1), taskId(3)]);
    expect(await tasks.listInbox()).toHaveLength(1);

    await tasks.create(input());
    const saved = JSON.parse(await readFile(tasksFile, "utf8")) as { tasks: unknown[] };
    expect(saved.tasks).toHaveLength(3);
    expect(JSON.stringify(saved)).not.toContain("nonsense");
  });

  it("warns with the file, index and parse error for every skipped row", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await seed([taskRecord(1), { nonsense: true }], [deliveryRecord(1), { broken: true }]);
      const tasks = store();
      await tasks.list();
      const messages = warn.mock.calls.map((call) => String(call[0]));
      expect(messages.some((message) => message.includes(tasksFile) && message.includes("index 1"))).toBe(true);
      expect(messages.some((message) => message.includes(inboxFile) && message.includes("index 1"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("reads tasks saved before blockedReason and acceptance existed", async () => {
    const legacy: Record<string, unknown> = { ...taskRecord(1, { status: "ready", result: null }) };
    delete legacy.blockedReason;
    delete legacy.acceptance;
    await seed([legacy]);
    const loaded = (await store().get(taskId(1)))!;
    expect(loaded.blockedReason).toBeNull();
    expect(loaded.acceptance).toBeNull();
  });

  it("drops a task row that holds more attempts than its own limit", async () => {
    const overfull = taskRecord(1, {
      maxAttempts: 1,
      attempts: [
        { dispatchId: "d-000000000001", taskId: taskId(1), index: 1, agentId: "a", placement: { kind: "bot-home" }, state: "failed", retryOf: null, startedAt: AT, settledAt: AT, heartbeatAt: null },
        { dispatchId: "d-000000000002", taskId: taskId(1), index: 2, agentId: "a", placement: { kind: "bot-home" }, state: "failed", retryOf: null, startedAt: AT, settledAt: AT, heartbeatAt: null },
      ],
    });
    await seed([overfull]);
    expect(await store().list()).toEqual([]);
  });

  it("evicts the oldest acked delivery when the inbox is full", async () => {
    const acked = Array.from({ length: 2_000 }, (_, index) => deliveryRecord(index + 1, { ackedAt: AT }));
    await seed([], acked);
    const tasks = store();
    const created = await tasks.create(input());
    const { attempt } = await tasks.dispatch({ taskId: created.taskId, agentId: "worker" });
    await tasks.report({ taskId: created.taskId, dispatchId: attempt.dispatchId, outcome: "succeeded", summary: "fresh" });

    const inbox = await tasks.listInbox();
    expect(inbox).toHaveLength(2_000);
    expect(inbox.some((delivery) => delivery.deliveryId === "dlv-seed-1")).toBe(false);
    expect(inbox.some((delivery) => delivery.kind === "worker_done" && delivery.taskId === created.taskId)).toBe(true);
  });

  it("throws instead of silently dropping a delivery when every slot is unacked", async () => {
    const unacked = Array.from({ length: 2_000 }, (_, index) => deliveryRecord(index + 1));
    await seed([], unacked);
    const tasks = store();
    const created = await tasks.create(input());
    const { attempt } = await tasks.dispatch({ taskId: created.taskId, agentId: "worker" });
    await expect(tasks.report({ taskId: created.taskId, dispatchId: attempt.dispatchId, outcome: "succeeded", summary: "fresh" })).rejects.toThrow("inbox is full");
    expect((await tasks.get(created.taskId))!.status).toBe("dispatched");
  });

  it("notifies subscribers on change and stops after unsubscribe", async () => {
    const tasks = store();
    let calls = 0;
    const unsubscribe = tasks.subscribe(() => {
      calls += 1;
    });
    await tasks.create(input());
    expect(calls).toBe(1);
    unsubscribe();
    await tasks.create(input({ objective: "Again" }));
    expect(calls).toBe(1);
  });

  it("cancels a pending or blocked task that was seeded by an older version", async () => {
    await seed([
      taskRecord(1, { status: "pending", result: null }),
      taskRecord(2, { status: "blocked", result: null }),
    ]);
    const tasks = store();
    expect((await tasks.cancel(taskId(1))).status).toBe("cancelled");
    expect((await tasks.cancel(taskId(2))).status).toBe("cancelled");
  });
});
