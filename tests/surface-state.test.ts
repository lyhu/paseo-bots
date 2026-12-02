import { describe, expect, it } from "vitest";
import { applyBack, initialSurfaceState, surfaceReducer, type SurfaceRoute } from "../client/surface/state";
import type { Bot } from "../shared/bot";
import { makeBot } from "./helpers";

const route = (patch: Partial<SurfaceRoute> = {}): SurfaceRoute => ({ screen: "bots", params: {}, compact: false, hostId: "host-1", ...patch });

describe("Bots surface state", () => {
  it("derives selection and overlays from a restored route", () => {
    const chat = initialSurfaceState(route({ screen: "bot-chat", params: { botId: "bot-1", chatId: "chat-1", title: "Support" } }));
    expect(chat.selection).toEqual({ botId: "bot-1", chatId: "chat-1" });
    expect(chat.panel).toEqual({ open: false, section: null });
    expect(chat.teamMap).toBe(false);
    expect(chat.libraryView).toBeNull();

    const settings = initialSurfaceState(route({ screen: "bot-section", params: { botId: "bot-1", section: "identity" }, section: "identity" }));
    expect(settings.panel).toEqual({ open: true, section: "identity" });

    // 桌面路由可以把设置面板带在聊天旁边；compact 下只有路由明确要求才打开。
    const desktopPanel = initialSurfaceState(route({ screen: "bot-chat", params: { botId: "bot-1", panel: "open" }, compact: false }));
    expect(desktopPanel.panel.open).toBe(true);
    const compactPanel = initialSurfaceState(route({ screen: "bots", params: { botId: "bot-1", panel: "open" }, compact: true }));
    expect(compactPanel.panel.open).toBe(false);
  });

  it("derives Team map and Skills & Tools overlays from route params", () => {
    const teams = initialSurfaceState(route({ screen: "bot-teams", compact: true }));
    expect(teams.teamMap).toBe(true);

    const library = initialSurfaceState(route({ screen: "bot-library-item", params: { kind: "mcp", itemId: "server-1" } }));
    expect(library.libraryView).toEqual({ target: { kind: "mcp", id: "server-1" } });
    const apps = initialSurfaceState(route({ screen: "bot-library-item", params: { kind: "apps" } }));
    expect(apps.libraryView).toEqual({ target: { kind: "apps" } });
  });

  it("resets only route-owned overlays, preserving dialogs and panel version", () => {
    let state = initialSurfaceState(route({ compact: true }));
    state = surfaceReducer(state, { type: "OPEN_NEW_BOT" }).state;
    state = surfaceReducer(state, { type: "OPEN_RENAME", bot: makeBot() }).state;
    state = surfaceReducer(state, { type: "BUMP_PANEL_VERSION" }).state;
    state = surfaceReducer(state, { type: "OPEN_PENDING" }).state;
    state = surfaceReducer(state, { type: "OPEN_TEAM_MAP" }).state;
    state = surfaceReducer(state, { type: "OPEN_LIBRARY", target: null }).state;

    const reset = surfaceReducer(state, { type: "ROUTE_RESET", route: route({ screen: "bot-teams", compact: true }) }).state;
    expect(reset.teamMap).toBe(true);
    expect(reset.pendingView).toBe(false);
    expect(reset.libraryView).toBeNull();
    // 对话框由本地交互控制，不随路由重置。
    expect(reset.creating).toBe(true);
    expect(reset.renaming).not.toBeNull();
    expect(reset.panelVersion).toBe(1);
  });

  it("uses the same Back priority as Paseo on compact screens", () => {
    let state = initialSurfaceState(route({ compact: true }));
    state = surfaceReducer(state, { type: "SET_SELECTION", selection: { botId: "bot-1", chatId: "chat-1" } }).state;
    state = surfaceReducer(state, { type: "OPEN_TEAM_MAP" }).state;
    state = surfaceReducer(state, { type: "OPEN_PENDING" }).state;
    state = surfaceReducer(state, { type: "SET_PANEL", panel: { open: true, section: "identity" } }).state;
    state = surfaceReducer(state, { type: "OPEN_LIBRARY", target: { kind: "skill", id: "owner/repo/skill" } }).state;

    // Skills & Tools 的条目先回到列表，再关闭。
    let step = applyBack(state, true);
    expect(step.handled).toBe(true);
    expect(step.state.libraryView).toEqual({ target: null });
    state = step.state;
    step = applyBack(state, true);
    expect(step.state.libraryView).toBeNull();
    state = step.state;

    // 设置小节 → 设置列表 → 关闭设置。
    step = applyBack(state, true);
    expect(step.state.panel).toEqual({ open: true, section: null });
    state = step.state;
    step = applyBack(state, true);
    expect(step.state.panel).toEqual({ open: false, section: null });
    state = step.state;

    // 待处理列表 → Team map → 聊天。
    step = applyBack(state, true);
    expect(step.state.pendingView).toBe(false);
    state = step.state;
    step = applyBack(state, true);
    expect(step.state.teamMap).toBe(false);
    state = step.state;
    step = applyBack(state, true);
    expect(step.state.selection).toBeNull();
    state = step.state;

    expect(applyBack(state, true)).toEqual({ state, handled: false });
  });

  it("stops at the desktop overlays and leaves Team map/chat to the host", () => {
    let state = initialSurfaceState(route());
    state = surfaceReducer(state, { type: "SET_SELECTION", selection: { botId: "bot-1", chatId: null } }).state;
    state = surfaceReducer(state, { type: "OPEN_TEAM_MAP" }).state;
    state = surfaceReducer(state, { type: "OPEN_PENDING" }).state;

    const closed = applyBack(state, false);
    expect(closed.handled).toBe(true);
    expect(closed.state.pendingView).toBe(false);
    expect(closed.state.teamMap).toBe(true);
    expect(closed.state.selection).not.toBeNull();

    expect(applyBack(closed.state, false)).toEqual({ state: closed.state, handled: false });
  });

  it("closes transient views when a chat is selected", () => {
    let state = initialSurfaceState(route({ compact: true }));
    state = surfaceReducer(state, { type: "OPEN_TEAM_MAP" }).state;
    state = surfaceReducer(state, { type: "OPEN_PENDING" }).state;
    state = surfaceReducer(state, { type: "SELECT", selection: { botId: "bot-1", chatId: "chat-1" } }).state;
    expect(state.selection).toEqual({ botId: "bot-1", chatId: "chat-1" });
    expect(state.teamMap).toBe(false);
    expect(state.pendingView).toBe(false);
  });

  it("keeps raw selection changes from closing overlays", () => {
    let state = initialSurfaceState(route({ compact: true }));
    state = surfaceReducer(state, { type: "OPEN_TEAM_MAP" }).state;
    const bot: Bot = makeBot();
    state = surfaceReducer(state, { type: "SET_SELECTION", selection: { botId: bot.id, chatId: "chat-1" } }).state;
    expect(state.teamMap).toBe(true);
    expect(state.selection?.chatId).toBe("chat-1");
  });
});
