import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useT } from "./i18n";

/** Every Bots view belongs to one native Paseo sidebar entry. */
export function PaseoBotsSidebar({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const tr = useT();
  return <SidebarRow icon="Bot" label={tr("Bots")} active={currentScreen?.screenId === "bots" || currentScreen?.screenId.startsWith("bot-")} onPress={() => openScreen({ screenId: "bots" })} />;
}
