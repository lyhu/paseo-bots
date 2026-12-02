import type { PluginServerContext } from "@getpaseo/plugin/server";
import { BOT_LABEL } from "../shared/bot";
import { HANDOFF_CARD, HandoffCardSchema, handoffStatusRpc, type HandoffCard, type HandoffStatus } from "../shared/handoff";
import { chatHasAccess, inspectBotChat, readChatReply } from "./chat-inspection";
import type { BotsHost } from "./host";
import type { PaseoApi } from "./paseo";
import { HandoffNotifications } from "./handoff-notifications";

/** A presentation failure must never turn an accepted delegation into a retryable dispatch error. */
export async function publishHandoff(paseo: PaseoApi, card: HandoffCard): Promise<void> {
  try {
    const data = HandoffCardSchema.parse(card);
    await paseo.agents.ref(card.requesterAgentId).timeline.append({ type: "plugin", id: `handoff:${card.targetAgentId}`, ...HANDOFF_CARD, data: { ...data } });
  } catch (error) { console.error("paseo-bots: could not display a bot handoff", error); }
}

/** Match check_chat's bot ownership so later requests cannot invalidate earlier handoff cards. */
export async function handoffStatus(host: BotsHost, requesterAgentId: string, targetAgentId: string): Promise<HandoffStatus | null> {
  const paseo = host.requirePaseo();
  const [requester, target] = await Promise.all([
    inspectBotChat(paseo, requesterAgentId, { throwOnError: true }),
    inspectBotChat(paseo, targetAgentId, { throwOnError: true }),
  ]);
  if (!requester || !target) return null;
  const requesterBotId = requester.labels[BOT_LABEL];
  if (!requesterBotId || !chatHasAccess(target, { kind: "asked-by", requesterBotId })) throw new Error("This bot conversation belongs to another request.");
  const { text: reply } = await readChatReply(paseo, targetAgentId, { limit: 80 });
  return {
    state: target.archived ? "archived" : target.state === "idle" ? "finished" : target.state,
    reply: reply.length > 6000 ? `${reply.slice(0, 5998)}…` : reply,
    error: target.error?.slice(0, 1000) || null,
  };
}

export function registerHandoffs(server: PluginServerContext, host: BotsHost): () => Promise<void> {
  const notifications = new HandoffNotifications(host);
  const retry = () => { if (host.paseo) void notifications.retry().catch((error: unknown) => console.error("paseo-bots: could not retry bot completion updates", error)); };
  const detach = host.onAttach(retry);
  const timer = setInterval(retry, 30_000);
  timer.unref();
  server.addHook("agent.turn.after", async (event, context) => {
    host.attach(context.paseo);
    await notifications.finished(event, context.paseo).catch((error: unknown) => console.error("paseo-bots: could not notify the requesting chat", error));
    retry();
  });
  server.handle(handoffStatusRpc, async ({ requesterAgentId, targetAgentId }, context) => {
    host.attach(context.paseo);
    return { status: await handoffStatus(host, requesterAgentId, targetAgentId) };
  });
  return async () => { clearInterval(timer); detach(); await notifications.stop(); };
}
