import { z } from "zod";
import type { Interaction } from "./interaction";
import type { Proposal } from "./proposals";
import type { Gate, Task } from "./tasks";

// 跨 Bot 的只读待处理列表：把需要用户回答的事实归一化成同一行形状。
// 这里集中定义“什么算需要关注”“已删除 Bot 剔除”和“排序/去重”，
// 只做纯数据转换，不读取存储，也不包含任何 Node 或 React 依赖。

export const PENDING_KINDS = ["permission", "proposal", "interaction", "task", "gate"] as const;
export type PendingKind = (typeof PENDING_KINDS)[number];

/** 同一时刻的固定顺序：宿主权限最急，任务与 Gate 排在最后。 */
const KIND_ORDER: Record<PendingKind, number> = { permission: 0, proposal: 1, interaction: 2, task: 3, gate: 4 };

export const PendingItemSchema = z.object({
  botId: z.string(),
  agentId: z.string(),
  kind: z.enum(PENDING_KINDS),
  requestId: z.string(),
  title: z.string(),
  createdAt: z.string().nullable(),
  /** Task 状态；其他类型的行没有状态。 */
  status: z.string().nullable().default(null),
  /** 次要说明，例如 Gate 所属任务的目标；没有时为空。 */
  detail: z.string().nullable().default(null),
});
export type PendingItem = z.infer<typeof PendingItemSchema>;

/** 每一类来源是否读取成功；客户端只据此提示列表可能不完整。 */
export const PendingCoverageSchema = z.object({
  permissions: z.boolean(),
  proposals: z.boolean(),
  interactions: z.boolean(),
  tasks: z.boolean(),
  gates: z.boolean(),
});
export type PendingCoverage = z.infer<typeof PendingCoverageSchema>;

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
  /** 任务存储的全量任务；缺失时按没有任务处理。 */
  tasks?: readonly Task[];
}

/** 已安装 Bot 与可选单 Bot 过滤；读不懂的来源由调用方标进 coverage。 */
export interface PendingPolicy {
  knownBots?: ReadonlySet<string>;
  botId?: string;
}

/** 任务只有在失败、阻塞或等待决策时才需要用户处理；其余状态由协调器推进。 */
const ATTENTION_STATUSES = new Set<string>(["failed", "blocked", "waiting-gate"]);

export function isAttentionTask(task: Task): boolean {
  return ATTENTION_STATUSES.has(task.status);
}

/** 只有仍待回答的 Gate 能出现在列表里；已回答、已过期、已取消的都不行。 */
export function isPendingGate(gate: Gate): boolean {
  return gate.status === "pending";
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

function allowed(botId: string, policy: PendingPolicy): boolean {
  if (policy.botId && botId !== policy.botId) return false;
  if (policy.knownBots && !policy.knownBots.has(botId)) return false;
  return true;
}

interface ChatTarget {
  botId: string;
  agentId: string;
}

/**
 * 任务要回到的聊天：优先发起该任务的 Bot 聊天（requester.kind === "bot"），
 * 否则找正在执行的派发；派发已结束（failed/blocked）时回退到最近一次尝试的 worker chat。
 * 已删除 Bot 的聊天不能作为入口，因此会继续尝试下一个候选。
 */
function taskChat(task: Task, policy: PendingPolicy): ChatTarget | null {
  const candidates: ChatTarget[] = [];
  if (task.requester.kind === "bot") {
    candidates.push({ botId: task.requester.botId, agentId: task.requester.agentId });
  }
  const dispatch = task.activeDispatchId;
  const attempt = (dispatch ? task.attempts.find((item) => item.dispatchId === dispatch) : undefined) ?? task.attempts.at(-1);
  if (attempt) candidates.push({ botId: task.targetBotId, agentId: attempt.agentId });
  return candidates.find((candidate) => allowed(candidate.botId, policy)) ?? null;
}

/** Gate 只能回到记录它的聊天；没有聊天或目标 Bot 已删除时无法打开。 */
function gateChat(gate: Gate, task: Task, policy: PendingPolicy): ChatTarget | null {
  const agentId = gate.chatId?.trim();
  const botId = task.targetBotId?.trim();
  if (!agentId || !botId || !allowed(botId, policy)) return null;
  return { botId, agentId };
}

/**
 * 过滤出仍在等待用户回答的事项并归一化。
 * 行身份是 `botId + agentId + kind + requestId`，因此不同聊天里偶然相同的请求 id 不会互相覆盖；
 * 同一聊天的多个 permission 各有自己的 requestId，各占一行。
 */
export function pendingItems(sources: PendingSources, policy: PendingPolicy = {}): PendingItem[] {
  const seen = new Set<string>();
  const items: PendingItem[] = [];
  const add = (item: PendingItem) => {
    const key = `${item.botId}\0${item.agentId}\0${item.kind}\0${item.requestId}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push(item);
  };

  for (const permission of sources.permissions) {
    if (!allowed(permission.botId, policy)) continue;
    add({
      botId: permission.botId,
      agentId: permission.agentId,
      kind: "permission",
      requestId: permission.requestId,
      title: permissionTitle(permission),
      // 宿主权限请求没有独立的时间戳，宁可留空也不伪造时间。
      createdAt: null,
      status: null,
      detail: null,
    });
  }
  for (const proposal of sources.proposals) {
    if (proposal.status !== "pending" || !allowed(proposal.botId, policy)) continue;
    add({
      botId: proposal.botId,
      agentId: proposal.agentId,
      kind: "proposal",
      requestId: proposal.id,
      title: proposalTitle(proposal),
      createdAt: proposal.createdAt,
      status: null,
      detail: null,
    });
  }
  for (const interaction of sources.interactions) {
    if (interaction.status !== "pending" || !allowed(interaction.botId, policy)) continue;
    add({
      botId: interaction.botId,
      agentId: interaction.agentId,
      kind: "interaction",
      requestId: interaction.id,
      title: interaction.spec.title,
      createdAt: interaction.createdAt,
      status: null,
      detail: null,
    });
  }
  for (const task of sources.tasks ?? []) {
    if (isAttentionTask(task)) {
      const chat = taskChat(task, policy);
      if (chat) {
        add({
          botId: chat.botId,
          agentId: chat.agentId,
          kind: "task",
          requestId: task.taskId,
          title: task.objective,
          createdAt: task.updatedAt,
          status: task.status,
          detail: null,
        });
      }
    }
    // Gate 独立于任务状态：等待回答的决策自己占一行。
    for (const gate of task.gates) {
      if (!isPendingGate(gate)) continue;
      const chat = gateChat(gate, task, policy);
      if (!chat) continue;
      add({
        botId: chat.botId,
        agentId: chat.agentId,
        kind: "gate",
        requestId: gate.gateId,
        title: gate.question,
        createdAt: gate.createdAt,
        status: gate.status,
        detail: task.objective,
      });
    }
  }
  return items.sort(compare);
}
