import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginScreenProps, PluginOpenScreenInput } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode, RefObject } from "react";
import { Pressable, Text, View } from "react-native";
import type { BotScreen } from "../screen-navigation";
import { parentScreen } from "../screen-navigation";
import { nativeTokens } from "../native";
import { ResizeHandle, SlideOver } from "../ui/Columns";
import { ui } from "../typography";
import { translate, useI18n, useT } from "../i18n";

type Colors = PluginTheme["colors"];

export interface SurfaceLayoutProps {
  colors: Colors;
  layout: PluginScreenProps["layout"];
  routed: boolean;
  screen: BotScreen;
  params: PluginScreenProps["params"];
  openScreen?: (input: PluginOpenScreenInput) => void;
  paneRef: RefObject<View | null>;
  /** routed 下没有独立页面时是否替换成列表；否则显示 pane。 */
  paneActive: boolean;
  /** 顶部 Team tabs（桌面整行 / compact 切换器）。 */
  tabRow: ReactNode;
  tabSwitcher: ReactNode;
  sidebar: ReactNode;
  pane: ReactNode;
  settingsPanel: ReactNode;
  libraryScreen: ReactNode;
  columns: { list: number; panel: number | null };
  onResizeList(width: number): void;
  onCommitList(width: number): void;
  onResizePanel(width: number): void;
  onCommitPanel(width: number): void;
  onCloseSlideOver(): void;
  onClosePanel(): void;
  /** 设置面板内的 Back：返回 true 表示已消费。 */
  onBackPanel(): boolean;
  onCloseLibrary(): void;
}

/**
 * 四种布局分支（routed / compact / desktop / library）。纯展示：
 * 状态、dispatch 与尺寸都由 BotsSurface 注入，渲染顺序与 Suspense/保活语义保持不变。
 */
export function SurfaceLayout({
  colors,
  layout,
  routed,
  screen,
  params,
  openScreen,
  paneRef,
  paneActive,
  tabRow,
  tabSwitcher,
  sidebar,
  pane,
  settingsPanel,
  libraryScreen,
  columns,
  onResizeList,
  onCommitList,
  onResizePanel,
  onCommitPanel,
  onCloseSlideOver,
  onClosePanel,
  onBackPanel,
  onCloseLibrary,
}: SurfaceLayoutProps) {
  if (routed) {
    return (
      <View ref={paneRef} collapsable={false} style={{ flex: 1 }}>
        {screen !== "bots" ? <MobileNavigation colors={colors} screen={screen} params={params} openScreen={openScreen!} /> : null}
        {libraryScreen ?? settingsPanel ?? (paneActive ? pane : (
          <>
            {tabSwitcher}
            {sidebar}
          </>
        ))}
      </View>
    );
  }

  if (layout.compact) {
    return (
      <View ref={paneRef} collapsable={false} style={{ flex: 1 }}>
        {tabSwitcher}
        {sidebar}
        {paneActive ? <SlideOver onClose={onCloseSlideOver}>{pane}</SlideOver> : null}
        {settingsPanel ? (
          <SlideOver onClose={onClosePanel} onBack={onBackPanel}>
            {settingsPanel}
          </SlideOver>
        ) : null}
        {libraryScreen ? <SlideOver onClose={onCloseLibrary}>{libraryScreen}</SlideOver> : null}
      </View>
    );
  }

  // 桌面：列表 + 聊天 + 可选的设置面板（宽度不足时由 BotsSurface 整屏接管）。
  return (
    <>
      {tabRow}
      <View style={{ flex: 1, flexDirection: "row" }}>
        <View style={{ width: columns.list, borderRightWidth: 1, borderRightColor: colors.border, backgroundColor: nativeTokens(colors).surfaceSidebar }}>
          {sidebar}
          <ResizeHandle side="right" width={columns.list} onResize={onResizeList} onCommit={onCommitList} />
        </View>
        <View ref={paneRef} collapsable={false} style={{ flex: 1, minWidth: 0 }}>{pane}</View>
        {columns.panel !== null && settingsPanel ? (
          <View style={{ width: columns.panel, flexShrink: 0, borderLeftWidth: 1, borderLeftColor: colors.border, backgroundColor: colors.surface0 }}>
            {settingsPanel}
            <ResizeHandle side="left" width={columns.panel} onResize={onResizePanel} onCommit={onCommitPanel} />
          </View>
        ) : null}
      </View>
    </>
  );
}

/** Always available, including when a phone restores a detail page with no Back history. */
function MobileNavigation({ colors, screen, params, openScreen }: {
  colors: Colors;
  screen: BotScreen;
  params: PluginScreenProps["params"];
  openScreen(input: PluginOpenScreenInput): void;
}) {
  const tr = useT();
  const { locale } = useI18n();
  const parent = parentScreen(screen, params);
  const link = (label: string, target: PluginOpenScreenInput) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={tr("Back to {{label}}", { label: translate(locale, label) })}
      onPress={() => openScreen(target)}
      style={({ pressed }) => ({ minHeight: 44, paddingHorizontal: 12, flexDirection: "row", alignItems: "center", gap: 6, borderRadius: 8, backgroundColor: pressed ? colors.surface1 : "transparent" })}
    >
      <Icon name="ChevronLeft" size={16} color={colors.foregroundMuted} />
      <Text style={{ color: colors.foregroundMuted, fontSize: ui(14) }}>{translate(locale, label)}</Text>
    </Pressable>
  );
  return (
    <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 4, backgroundColor: colors.surface0 }}>
      {link("Bots", { screenId: "bots" })}
      {parent && parent.target.screenId !== "bots" ? link(parent.label, parent.target) : null}
    </View>
  );
}
