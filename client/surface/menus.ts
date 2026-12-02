import type { PluginOpenScreenInput, PluginScreenProps } from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/ui";
import type { QueryClient } from "@tanstack/react-query";
import type { RefObject } from "react";
import type { View, LayoutRectangle } from "react-native";
import { displayTitle } from "../../shared/chat";
import { presetFromBot, type Bot, type BotGroup, type BotListUi, type BotSettingsValues } from "../../shared/bot";
import { moveKey } from "../../shared/sidebar";
import { chatTranscript } from "../../shared/transcript";
import { botMenuEntries, chatMenuEntries } from "../BotDialogs";
import type { ChatMenuContext, MenuSource, Selection } from "../BotSidebar";
import type { BotHost } from "../data";
import type { SectionId } from "../panel/BotPanel";
import { confirmDialog, errorText } from "../native";
import { measureAnchor, type MenuEntry, type MenuSpec } from "../ui/Menu";
import type { Translate } from "../../shared/translate";
import { fullTimeline } from "../useChat";
import type { PaseoAgent } from "../paseo";
import type { SurfaceAction, SurfacePanel } from "./state";

/** 菜单只用到 host 的 key/online/api。 */
export type SurfaceMenuHost = Pick<BotHost, "key" | "online" | "api">;

interface SurfaceToast {
  show(message: string, options?: { variant?: "success" | "error" }): void;
  error(message: string): void;
}

/**
 * 菜单工厂的显式依赖。所有 React 状态与 RPC 都由 BotsSurface 注入，
 * 工厂本身不捕获闭包外的状态，因此可以在测试里用假对象直接调用。
 */
export interface SurfaceMenuDeps {
  menu: { open(spec: MenuSpec): void };
  queryClient: Pick<QueryClient, "getQueryData" | "invalidateQueries">;
  dispatch(action: SurfaceAction): void;
  resolveHost(hostId: string | null): SurfaceMenuHost;
  navigation: PluginScreenProps["navigation"];
  listUi: BotListUi;
  archivedCount: number;
  openScreen?: (input: PluginOpenScreenInput) => void;
  toast: SurfaceToast;
  updateUi(mutate: (current: BotListUi) => BotListUi): void;
  updateBot(botId: string, patch: Partial<Bot>): Promise<unknown>;
  flush(): Promise<unknown>;
  commit(mutate: (values: BotSettingsValues) => BotSettingsValues): Promise<boolean>;
  select(next: Selection, panel?: SurfacePanel): void;
  openPanel(bot: Bot, section: SectionId | null): void;
  duplicate(bot: Bot): Promise<void>;
  removeBot(bot: Bot): Promise<void>;
  deleteTeam(group: BotGroup): Promise<boolean>;
  moveBot(bot: Bot, delta: -1 | 1): (() => void) | undefined;
  copy(text: string, done: string): void;
  /** 聊天头部的 bot 菜单没有自己的锚点，挂在这个 pane 的右上角。 */
  paneRef: RefObject<View | null>;
  selectionRef: { current: string };
  selectionKey: string;
  selection: Selection | null;
  /** 翻译函数；缺省为恒等，保持英文原样，方便测试与无 Provider 场景。 */
  tr?: Translate;
}

// 缺省没有 Provider 时保持英文，但仍替换 {{name}} 占位符，方便测试与无 Provider 场景。
const identity: Translate = (source, values) =>
  values
    ? source.replace(/\{\{\s*-?\s*([^},\s]+)[^}]*\}\}/g, (match, name: string) => (values[name] === undefined ? match : String(values[name])))
    : source;

/**
 * BotDialogs 的菜单条目只有英文字面量。这里用固定字面量映射翻译 label/pendingLabel，
 * 避免 `tr(variable)`；未收录的字符串保持原样。
 */
function localizeEntries(entries: MenuEntry[], tr: Translate): MenuEntry[] {
  const text: Record<string, string> = {
    "Open bot settings": tr("Open bot settings"),
    "Open in Paseo": tr("Open in Paseo"),
    Unpin: tr("Unpin"),
    "Pin to top": tr("Pin to top"),
    "Move up": tr("Move up"),
    "Move down": tr("Move down"),
    "Rename bot": tr("Rename bot"),
    Duplicate: tr("Duplicate"),
    "Save as preset": tr("Save as preset"),
    Export: tr("Export"),
    "Copy bot ID": tr("Copy bot ID"),
    "Unarchive bot": tr("Unarchive bot"),
    "Archive bot": tr("Archive bot"),
    "Delete bot": tr("Delete bot"),
    "Copy path": tr("Copy path"),
    "Copy chat ID": tr("Copy chat ID"),
    "Copy transcript": tr("Copy transcript"),
    Archive: tr("Archive"),
    "Duplicating...": tr("Duplicating..."),
    "Deleting...": tr("Deleting..."),
    "Copying...": tr("Copying..."),
    "Archiving...": tr("Archiving..."),
  };
  return entries.map((entry) => {
    if (entry.kind === "separator") return entry;
    return {
      ...entry,
      label: text[entry.label] ?? entry.label,
      ...(entry.pendingLabel ? { pendingLabel: text[entry.pendingLabel] ?? entry.pendingLabel } : {}),
    };
  });
}

export interface SurfaceMenus {
  openBotMenu(bot: Bot, anchor: LayoutRectangle, source: MenuSource): void;
  openTeamMenu(group: BotGroup, anchor: LayoutRectangle): void;
  openChatMenu(bot: Bot, chat: PaseoAgent, anchor: LayoutRectangle, source: MenuSource, context: ChatMenuContext): void;
  openDisplayMenu(anchor: LayoutRectangle): void;
  openBotMenuFromPane(bot: Bot): void;
}

/** 构造五个菜单工厂。调用方每次渲染重建，保持与原来的内联闭包一致。 */
export function createSurfaceMenus(deps: SurfaceMenuDeps): SurfaceMenus {
  const {
    menu, queryClient, dispatch, resolveHost, navigation, listUi, archivedCount, openScreen,
    toast, updateUi, updateBot, flush, commit, select, openPanel, duplicate, removeBot,
    deleteTeam, moveBot, copy, paneRef, selectionRef, selectionKey, selection, tr = identity,
  } = deps;

  const openBotMenu = (bot: Bot, anchor: LayoutRectangle, source: MenuSource) => {
    const botHost = resolveHost(bot.hostId);
    const chats = queryClient.getQueryData<PaseoAgent[]>(["paseo-bots", "chats", botHost.key, bot.id]) ?? [];
    const workspaceId = chats.find((chat) => chat.workspaceId)?.workspaceId;
    const openWorkspace = navigation?.openWorkspace;
    menu.open({
      anchor,
      align: source === "kebab" ? "end" : "start",
      width: 220,
      title: tr("Bot actions"),
      entries: localizeEntries(botMenuEntries({
        bot,
        onOpenInPaseo: openWorkspace && workspaceId && botHost.online ? () => openWorkspace({ workspaceId, serverId: botHost.key }) : undefined,
        onOpenSettings: () => openPanel(bot, "identity"),
        onTogglePin: () => void updateBot(bot.id, { pinned: !bot.pinned }),
        onMoveUp: moveBot(bot, -1),
        onMoveDown: moveBot(bot, 1),
        onRename: () => dispatch({ type: "OPEN_RENAME", bot }),
        onDuplicate: () => duplicate(bot).catch((error: unknown) => toast.error(tr("Couldn't duplicate: {{error}}", { error: errorText(error) }))),
        onExport: () => dispatch({ type: "OPEN_EXPORT", bot }),
        onCopyId: () => copy(bot.id, tr("Bot ID copied")),
        onSaveAsPreset: () =>
          void flush()
            .then(() => commit((values) => ({ ...values, presets: [...(values.presets ?? []), presetFromBot(values.bots.find((entry) => entry.id === bot.id) ?? bot)] })))
            .then((saved) => saved && toast.show(tr("Saved {{name}} as a preset. It's under New bot.", { name: bot.name }), { variant: "success" })),
        onToggleArchive: () => void updateBot(bot.id, { archived: !bot.archived }),
        onDelete: async () => {
          const confirmed = await confirmDialog({
            title: tr("Delete bot?"),
            message: tr('Delete "{{name}}"?\n\nIts chats stay on the host and remain in Paseo\'s history.', { name: bot.name }),
            confirmLabel: tr("Delete"),
            cancelLabel: tr("Cancel"),
            destructive: true,
          });
          if (confirmed) await removeBot(bot);
        },
      }), tr),
    });
  };

  const openTeamMenu = (group: BotGroup, anchor: LayoutRectangle) =>
    menu.open({
      anchor,
      align: "end",
      width: 200,
      title: tr("Team actions"),
      entries: [
        { label: tr("Edit team"), icon: "Pencil", onSelect: () => dispatch({ type: "EDIT_TEAM", team: group }) },
        { label: tr("Team map"), icon: "Network", onSelect: () => dispatch({ type: "OPEN_TEAM_MAP" }) },
        { kind: "separator" },
        { label: tr("Delete team"), icon: "Trash2", destructive: true, onSelect: () => void deleteTeam(group) },
      ],
    });

  const openChatMenu = (bot: Bot, chat: PaseoAgent, anchor: LayoutRectangle, source: MenuSource, context: ChatMenuContext) => {
    const botHost = resolveHost(bot.hostId);
    const move = (delta: -1 | 1) => {
      const order = moveKey(context.siblings, chat.id, delta);
      return order ? () => updateUi((current) => ({ ...current, chatOrder: { ...current.chatOrder, [bot.id]: order } })) : undefined;
    };
    const unpin = (current: BotListUi) => ({ ...current, pinnedChats: current.pinnedChats.filter((pin) => pin.chatId !== chat.id) });
    const openAgent = navigation?.openAgent;
    menu.open({
      anchor,
      align: source === "kebab" ? "end" : "start",
      width: 260,
      title: tr("Chat actions"),
      entries: localizeEntries(chatMenuEntries({
        pinned: context.pinned,
        onCopyPath: () => (chat.cwd ? copy(chat.cwd, tr("Path copied")) : toast.error(tr("Chat path not available"))),
        onCopyId: () => copy(chat.id, tr("Chat ID copied")),
        onCopyTranscript: async () => {
          if (!botHost.api) {
            toast.error(tr("Host is not connected"));
            return;
          }
          try {
            const entries = await fullTimeline(botHost.api, chat.id);
            await copyText(chatTranscript({ title: displayTitle(chat.title), botName: bot.name, entries, exportedAt: new Date() }));
            toast.show(tr("Transcript copied"), { variant: "success" });
          } catch (error) {
            toast.error(tr("Couldn't copy the transcript: {{error}}", { error: errorText(error) }));
          }
        },
        onTogglePin: () =>
          updateUi((current) =>
            context.pinned ? unpin(current) : { ...current, pinnedChats: [...current.pinnedChats, { botId: bot.id, chatId: chat.id }] },
          ),
        move: context.pinned || listUi.chatSort !== "manual" ? null : { up: move(-1), down: move(1) },
        onOpenInPaseo: openAgent && botHost.online ? () => openAgent({ agentId: chat.id, serverId: botHost.key }) : undefined,
        onArchive: async () => {
          if (!botHost.api) {
            toast.error(tr("Host is not connected"));
            return;
          }
          try {
            await botHost.api.agents.ref(chat.id).archive();
            if (selection?.chatId === chat.id && selectionRef.current === selectionKey) dispatch({ type: "SET_SELECTION", selection: { botId: bot.id, chatId: null } });
            if (context.pinned) updateUi(unpin);
            await queryClient.invalidateQueries({ queryKey: ["paseo-bots", "chats", botHost.key, bot.id] });
          } catch (error) {
            toast.error(tr("Failed to archive chat: {{error}}", { error: errorText(error) }));
          }
        },
      }), tr),
    });
  };

  const openDisplayMenu = (anchor: LayoutRectangle) => {
    menu.open({
      anchor,
      align: "end",
      width: 232,
      title: tr("Bots"),
      entries: [
        {
          label: tr("Archived bots"),
          trailing: listUi.showArchived ? tr("Shown") : archivedCount ? tr("Hidden ({{count}})", { count: archivedCount }) : tr("Hidden"),
          onSelect: () => updateUi((current) => ({ ...current, showArchived: !current.showArchived })),
        },
        {
          label: tr("Chat order"),
          trailing: listUi.chatSort === "manual" ? tr("Manual") : tr("Last activity"),
          onSelect: () => updateUi((current) => ({ ...current, chatSort: current.chatSort === "manual" ? "activity" : "manual" })),
        },
        ...(openScreen ? [{ kind: "separator" as const }, { label: tr("Manage routines"), icon: "Clock", onSelect: () => openScreen({ screenId: "bot-routines" }) }] : []),
      ],
    });
  };

  const openBotMenuFromPane = (bot: Bot) =>
    void measureAnchor(paneRef).then((rect) =>
      openBotMenu(bot, rect ? { x: rect.x + rect.width - 44, y: rect.y, width: 36, height: 36 } : { x: 0, y: 0, width: 0, height: 0 }, "kebab"),
    );

  return { openBotMenu, openTeamMenu, openChatMenu, openDisplayMenu, openBotMenuFromPane };
}
