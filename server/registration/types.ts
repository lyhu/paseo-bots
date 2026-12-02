import type { PluginHandlerContext } from "@getpaseo/plugin/server";

/** 把当前 handler 的 Paseo API 附着到 host；需要发消息的领域通过 deps 拿到它。 */
export type Attach = (context: PluginHandlerContext) => void;
