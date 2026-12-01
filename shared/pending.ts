import { z } from "zod";
import type { Interaction } from "./interaction";
import type { Proposal } from "./proposals";

// 跨 Bot 的只读待处理列表：把三类需要用户回答的事实归一化成同一行形状。
// 这里只做纯数据转换，不读取存储，也不包含任何 Node 或 React 依赖。

export const PENDING_KINDS = ["permission", "proposal", "interaction"] as const;
export type PendingKind = (typeof PENDING_KINDS)[number];

/** 同一时刻的固定顺序：宿主权限最急，其次是插件提案，最后是交互卡片。 */
const KIND_ORDER: Record<PendingKind, number> = { permission: 0, proposal: 1, interaction: 2 };

export const PendingItemSchema = z.object({
  botId: z.string(),
  agentId: z.string(),
  kind: z.enum(PENDING_KINDS),
  requestId: z.string(),
  title: z.string(),
  createdAt: z.string().nullable(),
});
export type PendingItem = z.infer<typeof PendingItemSchema>;

/** 宿主 pending permission 的最小投影；description 仅在缺少 title 时用作标题。 */
export interface PendingPermissionInput {
  botId: string;
  agentId: string;
  requestId: string;
  title?: string | null;
  name?: string | null;
  description?: string | null;
}

/** 只取归一化需要的字段；直接使用存储记录类型，保留 `kind` 判别联合。 */
export type PendingProposalInput = Proposal;
export type PendingInteractionInput = Interaction;

export interface PendingSources {
  permissions: readonly PendingPermissionInput[];
  proposals: readonly PendingProposalInput[];
  interactions: readonly PendingInteractionInput[];
}

function permissionTitle(input: PendingPermissionInput): string {
  return input.title?.trim() || input.name?.trim() || input.description?.trim() || "Permission request";
}

function proposalTitle(proposal: PendingProposalInput): string {
  switch (proposal.kind) {
    case "skill": return proposal.data.name || "Skill proposal";
    case "routine": return proposal.data.name || "Routine proposal";
    case "changes": return proposal.data.summary || "Setup changes";
  }
}

/** 返回毫秒时间；缺失或无法解析的时间排在最后。 */
function timeOf(iso: string | null): number | null {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? null : value;
}

function compare(a: PendingItem, b: PendingItem): number {
  const at = timeOf(a.createdAt);
  const bt = timeOf(b.createdAt);
  if (at !== bt) {
    if (at === null) return 1;
    if (bt === null) return -1;
    return bt - at;
  }
  const kind = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
  if (kind !== 0) return kind;
  return `${a.botId}\0${a.agentId}\0${a.requestId}`.localeCompare(`${b.botId}\0${b.agentId}\0${b.requestId}`);
}

/**
 * 过滤出仍在等待用户回答的事项并归一化。
 * 行身份是 `botId + agentId + kind + requestId`，因此不同聊天里偶然相同的请求 id 不会互相覆盖；
 * 同一聊天的多个 permission 各有自己的 requestId，各占一行。
 */
export function pendingItems(sources: PendingSources): PendingItem[] {
  const seen = new Set<string>();
  const items: PendingItem[] = [];
  const add = (item: PendingItem) => {
    const key = `${item.botId}\0${item.agentId}\0${item.kind}\0${item.requestId}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push(item);
  };

  for (const permission of sources.permissions) {
    add({
      botId: permission.botId,
      agentId: permission.agentId,
      kind: "permission",
      requestId: permission.requestId,
      title: permissionTitle(permission),
      // 宿主权限请求没有独立的时间戳，宁可留空也不伪造时间。
      createdAt: null,
    });
  }
  for (const proposal of sources.proposals) {
    if (proposal.status !== "pending") continue;
    add({
      botId: proposal.botId,
      agentId: proposal.agentId,
      kind: "proposal",
      requestId: proposal.id,
      title: proposalTitle(proposal),
      createdAt: proposal.createdAt,
    });
  }
  for (const interaction of sources.interactions) {
    if (interaction.status !== "pending") continue;
    add({
      botId: interaction.botId,
      agentId: interaction.agentId,
      kind: "interaction",
      requestId: interaction.id,
      title: interaction.spec.title,
      createdAt: interaction.createdAt,
    });
  }
  return items.sort(compare);
}
