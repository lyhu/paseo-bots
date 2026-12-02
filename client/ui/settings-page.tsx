import type { PluginTheme } from "@getpaseo/plugin";
import { Text } from "react-native";
import { ui } from "../typography";

type Colors = PluginTheme["colors"];

/** 设置内容列：内边距 16，顶部 24，最宽 720（settings-screen.tsx）。 */
export const PAGE_STYLE = { padding: 16, paddingTop: 24, paddingBottom: 32, width: "100%", maxWidth: 720, alignSelf: "center" } as const;

/** 设置页标题：26pt medium，距卡片 4，距第一个 section 上方 24。与 Paseo 一致，仅桌面端使用。 */
export function PageTitle({ colors, title }: { colors: Colors; title: string }) {
  return (
    <Text accessibilityRole="header" numberOfLines={2} style={{ marginLeft: 4, marginBottom: 24, fontSize: ui(26), fontWeight: "500", color: colors.foreground }}>
      {title}
    </Text>
  );
}
