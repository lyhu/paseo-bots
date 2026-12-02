import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TASK_WORKER_LABEL } from "../shared/tasks";
import { fakeHost, makeBot } from "./helpers";

const started: { agentId: string; prompt: string; labels: Record<string, string>; title: string }[] = [];
vi.mock("../server/chats", () => ({
  startChat: vi.fn(async (_host: unknown, _relay: unknown, _bot: unknown, input: { agentId: string; prompt: string; labels: Record<string, string>; title: string }) => {
    started.push({ agentId: input.agentId, prompt: input.prompt, labels: input.labels, title: input.title });
    return input.agentId;
  }),
}));

interface FakeChat { status: string; labels: Record<string, string>; title?: string; reply?: string; lastError?: string | null; archivedAt?: string | null }
type Listener = (update: unknown) => void | Promise<void>;

function fakePaseo(chats: Record<string, FakeChat>, reachable = true) {
  const listeners = new Set<Listener>();
  const sends: string[] = [];
  const ref = (id: string) => ({
    refresh: async () => {
      if (!reachable) throw new Error("host unreachable");
      const chat = chats[id] ?? { status: "running", labels: {} };
      return { agent: { id, status: chat.status, labels: chat.labels, title: chat.title ?? null, pendingPermissions: [], lastError: chat.lastError ?? null, archivedAt: chat.archivedAt ?? null, metadata: {} } };
    },
    setMetadata: async () => {},
    send: async () => { sends.push(id); },
    waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: null }),
    timeline: { append: async () => ({ seq: 1, epoch: "e" }), refetch: async () => ({ entries: [] }) },
  });
  const paseo = {
    agents: {
      ref,
      subscribe: (listener: Listener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
  } as never;
  const emit = async (update: unknown) => { await Promise.all([...listeners].map((listener) => listener(update))); };
  return { paseo, emit, sends };
}

describe("task orchestration tools", () => {
  let home: string;
  let tools: typeof import("../server/tools/tasks");
  let botTools: typeof import("../server/tools/bots");
  let storeMod: typeof import("../server/tasks");
  let runtimeMod: typeof import("../server/task-runtime");

  beforeAll(async () => {
    const temporary = process.env.HS_TEMP || join(homedir(), "Temp");
    home = await mkdtemp(join(temporary, "paseo-bots-task-tools-"));
    process.env.PASEO_HOME = home;
    process.env.PASEO_BOTS_TASKS = "1";
    tools = await import("../server/tools/tasks");
    botTools = await import("../server/tools/bots");
    storeMod = await import("../server/tasks");
    runtimeMod = await import("../server/task-runtime");
  });

  afterAll(async () => {
    delete process.env.PASEO_HOME;
    delete process.env.PASEO_BOTS_TASKS;
    await rm(home, { recursive: true, force: true });
  });

  function setup() {
    const scout = makeBot({ id: "scout", name: "Scout" });
    const worker = makeBot({ id: "worker", name: "Worker" });
    const host = fakeHost([scout, worker]);
    const chats: Record<string, FakeChat> = {};
    const fake = fakePaseo(chats);
    host.attach(fake.paseo);
    return { scout, worker, host, chats, sends: fake.sends, emit: fake.emit };
  }

  async function createDispatched(host: ReturnType<typeof fakeHost>, scout: ReturnType<typeof makeBot>, key: string) {
    const caller = { bot: scout, agentId: `requester-${key}`, host, relay: null as never };
    const created = JSON.parse(await tools.createTask.run({ objective: `Objective ${key}`, context: "Keep it small.", target_bot: "Worker", request_key: key }, caller)) as { taskId: string };
    const dispatched = JSON.parse(await tools.dispatchTaskTool.run({ task_id: created.taskId }, caller)) as { taskId: string; dispatchId: string; agentId: string; status: string };
    return { caller, created, dispatched };
  }

  it("creates, dispatches, reports and completes a task with a delivery", async () => {
    const { scout, worker, host } = setup();
    const { created, dispatched } = await createDispatched(host, scout, "happy");
    expect(created.taskId).toMatch(/^t-[a-z0-9]{12}$/);
    expect(dispatched.status).toBe("dispatched");
    expect(dispatched.dispatchId).toMatch(/^d-[a-z0-9]{12}$/);

    const launch = started.at(-1)!;
    expect(launch.agentId).toBe(dispatched.agentId);
    for (const fragment of [created.taskId, dispatched.dispatchId, "report_done", "heartbeat", "gate_create", "evidence", "not acceptance"]) {
      expect(launch.prompt).toContain(fragment);
    }
    expect(launch.labels["paseo-bots.bot"]).toBe("worker");
    expect(launch.labels["paseo-bots.asked-by"]).toBe("scout");
    expect(launch.labels[TASK_WORKER_LABEL]).toBe(created.taskId);

    const workerCaller = { bot: worker, agentId: dispatched.agentId, host, relay: null as never };
    expect(await tools.reportDone.available!(workerCaller)).toBe(true);
    expect(await tools.heartbeat.available!(workerCaller)).toBe(true);
    expect(await tools.reportDone.available!({ bot: scout, agentId: "elsewhere", host, relay: null as never })).toBe(false);

    const reported = JSON.parse(await tools.reportDone.run({
      task_id: created.taskId,
      dispatch_id: dispatched.dispatchId,
      outcome: "succeeded",
      summary: "Wrote the tests.",
      files: ["tests/a.test.ts"],
      evidence: [{ kind: "test", text: "vitest run tests/a.test.ts: 3 passed" }],
    }, workerCaller)) as { taskStatus: string; duplicate: boolean; deliveryId: string };
    expect(reported.duplicate).toBe(false);
    expect(reported.taskStatus).toBe("completed");

    const task = (await storeMod.taskStore().get(created.taskId))!;
    expect(task.status).toBe("completed");
    expect(task.result?.files).toEqual(["tests/a.test.ts"]);
    const inbox = await storeMod.taskStore().listInbox({});
    expect(inbox.some((delivery) => delivery.dispatchId === dispatched.dispatchId && delivery.kind === "worker_done")).toBe(true);
  });

  it("returns the existing task for a repeated request_key", async () => {
    const { scout, host } = setup();
    const caller = { bot: scout, agentId: "requester-dup", host, relay: null as never };
    const input = { objective: "Same objective", target_bot: "Worker", request_key: "dup-key" };
    const first = JSON.parse(await tools.createTask.run(input, caller)) as { taskId: string };
    const second = JSON.parse(await tools.createTask.run(input, caller)) as { taskId: string };
    expect(second.taskId).toBe(first.taskId);
  });

  it("refuses a report from a chat that is not the dispatched worker", async () => {
    const { scout, worker, host } = setup();
    const { created, dispatched } = await createDispatched(host, scout, "not-worker");
    await expect(tools.reportDone.run({
      task_id: created.taskId,
      dispatch_id: dispatched.dispatchId,
      outcome: "succeeded",
      summary: "Trust me.",
    }, { bot: worker, agentId: "some-other-chat", host, relay: null as never })).rejects.toThrow(/dispatched to|target bot/);
  });

  it("settles a dispatched attempt when the agent goes idle without a report", async () => {
    const { scout, worker, host, emit } = setup();
    const { created, dispatched } = await createDispatched(host, scout, "fallback");
    const stop = runtimeMod.startTaskRuntime(host);
    try {
      await emit({ kind: "upsert", agent: { id: dispatched.agentId, status: "idle", lastError: null, archivedAt: null } });
    } finally {
      stop();
    }
    const task = (await storeMod.taskStore().get(created.taskId))!;
    expect(task.status).toBe("completed");
    expect(task.attempts.find((attempt) => attempt.dispatchId === dispatched.dispatchId)?.state).toBe("succeeded");
    const raw = JSON.parse(await readFile(join(home, "plugin-data", "paseo-bots", "tasks.json"), "utf8")) as { receipts: { dispatchId: string; reported: boolean }[] };
    expect(raw.receipts.find((receipt) => receipt.dispatchId === dispatched.dispatchId)?.reported).toBe(false);
    void worker;
  });

  it("ignores a stale dispatch receipt", async () => {
    const { scout, worker, host } = setup();
    const { created, dispatched } = await createDispatched(host, scout, "stale");
    await storeMod.taskStore().settleFromAgent({ dispatchId: dispatched.dispatchId, state: "failed", summary: "First attempt failed." });
    expect((await storeMod.taskStore().get(created.taskId))!.status).toBe("ready");

    const caller = { bot: scout, agentId: "requester-stale", host, relay: null as never };
    const retried = JSON.parse(await tools.dispatchTaskTool.run({ task_id: created.taskId, retry_of: dispatched.dispatchId }, caller)) as { dispatchId: string; agentId: string };
    expect(retried.dispatchId).not.toBe(dispatched.dispatchId);

    const stale = JSON.parse(await tools.reportDone.run({
      task_id: created.taskId,
      dispatch_id: dispatched.dispatchId,
      outcome: "succeeded",
      summary: "Old worker finished late.",
    }, { bot: worker, agentId: dispatched.agentId, host, relay: null as never })) as { duplicate: boolean; taskStatus: string };
    expect(stale.duplicate).toBe(true);
    expect(stale.taskStatus).toBe("dispatched");
    const task = (await storeMod.taskStore().get(created.taskId))!;
    expect(task.activeDispatchId).toBe(retried.dispatchId);
    expect(task.status).toBe("dispatched");
  });

  it("opens a gate card and parks the task in waiting-gate", async () => {
    const { scout, worker, host } = setup();
    const { created, dispatched } = await createDispatched(host, scout, "gate");
    const result = JSON.parse(await tools.gateCreate.run({
      task_id: created.taskId,
      dispatch_id: dispatched.dispatchId,
      question: "Deploy to production now?",
      options: ["Yes", "No"],
    }, { bot: worker, agentId: dispatched.agentId, host, relay: null as never })) as { gateId: string; interactionId: string; status: string };
    expect(result.gateId).toMatch(/^g-[a-z0-9]{12}$/);
    expect(result.interactionId).toMatch(/^i-[a-f0-9]{24}$/);
    expect(result.status).toBe("waiting-gate");
    const task = (await storeMod.taskStore().get(created.taskId))!;
    expect(task.status).toBe("waiting-gate");
    expect(task.gates).toHaveLength(1);
    expect(task.gates[0]!.interactionId).toBe(result.interactionId);
  });

  it("resolves a task gate when its card is answered", async () => {
    const { scout, worker, host, chats, sends } = setup();
    const { caller, created, dispatched } = await createDispatched(host, scout, "gate-answer");
    const gate = JSON.parse(await tools.gateCreate.run({
      task_id: created.taskId,
      dispatch_id: dispatched.dispatchId,
      question: "Deploy now?",
      options: ["Yes", "No"],
    }, { bot: worker, agentId: dispatched.agentId, host, relay: null as never })) as { interactionId: string };

    chats[dispatched.agentId] = { status: "idle", labels: { "paseo-bots.bot": "worker" } };
    const { interactions: store } = await import("../server/interactions");
    const before = sends.length;
    const card = await store.respond(gate.interactionId, dispatched.agentId, { action: "submit", values: {}, selected: ["option-1"], text: "" }, host);
    expect(card.status).toBe("answered");
    // The old worker attempt is abandoned: the answer must not wake it.
    expect(sends.length).toBe(before);

    const task = (await storeMod.taskStore().get(created.taskId))!;
    expect(task.status).toBe("ready");
    expect(task.gates[0]!.status).toBe("resolved");
    expect(task.gates[0]!.resolution?.value).toBe("Yes");
    expect(task.gates[0]!.resolution?.by).toBe("user");

    // The next attempt starts fresh, but must receive the decision.
    await tools.dispatchTaskTool.run({ task_id: created.taskId }, caller);
    const prompt = started.at(-1)!.prompt;
    expect(prompt).toContain("Decisions already made");
    expect(prompt).toContain("Deploy now?");
    expect(prompt).toContain("Yes");
  });

  it("resolves a gate dismissed from its card", async () => {
    const { scout, worker, host, chats, sends } = setup();
    const { created, dispatched } = await createDispatched(host, scout, "gate-dismiss");
    const gate = JSON.parse(await tools.gateCreate.run({
      task_id: created.taskId,
      dispatch_id: dispatched.dispatchId,
      question: "Delete the old branch?",
    }, { bot: worker, agentId: dispatched.agentId, host, relay: null as never })) as { interactionId: string };

    chats[dispatched.agentId] = { status: "idle", labels: { "paseo-bots.bot": "worker" } };
    const { interactions: store } = await import("../server/interactions");
    const before = sends.length;
    const card = await store.respond(gate.interactionId, dispatched.agentId, { action: "dismiss", values: {}, selected: [], text: "" }, host);
    expect(card.status).toBe("dismissed");
    expect(sends.length).toBe(before);

    const task = (await storeMod.taskStore().get(created.taskId))!;
    expect(task.status).toBe("ready");
    expect(task.gates[0]!.status).toBe("resolved");
    expect(task.gates[0]!.resolution?.value).toBe("dismissed");
  });

  it("leaves tasks alone when an ordinary card is answered", async () => {
    const { host, chats, sends } = setup();
    const before = (await storeMod.taskStore().list()).map((task) => `${task.taskId}:${task.status}`).join(",");
    chats["plain-card"] = { status: "idle", labels: { "paseo-bots.bot": "worker" } };
    const { interactions: store } = await import("../server/interactions");
    const card = await store.create({
      botId: "worker",
      agentId: "plain-card",
      spec: { kind: "confirm", title: "Say hello", description: "", preview: "", actions: [{ id: "ok", label: "OK", primary: true }] },
    }, host.requirePaseo());
    await store.respond(card.id, "plain-card", { action: "ok", values: {}, selected: [], text: "" }, host);
    expect(sends.filter((id) => id === "plain-card")).toHaveLength(1);
    expect((await storeMod.taskStore().list()).map((task) => `${task.taskId}:${task.status}`).join(",")).toBe(before);
    expect((await storeMod.taskStore().list()).every((task) => task.gates.every((gate) => gate.interactionId !== card.id))).toBe(true);
  });

  it("keeps ask_bot without a task_id on its old path", async () => {
    const { scout, host } = setup();
    const before = started.length;
    const reply = await botTools.askBot.run({ bot: "Worker", message: "Quick status check", wait: false }, { bot: scout, agentId: "requester-old-ask", host, relay: null as never });
    expect(reply.startsWith("Asked Worker in chat ")).toBe(true);
    expect(started.length).toBe(before + 1);
    const tasks = await storeMod.taskStore().list();
    expect(tasks.some((task) => task.objective === "Quick status check")).toBe(false);
  });

  it("accepts a finished task with evidence and repeats idempotently", async () => {
    const { scout, worker, host } = setup();
    const caller = { bot: scout, agentId: "requester-accept", host, relay: null as never };
    const workerCaller = { bot: worker, agentId: "", host, relay: null as never };

    // A receipt with no evidence cannot be accepted on its own.
    const empty = await createDispatched(host, scout, "accept-empty");
    await tools.reportDone.run({
      task_id: empty.created.taskId,
      dispatch_id: empty.dispatched.dispatchId,
      outcome: "succeeded",
      summary: "Done, but with no checkable output.",
    }, { ...workerCaller, agentId: empty.dispatched.agentId });
    await expect(tools.acceptTask.run({ task_id: empty.created.taskId, evidence: [] }, caller)).rejects.toThrow();

    // A receipt's own evidence is enough; passing no extra evidence is allowed.
    const { created, dispatched } = await createDispatched(host, scout, "accept");
    await tools.reportDone.run({
      task_id: created.taskId,
      dispatch_id: dispatched.dispatchId,
      outcome: "succeeded",
      summary: "Done.",
      evidence: [{ kind: "test", text: "vitest: passed" }],
    }, { ...workerCaller, agentId: dispatched.agentId });

    const first = JSON.parse(await tools.acceptTask.run({
      task_id: created.taskId,
      evidence: [],
      note: "Checked the receipt.",
    }, caller)) as { task: { taskId: string }; acceptance: unknown };
    expect(first.task.taskId).toBe(created.taskId);
    const second = JSON.parse(await tools.acceptTask.run({
      task_id: created.taskId,
      evidence: [],
      note: "Checked the receipt.",
    }, caller)) as { acceptance: unknown };
    expect(second.acceptance).toEqual(first.acceptance);
  });

  it("rejects a block reason longer than the schema allows", () => {
    const taskId = "t-0123456789ab";
    expect(tools.blockTask.input.safeParse({ task_id: taskId, reason: "x".repeat(2000) }).success).toBe(true);
    expect(tools.blockTask.input.safeParse({ task_id: taskId, reason: "x".repeat(2001) }).success).toBe(false);
    expect(tools.acceptTask.input.safeParse({ task_id: taskId, note: "x".repeat(2000) }).success).toBe(true);
    expect(tools.acceptTask.input.safeParse({ task_id: taskId, note: "x".repeat(2001) }).success).toBe(false);
  });

  it("blocks and unblocks a task", async () => {
    const { scout, host } = setup();
    const caller = { bot: scout, agentId: "requester-block", host, relay: null as never };
    const created = JSON.parse(await tools.createTask.run({ objective: "Wait for credentials", target_bot: "Worker", request_key: "block-key" }, caller)) as { taskId: string };
    const blocked = JSON.parse(await tools.blockTask.run({ task_id: created.taskId, reason: "Needs a token only the user can issue." }, caller)) as { task: { status: string } };
    expect(blocked.task.status).toBe("blocked");
    expect((await storeMod.taskStore().get(created.taskId))!.status).toBe("blocked");
    const unblocked = JSON.parse(await tools.unblockTask.run({ task_id: created.taskId }, caller)) as { task: { status: string } };
    expect(unblocked.task.status).toBe("ready");
    expect((await storeMod.taskStore().get(created.taskId))!.status).toBe("ready");
  });

  it("hides ask_bot and authoring tools from a dispatched or delegated worker", async () => {
    const scout = makeBot({ id: "scout", name: "Scout" });
    const worker = makeBot({ id: "worker", name: "Worker" });
    const host = fakeHost([scout, worker]);
    host.attach(fakePaseo({
      "worker-chat": { status: "running", labels: { "paseo-bots.bot": "worker", [TASK_WORKER_LABEL]: "t-0123456789ab" } },
      "asked-chat": { status: "running", labels: { "paseo-bots.bot": "worker", "paseo-bots.asked-by": "scout" } },
    }).paseo);
    const workerCaller = { bot: worker, agentId: "worker-chat", host, relay: null as never };
    expect(await botTools.askBot.available!(workerCaller)).toBe(false);
    expect(await tools.createTask.available!(workerCaller)).toBe(false);
    expect(await tools.dispatchTaskTool.available!(workerCaller)).toBe(false);
    expect(await tools.blockTask.available!(workerCaller)).toBe(false);
    expect(await tools.inboxList.available!(workerCaller)).toBe(false);
    expect(await tools.inboxAck.available!(workerCaller)).toBe(false);
    // Read tools stay available so a worker can inspect its own task.
    expect(await tools.listTasks.available!(workerCaller)).toBe(true);
    expect(await tools.getTask.available!(workerCaller)).toBe(true);
    // A delegated chat is just as unable to start new work as a task worker.
    const askedCaller = { bot: worker, agentId: "asked-chat", host, relay: null as never };
    expect(await botTools.askBot.available!(askedCaller)).toBe(false);
    expect(await tools.createTask.available!(askedCaller)).toBe(false);
    // With the feature off, the worker label no longer hides ask_bot.
    const previous = process.env.PASEO_BOTS_TASKS;
    delete process.env.PASEO_BOTS_TASKS;
    try {
      expect(await botTools.askBot.available!(workerCaller)).toBe(true);
    } finally {
      process.env.PASEO_BOTS_TASKS = previous;
    }
  });

  it("hides every task tool when the feature flag is off or the bot cannot contact others", async () => {
    const { scout, host } = setup();
    const caller = { bot: scout, agentId: "availability", host, relay: null as never };
    const previous = process.env.PASEO_BOTS_TASKS;
    delete process.env.PASEO_BOTS_TASKS;
    try {
      for (const tool of tools.TASK_TOOLS) expect(await tool.available!(caller)).toBe(false);
    } finally {
      process.env.PASEO_BOTS_TASKS = previous;
    }
    const off = { bot: makeBot({ id: "scout", name: "Scout", contactBots: "off" }), agentId: "off", host, relay: null as never };
    expect(await tools.createTask.available!(off)).toBe(false);
    expect(await tools.dispatchTaskTool.available!(off)).toBe(false);
    expect(await tools.gateCreate.available!(off)).toBe(false);
    expect(await tools.listTasks.available!(off)).toBe(true);
  });
});
