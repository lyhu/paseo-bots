import { describe, expect, it } from "vitest";
import {
  ATTEMPT_STATES,
  DELIVERY_KINDS,
  GATE_STATUSES,
  TASK_STATUSES,
  AttemptSchema,
  GateSchema,
  InboxDeliverySchema,
  ReceiptSchema,
  TaskAcceptanceSchema,
  TaskSchema,
  canDispatch,
  deliveryKey,
  isTerminalTask,
  type Attempt,
  type Gate,
  type Task,
} from "../shared/tasks";

const AT = "2026-01-01T00:00:00.000Z";

function makeAttempt(patch: Partial<Attempt> = {}): Attempt {
  return {
    dispatchId: "d-0123456789ab",
    taskId: "t-0123456789ab",
    index: 1,
    agentId: "agent-1",
    placement: { kind: "bot-home" },
    state: "dispatched",
    retryOf: null,
    startedAt: AT,
    settledAt: null,
    heartbeatAt: null,
    ...patch,
  };
}

function makeGate(patch: Partial<Gate> = {}): Gate {
  return {
    gateId: "g-0123456789ab",
    taskId: "t-0123456789ab",
    question: "Deploy?",
    options: ["yes", "no"],
    status: "pending",
    interactionId: "interaction-1",
    chatId: null,
    resolution: null,
    createdAt: AT,
    ...patch,
  };
}

function makeTask(patch: Partial<Task> = {}): Task {
  return {
    taskId: "t-0123456789ab",
    objective: "Ship the release",
    context: "",
    targetBotId: "worker",
    requester: { kind: "bot", botId: "boss", agentId: "a-1" },
    requestKey: null,
    dependsOn: [],
    maxAttempts: 3,
    status: "ready",
    blockedReason: null,
    result: null,
    acceptance: null,
    activeDispatchId: null,
    attempts: [],
    gates: [],
    createdAt: AT,
    updatedAt: AT,
    ...patch,
  };
}

describe("task constants and schemas", () => {
  it("publishes the exact status, attempt, delivery and gate vocabularies", () => {
    expect(TASK_STATUSES).toEqual(["pending", "ready", "dispatched", "waiting-gate", "completed", "failed", "blocked", "cancelled"]);
    expect(ATTEMPT_STATES).toEqual(["dispatched", "running", "succeeded", "failed", "timed-out", "abandoned"]);
    expect(DELIVERY_KINDS).toEqual(["worker_done", "escalation", "question", "heartbeat", "gate_resolved"]);
    expect(GATE_STATUSES).toEqual(["pending", "resolved", "expired"]);
  });

  it("parses a full task and applies defaults for optional fields", () => {
    const parsed = TaskSchema.parse({
      taskId: "t-0123456789ab",
      objective: "Ship",
      targetBotId: "worker",
      requester: { kind: "user" },
      requestKey: null,
      status: "ready",
      result: null,
      activeDispatchId: null,
      createdAt: AT,
      updatedAt: AT,
    });
    expect(parsed.context).toBe("");
    expect(parsed.dependsOn).toEqual([]);
    expect(parsed.maxAttempts).toBe(3);
    expect(parsed.blockedReason).toBeNull();
    expect(parsed.acceptance).toBeNull();
    expect(parsed.attempts).toEqual([]);
    expect(parsed.gates).toEqual([]);
  });

  it("rejects malformed ids, empty objectives and out-of-range attempts", () => {
    expect(TaskSchema.safeParse(makeTask({ taskId: "t-short" })).success).toBe(false);
    expect(TaskSchema.safeParse(makeTask({ taskId: "t-ABCDEFGHIJKL" })).success).toBe(false);
    expect(TaskSchema.safeParse(makeTask({ objective: "" })).success).toBe(false);
    expect(TaskSchema.safeParse(makeTask({ objective: "x".repeat(2001) })).success).toBe(false);
    expect(TaskSchema.safeParse(makeTask({ maxAttempts: 0 })).success).toBe(false);
    expect(TaskSchema.safeParse(makeTask({ maxAttempts: 6 })).success).toBe(false);
    expect(TaskSchema.safeParse(makeTask({ dependsOn: ["not-a-task"] })).success).toBe(false);
    expect(AttemptSchema.safeParse(makeAttempt({ dispatchId: "d-nope" })).success).toBe(false);
    expect(GateSchema.safeParse(makeGate({ gateId: "g-nope" })).success).toBe(false);
  });

  it("validates requester variants and placement variants", () => {
    expect(TaskSchema.safeParse(makeTask({ requester: { kind: "bot", botId: "b", agentId: "a" } })).success).toBe(true);
    expect(TaskSchema.safeParse(makeTask({ requester: { kind: "routine", routineId: "r-1" } })).success).toBe(true);
    expect(TaskSchema.safeParse(makeTask({ requester: { kind: "bot", botId: "b" } as never })).success).toBe(false);
    const worktree = makeAttempt({ placement: { kind: "worktree", branch: "feature/x", base: "main" } });
    expect(AttemptSchema.safeParse(worktree).success).toBe(true);
    expect(AttemptSchema.safeParse({ ...worktree, placement: { kind: "worktree", branch: "" } }).success).toBe(false);
  });

  it("bounds receipts and validates delivery and gate shapes", () => {
    const receipt = {
      dispatchId: "d-0123456789ab",
      taskId: "t-0123456789ab",
      outcome: "succeeded" as const,
      summary: "done",
      files: ["a.txt"],
      evidence: [{ kind: "test" as const, text: "vitest passed" }],
      remaining: null,
      reported: true,
      at: AT,
    };
    expect(ReceiptSchema.safeParse(receipt).success).toBe(true);
    expect(ReceiptSchema.safeParse({ ...receipt, summary: "x".repeat(4001) }).success).toBe(false);
    expect(ReceiptSchema.safeParse({ ...receipt, files: Array.from({ length: 201 }, (_, index) => `${index}.txt`) }).success).toBe(false);
    expect(ReceiptSchema.safeParse({ ...receipt, evidence: Array.from({ length: 51 }, () => ({ kind: "note" as const, text: "n" })) }).success).toBe(false);
    expect(InboxDeliverySchema.safeParse({ deliveryId: "dlv-1", kind: "worker_done", taskId: null, dispatchId: null, subject: "s", body: "b", createdAt: AT, ackedAt: null }).success).toBe(true);
    expect(InboxDeliverySchema.safeParse({ deliveryId: "dlv-1", kind: "unknown", taskId: null, dispatchId: null, subject: "s", body: "b", createdAt: AT, ackedAt: null }).success).toBe(false);
    expect(GateSchema.safeParse(makeGate({ resolution: { value: "yes", note: null, by: "user", at: AT } })).success).toBe(true);
    expect(GateSchema.safeParse(makeGate({ status: "unknown" as never })).success).toBe(false);

    const acceptance = { at: AT, by: "coordinator", evidence: [{ kind: "test" as const, text: "suite passed" }], note: null };
    expect(TaskAcceptanceSchema.safeParse(acceptance).success).toBe(true);
    expect(TaskAcceptanceSchema.safeParse({ ...acceptance, by: "x".repeat(201) }).success).toBe(false);
    expect(TaskAcceptanceSchema.safeParse({ ...acceptance, evidence: Array.from({ length: 51 }, () => ({ kind: "note" as const, text: "n" })) }).success).toBe(false);
    expect(TaskAcceptanceSchema.safeParse({ ...acceptance, note: "x".repeat(2001) }).success).toBe(false);
  });
});

describe("task state helpers", () => {
  it.each([
    ["ready", {}, true],
    ["pending", { status: "pending" as const }, false],
    ["dispatched", { status: "dispatched" as const }, false],
    ["waiting-gate", { status: "waiting-gate" as const }, false],
    ["blocked", { status: "blocked" as const }, false],
    ["completed", { status: "completed" as const }, false],
    ["failed", { status: "failed" as const }, false],
    ["cancelled", { status: "cancelled" as const }, false],
  ])("only a ready task can dispatch (%s)", (_label, patch, expected) => {
    expect(canDispatch(makeTask(patch)).ok).toBe(expected);
  });

  it("refuses dispatch while an attempt is open, attempts are used up, or a gate is pending", () => {
    expect(canDispatch(makeTask({ activeDispatchId: "d-0123456789ab" }))).toEqual({ ok: false, reason: "A dispatch is already active." });
    expect(canDispatch(makeTask({ attempts: [makeAttempt()] })).ok).toBe(false);
    expect(canDispatch(makeTask({ attempts: [makeAttempt({ state: "abandoned" }), makeAttempt({ dispatchId: "d-aaaaaaaaaaaa", index: 2 }), makeAttempt({ dispatchId: "d-bbbbbbbbbbbb", index: 3, state: "failed" })] })).ok).toBe(false);
    expect(canDispatch(makeTask({ gates: [makeGate()] })).ok).toBe(false);
    expect(canDispatch(makeTask({ gates: [makeGate({ status: "resolved" }), makeGate({ gateId: "g-aaaaaaaaaaaa", status: "expired" })] })).ok).toBe(true);
  });

  it("counts only completed, failed and cancelled as terminal", () => {
    expect(TASK_STATUSES.filter(isTerminalTask)).toEqual(["completed", "failed", "cancelled"]);
  });

  it("builds a stable delivery key from kind, task, dispatch and sequence", () => {
    const key = { kind: "worker_done" as const, taskId: "t-0123456789ab", dispatchId: "d-0123456789ab", seq: 1 };
    expect(deliveryKey(key)).toBe(deliveryKey({ ...key }));
    expect(deliveryKey(key)).not.toBe(deliveryKey({ ...key, seq: 2 }));
    expect(deliveryKey(key)).not.toBe(deliveryKey({ ...key, kind: "escalation" }));
    expect(deliveryKey(key)).toBe("worker_done\0" + "t-0123456789ab" + "\0" + "d-0123456789ab" + "\0" + "1");
    expect(deliveryKey({ kind: "gate_resolved", taskId: null, dispatchId: null, seq: 1 })).toBe("gate_resolved\0\0\0" + "1");
  });
});
