import { act, create } from "react-test-renderer";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProjectsSection } from "../client/panel/ProjectsSection";
import { ActivitySchema, type Activity, DispatchSchema, ProjectLinkSchema, type Dispatch } from "../shared/projects";
import { projectsUnlinkRpc, projectsUpdateRpc } from "../shared/rpc";
import { makeBot, NOW } from "./helpers";

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: (definition: object) => definition,
  useRpc: ({ name }: { name: string }) => name === projectsUpdateRpc.name ? update : name === projectsUnlinkRpc.name ? unlink : vi.fn(),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey }: { queryKey: string[] }) => queryKey[1] === "projects" ? list : discovery,
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  SettingsSection: ({ children, trailing }: { children: ReactNode; trailing?: ReactNode }) => <>{trailing}{children}</>,
  SettingsCard: "SettingsCard", SettingsRow: "SettingsRow", Modal: Object.assign(({ children }: { children: ReactNode }) => children, { Content: "ModalContent" }),
  useToast: () => ({ error: vi.fn() }),
}));
vi.mock("../client/panel/controls", () => ({
  SheetActions: ({ children, leading }: { children: ReactNode; leading?: ReactNode }) => <>{leading}{children}</>,
  Alert: "Alert", Button: "Button", CardNote: "CardNote", DrillRow: "DrillRow", SectionLink: "SectionLink", InputField: "InputField", TextAreaField: "TextAreaField", StatusBadge: "StatusBadge", Switch: "Switch",
}));
vi.mock("react-native", () => ({ Text: "Text", View: "View" }));
vi.mock("../client/data", () => ({ useBotHost: () => ({ isLocal: true }) }));
vi.mock("../client/native", () => ({ errorText: (error: Error) => error.message, confirmDialog: async () => true }));
vi.mock("../client/typography", () => ({ ui: (size: number) => size }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const update = vi.fn();
const unlink = vi.fn();
const link = ProjectLinkSchema.parse({ id: "lnk_12345678", botId: "bot-1", serverId: "host", projectId: "p", projectName: "Acme", env: "dev", createdAt: NOW, updatedAt: NOW });
const dispatch = DispatchSchema.parse({
  id: "dsp_0000000000000001", botId: link.botId, idempotencyKey: "", digest: "", chatId: "chat", linkId: link.id,
  serverId: "host", workspaceId: "ws", agentId: "agent", title: "Build", state: "running", createdAt: NOW, updatedAt: NOW,
});
const list = { data: { links: [link], dispatches: [] as Dispatch[], activity: [] as Activity[] }, error: null as Error | null, refetch: vi.fn() };
const discovery = { error: new Error("Search failed"), refetch: vi.fn() };
const panel = () => <ProjectsSection {...{ colors: {}, bot: makeBot() } as Parameters<typeof ProjectsSection>[0]} />;
let root: ReturnType<typeof create>;
const control = (label: string) => root.root.findByProps({ label });
const press = async (label: string) => act(async () => { control(label).props.onPress(); });

beforeEach(() => {
  vi.clearAllMocks();
  list.error = null;
  list.data = { links: [link], dispatches: [], activity: [] };
});
afterEach(async () => { await act(async () => root.unmount()); });

it("shows the panel as the source of manual links", async () => {
  list.data.activity = [ActivitySchema.parse({ id: "a", botId: link.botId, linkId: link.id, serverId: link.serverId, kind: "linked", source: "panel", at: NOW })];
  await act(async () => { root = create(panel()); });
  expect(root.root.findAll((node) => typeof node.props.children === "string" && node.props.children.includes("by the user in the panel"))).toHaveLength(1);
});

it("saves only edits against their opening values after a background refresh", async () => {
  await act(async () => { root = create(panel()); });
  await press("Acme@dev");
  expect(control("Save").props.disabled).toBe(true);
  await act(async () => { control("Environment label").props.onChangeText("prod"); });
  list.data.links = [{ ...link, env: "stage", notes: "Bot's new notes" }];
  await act(async () => root.update(panel()));
  await press("Save");
  expect(update).toHaveBeenCalledWith({ id: link.id, patch: { env: "prod" }, expected: { env: "dev" } });
});

it("blocks unlink while an agent is active, then asks the server to recheck without force", async () => {
  list.data.dispatches = [dispatch];
  await act(async () => { root = create(panel()); });
  await press("Acme@dev");
  expect(control("Unlink").props.disabled).toBe(true);
  list.data.dispatches = [];
  await act(async () => root.update(panel()));
  await press("Unlink");
  expect(unlink).toHaveBeenCalledWith({ id: link.id });
});

it("identifies the dispatch and approval request even when their titles repeat", async () => {
  list.data.dispatches = [{ ...dispatch, state: "needs_input", pendingPermission: { title: "Approve", id: "req-2" } }];
  await act(async () => { root = create(panel()); });
  await press("Build");
  const detail = root.root.findByType("ModalContent" as never);
  expect(detail.findByType("Text" as never).props.children).toContain(dispatch.id);
  expect(detail.findByType("Alert" as never).props.description).toBe("Approve [request req-2]");
});

it("shows the full reply, failure reason and orphan report on opening an agent", async () => {
  list.data.dispatches = [{ ...dispatch, state: "failed", lastReply: "Partial output", stateReason: "Disk full", notices: [{ messageId: "one", state: "failed", sent: false, orphaned: true, at: NOW, text: "Lost report" }] }];
  await act(async () => { root = create(panel()); });
  await press("Build");
  const detail = root.root.findByType("ModalContent" as never);
  expect(detail.findByProps({ children: "Partial output" })).toBeTruthy();
  expect(detail.findByProps({ description: "Disk full" })).toBeTruthy();
  expect(detail.findByProps({ description: "Lost report" })).toBeTruthy();
});

it("reports query failures and retries an unchanged search", async () => {
  list.error = new Error("List failed");
  await act(async () => { root = create(panel()); });
  await act(async () => root.root.findByProps({ description: "List failed" }).props.onAction());
  expect(list.refetch).toHaveBeenCalledOnce();
  list.error = null;
  await act(async () => root.update(panel()));
  await press("Find projects");
  expect(root.root.findByProps({ description: "Search failed" })).toBeTruthy();
  await press("Search");
  expect(discovery.refetch).toHaveBeenCalledOnce();
});

it("validates the agent limit and saves limit and provider against their opening values", async () => {
  await act(async () => { root = create(panel()); });
  await press("Acme@dev");
  expect(control("Agents at once").props).toMatchObject({ initialValue: "3", error: undefined });
  await act(async () => { control("Agents at once").props.onChangeText("9"); });
  expect(control("Agents at once").props.error).toBe("Enter a whole number from 1 to 8");
  expect(control("Save").props.disabled).toBe(true);
  await act(async () => { control("Agents at once").props.onChangeText("2.5"); });
  expect(control("Save").props.disabled).toBe(true);
  await act(async () => { control("Agents at once").props.onChangeText("2"); });
  await act(async () => { control("Agent provider").props.onChangeText(" codex "); });
  expect(control("Save").props.disabled).toBe(false);
  await press("Save");
  expect(update).toHaveBeenCalledWith({ id: link.id, patch: { maxConcurrentAgents: 2, provider: "codex" }, expected: { maxConcurrentAgents: 3, provider: null } });
});
