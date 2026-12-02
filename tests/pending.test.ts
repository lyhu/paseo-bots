import { describe, expect, it } from "vitest";
import { InteractionSchema } from "../shared/interaction";
import { pendingItems, type PendingPermissionInput } from "../shared/pending";
import { ProposalSchema, type Proposal } from "../shared/proposals";
import type { Gate, Task } from "../shared/tasks";

const permission = (patch: Partial<PendingPermissionInput> = {}): PendingPermissionInput => ({
  botId: "bot-1",
  agentId: "chat-1",
  requestId: "perm-1",
  title: "Run the tests",
  ...patch,
});

function proposal(patch: Partial<Proposal> = {}): Proposal {
  return ProposalSchema.parse({
    id: "p-aaaaaaaaaa",
    botId: "bot-1",
    agentId: "chat-1",
    kind: "skill",
    status: "pending",
    createdAt: "2026-09-27T00:00:00.000Z",
    resolvedAt: null,
    data: { name: "weekly-report", description: "Weekly report", text: "---\nname: weekly-report\n---\n" },
    ...patch,
  });
}

function interaction(patch: Record<string, unknown> = {}) {
  return InteractionSchema.parse({
    id: "i-123456789012345678901234",
    botId: "bot-1",
    agentId: "chat-1",
    spec: { kind: "draft", title: "Reply to Ada", text: "Hello Ada." },
    status: "pending",
    response: null,
    createdAt: "2026-09-27T00:00:00.000Z",
    resolvedAt: null,
    error: null,
    ...patch,
  });
}

function task(patch: Partial<Task> & Pick<Task, "taskId"> = { taskId: "t-aaaaaaaaaaaa" }): Task {
  return {
    objective: "Fix the build",
    context: "",
    targetBotId: "bot-1",
    requester: { kind: "user" },
    requestKey: null,
    dependsOn: [],
    maxAttempts: 3,
    status: "failed",
    blockedReason: null,
    result: null,
    acceptance: null,
    activeDispatchId: null,
    attempts: [],
    gates: [],
    createdAt: "2026-09-27T00:00:00.000Z",
    updatedAt: "2026-09-27T01:00:00.000Z",
    ...patch,
  };
}

function attempt(dispatchId: string, agentId: string, index = 1) {
  return {
    dispatchId,
    taskId: "t-aaaaaaaaaaaa",
    index,
    agentId,
    placement: { kind: "bot-home" as const },
    state: "failed" as const,
    retryOf: null,
    startedAt: "2026-09-27T00:10:00.000Z",
    settledAt: "2026-09-27T00:20:00.000Z",
    heartbeatAt: null,
  };
}

function gate(patch: Partial<Gate> = {}): Gate {
  return {
    gateId: "g-aaaaaaaaaaaa",
    taskId: "t-aaaaaaaaaaaa",
    question: "Ship it?",
    options: [],
    status: "pending",
    interactionId: "i-1",
    chatId: "chat-gate",
    resolution: null,
    createdAt: "2026-09-27T02:00:00.000Z",
    ...patch,
  };
}

const emptySources = { permissions: [], proposals: [], interactions: [] } as const;

describe("task and gate items", () => {
  it("turns attention tasks and pending gates into one row per fact", () => {
    const items = pendingItems({
      ...emptySources,
      tasks: [
        task({ taskId: "t-failed000001", requester: { kind: "bot", botId: "bot-1", agentId: "chat-requester" } }),
        task({
          taskId: "t-gated0000001",
          status: "waiting-gate",
          gates: [gate({ taskId: "t-gated0000001" })],
        }),
      ],
    });
    expect(items.map((item) => `${item.kind}:${item.requestId}`)).toEqual(["gate:g-aaaaaaaaaaaa", "task:t-failed000001"]);
    expect(items.find((item) => item.kind === "task" && item.requestId === "t-failed000001")).toMatchObject({
      botId: "bot-1",
      agentId: "chat-requester",
      title: "Fix the build",
      status: "failed",
    });
    expect(items.find((item) => item.kind === "gate")).toMatchObject({
      botId: "bot-1",
      agentId: "chat-gate",
      title: "Ship it?",
      detail: "Fix the build",
    });
  });

  it("opens the requester bot chat before the worker attempt", () => {
    const [item] = pendingItems({
      ...emptySources,
      tasks: [
        task({
          taskId: "t-blocked00001",
          status: "blocked",
          requester: { kind: "bot", botId: "bot-2", agentId: "chat-requester" },
          attempts: [attempt("d-aaaaaaaaaaaa", "chat-worker")],
        }),
      ],
    });
    expect(item).toMatchObject({ kind: "task", botId: "bot-2", agentId: "chat-requester" });
  });

  it("falls back to the last worker attempt when the requester is not a bot", () => {
    const [item] = pendingItems({
      ...emptySources,
      tasks: [task({ taskId: "t-failed000001", attempts: [attempt("d-aaaaaaaaaaaa", "chat-worker")] })],
    });
    expect(item).toMatchObject({ kind: "task", botId: "bot-1", agentId: "chat-worker" });
  });

  it("drops tasks and gates whose chat belongs to a deleted bot", () => {
    const knownBots = new Set(["bot-1"]);
    const items = pendingItems(
      {
        ...emptySources,
        tasks: [
          task({
            taskId: "t-gone00000001",
            targetBotId: "bot-gone",
            requester: { kind: "user" },
            attempts: [attempt("d-aaaaaaaaaaaa", "chat-gone")],
          }),
          task({
            taskId: "t-kept00000001",
            requester: { kind: "bot", botId: "bot-1", agentId: "chat-requester" },
          }),
          task({
            taskId: "t-gated0000001",
            status: "waiting-gate",
            targetBotId: "bot-gone",
            gates: [gate({ taskId: "t-gated0000001" })],
          }),
        ],
      },
      { knownBots },
    );
    expect(items.map((item) => `${item.kind}:${item.requestId}`)).toEqual(["task:t-kept00000001"]);
  });

  it("filters every source, including tasks and gates, by bot id", () => {
    const items = pendingItems(
      {
        ...emptySources,
        proposals: [proposal({ botId: "bot-1" }), proposal({ id: "p-bbbbbbbbbb", botId: "bot-2" })],
        tasks: [
          task({ taskId: "t-one000000001", requester: { kind: "bot", botId: "bot-1", agentId: "chat-1" } }),
          task({ taskId: "t-two000000001", requester: { kind: "bot", botId: "bot-2", agentId: "chat-2" } }),
        ],
      },
      { botId: "bot-2" },
    );
    expect(items.map((item) => `${item.kind}:${item.requestId}`)).toEqual(["task:t-two000000001", "proposal:p-bbbbbbbbbb"]);
  });
});

describe("pending items", () => {
  it("returns nothing for empty sources", () => {
    expect(pendingItems({ permissions: [], proposals: [], interactions: [] })).toEqual([]);
  });

  it("normalizes permissions, proposals and interactions with fallback titles", () => {
    const items = pendingItems({
      permissions: [permission(), permission({ requestId: "perm-2", title: null, name: "Bash", description: "Run a command" })],
      proposals: [proposal(), proposal({ id: "p-bbbbbbbbbb", kind: "routine", data: { name: "Daily report", prompt: "Report", schedule: { kind: "interval", minutes: 15 }, resultsChatId: null }, createdAt: "2026-09-27T01:00:00.000Z" })],
      interactions: [interaction()],
    });
    expect(items).toHaveLength(5);
    expect(items.find((item) => item.requestId === "perm-1")).toMatchObject({ kind: "permission", title: "Run the tests", createdAt: null });
    expect(items.find((item) => item.requestId === "perm-2")?.title).toBe("Bash");
    expect(items.find((item) => item.kind === "proposal" && item.requestId === "p-aaaaaaaaaa")?.title).toBe("weekly-report");
    expect(items.find((item) => item.kind === "proposal" && item.requestId === "p-bbbbbbbbbb")?.title).toBe("Daily report");
    expect(items.find((item) => item.kind === "interaction")).toMatchObject({ requestId: "i-123456789012345678901234", title: "Reply to Ada" });
  });

  it("filters settled records and missing descriptions without inventing content", () => {
    const items = pendingItems({
      permissions: [permission({ title: null, name: null, description: null })],
      proposals: [proposal({ status: "accepted" }), proposal({ id: "p-bbbbbbbbbb", status: "dismissed" })],
      interactions: [interaction({ status: "answered" }), interaction({ id: "i-aaaaaaaaaaaaaaaaaaaaaaaa", status: "dismissed" })],
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "permission", title: "Permission request" });
  });

  it("deduplicates by kind and request id but keeps each pending permission of a chat", () => {
    const items = pendingItems({
      permissions: [permission(), permission({ title: "Duplicate" }), permission({ requestId: "perm-2", title: "Second permission" })],
      proposals: [proposal(), proposal()],
      interactions: [interaction(), interaction()],
    });
    expect(items.map((item) => item.requestId)).toEqual(["p-aaaaaaaaaa", "i-123456789012345678901234", "perm-1", "perm-2"]);
  });

  it("keeps the same request id from different chats as separate rows", () => {
    const items = pendingItems({
      permissions: [permission(), permission({ agentId: "chat-2" })],
      proposals: [],
      interactions: [],
    });
    expect(items.map((item) => item.agentId)).toEqual(["chat-1", "chat-2"]);
  });

  it("sorts newest first, puts untimed permissions last, and breaks ties by kind order", () => {
    const items = pendingItems({
      permissions: [permission()],
      proposals: [
        proposal({ id: "p-new", createdAt: "2026-09-27T03:00:00.000Z" }),
        proposal({ id: "p-tie", createdAt: "2026-09-27T02:00:00.000Z" }),
      ],
      interactions: [
        interaction({ id: "i-aaaaaaaaaaaaaaaaaaaaaaaa", createdAt: "2026-09-27T02:00:00.000Z" }),
        interaction({ id: "i-bbbbbbbbbbbbbbbbbbbbbbbb", createdAt: "2026-09-27T01:00:00.000Z" }),
      ],
    });
    expect(items.map((item) => item.requestId)).toEqual([
      "p-new",
      "p-tie",
      "i-aaaaaaaaaaaaaaaaaaaaaaaa",
      "i-bbbbbbbbbbbbbbbbbbbbbbbb",
      "perm-1",
    ]);
  });
});
