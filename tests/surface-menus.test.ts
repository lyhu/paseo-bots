import { describe, expect, it, vi } from "vitest";

// 菜单模块会间接引入 BotDialogs/原生 UI；这里只关心 entry 构造，替身足够。
vi.mock("react-native", () => ({
  Platform: { OS: "web", select: (options: Record<string, unknown>) => options.web ?? options.default },
  Alert: { alert: vi.fn() },
  AppState: { addEventListener: () => ({ remove: () => undefined }), currentState: "active" },
  NativeModules: {},
  TurboModuleRegistry: { get: () => null, getEnforcing: () => null },
  StyleSheet: { create: (styles: unknown) => styles, flatten: (style: unknown) => style, hairlineWidth: 1 },
  Image: "Image",
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  ActivityIndicator: "ActivityIndicator",
  ScrollView: "ScrollView",
  useWindowDimensions: () => ({ width: 1200, height: 800 }),
}));
vi.mock("@getpaseo/plugin/client/ui", () => {
  const Modal = Object.assign(() => null, { Content: () => null });
  return {
    Icon: "Icon",
    Modal,
    copyText: vi.fn(async () => undefined),
    useToast: () => ({ show: vi.fn(), error: vi.fn() }),
    SettingsAction: "SettingsAction",
    SettingsCard: "SettingsCard",
    SettingsSection: "SettingsSection",
    SettingsSwitch: "SettingsSwitch",
    TextInput: "TextInput",
  };
});
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => vi.fn(),
  // i18n 模块在导入时构造 MESSAGES；这里给出最小替身，避免测试触发宿主文案运行时。
  defineTranslations: () => ({ message: (key: string) => key }),
  useTranslation: () => ({ locale: "en", t: (key: string) => key }),
}));

import { DEFAULT_BOT_LIST_UI, type Bot, type BotGroup, type BotListUi } from "../shared/bot";
import type { PaseoAgent } from "../client/paseo";
import type { MenuEntry, MenuSpec } from "../client/ui/Menu";
import { createSurfaceMenus, type SurfaceMenuDeps } from "../client/surface/menus";
import { makeBot } from "./helpers";

type ItemEntry = Exclude<MenuEntry, { kind: "separator" }>;

const labels = (entries: MenuEntry[]) => entries.map((entry) => (entry.kind === "separator" ? "---" : entry.label));
const item = (entries: MenuEntry[], label: string) => entries.find((entry): entry is ItemEntry => entry.kind !== "separator" && entry.label === label);

/** tanstack 的 getQueryData 是泛型方法，测试里按用到的返回类型收窄即可。 */
const queryClient = (chats: PaseoAgent[] = []) =>
  ({ getQueryData: () => chats, invalidateQueries: async () => undefined }) as unknown as SurfaceMenuDeps["queryClient"];

function setup(overrides: Partial<SurfaceMenuDeps> = {}) {
  const opened: MenuSpec[] = [];
  const dispatch = vi.fn();
  const updateUi = vi.fn();
  const toast = { show: vi.fn(), error: vi.fn() };
  const deps: SurfaceMenuDeps = {
    menu: { open: (spec) => opened.push(spec) },
    queryClient: queryClient(),
    dispatch,
    resolveHost: () => ({ key: "host-1", online: true, api: null }),
    navigation: undefined,
    listUi: DEFAULT_BOT_LIST_UI,
    archivedCount: 0,
    openScreen: undefined,
    toast,
    updateUi,
    updateBot: vi.fn(async () => true),
    flush: vi.fn(async () => undefined),
    commit: vi.fn(async (values) => values),
    select: vi.fn(),
    openPanel: vi.fn(),
    duplicate: vi.fn(async () => undefined),
    removeBot: vi.fn(async () => undefined),
    deleteTeam: vi.fn(async () => true),
    moveBot: () => undefined,
    copy: vi.fn(),
    paneRef: { current: null },
    selectionRef: { current: "" },
    selectionKey: "",
    selection: null,
    ...overrides,
  };
  return { menus: createSurfaceMenus(deps), opened, dispatch, updateUi, toast, deps };
}

const ui = (patch: Partial<BotListUi> = {}): BotListUi => ({ ...DEFAULT_BOT_LIST_UI, ...patch });

describe("Bots surface menus", () => {
  it("builds the bot menu from BotDialogs with the current pin/archive state", () => {
    const bot: Bot = makeBot({ pinned: false, archived: false });
    const { menus, opened, deps } = setup();

    menus.openBotMenu(bot, { x: 10, y: 20, width: 4, height: 4 }, "kebab");

    const spec = opened[0]!;
    expect(spec).toMatchObject({ title: "Bot actions", width: 220, align: "end" });
    expect(labels(spec.entries)).toEqual([
      "Open bot settings",
      "Pin to top",
      "Rename bot",
      "Duplicate",
      "Save as preset",
      "Export",
      "Copy bot ID",
      "---",
      "Archive bot",
      "Delete bot",
    ]);
    // 没有可移动邻居时不显示 Move up / Move down。
    expect(item(spec.entries, "Move up")).toBeUndefined();
    expect(item(spec.entries, "Duplicate")?.pendingLabel).toBe("Duplicating...");
    expect(item(spec.entries, "Delete bot")?.destructive).toBe(true);

    item(spec.entries, "Pin to top")!.onSelect();
    expect(deps.updateBot).toHaveBeenCalledWith("bot-1", { pinned: true });

    // context 菜单左对齐，kebab 右对齐。
    menus.openBotMenu(makeBot({ archived: true }), { x: 0, y: 0, width: 0, height: 0 }, "context");
    expect(opened[1]).toMatchObject({ align: "start" });
    expect(labels(opened[1]!.entries)).toContain("Unarchive bot");
  });

  it("adds Open in Paseo only when navigation, a workspace and an online host are available", () => {
    const openWorkspace = vi.fn();
    const chats = [{ id: "chat-1", workspaceId: "ws-1" }] as unknown as PaseoAgent[];
    const { menus, opened } = setup({
      navigation: { openWorkspace } as never,
      queryClient: queryClient(chats),
    });

    menus.openBotMenu(makeBot(), { x: 0, y: 0, width: 0, height: 0 }, "kebab");
    const entry = item(opened[0]!.entries, "Open in Paseo");
    expect(entry).toBeDefined();
    entry!.onSelect();
    expect(openWorkspace).toHaveBeenCalledWith({ workspaceId: "ws-1", serverId: "host-1" });

    // 离线时即便有 workspace 也不提供。
    const offline = setup({
      navigation: { openWorkspace } as never,
      resolveHost: () => ({ key: "host-1", online: false, api: null }),
      queryClient: queryClient(chats),
    });
    offline.menus.openBotMenu(makeBot(), { x: 0, y: 0, width: 0, height: 0 }, "kebab");
    expect(item(offline.opened[0]!.entries, "Open in Paseo")).toBeUndefined();
  });

  it("keeps the team menu structure and dispatches its actions", () => {
    const group = { id: "team-1", name: "Research", memberIds: [], leadId: null } as unknown as BotGroup;
    const { menus, opened, dispatch, deps } = setup();

    menus.openTeamMenu(group, { x: 1, y: 2, width: 0, height: 0 });

    const spec = opened[0]!;
    expect(spec).toMatchObject({ title: "Team actions", width: 200, align: "end" });
    expect(labels(spec.entries)).toEqual(["Edit team", "Team map", "---", "Delete team"]);
    expect(item(spec.entries, "Delete team")?.destructive).toBe(true);

    item(spec.entries, "Team map")!.onSelect();
    expect(dispatch).toHaveBeenCalledWith({ type: "OPEN_TEAM_MAP" });
    item(spec.entries, "Delete team")!.onSelect();
    expect(deps.deleteTeam).toHaveBeenCalledWith(group);
  });

  it("hides chat move entries for pinned chats or activity order", () => {
    const chat = { id: "chat-1", cwd: "/work" } as unknown as PaseoAgent;
    const pinned = setup({ listUi: ui({ chatSort: "manual" }) });
    pinned.menus.openChatMenu(makeBot(), chat, { x: 0, y: 0, width: 0, height: 0 }, "kebab", { siblings: ["chat-1", "chat-2"], pinned: true });
    expect(item(pinned.opened[0]!.entries, "Move up")).toBeUndefined();
    expect(item(pinned.opened[0]!.entries, "Move down")).toBeUndefined();

    const activity = setup({ listUi: ui({ chatSort: "activity" }) });
    activity.menus.openChatMenu(makeBot(), chat, { x: 0, y: 0, width: 0, height: 0 }, "kebab", { siblings: ["chat-1", "chat-2"], pinned: false });
    expect(item(activity.opened[0]!.entries, "Move up")).toBeUndefined();
  });

  it("shows disabled move directions at the edges of manual chat order", () => {
    const chat = { id: "chat-1", cwd: null } as unknown as PaseoAgent;
    const { menus, opened, toast } = setup({ listUi: ui({ chatSort: "manual" }) });

    menus.openChatMenu(makeBot(), chat, { x: 0, y: 0, width: 0, height: 0 }, "kebab", { siblings: ["chat-1", "chat-2"], pinned: false });
    const entries = opened[0]!.entries;
    expect(item(entries, "Move up")?.disabled).toBe(true);
    expect(item(entries, "Move down")?.disabled).toBe(false);

    // 路径缺失时复制路径给出错误，而不是静默失败。
    item(entries, "Copy path")!.onSelect();
    expect(toast.error).toHaveBeenCalledWith("Chat path not available");
  });

  it("reflects display preferences and only offers routines with openScreen", () => {
    const { menus, opened, updateUi } = setup({ archivedCount: 3, listUi: ui({ showArchived: false, chatSort: "manual" }) });

    menus.openDisplayMenu({ x: 0, y: 0, width: 0, height: 0 });
    const spec = opened[0]!;
    expect(spec).toMatchObject({ title: "Bots", width: 232 });
    expect(item(spec.entries, "Archived bots")?.trailing).toBe("Hidden (3)");
    expect(item(spec.entries, "Chat order")?.trailing).toBe("Manual");
    expect(item(spec.entries, "Manage routines")).toBeUndefined();

    item(spec.entries, "Archived bots")!.onSelect();
    expect(updateUi).toHaveBeenCalledTimes(1);
    const toggleArchived = updateUi.mock.calls[0]![0] as (current: BotListUi) => BotListUi;
    expect(toggleArchived(ui())).toMatchObject({ showArchived: true });

    item(spec.entries, "Chat order")!.onSelect();
    const toggleOrder = updateUi.mock.calls[1]![0] as (current: BotListUi) => BotListUi;
    expect(toggleOrder(ui({ chatSort: "manual" }))).toMatchObject({ chatSort: "activity" });

    const withScreen = setup({ openScreen: vi.fn(), listUi: ui({ showArchived: true }) });
    withScreen.menus.openDisplayMenu({ x: 0, y: 0, width: 0, height: 0 });
    expect(labels(withScreen.opened[0]!.entries)).toEqual(["Archived bots", "Chat order", "---", "Manage routines"]);
    expect(item(withScreen.opened[0]!.entries, "Archived bots")?.trailing).toBe("Shown");
    item(withScreen.opened[0]!.entries, "Manage routines")!.onSelect();
    expect(withScreen.opened).toHaveLength(1);
  });
});
