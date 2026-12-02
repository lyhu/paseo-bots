import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ComposerAttachment } from "../shared/attachments";
import type { PaseoApi } from "../client/paseo";
import { ChatTimeline, emptyWindow, type ChatEntry } from "../client/chat/session/timeline";
import {
  clearQueues,
  clearSentAttachments,
  deliverOutgoing,
  moveSentAttachments,
  queueMessage,
  readQueued,
  rememberSent,
  requeueFront,
  sentAttachments,
  takeQueuedMessage,
} from "../client/chat/session/outbox";
import { clearTimelineCache, rememberTimeline } from "../client/chat/timeline-cache";

const entry = (seq: number, type = "assistant_message", text = `item ${seq}`): ChatEntry => ({
  provider: "claude",
  seqStart: seq,
  seqEnd: seq,
  timestamp: "2026-11-15T12:00:00Z",
  item: { type, text },
} as unknown as ChatEntry);

const cursor = (seq: number, epoch = "e1") => ({ epoch, seq });

interface PageOptions {
  entries: ChatEntry[];
  epoch?: string;
  startCursor?: { epoch: string; seq: number } | null;
  endCursor?: { epoch: string; seq: number } | null;
  hasOlder?: boolean;
  hasNewer?: boolean;
  reset?: boolean;
  staleCursor?: boolean;
  gap?: boolean;
  error?: string | null;
}

function page(options: PageOptions) {
  const entries = options.entries;
  return {
    entries,
    epoch: options.epoch ?? "e1",
    startCursor: options.startCursor === undefined ? (entries[0] ? cursor(entries[0].seqStart) : null) : options.startCursor,
    endCursor: options.endCursor === undefined ? (entries.at(-1) ? cursor(entries.at(-1)!.seqStart) : null) : options.endCursor,
    hasOlder: options.hasOlder ?? false,
    hasNewer: options.hasNewer ?? false,
    reset: options.reset ?? false,
    staleCursor: options.staleCursor ?? false,
    gap: options.gap ?? false,
    error: options.error ?? null,
    agent: null,
  };
}

/** A handle whose tail and before reads are scripted per test. */
function handleOf(tail: () => ReturnType<typeof page>, before?: () => ReturnType<typeof page>) {
  return {
    current: () => null,
    subscribe: () => () => {},
    refresh: async () => null,
    timeline: {
      subscribe: () => () => {},
      refetch: vi.fn(async (options: { direction: string }) => (
        options.direction === "before" ? (before?.() ?? page({ entries: [] })) : tail()
      )),
    },
  };
}

function session(handle: ReturnType<typeof handleOf>, hostKey = "local") {
  let window = emptyWindow();
  const timeline = new ChatTimeline({
    handle: handle as never,
    hostKey,
    agentId: "chat",
    restoreCards: false,
    restore: async () => ({}),
    onWindow: (next) => { window = next; },
  });
  return { timeline, window: () => window };
}

beforeEach(() => clearTimelineCache());

describe("chat session timeline", () => {
  it("loads the tail into a window without exposing cursors", async () => {
    const entries = [entry(1, "user_message"), ...Array.from({ length: 39 }, (_, i) => entry(i + 2))];
    const { timeline, window } = session(handleOf(() => page({ entries, hasOlder: true })));
    await timeline.start();
    expect(window().entries.map((item) => item.seqStart)).toEqual(entries.map((item) => item.seqStart));
    expect(window().hasOlder).toBe(true);
    expect(window().loading).toBe(false);
    // Nothing cursor-shaped leaks into the public window.
    expect(Object.keys(window())).not.toContain("startCursor");
  });

  it("merges the warm window with a fresh tail that continues it", async () => {
    const warm = Array.from({ length: 60 }, (_, i) => entry(i + 1));
    rememberTimeline<ChatEntry, { epoch: string; seq: number }>("local", "chat", {
      entries: warm,
      agent: null,
      hasOlder: true,
      epoch: "e1",
      startCursor: cursor(1),
      endCursor: cursor(60),
    });
    const fresh = Array.from({ length: 40 }, (_, i) => entry(i + 26));
    const { timeline, window } = session(handleOf(() => page({ entries: fresh, hasOlder: true })));
    await timeline.start();
    expect(window().entries[0]!.seqStart).toBe(1);
    expect(window().entries.at(-1)!.seqStart).toBe(65);
  });

  it("replaces a warm window from another epoch instead of splicing it", async () => {
    rememberTimeline<ChatEntry, { epoch: string; seq: number }>("local", "chat", {
      entries: [entry(1, "user_message", "old prompt"), entry(2, "assistant_message", "old answer")],
      agent: null,
      hasOlder: false,
      epoch: "e1",
      startCursor: cursor(1),
      endCursor: cursor(2),
    });
    const fresh = Array.from({ length: 40 }, (_, i) => entry(i + 1, "assistant_message", `new ${i + 1}`));
    const { timeline, window } = session(handleOf(() => page({ entries: fresh, epoch: "e2" })));
    await timeline.start();
    expect(window().entries).toHaveLength(40);
    expect(JSON.stringify(window().entries)).not.toContain("old answer");
  });

  it("loads an older page and keeps the window in order", async () => {
    const tail = Array.from({ length: 20 }, (_, i) => entry(i + 21));
    const older = Array.from({ length: 20 }, (_, i) => entry(i + 1));
    const { timeline, window } = session(handleOf(
      () => page({ entries: tail, hasOlder: false }),
      () => page({ entries: older, hasOlder: false }),
    ));
    await timeline.start();
    timeline.loadOlder();
    await vi.waitFor(() => expect(window().loadingOlder).toBe(false));
    expect(window().entries[0]!.seqStart).toBe(1);
    expect(window().entries.at(-1)!.seqStart).toBe(40);
    expect(window().hasOlder).toBe(false);
  });

  it("reports a failed sync and keeps whatever was shown", async () => {
    const { timeline, window } = session(handleOf(() => page({ entries: [], error: "daemon unavailable" })));
    await timeline.start();
    expect(window().loading).toBe(false);
    expect(window().error).toContain("daemon unavailable");
  });
});

describe("chat session outbox", () => {
  const image = (id: string): ComposerAttachment => ({ kind: "image", id, name: `${id}.png`, mimeType: "image/png", size: 4, data: "AAAA" });
  const note = (id: string): ComposerAttachment => ({ kind: "text", id, name: `${id}.md`, size: 2, text: "hi" });

  beforeEach(() => {
    clearSentAttachments();
    clearQueues();
  });

  it("sends to an open agent and remembers its attachments for the timeline", async () => {
    const send = vi.fn(async () => ({}));
    const api = { agents: { ref: () => ({ send }) } } as unknown as PaseoApi;
    const onStart = vi.fn(async () => {});
    await deliverOutgoing({ api, agentId: "chat", sessionKey: "agent:local:chat", isLocal: true, message: { text: "  hello  ", attachments: [image("a")] }, sendBehavior: "steer", onStart });
    expect(onStart).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    const [text, options] = send.mock.calls[0] as unknown as [string, { messageId: string; activeTurnBehavior: string; images: unknown[] }];
    expect(text).toBe("hello");
    expect(options.activeTurnBehavior).toBe("steer");
    expect(options.images).toHaveLength(1);
    expect(sentAttachments("agent:local:chat", { text, messageId: options.messageId })).toHaveLength(1);
  });

  it("starts a new chat with the first message when no agent exists yet", async () => {
    const onStart = vi.fn(async (_message: { text: string; messageId: string; images: unknown[]; attachments: unknown[] }) => {});
    await deliverOutgoing({ api: null, agentId: null, sessionKey: "new:local:bot", isLocal: true, message: { text: "first", attachments: [note("n")] }, sendBehavior: "queue", onStart });
    expect(onStart).toHaveBeenCalledTimes(1);
    const message = onStart.mock.calls[0]![0];
    expect(message.text).toBe("first");
    expect(message.attachments).toHaveLength(1);
    expect(sentAttachments("new:local:bot", { text: "first", messageId: message.messageId })).toHaveLength(1);
  });

  it("sends a placeholder when only attachments were picked", async () => {
    const onStart = vi.fn(async (_message: { text: string }) => {});
    await deliverOutgoing({ api: null, agentId: null, sessionKey: "new:local:bot", isLocal: false, message: { text: "   ", attachments: [note("n")] }, sendBehavior: "steer", onStart });
    expect(onStart.mock.calls[0]![0].text).toBe("See the attached files.");
  });

  it("queues, takes, and requeues messages per chat", () => {
    const first = { id: "m1", text: "one", attachments: [] };
    const second = { id: "m2", text: "two", attachments: [] };
    queueMessage("chat", first);
    queueMessage("chat", second);
    expect(readQueued("chat").map((item) => item.id)).toEqual(["m1", "m2"]);
    expect(readQueued("other")).toEqual([]);

    expect(takeQueuedMessage("chat", "m1")?.text).toBe("one");
    expect(readQueued("chat").map((item) => item.id)).toEqual(["m2"]);

    requeueFront("chat", { ...first, text: "retry" });
    expect(readQueued("chat").map((item) => item.text)).toEqual(["retry", "two"]);
  });

  it("matches a sent message by client id before falling back to text, within its chat", () => {
    rememberSent("chat", "server-id", "hello", [image("a")]);
    expect(sentAttachments("chat", { text: "hello", clientMessageId: "server-id" })).toHaveLength(1);
    expect(sentAttachments("chat", { text: "hello" })).toHaveLength(1);
    expect(sentAttachments("chat", { text: "other" })).toHaveLength(0);
    expect(sentAttachments("other", { text: "hello" })).toHaveLength(0);
  });

  it("moves a new chat's remembered sends to the started chat", () => {
    rememberSent("new:local:bot", "m1", "hello", [note("n")]);
    moveSentAttachments("new:local:bot", "agent:local:agent-1");
    expect(sentAttachments("new:local:bot", { text: "hello" })).toHaveLength(0);
    expect(sentAttachments("agent:local:agent-1", { text: "hello" })).toHaveLength(1);
  });
});
