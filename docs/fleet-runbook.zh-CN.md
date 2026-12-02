# 跨环境管理 Bot 运行手册

本手册覆盖第五节的落地形态：一个管理入口、一份可恢复的工作记录、多个分环境执行器。代码边界见 `server/fleet/` 与 `shared/{fleet,incident,jobs}.ts`；本文只写部署、职责与操作步骤。

## 1. 部署前提与边界

- **单一写者。** 首版协调器假定只有一个进程写 `plugin-data/paseo-bots/fleet/coordinator.json`；多副本前必须有共享事务存储与租约（见 `server/fleet/coordinator-store.ts` 的注释）。环境回执写在同目录 `state.json`。
- **管理 Bot 所在安装。** 管理 Bot 只负责查询、发起请求与展示；跨机动作由协调器经 CLI 适配器派发，或由目标机上的执行器领取。开发会话的密钥与记忆不随工单跨环境传递。
- **凭据不入清单。** `environment.example.yaml` 里只有 `endpointRef` 逻辑名；`endpointRef → host` 映射由运行器在调用时提供（RPC `bots.fleet.plan` / `bots.fleet.apply` 的 `endpoints` 字段，或 skill 执行时的环境变量）。回执、事件记录与证据均不含连接串、令牌。
- **权限分离。** 生产观察与拨测使用只读身份；发布由既有 CD 执行，协调器只发带稳定 `requestId` 的请求并读取结果。

## 2. 管理 Bot 常驻职责说明

可直接作为管理 Bot 的职责段落：

> 我负责维护项目在开发、测试、生产环境的资源索引，接收线上事件，记录影响面、负责人和当前阶段，按项目发布策略把工作交给有相应权限的执行器。我向每个执行者交付明确的输入、完成条件和证据存放位置；向值班人报告阻塞、执行结果与送达状态。我的上下文引用环境清单与脱敏证据，所有写操作由对应环境的执行器复核目标和权限。

环境相关的背景（仓库、上游契约、发布窗口、回滚目标、值班人）按 `docs/orca-bots-comparison.zh-CN.md` 5.2 的表格随清单版本下发；清单过期或主机身份变化时先重新解析绑定再行动。

## 3. 状态与幂等键

| 事实 | 存放 | 稳定键 |
|---|---|---|
| 事件（incident） | `coordinator.json` 的 `incidents[]` | `incident.id`；归并键 `projectKey/environment/service/症状` |
| 待发动作（outbox） | 同文件 `outbox[]` | `${incidentId}:${action}`（回滚后复测为 `${id}:probe:post-rollback`） |
| 尝试（attempt） | `incident.attempts[]` | 与 outbox 同键，派发前先落 `queued` |
| 发布请求 | `incident.publish` | `pub_${incidentId}_${artifactDigest 前缀}` |
| 环境回执 | `state.json` 的 `bindings[]` | project/environment/serverId/kind/key |

规则：先写待发动作再派发；派发后按稳定键回写结果；同键不同内容视为冲突并交人工核对。`unknown` 表示“可能已受理但不确定”，只允许查询，不允许再次下发。

## 4. 事件到上线（流程 A）

1. **接警。** 监控/拨测/漏跑检测调用 `FleetCoordinator.ingestAlert`（或 RPC 侧后续接入）。同一 `deliveryId` 重复投递不产生第二条观测；同症状短暂抖动合并到同一事件。
2. **开发。** `enqueue(dispatch-development)` → `run()`。attempt 先以 `queued` 落盘，再交给开发执行器；执行器回传 agentId。重启后重放同一 outbox 条目不会二次派发。
3. **候选。** CI 回调后调用 `recordCandidate`，绑定 commit 与不可变制品摘要；摘要变化即新候选，旧报告不能覆盖。
4. **测试。** `recordTest`。通过 → `ready`；失败 → 回 `developing` 并保留报告链接。`autoPublish` 打开时，通过即登记发布请求。
5. **发布。** `requestPublish` 先写 `pending` 请求摘要，再调用发布适配器。回执 `accepted`/`rejected`/`unknown` 分别处理；`unknown` 交给 `reconcilePublishes()` 反复查询。
6. **观察。** 发布 `succeeded` 进入 `observing`，并记录 `healthyDigest`（回滚目标）。拨测 `ok` 结案；`down`/`degraded` 排队回滚；`no-data` 记 `blocked` 并保留“采集故障”结论；`maintenance` 不判故障。
7. **回滚与复测。** 回滚受理后进入 `rolled-back` 并自动排一次 `post-rollback` 拨测；复测仍不健康则 `blocked`，不自动二次回滚。

## 5. 定时任务与持续拨测（流程 B）

- 任务目录用 `jobs.example.yaml` 的格式：每个 `jobKey` 一个触发源，`every`/`intervalMs` 决定检测间隔，`graceMs` 决定宽限。
- `detectJobFindings` 只产出三类结论：`missed`、`never-run`、`unverifiable`。没有可核实间隔的 job 不允许被当成健康。
- `alertForJobFinding` 把漏跑转成 `watchdog` 来源的告警，症状按 jobKey 稳定，因此重复漏跑合并为一个事件。
- `alertForProbe` 把拨测样本转成告警：`no-data` 用“采集无数据”症状，与服务故障分开，避免把采集故障写成宕机。
- 高频探测交给监控平台或确定性脚本；agent 只做异常研判、日报与协作。控制面失联时目标侧保留样本并走既有值班告警。

## 6. 用 skill 批量建环境（流程 C）

1. 在管理用工作区启用 `skills/paseo-env-bootstrap`（整个目录导入，含 `environment.example.yaml` 与 `jobs.example.yaml`）。
2. plan：`bots.fleet.plan` 或按 skill 逐条执行 `paseo --host "$endpoint" ... --json`。输出 create/update/reuse/conflict/unreachable。
3. 核对：`serverId` 与清单不符一律 conflict，不写入；同名资源多解也 conflict。
4. apply：`bots.fleet.apply` 需 `confirm: true`；或按 skill 逐资源写入并在每项后落回执。
5. 收敛：同一 revision 再跑 plan，create/update 必须为 0。prod 离线时只报告 unreachable，不重试写入。

## 7. 任务编排（Bot 间分派）

同一台 Paseo 上的多个 Bot 之间需要可追踪的分派时使用。任务、attempt、回执、Gate 与收件箱由 `shared/tasks.ts` 和 `server/tasks.ts` 拥有，单写者、原子替换；聊天与待处理界面只是投影。功能由 `PASEO_BOTS_TASKS=1` 显式开启，未开启时不注册任务工具，旧 `ask_bot` 行为不变。操作细节见 [paseo-tasks skill](../skills/paseo-tasks/SKILL.md)。本节不管跨环境执行：跨机动作仍由第 5 节的协调器经 CLI 适配器完成。

### 7.1 状态机与所有者

| 层 | 状态或事实 | 说明 |
|---|---|---|
| 任务 | `pending` / `ready` / `dispatched` / `waiting-gate` / `completed` / `failed` / `blocked` / `cancelled` | 创建即 `ready`，`pending` 为预留态。`completed` 只表示 worker 已结算（正常回执或 agent 结束后的兜底），不是验收结论。`completed` / `failed` / `cancelled` 为终态，不能重开或再派。 |
| 验收 | `acceptance` | 协调器核对证据后由 `accept_task` 写入，含时间、验收人、证据与备注；为空表示尚未验收。`dependsOn` 要求依赖已 `completed` 且 `acceptance` 非空。 |
| 阻塞 | `blockedReason` | 仅 `blocked` 时非空；`unblock` 或 `cancel` 时清空。 |
| 尝试（attempt） | `dispatched` / `running` / `succeeded` / `failed` / `timed-out` / `abandoned`，带 `dispatchId`、`retryOf`、起止时间与心跳 | 与任务分开保存；`retryOf` 只能指向同一任务的旧 attempt，且不能是当前活动 attempt。重派不改写历史。 |
| Gate | `pending` / `resolved` / `expired`，绑定任务与提出者 | 建 Gate 会写一条 `question` 投递（仅通知）、放弃正在跑的 attempt 并把任务置为 `waiting-gate`；一个任务可有多道 Gate，全部解决后才回 `ready`。用户在卡片上回答或 dismiss 后服务端按 interactionId 自动兑现，手动 `bots.gates.resolve` 只作兜底。 |
| 收件箱 | `worker_done` / `escalation` / `question` / `heartbeat` / `gate_resolved`，每个 `deliveryId` 一条 | 未 ack 的条目会被 `watch` 与 `inbox_list` 重复返回；`heartbeat` 每个 dispatch 至多一条。仅协调者（非 worker、`contactBots` 非 off）可读和 ack；只存结论与入口，不复制证据正文。 |

### 7.2 幂等键

| 键 | 作用域 | 规则 |
|---|---|---|
| `requestKey` | 同一请求方的创建意图 | 同 key 同内容复用同一任务；同 key 不同内容报错并交人工核对。重派 attempt 不换 key。 |
| `dispatchId` | 一次派发 / 一条 attempt | 每次投递新生成。回执必须带回当前 `dispatchId`；不匹配的陈旧回执按重复返回，不改变状态。 |
| `deliveryId` | 一条收件箱通知 | 由 kind、taskId、dispatchId、序号稳定生成；`inbox_ack` 后不再返回。 |

### 7.3 协调器与 worker 的最低约定

1. 协调器取 `ready` 任务并确认依赖已 `completed` 且 `acceptance` 非空（存储会在派发时再校验并拒绝）→ `dispatch_task` 建 attempt → `ask_bot` 带 `task_id` 投递；`retry_of` 只标注重试来源。
2. `bots.tasks.watch` 按 `taskIds` / `kinds` / `timeoutMs`（默认与上限均为 15 分钟）等待；先返回未 ack 的匹配投递，再等新消息，不自动 ack，也没有额外游标。`question` 只用于通知，卡片回答由服务端自动兑现；处理完并 `inbox_ack` 后再次 watch。仍可等待 `gate_resolved`、`heartbeat` 等其他类型。超时不等于失败。
3. worker 结束前必须 `report_done`，带 `task_id`、`dispatch_id`、`outcome`（仅 `succeeded` / `failed`，不要传 `blocked`）、`summary`、`files`、`evidence`（`{kind, text}` 数组）与可选的 `remaining`；需要人工决策时用 `gate_create`；长任务发 `heartbeat`。
4. 成功回执或兜底结算把任务置 `completed`；协调器核对 evidence 后调用 `accept_task`（RPC `bots.tasks.accept`）写 `acceptance`。accept 合并最新 receipt 的证据与协调器补充的证据，两者都为空时拒绝；未 accept 的 `completed` 任务不放行下游依赖。
5. attempt 达到 `max_attempts`（默认 3，可设 1–5）时任务转 `failed` 并写 `escalation`，不自动再派。
6. 协调器可用 `block_task` / `unblock_task`（RPC `bots.tasks.block` / `bots.tasks.unblock`）暂停和恢复；`unblock` 要求没有待解决 Gate 且 attempt 未用尽。
7. 被派发的 worker 聊天带 `paseo-bots.task-worker`，`ask_bot` 委派聊天带 `paseo-bots.asked-by`；两者都不能调用 `create_task`、`dispatch_task`、`block_task`、`unblock_task` 或 `ask_bot`，只能回执、心跳、建 Gate 和用 `list_tasks` / `get_task` 读取。收件箱 `inbox_list` / `inbox_ack` 仅协调者（非 worker、`contactBots` 非 off）可用，worker 不能读取或 ack。
8. Gate 兑现只更新卡片并 resolveGate，不会发消息唤醒旧 worker（其 attempt 已 `abandoned`）；任务回 `ready` 后由协调器重新 dispatch，新 attempt 序言带入所有已 resolved Gate 的 question/value/note，新 worker 必须据此继续。普通 `show_card` 交互卡仍会把回答送回原聊天。

### 7.4 恢复操作

- **未回执兜底。** `dispatched` 超过心跳窗口没有回执：先查目标聊天是否仍在运行，或在 `check_chat` 里看进度；仍无法确认时用 `block_task` 暂停，不要直接再派一份。确认 worker 已丢失后可新建 attempt，旧 `dispatchId` 的回执此后按陈旧处理。注意 `block` 会把在跑的 attempt 标为 `abandoned`，仍占用一次 attempt 配额。
- **Gate 未解决。** 任务停在 `waiting-gate` 期间不重派、不算失败；`question` 投递会提示有新决策，用户在卡片上回答或 dismiss 后服务端按 interactionId 自动兑现（value 取 text/selected/action，dismiss 记为 `dismissed`），最后一道兑现后才回 `ready`。回答不会发回或唤醒旧 worker；协调器重新派发时，新 attempt 序言会带上所有 resolved Gate 的决策，不需要也不应该把回答再手工发进旧聊天。只有卡片未自动兑现时才手动调用 `bots.gates.resolve`；Gate 过期不会放行，存在 pending Gate 时 `unblock` 会被拒绝。若任务同时被 `block_task` 暂停，Gate 解决后仍需 `unblock` 才会恢复。
- **证据不足。** 任务保持 `completed`，但不要凭 worker 的描述 accept；`acceptance` 留空时依赖它的任务不能派发。协调器能独立核实时可带自己采集的 evidence 调用 `accept_task`；无法核实则补做工作另建任务，不要把空验收当成通过。历史任务若停在 `completed` 且 `acceptance = null`，同样需要协调器带 evidence 补 accept，否则依赖会永久不可派发。
- **失败用尽。** `failed` 是终态且没有“重置 attempt”操作；保留全部 attempt 与证据，人工处理后新建任务继续，不能靠重启绕过上限。`blocked` 且 attempts 已用尽时 `unblock` 也会拒绝，只能 `cancel` 或新建任务。
- **存储坏行。** 启动读取发现单条记录损坏时隔离该记录并继续加载其余任务，输出损坏记录的位置与解析错误；禁止用空文件覆盖原文件，也禁止自动删除任务。可用最近一次良好备份恢复，恢复前先停写。

### 7.5 回滚

1. 取消 `PASEO_BOTS_TASKS=1`（或删除该环境变量）并重启插件；任务工具不再注册，协调器停止推进。
2. 已写入的任务、attempt、Gate 与收件箱保留在存储中，不做删除或重置；重新开启后可继续核对，陈旧回执仍按 `dispatchId` 丢弃。
3. 关闭开关后 `ask_bot` 立即恢复为普通委派（不再提供 `task_id` 派发通道），`check_chat`、`paseo-handoff` 与 fleet 能力照常工作。
4. 回滚不触碰任何 worktree 或 git 历史；需要撤销代码改动时按原派发记录里的文件清单人工处理。

## 8. 操作手册

### 8.1 演练（不触碰生产）

用 `server/fleet/simulated.ts` 的模拟 CI/CD/拨测跑完整链路；对应回归在 `tests/fleet-drill.test.ts`，覆盖成功上线、重启后不重复发版、测试失败不发版、发布被拒转阻塞。可用以下命令重复执行：

```bash
./node_modules/.bin/vitest run tests/fleet-drill.test.ts tests/fleet-coordinator.test.ts
```

### 8.2 协调器重启

1. 重启后先 `run()`：先对账 `pending`/`unknown`/`accepted` 的发布请求，再消费 outbox。
2. 检查 `pendingOutbox()` 是否只剩预期条目；`attempts` 达到上限的条目已转 `failed`，需要人工处理后再重排。
3. 若进程在“派发成功、回写失败”之间崩溃，outbox 条目仍是 `pending`，但 attempt 已 `running`，重放会跳过派发；核对目标侧是否存在孤立 agent/worktree 时按标签与稳定键回读。

### 8.3 发布结果未知

1. 不要重新调用发布适配器的 `request`；先 `reconcilePublishes()` 或直接 `getRequest(requestId)`。
2. 查询仍无结果：保持 `unknown` 并指派值班人；事件停在 `publishing`，下一步写“向发布系统核对”。
3. 确认已发布成功：把结果设为 `succeeded`，事件进 `observing`；确认未受理才允许重新登记（会得到同一 `requestId`）。

### 8.4 回滚

1. 触发条件：观察期拨测 `down`/`degraded`，且存在 `healthyDigest`。
2. 回滚适配器返回 `accepted` → `rolled-back` + 自动复测；`rejected` → `blocked`（人工执行）；`unknown` → `blocked`（先核对）。
3. 回滚后仍不健康：保持 `blocked`，由人决定扩大回滚范围或止损，不自动连续回滚。
4. 不可逆迁移或回滚失败：停止自动变更，升级值班。

### 8.5 漏跑与采集无数据

1. 漏跑：确认 `jobKey` 的触发源唯一；检查 daemon schedule 是否被暂停、目标机是否可达、上次成功时间是否真实。
2. 采集无数据：先查采集链路与拨测身份，不要按服务故障发布；事件保持 `blocked` 直到有样本。
3. 恢复后拨测 `ok` 会自动结案并刷新 `jobSuccess` 时间戳。

### 8.6 环境清单漂移

1. 重新 plan；项目/工作区移动产生 conflict（回执指向的 id 与路径不一致）。
2. 主机身份变化（`serverId` 不匹配）时不得写入，先确认 `endpointRef` 映射是否指错环境。
3. 回执丢失但资源存在：首次访问会以 update 记录回执，不重建资源。

## 9. 验收清单

- 同一清单连续两次 plan：第二次 create/update 为 0。
- 重复告警：只产生一个事件，重复 `deliveryId` 不新增观测。
- 重启：未结案事件与待发动作可恢复，发布调用数不增加。
- 失败测试：生产发布调用数为 0。
- 发布响应遗失：`unknown` 可被对账，且不重复发版。
- 灰度劣化：有回滚记录与回滚后复测证据。
- 漏跑/无数据：分别产生独立事件，症状不与“服务不可用”混合。
- 任务编排：同 `requestKey` 重试只产生一个任务；陈旧 `dispatchId` 回执不改变状态；`max_attempts` 用尽后不再重派；`completed` 不等于验收，未 `accept` 的任务不能放行依赖；`accept_task` 在回执与补充证据都没有可用 evidence 时被拒绝，`completed` 且 `acceptance=null` 的旧任务需带证据补 accept；多道 Gate 全部解决前任务保持 `waiting-gate`；`gate_create` 产生 `question`、卡片回答自动兑现且无需手动 RPC、不唤醒旧 worker、新 attempt 序言带 resolved 决策，`heartbeat` 每个 dispatch 至多一条投递；`block` 后 `unblock` 在有待解决 Gate 或 attempt 用尽时被拒绝（后者只能 cancel 或新建任务）；worker 聊天不能 create / dispatch / block / ask_bot，也不能读写收件箱，只能 `list_tasks` / `get_task`；关闭 flag 后 `ask_bot` 恢复。

## 10. 已知限制

- 单写者进程；多副本需要共享事务存储与租约。
- CLI 适配器只覆盖已实测子命令；新子命令先在目标 daemon 核对帮助与 JSON 形状。
- 任务目录的漏跑判断依赖 `every`/`intervalMs`，不解析 cron 表达式；复杂 cron 需显式给出间隔。
- 客户端目录订阅与待处理列表属于插件界面范围，见 `docs/orca-bots-comparison.zh-CN.md` 阶段 2/4，不在本手册的环境管理边界内。
- 任务编排只覆盖本机 Bot、单写者存储；不做 DAG 自动调度、跨 host 派发、按依赖自动挑 worktree 或群发广播。
