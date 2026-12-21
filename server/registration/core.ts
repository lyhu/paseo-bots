import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { Library } from "../../shared/bot";
import { ensureBotHomeRpc, helloRpc, systemPromptRpc } from "../../shared/rpc";
import { ensureBotHome } from "../bot-home";
import type { BotsHost } from "../host";
import { systemPrompt } from "../prompt";
import type { RoutineScheduler } from "../scheduler";
import type { Attach } from "./types";

export interface CoreRegistrationDeps {
  host: BotsHost;
  scheduler: RoutineScheduler;
  library: () => Promise<Library>;
  attach: Attach;
}

/** 插件连接、Bot home 与系统提示词：启动任何功能前都要能用的三个入口。 */
export function registerCore(server: PluginServerContext, { host, scheduler, library, attach }: CoreRegistrationDeps): void {
  server.handle(helloRpc, (_input, context) => {
    attach(context);
    return { scheduler: scheduler.running };
  });
  server.handle(ensureBotHomeRpc, (input, context) => {
    attach(context);
    return ensureBotHome(input);
  });
  server.handle(systemPromptRpc, async (input, context) => {
    attach(context);
    return systemPrompt(input, await library(), context.paseo, await host.values(), (bot) => host.remoteServices?.prompt(bot) ?? Promise.resolve(null));
  });
}
