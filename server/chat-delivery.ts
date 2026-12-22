import { BOT_LABEL } from "../shared/bot";
import { inspectBotChat } from "./chat-inspection";
import type { PaseoApi } from "./paseo";

// 本地 Bot Chat 的空闲安全投递深 module：
// 统一封装归属检查、归档检查、忙碌/待审批避让（防止无 steer 能力的 provider 覆盖活跃 turn）、
// 幂等 messageId 发送与 agent_request_outcome_unknown 错误分类。

export function isOutcomeUnknownError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  return code === "agent_request_outcome_unknown" || message.includes("agent_request_outcome_unknown");
}

export interface IdleDeliveryInput {
  agentId: string;
  botId: string;
  text: string;
  messageId: string;
  sourceAgentId?: string;
  stopped?: () => boolean;
}

export type IdleDeliveryResult =
  | { kind: "sent" }
  | { kind: "waiting" }
  | { kind: "stopped" }
  | { kind: "unavailable" }
  | { kind: "archived" }
  | { kind: "error"; outcomeUnknown: boolean; message: string };

/**
 * 仅在目标 chat 属于指定 bot 且当前空闲（无活跃 turn、无待审批权限）时，
 * 使用幂等 messageId 投递一条消息。
 */
export async function deliverToIdleBotChat(paseo: PaseoApi, input: IdleDeliveryInput): Promise<IdleDeliveryResult> {
  if (input.stopped?.()) return { kind: "stopped" };
  try {
    const chat = await inspectBotChat(paseo, input.agentId, { throwOnError: true });
    if (input.stopped?.()) return { kind: "stopped" };
    if (!chat || chat.labels[BOT_LABEL] !== input.botId) return { kind: "unavailable" };
    if (chat.archived) return { kind: "archived" };
    if (chat.busy || chat.pendingPermission) return { kind: "waiting" };
    // On providers without steering, Paseo can replace an active turn. Wait instead;
    // the public SDK has no atomic "send only if idle" operation.
    await paseo.agents.ref(input.agentId).send(input.text, {
      ...(input.sourceAgentId ? { sourceAgentId: input.sourceAgentId } : {}),
      messageId: input.messageId,
      activeTurnBehavior: "steer",
    });
    return { kind: "sent" };
  } catch (error) {
    return {
      kind: "error",
      outcomeUnknown: isOutcomeUnknownError(error),
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
