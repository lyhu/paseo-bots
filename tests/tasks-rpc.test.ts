import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  inboxAckRpc,
  taskAcceptRpc,
  taskBlockRpc,
  taskGetRpc,
  taskReportRpc,
  taskUnblockRpc,
  taskWatchRpc,
  tasksListRpc,
} from "../shared/rpc";
import type { InboxDelivery } from "../shared/tasks";
import { Tasks } from "../server/tasks";
import { registerTaskRpc, TASKS_DISABLED, watchTasksForStore } from "../server/task-rpc";

let dir: string;
let tasksFile: string;
let inboxFile: string;

beforeEach(async () => {
  const temporary = process.env.HS_TEMP || join(homedir(), "Temp");
  await mkdir(temporary, { recursive: true });
  dir = await mkdtemp(join(temporary, "paseo-bots-task-rpc-"));
  tasksFile = join(dir, "tasks.json");
  inboxFile = join(dir, "inbox.json");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const AT = "2026-01-01T00:00:00.000Z";

function store(): Tasks {
  return new Tasks(tasksFile, inboxFile);
}

function delivery(index: number, patch: Partial<InboxDelivery> = {}): InboxDelivery {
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

async function seedInbox(deliveries: InboxDelivery[]): Promise<void> {
  await writeFile(inboxFile, JSON.stringify({ version: 1, deliveries }), "utf8");
}

const taskIdOne = "t-aaaaaaaaaaaa";
const taskIdTwo = "t-bbbbbbbbbbbb";

describe("watchTasksForStore", () => {
  it("returns unacked matching deliveries already waiting, without any change", async () => {
    await seedInbox([delivery(1), delivery(2, { taskId: taskIdOne })]);
    const s = store();
    const started = Date.now();
    const result = await watchTasksForStore(s, { timeoutMs: 5_000 });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(result.map((item) => item.deliveryId)).toEqual(["dlv-seed-1", "dlv-seed-2"]);
  });

  it("skips acked deliveries and honours kinds and taskIds filters", async () => {
    await seedInbox([
      delivery(1, { taskId: taskIdOne }),
      delivery(2, { taskId: taskIdTwo, kind: "escalation" }),
      delivery(3, { taskId: taskIdOne, kind: "escalation" }),
      delivery(4, { taskId: taskIdOne, ackedAt: AT }),
    ]);
    const s = store();
    const result = await watchTasksForStore(s, { taskIds: [taskIdOne], kinds: ["escalation"], timeoutMs: 5_000 });
    expect(result.map((item) => item.deliveryId)).toEqual(["dlv-seed-3"]);
  });

  it("returns what it collected when the timeout ends with nothing matching", async () => {
    const s = store();
    const started = Date.now();
    const result = await watchTasksForStore(s, { timeoutMs: 30 });
    expect(result).toEqual([]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(20);
  });

  it("wakes on a store change and collects the new delivery", async () => {
    const s = store();
    const task = await s.create({ objective: "Ship it", targetBotId: "worker", requester: { kind: "user" } });
    const { attempt } = await s.dispatch({ taskId: task.taskId, agentId: "agent-worker" });

    const watching = watchTasksForStore(s, { taskIds: [task.taskId], timeoutMs: 5_000 });
    // The subscription exists before the report writes and notifies.
    await new Promise((resolve) => setImmediate(resolve));
    await s.report({ taskId: task.taskId, dispatchId: attempt.dispatchId, outcome: "succeeded", summary: "Done" });

    const result = await watching;
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ kind: "worker_done", taskId: task.taskId, dispatchId: attempt.dispatchId });
  });

  it("keeps watchers independent and never acknowledges on return", async () => {
    const s = store();
    const task = await s.create({ objective: "Ship it", targetBotId: "worker", requester: { kind: "user" } });
    const { attempt } = await s.dispatch({ taskId: task.taskId, agentId: "agent-worker" });

    const first = watchTasksForStore(s, { kinds: ["worker_done"], timeoutMs: 5_000 });
    const second = watchTasksForStore(s, { kinds: ["escalation"], timeoutMs: 30 });
    await new Promise((resolve) => setImmediate(resolve));
    await s.report({ taskId: task.taskId, dispatchId: attempt.dispatchId, outcome: "succeeded", summary: "Done" });

    const [done, escalation] = await Promise.all([first, second]);
    expect(done).toHaveLength(1);
    expect(escalation).toEqual([]);
    // Nothing was acked by the watch itself.
    expect(await s.listInbox({ unackedOnly: true })).toHaveLength(1);
  });
});

describe("task acceptance", () => {
  it("refuses to accept a completed task without evidence, then accepts one with evidence", async () => {
    const s = store();
    const task = await s.create({ objective: "Ship it", targetBotId: "worker", requester: { kind: "user" } });
    const { attempt } = await s.dispatch({ taskId: task.taskId, agentId: "agent-worker" });
    await s.report({ taskId: task.taskId, dispatchId: attempt.dispatchId, outcome: "succeeded", summary: "Done" });

    await expect(s.accept(task.taskId, { by: "user" })).rejects.toThrow(/evidence/i);

    const accepted = await s.accept(task.taskId, {
      by: "user",
      evidence: [{ kind: "test", text: "vitest passed" }],
      note: "Checked the result.",
    });
    expect(accepted.task.taskId).toBe(task.taskId);
    expect(accepted.task.status).toBe("completed");
    expect(accepted.acceptance).toBeTruthy();
  });
});

type RpcHandler = (input: unknown, context: unknown) => Promise<unknown>;

function fakeServer(): { server: never; handlers: Map<string, RpcHandler> } {
  const handlers = new Map<string, RpcHandler>();
  const server = {
    handle: (contract: { name: string }, handler: RpcHandler) => {
      handlers.set(contract.name, handler);
    },
  };
  return { server: server as never, handlers };
}

describe("disabled task orchestration", () => {
  const previous = process.env.PASEO_BOTS_TASKS;

  afterEach(() => {
    if (previous === undefined) delete process.env.PASEO_BOTS_TASKS;
    else process.env.PASEO_BOTS_TASKS = previous;
  });

  it("returns an empty list but still refuses every other task call", async () => {
    process.env.PASEO_BOTS_TASKS = "0";
    const { server, handlers } = fakeServer();
    registerTaskRpc(server, {} as never, {} as never, () => {});

    await expect(handlers.get("bots.tasks.list")!({}, {})).resolves.toEqual({ tasks: [], gates: [] });
    await expect(handlers.get("bots.tasks.get")!({ taskId: taskIdOne }, {})).rejects.toThrow(TASKS_DISABLED);
    await expect(handlers.get("bots.tasks.block")!({ taskId: taskIdOne, reason: "waiting on a dependency" }, {})).rejects.toThrow(TASKS_DISABLED);
    await expect(handlers.get("bots.tasks.unblock")!({ taskId: taskIdOne }, {})).rejects.toThrow(TASKS_DISABLED);
    await expect(handlers.get("bots.tasks.accept")!({ taskId: taskIdOne }, {})).rejects.toThrow(TASKS_DISABLED);
    await expect(handlers.get("bots.inbox.list")!({}, {})).rejects.toThrow(TASKS_DISABLED);
  });
});

describe("task RPC schemas", () => {
  it("accepts the list contract and rejects a malformed status", () => {
    expect(tasksListRpc.input.parse({})).toEqual({});
    expect(tasksListRpc.input.safeParse({ statuses: ["ready"], botId: "worker" }).success).toBe(true);
    expect(tasksListRpc.input.safeParse({ statuses: ["nope"] }).success).toBe(false);
  });

  it("rejects malformed task and dispatch ids", () => {
    expect(taskGetRpc.input.safeParse({ taskId: "t-short" }).success).toBe(false);
    expect(taskGetRpc.input.safeParse({ taskId: taskIdOne }).success).toBe(true);
    expect(taskReportRpc.input.safeParse({ taskId: taskIdOne, dispatchId: "d-short", outcome: "succeeded", summary: "ok" }).success).toBe(false);
  });

  it("bounds a block reason and validates the block ids", () => {
    expect(taskBlockRpc.input.safeParse({ taskId: taskIdOne, reason: "Waiting on the API key" }).success).toBe(true);
    expect(taskBlockRpc.input.safeParse({ taskId: taskIdOne, reason: "" }).success).toBe(false);
    expect(taskBlockRpc.input.safeParse({ taskId: taskIdOne, reason: "x".repeat(2001) }).success).toBe(false);
    expect(taskBlockRpc.input.safeParse({ taskId: "t-short", reason: "why" }).success).toBe(false);
    expect(taskUnblockRpc.input.safeParse({ taskId: taskIdOne }).success).toBe(true);
    expect(taskUnblockRpc.input.safeParse({ taskId: "t-short" }).success).toBe(false);
  });

  it("validates an acceptance's evidence, note and actor", () => {
    expect(taskAcceptRpc.input.safeParse({ taskId: taskIdOne }).success).toBe(true);
    expect(taskAcceptRpc.input.safeParse({ taskId: taskIdOne, evidence: [{ kind: "test", text: "vitest passed" }], note: "checked", by: "user" }).success).toBe(true);
    expect(taskAcceptRpc.input.safeParse({ taskId: "t-short" }).success).toBe(false);
    expect(taskAcceptRpc.input.safeParse({ taskId: taskIdOne, evidence: [{ kind: "guess", text: "x" }] }).success).toBe(false);
    expect(taskAcceptRpc.input.safeParse({ taskId: taskIdOne, note: "x".repeat(2000) }).success).toBe(true);
    expect(taskAcceptRpc.input.safeParse({ taskId: taskIdOne, note: "x".repeat(2001) }).success).toBe(false);
    expect(taskAcceptRpc.input.safeParse({ taskId: taskIdOne, by: "bot" }).success).toBe(false);
    expect(taskAcceptRpc.input.safeParse({ taskId: taskIdOne, evidence: Array.from({ length: 51 }, () => ({ kind: "note", text: "x" })) }).success).toBe(false);
  });

  it("rejects an unknown report outcome and a missing summary", () => {
    const base = { taskId: taskIdOne, dispatchId: "d-aaaaaaaaaaaa" };
    expect(taskReportRpc.input.safeParse({ ...base, outcome: "maybe", summary: "ok" }).success).toBe(false);
    expect(taskReportRpc.input.safeParse({ ...base, outcome: "succeeded" }).success).toBe(false);
    expect(taskReportRpc.input.safeParse({ ...base, outcome: "failed", summary: "no" }).success).toBe(true);
  });

  it("bounds the watch timeout and defaults it to fifteen minutes", () => {
    expect(taskWatchRpc.input.parse({}).timeoutMs).toBe(900_000);
    expect(taskWatchRpc.input.safeParse({ timeoutMs: 0 }).success).toBe(false);
    expect(taskWatchRpc.input.safeParse({ timeoutMs: 900_001 }).success).toBe(false);
    expect(taskWatchRpc.input.safeParse({ timeoutMs: 1 }).success).toBe(true);
    expect(taskWatchRpc.input.safeParse({ taskIds: ["nope"] }).success).toBe(false);
  });

  it("bounds an inbox ack batch", () => {
    expect(inboxAckRpc.input.safeParse({ deliveryIds: [] }).success).toBe(false);
    expect(inboxAckRpc.input.safeParse({ deliveryIds: Array.from({ length: 201 }, (_, index) => `dlv-${index}`) }).success).toBe(false);
    expect(inboxAckRpc.input.safeParse({ deliveryIds: ["dlv-1"] }).success).toBe(true);
  });
});
