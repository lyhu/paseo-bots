import { BOT_LABEL } from "../../shared/bot";
import { ROUTINE_LABEL } from "../../shared/chat";
import type { PaseoApi } from "../paseo";
import { inspectBotChat } from "../chat-inspection";

// chat -> bot 的归属索引。botIdOf 会在每条消息上被调用，所以缓存住已知的归属；
// 缓存为 null 表示已经确认不是 bot chat，后续无需再 refresh。缓存超过上限时整体清空。

export interface BotChatInfo {
  botId: string;
  title: string | null;
  routineId: string | null;
  labels: Record<string, string>;
}

export class BotChatIndex {
  private readonly chatBots = new Map<string, string | null>();

  constructor(private readonly currentPaseo: () => PaseoApi | null) {}

  /** 一个 bot chat 的 bot、当前标题（Paseo 用首条消息给 chat 命名）、routine 与 labels；其他 agent 返回 null。 */
  async chatOf(agentId: string): Promise<BotChatInfo | null> {
    if (this.chatBots.get(agentId) === null) return null;
    const paseo = this.currentPaseo();
    if (!paseo) return null;
    const chat = await inspectBotChat(paseo, agentId);
    if (!chat) return null;
    const botId = chat.labels[BOT_LABEL] ?? null;
    if (this.chatBots.size > 500) this.chatBots.clear();
    this.chatBots.set(agentId, botId);
    return botId
      ? { botId, title: chat.title, routineId: chat.labels[ROUTINE_LABEL] ?? null, labels: chat.labels }
      : null;
  }

  /** chat 创建时 label 里带的 bot；其他 agent 返回 null。 */
  async botIdOf(agentId: string): Promise<string | null> {
    const known = this.chatBots.get(agentId);
    return known !== undefined ? known : ((await this.chatOf(agentId))?.botId ?? null);
  }
}
