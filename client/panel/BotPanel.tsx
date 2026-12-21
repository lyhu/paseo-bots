import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { botProblems, type Bot, type BotGroup, type HistoryEntry, type Library } from "../../shared/bot";
import { SETTINGS_NAV_WIDTH } from "../../shared/layout";
import { useBotHost, type LocalHost } from "../data";
import { nativeTokens, useHover } from "../native";
import { ui } from "../typography";
import { AccessSection, ModelSection, PermissionsSection } from "./AgentSections";
import { Alert, SearchField, useCompact } from "./controls";
import { IdentitySection } from "./IdentitySection";
import { MemorySection, PlaybooksSection, SkillsSection, SoulSection } from "./KnowledgeSections";
import { HistorySection, OverviewSection, UsageSection } from "./OverviewSections";
import { RoutinesSection } from "./RoutinesSection";
import { ProjectsSection } from "./ProjectsSection";
import { PAGE_STYLE, PageTitle } from "../ui/settings-page";
import { ResizeHandle } from "../ui/Columns";
import { tooltip } from "../ui/Tooltip";
import { translate, useI18n, useT } from "../i18n";

type Colors = PluginTheme["colors"];

export type SectionId = "overview" | "identity" | "soul" | "skills" | "playbooks" | "memory" | "routines" | "projects" | "access" | "model" | "permissions" | "history" | "usage";

interface SectionEntry {
  id: SectionId;
  label: string;
  icon: string;
  /** Setting names inside the section; search matches and lists them. */
  rows: string[];
  keywords: string;
  /** Browsing rather than settings: opens as a modal instead of a page. */
  modal?: boolean;
}

// OpenMausBot's order (bot-settings/sections.ts), minus sections Paseo has no equivalent for,
// grouped like Paseo's settings sidebar.
const GROUPS: { label: string; sections: SectionEntry[] }[] = [
  {
    label: "Bot",
    sections: [
      { id: "overview", label: "Overview", icon: "LayoutDashboard", rows: ["Set up with the bot", "System prompt"], keywords: "summary setup prompt preview tokens" },
      { id: "identity", label: "Identity", icon: "IdCard", rows: ["Avatar", "Colour", "Shape", "Image URL", "Name", "Title", "Blurb", "Voice", "Read replies aloud"], keywords: "description picture color face upload generate speech speak tts" },
      { id: "soul", label: "Soul", icon: "ScrollText", rows: ["Standing instructions"], keywords: "system prompt soul behaviour behavior" },
    ],
  },
  {
    label: "Knowledge",
    sections: [
      { id: "skills", label: "Skills", icon: "Puzzle", rows: ["Library skills"], keywords: "skill github SKILL.md library" },
      { id: "playbooks", label: "Playbooks", icon: "BookOpenCheck", rows: ["New playbook", "Trigger words", "Steps"], keywords: "playbook process guidance triggers steps procedure" },
      { id: "memory", label: "Memory", icon: "Brain", rows: ["MEMORY.md", "Topic files", "Changes", "Daily log", "New topic file"], keywords: "memory notes remember undo journal log" },
    ],
  },
  {
    label: "Automation",
    sections: [
      { id: "routines", label: "Routines", icon: "CalendarClock", rows: ["New routine", "Cadence", "Run now"], keywords: "schedule routine daily interval cron automation" },
      { id: "projects", label: "Projects", icon: "Network", rows: ["Linked projects", "Remote agents", "Project activity", "Fleet admin"], keywords: "project host server remote dev test prod workspace agent dispatch fleet link" },
    ],
  },
  {
    label: "Agent",
    sections: [
      { id: "access", label: "Access", icon: "KeyRound", rows: ["Working folder", "Paseo tools", "MCP servers", "Connected apps", "Always allowed"], keywords: "folder directory path mcp tools apps composio gmail slack grants library" },
      { id: "model", label: "Model", icon: "Sparkles", rows: ["Host", "Agent profile", "Provider", "Model", "Thinking"], keywords: "effort reasoning" },
      { id: "permissions", label: "Permissions", icon: "Shield", rows: ["Mode", "Contact other bots", "Allowed commands"], keywords: "approval permissions ask auto bots contact delegate commands allowlist shell" },
    ],
  },
  {
    label: "Activity",
    sections: [
      { id: "history", label: "History", icon: "History", rows: ["Earlier versions"], keywords: "undo restore changes", modal: true },
      { id: "usage", label: "Usage", icon: "ChartNoAxesColumn", rows: ["Chats", "Tokens", "Cost"], keywords: "usage", modal: true },
    ],
  },
];

const SECTIONS = GROUPS.flatMap((group) => group.sections);

export function botSectionTitle(id: string | undefined): string | null {
  return SECTIONS.find((entry) => entry.id === id && !entry.modal)?.label ?? null;
}

export interface PanelProps {
  colors: Colors;
  bot: Bot;
  localHost: LocalHost;
  history: HistoryEntry[];
  /** The shared skills and MCP servers the bot picks from. */
  library: Library;
  groups: readonly BotGroup[];
  onPatch(patch: Partial<Bot>): void;
  /** Saves pending edits now (routines run from the saved bot). */
  flush(): Promise<void>;
  onRestore(snapshot: Bot): void;
  onSetup(): void;
  /** Shows one of the bot's chats (a routine run). */
  onOpenChat(chatId: string): void;
}

interface BotPanelProps extends PanelProps {
  /** Open section (detail view), or null for the section list. */
  section: SectionId | null;
  onSection(section: SectionId | null): void;
  onClose(): void;
  /** The surface's compact layout; falls back to the window width. */
  compact?: boolean;
  /** 表面宽度；足够宽（>= 520）时显示桌面版双栏设置页。 */
  availableWidth?: number;
  /** 设置导航列宽；拖动时左右改变宽度，受 SETTINGS_NAV_WIDTH 的最小值约束。 */
  navWidth: number;
  onResizeNav(width: number): void;
  onCommitNav(width: number): void;
  /** The home indicator on phones. */
  bottomInset: number;
  hostHeader?: boolean;
}

/**
 * Bot 设置。宽屏使用桌面版页面：默认 150 宽的 settings sidebar，section 内容放在 520 宽的列里。
 * 导航与内容之间的分隔线可以拖动（有最小宽度），设置面板本身的左缘由 SurfaceLayout 负责。
 * 窄屏沿用 Paseo 的 compact 列表 + 详情（docs/design.md §9）：一个 section 列表，以及一个
 * header 带返回箭头的详情页。
 */
export function BotPanel(props: BotPanelProps) {
  const tr = useT();
  const { locale } = useI18n();
  const { colors, bot, localHost, section, onSection, onClose, bottomInset } = props;
  const compact = useCompact(props.compact);
  const [query, setQuery] = useState("");
  const host = useBotHost(bot.hostId, localHost);
  const problems = botProblems(bot, host.isLocal).map((problem) => translate(locale, problem));
  const [sheet, setSheet] = useState<SectionEntry | null>(null);
  const wide = !compact && (props.availableWidth ?? 1024) >= 520;
  const navWidth = Math.min(SETTINGS_NAV_WIDTH.max, Math.max(SETTINGS_NAV_WIDTH.min, props.navWidth));
  const open = section ? SECTIONS.find((entry) => entry.id === section && !entry.modal) : undefined;
  const choose = (entry: SectionEntry) => (entry.modal ? setSheet(entry) : onSection(entry.id));
  const sheetModal = sheet ? (
    <Modal title={translate(locale, sheet.label)} open onOpenChange={(next) => !next && setSheet(null)}>
      <Modal.Content>{renderSection(sheet.id, props)}</Modal.Content>
    </Modal>
  ) : null;

  if (wide) {
    // 弹窗类 section（history/usage）没有自己的页面；保留最后一个真实页面（Overview）。
    const shown = open ?? SECTIONS.find((entry) => entry.id === "overview")!;
    return (
      <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
        {props.hostHeader ? null : (
          <PanelHeader colors={colors} compact={compact} title={bot.name || tr("Untitled bot")} onBack={onClose} onClose={onClose} backLabel="Back to chat" />
        )}
        <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
          <View style={{ width: navWidth, backgroundColor: nativeTokens(colors).surfaceSidebar, borderRightWidth: 1, borderRightColor: colors.border }}>
            <SettingsNav
              colors={colors}
              compact={compact}
              query={query}
              onQuery={setQuery}
              problems={problems}
              selected={shown.id}
              onChoose={choose}
              bottomInset={bottomInset}
              showChevrons={false}
              contentPaddingBottom={16 + bottomInset}
            />
            <ResizeHandle side="right" width={navWidth} onResize={props.onResizeNav} onCommit={props.onCommitNav} />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <ScrollView key={shown.id} keyboardShouldPersistTaps="handled" contentContainerStyle={[PAGE_STYLE, { maxWidth: 520, paddingBottom: PAGE_STYLE.paddingBottom + bottomInset }]}>
              <PageTitle colors={colors} title={translate(locale, shown.label)} />
              {renderSection(shown.id, props)}
            </ScrollView>
          </View>
        </View>
        {sheetModal}
      </View>
    );
  }

  if (open) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
        {props.hostHeader ? null : <PanelHeader colors={colors} compact={compact} title={translate(locale, open.label)} onBack={() => onSection(null)} onClose={onClose} />}
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 16, paddingTop: 24, paddingBottom: 32 + bottomInset }}>
          {renderSection(open.id, props)}
        </ScrollView>
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      {props.hostHeader ? null : <PanelHeader colors={colors} compact={compact} title={bot.name || tr("Untitled bot")} onClose={onClose} />}
      <SettingsNav
        colors={colors}
        compact={compact}
        query={query}
        onQuery={setQuery}
        problems={problems}
        onChoose={choose}
        bottomInset={bottomInset}
        showChevrons
        contentPaddingBottom={24 + bottomInset}
      />
      {sheetModal}
    </View>
  );
}

/** section 导航：搜索框、problems 提示，然后是分组或搜索结果。 */
function SettingsNav({
  colors,
  compact,
  query,
  onQuery,
  problems,
  selected,
  onChoose,
  bottomInset,
  showChevrons,
  contentPaddingBottom,
}: {
  colors: Colors;
  compact: boolean;
  query: string;
  onQuery(text: string): void;
  problems: string[];
  selected?: SectionId;
  onChoose(entry: SectionEntry): void;
  bottomInset: number;
  showChevrons: boolean;
  contentPaddingBottom?: number;
}) {
  const tr = useT();
  const { locale } = useI18n();
  const needle = query.trim().toLowerCase();
  // 同时匹配英文 source 与中文译文（label/keywords/rows）。
  const matches = needle
    ? SECTIONS.flatMap((entry) => {
        const rows = entry.rows.filter((row) => row.toLowerCase().includes(needle) || translate(locale, row).toLowerCase().includes(needle));
        const haystack = `${entry.label} ${entry.keywords} ${translate(locale, entry.label)} ${translate(locale, entry.keywords)}`;
        const hit = rows.length > 0 || haystack.toLowerCase().includes(needle);
        return hit ? [{ entry, rows }] : [];
      })
    : [];

  return (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: contentPaddingBottom ?? 16 + bottomInset }}>
      <View style={{ paddingHorizontal: 8, paddingTop: 8, gap: 8 }}>
        <SearchField colors={colors} value={query} onChangeText={onQuery} placeholder={tr("Search settings")} />
        {problems.length > 0 ? <Alert colors={colors} variant="warning" title={tr("Needs attention")} description={problems} /> : null}
      </View>
      {needle ? (
        <View style={{ paddingVertical: 8, paddingHorizontal: 8, gap: 2 }}>
          {matches.map(({ entry, rows }) => (
            <SectionRow key={entry.id} colors={colors} compact={compact} entry={entry} hint={rows.map((row) => translate(locale, row)).join(", ")} chevron={showChevrons} onPress={() => onChoose(entry)} />
          ))}
          {matches.length === 0 ? (
            <Text style={{ fontSize: ui(14), color: colors.foregroundMuted, textAlign: "center", paddingVertical: 32 }}>{tr('No settings match "{{query}}"', { query: query.trim() })}</Text>
          ) : null}
        </View>
      ) : (
        GROUPS.map((group) => (
          <View key={group.label} style={{ paddingVertical: 8, paddingHorizontal: 8, gap: 2 }}>
            <Text style={{ fontSize: ui(14), color: nativeTokens(colors).foregroundExtraMuted, paddingHorizontal: 8, paddingVertical: 4 }}>{translate(locale, group.label)}</Text>
            {group.sections.map((entry) => (
              <SectionRow key={entry.id} colors={colors} compact={compact} entry={entry} selected={entry.id === selected} chevron={showChevrons} onPress={() => onChoose(entry)} />
            ))}
          </View>
        ))
      )}
    </ScrollView>
  );
}

function renderSection(id: SectionId, props: PanelProps): ReactNode {
  switch (id) {
    case "overview":
      return <OverviewSection {...props} />;
    case "identity":
      return <IdentitySection {...props} />;
    case "soul":
      return <SoulSection {...props} />;
    case "skills":
      return <SkillsSection {...props} />;
    case "playbooks":
      return <PlaybooksSection {...props} />;
    case "memory":
      return <MemorySection {...props} />;
    case "routines":
      return <RoutinesSection {...props} />;
    case "projects":
      return <ProjectsSection {...props} />;
    case "access":
      return <AccessSection {...props} />;
    case "model":
      return <ModelSection {...props} />;
    case "permissions":
      return <PermissionsSection {...props} />;
    case "history":
      return <HistorySection {...props} />;
    case "usage":
      return <UsageSection {...props} />;
  }
}

/**
 * Paseo 的 settings sidebar 条目（settings-screen.tsx 的 sidebarStyles.item：最小高度 28，
 * 内边距 4/8，圆角 8，16pt 图标，muted 14pt 标签，hover 时用 surfaceSidebarHover）。宽屏用作
 * 选中态导航（选中项高亮，不显示 chevron）；compact 下列表替换为详情页，此时才显示 drill-in
 * chevron。compact 下按触控尺寸（36）。
 */
function SectionRow({
  colors,
  compact,
  entry,
  hint,
  onPress,
  selected,
  chevron,
}: {
  colors: Colors;
  compact: boolean;
  entry: SectionEntry;
  hint?: string;
  onPress(): void;
  selected?: boolean;
  chevron?: boolean;
}) {
  const { locale } = useI18n();
  const { hovered, hoverProps } = useHover();
  const active = selected || hovered;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={translate(locale, entry.label)}
      accessibilityState={selected ? { selected: true } : undefined}
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: compact ? 36 : 28,
        paddingVertical: 4,
        paddingHorizontal: 8,
        borderRadius: 8,
        backgroundColor: active || pressed ? colors.surface1 : "transparent",
      })}
    >
      <Icon name={entry.icon} size={16} color={active ? colors.foreground : colors.foregroundMuted} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={1} style={{ fontSize: ui(14), color: active ? colors.foreground : colors.foregroundMuted }}>
          {translate(locale, entry.label)}
        </Text>
        {hint ? (
          <Text numberOfLines={1} style={{ fontSize: ui(12), color: colors.foregroundMuted }}>
            {hint}
          </Text>
        ) : null}
      </View>
      {chevron && !entry.modal ? <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} /> : null}
    </Pressable>
  );
}

/**
 * One header row: the bot name on the list, a back arrow and the section title on a
 * detail page (BackHeader), and the close button. 36 high on desktop, 48 on compact;
 * the title is ScreenTitle (14pt, weight 300 desktop / 400 compact).
 */
function PanelHeader({ colors, compact, title, onBack, onClose, backLabel = "Back to bot settings" }: { colors: Colors; compact: boolean; title: string; onBack?: () => void; onClose(): void; backLabel?: string }) {
  const { locale } = useI18n();
  return (
    <View
      style={{
        height: compact ? 56 : 36,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: onBack ? 4 : compact ? 16 : 12,
        paddingRight: compact ? 8 : 4,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface0,
      }}
    >
      {onBack ? <HeaderButton colors={colors} compact={compact} icon="ArrowLeft" label={translate(locale, backLabel)} iconSize={20} onPress={onBack} /> : null}
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: ui(14), fontWeight: compact ? "400" : "300", color: colors.foreground }}>
        {title}
      </Text>
      <HeaderButton colors={colors} compact={compact} icon="X" label={translate(locale, "Close bot settings")} iconSize={18} onPress={onClose} />
    </View>
  );
}

/** Header control: 34 box on desktop, 32 on compact; interactionHighlight on hover and press. */
function HeaderButton({ colors, compact, icon, label, iconSize, onPress }: { colors: Colors; compact: boolean; icon: string; label: string; iconSize: number; onPress(): void }) {
  const { hovered, hoverProps } = useHover();
  const box = compact ? 32 : 34;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      {...tooltip(label, "bottom")}
      hitSlop={8}
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => ({
        width: box,
        height: box,
        borderRadius: 8,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: hovered || pressed ? nativeTokens(colors).interactionHighlight : "transparent",
      })}
    >
      <Icon name={icon} size={iconSize} color={hovered ? colors.foreground : colors.foregroundMuted} />
    </Pressable>
  );
}
