# 跨机项目负责人 Bot 验收汇总

审查范围为 `f603ce4..main`（最新代码提交 `87aed14`，含此前未提交的第三轮修订及最终 QA 修订，均已合入本地 `main`，未推送）。基线为 `9802e9a`。逐阶段记录见[交接文档第 6 至 10 节](projects-qa-handoff.zh-CN.md)，反例和实施任务见[修订计划](superpowers/plans/2026-12-21-projects-qa-r3.md)。

**结论**　代码与已核验环境（Mac 控制端 + 本机三节点、完整 Web 宿主、Docker Linux 容器）通过；自动化 95 个文件 1066 例全部通过（较基线 1013 例净增 53 例），阻断/重要/一般级代码缺陷均已清零。面向独立物理异机与真实 Kubernetes 集群的生产推广仍需补测物理网络分区、节点重启与真实集群上下文。

## 已完成的工作

1. 复核早期驱动与断言，区分模拟调用、真实模型、终端及 UI 证据。旧的日志原样保留。修订后的 Linux 脚本仅做静态检查，现场测试另用真实模型驱动。
2. 收紧项目权限。并发首次授予在同一写事务内判断。普通 Bot 不能通过解绑或强制移除绕开用户限制。面板更新只提交实际变更并校验旧值。
3. 修复派发状态。追加消息按键去重、预占并发名额、串行处理停止与追加。停止时检查队列及快照。已收消息未开始新一轮时避免返回旧答复。晚到的远端创建有限期对账。重启后未能确认完成时提示核实时间线。
4. 修复寻址和创建。ID 和路径优先，遇歧义拒绝。相同分支在单控制端内串行创建并更新工作区信息。跨对话按节点和目标路径复用初始化，校验克隆结果。
5. 修复模型与协作。验证 provider 和模型，说明回退，支持显式推理档位和 Antigravity 合并名称。明确拒绝创建时返回可追踪的失败 ID。现场跨 Bot 问询引导异步通知，告知执行 Agent 已在目标节点。
6. 用真实 Codex 模型完成三节点场景，包括失败如实回报、同键追加、停止、节点重启和记忆复用。补测了宿主浏览器授权、两级审批、关联配置、窄屏操作及重开。修复面板活动主体错误及详情缺少派发与审批 ID。
7. 在 Mac 控制端和 Docker Linux 上实际派发、创建分支、核对模型、模拟网络中断与恢复。独立核对 SDK、账本、终端命令、工作树和聊天报告。测试专用资产留在证据目录及容器的测试项目下。

## 对照原始需求

依据 [ADR 的原文附录](adr/0001-project-links-and-remote-dispatch.md)。下表会话 ID 仅列前缀，文件定位见交接文档。

| 需求 | 已核验的结果 | 仍有边界 |
|---|---|---|
| 1. 多种负责人并存 | 同时创建研发、机群和集群负责人，另有构建器 | 已按用户授权模型测试，未覆盖所有 provider |
| 2. 同一项目多节点 | shop 三副本按 remote 分组，另实测 Linux 容器独立路径 | 三副本同机，容器测试用另一测试项目 |
| 3. 构建器自动发现关联 | 08077 自主发现、副本匹配、用户批准后完成关联 | 有追问，不保证一轮内完成 |
| 4. 只找负责人执行 | 实测派发、审批、进度、退出码 0 和 1。Docker-02 和 Docker-06 离线恢复后同 ID 回传 | 审批仍需用户操作，done 仅代表轮次结束 |
| 5. 项目与工作区经验 | 7c2d 无工具复述，Docker-03 写入分支用途和随机标记，4e4c3ca8 新会话复述成功 | 未做长期留存与多版本迁移 |
| 6. 直接操作同步 | 在节点通过 SDK 创建独立工作区及 f669，检查活动账本及每日日志 | 周期扫描，短时多轮可能合并；未验证所有人工入口 |
| 7. 构建器跨机创建 | 08077 从已有目录建项目、建分支、按目录派发；Docker 两次创建返回同一 ID | Docker 的建分支操作由负责人发起，远程空目录克隆失败主要为单测 |
| 8. Bot 间协作 | 新采集 bfebc423 经 Fleet Ops 返回两个节点原始值，已有答案 32870 无新派发，cd99 查询管理节点 | 管理节点模拟集群，未验证真实 Kubernetes 运维 |

## 第二轮问题和证据复核

旧交接第 6 节按主题记录变更，未附 I 编号原文。下表按提交与交接顺序归并成八组，供与原始 I-1…8 交叉核对。测试入口如无特别注明均为 `tests/projects.test.ts`。行号以当前工作树为准。

| 复核主题 | 修订点 | 反例与回归入口 |
|---|---|---|
| 重复审批和失败 | server/remote/states.ts:90,156 | 1001–1062、1254。P1 重读不再通知，P2 同标题须通知，再次失败也须通知 |
| 慢创建和丢失更正 | server/remote/watcher.ts:246–315 | 1027、1063。创建未返回时不丢失，无 ID 的 lost 在 24 小时内按标签找回 |
| 追加、并发和停止 | server/remote/dispatch.ts:327,406 | 1097–1176、1306、1328、1403。并发争最后一个名额，只撤回自己的排队消息，停止未确认不得报成功 |
| 固定 provider 和模型 | server/remote/dispatch.ts:83–120 | 977、990、1177、1389。固定 provider 不可用时拒绝，模型回退可见，测试实际 config |
| 第二负责人和用户限制 | server/remote/index.ts:188–192,233–243 | 1414、1527–1553。同时关联只给一个普通负责人写权限，解绑再建和 force 都不能提权 |
| 并发保存与解绑 | server/remote/stores.ts:76、server/remote/index.ts:233 | 1448、1464。保留新笔记，巡检中途解绑不复活 |
| 错误分类、主机与初始化 | server/remote/discovery.ts:115、server/tools/projects.ts:496–533 | 390、855、867、921、1489。区分未知与离线，活跃初始化复用，失败可重试，遗留目录不得误绑 |
| 面板与本机权限 | server/registration/projects.ts、client/panel/ProjectsSection.tsx:109 | tests/projects-panel.test.ts:54–92 和 tests/projects-panel-ui.test.tsx:53–113。验证旧值冲突、非法上限、审批 ID 和来源 |
| N-1 按目录名定位 | server/remote/discovery.ts:100 | 771、794、1494、1515。目录名和标题冲突须拒绝，只用明确根目录匹配主检出 |
| N-2 同分支复用 | server/tools/projects.ts:399–443 | 780、799、840、881。并发只有一次创建，已有工作区原样复用，保留笔记。限单控制端进程 |

第二轮 50 个断言的证据强度不同。以下行号指向 `e2e-v2/driver.test.ts`。

- 192–244 的配置、提案和关联结果可以查账本。在线数量、回复关键字和面板 RPC 均不能证明浏览器实际交互。补证见完整宿主 UI。
- 254–286 可确认目录、关联和部分执行上下文。只匹配脚本中的成功文案不能确认真实测试通过，检查单个文件的子串也不能证明工作树未变。补证为真实的正反测试退出码和容器工作树状态。
- 303–335 可核对笔记、提示和直接操作。提示带有文字不能证明模型能在新会话正确复述。补证见工作区标记复测。
- 348–371 的两路输出混在同一上下文且节点同主机名。分别检查两个 Agent 的命令、目录、时间及随机值，再检查已有答案时没有新调用。
- 378–429 可验证权限拒绝、分支复用及错误提示。只见启动文案不能确认实际模型。现场追加了远端 Agent 快照和并发反例。
- 446–471 对审批、失败、并发和停止有部分约束。第二次回报要绑定对应请求 ID，停止前也要确实存在排队消息。补证见两级 UI 审批、自动化和 `e2e-v3/logs/stop-r3.log`。

## 独立 AI 验收、反例与复验

独立验收使用没有继承实施过程上下文的另一名 AI 子代理。首轮判断有条件通过，未发现阻断，列出两项重要和三项一般问题。后续复核和容器实测又有新增发现。下列问题已修订，行号为修订后位置。原行为可按右栏测试场景在对应修订前重现。复验以独立内存模拟、自动化测试和主验方实测分别标记。

| 级别 | 复现方式、原结果和修复 | 代码与回归 |
|---|---|---|
| 重要 | 已结束任务追加获确认后、首个新快照前断线超过 10 分钟，原先退回旧 done，漏掉 P2。现在持久保存确认状态，重连继续跟踪。独立模拟通过 | server/remote/watcher.ts:165–182，tests/projects.test.ts:1233 |
| 重要 | A 模型创建超时，同键改用 B，原来回执和实际配置可能不同。现在拒绝冲突，A 可重试。独立模拟通过 | server/remote/dispatch.ts:218，tests/projects.test.ts:1177 |
| 一般 | 等待 P1 时排队追加会重复通知 P1。现在保留审批状态并按请求 ID 去重，P2 仍通知。独立模拟通过 | server/remote/dispatch.ts:333、server/remote/states.ts:159–161，tests/projects.test.ts:1254 |
| 一般 | 已确认 Agent 等待追加时重放原派发键，会再次调用创建接口。现在直接返回原 Agent。独立模拟通过 | server/remote/dispatch.ts:217，tests/projects.test.ts:1190 |
| 一般 | 给复用工作区补用途后，生成的记忆文件可能未刷新。保存成功时触发目标 Bot 的刷新，已有笔记保留。独立复核了刷新调用 | server/tools/projects.ts:412，tests/projects.test.ts:840 |
| 一般 | 229 字工作区笔记中的随机标记被 120 字截断。调整各工作区可用的摘要长度，保留总预算。相同问题在两个新对话中复测，修后无需工具即可正确回答 | server/remote/memory.ts:77–81、server/tools/projects.ts:48，tests/projects-memory.test.ts:157 |
| 一般 | 等待追加时在线报不可达，断线反而给出旧答复。现在等待时不回显旧答复，断线提醒一次，重连清除离线状态。新审批下标注上轮回复所属轮次。独立模拟通过 | server/remote/dispatch.ts:391–396、server/tools/projects.ts:325–328、server/remote/states.ts:51，tests/projects.test.ts:1203 |
| 重要 | Docker-04 同步返回结果后又收到异步报告。创建和首次同步等待共享处理权，超时再转后台。独立模拟覆盖完成、失败、审批及三种超时后续，Docker-05 实测只汇报一次 | server/remote/dispatch.ts:223–270、server/remote/watcher.ts:92，tests/projects.test.ts:1342,1373 |
| 重要 | 同步等待以错误结果返回断线时，原任务被记为失败，重连不再跟踪。同步和后台共用等待逻辑。独立模拟三种连接异常均恢复原派发 | server/remote/watcher.ts:39、server/remote/dispatch.ts:380，tests/projects.test.ts:1355 |

独立 AI 最终结论为已复验问题全部关闭，限定已核验环境通过。它没有操作 daemon，最后的 Docker-06 由主验方执行。它另行抽查了 Docker-04 至 06 的原始证据、产品差异摘要和核验脚本，确认 04 重复回报、05 仅同步返回一次、06 断开转发 32.059 秒后恢复且仅一次完成回报。分阶段实测不能当作所有场景在同一最终构建上从头重跑。

## 第四轮最终 QA 修订（提交 `87aed14`）

独立只读验收对第三轮工作树复核后（当时给出“有条件通过”），在本地 `main` 提交 `87aed14` 中一次性关闭了全部 2 项重要、3 项一般和 1 项输入校验建议，并补齐 7 项回归测试：

| 级别 | 修复内容与代码位置 | 回归测试入口（`tests/projects.test.ts`） |
|---|---|---|
| 重要-1 | `agents.create` 返回 `key_conflict` 时立即将刚预占且无 `agentId` 的 `pending` 记录置为 `failed` 释放并发槽位（`server/remote/dispatch.ts:242–246`） | 第 1525 行 `releases the pending concurrency slot when create fails with key_conflict` |
| 重要-2 | `waitForTurn` 与 `checkDispatch` 将 `outcome_unknown` 及常见连接断连（`ECONNRESET`/`socket hang up` 等）视为暂态续跟踪，并用 `finalStatus !== "error"` 保留远端 Agent 真实失败；`startDispatch` 已确认创建后的同步等待异常兜底返回原 `row` 不丢失 `dispatchId`（`server/remote/hosts.ts:45`、`server/remote/watcher.ts:42–43`、`server/remote/dispatch.ts:263–265,399`） | 第 1538 行 `treats returned wait timeouts as transient while still failing on a real agent error`、第 1564 行 `keeps the dispatchId receipt and background tracking when inline wait throws DAEMON_REQUEST_TIMEOUT` |
| 一般-1 | `wake` 期间 `done -> error` 在 `lastUserMessageAt` 未刷新前即可立即解除等待并报错（`server/remote/watcher.ts:170–171`） | 第 1598 行 `reports a new error during a confirmed wake from done even before lastUserMessageAt changes` |
| 一般-2 | 抽取 `capWorkspaces()` 使 `create_workspace` 与 `observer` 共用“未归档 > 已归档有笔记 > 已归档无笔记”的 100 条截断策略，并按 ID 查找复用笔记（`server/remote/observer.ts:254–261`、`server/tools/projects.ts:411–414,434`） | 第 1617 行 `drops archived workspaces without notes before live ones when create_workspace hits the 100-workspace cap` |
| 一般-3 | `create_project` 未传 `clone_url` 时仅继承 `state === "done"` 的历史 setup `remoteHash`，不再因历史失败记录阻塞手动准备后的目录关联（`server/tools/projects.ts:530–531`） | 第 1634 行 `does not block linking a manually created folder after a failed bootstrap when clone_url is omitted` |
| 建议-1 | `create_project` 校验拒绝 `path` 和 `clone_url` 中的控制字符与换行符（`server/tools/projects.ts:490–494`） | 第 1645 行 `rejects control characters and newlines in create_project path and clone_url` |

本轮复跑 `git diff --check`、`npm run typecheck`、`npm test`（95 个文件 **1066 个用例**）全部通过。代码与本文档已本地提交至 `main`（`docs/superpowers/` 按计划隔离保留未提交，未 `git push`）。

## 范围、待办与上线判断

- 本地试用通过。Mac 的 Bots 负责人使用支持 MCP 的 Codex，Linux 执行端使用 Antigravity。Docker-04 至 06 仅传合并名称，Paseo 返回的模型为 `gemini-helium`、档位为 `low`。这能验证 Paseo 端的配置，未检查模型服务内部路由。控制端若改用不能调用 Bots MCP 的 provider，负责人流程不可用。
- 生产推广有条件通过。若要复验物理异机，请提供一个独立于本机的测试节点、已配对且可由隔离控制端访问的 Paseo、可用的模型和审批入口、可写的非生产仓库副本，以及可中断测试连接或重启该测试节点的时间窗。无需在聊天里提供密钥。验证长任务、网络分区、重启、原对话投递和权限边界。若验证分离的开发、测试、生产三副本，可用控制端加两台远端测试机。
- 首次账号登录、原生客户端、真实集群、长期压力及跨版本升级尚未覆盖。真实集群需要另给只读测试上下文。同步巡检可能合并短轮次或漏掉巡检前已归档的 Agent。多个控制端进程同时建同一分支尚无跨进程保证。已确认排队但远端一直没有推进的任务会持续占用并发名额，需查看队列或停止。
- 产品代码与验收文档已本地提交至 `main`（未推送、未部署到日常服务），过程性计划 `docs/superpowers/` 未入库。单独的测试仓库有用于建立分支的初始提交。保留容器测试项目 `/tmp/e2e-docker-gjyqeu`、工作树 `/root/.paseo/worktrees/00w5vq4r/qa-gjyqeu` 和对应 Agent，供复核后清理。日志、独立 home 和浏览器截图保存在本地证据目录。

## 复核方式

在仓库按交接第 3 节运行 typecheck 和全量 Vitest。证据根目录为 `/Users/lyhu/project/paseo-space/bots-v1`。在该目录可只读运行以下命令，不依赖在线实例。

```sh
python3 e2e-v3/verify.py
python3 e2e-v3/host-ui/verify.py
python3 e2e-docker-GjyqeU/verify.py
```

应额外抽查原始时间线和截图。脚本只覆盖关键断言，不代表整套环境可以一键重新部署。原始日志保留本地，包含操作路径和会话内容。

## 后续验收提示词

> 你是独立高级 QA。请对 /Users/lyhu/project/paseo-bots 的跨机项目负责人 Bot 功能进行最终只读验收。
>
> 审查范围：f603ce4..main（最新代码提交 87aed14 及后续文档提交，注意未提交/未跟踪目录如有需一并检查）。
>
> 先阅读：
> 1. docs/adr/0001-project-links-and-remote-dispatch.md 末尾的原始八条需求
> 2. docs/projects-guide.zh-CN.md
> 3. docs/projects-qa-handoff.zh-CN.md 第 6–10 节
> 4. docs/projects-acceptance.zh-CN.md（重点关注“第四轮最终 QA 修订（提交 87aed14）”）
>
> 验收任务：
> 1. 逐条独立核对原始八条需求的实现、证据与缺口，区分模拟测试、真实模型、完整浏览器、容器和物理异机证据。
> 2. 重点复核提交 87aed14 的 6 项修复是否彻底有效、有无新反例：
>    - key_conflict 时是否立即释放 pending 并发槽位（server/remote/dispatch.ts:242–246）；
>    - waitForTurn / checkDispatch 是否正确将 outcome_unknown 及常见断连视为暂态续跟踪、用 finalStatus !== "error" 保留真实失败，且 startDispatch 同步等待异常不丢失 dispatchId 回执（server/remote/hosts.ts:45、server/remote/watcher.ts:42–43、server/remote/dispatch.ts:263–265,399）；
>    - wake 期间 done -> error 在 lastUserMessageAt 未刷新前是否立即解除等待并报错（server/remote/watcher.ts:170–171）；
>    - capWorkspaces() 在 create_workspace 与 observer 中是否一致且不误删未归档工作区/误判复用笔记（server/remote/observer.ts:254–261、server/tools/projects.ts:411–414,434）；
>    - create_project 未传 clone_url 时是否仅继承已完成 setup 的 remoteHash（server/tools/projects.ts:530–531）；
>    - create_project 是否拒绝 path/clone_url 中的控制字符与换行符（server/tools/projects.ts:490–494）。
> 3. 核查 tests/projects.test.ts:1525–1650 的 7 项新增回归测试是否真实有效。
> 4. 运行 git diff --check、npm run typecheck 和 npm test（按交接第 3 节设置 NAPI_RS_NATIVE_LIBRARY_PATH，预期 95 个文件 1066 例通过）。
> 5. 只读运行三套离线 verify.py（e2e-v3、e2e-v3/host-ui、e2e-docker-GjyqeU），抽查 Docker-04/05/06 原始时间线与截图，确认实际模型、退出码、派发 ID、断线恢复及最终报告数量吻合。
>
> 边界：严格只读，不修改代码、配置或历史日志，不操作任何 daemon，不提交、不推送。
>
> 中文输出：按阻断、重要、一般、建议分级（若某级为 0 也请明确写出），每项列出文件行号、复现步骤、预期与实际、影响及修复建议；逐条对照原始八项需求，最后给出通过、有条件通过或不通过的独立结论。
