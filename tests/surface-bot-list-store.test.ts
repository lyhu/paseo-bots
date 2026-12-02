import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBotListStore, SAVE_DELAY_MS } from "../client/surface/bot-list-store";
import type { BotSettingsState } from "../client/useBotSettings";
import { DEFAULT_BOT_LIST_UI, type Bot, type BotSettingsValues } from "../shared/bot";
import { makeBot } from "./helpers";

const NOW = new Date("2026-12-02T10:00:00.000Z");

function settings(bots: Bot[], patch: Partial<BotSettingsValues> = {}): BotSettingsValues {
  return { bots, history: [], ...patch } as BotSettingsValues;
}

function ready(values: BotSettingsValues): BotSettingsState {
  return { status: "ready", values } as unknown as BotSettingsState;
}

describe("Bots list store", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("debounces drafts for 600ms and merges them into the saved bot", async () => {
    let values = settings([makeBot({ name: "Inbox", soul: "old" })]);
    const commit = vi.fn(async (mutate: (values: BotSettingsValues) => BotSettingsValues) => {
      values = mutate(values);
      return true;
    });
    const store = createBotListStore({ latest: () => ready(values), commit, now: () => NOW });

    store.patch("bot-1", { name: "Renamed" });
    store.patch("bot-1", { description: "new description" });
    expect(store.drafts["bot-1"]?.patch).toMatchObject({ name: "Renamed", description: "new description", updatedAt: NOW.toISOString() });

    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS - 1);
    expect(commit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(commit).toHaveBeenCalledTimes(1);
    expect(values.bots[0]).toMatchObject({ name: "Renamed", description: "new description", soul: "old", updatedAt: NOW.toISOString() });
    // 保存前先记录可撤销的历史。
    expect(values.history).toHaveLength(1);
    expect(values.history[0]).toMatchObject({ botId: "bot-1", snapshot: expect.objectContaining({ name: "Inbox" }) });
    expect(store.drafts).toEqual({});
  });

  it("merges only local fields into a newer saved revision", async () => {
    const bot = makeBot({ name: "Inbox", soul: "old", model: null });
    let values = settings([bot]);
    const commit = vi.fn(async (mutate: (values: BotSettingsValues) => BotSettingsValues) => {
      values = mutate(values);
      return true;
    });
    const store = createBotListStore({ latest: () => ready(values), commit, now: () => NOW });

    store.patch("bot-1", { soul: "edited" });
    // autosave 等待期间，另一个表面改了 model。
    values = settings([{ ...bot, model: "saved-model" }]);
    await store.flush();

    expect(values.bots[0]).toMatchObject({ soul: "edited", model: "saved-model", name: "Inbox" });
  });

  it("keeps drafts when a save fails so a later flush retries", async () => {
    let values = settings([makeBot({ name: "Inbox" })]);
    let succeed = false;
    const commit = vi.fn(async (mutate: (values: BotSettingsValues) => BotSettingsValues) => {
      const next = mutate(values);
      if (succeed) values = next;
      return succeed;
    });
    const store = createBotListStore({ latest: () => ready(values), commit, now: () => NOW });

    store.patch("bot-1", { name: "Renamed" });
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(store.drafts["bot-1"]?.patch.name).toBe("Renamed");
    expect(values.bots[0]?.name).toBe("Inbox");

    succeed = true;
    await expect(store.flush()).resolves.toBe(true);
    expect(values.bots[0]?.name).toBe("Renamed");
    expect(store.drafts).toEqual({});
  });

  it("flushes pending edits when the surface unmounts", async () => {
    let values = settings([makeBot({ name: "Inbox" })]);
    const commit = vi.fn(async (mutate: (values: BotSettingsValues) => BotSettingsValues) => {
      values = mutate(values);
      return true;
    });
    const store = createBotListStore({ latest: () => ready(values), commit, now: () => NOW });

    store.patch("bot-1", { name: "Renamed" });
    await store.dispose();

    expect(commit).toHaveBeenCalledTimes(1);
    expect(values.bots[0]?.name).toBe("Renamed");
    expect(store.drafts).toEqual({});
    // dispose 会清掉计时器，不会再触发第二次保存。
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS * 2);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("applies an immediate patch to both the saved bot and its pending draft", async () => {
    let values = settings([makeBot({ name: "Inbox", soul: "old" })]);
    const commit = vi.fn(async (mutate: (values: BotSettingsValues) => BotSettingsValues) => {
      values = mutate(values);
      return true;
    });
    const store = createBotListStore({ latest: () => ready(values), commit, now: () => NOW });

    store.patch("bot-1", { soul: "edited" });
    await store.update("bot-1", { archived: true });

    expect(values.bots[0]).toMatchObject({ archived: true, soul: "old" });
    expect(store.drafts["bot-1"]?.patch).toMatchObject({ soul: "edited", archived: true });

    await store.flush();
    expect(values.bots[0]).toMatchObject({ archived: true, soul: "edited" });
    expect(store.drafts).toEqual({});
  });

  it("applies list preferences at once and saves them behind", async () => {
    let values = settings([makeBot()]);
    const commit = vi.fn(async (mutate: (values: BotSettingsValues) => BotSettingsValues) => {
      values = mutate(values);
      return true;
    });
    const store = createBotListStore({ latest: () => ready(values), commit, now: () => NOW });
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    expect(store.currentUi()).toEqual(DEFAULT_BOT_LIST_UI);
    store.updateUi((current) => ({ ...current, showArchived: true }));

    expect(store.currentUi().showArchived).toBe(true);
    expect(store.uiOverride?.showArchived).toBe(true);
    expect(listener).toHaveBeenCalled();
    await Promise.resolve();
    expect(values.ui?.showArchived).toBe(true);

    unsubscribe();
    store.updateUi((current) => ({ ...current, showArchived: false }));
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
