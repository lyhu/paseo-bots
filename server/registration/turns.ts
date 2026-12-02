import type { PluginServerContext } from "@getpaseo/plugin/server";
import { turnEnded, turnStarted } from "../activity";
import type { BotsHost } from "../host";
import type { MemoryJournal } from "../journal";
import type { RoutineScheduler } from "../scheduler";

export interface TurnHooksDeps {
  host: BotsHost;
  journal: MemoryJournal;
  scheduler: RoutineScheduler;
}

/** 每轮开始/结束的记录与 routine 完成判定；失败只记日志，不阻断对话。 */
export function registerTurnHooks(server: PluginServerContext, { host, journal, scheduler }: TurnHooksDeps): void {
  server.addHook("agent.turn.before", async (event, context) => {
    host.attach(context.paseo);
    await turnStarted(host, journal, event).catch((error: unknown) => console.error("paseo-bots: couldn't check memory before a turn", error));
  });
  server.addHook("agent.turn.after", async (event, context) => {
    host.attach(context.paseo);
    await turnEnded(host, journal, scheduler, event).catch((error: unknown) => console.error("paseo-bots: couldn't record a turn", error));
  });
}
