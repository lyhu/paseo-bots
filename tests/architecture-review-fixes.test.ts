import { describe, expect, it } from "vitest";
import { buildDuplicateBot, buildMoveBotMutation, deleteTeamSettings, readyDefaultProvider, removeBotListUi, removeBotSettings } from "../client/surface/commands";
import { resolveProvider } from "../server/remote/dispatch";
import { reportText } from "../server/remote/states";
import { DEFAULT_BOT_LIST_UI } from "../shared/bot";
import { DispatchSchema } from "../shared/projects";
import { makeBot, NOW } from "./helpers";

describe("architecture review & spec fixes", () => {
  it("strips control and bidi override characters from remote report text while preserving reply newlines", () => {
    const row = DispatchSchema.parse({
      id: "dsp_1234567890abcdef",
      idempotencyKey: "k",
      digest: "d",
      botId: "bot-1",
      chatId: "chat-1",
      linkId: "lnk_12345678",
      serverId: "host-1",
      hostLabel: "prod\u202ebox",
      workspaceId: "ws-1",
      workspaceName: "main\x07ws",
      projectName: "shop\u2066",
      env: "prod",
      agentId: "agent-1",
      title: "deploy\x1b[31mnow",
      task: "deploy",
      state: "done",
      turns: 1,
      lastReply: "line1\u202e\nline2\x00ok",
      createdAt: NOW,
      updatedAt: NOW,
    });
    const text = reportText(row);
    expect(text).not.toMatch(/[\u202a-\u202e\u2066-\u2069\x00\x07\x1b]/);
    expect(text).toContain("line1 \nline2 ok");
  });

  it("skips an unselectable legacy Antigravity merged model name and falls back to default with a note", async () => {
    const api = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "antigravity",
              enabled: true,
              models: [
                { id: "gemini-neon", isSelectable: true, isDefault: true, thinkingOptions: [{ id: "low" }] },
                { id: "gemini-helium", isSelectable: false, thinkingOptions: [{ id: "low" }] },
              ],
            },
          ],
        }),
        waitForReady: async () => ({ entries: [] }),
      },
    };
    const bot = makeBot({ provider: "antigravity", model: "gemini-helium-low" });
    const resolved = await resolveProvider(api as never, {}, { defaults: { provider: null, model: null, modeId: null } }, bot);
    expect(resolved.provider).toBe("antigravity");
    expect(resolved.model).toBe("gemini-neon");
    expect(resolved.note).toContain("gemini-helium-low");
  });

  it("surface commands cascade-clean bot settings/UI, move within pinned runs, and strip fleetAdmin on duplicate", () => {
    const a = makeBot({ id: "b1", name: "A", pinned: true, fleetAdmin: true });
    const b = makeBot({ id: "b2", name: "B", pinned: true });
    const c = makeBot({ id: "b3", name: "C", pinned: false });
    const values = {
      bots: [a, b, c],
      history: [{ id: "h1", botId: "b1", at: NOW, snapshot: a }],
      bookmarks: [{ id: "bm1", botId: "b1", agentId: "c1", itemId: "i1", preview: "hi", createdAt: NOW }],
      groups: [{ id: "g1", name: "Team", description: "", logo: { seed: "s", palette: null, imageUrl: null }, leadId: "b1", memberIds: ["b2"], createdAt: NOW, updatedAt: NOW }],
    } as never;

    const afterRemove = removeBotSettings(values, "b1", NOW);
    expect(afterRemove.bots.map((bot) => bot.id)).toEqual(["b2", "b3"]);
    expect(afterRemove.history).toHaveLength(0);
    expect(afterRemove.bookmarks).toHaveLength(0);

    const ui = removeBotListUi({ ...DEFAULT_BOT_LIST_UI, collapsed: ["b1", "b2"], pinnedChats: [{ botId: "b1", chatId: "c1" }], chatOrder: { b1: ["c1"], b2: ["c2"] } }, "b1");
    expect(ui.collapsed).toEqual(["b2"]);
    expect(ui.pinnedChats).toEqual([]);
    expect(ui.chatOrder).toEqual({ b2: ["c2"] });

    // Pinned bot can swap with pinned neighbour, but not across pinned/unpinned boundary.
    const moveDown = buildMoveBotMutation(a, 1, { listed: [a, b, c], openTab: null });
    expect(moveDown).toBeTypeOf("function");
    expect(moveDown!(values).bots.map((bot) => bot.id)).toEqual(["b2", "b1", "b3"]);
    expect(buildMoveBotMutation(b, 1, { listed: [a, b, c], openTab: null })).toBeUndefined();

    expect(deleteTeamSettings(values, "g1").groups).toEqual([]);
    expect(readyDefaultProvider([{ provider: "codex", status: "ready" }, { provider: "claude", status: "ready" }])).toBe("claude");

    const imported = makeBot({ id: "b-copy", name: "A" });
    const dup = buildDuplicateBot(a, imported, "seed-fixed");
    expect(dup.name).toBe("A copy");
    expect(dup.fleetAdmin).toBeUndefined();
    expect(dup.avatar.seed).toBe("seed-fixed");
  });
});
