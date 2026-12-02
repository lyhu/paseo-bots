import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { PendingCoverageSchema, PendingItemSchema } from "../pending";

/**
 * 跨 Bot 的只读待处理列表：宿主 pending permission、插件 pending proposal、
 * 等待用户回答的 interaction、需要关注的任务与等待回答的 Gate。
 * `coverage` 标明每一类来源是否读取成功；`remoteSkipped` 是运行在其他宿主、
 * 本机无法枚举的 Bot 数量。聚合与排序都在 server 侧完成，客户端只渲染。
 */
export const pendingListRpc = defineRpc({
  name: "bots.pending.list",
  input: z.object({ botId: z.string().min(1).max(200).optional() }),
  output: z.object({
    generatedAt: z.string(),
    coverage: PendingCoverageSchema,
    remoteSkipped: z.number().int().nonnegative(),
    items: z.array(PendingItemSchema),
  }),
});
