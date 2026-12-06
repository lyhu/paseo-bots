import { create, act, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";
import type { SurfaceLayoutProps } from "../client/surface/SurfaceLayout";

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon" }));
vi.mock("../client/screen-navigation", () => ({ parentScreen: () => null }));
vi.mock("../client/native", () => ({ nativeTokens: () => ({ surfaceSidebar: "#000" }) }));
vi.mock("../client/ui/Columns", () => ({ SlideOver: "SlideOver", ResizeHandle: "ResizeHandle" }));
vi.mock("../client/typography", () => ({ ui: (size: number) => size }));

import { SurfaceLayout } from "../client/surface/SurfaceLayout";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function render(patch: Partial<SurfaceLayoutProps> = {}): ReactTestRenderer {
  const props: SurfaceLayoutProps = {
    colors: { border: "#111", foregroundMuted: "#666", surface0: "#fff", surface1: "#eee" } as never,
    layout: { compact: false } as never,
    routed: false,
    screen: "bots",
    params: {},
    openScreen: vi.fn(),
    paneRef: { current: null },
    paneActive: false,
    tabRow: "TAB_ROW",
    tabSwitcher: "TAB_SWITCHER",
    sidebar: "SIDEBAR",
    pane: "PANE",
    settingsPanel: null,
    libraryScreen: null,
    columns: { list: 320, panel: null },
    onResizeList: vi.fn(),
    onCommitList: vi.fn(),
    onResizePanel: vi.fn(),
    onCommitPanel: vi.fn(),
    onCloseSlideOver: vi.fn(),
    onClosePanel: vi.fn(),
    onBackPanel: () => false,
    onCloseLibrary: vi.fn(),
    ...patch,
  };
  let tree!: ReactTestRenderer;
  act(() => {
    tree = create(<SurfaceLayout {...props} />);
  });
  return tree;
}

type Json = string | number | null | undefined | Json[] | { children?: Json[] };
const collectText = (node: Json, out: string[] = []): string[] => {
  if (typeof node === "string") out.push(node);
  else if (Array.isArray(node)) node.forEach((child) => collectText(child, out));
  else if (node && typeof node === "object") collectText(node.children, out);
  return out;
};
const texts = (tree: ReactTestRenderer) => collectText(tree.toJSON() as Json);

const byType = (tree: ReactTestRenderer, type: string) => tree.root.findAll((node) => (node.type as unknown) === type);

describe("Bots surface layout", () => {
  it("renders the routed branch: mobile navigation, then tabs+sidebar unless a page replaces them", () => {
    const tree = render({ routed: true, screen: "bot-chat", paneActive: false });
    expect(texts(tree)).toEqual(["Bots", "TAB_SWITCHER", "SIDEBAR"]);

    // 有独立页面（设置/库/pane）时不再渲染列表。
    const replaced = render({ routed: true, screen: "bot-chat", paneActive: true });
    expect(texts(replaced)).toEqual(["Bots", "PANE"]);

    const library = render({ routed: true, screen: "bot-chat", libraryScreen: "LIBRARY", settingsPanel: "SETTINGS", paneActive: true });
    expect(texts(library)).toEqual(["Bots", "LIBRARY"]);

    // bots 根路由没有额外返回导航。
    const root = render({ routed: true, screen: "bots", paneActive: false });
    expect(texts(root)).toEqual(["TAB_SWITCHER", "SIDEBAR"]);
  });

  it("renders the compact branch with the sidebar always present and pane/panel/library as slide-overs", () => {
    const tree = render({ layout: { compact: true } as never, paneActive: true });
    expect(texts(tree)).toEqual(["TAB_SWITCHER", "SIDEBAR", "PANE"]);

    const withPanels = render({ layout: { compact: true } as never, paneActive: true, settingsPanel: "SETTINGS", libraryScreen: "LIBRARY", columns: { list: 320, panel: 672 } });
    expect(texts(withPanels)).toEqual(["TAB_SWITCHER", "SIDEBAR", "PANE", "SETTINGS", "LIBRARY"]);
    const slideOvers = byType(withPanels, "SlideOver");
    expect(slideOvers).toHaveLength(3);
  });

  it("renders the desktop split with a resizable list and, with a settings panel, a resizable panel edge", () => {
    const tree = render({ paneActive: true });
    expect(texts(tree)).toEqual(["TAB_ROW", "SIDEBAR", "PANE"]);
    expect(byType(tree, "ResizeHandle")).toHaveLength(1);

    // 没有设置面板时不渲染右栏。
    const withPanel = render({ paneActive: true, settingsPanel: "SETTINGS" });
    const handles = byType(withPanel, "ResizeHandle");
    expect(handles.map((handle) => handle.props.side)).toEqual(["right"]);
    expect(texts(withPanel)).not.toContain("SETTINGS");
  });

  it("renders the settings panel as a right column with two resize handles", () => {
    const onResizePanel = vi.fn();
    const onCommitPanel = vi.fn();
    const tree = render({ paneActive: true, settingsPanel: "SETTINGS", columns: { list: 320, panel: 672 }, onResizePanel, onCommitPanel });
    expect(texts(tree)).toEqual(["TAB_ROW", "SIDEBAR", "PANE", "SETTINGS"]);
    const handles = byType(tree, "ResizeHandle");
    expect(handles.map((handle) => handle.props.side)).toEqual(["right", "left"]);
    expect(handles[1]!.props.width).toBe(672);

    // 拖动面板左缘：向左拖（负 dx）由 ResizeHandle 换算成更宽的面板。
    handles[1]!.props.onResize(720);
    expect(onResizePanel).toHaveBeenCalledWith(720);
    handles[1]!.props.onCommit(720);
    expect(onCommitPanel).toHaveBeenCalledWith(720);
  });
});
