import { afterEach, describe, expect, it } from "vitest";
import { clearTimelineCache, dropAgentTimelines, dropHostTimelines, dropTimeline, recallTimeline, rememberTimeline, timelineCacheSize } from "../client/chat/timeline-cache";

type Entry = { seqStart: number; text: string };
type Cursor = { epoch: string; seq: number };

const entries = (from: number, count: number): Entry[] => Array.from({ length: count }, (_, i) => ({ seqStart: from + i, text: `item ${from + i}` }));

function snapshot(from: number, count: number, epoch = "e1") {
  const items = entries(from, count);
  return {
    entries: items,
    agent: null,
    hasOlder: from > 1,
    epoch,
    startCursor: { epoch, seq: items[0]!.seqStart } as Cursor,
    endCursor: { epoch, seq: items.at(-1)!.seqStart } as Cursor,
  };
}

afterEach(() => clearTimelineCache());

describe("warm timeline snapshots", () => {
  it("recalls the window it was given, including its cursors", () => {
    rememberTimeline<Entry, Cursor>("local", "chat", snapshot(41, 20));
    const hit = recallTimeline<Entry, Cursor>("local", "chat");
    expect(hit?.entries.map((entry) => entry.seqStart)).toEqual(Array.from({ length: 20 }, (_, i) => i + 41));
    expect(hit?.startCursor).toEqual({ epoch: "e1", seq: 41 });
    expect(hit?.endCursor).toEqual({ epoch: "e1", seq: 60 });
    expect(hit?.hasOlder).toBe(true);
    expect(hit?.epoch).toBe("e1");
  });

  it("keeps chats apart by host and by agent", () => {
    rememberTimeline<Entry, Cursor>("host-a", "same", snapshot(1, 2));
    rememberTimeline<Entry, Cursor>("host-b", "same", snapshot(100, 2));
    rememberTimeline<Entry, Cursor>("host-a", "other", snapshot(200, 2));
    expect(recallTimeline<Entry, Cursor>("host-a", "same")?.entries[0]?.text).toBe("item 1");
    expect(recallTimeline<Entry, Cursor>("host-b", "same")?.entries[0]?.text).toBe("item 100");
    expect(recallTimeline<Entry, Cursor>("host-a", "other")?.entries[0]?.text).toBe("item 200");
    dropTimeline("host-a", "same");
    expect(recallTimeline<Entry, Cursor>("host-a", "same")).toBeNull();
    expect(recallTimeline<Entry, Cursor>("host-b", "same")).not.toBeNull();
  });

  it("keeps only the newest chats, dropping the longest untouched one", () => {
    for (let chat = 0; chat < 8; chat++) rememberTimeline<Entry, Cursor>("local", `chat-${chat}`, snapshot(1, 2));
    // Touching chat-0 keeps it warm while chat-1 becomes the oldest.
    expect(recallTimeline<Entry, Cursor>("local", "chat-0")).not.toBeNull();
    rememberTimeline<Entry, Cursor>("local", "chat-8", snapshot(1, 2));
    expect(timelineCacheSize()).toBe(8);
    expect(recallTimeline<Entry, Cursor>("local", "chat-1")).toBeNull();
    expect(recallTimeline<Entry, Cursor>("local", "chat-0")).not.toBeNull();
    expect(recallTimeline<Entry, Cursor>("local", "chat-8")).not.toBeNull();
  });

  it("trims a long window from the oldest side and moves the start cursor with it", () => {
    rememberTimeline<Entry, Cursor>("local", "long", snapshot(1, 500));
    const hit = recallTimeline<Entry, Cursor>("local", "long");
    expect(hit?.entries).toHaveLength(200);
    expect(hit?.entries[0]?.seqStart).toBe(301);
    // Loading older history must resume before the first entry we kept.
    expect(hit?.startCursor?.seq).toBe(301);
    expect(hit?.endCursor?.seq).toBe(500);
  });

  it("drops every host's copy of an agent, and every agent of a host", () => {
    rememberTimeline<Entry, Cursor>("host-a", "gone", snapshot(1, 2));
    rememberTimeline<Entry, Cursor>("host-b", "gone", snapshot(1, 2));
    rememberTimeline<Entry, Cursor>("host-a", "kept", snapshot(1, 2));
    dropAgentTimelines("gone");
    expect(recallTimeline<Entry, Cursor>("host-a", "gone")).toBeNull();
    expect(recallTimeline<Entry, Cursor>("host-b", "gone")).toBeNull();
    expect(recallTimeline<Entry, Cursor>("host-a", "kept")).not.toBeNull();

    rememberTimeline<Entry, Cursor>("host-b", "gone", snapshot(1, 2));
    dropHostTimelines("host-a");
    expect(recallTimeline<Entry, Cursor>("host-a", "kept")).toBeNull();
    expect(recallTimeline<Entry, Cursor>("host-b", "gone")).not.toBeNull();
  });
});
