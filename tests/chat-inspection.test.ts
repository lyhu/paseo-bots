import { describe, expect, it, vi } from "vitest";
import { chatHasAccess, inspectBotChat, readChatReply, type BotChatSnapshot } from "../server/chat-inspection";
import { BOT_LABEL } from "../shared/bot";
import { ASKED_BY_LABEL } from "../shared/handoff";
import { ROUTINE_LABEL } from "../shared/chat";

function fakePaseo(agent: Record<string, unknown> | null, timeline?: () => Promise<unknown>) {
  const refetch = timeline ?? (async () => ({ entries: [] }));
  return {
    agents: {
      ref: () => ({
        refresh: async () => agent ? { agent } : null,
        timeline: { refetch: vi.fn(refetch) },
      }),
    },
  } as never;
}

function chat(overrides: Partial<BotChatSnapshot> = {}): BotChatSnapshot {
  return {
    agentId: "chat-1",
    title: "Chat",
    labels: {},
    archived: false,
    status: "idle",
    busy: false,
    state: "idle",
    pendingPermission: false,
    pendingPermissionId: null,
    error: null,
    metadata: null,
    ...overrides,
  };
}

describe("chat access rules", () => {
  it("matches a bot's own chats and, when asked, delegations it started", () => {
    const own = chat({ labels: { [BOT_LABEL]: "scout" } });
    const asked = chat({ labels: { [BOT_LABEL]: "inbox", [ASKED_BY_LABEL]: "scout" } });
    expect(chatHasAccess(own, { kind: "owner", botId: "scout" })).toBe(true);
    expect(chatHasAccess(asked, { kind: "owner", botId: "scout" })).toBe(false);
    expect(chatHasAccess(asked, { kind: "owner", botId: "scout", allowAskedBy: true })).toBe(true);
  });

  it("requires both the target and requester for a delegation", () => {
    const asked = chat({ labels: { [BOT_LABEL]: "inbox", [ASKED_BY_LABEL]: "scout" } });
    expect(chatHasAccess(asked, { kind: "delegation", targetBotId: "inbox", requesterBotId: "scout" })).toBe(true);
    expect(chatHasAccess(asked, { kind: "delegation", targetBotId: "inbox", requesterBotId: "other" })).toBe(false);
    expect(chatHasAccess(asked, { kind: "delegation", targetBotId: "other", requesterBotId: "scout" })).toBe(false);
  });

  it("requires both bot and routine labels for a routine run", () => {
    const run = chat({ labels: { [BOT_LABEL]: "scout", [ROUTINE_LABEL]: "digest" } });
    expect(chatHasAccess(run, { kind: "routine", botId: "scout", routineId: "digest" })).toBe(true);
    expect(chatHasAccess(run, { kind: "routine", botId: "scout", routineId: "other" })).toBe(false);
    expect(chatHasAccess(run, { kind: "routine", botId: "other", routineId: "digest" })).toBe(false);
  });

  it("checks asked-by without assuming which bot owns the target", () => {
    const asked = chat({ labels: { [BOT_LABEL]: "inbox", [ASKED_BY_LABEL]: "scout" } });
    expect(chatHasAccess(asked, { kind: "asked-by", requesterBotId: "scout" })).toBe(true);
    expect(chatHasAccess(chat(), { kind: "asked-by", requesterBotId: "scout" })).toBe(false);
  });
});

describe("bot chat inspection", () => {
  it.each([
    [{ status: "running" }, "running", true],
    [{ status: "initializing" }, "running", true],
    [{ status: "running", pendingPermissions: [{ id: "p-1" }] }, "permission", true],
    [{ status: "error", lastError: "provider stopped" }, "error", false],
    [{ status: "idle" }, "idle", false],
    [{ status: "idle", archivedAt: "2026-01-01" }, "idle", false],
  ])("normalizes %j", async (patch, state, busy) => {
    const found = await inspectBotChat(fakePaseo({ id: "chat-1", labels: { [BOT_LABEL]: "scout" }, pendingPermissions: [], ...patch }), "chat-1");
    expect(found).toMatchObject({ state, busy, archived: "archivedAt" in patch, agentId: "chat-1" });
  });

  it("returns null for a missing chat and refuses access before reading anything else", async () => {
    expect(await inspectBotChat(fakePaseo(null), "missing")).toBeNull();
    const paseo = fakePaseo({ id: "chat-1", labels: { [BOT_LABEL]: "inbox", [ASKED_BY_LABEL]: "other" } });
    await expect(inspectBotChat(paseo, "chat-1", {
      access: { kind: "delegation", targetBotId: "inbox", requesterBotId: "scout" },
      deniedMessage: "Not this one.",
    })).rejects.toThrow("Not this one.");
  });

  it("keeps metadata for handoff routing and exposes the first permission id", async () => {
    const found = await inspectBotChat(fakePaseo({
      id: "chat-1",
      labels: { [BOT_LABEL]: "scout" },
      pendingPermissions: [{ id: "permission-1" }],
      metadata: { request: true },
    }), "chat-1");
    expect(found).toMatchObject({ pendingPermission: true, pendingPermissionId: "permission-1", metadata: { request: true } });
  });
});

describe("reading a chat's reply", () => {
  const entries = [
    { seqEnd: 1, turnId: "turn-1", item: { type: "user_message", text: "old question" } },
    { seqEnd: 2, turnId: "turn-1", item: { type: "assistant_message", text: "old answer" } },
    { seqEnd: 3, turnId: "turn-2", item: { type: "user_message", text: "new question" } },
    { seqEnd: 4, turnId: "turn-2", item: { type: "assistant_message", text: "new answer" } },
  ];

  it("reads the latest turn and its cursor", async () => {
    const reply = await readChatReply(fakePaseo({ id: "chat-1", labels: {} }, async () => ({ entries })), "chat-1");
    expect(reply).toEqual({ text: "new answer", lastSeqEnd: 4 });
  });

  it("filters to the finished turn so an older answer is never quoted", async () => {
    const reply = await readChatReply(fakePaseo({ id: "chat-1", labels: {} }, async () => ({ entries })), "chat-1", { turnId: "turn-1" });
    expect(reply).toEqual({ text: "old answer", lastSeqEnd: 4 });
  });

  it("still returns a handle when the timeline is unavailable", async () => {
    const reply = await readChatReply(fakePaseo({ id: "chat-1", labels: {} }, async () => { throw new Error("offline"); }), "chat-1");
    expect(reply).toEqual({ text: "", lastSeqEnd: null });
  });
});
