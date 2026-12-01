import type { PluginHookEvents } from "@getpaseo/plugin/server";
import { lastTurn, logLine } from "../shared/activity";
import type { BotsHost } from "./host";
import type { MemoryJournal } from "./journal";
import { appendDailyLog } from "./memory";
import type { RoutineScheduler } from "./scheduler";

// What happens around each turn of a bot's chat: the journal notes memory
// changes, and the daily log gets a line saying what the bot did.

/** How much of a chat is read back after a turn: enough for a tool-heavy one. */
const TURN_TAIL = 80;

export async function turnStarted(host: BotsHost, journal: MemoryJournal, { agent }: { agent: Pick<PluginHookEvents["agent.turn.before"]["agent"], "id"> }): Promise<void> {
  const botId = await host.botIdOf(agent.id);
  if (botId) await journal.begin(botId);
}

export async function turnEnded(host: BotsHost, journal: MemoryJournal, scheduler: Pick<RoutineScheduler, "finished">, { agent, outcome }: { agent: Pick<PluginHookEvents["agent.turn.after"]["agent"], "id" | "title">; outcome: PluginHookEvents["agent.turn.after"]["outcome"]; turnId?: string | null; timeline?: unknown }): Promise<void> {
  const chat = await host.chatOf(agent.id);
  if (!chat) return;
  const { botId } = chat;
  const title = chat.title?.trim() || agent.title?.trim() || "Untitled chat";
  const items = await latestItems(host, agent.id);
  const { reply, tools } = items ? lastTurn(items) : { reply: "", tools: [] as string[] };
  // The run's real outcome is business state, so it is recorded before the
  // journal and daily log: a helper that can't be written must not swallow it.
  if (chat.routineId) {
    // `null` says the reply couldn't be read back: the status is real, the summary is owed.
    await scheduler.finished(chat.routineId, agent.id, outcome, items ? reply : null)
      .catch((error: unknown) => console.error("paseo-bots: couldn't record a routine run's result", error));
  }
  await journal.end(botId, { id: agent.id, title })
    .catch((error: unknown) => console.error("paseo-bots: couldn't journal a turn's memory changes", error));
  if (outcome.kind === "canceled") return;
  const line = logLine({ at: new Date(), chat: title, reply, tools, failure: outcome.kind === "failed" ? outcome.error.message : null });
  if (line) await appendDailyLog(botId, line)
    .catch((error: unknown) => console.error("paseo-bots: couldn't add a line to the daily log", error));
}

/**
 * The newest items of a chat, read back from Paseo: since Paseo 0.13 the turn-ended hook's
 * own `timeline` is always empty. Null when the chat can't be read, so callers can
 * tell "no summary yet" from "the turn had no reply".
 */
async function latestItems(host: BotsHost, agentId: string): Promise<{ type: string; text?: unknown; name?: unknown }[] | null> {
  const page = await host.paseo?.agents
    .ref(agentId)
    .timeline.refetch({ direction: "tail", projection: "projected", limit: TURN_TAIL })
    .catch(() => null);
  if (!page) return null;
  return (page.entries ?? []).map((entry) => entry.item as { type: string; text?: unknown; name?: unknown });
}
