import { describe, expect, it, vi } from "vitest";
import { BotChatIndex } from "../server/host/bot-chat-index";
import { BOT_LABEL } from "../shared/bot";
import { ROUTINE_LABEL } from "../shared/chat";

// 索引把 chat 归属缓存在内存里。这里覆盖命中、null 缓存、清除和 botIdOf 复用，
// 不经过 BotsHost，直接验证内部 module 的行为。

interface FakeAgent {
  title?: string | null;
  labels?: Record<string, string>;
}

function fakePaseo(agents: Record<string, FakeAgent | null>) {
  const refresh = vi.fn(async (id: string) => {
    const agent = agents[id];
    return agent
      ? { agent: { id, title: agent.title ?? null, labels: agent.labels ?? {}, status: "idle", pendingPermissions: [], lastError: null, metadata: {} } }
      : null;
  });
  const paseo = { agents: { ref: (id: string) => ({ refresh: () => refresh(id) }) } };
  return { paseo: paseo as never, refresh };
}

function refreshCount(refresh: ReturnType<typeof vi.fn>, id: string): number {
  return refresh.mock.calls.filter(([called]) => called === id).length;
}

describe("bot chat index", () => {
  it("returns a bot chat's bot, title, routine and labels", async () => {
    const { paseo } = fakePaseo({
      "chat-1": { title: "Inbox: unread?", labels: { [BOT_LABEL]: "inbox", [ROUTINE_LABEL]: "digest" } },
    });
    const index = new BotChatIndex(() => paseo);

    await expect(index.chatOf("chat-1")).resolves.toEqual({
      botId: "inbox",
      title: "Inbox: unread?",
      routineId: "digest",
      labels: { [BOT_LABEL]: "inbox", [ROUTINE_LABEL]: "digest" },
    });
  });

  it("caches a non-bot chat as null and stops refreshing it", async () => {
    const { paseo, refresh } = fakePaseo({ "chat-1": { title: "Human chat", labels: {} } });
    const index = new BotChatIndex(() => paseo);

    await expect(index.chatOf("chat-1")).resolves.toBeNull();
    await expect(index.chatOf("chat-1")).resolves.toBeNull();
    await expect(index.botIdOf("chat-1")).resolves.toBeNull();
    expect(refreshCount(refresh, "chat-1")).toBe(1);
  });

  it("reuses a cached bot id from botIdOf without another refresh", async () => {
    const { paseo, refresh } = fakePaseo({ "chat-1": { labels: { [BOT_LABEL]: "inbox" } } });
    const index = new BotChatIndex(() => paseo);

    await index.chatOf("chat-1");
    await expect(index.botIdOf("chat-1")).resolves.toBe("inbox");
    expect(refreshCount(refresh, "chat-1")).toBe(1);
  });

  it("clears the cache once it grows past its limit", async () => {
    const agents: Record<string, FakeAgent | null> = { first: { labels: { [BOT_LABEL]: "inbox" } } };
    for (let i = 0; i <= 500; i += 1) agents[`filler-${i}`] = { labels: { [BOT_LABEL]: "inbox" } };
    const { paseo, refresh } = fakePaseo(agents);
    const index = new BotChatIndex(() => paseo);

    await index.chatOf("first");
    for (let i = 0; i <= 500; i += 1) await index.chatOf(`filler-${i}`);
    expect(refreshCount(refresh, "first")).toBe(1);

    // 清除后 "first" 不再命中，botIdOf 必须重新读取。
    await expect(index.botIdOf("first")).resolves.toBe("inbox");
    expect(refreshCount(refresh, "first")).toBe(2);
  });

  it("stays null while no Paseo connection is available", async () => {
    const index = new BotChatIndex(() => null);
    await expect(index.chatOf("chat-1")).resolves.toBeNull();
    await expect(index.botIdOf("chat-1")).resolves.toBeNull();
  });
});
