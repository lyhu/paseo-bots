import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useRef, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View, useWindowDimensions } from "react-native";
import { useHover } from "../../native";
import { translate, useI18n } from "../../i18n";
import { ui } from "../../typography";
import { measureAnchor, useMenu, type MenuEntry } from "../../ui/Menu";
import { tooltip } from "../../ui/Tooltip";
import type {
  AgentControlKind,
  AgentControlOption,
  AgentControlValue,
  AgentControlsView,
} from "./agent-controls";

type Colors = PluginTheme["colors"];

export type { AgentControlKind } from "./agent-controls";
export type AgentControlOptionView = AgentControlOption;
export type AgentControlValueView = AgentControlValue;
export type AgentControlsViewProps = AgentControlsView;

export interface AgentControlsProps {
  colors: PluginTheme["colors"];
  compact: boolean;
  view: AgentControlsViewProps;
  canSwitch: boolean;
  disabledReason: string | null;
  busyKind: AgentControlKind | null;
  /** Width available to the controls; falls back to the window width when absent. */
  availableWidth?: number;
  onSelect(kind: AgentControlKind, id: string): void | Promise<void>;
  /** Opens the bot's Model settings; adds a "Change provider…" item to the model menu. */
  onOpenModelSettings?: () => void;
}

const PILL_MAX_WIDTH = 180;
const DEFAULT_MENU_WIDTH = 240;
const MODEL_MENU_WIDTH = 440;
/** Below this width the three pills collapse into one. */
const WIDE_MIN_WIDTH = 560;

const KIND_TITLES: Record<AgentControlKind, string> = {
  model: "Model",
  thinking: "Reasoning",
  mode: "Approval mode",
};

/**
 * The composer's model / reasoning / approval-mode controls. Display and
 * interaction only: it renders pills that open a shared menu and forwards the
 * chosen option through `onSelect`; it never talks to Paseo itself.
 */
export function AgentControls(props: AgentControlsProps): ReactNode {
  const { locale } = useI18n();
  const { colors, compact, view, canSwitch, disabledReason, busyKind, availableWidth, onSelect, onOpenModelSettings } = props;
  const { width } = useWindowDimensions();
  if (view.models.length === 0) return null;
  const wide = !compact && (availableWidth ?? width) >= WIDE_MIN_WIDTH;

  if (!wide) {
    const modelLabel = translate(locale, view.model.label);
    const thinkingLabel = view.thinking ? translate(locale, view.thinking.label) : null;
    const collapsed = thinkingLabel ? `${modelLabel} · ${thinkingLabel}` : modelLabel;
    const entries = withSeparators([
      buildSection("model", view.model, view.models, busyKind, canSwitch, onSelect, locale),
      buildSection("thinking", view.thinking, view.thinkingOptions, busyKind, canSwitch, onSelect, locale),
      buildSection("mode", view.mode, view.modes, busyKind, canSwitch, onSelect, locale),
    ]);
    const changeProvider = changeProviderItem(onOpenModelSettings, busyKind, locale);
    if (changeProvider) entries.push({ kind: "separator" }, changeProvider);
    return (
      <View style={{ flexDirection: "row", alignItems: "center", minWidth: 0, flexShrink: 1 }}>
        <Pill
          colors={colors}
          modelPicker
          label={collapsed}
          accessibilityLabel={translate(locale, "Model, reasoning and approval mode: {{value}}", { value: collapsed })}
          title={translate(locale, "Model and reasoning")}
          entries={entries}
          canSwitch={canSwitch}
          canOpen={canSwitch || changeProvider !== null}
          disabledReason={disabledReason}
          busy={busyKind !== null}
        />
      </View>
    );
  }

  const modelEntries = buildSection("model", view.model, view.models, busyKind, canSwitch, onSelect, locale);
  const changeProvider = changeProviderItem(onOpenModelSettings, busyKind, locale);
  if (changeProvider) modelEntries.push({ kind: "separator" }, changeProvider);

  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 1, minWidth: 0 }}>
      <Pill
        colors={colors}
        modelPicker
        label={translate(locale, view.model.label)}
        accessibilityLabel={translate(locale, "Model: {{label}}", { label: view.model.label })}
        title={translate(locale, KIND_TITLES.model)}
        entries={modelEntries}
        canSwitch={canSwitch}
        canOpen={canSwitch || changeProvider !== null}
        disabledReason={disabledReason}
        busy={busyKind === "model"}
      />
      {view.thinking ? (
        <Pill
          colors={colors}
          label={translate(locale, view.thinking.label)}
          accessibilityLabel={translate(locale, "Reasoning: {{label}}", { label: view.thinking.label })}
          title={translate(locale, KIND_TITLES.thinking)}
          entries={buildSection("thinking", view.thinking, view.thinkingOptions, busyKind, canSwitch, onSelect, locale)}
          canSwitch={canSwitch}
          canOpen={canSwitch}
          disabledReason={disabledReason}
          busy={busyKind === "thinking"}
        />
      ) : null}
      {view.mode ? (
        <Pill
          colors={colors}
          label={translate(locale, view.mode.label)}
          accessibilityLabel={translate(locale, "Approval mode: {{label}}", { label: view.mode.label })}
          title={translate(locale, KIND_TITLES.mode)}
          entries={buildSection("mode", view.mode, view.modes, busyKind, canSwitch, onSelect, locale)}
          canSwitch={canSwitch}
          canOpen={canSwitch}
          disabledReason={disabledReason}
          busy={busyKind === "mode"}
        />
      ) : null}
    </View>
  );
}

/** One 28pt pill: a muted single line that opens the shared menu anchored to itself. */
function Pill({
  modelPicker = false,
  colors,
  label,
  accessibilityLabel,
  title,
  entries,
  canSwitch,
  canOpen,
  disabledReason,
  busy,
}: {
  modelPicker?: boolean;
  colors: Colors;
  label: string;
  accessibilityLabel: string;
  title: string;
  entries: MenuEntry[];
  canSwitch: boolean;
  canOpen: boolean;
  disabledReason: string | null;
  busy: boolean;
}) {
  const { locale } = useI18n();
  const { hovered, hoverProps } = useHover();
  const menu = useMenu();
  const anchor = useRef<View>(null);
  const open = async () => {
    if (!canOpen) return;
    const rect = await measureAnchor(anchor);
    if (!rect) return;
    menu.open({ anchor: rect, align: "start", width: modelPicker ? MODEL_MENU_WIDTH : DEFAULT_MENU_WIDTH, title, entries });
  };
  return (
    <Pressable
      ref={anchor}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      disabled={!canOpen}
      onPress={() => void open()}
      {...(canSwitch ? {} : disabledReason ? tooltip(translate(locale, disabledReason)) : {})}
      {...hoverProps}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        flexShrink: 1,
        height: 28,
        borderRadius: 14,
        paddingHorizontal: 8,
        minWidth: 0,
        maxWidth: modelPicker ? undefined : PILL_MAX_WIDTH,
        backgroundColor: hovered && canOpen ? colors.surface2 : "transparent",
        opacity: canOpen ? 1 : 0.5,
      }}
    >
      <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: ui(modelPicker ? 14 : 12), color: colors.foregroundMuted }}>
        {label}
      </Text>
      {modelPicker && canOpen && !busy ? <Icon name="ChevronDown" size={14} color={colors.foregroundMuted} /> : null}
      {busy ? <ActivityIndicator size="small" color={colors.foregroundMuted} /> : null}
    </Pressable>
  );
}

/** One kind's options as menu entries; empty when there is no current value or no options. */
function buildSection(
  kind: AgentControlKind,
  value: AgentControlValueView | null,
  options: AgentControlOptionView[],
  busyKind: AgentControlKind | null,
  canSwitch: boolean,
  onSelect: AgentControlsProps["onSelect"],
  locale: string,
): MenuEntry[] {
  if (!value || options.length === 0) return [];
  return options.map((option) => {
    const entry: MenuEntry = {
      label: option.isDisabled && option.disabledReason ? `${option.label} — ${translate(locale, option.disabledReason)}` : option.label,
      wrapLabel: kind === "model",
      selected: option.id === value.id,
      trailing: option.isDefault ? translate(locale, "Default") : undefined,
      disabled: !canSwitch || !!option.isDisabled || busyKind !== null,
      pendingLabel: busyKind === kind ? translate(locale, "Switching…") : undefined,
      onSelect: () => onSelect(kind, option.id),
    };
    return entry;
  });
}

/** The "Change provider…" entry that opens the bot's Model settings, when a handler is provided. */
function changeProviderItem(
  onOpenModelSettings: (() => void) | undefined,
  busyKind: AgentControlKind | null,
  locale: string,
): MenuEntry | null {
  if (!onOpenModelSettings) return null;
  return { label: translate(locale, "Change provider…"), disabled: busyKind !== null, onSelect: onOpenModelSettings };
}

/** Joins non-empty sections with a separator, used by the narrow collapsed menu. */
function withSeparators(sections: MenuEntry[][]): MenuEntry[] {
  const entries: MenuEntry[] = [];
  sections.forEach((section) => {
    if (section.length === 0) return;
    if (entries.length > 0) entries.push({ kind: "separator" });
    entries.push(...section);
  });
  return entries;
}
