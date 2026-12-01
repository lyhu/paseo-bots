import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Routine } from "../shared/bot";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import { fakeHost, makeBot } from "./helpers";

const local = (day: number, hour: number) => new Date(2026, 8, day, hour);

function routine(patch: Partial<Routine> = {}): Routine {
  return { id: "rt-d", name: "Orders", prompt: "Check orders.", enabled: true, schedule: { kind: "webhook" }, resultsChatId: null, createdAt: local(1, 0).toISOString(), ...patch };
}

interface Append { agentId: string; item: { id: string; kind: string; data: { status: string; output: string | null; outputPending?: boolean } } }

function agentApi(appended: Append[], append: (item: never) => Promise<void> = async (item) => void appended.push({ agentId: "results-chat", item: item as never })) {
  return {
    agents: {
      ref: (agentId: string) => ({
        refresh: async () => ({ agent: { status: "idle", archivedAt: null } }),
        timeline: { append: async (item: never) => { await append(item); } },
      }),
    },
  };
}

describe("routine result delivery", () => {
  let home: string;
  beforeAll(async () => {
    const temporary = process.env.HS_TEMP || join(homedir(), "Temp");
    home = await mkdtemp(join(temporary, "paseo-bots-delivery-"));
    process.env.PASEO_HOME = home;
  });
  afterAll(async () => {
    delete process.env.PASEO_HOME;
    await rm(home, { recursive: true, force: true });
  });

  it("keeps the run's real outcome when its reply can't be read", async () => {
    const { turnEnded } = await import("../server/activity");
    const { MemoryJournal } = await import("../server/journal");
    const host = fakeHost([makeBot({ id: "bot-n", routines: [routine({ id: "rt-n" })] })]);
    host.chatOf = async () => ({ botId: "bot-n", title: "Nightly", routineId: "rt-n", labels: {} });
    host.attach({
      agents: {
        ref: () => ({
          timeline: {
            refetch: async () => { throw new Error("timeline unavailable"); },
            append: async () => {},
          },
        }),
      },
    } as never);
    const finished: { outcome: PluginTurnOutcome; reply: string | null }[] = [];
    const scheduler = { finished: async (_routineId: string, _agentId: string, outcome: PluginTurnOutcome, reply: string | null) => { finished.push({ outcome, reply }); } };
    const agent = { id: "chat-n", workspaceId: null, parentAgentId: null, provider: "claude", cwd: "/", title: null };
    await turnEnded(host, new MemoryJournal(), scheduler, { agent, turnId: "t1", outcome: { kind: "completed" }, timeline: [] });
    // The summary is owed (null), not an invented empty answer or a failure.
    expect(finished).toEqual([{ outcome: { kind: "completed" }, reply: null }]);
  });

  it("records the run before the journal and log, so their failure cannot swallow it", async () => {
    const { turnEnded } = await import("../server/activity");
    const host = fakeHost([makeBot({ id: "bot-j", routines: [routine({ id: "rt-j" })] })]);
    host.chatOf = async () => ({ botId: "bot-j", title: "Nightly", routineId: "rt-j", labels: {} });
    host.attach({
      agents: {
        ref: () => ({
          timeline: {
            refetch: async () => ({ entries: [{ item: { type: "assistant_message", text: "Done." } }] }),
            append: async () => {},
          },
        }),
      },
    } as never);
    const order: string[] = [];
    const journal = { end: async () => { order.push("journal"); throw new Error("journal full"); } } as never;
    const scheduler = { finished: async () => { order.push("finished"); } };
    const agent = { id: "chat-j", workspaceId: null, parentAgentId: null, provider: "claude", cwd: "/", title: null };
    await turnEnded(host, journal, scheduler, { agent, turnId: "t1", outcome: { kind: "completed" }, timeline: [] });
    expect(order).toEqual(["finished", "journal"]);
  });

  it("retries a terminal card after a restart without running the routine again", async () => {
    const { Relay } = await import("../server/relay");
    const { RoutineScheduler } = await import("../server/scheduler");
    const host = fakeHost([makeBot({ id: "bot-r", routines: [routine({ id: "rt-r", resultsChatId: "results-chat" })] })]);
    const appended: Append[] = [];
    let failOnce = false;
    host.attach(agentApi(appended, async (item) => {
      if (failOnce) { failOnce = false; throw new Error("timeline write lost"); }
      appended.push({ agentId: "results-chat", item: item as never });
    }) as never);
    const scheduler = new RoutineScheduler(host, new Relay(host, []), { autoStart: false });
    let launched = 0;
    (scheduler as unknown as { newChat: (...args: unknown[]) => Promise<string> }).newChat = async () => `run-chat-${++launched}`;
    const { run } = await scheduler.runNow("bot-r", "rt-r");
    // The live "running" card was written; the final one will fail once.
    expect(appended.at(-1)!.item.data.status).toBe("running");
    failOnce = true;
    await scheduler.finished("rt-r", "run-chat-1", { kind: "completed" }, "Shipped orders.");
    const saved = (await scheduler.status()).routines["rt-r"]!.runs.find((entry) => entry.id === run.id)!;
    expect(saved).toMatchObject({ status: "succeeded", output: "Shipped orders.", delivery: { state: "pending", attempts: 1 } });

    // A new process: the same data folder, a fresh scheduler and a working chat.
    let reruns = 0;
    (scheduler as unknown as { newChat: (...args: unknown[]) => Promise<string> }).newChat = async () => `rerun-${++reruns}`;
    const restarted = new RoutineScheduler(host, new Relay(host, []), { autoStart: false });
    void restarted;
    const delivered: Append[] = [];
    host.attach(agentApi(delivered) as never);
    await (restarted as unknown as { resume(): Promise<void> }).resume();

    expect(reruns).toBe(0);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.item).toMatchObject({ id: run.id, data: { status: "succeeded", output: "Shipped orders." } });
    const converged = (await restarted.status()).routines["rt-r"]!.runs.find((entry) => entry.id === run.id)!;
    expect(converged.delivery).toMatchObject({ state: "delivered", lastError: null });
    // A second resume has nothing left to send.
    await (restarted as unknown as { resume(): Promise<void> }).resume();
    expect(delivered).toHaveLength(1);
  });

  it("keeps an owed card through history trimming", async () => {
    const { Relay } = await import("../server/relay");
    const { RoutineScheduler } = await import("../server/scheduler");
    const host = fakeHost([makeBot({ id: "bot-t", routines: [routine({ id: "rt-t", resultsChatId: "results-chat" })] })]);
    const appended: Append[] = [];
    host.attach(agentApi(appended) as never);
    const scheduler = new RoutineScheduler(host, new Relay(host, []), { autoStart: false });
    let count = 0;
    (scheduler as unknown as { newChat: (...args: unknown[]) => Promise<string> }).newChat = async () => `chat-${++count}`;
    const first = await scheduler.runNow("bot-t", "rt-t");
    let failing = true;
    host.attach(agentApi(appended, async () => { if (failing) throw new Error("down"); }) as never);
    await scheduler.finished("rt-t", "chat-1", { kind: "completed" }, "owes a card");
    failing = false;
    // 40 more runs, each busy-skipped, would previously evict the owed run.
    for (let index = 0; index < 40; index++) await scheduler.runNow("bot-t", "rt-t");
    const runs = (await scheduler.status()).routines["rt-t"]!.runs;
    const owed = runs.find((entry) => entry.id === first.run.id)!;
    expect(owed?.delivery?.state).toBe("pending");
    expect(runs.some((entry) => entry.id === first.run.id && entry.delivery?.state === "pending")).toBe(true);
  });
});
