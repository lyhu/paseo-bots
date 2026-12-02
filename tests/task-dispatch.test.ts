import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BOT_LABEL } from "../shared/bot";
import { ASKED_BY_LABEL, ASKED_IN_LABEL, ASK_NOTIFY_LABEL } from "../shared/handoff";
import { TASK_WORKER_LABEL } from "../shared/tasks";
import { fakeHost, makeBot } from "./helpers";

// The dispatch orchestration owns the prompt, the labels and the
// absent/unknown outcomes. startChat is mocked so the test controls only
// whether it throws; the host's refresh() probe decides absent versus unknown.

const shared = vi.hoisted(() => ({
  startChat: vi.fn(),
  launches: [] as { agentId: string; prompt: string; labels: Record<string, string>; title: string }[],
}));

vi.mock("../server/chats", () => ({ startChat: shared.startChat }));

interface FakePaseoOptions {
  /** What agents.ref(agentId).refresh() resolves with; throw to be unreachable. */
  refresh?: (agentId: string) => Promise<unknown>;
}

function fakePaseo(options: FakePaseoOptions = {}) {
  const refreshed: string[] = [];
  const paseo = {
    agents: {
      ref: (agentId: string) => ({
        refresh: async () => {
          refreshed.push(agentId);
          if (options.refresh) return options.refresh(agentId);
          return { agent: { id: agentId, status: "running", labels: {}, title: null, pendingPermissions: [], lastError: null, archivedAt: null, metadata: {} } };
        },
      }),
    },
  } as never;
  return { paseo, refreshed };
}

const bot = { kind: "bot" as const, botId: "scout", agentId: "requester-1" };
const previousHome = process.env.PASEO_HOME;
const previousTasks = process.env.PASEO_BOTS_TASKS;

describe("task dispatch orchestration", () => {
  let home: string;
  let dispatchMod: typeof import("../server/task-dispatch");
  let storeMod: typeof import("../server/tasks");

  beforeAll(async () => {
    const temporary = process.env.HS_TEMP || join(homedir(), "Temp");
    home = await mkdtemp(join(temporary, "paseo-bots-task-dispatch-"));
    process.env.PASEO_HOME = home;
    process.env.PASEO_BOTS_TASKS = "1";
    dispatchMod = await import("../server/task-dispatch");
    storeMod = await import("../server/tasks");
  });

  afterAll(async () => {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    if (previousTasks === undefined) delete process.env.PASEO_BOTS_TASKS;
    else process.env.PASEO_BOTS_TASKS = previousTasks;
    await rm(home, { recursive: true, force: true });
  });

  beforeEach(() => {
    shared.launches.length = 0;
    shared.startChat.mockReset();
    shared.startChat.mockImplementation(async (_host: unknown, _relay: unknown, _target: unknown, input: { agentId: string; prompt: string; labels: Record<string, string>; title: string }) => {
      shared.launches.push({ agentId: input.agentId, prompt: input.prompt, labels: input.labels, title: input.title });
      return input.agentId;
    });
  });

  function setup(options: FakePaseoOptions = {}) {
    const scout = makeBot({ id: "scout", name: "Scout" });
    const worker = makeBot({ id: "worker", name: "Worker" });
    const host = fakeHost([scout, worker]);
    const fake = fakePaseo(options);
    host.attach(fake.paseo);
    const caller = { bot: scout, agentId: "requester-1", host, relay: null as never };
    return { scout, worker, host, caller, refreshed: fake.refreshed };
  }

  async function newTask(patch: { maxAttempts?: number } = {}) {
    return storeMod.taskStore().create({ objective: "Ship the release", targetBotId: "worker", requester: bot, ...patch });
  }

  it("starts a worker chat with the bot, worker, asked-by, asked-in and notify labels, then marks the attempt running", async () => {
    const { caller } = setup();
    const task = await newTask();

    const result = JSON.parse(await dispatchMod.dispatchTask(caller, task.taskId)) as {
      taskId: string; dispatchId: string; agentId: string; status: string; message: string;
    };
    expect(result).toMatchObject({ taskId: task.taskId, status: "dispatched" });
    expect(result.dispatchId).toMatch(/^d-[a-z0-9]{12}$/);
    expect(result.message).toContain(result.agentId);

    expect(shared.launches).toHaveLength(1);
    const launch = shared.launches[0]!;
    expect(launch.agentId).toBe(result.agentId);
    expect(launch.labels).toMatchObject({
      [BOT_LABEL]: "worker",
      [TASK_WORKER_LABEL]: task.taskId,
      [ASKED_BY_LABEL]: "scout",
      [ASKED_IN_LABEL]: "requester-1",
      [ASK_NOTIFY_LABEL]: "true",
    });
    expect(launch.prompt).toContain(task.taskId);
    expect(launch.prompt).toContain(result.dispatchId);

    // Success calls markRunning: the attempt is live, not merely dispatched.
    const saved = (await storeMod.taskStore().get(task.taskId))!;
    expect(saved.status).toBe("dispatched");
    expect(saved.activeDispatchId).toBe(result.dispatchId);
    expect(saved.attempts.find((attempt) => attempt.dispatchId === result.dispatchId)?.state).toBe("running");
  });

  it("reports a not-dispatched task with the existing JSON fields and starts no chat", async () => {
    const { caller } = setup();
    // A ready task whose only attempt was abandoned by a gate has no attempts
    // left, so the store auto-fails it and returns it from dispatch().
    const task = await newTask({ maxAttempts: 1 });
    await storeMod.taskStore().dispatch({ taskId: task.taskId, agentId: "prior-worker" });
    const { gate } = await storeMod.taskStore().createGate({ taskId: task.taskId, question: "Continue?", interactionId: "int-not-dispatched" });
    await storeMod.taskStore().resolveGate({ gateId: gate.gateId, value: "yes" });

    const result = JSON.parse(await dispatchMod.dispatchTask(caller, task.taskId)) as {
      taskId: string; dispatchId: string; agentId: string; status: string; message: string;
    };
    expect(result.taskId).toBe(task.taskId);
    expect(result.status).toBe("failed");
    expect(result.agentId).toBe("");
    expect(result.message).toContain("did not dispatch");
    expect(result.message).toContain("failed");
    expect(shared.launches).toHaveLength(0);

    const saved = (await storeMod.taskStore().get(task.taskId))!;
    expect(saved.status).toBe("failed");
    // The reported dispatch id is the exhausted attempt the store returned.
    expect(result.dispatchId).toBe(saved.attempts[0]!.dispatchId);
    expect(await storeMod.taskStore().listInbox({ kinds: ["escalation"] })).not.toHaveLength(0);
  });

  it("closes the attempt and rethrows the original error when the chat is confirmed absent", async () => {
    const boom = new Error("connect failed");
    const { host, refreshed } = setup({ refresh: async () => null });
    const task = await newTask();
    shared.startChat.mockRejectedValueOnce(boom);

    await expect(dispatchMod.dispatchTaskToBot(host, null as never, task.taskId)).rejects.toBe(boom);
    expect(refreshed).toHaveLength(1);

    const saved = (await storeMod.taskStore().get(task.taskId))!;
    expect(saved.status).toBe("ready");
    expect(saved.activeDispatchId).toBeNull();
    expect(saved.attempts[0]!.state).toBe("abandoned");
  });

  it("throws the unknown message when the refresh probe is unreachable", async () => {
    const { host } = setup({ refresh: async () => { throw new Error("host unreachable"); } });
    const task = await newTask();
    shared.startChat.mockRejectedValueOnce(new Error("create timed out"));

    await expect(dispatchMod.dispatchTaskToBot(host, null as never, task.taskId)).rejects.toThrow(/could not be confirmed/);

    const saved = (await storeMod.taskStore().get(task.taskId))!;
    // An unreachable probe cannot rule the chat in or out, so the attempt stays live.
    expect(saved.status).toBe("dispatched");
    expect(saved.attempts[0]!.state).toBe("dispatched");
  });

  it("reports unknown and marks the attempt running when the probe finds the chat", async () => {
    const { host, refreshed } = setup({ refresh: async (agentId) => ({ agent: { id: agentId, status: "running" } }) });
    const task = await newTask();
    shared.startChat.mockRejectedValueOnce(new Error("create timed out"));

    await expect(dispatchMod.dispatchTaskToBot(host, null as never, task.taskId)).rejects.toThrow(/exists but starting it could not be confirmed/);
    expect(refreshed).toHaveLength(1);

    const saved = (await storeMod.taskStore().get(task.taskId))!;
    expect(saved.status).toBe("dispatched");
    expect(saved.activeDispatchId).toBe(saved.attempts[0]!.dispatchId);
    expect(saved.attempts[0]!.state).toBe("running");
  });
});
