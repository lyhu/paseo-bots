import type { Bot } from "../shared/bot";
import { BOT_LABEL } from "../shared/bot";
import { pendingItems, type PendingCoverage, type PendingItem, type PendingPermissionInput } from "../shared/pending";
import type { Task } from "../shared/tasks";
import type { BotsHost } from "./host";
import { interactions } from "./interactions";
import type { PaseoApi } from "./paseo";
import { listPendingProposals } from "./proposals";
import { taskStore, tasksEnabled } from "./tasks";

// 只读聚合：宿主 pending permission、插件 pending proposal、等待回答的 interaction，
// 以及任务编排里需要关注的任务和等待回答的 Gate。
// 每一类单独容错，某一类读取失败时只把它的 coverage 标成 false，不拖垮整个列表。

const PAGE = 100;
type AgentListPage = Awaited<ReturnType<PaseoApi["agents"]["list"]>>;

export interface PendingWork {
  generatedAt: string;
  coverage: PendingCoverage;
  remoteSkipped: number;
  items: PendingItem[];
}

interface PermissionRead {
  items: PendingPermissionInput[];
  ok: boolean;
}

async function listPermissions(host: BotsHost, bots: readonly Bot[]): Promise<PermissionRead> {
  const items: PendingPermissionInput[] = [];
  const paseo = host.paseo;
  // 没有本地 Bot 时，这个空的权限范围本身就是完整的。
  if (!paseo) return { items, ok: bots.length === 0 };
  let ok = true;
  for (const bot of bots) {
    try {
      let cursor: string | null = null;
      const cursors = new Set<string>();
      for (;;) {
        const page: AgentListPage = await paseo.agents.list({
          filter: { labels: { [BOT_LABEL]: bot.id }, includeBackground: true, includeArchived: false },
          page: { limit: PAGE, ...(cursor ? { cursor } : {}) },
        });
        for (const { agent } of page.entries) {
          for (const permission of agent.pendingPermissions ?? []) {
            items.push({
              botId: bot.id,
              agentId: agent.id,
              requestId: permission.id,
              title: permission.title,
              name: permission.name,
              description: permission.description,
            });
          }
        }
        if (!page.pageInfo?.hasMore) break;
        const next = page.pageInfo.nextCursor;
        if (!next) break;
        if (cursors.has(next)) throw new Error("The chat list did not advance while reading pending permissions.");
        cursors.add(next);
        cursor = next;
      }
    } catch (error) {
      ok = false;
      console.error(`paseo-bots: could not read pending permissions for bot ${bot.id}`, error);
    }
  }
  return { items, ok };
}

/**
 * 返回当前安装的待处理事项。`botId` 可选，用于只看一个 Bot。
 * 远端 Bot（`hostId !== null`）无法从本机枚举聊天，计入 `remoteSkipped`，不静默丢弃。
 */
export async function listPendingWork(host: BotsHost, botId?: string): Promise<PendingWork> {
  const generatedAt = new Date().toISOString();
  const bots = (await host.bots()).filter((bot) => !botId || bot.id === botId);
  const local = bots.filter((bot) => bot.hostId === null && !bot.archived);
  const remoteSkipped = bots.filter((bot) => bot.hostId !== null).length;

  const permissions = await listPermissions(host, local);

  let proposalsOk = true;
  let proposals: Awaited<ReturnType<typeof listPendingProposals>> = [];
  try {
    proposals = await listPendingProposals();
  } catch (error) {
    proposalsOk = false;
    console.error("paseo-bots: could not read pending proposals", error);
  }

  let interactionsOk = true;
  let cards: Awaited<ReturnType<typeof interactions.listPending>> = [];
  try {
    cards = await interactions.listPending();
  } catch (error) {
    interactionsOk = false;
    console.error("paseo-bots: could not read pending interactive cards", error);
  }

  // 任务编排关闭时这里就是完整的空集合，和 tasks.list 的行为保持一致。
  let tasksOk = true;
  let tasks: Task[] = [];
  try {
    tasks = tasksEnabled() ? await taskStore().list() : [];
  } catch (error) {
    tasksOk = false;
    console.error("paseo-bots: could not read pending tasks and gates", error);
  }

  // 已删除 Bot 的待处理事项没有可回的聊天，统一在 shared 策略里剔除；
  // 这里只提供当前安装的 Bot 集合与可选单 Bot 过滤。
  const known = new Set(bots.map((bot) => bot.id));
  return {
    generatedAt,
    coverage: {
      permissions: permissions.ok,
      proposals: proposalsOk,
      interactions: interactionsOk,
      tasks: tasksOk,
      gates: tasksOk,
    },
    remoteSkipped,
    items: pendingItems(
      { permissions: permissions.items, proposals, interactions: cards, tasks },
      { knownBots: known, botId },
    ),
  };
}
