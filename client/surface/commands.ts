import { randomSeed } from "../../shared/avatar";
import type { Bot, BotGroup, BotListUi, BotSettingsValues } from "../../shared/bot";
import { withoutBot } from "../../shared/groups";

// Surface 级 Bot / Team 领域变更的纯规则模块（in-process，可脱离 React 树直接单测）。

/** 删除 Bot 时同步清理 settings 中的 bots、history、bookmarks 与 groups 成员关系。 */
export function removeBotSettings(values: BotSettingsValues, botId: string, now: string): BotSettingsValues {
  return {
    ...values,
    bots: values.bots.filter((entry) => entry.id !== botId),
    history: values.history.filter((entry) => entry.botId !== botId),
    bookmarks: values.bookmarks?.filter((entry) => entry.botId !== botId),
    groups: withoutBot(values.groups ?? [], botId, now),
  };
}

/** 删除 Bot 时同步清理列表 UI 偏好（折叠状态、置顶会话、会话排序）。 */
export function removeBotListUi(current: BotListUi, botId: string): BotListUi {
  const { [botId]: _order, ...chatOrder } = current.chatOrder;
  return {
    ...current,
    collapsed: current.collapsed.filter((id) => id !== botId),
    pinnedChats: current.pinnedChats.filter((pin) => pin.botId !== botId),
    chatOrder,
  };
}

/** 从 settings 中删除一个团队分组（保留其成员 Bot）。 */
export function deleteTeamSettings(values: BotSettingsValues, groupId: string): BotSettingsValues {
  return {
    ...values,
    groups: (values.groups ?? []).filter((entry) => entry.id !== groupId),
  };
}

/** 构造复制 Bot 的完整对象：保留宿主与库引用、刷新头像种子，且不继承导出剥离的本地特权。 */
export function buildDuplicateBot(original: Bot, imported: Bot, seed = randomSeed()): Bot {
  return {
    ...imported,
    name: `${original.name} copy`,
    hostId: original.hostId,
    cwd: original.cwd,
    alwaysAllow: original.alwaysAllow,
    skillIds: original.skillIds,
    mcpServerIds: original.mcpServerIds,
    avatar: { ...original.avatar, seed },
  };
}

/** 从本机 provider 列表中选取默认就绪 provider（优先 claude）。 */
export function readyDefaultProvider(providers: readonly { provider: string; status: string }[] | undefined): string {
  const ready = (providers ?? []).filter((entry) => entry.status === "ready");
  return (ready.find((entry) => entry.provider === "claude") ?? ready[0])?.provider ?? "";
}

/**
 * 计算将 bot 上移/下移一位的 settings 变更函数；若不可移动（边界、幕僚长或跨置顶区）返回 undefined。
 */
export function buildMoveBotMutation(
  bot: Bot,
  delta: -1 | 1,
  context: { listed: readonly Bot[]; openTab: { bots: readonly Bot[]; group?: BotGroup | null } | null; now?: () => string },
): ((values: BotSettingsValues) => BotSettingsValues) | undefined {
  const shown = context.openTab?.bots ?? context.listed;
  const index = shown.findIndex((entry) => entry.id === bot.id);
  const neighbour = shown[index + delta];
  if (index === -1 || !neighbour) return undefined;
  const swap = (ids: readonly string[]) => ids.map((id) => (id === bot.id ? neighbour.id : id === neighbour.id ? bot.id : id));
  const group = context.openTab?.group;
  if (group) {
    if (bot.id === group.leadId || neighbour.id === group.leadId) return undefined;
    return (values) => ({
      ...values,
      groups: (values.groups ?? []).map((entry) =>
        entry.id === group.id ? { ...entry, memberIds: swap(entry.memberIds), updatedAt: (context.now ?? (() => new Date().toISOString()))() } : entry,
      ),
    });
  }
  if (neighbour.pinned !== bot.pinned) return undefined;
  return (values) => {
    const order = swap(values.bots.map((entry) => entry.id));
    return { ...values, bots: order.map((id) => values.bots.find((entry) => entry.id === id)!) };
  };
}
