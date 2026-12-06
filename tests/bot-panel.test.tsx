import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_LIBRARY } from "../shared/bot";
import { I18nValueProvider } from "../client/i18n";
import { makeBot } from "./helpers";

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  ScrollView: "ScrollView",
  Modal: Object.assign(({ children }: { children: import("react").ReactNode }) => children, { Content: "ModalContent" }),
}));
vi.mock("react-native", () => ({ Pressable: "Pressable", Text: "Text", View: "View" }));
vi.mock("../client/data", () => ({ useBotHost: () => ({ isLocal: true }) }));
vi.mock("../client/native", () => ({
  useHover: () => ({ hovered: false, hoverProps: {} }),
  nativeTokens: () => ({ foregroundExtraMuted: "#999", interactionHighlight: "#eee", surfaceSidebar: "#fafafa" }),
}));
vi.mock("../client/typography", () => ({ ui: (size: number) => size }));
vi.mock("../client/ui/Tooltip", () => ({ tooltip: () => ({}) }));
vi.mock("../client/ui/Columns", () => ({ ResizeHandle: "ResizeHandle" }));
vi.mock("../client/panel/controls", () => ({ SearchField: "SearchField", Alert: "Alert", useCompact: (compact?: boolean) => compact ?? false }));
vi.mock("../client/ui/settings-page", () => ({ PAGE_STYLE: {}, PageTitle: "PageTitle" }));
vi.mock("../client/panel/IdentitySection", () => ({ IdentitySection: "IdentitySection" }));
vi.mock("../client/panel/KnowledgeSections", () => ({ SoulSection: "SoulSection", SkillsSection: "SkillsSection", PlaybooksSection: "PlaybooksSection", MemorySection: "MemorySection" }));
vi.mock("../client/panel/OverviewSections", () => ({ OverviewSection: "OverviewSection", HistorySection: "HistorySection", UsageSection: "UsageSection" }));
vi.mock("../client/panel/RoutinesSection", () => ({ RoutinesSection: "RoutinesSection" }));
vi.mock("../client/panel/AgentSections", () => ({ AccessSection: "AccessSection", ModelSection: "ModelSection", PermissionsSection: "PermissionsSection" }));

const { BotPanel } = await import("../client/panel/BotPanel");
type PanelProps = Parameters<typeof BotPanel>[0];

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReactTestRenderer | undefined;
beforeEach(() => { vi.resetAllMocks(); });
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; });

function panelProps(patch: Partial<PanelProps> = {}): PanelProps {
  return {
    colors: {} as never,
    bot: makeBot({ name: "tom-product" }),
    localHost: { id: "host-1", label: "Local" } as never,
    history: [],
    library: EMPTY_LIBRARY,
    groups: [],
    onPatch: vi.fn(),
    flush: vi.fn(async () => {}),
    onRestore: vi.fn(),
    onSetup: vi.fn(),
    onOpenChat: vi.fn(),
    section: null,
    onSection: vi.fn(),
    onClose: vi.fn(),
    bottomInset: 0,
    hostHeader: false,
    compact: false,
    availableWidth: 900,
    navWidth: 150,
    onResizeNav: vi.fn(),
    onCommitNav: vi.fn(),
    ...patch,
  };
}

async function render(patch: Partial<PanelProps> = {}) {
  const props = panelProps(patch);
  await act(async () => { root = create(<BotPanel {...props} />); });
  return props;
}

function node(label: string) {
  const found = root!.root.findAll((candidate) => candidate.props.accessibilityLabel === label && typeof candidate.props.onPress === "function");
  if (!found[0]) throw new Error(`no pressable labeled ${label}`);
  return found[0];
}

async function press(label: string) {
  await act(async () => { node(label).props.onPress(); });
}

const ofType = (name: string) => root!.root.findAllByType(name as never);
const pageTitle = () => root!.root.findByType("PageTitle" as never).props.title as string;
const hasText = (needle: string) => root!.root.findAllByType("Text" as never).some((candidate) => textOf(candidate.props.children).includes(needle));
function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(textOf).join("");
  return "";
}

describe("BotPanel desktop settings page", () => {
  it("shows the sidebar and Overview by default, and routes a clicked section", async () => {
    const props = await render();
    expect(ofType("ScrollView").length).toBeGreaterThan(1);
    expect(node("Overview")).toBeTruthy();
    expect(node("Identity")).toBeTruthy();
    expect(node("History")).toBeTruthy();
    expect(ofType("OverviewSection")).toHaveLength(1);
    expect(pageTitle()).toBe("Overview");
    expect(node("Back to chat")).toBeTruthy();
    await press("Identity");
    expect(props.onSection).toHaveBeenCalledWith("identity");
  });

  it("renders the selected section", async () => {
    await render({ section: "identity" });
    expect(ofType("IdentitySection")).toHaveLength(1);
    expect(ofType("OverviewSection")).toHaveLength(0);
    expect(pageTitle()).toBe("Identity");
  });

  it("filters the sidebar by search and reports no hits", async () => {
    await render();
    await act(async () => { root!.root.findByType("SearchField" as never).props.onChangeText("avatar"); });
    expect(node("Identity")).toBeTruthy();
    expect(root!.root.findAll((candidate) => candidate.props.accessibilityLabel === "Soul")).toHaveLength(0);
    await act(async () => { root!.root.findByType("SearchField" as never).props.onChangeText("zzz"); });
    expect(hasText("No settings match")).toBe(true);
  });

  it("opens History as a modal without changing the page", async () => {
    const props = await render();
    await press("History");
    expect(ofType("HistorySection")).toHaveLength(1);
    expect(props.onSection).not.toHaveBeenCalled();
    expect(pageTitle()).toBe("Overview");
  });

  it("calls onClose from the Back to chat button", async () => {
    const props = await render();
    await press("Back to chat");
    expect(props.onClose).toHaveBeenCalled();
  });

  it("keeps the two-column layout at the 520px minimum width", async () => {
    await render({ compact: false, availableWidth: 520, section: null });
    expect(ofType("OverviewSection")).toHaveLength(1);
    expect(pageTitle()).toBe("Overview");
    expect(node("Identity")).toBeTruthy();
    expect(root!.root.findAll((candidate) => candidate.type === ("View" as never) && candidate.props.style?.width === 150)).toHaveLength(1);
  });

  it("drags the nav divider and keeps the nav at its minimum width", async () => {
    const props = await render({ navWidth: 220 });
    const nav = root!.root.findAll((candidate) => candidate.type === ("View" as never) && candidate.props.style?.width === 220);
    expect(nav).toHaveLength(1);
    const handle = root!.root.findByType("ResizeHandle" as never);
    expect(handle.props.side).toBe("right");
    expect(handle.props.width).toBe(220);
    await act(async () => { handle.props.onResize(260); });
    expect(props.onResizeNav).toHaveBeenCalledWith(260);
    await act(async () => { handle.props.onCommit(260); });
    expect(props.onCommitNav).toHaveBeenCalledWith(260);

    // 过小/过大的持久化值在渲染时被夹到最小/最大宽度。
    await act(async () => { root!.unmount(); });
    await render({ navWidth: 80 });
    expect(root!.root.findAll((candidate) => candidate.type === ("View" as never) && candidate.props.style?.width === 120)).toHaveLength(1);
    await act(async () => { root!.unmount(); });
    await render({ navWidth: 900 });
    expect(root!.root.findAll((candidate) => candidate.type === ("View" as never) && candidate.props.style?.width === 320)).toHaveLength(1);
  });
});

describe("BotPanel 中文", () => {
  it("中文环境下导航与页面标题为中文", async () => {
    const props = panelProps();
    await act(async () => {
      root = create(
        <I18nValueProvider locale="zh-CN">
          <BotPanel {...props} />
        </I18nValueProvider>,
      );
    });
    expect(node("概览")).toBeTruthy();
    expect(node("身份")).toBeTruthy();
    expect(pageTitle()).toBe("概览");
  });
});

describe("BotPanel compact layout", () => {
  it("shows only the list and pushes a section", async () => {
    const props = await render({ compact: true });
    expect(ofType("OverviewSection")).toHaveLength(0);
    expect(root!.root.findAllByType("ResizeHandle" as never)).toHaveLength(0);
    await press("Identity");
    expect(props.onSection).toHaveBeenCalledWith("identity");
  });

  it("keeps a single-column detail page with the default back label", async () => {
    const props = await render({ compact: false, availableWidth: 500, section: "identity" });
    expect(ofType("IdentitySection")).toHaveLength(1);
    await press("Back to bot settings");
    expect(props.onSection).toHaveBeenCalledWith(null);
  });
});
