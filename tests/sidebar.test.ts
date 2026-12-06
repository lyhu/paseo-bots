import { describe, expect, it } from "vitest";
import { pixelAvatar } from "../shared/avatar";
import { darkBackground } from "../shared/pixel";
import { botSettings, BotListUiSchema, DEFAULT_BOT_LIST_UI } from "../shared/bot";
import { aggregateBuckets, applyStoredOrdering, chatBucket, moveKey, orderChats } from "../shared/sidebar";

describe("chatBucket", () => {
  const base = { status: "idle", pendingPermissions: [], requiresAttention: false, attentionReason: null };

  it("puts a pending permission above an error", () => {
    expect(chatBucket({ ...base, status: "error", pendingPermissions: [{}] })).toBe("needs_input");
    expect(chatBucket({ ...base, attentionReason: "permission" })).toBe("needs_input");
  });

  it("maps errors, running and unread replies like Paseo", () => {
    expect(chatBucket({ ...base, status: "error" })).toBe("failed");
    expect(chatBucket({ ...base, attentionReason: "error" })).toBe("failed");
    expect(chatBucket({ ...base, status: "running", requiresAttention: true })).toBe("running");
    expect(chatBucket({ ...base, requiresAttention: true })).toBe("attention");
  });

  it("does not treat initializing as running", () => {
    expect(chatBucket({ ...base, status: "initializing" })).toBe("done");
  });
});

describe("aggregateBuckets", () => {
  it("keeps the most urgent, with running above attention", () => {
    expect(aggregateBuckets(["attention", "running", "done"])).toBe("running");
    expect(aggregateBuckets(["running", "failed"])).toBe("failed");
    expect(aggregateBuckets(["failed", "needs_input"])).toBe("needs_input");
    expect(aggregateBuckets([])).toBe("done");
  });
});

describe("applyStoredOrdering", () => {
  const key = (item: string) => item;

  it("reorders stored items within their own slots and leaves new ones in place", () => {
    expect(applyStoredOrdering(["new", "a", "b", "c"], ["c", "a", "b"], key)).toEqual(["new", "c", "a", "b"]);
  });

  it("ignores unknown and duplicate keys", () => {
    expect(applyStoredOrdering(["a", "b"], ["x", "b", "b", "a"], key)).toEqual(["b", "a"]);
    expect(applyStoredOrdering(["a", "b"], ["x"], key)).toEqual(["a", "b"]);
  });
});

describe("orderChats", () => {
  const chat = (id: string, createdAt: string, activityAt: string) => ({ id, createdAt, updatedAt: activityAt, activityAt });
  const chats = [chat("old", "2026-01-01T00:00:00Z", "2026-03-01T00:00:00Z"), chat("new", "2026-02-01T00:00:00Z", "2026-02-02T00:00:00Z")];

  it("sorts manual order newest-created first so replies don't reshuffle rows", () => {
    expect(orderChats(chats, "manual").map((entry) => entry.id)).toEqual(["new", "old"]);
    expect(orderChats(chats, "manual", ["old", "new"]).map((entry) => entry.id)).toEqual(["old", "new"]);
  });

  it("sorts by last activity when asked", () => {
    expect(orderChats(chats, "activity").map((entry) => entry.id)).toEqual(["old", "new"]);
  });
});

describe("moveKey", () => {
  it("swaps with the neighbour and stops at the edges", () => {
    expect(moveKey(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"]);
    expect(moveKey(["a", "b", "c"], "b", 1)).toEqual(["a", "c", "b"]);
    expect(moveKey(["a", "b"], "a", -1)).toBeNull();
    expect(moveKey(["a", "b"], "z", 1)).toBeNull();
  });
});

describe("bot list UI state", () => {
  it("is optional in the settings document and fills its defaults", () => {
    expect(botSettings.schema.parse({}).ui).toBeUndefined();
    expect(botSettings.schema.parse({ ui: {} }).ui).toEqual(DEFAULT_BOT_LIST_UI);
    expect(DEFAULT_BOT_LIST_UI).toEqual({ collapsed: [], pinnedCollapsed: false, pinnedChats: [], chatOrder: {}, chatSort: "manual", showArchived: false, tab: null, listWidth: 320, panelWidth: 672, settingsNavWidth: 150 });
  });

  it("rejects an unknown sort", () => {
    expect(BotListUiSchema.safeParse({ chatSort: "alphabetical" }).success).toBe(false);
  });
});

describe("dark avatar backgrounds", () => {
  const luminance = (hex: string) => {
    const n = parseInt(hex.slice(1), 16);
    return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
  };

  it("darkens pastel backgrounds and keeps the sprite", () => {
    for (let palette = 0; palette < 12; palette++) {
      const light = pixelAvatar("seed", palette);
      const dark = pixelAvatar("seed", palette, { dark: true });
      expect(dark.rows).toEqual(light.rows);
      expect(luminance(dark.background)).toBeLessThan(0.3);
    }
  });

  it("leaves already dark backgrounds alone", () => {
    expect(darkBackground({ body: "#93C5FD", background: "#0F172A" })).toBe("#0F172A");
  });

  it("is unchanged without the option", () => {
    expect(pixelAvatar("abc")).toEqual(pixelAvatar("abc", null, {}));
  });
});

import { fitColumns, fitListWidth, isTouchLayout } from "../shared/layout";

describe("fitListWidth", () => {
  it("keeps the chat at least 400 wide, shrinking only the list", () => {
    expect(fitListWidth(1600, 320)).toBe(320);
    expect(fitListWidth(800, 320)).toBe(320);
    expect(fitListWidth(600, 320)).toBe(200);
    expect(fitListWidth(900, 700)).toBe(500);
  });
});

describe("fitColumns", () => {
  it("keeps the full panel when there is room", () => {
    expect(fitColumns(1600, 320, 672)).toEqual({ list: 320, panel: 672 });
  });

  it("shrinks the panel first, then falls back to the full screen", () => {
    expect(fitColumns(1280, 320, 672)).toEqual({ list: 320, panel: 560 });
    expect(fitColumns(1120, 320, 672)).toEqual({ list: 200, panel: 520 });
    expect(fitColumns(1000, 320, 672)).toEqual({ list: 320, panel: null });
  });

  it("lets the panel grow to what the list and chat leave, within its min and max", () => {
    expect(fitColumns(1600, 320, 900)).toEqual({ list: 320, panel: 880 });
    expect(fitColumns(1600, 200, 1200)).toEqual({ list: 200, panel: 1000 });
    expect(fitColumns(1400, 320, 100)).toEqual({ list: 320, panel: 520 });
    expect(fitColumns(2600, 300, 2000)).toEqual({ list: 300, panel: 1200 });
  });

  it("without a panel only fits the list", () => {
    expect(fitColumns(900, 700, null)).toEqual({ list: 500, panel: null });
  });
});

import { grayscaleAvatar, SPLASH_LINEUP, spriteAvatar } from "../shared/avatar";

describe("splash lineup", () => {
  it("has six different creatures, drawn in grays", () => {
    expect(new Set(SPLASH_LINEUP.map((entry) => entry.sprite)).size).toBe(6);
    const gray = grayscaleAvatar(spriteAvatar("cat", 5));
    const colours = [gray.background, ...gray.rows.flat().flatMap((run) => (run.color ? [run.color] : []))];
    for (const colour of colours) expect(colour).toMatch(/^#([0-9a-f]{2})\1\1$/);
  });
});

import { readFileSync } from "node:fs";
import { PLUGIN_VERSION } from "../shared/version";

describe("plugin version", () => {
  it("matches package.json", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(PLUGIN_VERSION).toBe(pkg.version);
  });
});

describe("isTouchLayout", () => {
  // An iPad in the browser gets the wide web layout but can only touch: its row actions
  // (new chat, the bot menu) were hidden behind a hover it cannot do.
  it("treats a wide web layout with a touch screen as touch", () => {
    expect(isTouchLayout({ compact: false, platform: "web" }, true)).toBe(true);
  });

  it("keeps hover-revealed actions for a wide web layout with only a mouse", () => {
    expect(isTouchLayout({ compact: false, platform: "web" }, false)).toBe(false);
  });

  it("treats phones and native apps as touch", () => {
    expect(isTouchLayout({ compact: true, platform: "web" }, false)).toBe(true);
    expect(isTouchLayout({ compact: false, platform: "ios" }, false)).toBe(true);
  });
});


describe("activity ignores viewing metadata", () => {
  it("does not promote an older conversation when opening it updates updatedAt", () => {
    const old = { id: "viewed", createdAt: "2026-01-01", lastUserMessageAt: "2026-01-03", updatedAt: "2026-01-04" };
    const recent = { id: "recent", createdAt: "2026-01-02", lastUserMessageAt: "2026-01-10", updatedAt: "2026-01-11" };
    expect(orderChats([old, recent], "activity").map(x => x.id)).toEqual(["recent", "viewed"]);
    expect(orderChats([{ ...old, updatedAt: "2026-02-01" }, recent], "activity").map(x => x.id)).toEqual(["recent", "viewed"]);
  });
});
