import { lastTurn } from "../shared/activity";
import { BOT_LABEL } from "../shared/bot";
import { ASKED_BY_LABEL } from "../shared/handoff";
import { ROUTINE_LABEL } from "../shared/chat";
import type { PaseoApi } from "./paseo";

// 一处回答“这个 chat 属于谁、是否还活着、最后一条回复是什么”。
// 工具、调度器、交互卡片与通知投递都只声明需要的归属规则，不再各自 refresh 后拼判定。

export type BotChatState = "running" | "permission" | "error" | "idle";

/** 调用方声明的归属规则。错误文案仍由调用方决定，避免把 UI 措辞带进这里。 */
export type ChatAccess =
  | { kind: "owner"; botId: string; allowAskedBy?: boolean }
  | { kind: "delegation"; targetBotId: string; requesterBotId: string }
  | { kind: "asked-by"; requesterBotId: string }
  | { kind: "routine"; botId: string; routineId: string };

export interface BotChatSnapshot {
  agentId: string;
  title: string | null;
  labels: Record<string, string>;
  archived: boolean;
  busy: boolean;
  state: BotChatState;
  pendingPermission: boolean;
  pendingPermissionId: string | null;
  error: string | null;
  metadata: Record<string, unknown> | null;
}

/** 纯谓词：测试与调用方共用同一套 label 规则。 */
export function chatHasAccess(chat: Pick<BotChatSnapshot, "labels">, access: ChatAccess): boolean {
  const labels = chat.labels;
  switch (access.kind) {
    case "owner":
      return labels[BOT_LABEL] === access.botId
        || (access.allowAskedBy === true && labels[ASKED_BY_LABEL] === access.botId);
    case "delegation":
      return labels[BOT_LABEL] === access.targetBotId && labels[ASKED_BY_LABEL] === access.requesterBotId;
    case "asked-by":
      return Boolean(labels[BOT_LABEL]) && labels[ASKED_BY_LABEL] === access.requesterBotId;
    case "routine":
      return labels[BOT_LABEL] === access.botId && labels[ROUTINE_LABEL] === access.routineId;
  }
}

/**
 * 读取一个 agent 的快照并归一化。读不到（不存在或暂时不可达）返回 null；
 * access 不匹配时抛错，且在读取任何消息前完成判定。
 */
export async function inspectBotChat(
  paseo: PaseoApi,
  agentId: string,
  options: { access?: ChatAccess; deniedMessage?: string; throwOnError?: boolean } = {},
): Promise<BotChatSnapshot | null> {
  const read = paseo.agents.ref(agentId).refresh();
  const snapshot = options.throwOnError ? await read : await read.catch(() => null);
  const agent = snapshot?.agent;
  if (!agent) return null;
  const labels = agent.labels ?? {};
  const status = agent.status ?? "idle";
  const pendingPermission = (agent.pendingPermissions?.length ?? 0) > 0;
  const busy = status === "running" || status === "initializing" || Boolean((agent as { activeTurn?: unknown }).activeTurn);
  const chat: BotChatSnapshot = {
    agentId,
    title: agent.title ?? null,
    labels,
    archived: Boolean(agent.archivedAt),
    busy,
    state: pendingPermission ? "permission" : busy ? "running" : status === "error" ? "error" : "idle",
    pendingPermission,
    pendingPermissionId: agent.pendingPermissions?.[0]?.id ?? null,
    error: agent.lastError ?? null,
    metadata: agent.metadata ?? null,
  };
  if (options.access && !chatHasAccess(chat, options.access)) {
    throw new Error(options.deniedMessage ?? "This chat belongs to another bot.");
  }
  return chat;
}

/**
 * 读取 chat 尾部的一轮回复。时间线暂时不可达时返回空文本，调用方仍可给出 chat id；
 * turnId 有值时只取该轮，避免把上一轮的回答当成本轮结果。
 */
export async function readChatReply(
  paseo: PaseoApi,
  agentId: string,
  options: { limit?: number; turnId?: string | null; wholeTurns?: boolean } = {},
): Promise<{ text: string; lastSeqEnd: number | null }> {
  const page = await paseo.agents.ref(agentId).timeline.refetch({
    direction: "tail",
    projection: "projected",
    limit: options.limit ?? 80,
    ...(options.wholeTurns ? { wholeTurns: true } : {}),
  }).catch(() => null);
  if (!page) return { text: "", lastSeqEnd: null };
  const entries = options.turnId ? page.entries.filter((entry) => entry.turnId === options.turnId) : page.entries;
  const text = lastTurn(entries.map((entry) => entry.item as { type: string; text?: unknown; name?: unknown })).reply;
  return { text, lastSeqEnd: page.entries.at(-1)?.seqEnd ?? null };
}
