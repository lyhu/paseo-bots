import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChat, type ChatState } from "../client/useChat";
import { clearTimelineCache } from "../client/chat/timeline-cache";
import type { PaseoApi } from "../client/paseo";

const restoreCards = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: () => restoreCards }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const entry = (seq: number, type = "assistant_message", text = `item ${seq}`) => ({
  provider: "claude", seqStart: seq, seqEnd: seq, timestamp: "2026-11-15T12:00:00Z", item: { type, text },
});

interface Chat {
  entries: ReturnType<typeof entry>[];
  epoch: string;
  gate: Promise<void> | null;
  open(): void;
}

interface Call {
  agentId: string;
  direction: string;
}

/** One host, whose chats each answer with their own window and can be held back. */
function makeApi() {
  const chats = new Map<string, Chat>();
  const calls: Call[] = [];
  const chatOf = (agentId: string): Chat => {
    const existing = chats.get(agentId);
    if (existing) return existing;
    const chat: Chat = {
      entries: [],
      epoch: "e1",
      gate: null,
      open: () => {},
    };
    chats.set(agentId, chat);
    return chat;
  };
  const hold = (agentId: string): (() => void) => {
    const chat = chatOf(agentId);
    let release!: () => void;
    chat.gate = new Promise<void>((resolve) => { release = resolve; });
    return () => {
      const gate = chat.gate;
      chat.gate = null;
      chat.open();
      void gate;
      release();
    };
  };
  const api = {
    agents: {
      ref: (agentId: string) => {
        const handle = {
          current: () => null,
          subscribe: () => () => {},
          refresh: async () => null,
          timeline: {
            subscribe: () => () => {},
            refetch: async (options: { direction: "tail" | "after" | "before"; cursor?: { epoch: string; seq: number }; limit: number }) => {
              calls.push({ agentId, direction: options.direction });
              const gate = chatOf(agentId).gate;
              if (gate) await gate;
              const chat = chatOf(agentId);
              const all = chat.entries;
              const selected = options.direction === "tail"
                ? all.slice(-options.limit)
                : options.direction === "after"
                  ? all.filter((item) => item.seqStart > (options.cursor?.seq ?? 0)).slice(0, options.limit)
                  : all.filter((item) => item.seqStart < (options.cursor?.seq ?? Number.POSITIVE_INFINITY)).slice(-options.limit);
              const cursor = (item: ReturnType<typeof entry> | undefined) => (item ? { epoch: chat.epoch, seq: item.seqStart } : null);
              return {
                entries: selected,
                epoch: chat.epoch,
                startCursor: cursor(selected[0]),
                endCursor: cursor(selected.at(-1)),
                hasOlder: !!selected[0] && selected[0].seqStart > (all[0]?.seqStart ?? 0),
                hasNewer: false,
                reset: false,
                staleCursor: false,
                gap: false,
                error: null,
                agent: null,
              };
            },
          },
        };
        return handle;
      },
    },
  } as unknown as PaseoApi;
  return { api, chatOf, calls, hold };
}

/** The visible text of each entry, in order. */
const texts = (state: ChatState): (string | undefined)[] => state.entries.map((entry) => (entry.item as { text?: string }).text);

let root: ReactTestRenderer | undefined;
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; restoreCards.mockReset(); clearTimelineCache(); });
beforeEach(() => clearTimelineCache());

async function openChat(api: PaseoApi, initial: { agentId: string; hostKey: string }) {
  let state!: ChatState;
  function Harness({ agentId, hostKey }: { agentId: string; hostKey: string }) {
    state = useChat(api, agentId, true, hostKey);
    return null;
  }
  const render = (next: { agentId: string; hostKey: string }) => <Harness agentId={next.agentId} hostKey={next.hostKey} />;
  await act(async () => { root = create(render(initial)); });
  return {
    state: () => state,
    go: async (next: { agentId: string; hostKey: string }) => { await act(async () => root!.update(render(next))); },
  };
}

describe("returning to a chat", () => {
  it("shows the chat's own last window while the network is still answering, without reloading pages", async () => {
    const world = makeApi();
    world.chatOf("a").entries = [entry(1, "user_message", "prompt a"), entry(2, "assistant_message", "answer a")];
    world.chatOf("b").entries = [entry(1, "user_message", "prompt b")];
    const chat = await openChat(world.api, { agentId: "a", hostKey: "h1" });
    expect(texts(chat.state())).toEqual(["prompt a", "answer a"]);

    const releaseA = world.hold("a");
    await chat.go({ agentId: "b", hostKey: "h1" });
    expect(texts(chat.state())).toEqual(["prompt b"]);

    await chat.go({ agentId: "a", hostKey: "h1" });
    // Before the held-back tail page arrives, A's history is already on screen.
    expect(chat.state().loading).toBe(false);
    expect(texts(chat.state())).toEqual(["prompt a", "answer a"]);
    expect(JSON.stringify(chat.state().entries)).not.toContain("prompt b");

    await act(async () => releaseA());
    expect(texts(chat.state())).toEqual(["prompt a", "answer a"]);
    expect(world.calls.filter((call) => call.agentId === "a" && call.direction === "before")).toHaveLength(0);
  });

  it("keeps a first open on the loading path until the timeline answers", async () => {
    const world = makeApi();
    world.chatOf("a").entries = [entry(1, "user_message", "first prompt")];
    const release = world.hold("a");
    const chat = await openChat(world.api, { agentId: "a", hostKey: "h1" });
    expect(chat.state().loading).toBe(true);
    expect(chat.state().entries).toEqual([]);
    await act(async () => release());
    expect(chat.state().loading).toBe(false);
    expect(texts(chat.state())).toEqual(["first prompt"]);
  });

  it("discards a snapshot from another epoch instead of mixing two histories", async () => {
    const world = makeApi();
    world.chatOf("a").entries = [entry(1, "user_message", "old prompt"), entry(2, "assistant_message", "old answer")];
    const chat = await openChat(world.api, { agentId: "a", hostKey: "h1" });
    world.chatOf("b").entries = [entry(1, "user_message", "other chat")];
    await chat.go({ agentId: "b", hostKey: "h1" });

    const releaseA = world.hold("a");
    world.chatOf("a").entries = [entry(1, "user_message", "new prompt"), entry(2, "assistant_message", "new answer")];
    world.chatOf("a").epoch = "e2";
    await chat.go({ agentId: "a", hostKey: "h1" });
    expect(texts(chat.state())).toEqual(["old prompt", "old answer"]);

    await act(async () => releaseA());
    expect(texts(chat.state())).toEqual(["new prompt", "new answer"]);
    expect(JSON.stringify(chat.state().entries)).not.toContain("old ");
    expect(world.calls.filter((call) => call.agentId === "a" && call.direction === "before")).toHaveLength(0);
  });

  it("never shows a snapshot from another host, even for the same agent id", async () => {
    const world = makeApi();
    world.chatOf("a").entries = [entry(1, "user_message", "on the local host")];
    const chat = await openChat(world.api, { agentId: "a", hostKey: "h1" });
    expect(chat.state().entries).toHaveLength(1);

    const release = world.hold("a");
    world.chatOf("a").entries = [entry(1, "user_message", "on the remote host")];
    await chat.go({ agentId: "a", hostKey: "h2" });
    // A different host's copy is a different chat: no warm hit, so it waits.
    expect(chat.state().loading).toBe(true);
    await act(async () => release());
    expect(texts(chat.state())).toEqual(["on the remote host"]);
  });
});
