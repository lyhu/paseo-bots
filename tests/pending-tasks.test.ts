import { describe, expect, it } from "vitest";
import { attentionTasks, pendingGates } from "../client/tasks-pending";

function task(taskId: string, status: string, updatedAt: string | null) {
  return { taskId, objective: `Objective ${taskId}`, status, updatedAt };
}

function gate(gateId: string, status: string, createdAt: string | null) {
  return { gateId, taskId: "task-1", question: `Question ${gateId}`, status, createdAt };
}

describe("attention tasks", () => {
  it("returns nothing for empty input", () => {
    expect(attentionTasks([])).toEqual([]);
    expect(attentionTasks(undefined)).toEqual([]);
  });

  it("keeps failed, blocked and waiting-gate tasks and drops the rest", () => {
    const tasks = [
      task("t-failed", "failed", "2026-09-27T01:00:00.000Z"),
      task("t-blocked", "blocked", "2026-09-27T02:00:00.000Z"),
      task("t-gate", "waiting-gate", "2026-09-27T03:00:00.000Z"),
      task("t-queued", "queued", "2026-09-27T04:00:00.000Z"),
      task("t-running", "running", "2026-09-27T05:00:00.000Z"),
      task("t-done", "completed", "2026-09-27T06:00:00.000Z"),
      task("t-cancelled", "cancelled", "2026-09-27T07:00:00.000Z"),
    ];
    expect(attentionTasks(tasks).map((item) => item.taskId)).toEqual(["t-gate", "t-blocked", "t-failed"]);
  });

  it("sorts newest first, puts untimed tasks last, and breaks ties by id", () => {
    const tasks = [
      task("t-old", "failed", "2026-09-27T01:00:00.000Z"),
      task("t-untimed", "blocked", null),
      task("t-new", "failed", "2026-09-27T05:00:00.000Z"),
      task("t-b", "blocked", "2026-09-27T03:00:00.000Z"),
      task("t-a", "failed", "2026-09-27T03:00:00.000Z"),
      task("t-bad", "waiting-gate", "not a date"),
    ];
    expect(attentionTasks(tasks).map((item) => item.taskId)).toEqual(["t-new", "t-a", "t-b", "t-old", "t-bad", "t-untimed"]);
  });

  it("keeps the original objects so callers can use the remaining fields", () => {
    const source = task("t-1", "failed", "2026-09-27T01:00:00.000Z");
    expect(attentionTasks([source])[0]).toBe(source);
  });
});

describe("pending decision gates", () => {
  it("returns nothing for empty input", () => {
    expect(pendingGates([])).toEqual([]);
    expect(pendingGates(undefined)).toEqual([]);
  });

  it("keeps only pending gates, so answered and expired ones never show", () => {
    const gates = [
      gate("g-pending", "pending", "2026-09-27T01:00:00.000Z"),
      gate("g-answered", "answered", "2026-09-27T02:00:00.000Z"),
      gate("g-expired", "expired", "2026-09-27T03:00:00.000Z"),
      gate("g-cancelled", "cancelled", "2026-09-27T04:00:00.000Z"),
    ];
    expect(pendingGates(gates).map((item) => item.gateId)).toEqual(["g-pending"]);
  });

  it("sorts newest first, puts untimed gates last, and breaks ties by id", () => {
    const gates = [
      gate("g-old", "pending", "2026-09-27T01:00:00.000Z"),
      gate("g-untimed", "pending", null),
      gate("g-new", "pending", "2026-09-27T05:00:00.000Z"),
      gate("g-b", "pending", "2026-09-27T03:00:00.000Z"),
      gate("g-a", "pending", "2026-09-27T03:00:00.000Z"),
    ];
    expect(pendingGates(gates).map((item) => item.gateId)).toEqual(["g-new", "g-a", "g-b", "g-old", "g-untimed"]);
  });

  it("keeps the original objects so callers can read the question and chat", () => {
    const source = gate("g-1", "pending", "2026-09-27T01:00:00.000Z");
    expect(pendingGates([source])[0]).toBe(source);
  });
});
