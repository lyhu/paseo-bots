import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  accounts,
  appTools,
  cancelLogin,
  catalog,
  connect,
  disconnect,
  removeKey,
  renameAccount,
  startLogin,
  status as appsStatus,
} from "../composio";
import type { BotsHost } from "../host";
import type { Relay } from "../relay";
import {
  appsAccountsRpc,
  appsCancelLoginRpc,
  appsCatalogRpc,
  appsConnectRpc,
  appsDisconnectRpc,
  appsLoginRpc,
  appsRemoveKeyRpc,
  appsRenameRpc,
  appsStatusRpc,
  appsToolsRpc,
  mountRpc,
} from "../../shared/rpc";

export interface AppsRegistrationDeps {
  host: BotsHost;
  relay: Relay;
}

/** Composio 应用与每个 chat 的 tool/app 挂载配置。 */
export function registerApps(server: PluginServerContext, { host, relay }: AppsRegistrationDeps): void {
  server.handle(appsStatusRpc, () => appsStatus());
  server.handle(appsLoginRpc, () => startLogin());
  server.handle(appsCancelLoginRpc, () => cancelLogin());
  server.handle(appsRemoveKeyRpc, () => removeKey());
  server.handle(appsCatalogRpc, () => catalog());
  server.handle(appsAccountsRpc, accounts);
  server.handle(appsConnectRpc, connect);
  server.handle(appsDisconnectRpc, disconnect);
  server.handle(appsRenameRpc, renameAccount);
  server.handle(appsToolsRpc, appTools);
  // 挂载组合：工具总是挂，应用只在 bot 有连接时挂。
  server.handle(mountRpc, async ({ botId, agentId }) => {
    const bot = await host.bot(botId);
    return { tools: await relay.mountTools(botId, agentId), apps: bot?.apps.length ? await relay.mountApps(botId) : null };
  });
}
