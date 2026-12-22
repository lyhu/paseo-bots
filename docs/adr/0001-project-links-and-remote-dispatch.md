# ADR 0001：项目链接（Project link）与跨机派发（Remote dispatch）

- 状态：已采纳（2026-12，代码基线 `87aed14`）
- 范围：`shared/projects.ts`、`server/remote/*`、`server/tools/projects.ts`、`server/registration/projects.ts`、`client/panel/ProjectsSection.tsx`、模板 `builder` / `project-lead` / `fleet-ops` / `cluster-ops`
- 配套文档：[产品需求文档（PRD）](../product/prd.md) · [上手指南](../projects-guide.zh-CN.md) · [验收结果与修订记录](../projects-acceptance.zh-CN.md)

## 背景

一个真实项目往往分布在多台 Paseo 节点上（dev / test / prod 各一台）。用户希望：

1. 一个 bot 负责一个项目，平时只和这个负责人 bot 说话；
2. 负责人 bot 能在任意节点上开 agent 干活、并把进度带回来；
3. 项目经验（每个 project / workspace 是干什么的）沉淀为该 bot 的记忆，节点上的直接操作也要被记下；
4. bot 之间能互相问询（项目 bot ↔ 运维 bot），运维 bot 不知道时现场去各节点采集。

Paseo 0.22.1 的公开 SDK 已经提供 `hosts.list()` / `hosts.client(serverId)`（控制端连接的所有节点）、`workspaces.create`（directory / worktree）、`agents.create` / `waitForFinish` / labels 过滤，足以在插件内实现，不需要改 Paseo。

## 决策

1. **链接在 project 级，不在 workspace 级。** 一条 *Project link* = `(botId, serverId, projectId)` + env 标签（dev/test/prod…）+ purpose / notes + 权限（dispatch / manage）+ 默认 workspace 与 provider。workspace 是易变的（worktree 随建随删），project 是稳定的身份；workspace 级的说明作为 link 下的 notes 保存。
2. **链接存放在插件数据目录的独立文档里，不进 settings。** settings 会被导出 / 导入 / 同步；链接里有 serverId 等主机身份，导到别的控制端毫无意义且有风险。
3. **发现靠分组打分。** `discover_projects` 遍历所有在线节点的 projects，按 git remote（强）与目录名（弱）把"同一个项目的多个副本"分组，`guessEnv` 按路径 / 主机标签猜 env。`link_projects {query}` 仅在最佳分组明确时批量关联。多副本仅靠同名目录匹配时要求明确给出 refs。主机、关联和工作区重名时要求用 ID 消歧。
4. **派发 = 在目标节点开一个带标签的 agent + 本地账本 + 后台 watcher。** `delegate_task` 立即返回 dispatch id；`RemoteWatcher` 每 20 秒对账（也订阅等待结果），在 agent 完成 / 需要审批 / 失败 / 中断 / 节点离线时，把一条 `[Remote agent report …]` 发回发起它的 bot chat。`request_key` 可选，在同一 Bot、发起对话和目标范围内标识一次请求；创建返回 `key_conflict` 时立即将未获远端 ID 的 `pending` 槽位置为 `failed` 释放并发名额。创建与首次 `wait=true` 同步等待共享处理权，超时后转后台续跟踪，避免重复报告；`waitForTurn` 与 `checkDispatch` 将 `outcome_unknown` 及常见连接断连视为暂态（以 `finalStatus !== "error"` 保留真实 Agent 失败），且同步等待异常不丢失已确认创建的 `dispatchId` 回执。`wake` 期间若 `done -> error` 即使 `lastUserMessageAt` 未刷新也立即解除等待并报错。远端 ID 尚未确认时不能停止或归档。其他对话查进度不替代原对话的报告。`create_project` 与自动打开根 workspace 使用幂等的 `workspaces.open(path)`，拒绝控制字符与换行符，未传 `clone_url` 时仅继承已完成（`done`）setup 记录的 `remoteHash`；bootstrap 的 setup agent 在该 host 已有的 workspace 中运行（插件经 `hosts.client` 拿到的连接不具备 projectless workspace 能力），并打 `paseo-bots.purpose=bootstrap` 标签，不计入项目动态。账本在节点离线时仍可查询（`list_my_agents`）。
5. **直接操作进入记忆靠 Activity observer，工作区保留采用统一优先级。** 链接建立时立即记录基线（之前的历史不算新闻），之后每约 60 秒扫描已链接 project 的 workspaces 与 agents；扫描能观察到的 workspace 变动和人工 agent 的状态或新消息时间变动记为 `source: direct` 的活动，写入 `memory/projects.md` 与 bot 的 Projects 提示词段。`observer` 与 `create_workspace` 共用 `capWorkspaces()`（按“未归档 > 已归档有笔记 > 已归档无笔记”保留最多 100 条），避免淘汰主工作区笔记。
6. **记忆 = `memory/projects.md` + 系统提示词 Projects 段。** 笔记和活动变动后合并刷新生成文件，校验内容后才允许替换或移除。已有用户文件、旧版文件和手改文件保留，冲突时用 `memory/projects.generated.md`，两个位置都被占用时跳过生成。含记忆导出过滤带标记的生成文件与项目日志行；新 chat 启动时提示词带上链接、用途、notes 与最近活动，跨节点、跨会话复用。
7. **bot ↔ bot 复用现有 `ask_bot` + completion update。** 运维 bot 被问到时先看自己的记忆，不够就对自己链接的 ops project `delegate_task` 现场采集，报告回到它自己的 chat，它的答复再以 `[Completion update …]` 回到提问的 bot。不新造一套消息总线。
8. **Fleet admin 是本地授权。** `fleet_overview`、`create_project`、替别的 bot 链接 / 解除链接仅限 `fleetAdmin` 的 bot（内置 Bot Builder 模板默认开启）。导入 bot 时一律剥离 `fleetAdmin`。
9. **创建 bot 仍需人确认。** Bot Builder 用 `propose_changes` 出卡片，用户点保存才生效；链接、建 project 属于 fleet admin 的直接操作，不再二次确认。
10. **不新增 worktree-per-task、connector、事件自动化**；`server/fleet/*`（manifest 体系）保持不动。

## 后果

- 正面：用户只对负责人 bot 说话；多节点副本一键链接；进度自动回推；记忆随每次派发 / 直接操作增长；运维 bot 的"知道就答、不知道就采集"路径零新增协议。
- 代价与限制：
  - posture（dispatch/manage 开关）是提示和防呆，不是安全边界——拿到节点访问权的人本来就能直接操作该节点。
  - 远端 agent 的审批在该节点上进行（报告会告诉你在哪台、哪个 agent）。
  - 用户在节点上直接继续一个"已结束"的派发 agent，账本不再跟踪，observer 也排除其他 Bot 的派发。
  - observer 按约 60 秒轮询，可能合并短时间内的多轮对话或漏掉已归档的 Agent。watcher 每约 20 秒对账。
  - 派发账本按 30 天、2,000 条和 8 MiB 清理已结算历史，保留活跃及待投递记录。旧账本和必要记录的读写上限为 64 MiB。
  - 普通 Bot 不能重新授予已撤销的权限或解除受限关联。构建器为其他 Bot 创建工作区时也需要该关联的 manage 权限。
  - 报告进入 bot chat，不进入 Inbox。

## Appendix: original requirements (verbatim, Chinese)

The decisions above answer the following request from the user (the `/goal` that started this work), quoted verbatim. Earlier background: the user first asked for an analysis of Orca Bots and a migration plan for bot-to-bot messaging and cross-host command in paseo-bots; that analysis and the handoff document live outside this repository (`/Users/lyhu/project/paseo-space/bots-v1/交接文档-质检用.md`).

```text
/goal 请自行决策（三思而后行）并实施以下全部工作，包括写文档、改代码、做实验等，不需要再咨询我。

交付目标：一个功能完善、符合我的需求、符合业界规范、功能强大的 paseo-bots 插件，必须好用易用，配套一份简单的说明文档即可上手使用。paseo-bots 内部的逻辑你可以全局重构。

核心需求：
1. 一个 bot 负责一个项目；同时存在多个 bot，例如一个研发项目负责人 bot、所有 paseo 机器的运维负责人 bot、一个集群运维负责人 bot。
2. 一个项目会分布在多个服务器节点上（如开发、测试、生产各自在不同节点），每个节点都部署了 paseo，并有对应的 project、workspace。
3. 创建项目负责人 bot（可通过内置的“创建 bot 的 bot”来创建）：告知需求后，它能自动到每台 host 上找到相关的 project，并与该负责人 bot 关联起来。
4. 我日常只与具体的负责人 bot 交流，由它通过 paseo 内部机制到不同服务节点创建 agent、执行任务、反馈任务进度。
5. 该项目的经验和核心上下文要保存到记忆中，例如某个 project｜workspace 是什么功能、能干什么，负责人 bot 都要记得。
6. 特殊情况仍可进入具体 project 创建 workspace，或在 workspace 创建 agent 对话；但这些信息也要进入所关联的负责人 bot 的记忆。
7. 内置的“创建 bot 的 bot”：与它对话时，可以到不同服务器节点上创建 project、创建 workspace、创建 agent 会话。
8. 不同 bot 之间可以对话：例如项目 bot 去找运维 bot 了解当前服务器集群情况；运维 bot 若已知情况就立即告知项目 bot，若不清楚，就现场指挥不同功能服务器上的 project 创建 agent 会话，立即搜集服务器环境。

总目标：解决我与单点项目交互的问题、项目总体情况的记忆同步，以及不同 bot（项目）之间的沟通协调。若你认为有考虑不完善之处，可从专业角度补充。

验收（仓库内未发现标准验证命令，请以可人工核对的现象为准）：说明文档能让新用户按步骤完成上述场景；创建负责人 bot 后能自动发现并关联各节点上的 project；与负责人 bot 对话能驱动远端节点创建 agent 并回传进度；记忆能跨节点保存并复用项目上下文；bot 间对话（项目 bot ↔ 运维 bot）可跑通，含运维 bot 现场搜集环境的路径。
```
