import { describe, expect, it } from "vitest";
import { pendingItems } from "../shared/pending";
import type { Gate, Task } from "../shared/tasks";

// 任务与 Gate 的收件箱策略现在只有一份，放在 shared/pending。
// 这里直接通过 pendingItems 验证“什么算需要关注”和最终排序，不再维护 client 侧副本。

function task(taskId: string, status: Task["status"], updatedAt: string | null, gates: Gate[] = []): Task {
  return {
    taskId,
    objective: `Objective ${taskId}`,
    context: "",
    targetBotId: "bot-1",
    requester: { kind: "bot", botId: "bot-1", agentId: "chat-requester" },
    requestKey: null,
    dependsOn: [],
    maxAttempts: 3,
    status,
    blockedReason: null,
    result: null,
    acceptance: null,
    activeDispatchId: null,
    attempts: [],
    gates,
    createdAt: "2026-09-27T00:00:00.000Z",
    updatedAt: updatedAt ?? "",
  };
}

function gate(gateId: string, status: Gate["status"], createdAt: string): Gate {
  return {
    gateId,
    taskId: "t-aaaaaaaaaaaa",
    question: `Question ${gateId}`,
    options: [],
    status,
    interactionId: "i-1",
    chatId: "chat-gate",
    resolution: null,
    createdAt,
  };
}

function items(tasks: Task[]) {
  return pendingItems({ permissions: [], proposals: [], interactions: [], tasks });
}

describe("attention tasks", () => {
  it("keeps failed, blocked and waiting-gate tasks and drops the rest", () => {
    const rows = items([
      task("t-failed000001", "failed", "2026-09-27T01:00:00.000Z"),
      task("t-blocked00001", "blocked", "2026-09-27T02:00:00.000Z"),
      task("t-gate00000001", "waiting-gate", "2026-09-27T03:00:00.000Z"),
      task("t-queued000001", "pending", "2026-09-27T04:00:00.000Z"),
      task("t-running00001", "dispatched", "2026-09-27T05:00:00.000Z"),
      task("t-done00000001", "completed", "2026-09-27T06:00:00.000Z"),
      task("t-cancelled001", "cancelled", "2026-09-27T07:00:00.000Z"),
    ]);
    expect(rows.map((item) => item.requestId)).toEqual(["t-gate00000001", "t-blocked00001", "t-failed000001"]);
  });

  it("sorts newest first, puts untimed tasks last, and breaks ties by request id", () => {
    const rows = items([
      task("t-old000000001", "failed", "2026-09-27T01:00:00.000Z"),
      task("t-untimed00001", "blocked", null),
      task("t-new000000001", "failed", "2026-09-27T05:00:00.000Z"),
      task("t-b00000000001", "blocked", "2026-09-27T03:00:00.000Z"),
      task("t-a00000000001", "failed", "2026-09-27T03:00:00.000Z"),
      task("t-bad000000001", "waiting-gate", "not a date"),
    ]);
    expect(rows.map((item) => item.requestId)).toEqual(["t-new000000001", "t-a00000000001", "t-b00000000001", "t-old000000001", "t-bad000000001", "t-untimed00001"]);
  });

  it("carries the task status and opens the requester chat", () => {
    const row = items([task("t-failed000001", "failed", "2026-09-27T01:00:00.000Z")])[0]!;
    expect(row).toMatchObject({ kind: "task", botId: "bot-1", agentId: "chat-requester", status: "failed", detail: null });
  });
});

describe("pending decision gates", () => {
  it("keeps only pending gates, so answered and expired ones never show", () => {
    const rows = items([
      task("t-done00000001", "completed", "2026-09-27T06:00:00.000Z", [
        gate("g-pending00001", "pending", "2026-09-27T01:00:00.000Z"),
        gate("g-resolved0001", "resolved", "2026-09-27T02:00:00.000Z"),
        gate("g-expired00001", "expired", "2026-09-27T03:00:00.000Z"),
      ]),
    ]);
    expect(rows.map((item) => item.requestId)).toEqual(["g-pending00001"]);
  });

  it("sorts gates newest first and keeps the parent task objective as detail", () => {
    const rows = items([
      task("t-done00000001", "completed", "2026-09-27T06:00:00.000Z", [
        gate("g-old000000001", "pending", "2026-09-27T01:00:00.000Z"),
        gate("g-new000000001", "pending", "2026-09-27T05:00:00.000Z"),
      ]),
    ]);
    expect(rows.map((item) => item.requestId)).toEqual(["g-new000000001", "g-old000000001"]);
    expect(rows[0]).toMatchObject({ kind: "gate", botId: "bot-1", agentId: "chat-gate", detail: "Objective t-done00000001" });
  });
});
