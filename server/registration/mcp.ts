import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { McpOAuth } from "../mcp-oauth";
import type { McpOAuthProxy } from "../mcp-oauth-proxy";
import { probeMcpServer } from "../mcp-probe";
import { mcpSources } from "../mcp-sources";
import {
  mcpOAuthCancelRpc,
  mcpOAuthDisconnectRpc,
  mcpOAuthFinishRpc,
  mcpOAuthStartRpc,
  mcpOAuthStatusRpc,
} from "../../shared/mcp-oauth";
import { mcpProbeRpc, mcpSourcesRpc } from "../../shared/rpc";

export interface McpRegistrationDeps {
  oauth: McpOAuth;
  oauthProxy: McpOAuthProxy;
}

/** MCP 探测、OAuth 生命周期与配置来源。 */
export function registerMcp(server: PluginServerContext, { oauth, oauthProxy }: McpRegistrationDeps): void {
  server.handle(mcpProbeRpc, async ({ config, serverId }) => {
    if (config.type === "stdio" || !config.oauth) return probeMcpServer({ config });
    // OAuth 服务器必须先保存，探测才有 id 可挂代理。
    if (!serverId) return { ok: false as const, error: "Save this OAuth server before testing it." };
    const saved = await oauth.server(serverId);
    // 探测配置与已保存配置不一致时，说明改动还没落盘，等待保存。
    if (JSON.stringify(saved.config) !== JSON.stringify(config)) return { ok: false as const, error: "The connection changed. Wait for it to save before testing." };
    // 通过代理探测，避免把 access token 直接写进被探测的配置。
    return probeMcpServer({ config: await oauthProxy.mount(serverId, "probe", "probe") });
  });
  server.handle(mcpOAuthStatusRpc, ({ serverId }) => oauth.status(serverId));
  server.handle(mcpOAuthStartRpc, ({ serverId, ...input }) => oauth.start(serverId, input));
  server.handle(mcpOAuthFinishRpc, ({ serverId, callbackUrl }) => oauth.finish(serverId, callbackUrl));
  server.handle(mcpOAuthCancelRpc, ({ serverId }) => oauth.cancel(serverId));
  server.handle(mcpOAuthDisconnectRpc, ({ serverId }) => oauth.disconnect(serverId));
  server.handle(mcpSourcesRpc, () => mcpSources());
}
