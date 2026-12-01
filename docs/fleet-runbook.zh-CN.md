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

## 7. 操作手册

### 7.1 演练（不触碰生产）

用 `server/fleet/simulated.ts` 的模拟 CI/CD/拨测跑完整链路；对应回归在 `tests/fleet-drill.test.ts`，覆盖成功上线、重启后不重复发版、测试失败不发版、发布被拒转阻塞。可用以下命令重复执行：

```bash
./node_modules/.bin/vitest run tests/fleet-drill.test.ts tests/fleet-coordinator.test.ts
```

### 7.2 协调器重启

1. 重启后先 `run()`：先对账 `pending`/`unknown`/`accepted` 的发布请求，再消费 outbox。
2. 检查 `pendingOutbox()` 是否只剩预期条目；`attempts` 达到上限的条目已转 `failed`，需要人工处理后再重排。
3. 若进程在“派发成功、回写失败”之间崩溃，outbox 条目仍是 `pending`，但 attempt 已 `running`，重放会跳过派发；核对目标侧是否存在孤立 agent/worktree 时按标签与稳定键回读。

### 7.3 发布结果未知

1. 不要重新调用发布适配器的 `request`；先 `reconcilePublishes()` 或直接 `getRequest(requestId)`。
2. 查询仍无结果：保持 `unknown` 并指派值班人；事件停在 `publishing`，下一步写“向发布系统核对”。
3. 确认已发布成功：把结果设为 `succeeded`，事件进 `observing`；确认未受理才允许重新登记（会得到同一 `requestId`）。

### 7.4 回滚

1. 触发条件：观察期拨测 `down`/`degraded`，且存在 `healthyDigest`。
2. 回滚适配器返回 `accepted` → `rolled-back` + 自动复测；`rejected` → `blocked`（人工执行）；`unknown` → `blocked`（先核对）。
3. 回滚后仍不健康：保持 `blocked`，由人决定扩大回滚范围或止损，不自动连续回滚。
4. 不可逆迁移或回滚失败：停止自动变更，升级值班。

### 7.5 漏跑与采集无数据

1. 漏跑：确认 `jobKey` 的触发源唯一；检查 daemon schedule 是否被暂停、目标机是否可达、上次成功时间是否真实。
2. 采集无数据：先查采集链路与拨测身份，不要按服务故障发布；事件保持 `blocked` 直到有样本。
3. 恢复后拨测 `ok` 会自动结案并刷新 `jobSuccess` 时间戳。

### 7.6 环境清单漂移

1. 重新 plan；项目/工作区移动产生 conflict（回执指向的 id 与路径不一致）。
2. 主机身份变化（`serverId` 不匹配）时不得写入，先确认 `endpointRef` 映射是否指错环境。
3. 回执丢失但资源存在：首次访问会以 update 记录回执，不重建资源。

## 8. 验收清单

- 同一清单连续两次 plan：第二次 create/update 为 0。
- 重复告警：只产生一个事件，重复 `deliveryId` 不新增观测。
- 重启：未结案事件与待发动作可恢复，发布调用数不增加。
- 失败测试：生产发布调用数为 0。
- 发布响应遗失：`unknown` 可被对账，且不重复发版。
- 灰度劣化：有回滚记录与回滚后复测证据。
- 漏跑/无数据：分别产生独立事件，症状不与“服务不可用”混合。

## 9. 已知限制

- 单写者进程；多副本需要共享事务存储与租约。
- CLI 适配器只覆盖已实测子命令；新子命令先在目标 daemon 核对帮助与 JSON 形状。
- 任务目录的漏跑判断依赖 `every`/`intervalMs`，不解析 cron 表达式；复杂 cron 需显式给出间隔。
- 客户端目录订阅与待处理列表属于插件界面范围，见 `docs/orca-bots-comparison.zh-CN.md` 阶段 2/4，不在本手册的环境管理边界内。
