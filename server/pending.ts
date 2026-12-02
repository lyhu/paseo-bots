import type { Bot } from "../shared/bot";
import { BOT_LABEL } from "../shared/bot";
import { pendingItems, type PendingItem, type PendingPermissionInput } from "../shared/pending";
import type { BotsHost } from "./host";
import { interactions } from "./interactions";
import type { PaseoApi } from "./paseo";
import { listPendingProposals } from "./proposals";

// 只读聚合：宿主 pending permission、插件 pending proposal、等待回答的 interaction。
// 每一类单独容错，某一类读取失败时只把它的 coverage 标成 false，不拖垮整个列表。

const PAGE = 100;
type AgentListPage = Awaited<ReturnType<PaseoApi["agents"]["list"]>>;

export interface PendingWork {
  generatedAt: string;
  coverage: { permissions: boolean; proposals: boolean; interactions: boolean };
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

  // Proposals and cards whose bot was deleted have nowhere to go: opening one
  // would target a chat the sidebar no longer shows, so they are left out.
  const known = new Set(bots.map((bot) => bot.id));
  const keep = <T extends { botId: string }>(records: readonly T[]): T[] => records.filter((record) => known.has(record.botId) && (!botId || record.botId === botId));
  return {
    generatedAt,
    coverage: { permissions: permissions.ok, proposals: proposalsOk, interactions: interactionsOk },
    remoteSkipped,
    items: pendingItems({ permissions: permissions.items, proposals: keep(proposals), interactions: keep(cards) }),
  };
}
