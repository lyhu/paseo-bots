import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { RoutineScheduler } from "../scheduler";
import { routineCancelRunRpc, routineRunNowRpc, routineStatusRpc, routineWebhookRpc } from "../../shared/rpc";
import type { Attach } from "./types";

export interface RoutinesRegistrationDeps {
  scheduler: RoutineScheduler;
  attach: Attach;
}

/** routine 状态、手动运行、取消与 webhook 地址；启动运行需要 Paseo API。 */
export function registerRoutines(server: PluginServerContext, { scheduler, attach }: RoutinesRegistrationDeps): void {
  server.handle(routineStatusRpc, (_input, context) => {
    attach(context);
    return scheduler.status();
  });
  server.handle(routineRunNowRpc, ({ botId, routineId }, context) => {
    attach(context);
    return scheduler.runNow(botId, routineId);
  });
  server.handle(routineCancelRunRpc, ({ botId, routineId, runId }, context) => {
    attach(context);
    return scheduler.cancelRun(botId, routineId, runId);
  });
  server.handle(routineWebhookRpc, ({ routineId, rotate }) => scheduler.webhookUrl(routineId, rotate));
}
