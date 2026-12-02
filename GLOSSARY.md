# Glossary

本仓库的领域词与架构词。新增 module 或改动概念时先在这里对齐，避免同一件事在 client、server、shared 三处各叫一个名字。

## 领域词

- **Bot**：拥有自己的 instructions、provider/model、memory、routines、skills、MCP servers、apps 与 chats 的个人助手。
- **Chat**：Paseo 宿主里的一个 agent 会话。Bot chat 通过 labels 归属于 Bot；一个 chat 可能由用户、routine、handoff 或 task dispatch 启动。
- **Routine**：按 cron / interval / webhook 触发的提示词。一次触发产生一个 **run**，结果可以投递到一个结果 chat。
- **Team**：由 Chief of Staff 协调的一组 Bot；团队地图与团队文件是它的两种表示。
- **Task**：跨 Bot 的持久工作单，拥有 objective、target bot、attempts 与 gates。
- **Dispatch / Attempt**：一次把 task 派发给目标 Bot 的尝试。`dispatchId` 标识一次 attempt，`agentId` 是它打开的 worker chat。
- **Gate**：task 执行中需要用户决策的问题。它同时是一张 interaction card 和一个 task gate。
- **Handoff**：一个 Bot 通过 `ask_bot` 把工作交给另一个 Bot。交接卡展示目标 Bot 的状态与最新回复。
- **Proposal**：Bot 提议的变更（skill、routine、setup changes 等），用户确认后才应用。
- **Inbox / Pending**：所有等待用户回答的事项，包括 permissions、proposals、interactions、tasks 与 gates。
- **Receipt**：某次写入后记录下来的事实。task receipt 是 worker 的上报；fleet receipt（binding）是逻辑资源解析到的真实 id。两者不是同一个东西，跨上下文时必须带限定词。
- **Fleet manifest**：一份 `fleet/v1` 环境描述；**binding** 是 manifest 中某个逻辑资源在 daemon 上的真实 id。
- **Library**：共享的 skills 与 MCP server 定义；每个 Bot 选择启用哪些。
- **App**：Composio 目录里的连接应用；每个 Bot 有独立的账号与工具权限。

## 架构词

- **Module**：任何有 interface 与 implementation 的东西：函数、文件、或跨层切片。
- **Interface**：调用方必须知道的一切：类型、约束、顺序、错误模式与性能特征。
- **Depth**：interface 上的杠杆；调用方学一点能触发多少行为。
- **Seam**：可以替换行为而不改调用点的地方；interface 所在的位置。
- **Adapter**：填在 seam 上的具体实现，描述角色而不是内容。
- **Leverage**：调用方从 depth 得到的能力。
- **Locality**：维护者从 depth 得到的局部性；改动、bug 与验证集中在一处。

## 本仓库的深 module

- **Bot chat inspection**（`server/chat-inspection.ts`）：回答“这个 chat 属于谁、是否还活着、最后一条回复是什么”，统一 refresh、label 归属、archived/pending/running 与尾部回复。
- **Surface state**（`client/surface/state.ts`）、**Bot list store**（`client/surface/bot-list-store.ts`）、**Surface menus/layout**（`client/surface/menus.ts`、`client/surface/SurfaceLayout.tsx`）：Bots surface 的覆盖层、selection、route reset、back 状态机、草稿/列表偏好与菜单/布局。
- **Chat session**（`client/chat/session/*`）：一个 host + agentId 的会话，持有 timeline 窗口、草稿/队列、已发送附件与发送入口。
- **New-chat recipe**（`client/chat/start.ts`）：新建 chat 的 home、placement、system prompt、mounts、labels 与 `startBotChat` 调用；`useChatStarter` 负责接 RPC。
- **Inbox aggregation**（`server/pending.ts` + `shared/pending.ts`）：把 permissions、proposals、interactions、tasks、gates 归一成一份待处理列表。
- **Document store**（`server/document-store.ts`）：单写者、版本化 JSON 文档的读取、串行写队列与原子替换；Tasks、fleet state 与 coordinator store 共用。
- **Task dispatch**（`server/task-dispatch.ts`）：task 的 application 层派发：校验、开 attempt、启动 worker chat、处理 unknown/absent。
- **Host modules**（`server/host.ts` + `server/host/*`）：`BotsHost` 是门面；Paseo 连接、bot chat 索引、routine 注册各自独立。
- **Domain registration**（`server/registration/*`）：每个领域自己注册 RPC handler、策略与生命周期；`index.server.ts` 只做组合根。
- **RPC contracts**（`shared/rpc/*` + `shared/rpc.ts` barrel）：按领域分组的 Zod 契约；`shared/rpc.ts` 只做 re-export，旧 import 路径不变。
- **Fleet receipt**（`shared/fleet.ts` + `server/fleet/state.ts`）：只保存逻辑资源到真实 id 的身份与验证时间；期望值不再写进回执。
- **Job catalog spec**（`tests/support/jobs.ts`）：仅测试使用的 fleet job catalog 检测规格；尚未接入生产链路，生产代码不得 import。


