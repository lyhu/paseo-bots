import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOT_LABEL } from "../shared/bot";
import { TaskSchema } from "../shared/tasks";
import { pluginDataPath } from "../server/bot-home";
import { listPendingWork } from "../server/pending";
import { fakeHost, makeBot } from "./helpers";

let home: string;
const previousHome = process.env.PASEO_HOME;

beforeEach(async () => {
  const temporary = process.env.HS_TEMP || join(homedir(), "Temp");
  await mkdir(temporary, { recursive: true });
  home = await mkdtemp(join(temporary, "paseo-pending-"));
  process.env.PASEO_HOME = home;
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.PASEO_BOTS_TASKS;
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

interface FakeAgent {
  id: string;
  pendingPermissions: { id: string; kind: string; name: string; title?: string }[];
}

function fakePaseo(entries: Record<string, FakeAgent[]>) {
  return {
    agents: {
      list: async (options: { filter: { labels: Record<string, string> } }) => {
        const botId = options.filter.labels[BOT_LABEL]!;
        return {
          entries: (entries[botId] ?? []).map((agent) => ({
            agent: { id: agent.id, labels: { [BOT_LABEL]: botId }, pendingPermissions: agent.pendingPermissions },
          })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
    },
  } as never;
}

const interactionCard = (id: string, botId: string, agentId: string, status = "pending") => ({
  id,
  botId,
  agentId,
  spec: { kind: "draft", title: "Reply to Ada", text: "Hello Ada." },
  status,
  response: null,
  createdAt: "2026-09-27T00:00:00.000Z",
  resolvedAt: status === "pending" ? null : "2026-09-27T01:00:00.000Z",
  error: null,
});

const proposalRecord = (id: string, botId: string, status = "pending") => ({
  id,
  botId,
  agentId: "chat-proposal",
  kind: "skill",
  status,
  createdAt: "2026-09-27T02:00:00.000Z",
  resolvedAt: status === "pending" ? null : "2026-09-27T03:00:00.000Z",
  data: { name: "weekly-report", description: "Weekly report", text: "---\nname: weekly-report\n---\n" },
});

async function writeInteraction(card: ReturnType<typeof interactionCard>): Promise<void> {
  const directory = join(pluginDataPath(), "interactions");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${card.id}.json`), JSON.stringify(card), "utf8");
}

async function writeProposals(proposals: ReturnType<typeof proposalRecord>[]): Promise<void> {
  await mkdir(pluginDataPath(), { recursive: true });
  await writeFile(join(pluginDataPath(), "proposals.json"), JSON.stringify({ proposals }), "utf8");
}

describe("pending list RPC data", () => {
  it("collects pending permissions, proposals and interactions with full coverage", async () => {
    const host = fakeHost([makeBot({ id: "bot-1", name: "Inbox" }), makeBot({ id: "bot-remote", hostId: "another-host" })]);
    host.attach(fakePaseo({
      "bot-1": [
        { id: "chat-1", pendingPermissions: [{ id: "perm-1", kind: "tool", name: "Bash", title: "Run tests" }] },
        { id: "chat-empty", pendingPermissions: [] },
      ],
    }));
    await writeInteraction(interactionCard("i-123456789012345678901234", "bot-1", "chat-card"));
    await writeInteraction(interactionCard("i-aaaaaaaaaaaaaaaaaaaaaaaa", "bot-1", "chat-card", "answered"));
    await writeProposals([proposalRecord("p-aaaaaaaaaa", "bot-1"), proposalRecord("p-bbbbbbbbbb", "bot-1", "accepted")]);

    const result = await listPendingWork(host);
    expect(result.coverage).toEqual({ permissions: true, proposals: true, interactions: true, tasks: true, gates: true });
    expect(result.remoteSkipped).toBe(1);
    expect(result.items.map((item) => `${item.kind}:${item.requestId}`).sort()).toEqual([
      "interaction:i-123456789012345678901234",
      "permission:perm-1",
      "proposal:p-aaaaaaaaaa",
    ]);
    const permission = result.items.find((item) => item.kind === "permission")!;
    expect(permission).toMatchObject({ botId: "bot-1", agentId: "chat-1", title: "Run tests", createdAt: null });
  });

  it("marks only the unreadable source as missing and keeps the rest", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const host = fakeHost([makeBot({ id: "bot-1" })]);
    host.attach(fakePaseo({ "bot-1": [{ id: "chat-1", pendingPermissions: [{ id: "perm-1", kind: "tool", name: "Bash", title: "Run tests" }] }] }));
    await writeInteraction(interactionCard("i-123456789012345678901234", "bot-1", "chat-card"));
    await mkdir(pluginDataPath(), { recursive: true });
    await writeFile(join(pluginDataPath(), "proposals.json"), "not json", "utf8");

    const result = await listPendingWork(host);
    expect(result.coverage).toEqual({ permissions: true, proposals: false, interactions: true, tasks: true, gates: true });
    expect(result.items.map((item) => item.kind).sort()).toEqual(["interaction", "permission"]);
  });

  it("leaves out proposals and cards of a bot that is no longer installed", async () => {
    const host = fakeHost([makeBot({ id: "bot-1" })]);
    host.attach(fakePaseo({ "bot-1": [] }));
    await writeProposals([proposalRecord("p-aaaaaaaaaa", "bot-1"), proposalRecord("p-cccccccccc", "bot-gone")]);
    await writeInteraction(interactionCard("i-123456789012345678901234", "bot-gone", "chat-card"));

    const result = await listPendingWork(host);
    expect(result.coverage).toEqual({ permissions: true, proposals: true, interactions: true, tasks: true, gates: true });
    expect(result.items.map((item) => `${item.botId}:${item.requestId}`)).toEqual(["bot-1:p-aaaaaaaaaa"]);
  });

  it("filters by bot id without reading other bots' chats", async () => {
    const host = fakeHost([makeBot({ id: "bot-1" }), makeBot({ id: "bot-2" })]);
    const list = vi.fn(async (options: { filter: { labels: Record<string, string> } }) => ({
      entries: [{ agent: { id: `chat-${options.filter.labels[BOT_LABEL]}`, labels: {}, pendingPermissions: [{ id: "perm-1", kind: "tool", name: "Bash" }] } }],
      pageInfo: { hasMore: false, nextCursor: null },
    }));
    host.attach({ agents: { list } } as never);
    await writeProposals([proposalRecord("p-aaaaaaaaaa", "bot-1"), proposalRecord("p-bbbbbbbbbb", "bot-2")]);

    const result = await listPendingWork(host, "bot-2");
    expect(list).toHaveBeenCalledTimes(1);
    expect(list.mock.calls[0]![0].filter.labels[BOT_LABEL]).toBe("bot-2");
    expect(result.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ botId: "bot-2", kind: "permission", agentId: "chat-bot-2" }),
      expect.objectContaining({ botId: "bot-2", kind: "proposal", requestId: "p-bbbbbbbbbb" }),
    ]));
    expect(result.items.every((item) => item.botId === "bot-2")).toBe(true);
  });

  it("aggregates attention tasks and pending gates, leaving out a deleted bot's rows", async () => {
    process.env.PASEO_BOTS_TASKS = "1";
    const host = fakeHost([makeBot({ id: "bot-1" })]);
    host.attach(fakePaseo({ "bot-1": [] }));
    const at = "2026-09-27T04:00:00.000Z";
    const tasks = [
      TaskSchema.parse({
        taskId: "t-failed000001",
        objective: "Fix the build",
        targetBotId: "bot-1",
        requester: { kind: "user" },
        requestKey: null,
        result: null,
        status: "failed",
        activeDispatchId: "d-aaaaaaaaaaaa",
        attempts: [{ dispatchId: "d-aaaaaaaaaaaa", taskId: "t-failed000001", index: 1, agentId: "chat-worker", placement: { kind: "bot-home" }, state: "failed", retryOf: null, startedAt: at, settledAt: at, heartbeatAt: null }],
        createdAt: at,
        updatedAt: at,
      }),
      TaskSchema.parse({
        taskId: "t-gone00000001",
        objective: "Deleted requester",
        targetBotId: "bot-gone",
        requester: { kind: "user" },
        requestKey: null,
        result: null,
        status: "failed",
        activeDispatchId: "d-bbbbbbbbbbbb",
        attempts: [{ dispatchId: "d-bbbbbbbbbbbb", taskId: "t-gone00000001", index: 1, agentId: "chat-gone", placement: { kind: "bot-home" }, state: "failed", retryOf: null, startedAt: at, settledAt: at, heartbeatAt: null }],
        createdAt: at,
        updatedAt: at,
      }),
      TaskSchema.parse({
        taskId: "t-gated0000001",
        objective: "Ask before shipping",
        targetBotId: "bot-1",
        requester: { kind: "user" },
        requestKey: null,
        result: null,
        status: "waiting-gate",
        activeDispatchId: null,
        gates: [{ gateId: "g-aaaaaaaaaaaa", taskId: "t-gated0000001", question: "Ship the release?", status: "pending", interactionId: "i-1", chatId: "chat-gate", resolution: null, createdAt: at }],
        createdAt: at,
        updatedAt: at,
      }),
    ];
    await mkdir(pluginDataPath(), { recursive: true });
    await writeFile(join(pluginDataPath(), "tasks.json"), JSON.stringify(tasks), "utf8");

    const result = await listPendingWork(host);
    expect(result.coverage).toEqual({ permissions: true, proposals: true, interactions: true, tasks: true, gates: true });
    expect(result.items.map((item) => `${item.kind}:${item.requestId}`)).toEqual([
      "task:t-failed000001",
      "gate:g-aaaaaaaaaaaa",
    ]);
    expect(result.items.find((item) => item.kind === "gate")).toMatchObject({ botId: "bot-1", agentId: "chat-gate", detail: "Ask before shipping" });
    expect(result.items.some((item) => item.requestId === "t-gone00000001")).toBe(false);
  });
});
