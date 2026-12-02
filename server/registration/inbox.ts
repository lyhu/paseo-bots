import type { PluginServerContext } from "@getpaseo/plugin/server";
import { pendingListRpc } from "../../shared/rpc";
import type { BotsHost } from "../host";
import { listPendingWork } from "../pending";
import type { Attach } from "./types";

export interface InboxRegistrationDeps {
  host: BotsHost;
  attach: Attach;
}

/** 跨 Bot 待处理列表：聚合在 server/pending，client 只渲染。 */
export function registerInbox(server: PluginServerContext, { host, attach }: InboxRegistrationDeps): void {
  server.handle(pendingListRpc, ({ botId }, context) => {
    attach(context);
    return listPendingWork(host, botId);
  });
}
