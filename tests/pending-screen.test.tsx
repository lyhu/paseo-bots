import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PendingScreen } from "../client/PendingScreen";
import type { Bot } from "../shared/bot";
import type { PendingWork } from "../server/pending";
import type { Gate, GateStatus, Task, TaskStatus } from "../shared/tasks";

const loadPending = vi.hoisted(() => vi.fn());
const loadTasks = vi.hoisted(() => vi.fn());
// 按 RPC 名称分流，避免待处理列表与任务列表共用同一个 mock。
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (rpc: { name: string }) => (rpc.name === "bots.tasks.list" ? loadTasks : loadPending),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  ScrollView: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  Pressable: ({ children, ...props }: { children: ReactNode | ((state: { pressed: boolean }) => ReactNode) }) => (typeof children === "function" ? children({ pressed: false }) : children),
  Text: "Text",
  View: "View",
}));
vi.mock("../client/typography", () => ({ ui: (size: number) => size }));
vi.mock("../client/native", () => ({
  CONTENT_MAX_WIDTH: 720,
  errorText: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  nativeTokens: () => ({ interactionHighlight: "highlight" }),
  useHover: () => ({ hovered: false, hoverProps: {} }),
}));
vi.mock("../client/ui/Tooltip", () => ({ tooltip: () => ({}) }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot: Bot = { id: "bot-1", name: "Atlas", hostId: null, archived: false } as Bot;

const work: PendingWork = {
  generatedAt: "2026-11-18T08:00:00.000Z",
  coverage: { permissions: true, proposals: true, interactions: true },
  remoteSkipped: 0,
  items: [
    { botId: "bot-1", agentId: "chat-1", kind: "permission", requestId: "perm-1", title: "Run the test suite", createdAt: null },
    { botId: "bot-1", agentId: "chat-2", kind: "proposal", requestId: "p-aaaaaaaaaa", title: "Weekly report skill", createdAt: "2026-11-18T07:40:00.000Z" },
  ],
};

type TasksWork = { tasks: Task[]; gates: Gate[] };
const noTasks: TasksWork = { tasks: [], gates: [] };

function task(patch: Pick<Task, "taskId" | "objective" | "status"> & Partial<Task>): Task {
  return {
    context: "",
    targetBotId: "bot-1",
    requester: { kind: "user" },
    requestKey: null,
    dependsOn: [],
    maxAttempts: 3,
    blockedReason: null,
    result: null,
    acceptance: null,
    activeDispatchId: null,
    attempts: [],
    gates: [],
    createdAt: "2026-11-18T06:00:00.000Z",
    updatedAt: "2026-11-18T06:00:00.000Z",
    ...patch,
  };
}

function attempt(dispatchId: string, agentId: string, index = 1) {
  return {
    dispatchId,
    taskId: "t-aaaaaaaaaaaa",
    index,
    agentId,
    placement: { kind: "bot-home" as const },
    state: "failed" as const,
    retryOf: null,
    startedAt: "2026-11-18T06:05:00.000Z",
    settledAt: "2026-11-18T06:10:00.000Z",
    heartbeatAt: null,
  };
}

function gate(patch: Pick<Gate, "gateId" | "question" | "status"> & Partial<Gate>): Gate {
  return {
    taskId: "t-aaaaaaaaaaaa",
    options: [],
    interactionId: "i-1",
    chatId: null,
    resolution: null,
    createdAt: "2026-11-18T07:00:00.000Z",
    ...patch,
  };
}

/** Concatenated visible text, so a sentence split across children still matches. */
function flatten(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(flatten).join("");
  if (node && typeof node === "object" && "children" in node) return flatten((node as { children: unknown }).children);
  return "";
}

let root: ReactTestRenderer | undefined;
beforeEach(() => {
  loadPending.mockReset();
  loadTasks.mockReset();
});
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; });

async function render(
  next: PendingWork,
  props: Partial<Parameters<typeof PendingScreen>[0]> = {},
  tasks: TasksWork | Error = noTasks,
) {
  loadPending.mockResolvedValue(next);
  if (tasks instanceof Error) loadTasks.mockRejectedValue(tasks);
  else loadTasks.mockResolvedValue(tasks);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const onOpen = vi.fn();
  await act(async () => {
    root = create(
      <QueryClientProvider client={client}>
        <PendingScreen colors={{} as never} bots={[bot]} compact={false} bottomInset={0} onOpen={onOpen} {...props} />
      </QueryClientProvider>,
    );
  });
  // The first page arrives on a microtask; let the queries publish it.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const text = () => flatten(root!.toJSON());
  const rows = () => root!.root.findAll((node) => typeof node.props.accessibilityLabel === "string" && typeof node.props.onPress === "function");
  return { onOpen, client, text, rows };
}

describe("pending work list", () => {
  it("groups every waiting item under its kind and opens the chat it came from", async () => {
    const screen = await render(work);
    expect(screen.text()).toContain("Run the test suite");
    expect(screen.text()).toContain("Weekly report skill");
    expect(screen.rows()).toHaveLength(2);
    await act(async () => { screen.rows()[0]!.props.onPress(); });
    expect(screen.onOpen).toHaveBeenCalledWith(expect.objectContaining({ kind: "permission", agentId: "chat-1" }));
  });

  it("says nothing needs the user when every source is complete and empty", async () => {
    const screen = await render({ ...work, items: [] });
    expect(screen.text()).toContain("Nothing needs you right now");
    expect(screen.text()).not.toContain("incomplete");
  });

  it("marks an unreadable source as incomplete instead of showing a shorter list silently", async () => {
    const screen = await render({ ...work, coverage: { permissions: true, proposals: false, interactions: true } });
    expect(screen.text()).toContain("These sources couldn");
    expect(screen.text()).toContain("Proposal");
    expect(screen.text()).toContain("The list is incomplete");
  });

  it("tells the reader when bots on another host were left out", async () => {
    const screen = await render({ ...work, remoteSkipped: 2 });
    expect(screen.text()).toContain("2");
    expect(screen.text()).toContain("bots run on another host");
  });

  it("keeps the last good list visible when a refresh fails", async () => {
    const screen = await render(work);
    loadPending.mockRejectedValueOnce(new Error("host went away"));
    await act(async () => { await screen.client.refetchQueries().catch(() => {}); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.text()).toContain("Run the test suite");
    expect(screen.text()).toContain("host went away");
  });
});

describe("task and gate rows", () => {
  const failed = task({
    taskId: "t-failed000001",
    objective: "Fix the build",
    status: "failed" as TaskStatus,
    attempts: [attempt("d-failed000001", "chat-worker")],
    updatedAt: "2026-11-18T07:00:00.000Z",
  });
  const blocked = task({
    taskId: "t-blocked00001",
    objective: "Report on sales",
    status: "blocked" as TaskStatus,
    requester: { kind: "bot", botId: "bot-2", agentId: "chat-requester" },
    attempts: [attempt("d-blocked00001", "chat-worker-2")],
    updatedAt: "2026-11-18T06:30:00.000Z",
  });
  const waiting = task({
    taskId: "t-waiting00001",
    objective: "Waiting task with no chat",
    status: "waiting-gate" as TaskStatus,
    updatedAt: "2026-11-18T08:00:00.000Z",
  });
  const completed = task({
    taskId: "t-completed001",
    objective: "Finished task",
    status: "completed" as TaskStatus,
    attempts: [attempt("d-completed001", "chat-done")],
    updatedAt: "2026-11-18T09:00:00.000Z",
  });
  const tasks: TasksWork = {
    tasks: [failed, blocked, waiting, completed],
    gates: [
      gate({ gateId: "g-pending00001", taskId: failed.taskId, question: "Ship the release?", status: "pending" as GateStatus, chatId: "chat-gate", createdAt: "2026-11-18T07:30:00.000Z" }),
      gate({ gateId: "g-resolved0001", taskId: failed.taskId, question: "Already answered", status: "resolved" as GateStatus, chatId: "chat-old", createdAt: "2026-11-18T08:30:00.000Z" }),
    ],
  };

  it("renders attention tasks and pending gates, but never resolved gates or settled tasks", async () => {
    const screen = await render({ ...work, items: [] }, {}, tasks);
    expect(screen.text()).toContain("Tasks needing attention");
    expect(screen.text()).toContain("Decision gates");
    expect(screen.text()).toContain("Fix the build");
    expect(screen.text()).toContain("Report on sales");
    expect(screen.text()).toContain("Ship the release?");
    expect(screen.text()).not.toContain("Waiting task with no chat");
    expect(screen.text()).not.toContain("Finished task");
    expect(screen.text()).not.toContain("Already answered");
    expect(screen.rows()).toHaveLength(3);
  });

  it("opens the worker chat of a finished user task through its last attempt", async () => {
    const screen = await render({ ...work, items: [] }, {}, tasks);
    const row = screen.rows().find((node) => String(node.props.accessibilityLabel).startsWith("Fix the build,"));
    expect(row).toBeDefined();
    await act(async () => { row!.props.onPress(); });
    expect(screen.onOpen).toHaveBeenCalledWith(expect.objectContaining({ botId: "bot-1", agentId: "chat-worker" }));
  });

  it("opens the requester bot chat before the worker chat", async () => {
    const screen = await render({ ...work, items: [] }, {}, tasks);
    const row = screen.rows().find((node) => String(node.props.accessibilityLabel).startsWith("Report on sales,"));
    expect(row).toBeDefined();
    await act(async () => { row!.props.onPress(); });
    expect(screen.onOpen).toHaveBeenCalledWith(expect.objectContaining({ botId: "bot-2", agentId: "chat-requester" }));
  });

  it("opens a gate in the chat recorded on the gate", async () => {
    const screen = await render({ ...work, items: [] }, {}, tasks);
    const row = screen.rows().find((node) => String(node.props.accessibilityLabel).startsWith("Ship the release?,"));
    expect(row).toBeDefined();
    await act(async () => { row!.props.onPress(); });
    expect(screen.onOpen).toHaveBeenCalledWith(expect.objectContaining({ botId: "bot-1", agentId: "chat-gate" }));
  });

  it("shows the pending list and a warning when the task query fails", async () => {
    const screen = await render(work, {}, new Error("task store down"));
    expect(screen.text()).toContain("Run the test suite");
    expect(screen.text()).toContain("Couldn't load tasks and decision gates");
    expect(screen.text()).toContain("task store down");
    expect(screen.text()).not.toContain("Nothing needs you right now");
  });
});
