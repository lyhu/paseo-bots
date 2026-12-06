// 列表列宽度取自 Paseo 桌面布局（stores/panel-store/state.ts、
// components/explorer-sidebar-layout.ts、components/desktop-sidebar-layout.ts）。
export const LIST_WIDTH = { default: 320, min: 200, max: 600 };
/** 空间允许时，聊天列（中心列）的最小宽度。 */
export const CENTER_MIN_WIDTH = 400;
/** 桌面右栏设置面板宽度：约等于 150 导航 + 520 内容 + 余量；可拖动，但保留最小宽度。 */
export const PANEL_WIDTH = { default: 672, min: 520, max: 1200 };
/** Bot 设置页内部导航列宽（默认与 Paseo 的 settings sidebar 一致）；可拖动。 */
export const SETTINGS_NAV_WIDTH = { default: 150, min: 120, max: 320 };

/**
 * 是否把列表当作触摸设备：触摸屏没有 hover，行上的操作需要一直可见。
 * 浏览器里的 iPad 用宽屏 web 布局但只能触摸，因此由屏幕能力决定，而不是布局。
 */
export function isTouchLayout(layout: { compact: boolean; platform: string }, touchScreen: boolean): boolean {
  return layout.compact || layout.platform !== "web" || touchScreen;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/**
 * 把列表列放进 `total` 宽的总宽度里，并保证聊天列至少有 CENTER_MIN_WIDTH：
 * 宽度不够时只压缩列表列。
 */
export function fitListWidth(total: number, list: number): number {
  const listWidth = clamp(list, LIST_WIDTH.min, LIST_WIDTH.max);
  return Math.max(LIST_WIDTH.min, Math.min(listWidth, total - CENTER_MIN_WIDTH));
}

/**
 * 把三列（列表 + 聊天 + 可选的设置面板）放进 `total` 宽的总宽度里，并保证聊天列至少有
 * CENTER_MIN_WIDTH。面板可被用户拖宽，宽度上限取 PANEL_WIDTH.max 与剩余空间两者中较小者；
 * 空间不足时按“先压面板、再压列表”的顺序降级：
 * - 面板最多压到 PANEL_WIDTH.min，列表最多压到 LIST_WIDTH.min；
 * - 压到底仍然不够，返回 `panel: null`（列表回退到 `fitListWidth`），让调用方走整屏兜底。
 */
export function fitColumns(total: number, list: number, panel: number | null): { list: number; panel: number | null } {
  if (panel === null) return { list: fitListWidth(total, list), panel: null };

  let listWidth = clamp(list, LIST_WIDTH.min, LIST_WIDTH.max);
  let panelWidth = clamp(panel, PANEL_WIDTH.min, PANEL_WIDTH.max);
  let overflow = listWidth + panelWidth + CENTER_MIN_WIDTH - total;

  // 先压面板（最多到 PANEL_WIDTH.min）。
  if (overflow > 0) {
    const next = Math.max(PANEL_WIDTH.min, panelWidth - overflow);
    overflow -= panelWidth - next;
    panelWidth = next;
  }
  // 再压列表（最多到 LIST_WIDTH.min）。
  if (overflow > 0) {
    const next = Math.max(LIST_WIDTH.min, listWidth - overflow);
    overflow -= listWidth - next;
    listWidth = next;
  }

  // 压到底仍放不下聊天列：交给调用方整屏兜底。
  if (total - listWidth - panelWidth < CENTER_MIN_WIDTH) {
    return { list: fitListWidth(total, list), panel: null };
  }
  return { list: listWidth, panel: panelWidth };
}
