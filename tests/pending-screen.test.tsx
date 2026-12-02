import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PendingScreen } from "../client/PendingScreen";
import type { Bot } from "../shared/bot";
import type { PendingWork } from "../server/pending";

const loadPending = vi.hoisted(() => vi.fn());
// 整个页面只允许一次 pendingListRpc；若还有别的 RPC（例如 tasks.list），这里会得到同一个 mock，
// 但任务与 Gate 已经由 server 聚合，不应再发第二次查询。
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => loadPending,
  defineTranslations: (definition: { resources: { en: Record<string, unknown> } }) => ({
    resources: definition.resources,
    message: (key: string) => key,
  }),
  useTranslation: () => ({ locale: "en", t: (key: string) => key }),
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
  coverage: { permissions: true, proposals: true, interactions: true, tasks: true, gates: true },
  remoteSkipped: 0,
  items: [
    { botId: "bot-1", agentId: "chat-1", kind: "permission", requestId: "perm-1", title: "Run the test suite", createdAt: null, status: null, detail: null },
    { botId: "bot-1", agentId: "chat-2", kind: "proposal", requestId: "p-aaaaaaaaaa", title: "Weekly report skill", createdAt: "2026-11-18T07:40:00.000Z", status: null, detail: null },
    { botId: "bot-1", agentId: "chat-worker", kind: "task", requestId: "t-failed000001", title: "Fix the build", createdAt: "2026-11-18T07:00:00.000Z", status: "failed", detail: null },
    { botId: "bot-1", agentId: "chat-gate", kind: "gate", requestId: "g-aaaaaaaaaaaa", title: "Ship the release?", createdAt: "2026-11-18T07:30:00.000Z", status: "pending", detail: "Fix the build" },
  ],
};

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
});
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; });

async function render(
  next: PendingWork,
  props: Partial<Parameters<typeof PendingScreen>[0]> = {},
) {
  loadPending.mockResolvedValue(next);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const onOpen = vi.fn();
  await act(async () => {
    root = create(
      <QueryClientProvider client={client}>
        <PendingScreen colors={{} as never} bots={[bot]} compact={false} bottomInset={0} onOpen={onOpen} {...props} />
      </QueryClientProvider>,
    );
  });
  // The first page arrives on a microtask; let the query publish it.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const text = () => flatten(root!.toJSON());
  const rows = () => root!.root.findAll((node) => typeof node.props.accessibilityLabel === "string" && typeof node.props.onPress === "function");
  return { onOpen, client, text, rows };
}

describe("pending work list", () => {
  it("renders every server-aggregated kind and opens the chat recorded on the item", async () => {
    const screen = await render(work);
    expect(screen.text()).toContain("Run the test suite");
    expect(screen.text()).toContain("Weekly report skill");
    expect(screen.text()).toContain("Fix the build");
    expect(screen.text()).toContain("Ship the release?");
    expect(screen.text()).toContain("Tasks needing attention");
    expect(screen.text()).toContain("Decision gates");
    expect(screen.rows()).toHaveLength(4);
    await act(async () => { screen.rows()[0]!.props.onPress(); });
    expect(screen.onOpen).toHaveBeenCalledWith(expect.objectContaining({ kind: "permission", agentId: "chat-1" }));
  });

  it("opens a task in its worker chat and a gate in the chat recorded on the gate", async () => {
    const screen = await render(work);
    const taskRow = screen.rows().find((node) => String(node.props.accessibilityLabel).startsWith("Fix the build,"));
    const gateRow = screen.rows().find((node) => String(node.props.accessibilityLabel).startsWith("Ship the release?,"));
    expect(taskRow).toBeDefined();
    expect(gateRow).toBeDefined();
    await act(async () => { taskRow!.props.onPress(); });
    expect(screen.onOpen).toHaveBeenCalledWith(expect.objectContaining({ kind: "task", botId: "bot-1", agentId: "chat-worker", status: "failed" }));
    await act(async () => { gateRow!.props.onPress(); });
    expect(screen.onOpen).toHaveBeenCalledWith(expect.objectContaining({ kind: "gate", botId: "bot-1", agentId: "chat-gate" }));
  });

  it("says nothing needs the user when every source is complete and empty", async () => {
    const screen = await render({ ...work, items: [] });
    expect(screen.text()).toContain("Nothing needs you right now");
    expect(screen.text()).not.toContain("incomplete");
  });

  it("marks an unreadable source as incomplete instead of showing a shorter list silently", async () => {
    const screen = await render({ ...work, coverage: { ...work.coverage, proposals: false } });
    expect(screen.text()).toContain("These sources couldn");
    expect(screen.text()).toContain("Proposal");
    expect(screen.text()).toContain("The list is incomplete");
  });

  it("reports tasks as an incomplete source when that read failed", async () => {
    const screen = await render({ ...work, items: [], coverage: { ...work.coverage, tasks: false, gates: false } });
    expect(screen.text()).toContain("Tasks needing attention");
    expect(screen.text()).toContain("Decision gates");
    expect(screen.text()).not.toContain("Nothing needs you right now");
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
