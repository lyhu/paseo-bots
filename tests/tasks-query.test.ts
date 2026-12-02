import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Attempt, Gate, Task } from "../shared/tasks";
import { Tasks } from "../server/tasks";

// These queries map a chat or an interaction card back to its task. They are
// read-only, so the fixtures seed the files directly and let the store parse
// them, the same way the store tests do.

let dir: string;
let tasksFile: string;
let inboxFile: string;

beforeEach(async () => {
  const temporary = process.env.HS_TEMP || join(homedir(), "Temp");
  await mkdir(temporary, { recursive: true });
  dir = await mkdtemp(join(temporary, "paseo-bots-tasks-query-"));
  tasksFile = join(dir, "tasks.json");
  inboxFile = join(dir, "inbox.json");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const bot = { kind: "bot" as const, botId: "boss", agentId: "agent-boss" };
const AT = "2026-01-01T00:00:00.000Z";

function taskId(index: number): string {
  return `t-${String(index).padStart(12, "0")}`;
}

function dispatchId(index: number): string {
  return `d-${String(index).padStart(12, "0")}`;
}

function gateId(index: number): string {
  return `g-${String(index).padStart(12, "0")}`;
}

function attemptRecord(taskIndex: number, attemptIndex: number, patch: Partial<Attempt> = {}): Attempt {
  return {
    dispatchId: dispatchId(attemptIndex),
    taskId: taskId(taskIndex),
    index: 1,
    agentId: "agent-worker",
    placement: { kind: "bot-home" },
    state: "running",
    retryOf: null,
    startedAt: AT,
    settledAt: null,
    heartbeatAt: null,
    ...patch,
  };
}

function gateRecord(taskIndex: number, index: number, patch: Partial<Gate> = {}): Gate {
  return {
    gateId: gateId(index),
    taskId: taskId(taskIndex),
    question: `Question ${index}?`,
    options: [],
    status: "pending",
    interactionId: `int-${index}`,
    chatId: null,
    resolution: null,
    createdAt: AT,
    ...patch,
  };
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
    status: "dispatched",
    blockedReason: null,
    result: null,
    acceptance: null,
    activeDispatchId: null,
    attempts: [],
    gates: [],
    createdAt: AT,
    // A stable, index-ordered timestamp so "newest" is never a tie.
    updatedAt: new Date(Date.parse(AT) + index * 1_000).toISOString(),
    ...patch,
  };
}

async function seed(tasks: unknown[]): Promise<void> {
  await writeFile(tasksFile, JSON.stringify({ version: 1, tasks, receipts: [] }), "utf8");
  await writeFile(inboxFile, JSON.stringify({ version: 1, deliveries: [] }), "utf8");
}

function store(): Tasks {
  return new Tasks(tasksFile, inboxFile);
}

describe("taskForAgent", () => {
  it("finds the task whose attempt belongs to the agent", async () => {
    await seed([
      taskRecord(1, { attempts: [attemptRecord(1, 101, { agentId: "agent-a" })] }),
      taskRecord(2, { attempts: [attemptRecord(2, 102, { agentId: "agent-b" })] }),
    ]);
    const task = await store().taskForAgent("agent-a");
    expect(task?.taskId).toBe(taskId(1));
    expect(task?.attempts[0]!.agentId).toBe("agent-a");
  });

  it("prefers the most recently updated task when several match", async () => {
    await seed([
      taskRecord(1, { attempts: [attemptRecord(1, 101, { agentId: "shared" })] }),
      taskRecord(3, { attempts: [attemptRecord(3, 103, { agentId: "shared" })] }),
      taskRecord(2, { attempts: [attemptRecord(2, 102, { agentId: "shared" })] }),
    ]);
    const task = await store().taskForAgent("shared");
    expect(task?.taskId).toBe(taskId(3));
  });

  it("returns null for an agent that never ran a task", async () => {
    await seed([taskRecord(1, { attempts: [attemptRecord(1, 101, { agentId: "agent-a" })] })]);
    expect(await store().taskForAgent("nobody")).toBeNull();
  });
});

describe("activeAttemptForAgent", () => {
  it("returns the live attempt and its task", async () => {
    await seed([taskRecord(1, { attempts: [attemptRecord(1, 101, { agentId: "live", state: "running" })] })]);
    const found = await store().activeAttemptForAgent("live");
    expect(found).not.toBeNull();
    expect(found!.task.taskId).toBe(taskId(1));
    expect(found!.attempt).toMatchObject({ dispatchId: dispatchId(101), taskId: taskId(1), state: "running" });
  });

  it("treats a dispatched attempt as live too", async () => {
    await seed([taskRecord(1, { attempts: [attemptRecord(1, 101, { agentId: "live", state: "dispatched" })] })]);
    expect((await store().activeAttemptForAgent("live"))?.attempt.state).toBe("dispatched");
  });

  it("ignores abandoned, completed, failed and timed-out attempts", async () => {
    await seed([
      taskRecord(1, { status: "cancelled", attempts: [attemptRecord(1, 101, { agentId: "back", state: "abandoned" })] }),
      taskRecord(2, { status: "completed", attempts: [attemptRecord(2, 102, { agentId: "done", state: "succeeded" })] }),
      taskRecord(3, { status: "ready", attempts: [attemptRecord(3, 103, { agentId: "failed", state: "failed" })] }),
      taskRecord(4, { status: "ready", attempts: [attemptRecord(4, 104, { agentId: "slow", state: "timed-out" })] }),
    ]);
    const tasks = store();
    for (const agentId of ["back", "done", "failed", "slow"]) {
      expect(await tasks.activeAttemptForAgent(agentId)).toBeNull();
    }
  });

  it("returns null for an agent that never ran a task", async () => {
    await seed([taskRecord(1, { attempts: [attemptRecord(1, 101, { agentId: "live" })] })]);
    expect(await store().activeAttemptForAgent("nobody")).toBeNull();
  });
});

describe("taskForInteraction", () => {
  it("finds the task and gate that hold the interaction id", async () => {
    await seed([
      taskRecord(1, { gates: [gateRecord(1, 1, { interactionId: "int-other" })] }),
      taskRecord(2, { attempts: [attemptRecord(2, 102)], gates: [gateRecord(2, 2, { interactionId: "int-target" })] }),
    ]);
    const found = await store().taskForInteraction("int-target");
    expect(found).not.toBeNull();
    expect(found!.task.taskId).toBe(taskId(2));
    expect(found!.gate).toMatchObject({ gateId: gateId(2), taskId: taskId(2), interactionId: "int-target" });
  });

  it("still returns a gate that is already resolved", async () => {
    await seed([taskRecord(1, {
      status: "ready",
      gates: [gateRecord(1, 1, {
        interactionId: "int-resolved",
        status: "resolved",
        resolution: { value: "yes", note: null, by: "user", at: AT },
      })],
    })]);
    const found = await store().taskForInteraction("int-resolved");
    expect(found?.task.taskId).toBe(taskId(1));
    expect(found?.gate.status).toBe("resolved");
    expect(found?.gate.resolution?.value).toBe("yes");
  });

  it("returns null for an unrelated interaction id", async () => {
    await seed([taskRecord(1, { gates: [gateRecord(1, 1)] })]);
    expect(await store().taskForInteraction("int-missing")).toBeNull();
  });
});
