import type { PluginScreenParams } from "@getpaseo/plugin/client";
import type { Bot, BotGroup } from "../../shared/bot";
import type { LibraryTarget } from "../navigation";
import type { SectionId } from "../panel/BotPanel";
import type { Selection } from "../BotSidebar";
import { libraryTarget, startedChat, type BotScreen } from "../screen-navigation";

/** 设置面板的开合与当前小节。 */
export interface SurfacePanel {
  open: boolean;
  section: SectionId | null;
}

/** Bots 表面的覆盖层与路由状态。纯数据，不包含 React setState。 */
export interface SurfaceState {
  selection: Selection | null;
  panel: SurfacePanel;
  /** 重挂载设置面板时递增，用于丢弃旧的小节副本。 */
  panelVersion: number;
  /** Team map 打开时替换聊天面板。 */
  teamMap: boolean;
  /** 跨 Bot 的待处理列表替换聊天面板。 */
  pendingView: boolean;
  /** Skills & Tools；target 为 null 时在 compact 下是列表页。 */
  libraryView: { target: LibraryTarget | null } | null;
  editingTeam: BotGroup | "new" | null;
  teamFile: boolean;
  creating: boolean;
  renaming: Bot | null;
  exporting: Bot | null;
}

/** 路由如何决定表面的初始覆盖层：与 Paseo 恢复的 screen/params 保持一致。 */
export interface SurfaceRoute {
  screen: BotScreen;
  params: PluginScreenParams;
  compact: boolean;
  hostId: string;
  /** 已由调用方校验的 section（未知值为 null）。 */
  section?: SectionId | null;
}

export type SurfaceAction =
  | { type: "SELECT"; selection: Selection }
  | { type: "SET_SELECTION"; selection: Selection | null }
  | { type: "SET_PANEL"; panel: SurfacePanel }
  | { type: "TOGGLE_PANEL" }
  | { type: "BUMP_PANEL_VERSION" }
  | { type: "OPEN_TEAM_MAP" }
  | { type: "CLOSE_TEAM_MAP" }
  | { type: "OPEN_PENDING" }
  | { type: "CLOSE_PENDING" }
  | { type: "OPEN_LIBRARY"; target: LibraryTarget | null }
  | { type: "CLOSE_LIBRARY" }
  | { type: "EDIT_TEAM"; team: BotGroup | "new" }
  | { type: "CLOSE_TEAM_SHEET" }
  | { type: "OPEN_TEAM_FILE" }
  | { type: "CLOSE_TEAM_FILE" }
  | { type: "OPEN_NEW_BOT" }
  | { type: "CLOSE_NEW_BOT" }
  | { type: "OPEN_RENAME"; bot: Bot }
  | { type: "CLOSE_RENAME" }
  | { type: "OPEN_EXPORT"; bot: Bot }
  | { type: "CLOSE_EXPORT" }
  | { type: "BACK"; compact: boolean }
  | { type: "ROUTE_RESET"; route: SurfaceRoute };

export interface SurfaceTransition {
  state: SurfaceState;
  /** BACK 是否消费了这一步；false 表示交给 Paseo 处理（离开插件）。 */
  handled: boolean;
}

/** 路由拥有的字段。返回时保留对话框等局部的、与路由无关的覆盖层。 */
function routeFields(route: SurfaceRoute): Pick<SurfaceState, "selection" | "panel" | "teamMap" | "pendingView" | "libraryView"> {
  const { screen, params, compact, hostId, section } = route;
  return {
    selection: params.botId
      ? {
          botId: params.botId,
          chatId: params.chatId || startedChat(hostId, params.draftId),
          ...(params.prompt ? { prompt: params.prompt, title: params.chatTitle } : {}),
        }
      : null,
    panel: {
      open: screen === "bot-settings" || screen === "bot-section" || (!compact && params.panel === "open"),
      section: section ?? null,
    },
    teamMap: screen === "bot-teams",
    pendingView: false,
    libraryView: screen === "bot-library" || screen === "bot-library-item" ? { target: libraryTarget(params) } : null,
  };
}

/** 首次挂载时的完整状态。 */
export function initialSurfaceState(route: SurfaceRoute): SurfaceState {
  return {
    ...routeFields(route),
    panelVersion: 0,
    editingTeam: null,
    teamFile: false,
    creating: false,
    renaming: null,
    exporting: null,
  };
}

/** 路由变化时只重置路由拥有的覆盖层，已打开的对话框保持。 */
export function resetSurfaceRoute(state: SurfaceState, route: SurfaceRoute): SurfaceState {
  return { ...state, ...routeFields(route) };
}

/**
 * 一步 Back 的优先级，与 Paseo 自带页面一致：设置小节 → 设置列表 → 设置，
 * Skills & Tools 的条目 → 列表，随后是待处理列表；桌面到此为止。
 * compact 上再依次是 Team map、聊天 → Bot 列表。false 表示交给宿主。
 */
export function applyBack(state: SurfaceState, compact: boolean): SurfaceTransition {
  if (state.libraryView) {
    return { state: { ...state, libraryView: compact && state.libraryView.target ? { target: null } : null }, handled: true };
  }
  if (state.panel.open) {
    const panel = state.panel.section ? { open: true, section: null } : { open: false, section: null };
    return { state: { ...state, panel }, handled: true };
  }
  if (state.pendingView) return { state: { ...state, pendingView: false }, handled: true };
  if (!compact) return { state, handled: false };
  if (state.teamMap) return { state: { ...state, teamMap: false }, handled: true };
  if (state.selection) return { state: { ...state, selection: null }, handled: true };
  return { state, handled: false };
}

/** 纯 reducer：所有转移都返回新状态，BACK 额外报告是否被消费。 */
export function surfaceReducer(state: SurfaceState, action: SurfaceAction): SurfaceTransition {
  switch (action.type) {
    case "SELECT":
      // 打开聊天会覆盖 Team map 和待处理列表。
      return { state: { ...state, selection: action.selection, teamMap: false, pendingView: false }, handled: true };
    case "SET_SELECTION":
      return { state: { ...state, selection: action.selection }, handled: true };
    case "SET_PANEL":
      return { state: { ...state, panel: action.panel }, handled: true };
    case "TOGGLE_PANEL":
      return { state: { ...state, panel: { open: !state.panel.open, section: state.panel.section } }, handled: true };
    case "BUMP_PANEL_VERSION":
      return { state: { ...state, panelVersion: state.panelVersion + 1 }, handled: true };
    case "OPEN_TEAM_MAP":
      return { state: { ...state, teamMap: true }, handled: true };
    case "CLOSE_TEAM_MAP":
      return { state: { ...state, teamMap: false }, handled: true };
    case "OPEN_PENDING":
      return { state: { ...state, pendingView: true }, handled: true };
    case "CLOSE_PENDING":
      return { state: { ...state, pendingView: false }, handled: true };
    case "OPEN_LIBRARY":
      return { state: { ...state, libraryView: { target: action.target } }, handled: true };
    case "CLOSE_LIBRARY":
      return { state: { ...state, libraryView: null }, handled: true };
    case "EDIT_TEAM":
      return { state: { ...state, editingTeam: action.team }, handled: true };
    case "CLOSE_TEAM_SHEET":
      return { state: { ...state, editingTeam: null }, handled: true };
    case "OPEN_TEAM_FILE":
      return { state: { ...state, teamFile: true }, handled: true };
    case "CLOSE_TEAM_FILE":
      return { state: { ...state, teamFile: false }, handled: true };
    case "OPEN_NEW_BOT":
      return { state: { ...state, creating: true }, handled: true };
    case "CLOSE_NEW_BOT":
      return { state: { ...state, creating: false }, handled: true };
    case "OPEN_RENAME":
      return { state: { ...state, renaming: action.bot }, handled: true };
    case "CLOSE_RENAME":
      return { state: { ...state, renaming: null }, handled: true };
    case "OPEN_EXPORT":
      return { state: { ...state, exporting: action.bot }, handled: true };
    case "CLOSE_EXPORT":
      return { state: { ...state, exporting: null }, handled: true };
    case "BACK":
      return applyBack(state, action.compact);
    case "ROUTE_RESET":
      return { state: resetSurfaceRoute(state, action.route), handled: true };
  }
}
