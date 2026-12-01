import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startChatSubscription, botIdOfAgent, type ChatSubscriptionChange } from "../client/chat-subscription";

// The daemon only pushes agent updates to registered sessions, so these tests
// cover the failure the user sees: a list that silently stops updating.

function harness(options: { failures?: number; retryMinMs?: number; retryMaxMs?: number; fallbackMs?: number } = {}) {
  const refreshes: string[] = [];
  const listeners: ((change: ChatSubscriptionChange) => void)[] = [];
  let releases = 0;
  let registerCalls = 0;
  let failures = options.failures ?? 0;
  const registerTimes: number[] = [];
  const start = Date.now();

  const stop = startChatSubscription({
    localHost: "local",
    register: async () => {
      registerCalls += 1;
      registerTimes.push(Date.now() - start);
      if (failures > 0) {
        failures -= 1;
        throw new Error("daemon offline");
      }
      return { subscription: { release: async () => { releases += 1; } } };
    },
    subscribe: (handler) => {
      listeners.push(handler);
      return () => { listeners.length = 0; };
    },
    refreshAll: () => refreshes.push("*"),
    refresh: (hostKey, botId) => refreshes.push(`${hostKey}/${botId ?? "*"}`),
    debounceMs: 10,
    fallbackMs: options.fallbackMs ?? 100,
    retryMinMs: options.retryMinMs ?? 20,
    retryMaxMs: options.retryMaxMs ?? 40,
  });

  return {
    stop,
    refreshes,
    registerTimes,
    get registerCalls() { return registerCalls; },
    get releases() { return releases; },
    emit: (change: ChatSubscriptionChange) => { for (const listener of [...listeners]) listener(change); },
    get listening() { return listeners.length; },
  };
}

describe("chat subscription", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("refreshes once after registering and then only the changed bot's list", async () => {
    const test = harness();
    await vi.advanceTimersByTimeAsync(0);
    expect(test.registerCalls).toBe(1);
    expect(test.refreshes).toEqual(["*"]);

    test.emit({ kind: "upsert", agentId: "a1", hostKey: "local", botId: "ops" });
    test.emit({ kind: "upsert", agentId: "a2", hostKey: "local", botId: "ops" });
    await vi.advanceTimersByTimeAsync(10);
    // Two upserts of the same bot collapse into one refresh.
    expect(test.refreshes).toEqual(["*", "local/ops"]);
    expect(test.listening).toBe(1);
  });

  it("refreshes the old and new bot when a chat is re-labelled", async () => {
    const test = harness();
    await vi.advanceTimersByTimeAsync(0);
    test.emit({ kind: "upsert", agentId: "a1", hostKey: "local", botId: "ops" });
    await vi.advanceTimersByTimeAsync(10);
    test.emit({ kind: "upsert", agentId: "a1", hostKey: "local", botId: "dev" });
    await vi.advanceTimersByTimeAsync(10);
    expect(test.refreshes).toEqual(["*", "local/ops", "local/ops", "local/dev"]);
  });

  it("refreshes conservatively when a removal has no remembered owner", async () => {
    const test = harness();
    await vi.advanceTimersByTimeAsync(0);
    test.emit({ kind: "remove", agentId: "ghost" });
    await vi.advanceTimersByTimeAsync(10);
    expect(test.refreshes).toEqual(["*", "*"]);

    test.emit({ kind: "upsert", agentId: "a1", hostKey: "local", botId: "ops" });
    await vi.advanceTimersByTimeAsync(10);
    test.emit({ kind: "remove", agentId: "a1" });
    await vi.advanceTimersByTimeAsync(10);
    expect(test.refreshes.at(-1)).toBe("local/ops");
  });

  it("falls back to low-rate refreshes while registration fails, then catches up once", async () => {
    const test = harness({ failures: 1, retryMinMs: 200, fallbackMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    expect(test.refreshes).toEqual([]);

    await vi.advanceTimersByTimeAsync(100);
    expect(test.refreshes).toEqual(["*"]);

    await vi.advanceTimersByTimeAsync(100);
    expect(test.registerCalls).toBe(2);
    // The catch-up refresh runs once the subscription is registered.
    expect(test.refreshes.filter((entry) => entry === "*").length).toBeGreaterThanOrEqual(2);

    // The fallback stopped with the subscription: no further background refreshes.
    const settled = test.refreshes.length;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(test.refreshes.length).toBe(settled);
  });

  it("backs off exponentially and stops at the ceiling", async () => {
    const test = harness({ failures: 3, retryMinMs: 20, retryMaxMs: 40, fallbackMs: 10_000 });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(20);
    await vi.advanceTimersByTimeAsync(40);
    await vi.advanceTimersByTimeAsync(40);
    expect(test.registerTimes).toEqual([0, 20, 60, 100]);
    expect(test.registerCalls).toBe(4);
  });

  it("releases the push and clears every timer when stopped", async () => {
    const test = harness();
    await vi.advanceTimersByTimeAsync(0);
    test.emit({ kind: "upsert", agentId: "a1", hostKey: "local", botId: "ops" });
    test.stop();
    expect(test.releases).toBe(1);
    expect(test.listening).toBe(0);
    const before = [...test.refreshes];
    await vi.advanceTimersByTimeAsync(1_000);
    expect(test.refreshes).toEqual(before);
  });

  it("releases a subscription that arrives after the caller stopped", async () => {
    const test = harness();
    test.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(test.releases).toBe(1);
    expect(test.refreshes).toEqual([]);
  });

  it("reads the bot id from the chat's labels", () => {
    expect(botIdOfAgent({ labels: { "paseo-bots.bot": "ops" } }, "paseo-bots.bot")).toBe("ops");
    expect(botIdOfAgent({ labels: {} }, "paseo-bots.bot")).toBeNull();
    expect(botIdOfAgent({}, "paseo-bots.bot")).toBeNull();
  });
});
