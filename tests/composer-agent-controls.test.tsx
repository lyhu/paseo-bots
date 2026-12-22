import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocked = vi.hoisted(() => ({
  open: vi.fn(),
  close: vi.fn(),
  measureAnchor: vi.fn(),
  dimensions: { width: 900, height: 800, scale: 1, fontScale: 1 },
}));

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  ActivityIndicator: "ActivityIndicator",
  useWindowDimensions: () => mocked.dimensions,
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon" }));
vi.mock("../client/ui/Menu", () => ({
  useMenu: () => ({ open: mocked.open, close: mocked.close }),
  measureAnchor: mocked.measureAnchor,
}));
vi.mock("../client/ui/Tooltip", () => ({ tooltip: (label: string) => ({ "data-tooltip": label }) }));
vi.mock("../client/native", () => ({ useHover: () => ({ hovered: false, hoverProps: {} }) }));
vi.mock("../client/typography", () => ({ ui: (size: number) => size }));

import { AgentControls, type AgentControlsProps, type AgentControlsViewProps } from "../client/chat/composer/AgentControls";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const colors = {
  foregroundMuted: "#888",
  surface2: "#222",
} as unknown as AgentControlsProps["colors"];

function defaultView(): AgentControlsViewProps {
  return {
    model: { id: "m1", label: "Claude" },
    models: [
      { id: "m1", label: "Claude", isDefault: true },
      { id: "m2", label: "GPT" },
    ],
    thinking: { id: "t1", label: "Balanced" },
    thinkingOptions: [
      { id: "t1", label: "Balanced" },
      { id: "t2", label: "Deep" },
    ],
    mode: { id: "a1", label: "Ask" },
    modes: [
      { id: "a1", label: "Ask" },
      { id: "a2", label: "Auto", isDisabled: true, disabledReason: "Not available" },
    ],
  };
}

let root: ReactTestRenderer | undefined;
const trees: ReactTestRenderer[] = [];

function mount(overrides: Partial<AgentControlsProps> = {}) {
  const props: AgentControlsProps = {
    colors,
    compact: false,
    view: defaultView(),
    canSwitch: true,
    disabledReason: null,
    busyKind: null,
    onSelect: vi.fn(),
    ...overrides,
  };
  act(() => {
    root = create(<AgentControls {...props} />);
  });
  trees.push(root!);
  return { tree: root!, props };
}

const allByLabel = (tree: ReactTestRenderer, label: string) =>
  tree.root.findAll((node) => node.type === ("Pressable" as never) && node.props.accessibilityLabel === label);
const byLabel = (tree: ReactTestRenderer, label: string) => {
  const matches = allByLabel(tree, label);
  if (matches.length !== 1) throw new Error(`expected one pill labelled ${label}, found ${matches.length}`);
  return matches[0]!;
};

type Json = string | number | null | undefined | Json[] | { children?: Json[] };
const collectText = (node: Json, out: string[] = []): string[] => {
  if (typeof node === "string") out.push(node);
  else if (Array.isArray(node)) node.forEach((child) => collectText(child, out));
  else if (node && typeof node === "object") collectText(node.children, out);
  return out;
};
const texts = (tree: ReactTestRenderer) => collectText(tree.toJSON() as Json);

async function press(tree: ReactTestRenderer, label: string) {
  await act(async () => {
    byLabel(tree, label).props.onPress();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocked.dimensions.width = 900;
  mocked.measureAnchor.mockResolvedValue({ x: 10, y: 20, width: 100, height: 28 });
});
afterEach(async () => {
  for (const tree of trees.splice(0)) await act(async () => tree.unmount());
  root = undefined;
});

describe("composer AgentControls", () => {
  it("renders three pills on wide layouts, each with its value as the label", () => {
    const { tree } = mount();
    expect(allByLabel(tree, "Model: Claude")).toHaveLength(1);
    expect(allByLabel(tree, "Reasoning: Balanced")).toHaveLength(1);
    expect(allByLabel(tree, "Approval mode: Ask")).toHaveLength(1);
    expect(texts(tree)).toEqual(["Claude", "Balanced", "Ask"]);
  });

  it("renders a single collapsed pill when the available width is narrow even without compact", () => {
    const { tree } = mount({ availableWidth: 300 });
    expect(allByLabel(tree, "Model, reasoning and approval mode: Claude · Balanced")).toHaveLength(1);
    expect(texts(tree)).toEqual(["Claude · Balanced"]);
  });

  it("renders three pills when the available width is wide", () => {
    const { tree } = mount({ availableWidth: 900 });
    expect(allByLabel(tree, "Model: Claude")).toHaveLength(1);
    expect(allByLabel(tree, "Reasoning: Balanced")).toHaveLength(1);
    expect(allByLabel(tree, "Approval mode: Ask")).toHaveLength(1);
  });

  it("keeps all three sections in the collapsed menu when only the available width is narrow", async () => {
    const { tree } = mount({ availableWidth: 300, compact: false });
    await press(tree, "Model, reasoning and approval mode: Claude · Balanced");
    const spec = mocked.open.mock.calls[0]![0];
    expect(spec.entries.filter((entry: { kind?: string }) => entry.kind === "separator")).toHaveLength(2);
    const items = spec.entries.filter((entry: { kind?: string }) => entry.kind !== "separator");
    expect(items.map((entry: { label: string }) => entry.label)).toEqual(["Claude", "GPT", "Balanced", "Deep", "Ask", "Auto — Not available"]);
  });

  it("renders a single model pill when there is no reasoning or approval mode", () => {
    const view = defaultView();
    view.thinking = null;
    view.thinkingOptions = [];
    view.mode = null;
    view.modes = [];
    const { tree } = mount({ view });
    expect(allByLabel(tree, "Model: Claude")).toHaveLength(1);
    expect(allByLabel(tree, "Reasoning: Balanced")).toHaveLength(0);
    expect(allByLabel(tree, "Approval mode: Ask")).toHaveLength(0);
    expect(texts(tree)).toEqual(["Claude"]);
  });

  it("lets long model names use the available toolbar space and wrap in the menu", async () => {
    const view = defaultView();
    const label = "deepseek-v4-flash-0731 (x170 production)";
    view.model.label = label;
    view.models[0]!.label = label;
    const { tree } = mount({ view });
    const button = byLabel(tree, `Model: ${label}`);
    expect(button.props.style.maxWidth).toBeUndefined();
    expect(button.props.style.flexShrink).toBe(1);
    await press(tree, `Model: ${label}`);
    expect(mocked.open.mock.calls[0]![0].entries[0]).toMatchObject({ label, wrapLabel: true });
  });

  it("opens only the model options from the wide model pill, with the current option selected", async () => {
    const { tree } = mount();
    await press(tree, "Model: Claude");
    expect(mocked.open).toHaveBeenCalledOnce();
    const spec = mocked.open.mock.calls[0]![0];
    expect(spec).toMatchObject({ anchor: { x: 10, y: 20, width: 100, height: 28 }, align: "start", width: 440, title: "Model" });
    expect(spec.entries.filter((entry: { kind?: string }) => entry.kind === "separator")).toHaveLength(0);
    expect(spec.entries.map((entry: { label: string }) => entry.label)).toEqual(["Claude", "GPT"]);
    expect(spec.entries.find((entry: { label: string }) => entry.label === "Claude").selected).toBe(true);
    expect(spec.entries.find((entry: { label: string }) => entry.label === "GPT").selected).toBe(false);
  });

  it("opens only the reasoning options from the wide reasoning pill", async () => {
    const { tree } = mount();
    await press(tree, "Reasoning: Balanced");
    const spec = mocked.open.mock.calls[0]![0];
    expect(spec.title).toBe("Reasoning");
    expect(spec.entries.filter((entry: { kind?: string }) => entry.kind === "separator")).toHaveLength(0);
    expect(spec.entries.map((entry: { label: string }) => entry.label)).toEqual(["Balanced", "Deep"]);
    expect(spec.entries.find((entry: { label: string }) => entry.label === "Balanced").selected).toBe(true);
  });

  it("forwards the chosen model option through onSelect", async () => {
    const onSelect = vi.fn();
    const { tree } = mount({ onSelect });
    await press(tree, "Model: Claude");
    const spec = mocked.open.mock.calls[0]![0];
    const item = spec.entries.find((entry: { label: string }) => entry.label === "GPT");
    await act(async () => {
      item.onSelect();
    });
    expect(onSelect).toHaveBeenCalledWith("model", "m2");
  });

  it("collapses to one pill on compact layouts with the reasoning in the text", async () => {
    const { tree } = mount({ compact: true });
    expect(allByLabel(tree, "Model, reasoning and approval mode: Claude · Balanced")).toHaveLength(1);
    expect(allByLabel(tree, "Model: Claude")).toHaveLength(0);
    expect(texts(tree)).toEqual(["Claude · Balanced"]);
    await press(tree, "Model, reasoning and approval mode: Claude · Balanced");
    const spec = mocked.open.mock.calls[0]![0];
    expect(spec.title).toBe("Model and reasoning");
    expect(spec.entries.filter((entry: { kind?: string }) => entry.kind === "separator")).toHaveLength(2);
    const items = spec.entries.filter((entry: { kind?: string }) => entry.kind !== "separator");
    expect(items.map((entry: { label: string }) => entry.label)).toEqual(["Claude", "GPT", "Balanced", "Deep", "Ask", "Auto — Not available"]);
  });

  it("appends a Change provider entry to the wide model menu and opens Model settings", async () => {
    const onOpenModelSettings = vi.fn();
    const { tree } = mount({ onOpenModelSettings });
    await press(tree, "Model: Claude");
    const spec = mocked.open.mock.calls[0]![0];
    const items = spec.entries.filter((entry: { kind?: string }) => entry.kind !== "separator");
    const last = items[items.length - 1];
    expect(last.label).toBe("Change provider…");
    await act(async () => {
      last.onSelect();
    });
    expect(onOpenModelSettings).toHaveBeenCalledOnce();
  });

  it("appends a Change provider entry to the collapsed menu", async () => {
    const onOpenModelSettings = vi.fn();
    const { tree } = mount({ availableWidth: 300, compact: false, onOpenModelSettings });
    await press(tree, "Model, reasoning and approval mode: Claude · Balanced");
    const spec = mocked.open.mock.calls[0]![0];
    expect(spec.entries.filter((entry: { kind?: string }) => entry.kind === "separator")).toHaveLength(3);
    const items = spec.entries.filter((entry: { kind?: string }) => entry.kind !== "separator");
    expect(items[items.length - 1].label).toBe("Change provider…");
  });

  it("keeps the pill visible but inert when switching is unavailable and no settings handler is given", async () => {
    const { tree } = mount({ canSwitch: false, disabledReason: "Stop the agent first" });
    const pill = byLabel(tree, "Model: Claude");
    expect(pill.props.disabled).toBe(true);
    await press(tree, "Model: Claude");
    expect(mocked.open).not.toHaveBeenCalled();
  });

  it("still opens the menu when switching is unavailable but a settings handler is given", async () => {
    const onOpenModelSettings = vi.fn();
    const { tree } = mount({ canSwitch: false, disabledReason: "Stop the agent first", onOpenModelSettings });
    const pill = byLabel(tree, "Model: Claude");
    expect(pill.props.disabled).toBe(false);
    await press(tree, "Model: Claude");
    const spec = mocked.open.mock.calls[0]![0];
    const items = spec.entries.filter((entry: { kind?: string }) => entry.kind !== "separator");
    expect(items.find((entry: { label: string }) => entry.label === "Claude").disabled).toBe(true);
    const changeProvider = items[items.length - 1];
    expect(changeProvider.label).toBe("Change provider…");
    expect(changeProvider.disabled).toBe(false);
    await act(async () => {
      changeProvider.onSelect();
    });
    expect(onOpenModelSettings).toHaveBeenCalledOnce();
  });

  it("disables the busy section with a pending label", async () => {
    const { tree } = mount({ busyKind: "model" });
    await press(tree, "Model: Claude");
    const spec = mocked.open.mock.calls[0]![0];
    const items = spec.entries.filter((entry: { kind?: string }) => entry.kind !== "separator");
    const claude = items.find((entry: { label: string }) => entry.label === "Claude");
    expect(claude.disabled).toBe(true);
    expect(claude.pendingLabel).toBe("Switching…");
  });

  it("forwards the chosen reasoning option through onSelect", async () => {
    const onSelect = vi.fn();
    const { tree } = mount({ onSelect });
    await press(tree, "Reasoning: Balanced");
    const spec = mocked.open.mock.calls[0]![0];
    const item = spec.entries.find((entry: { label: string }) => entry.label === "Deep");
    await act(async () => {
      item.onSelect();
    });
    expect(onSelect).toHaveBeenCalledWith("thinking", "t2");
  });

  it("forwards the chosen approval mode option through onSelect", async () => {
    const onSelect = vi.fn();
    const { tree } = mount({ onSelect });
    await press(tree, "Approval mode: Ask");
    const spec = mocked.open.mock.calls[0]![0];
    const item = spec.entries.find((entry: { label: string }) => entry.label === "Ask");
    await act(async () => {
      item.onSelect();
    });
    expect(onSelect).toHaveBeenCalledWith("mode", "a1");
  });

  it("renders nothing when there are no models to choose from", () => {
    const view = defaultView();
    view.models = [];
    view.thinking = null;
    view.thinkingOptions = [];
    view.mode = null;
    view.modes = [];
    const { tree } = mount({ view });
    expect(tree.toJSON()).toBeNull();
    expect(texts(tree)).toEqual([]);
  });

  it("names the approval mode in the collapsed accessibility label", () => {
    const { tree } = mount({ compact: true });
    const pill = byLabel(tree, "Model, reasoning and approval mode: Claude · Balanced");
    expect(pill.props.accessibilityLabel).toContain("approval mode");
  });
});
