import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fakeHost, makeBot } from "./helpers";

const started: { agentId: string; prompt: string }[] = [];
vi.mock("../server/chats", () => ({
  startChat: vi.fn(async (_host: unknown, _relay: unknown, _bot: unknown, input: { agentId: string; prompt: string }) => {
    started.push({ agentId: input.agentId, prompt: input.prompt });
    return input.agentId;
  }),
}));

interface FakeChat { status: string; labels: Record<string, string>; title?: string; reply?: string }

function fakePaseo(chats: Record<string, FakeChat>, reachable = true) {
  return {
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          if (!reachable) throw new Error("host unreachable");
          const chat = chats[id];
          return chat ? { agent: { id, status: chat.status, labels: chat.labels, title: chat.title ?? null, pendingPermissions: [], lastError: null, archivedAt: null, metadata: {} } } : null;
        },
        setMetadata: async () => {},
        send: async () => {},
        waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: null }),
        timeline: { append: async () => {}, refetch: async () => ({ entries: [] }) },
      }),
    },
  } as never;
}

describe("ask_bot retryable identity", () => {
  let home: string;
  beforeAll(async () => {
    const temporary = process.env.HS_TEMP || join(homedir(), "Temp");
    home = await mkdtemp(join(temporary, "paseo-bots-delegation-"));
    process.env.PASEO_HOME = home;
  });
  afterAll(async () => {
    delete process.env.PASEO_HOME;
    await rm(home, { recursive: true, force: true });
  });

  it("reuses the first chat when the same key and message are retried", async () => {
    const { askBot } = await import("../server/tools/bots");
    const scout = makeBot({ id: "scout", name: "Scout" });
    const host = fakeHost([scout, makeBot({ id: "inbox", name: "Inbox" })]);
    const chats: Record<string, FakeChat> = {};
    host.attach(fakePaseo(chats));
    // The mock records the reserved id; treat every started chat as visible on the host.
    const original = started.length;
    const caller = { bot: scout, agentId: "requester", host, relay: null as never };
    const first = await askBot.run({ bot: "inbox", message: "Count the emails", request_key: "req-1", wait: false }, caller);
    const chatId = /chat ([\w-]+)/.exec(first)![1]!;
    chats[chatId] = { status: "idle", labels: { "paseo-bots.bot": "inbox", "paseo-bots.asked-by": "scout" } };
    expect(started.length).toBe(original + 1);

    const retry = await askBot.run({ bot: "inbox", message: "Count the emails", request_key: "req-1", wait: false }, caller);
    expect(retry).toContain(`chat ${chatId}`);
    expect(started.length).toBe(original + 1);
    // A new key is a new request.
    await askBot.run({ bot: "inbox", message: "Count the emails", request_key: "req-2", wait: false }, caller);
    expect(started.length).toBe(original + 2);
  });

  it("refuses one key with a different message", async () => {
    const { askBot } = await import("../server/tools/bots");
    const scout = makeBot({ id: "scout", name: "Scout" });
    const host = fakeHost([scout, makeBot({ id: "inbox", name: "Inbox" })]);
    host.attach(fakePaseo({}));
    const caller = { bot: scout, agentId: "requester", host, relay: null as never };
    await askBot.run({ bot: "inbox", message: "First task", request_key: "req-3", wait: false }, caller);
    await expect(askBot.run({ bot: "inbox", message: "Different task", request_key: "req-3", wait: false }, caller)).rejects.toThrow("already used with a different message");
  });

  it("reports an unknown outcome rather than dispatching again when the host can't be read", async () => {
    const { askBot } = await import("../server/tools/bots");
    const scout = makeBot({ id: "scout", name: "Scout" });
    const host = fakeHost([scout, makeBot({ id: "inbox", name: "Inbox" })]);
    const chats: Record<string, FakeChat> = {};
    host.attach(fakePaseo(chats));
    const caller = { bot: scout, agentId: "requester", host, relay: null as never };
    const first = await askBot.run({ bot: "inbox", message: "Check prod", request_key: "req-4", wait: false }, caller);
    const chatId = /chat ([\w-]+)/.exec(first)![1]!;
    chats[chatId] = { status: "idle", labels: { "paseo-bots.bot": "inbox", "paseo-bots.asked-by": "scout" } };
    host.attach(fakePaseo(chats, false));
    const before = started.length;
    const retry = await askBot.run({ bot: "inbox", message: "Check prod", request_key: "req-4", wait: false }, caller);
    expect(retry).toContain("outcome is unknown");
    expect(retry).toContain(chatId);
    expect(started.length).toBe(before);
  });

  it("uses one stable follow-up message id for a keyed continuation", async () => {
    const { followupMessageId } = await import("../server/delegations");
    const identity = { requesterBotId: "scout", requesterAgentId: "requester", targetBotId: "inbox", requestKey: "req-5" };
    expect(followupMessageId(identity.requesterBotId, identity.requesterAgentId, identity.targetBotId, identity.requestKey))
      .toBe(followupMessageId(identity.requesterBotId, identity.requesterAgentId, identity.targetBotId, identity.requestKey));
    expect(followupMessageId(identity.requesterBotId, identity.requesterAgentId, identity.targetBotId, "req-6"))
      .not.toBe(followupMessageId(identity.requesterBotId, identity.requesterAgentId, identity.targetBotId, identity.requestKey));
  });
});
