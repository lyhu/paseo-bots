# Orca Bots 与 Paseo Bots 实现对照及改造方案

**优先修复例程的收尾与交付，再优化多 Bot 切换。** 在 Paseo 的临时副本中，我们让例程正常结束，只让结果卡的最后一次写入失败。重启调度器并执行一轮检查后，历史里已经是成功，结果聊天里仍只有运行中的卡片。另一次实验中，记忆日志的异常阻止了调度器接收完成事件。两处都可以在插件内修复，直接改善用户能否相信例程结果。Orca 最有价值的参照，是把工作执行、结果投递、客户端展示分别记录，并为每个阶段定义恢复方式。

**跨环境扩展**见第五节。它把上述“执行、交付、确认”从单机例程扩展到多台 Paseo：生产发现问题，开发提交修复，测试验证同一候选制品，发布系统按生产策略上线。附[可交互的流转图](incident-promotion.html)与[可复用的建环境 skill](../skills/paseo-env-bootstrap/SKILL.md)。

### 实施进度总览（2026-12-01）

| 阶段 | 范围 | 状态 | 说明 |
|---|---|---|---|
| 1 | 例程收尾、结果卡补送、webhook 幂等 | 已落地 | 见“已落地与验收证据（阶段 1）”；宿主同 ID 覆盖语义尚待在标准安装单独确认 |
| 2 | 聊天温切缓存、目录订阅恢复 | 已落地 | 本机实测尾页 p50≈2.1ms / p95≈14.1ms；跨网络 host 的 p50/p95 未测 |
| 3 | 工具契约一致性、提案卡恢复、委派稳定键 | 已落地 | 12 个工具名与处理器集合由测试强制相等，`connect_app` 已移除 |
| 4 | 跨 Bot 只读待处理列表（侧栏 Inbox） | 已落地 | 真实宿主覆盖三项全 true；UI 目视确认需人工点击 |
| 5 | 跨环境清单、协调器、CLI 适配器、定时与拨测 | 首版已落地 | 已在隔离 daemon 上真实 plan/apply 并收敛（并修掉回执 fingerprint 超长缺陷）；未接真实 CI/CD、监控与远端 host |
| 文档与验证 | 对照文档、流转图、建环境 skill、全量门禁 | 已完成 | 67 文件 / 712 用例全过、`tsc` 0 错误，详见“全量验证记录” |

### 范围与验证方法

- **Orca** 指 `/Users/lyhu/project/orca-main` 中的 Bots 子系统，连同它实际调用的原生会话、自动化、外部会话和客户端。目录没有 `.git`，包内版本字段为 `1.4.214`。将公开提交树与本地文件按 Git blob 哈希比对，Bot 宿主、自动化、外部会话、连接器、Bot 契约、CLI、桌面 Bot 组件等选取范围内的 **1,710 个文件全部一致**。下文以固定提交链接定位实现。用户帖中的版本是其运行版本。[Orca 源码基准](https://github.com/stablyai/orca/tree/b237edff44014632c0d2953a21c607e364ac3e0f)
- **Paseo** 指独立安装的 `@oliexe/paseo-bots` 插件，本地 `main` 为 `3a85a8d`，包版本 `0.3.1`。从该提交导出临时副本，用 shrinkwrap 安装依赖，运行 `npm test` 和 `npm run typecheck`。53 个测试文件、638 项测试全部通过，类型检查通过。另做三项故障探针，结果见下一节。未启动真实 provider、Slack 或云端，也未做用户设备的延迟基准。[Paseo 源码基准](https://github.com/oliexe/paseo-bots/tree/3a85a8d7f0340fff46376c6b202e818a33efb3f1)
- **社区证据**截至 2026-12-01。使用公开 GitHub 工单、原作者评论及维护者跟进。检索 Orca 的 Bot、Slack、schedule、GitHub 等场景，核对 Paseo 的相关 issue/PR；日期按 GitHub UTC。“用户报告”指当事人的使用记录，“已修”另给维护者或代码证据。以下个案可验证某条工作流确实有人使用，无法估算故障率，也无法让用户替某种数据库、目录划分或性能指标背书。

### 三个可重复的 Paseo 基线实验

探针沿用仓库的 `fakeHost` 和临时 `PASEO_HOME`，实际运行插件代码、文件持久化和调度逻辑。第一项通过真实 loopback HTTP 请求进入 relay，会话创建用计数替身；第二项替换宿主时间线写入；第三项替换日志和完成回调。表中结果是当前版本的观测值，后文验收描述改造后应该出现的行为。[现有调度测试夹具](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/tests/scheduler.test.ts#L67) · [现有手动请求去重测试](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/tests/scheduler.test.ts#L205)

| 操作 | 当前观测 | 暴露的边界 |
|---|---|---|
| 向同一 webhook 连发两个相同正文、相同 `Idempotency-Key` 的 POST | 两次都返回 202，落下两个不同 run ID，会话创建两次 | webhook 没有约定这一请求头。并发限制和限流约束总量；手动工具的持久回执没有进入 webhook 路径。[手动回执与预留](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/scheduler.ts#L323) · [webhook 入口](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/scheduler.ts#L476) |
| 设置结果聊天，首次发布运行中卡片成功。让终态的 timeline append 抛错，恢复写入后重新构造 scheduler 并 tick | 已存 run 为 succeeded，append 调用总数维持两次（一次成功、一次失败），没有补发终态 | 同进程已经按卡片串行并读最新状态；故障窗口在持久终态和可重放的投递义务之间。[保存终态](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/scheduler.ts#L270) · [发布结果卡](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/scheduler.ts#L396) |
| 把 routine 聊天的 completed 事件交给 `turnEnded`，仅让 `journal.end` 拒绝 | `turnEnded` 抛出日志异常，`scheduler.finished` 调用次数为零 | 一个辅助记录步骤能够中断业务状态更新。外层 hook 捕获异常并记录日志。[完成回调顺序](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/activity.ts#L19) · [hook 异常处理](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/index.server.ts#L207) |

## 一、Orca 的核心实现

| 领域 | 实际调用链与状态归属 | 可复用的设计判断 |
|---|---|---|
| 创建与首轮会话 | 桌面和手机通过同一 `bots.create` 进入宿主。RPC 校验输入、功能开关与 owner 身份。控制器生成 Bot ID、准备 home 与 folder workspace，保存记录后通知。由提议卡创建时按 offer ID 合并并发确认。首次问候在单独步骤执行，其失败可以和建 Bot 成功分别报告。[创建入口](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/main/runtime/rpc/methods/bots-create.ts#L13) · [创建顺序](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/main/bots/bot-controller.ts#L151) · [提议回执](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/main/bots/bot-offer-creation.ts#L27) | Bot、用户确认、会话分别有自己的标识。用户确认适合做幂等边界；普通创建并没有同一张提议卡的去重语义。文件与 profile 登记仍是分步操作。 |
| 会话与运行时复用 | `bot-chat-session` 按 Bot 串行检查 Home Chat；已有 session 与 provider 匹配就复用，失效或更换 agent 则建新会话并接续排队消息。自动化 dispatcher 复用会话宿主，根据规则把 prompt 送入 Home Chat、指定 chat、事件所属的 thread 或新后台聊天，使用由 run 派生的消息标识。[会话绑定](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/main/bots/bot-chat-session.ts#L81) · [自动化投递](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/main/automations/bot-automation-launch.ts#L155) | Bot 身份可以跨会话存活。worker、定时任务、用户聊天共享启动和发送能力，同时保留各自的结果去向。Paseo 已有 SDK 会话，迁移价值在身份和去向的语义。 |
| 自动化与外部事件 | 调度器计算到期实例，独立处理某一 automation 的错误。事件入口在该 automation 的串行队列中按来源 key 查重；同一主题可按规则折叠，再派发。外部会话另以 source、externalId、deliveryId 和 payload 摘要记录收据。重启后遇到无法确定是否执行的 pending，返回 unknown；出站回复从 journal 取待发送行，收到相应确认才标记送达。[到期扫描](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/main/automations/automation-due-runs.ts#L10) · [事件准入](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/main/automations/automation-trigger-runs.ts#L145) · [入站收据](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/main/external-conversations/external-conversation-delivery-receipts.ts#L39) · [出站确认](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/main/connector-cloud/connector-reply-outbox.ts#L175) | 排队解决并发，回执解决重放，待发送记录解决结果丢失。这三种机制各有作用域；本次未验证任何渠道端到端“恰好一次”。 |
| 身份、记忆与工作项 | profile 持有 Bot 配置；home 内的 SOUL.md、MEMORY.md 仅在缺失时创建。需要人决定的工作以 item 单独持久化，有所属 Bot、chat、事件与版本，区分 working、waiting、needs_you 和终态。SQLite 事务迁移，遇新版本可降为只读；宿主启动时为已有 store 补送仍欠的事件通知。[home 内容](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/main/bots/bot-home.ts#L150) · [工作项状态](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/shared/bots/bot-items.ts#L7) · [迁移边界](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/main/bots/bot-items-schema.ts#L144) · [启动恢复](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/main/bots/bot-items-runtime.ts#L134) | 聊天已结束、工作仍等待外部结果、用户必须决定，是三种不同事实。可以先在 UI 汇总这些语义，工作量达到需要历史查询时才引入独立工作项存储。 |
| 工具与权限 | 谁能向 Bot 提问在连接器契约中判定；谁能改变宿主 MCP 授权在 RPC 层判定。继承宿主 MCP 的变更由宿主记录，撤销更新世代并回收已发 grant，避免较早启动的异步操作恢复旧授权。应用、provider、模板通过具名契约和源码注册组合。[请求者权限](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/cloud/packages/connector-contract/src/bot-askers.ts#L13) · [宿主授权](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/main/runtime/rpc/methods/bots-tools-host-mcp.ts#L13) · [撤销与在途授权](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/main/bots/tool-relay/bot-tool-relay-grants.ts#L75) · [RPC 注册](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/main/runtime/rpc/methods/bot-rpc-methods.ts#L36) | 共享描述让客户端知道能力；最终是否执行由掌握当前状态的宿主判断。这里的 RPC 与来源枚举是编译期扩展点，扩一个内建来源仍涉及接收、路由、凭据与视图适配。 |
| 多端读取与展示 | 宿主把连续变更合并为带 botIds、kinds 的通知，必要时细到 item 或群组。读者匹配自身关注范围；旧宿主、未知类型仍有宽范围刷新路径。桌面按 key 保存读结果并复用未变值。桌面和移动共用卡片 kind 与识别逻辑，各自渲染。[通知合并](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/main/bots/bot-change-notices.ts#L40) · [关注范围](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/shared/bots/bot-change-scope.ts#L96) · [桌面读取缓存](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/renderer/src/components/bots/bot-host-read-store.ts#L79) · [跨端卡片分类](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/shared/native-chat/bot-cards/native-chat-bot-card-kind.ts#L96) | 各端共享“这个 ID 的哪类事实变了”，平台自行决定刷新与呈现。连接器登录、系统通知等能力仍取决于实际宿主。 |

**代码组织的取舍。** Orca 把跨进程的输入和可传输模型放在 `src/shared/rpc-contract`、`src/shared/bots`，把授权入口放在 `src/main/runtime/rpc/methods`，把副作用放在 `src/main/bots`、`automations` 和 `external-conversations`。命名能指向状态所有者与操作，例如 `bot-offer-creation` 与 `connector-reply-outbox` 对应两种不同重试边界。代价也具体：追一次新建 Bot 要经过 RPC、controller、home、profile 与 session，多端还要各自注册 renderer。Paseo 值得沿同类副作用划分文件；为了目录对称而增加适配层，只会拉长插件的调用链。[命名与复用约定](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/AGENTS.md#L37) · [控制器所需的存储接口](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/main/bots/bot-controller-store.ts#L7) · [移动端渲染入口](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/mobile/src/session/native-chat/transcript/bot-cards/mobile-native-chat-bot-cards.tsx#L96)

**团队与委派有两种运行模型。** Orca 的 group room 有自己的存储，成员变更、发送和停止按 room 排队；选中的成员获得独立的 turn 与 operationId，由运行时处理在途投递。单个 Bot 也可通过 status、handoff、question 等有明确目的的消息与其他工作者协作。Paseo 的 Team 以成员、Lead、共享指令为中心，Lead 从自己的聊天调用 `ask_bot`，通过目标 chat 接续或收结果。Team 成员列表用于组织与提示词；当前工具还会按归档、宿主、请求来源等条件裁决，不能把团队列表当成访问控制。若目标仅是让 Lead 不漏掉专员结果，先完善现有请求身份即可。只有确有多人同屏、同一讨论串发言的需求时，共享 room 的成员变更和并发发言模型才值得引入。[Orca 群组运行时](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/main/bots/bot-group-runtime.ts#L172) · [成员回合预留](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/main/bots/bot-group-turn-reservation.ts#L15) · [消息目的](https://github.com/stablyai/orca/blob/b237edff44014632c0d2953a21c607e364ac3e0f/src/main/bots/bot-request-policy.ts#L9) · [Paseo 团队定义](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/shared/groups.ts#L32) · [委派裁决](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/tools/bots.ts#L113)

## 二、社区反馈如何改变结论

| 当事人、版本或日期 | 在使用中观察到什么 | 对设计或优先级的影响 |
|---|---|---|
| Orca，mtb77、MarceloCajueiro，11 月 | 前者的 11 个 Bot 包括总控和按客户、主题划分的专员；待答 Items 分散在各 Bot。另一人常审核计划、外发草稿和二选一，逐项打开的成本有时高过决策本身。[原帖](https://github.com/stablyai/orca/issues/48900) · [另一用户的例子](https://github.com/stablyai/orca/issues/48900#issuecomment-7172509531) | 真实使用支持“显式记录待人处理”的价值。跨 Bot 收件箱是他们提出的改进，不能把这一诉求算作 Orca 已交付的优势。 |
| Orca，flaviocarmo、dlmartins，11 月 | 有用户用 Bot 看 CI、备份和生产，希望从手机追问某次报告。另一用户为两个 Bot 自建 Telegram 桥，收过首个回答，也遇到几分钟后的最终回答没有到。[运维用途](https://github.com/stablyai/orca/issues/45959#issuecomment-7113940005) · [自建桥记录](https://github.com/stablyai/orca/issues/45959#issuecomment-7216817235) | 后台执行、异步送达、沿原上下文追问是连续的用户任务。自建桥的表现只归于该桥。 |
| Orca，marcferreiro，1.4.271；abhirajgawai，1.4.274 | 前者监听 7 个 Slack 频道，人工消息约 1 秒触发，应用告警两天未产生 run。后者收到了定时 Slack 私信报告，但在报告下追问时开了新 chat，答复另发顶层。[触发器对照](https://github.com/stablyai/orca/issues/47223) · [报告与追问](https://github.com/stablyai/orca/issues/49386) | 验收连接器须区分发送者类型、入站触发、出站结果和线程归属。后一工单按重复关闭，关闭本身不能证明修复。 |
| Orca，huneea，11-24；另一用户，11-30 | 设置每次 webhook 新建聊天，约两天出现 150 多个 chat；另一部署约 20 个 Bot、一周 238 个 chat，其中 170 个已完成且不活跃。[原帖](https://github.com/stablyai/orca/issues/48303) · [第二个部署](https://github.com/stablyai/orca/issues/48303#issuecomment-7278270681) | 说明自动化可实际持续运行，也说明独立结果会话有管理成本。这些数字不代表重复 webhook 次数。 |
| Orca，jaseemts，1.4.280 | 无头宿主上，用户报 8 个使用 worker 的自动化出现运行结束而报告未送达。贡献者说明后来版本移除了一类干扰结果归属的邮件，并请用户复测。[用户场景](https://github.com/stablyai/orca/issues/53064) · [维护侧核查](https://github.com/stablyai/orca/issues/53064#issuecomment-7275040881) | 源码中虽有 outbox，也应分别检验“执行完成”和“结果送达”。此帖没有确认新版本端到端恢复。 |
| Paseo，tuanhv-miichisoft，0.2.0；仓库所有者 11-16 跟进 | 用户让一名 Lead 协调 PM、BA、UX、Dev、QC，长任务结束后 Lead 未被唤醒。所有者说明已实现回通知、按 `chat_id` 续委派，并在独立 Paseo 环境验证。[原始测试](https://github.com/oliexe/paseo-bots/issues/3) · [回通知修复](https://github.com/oliexe/paseo-bots/issues/3#issuecomment-6922328852) · [续聊验证](https://github.com/oliexe/paseo-bots/issues/4#issuecomment-6922330672) | 现版应保留这条已解决的链路。新缺口在发起委派的请求重放，以及其他业务能否获得同等级的投递保证。 |
| Paseo，zzeitt，10-30；所有者 11-16 跟进 | 40 多次简报显示成功，结果卡正文却为空，进入执行聊天仍能看到全文。所有者说明已改用公开 SDK 时间线，随 0.3.0 发布。[用户简报](https://github.com/oliexe/paseo-bots/issues/7) · [修复说明](https://github.com/oliexe/paseo-bots/issues/7#issuecomment-6921841987) | 证实用户依赖结果卡。历史的空正文问题已处理；本报告复现的是终态卡写入失败后无法自动补送，两者触发条件不同。 |
| Paseo，Adjenz、zzeitt，0.3.1 | 前者在 Linux 以邮件脚本和 webhook 调用 `paseo send` 做常驻分诊，切出应用后看不到原生提醒。后者喜欢主编码侧栏清爽，也希望特定 Bot 能进入统一看板。[常驻分诊](https://github.com/oliexe/paseo-bots/issues/17) · [后台会话可见性](https://github.com/oliexe/paseo-bots/issues/15) | 有人需要提醒，有人重视安静。应先汇总真正待决事项，原生通知按宿主能力与用户设置另行接入。 |
| Paseo，unclesamwk、cwjcharles，11-27 至 11-30 | 一位在 OMP 创建 routine 时，工具成功、提案 pending，却看不到批准卡，并提交了 PR；另一位明确喜欢插件、已建多个 Bot，切回旧聊天时先空白再显示历史。[OMP 工单](https://github.com/oliexe/paseo-bots/issues/23) · [修复提案](https://github.com/oliexe/paseo-bots/pull/24) · [多 Bot 切换](https://github.com/oliexe/paseo-bots/issues/27) | 需覆盖不同 provider 的待决项恢复，以及同一聊天的温启动。#27 没有耗时分解；目录刷新开销、卡片恢复和历史加载须分别测量。 |

## 三、Paseo 的基线与差距

**保留现有分层。** `index.client.tsx` 向 Paseo 注册页面，`index.server.ts` 组装宿主 API、relay、scheduler、journal 与 hooks。UI 通过 `defineRpc` 与服务端共用 Zod 输入输出；agent 通过 MCP 访问插件工具，列表和执行共用工具的可用性过滤与参数校验。两种调用者的身份与能力不同。设置由 SDK 管理，聊天与权限请求属于 daemon；插件拥有例程历史、提案和交互卡；设备草稿与显示偏好留在客户端。这种划分已经能让插件在标准 Paseo 上工作。[页面注册](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/index.client.tsx#L35) · [服务端组装](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/index.server.ts#L85) · [UI 与服务端契约示例](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/shared/rpc.ts#L136) · [agent 工具入口](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/tools/mcp.ts#L63) · [草稿所有者](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/client/chat/composer/draft-store.ts#L1)

**已有恢复和审计机制可直接复用。** 提案的设置改动与决策 receipt 一起提交，服务端核对后以稳定消息 ID 通知原聊天。互动卡保存答案并按 ID 恢复到时间线；宿主的原生 permission 仍按 SDK requestId 回答。委派完成通知先存盘、验证两端归属，等待请求方可接收后按同一 messageId 重试。记忆编辑已有按 Bot 串行、revision 冲突检测、diff 与 undo；接入提案可复用这些现成边界。[提案提交](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/client/chat/proposal-decision.ts#L13) · [决策通知](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/proposals.ts#L88) · [交互卡恢复](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/interactions.ts#L131) · [原生审批](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/client/chat/Permission.tsx#L52) · [委派回传](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/handoff-notifications.ts#L129) · [记忆变更](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/journal.ts#L89)

| 优先级与对应的 Orca 特性 | Paseo 已有能力 | 差距与实际影响 |
|---|---|---|
| **P0　执行与结果分开确认** | run 和 agent ID 在启动前预留，文件串行原子替换，迟到的 running 卡不会覆盖终态；手动工具请求有持久回执。 | 辅助日志失败能截断完成回调；结果卡缺持久待送标记；接收 webhook 重放会新开 run。三项已用本地探针验证。单一更新队列还会在持有时查询宿主；是否需要按 routine 拆队列，要先量不同例程间的等待。[记录更新](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/scheduler.ts#L173) · [在准入时检查已有运行](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/scheduler.ts#L349) |
| **P1　按对象更新、先显示已有快照** | 打开的 timeline 已按游标增量同步，遇 gap、epoch 变化或 replacement 会重建；目录按 host 和 bot 建 query key，远端 15 秒轮询。 | 切换聊天先清空 state，本机路径先尝试恢复卡片再拿尾页；无指定卡 ID 时，服务端先读全局交互卡记录再按聊天过滤。目录另有独立问题：本地订阅登记失败被忽略且本地无定时兜底；任意 agent 事件使整个 chats 前缀失效，活跃目录又逐页取回所有聊天。#27 验证切换症状，尚需分段计时才能定根因。[重置与装载](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/client/useChat.ts#L63) · [卡片恢复与取尾页顺序](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/client/useChat.ts#L125) · [服务端恢复](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/interactions.ts#L131) · [订阅与失效](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/client/data.ts#L97) · [目录翻页](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/client/chat-directory.ts#L9) |
| **P1　契约扩展可检查、授权一致** | 已有集中注册的 12 个 MCP 处理器、按 Bot 的 app/account/tool 限制、执行时 relay 复核。 | `connect_app` 仍被列入 bots MCP 预授权，却不在 12 个处理器中；原测试固定了这个差异。表明授权描述会漂移；单凭它不能推断越权。另有 OMP 工单显示“提案已存在”和“能看见可确认的卡”也需分开验收。[静态工具与默认授权](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/shared/bot-tools.ts#L7) · [实际工具表](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/tools/index.ts#L10) · [当前断言](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/tests/tools.test.ts#L29) · [调用时裁决](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/relay.ts#L200) |
| **P1　可重试的跨 Bot 委派** | Teams 有负责人、成员及共享指令；`ask_bot`、`check_chat` 和完成通知可用。可用 chat_id 在同一工作聊天继续。 | 发起新委派没有稳定请求 key，新聊天 ID 在创建时分配，续聊发送也使用新消息 ID。若宿主已接受、MCP 响应丢失，调用方简单重试可能再派一次。这是静态识别的窗口；用户对完成回传的历史反馈未证明它已经造成重复委派。[委派入口](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/tools/bots.ts#L113) · [创建工作聊天](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/chats.ts#L14) · [可借用的请求键约定](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/tools/routines.ts#L74) |
| **P2　显式待人处理与结果去向** | sidebar 已有聊天状态桶，折叠 Bot 行会汇总未固定聊天的状态；例程可把结果贴到选定聊天。 | 状态徽标与跨 Bot 可打开的具体待决项不同；接收结果的聊天也与每次仍新建的执行聊天不同。团队目前靠聊天、卡片和回传协调。社区证据支持逐项定位和可选通知；复杂任务依赖图、全量归档管理的投入收益仍待验证。[现有状态聚合](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/client/BotSidebar.tsx#L341) · [状态优先级](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/shared/sidebar.ts#L16) · [新执行聊天](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/scheduler.ts#L310) |
| **条件项　跨宿主能力与代码组织** | 安装在远端 Paseo 后可从桌面或移动连接；同一插件内把某 Bot 的目标改为另一 host 又是另一种模式。前端按 host 解析，异地目标不挂本机 relay。 | 后一模式缺本机记忆、技能、应用、委派和例程执行，已有明确文档。优先让创建界面和 prompt 对可用能力说法一致，而非同步凭据。组织上 `shared/bot.ts` 729 行、`shared/rpc.ts` 388 行、`client/BotsSurface.tsx` 954 行；行数只指出阅读成本，真正拆分依据应是授权、查询、投递是否要随同一需求修改。[两种远程使用方式](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/README.md#L60) · [挂载决策](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/client/BotsSurface.tsx#L888) · [提示词能力判断](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/prompt.ts#L71) · [服务端限制](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/chats.ts#L16) |

## 四、分阶段改造与验收

下列人日是**排期假设**：一名熟悉 TypeScript 和 Paseo 插件 SDK 的开发者，含实现、相应自动测试和本地联调。跨版本发布、取得真实连接器账号或向宿主新增 API 的等待时间另算。每一阶段可独立发布；P0 完成以后，客户端优化与工具清单整理可并行。

### 阶段 0 · 建立对照基线（1–2 人日）

1. 在 `tests/scheduler.test.ts`、`tests/activity.test.ts` 固化前三个实验的目标行为。以唯一 run 数、结果卡的 ID/最终显示状态、日志失败后是否仍收到完成事件为断言。保留旧记录升级、停止时清空在途任务、手动 request key 保留期等现有测试。
2. 用一个多人反馈集中出现的场景作客户端基线：同一 host 两个 Bot，两个多页目录，打开 A→B→A。分别记录恢复卡片耗时、尾页返回耗时、**首条正确历史可见时间**、目录请求数；增加离线重连和另一 host 的同名 Bot。用固定夹具做重复测量，记录 p50/p95。现有社区工单没有毫秒值。
3. 在真实标准 Paseo 测试安装上确认三项宿主语义：同一 ID 的 timeline append 对卡片是否可安全覆盖；预留 agentId 能否查询到已接收的创建；是否提供跨平台的 plugin 通知 API。第一项决定终态重投方式，第二项决定 unknown 后的恢复方式，第三项只影响可选的系统提醒。测试只使用专门的测试聊天。

### 阶段 1 · 修复例程收尾、投递与事件重放（4–7 人日）

| 顺序 | 建议修改 | 验收、风险与回退 |
|---|---|---|
| 1A　先落业务终态 | 在 `server/activity.ts` 将 routine 完成与记忆、每日摘要分开处理。尽可能按 hook 的 turnId 读取对应回复；正文读取失败时仍保存真实 outcome，将“摘要待补/不可读”与运行失败分开。在 `server/scheduler.ts` 用同一 run/agent 身份合并重复完成事件。若终态存盘本身失败，先保存可重放的完成事件或通过已核实的宿主记录对账，避免仅写 console。 | journal 失败、timeline 读取失败、相同 hook 两次、上个 turn 的回调迟到均纳入测试。关掉结果摘要补取时仍能查看真实运行状态。宿主也无法证实结束时保留待核对状态，避免用超时猜测成功。 |
| 1B　把“结果卡待送”与 run 同存 | 扩展 `shared/rpc.ts` 的记录 schema 与 scheduler 的持久写入，在同一次原子替换中保存 run 版本、目标 chatId 与待送版本。按 `chatId + runId` 串行取最新版本，写卡成功只确认该版本；宿主重连、启动、低频重试时补投。待送终态在交付前不能被 30 条历史裁剪。先针对 routine 卡落地，使用 `server/handoff-notifications.ts` 的重播思路。 | 注入写盘后进程退出、提交成功但响应丢失、慢 running 更新晚于终态、目标聊天已归档。恢复后最多一张相同 ID 卡，展示最新终态，任务本身不重跑。若宿主不能按 ID 安全覆盖，先按 ID 核对已投递内容。永久不可达显示可诊断原因，重试使用退避。 |
| 1C　让 webhook 重试可识别 | 对已鉴权的 webhook 支持可选 `Idempotency-Key`。以 routine、来源和 key 建索引，存正文摘要、runId、受理状态与时间；在启动工作前原子预留。对相同内容返回此前结果，内容冲突明确拒绝。无 key 的现有发送者继续逐次触发。在接受高频来源前约定回执保留窗口、大小上限以及过期语义；限流与同 key 重放响应分别测试。 | 相同 key 并发、服务重启后重试，均只启动一次；不同 key 的相同正文仍是两件事。若运行可能已交给宿主而无法核实，返回带 runId 的待核对结果；保留人工核对入口。上线用可选字段兼容旧记录，回退前确认待发项已清空或可由新版本重新接管。 |

**预期效果**是同一结果在历史与聊天中最终一致，且能指出例外卡在哪一步。短期沿用 JSON 和单写者；若全局更新队列形成实测瓶颈，先把宿主查询移出长临界区，回写前复查版本。直接改成多条并行写同一个 JSON 文件会引入丢更新。[现有原子替换](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/scheduler.ts#L66) · [历史保留规则](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/scheduler.ts#L33) · [可参考的通知收敛逻辑](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/handoff-notifications.ts#L129)

**已落地与验收证据（阶段 1）。** 1A 统一在 `server/scheduler.ts` 的完成回调里先落业务终态：`RoutineRun.outputPending`（`shared/rpc.ts:179`）标出「状态为真、摘要欠着」，终态与待补摘要在同一次原子替换中写入，journal 与日志排在其后，因此辅助记录失败不会截断完成；同一 run/agent 的重复完成事件按保留最新版本合并，慢到的 running 投影不覆盖终态。1B 让结果卡待送与 run 同存：`RoutineRunDelivery`（`shared/rpc.ts:156-164`，`state` 为 pending/delivered/undeliverable，另有 attempts、nextAttemptAt、lastError、deliveredAt），`retainRuns` 明确让 `delivery.state === "pending"` 的记录在 30 条裁剪下存活，`deliverCard` 只确认本次版本，失败按指数退避重试、`DELIVERY_MAX_ATTEMPTS = 10` 后记 undeliverable，启动时的 `resume()` 与低频 `replayDeliveries()` 只补投卡片、不重跑任务。1C webhook 接受可选 `Idempotency-Key`：按 `source + key` 预留在 `RoutineRecord.webhookRequests`（`shared/rpc.ts:208`），同 key 同正文回放此前 runId，同 key 不同正文抛 `RoutineWebhookConflict`，记录已被裁剪时抛 `RoutineWebhookUnverifiable` 而不重跑，无 key 的发送者仍逐次触发。用例：`tests/routine-delivery.test.ts` 4 项（正文不可读仍保留真实 outcome、journal/日志失败不吞终态、重启后补投不重跑、待送卡不被裁剪）、`tests/webhook-idempotency.test.ts` 6 项（同 key 并发只启动一次、内容冲突拒绝、不同 key 仍是两件事、无 key 兼容、空 key 拒绝）、`tests/scheduler.test.ts`（迟到 running 卡不覆盖终态、完成与取消竞争、预留写盘失败释放）。**未覆盖**：「同一 ID 的 timeline append 可安全覆盖」目前只在插件自己的 fake 时间线与卡片 ID 约定上成立，尚未在标准 Paseo 安装上单独验证；接入不支持覆盖的宿主时应先按 ID 核对内容再写。

### 阶段 2 · 改善切换体验，修复目录订阅恢复（3–5 人日）

- **先显示上次成功的窗口。** 为 `client/useChat.ts` 增加有界的内存尾页缓存，键包括安装/host、agentId 和可验证的 epoch。回到同一聊天先显示该快照，后台校正尾页与卡片；首次打开仍走当前路径。切换到别的 host 或聊天不得短暂展示前一聊天内容。遇 replacement、过期游标、归档或移除时清理；保持已加载历史窗口、滚动锚点和草稿语义。现有团队已修过导航后侧栏跳动，复用其回归场景。[侧栏定位 PR](https://github.com/oliexe/paseo-bots/pull/20) · [已有时间线回归测试](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/tests/chat-sync.test.tsx#L74)
- **按影响范围刷新目录。** 在 `client/data.ts` 跟踪订阅登记是否成功，失败时退避重建或暂用低频刷新。已知 upsert 按 host + bot 定向失效，重新打标签同时刷新旧、新目录；删除事件缺少旧归属时仅退回该 host 的保守刷新。远端仍保留当前轮询。先量化 `server/interactions.ts` 的文件读取数；只有恢复确因扫描无关聊天变慢时，才增加可从原记录重建的按 chat 索引。
- **放行条件。** 温切 A→B→A 在人工延迟的网络返回前即可看到 A 的正确历史；强制换 epoch 后能更新为新内容。A 的已知事件对 B 或远端活跃目录引发的额外请求数为 0；首次订阅失败后外部新增聊天仍能出现，卸载后监听和定时器释放。报告同夹具优化前后的 p50/p95。出现串聊天或历史缺口时可关闭快照读取，继续使用现有游标同步路径。

**已落地与验收证据（阶段 2）。** `client/chat/timeline-cache.ts` 是有界内存快照：最多 8 个聊天、每个 200 条，键为 `hostKey\0agentId`，裁剪时把 `startCursor.seq` 同步上移，避免“加载更早历史”跳过被裁掉的缺口。`client/useChat.ts` 命中快照即预置窗口且不置 `loading`；同一 epoch 的尾页若正好接在快照末端就直接并入（不重建窗口），因此不产生任何 `before` 翻页请求。epoch 不符、replacement、过期游标/缺口、归档与移除都会丢弃快照，`client/data.ts` 的移除事件调用 `dropAgentTimelines`。目录侧 `client/chat-subscription.ts` 负责登记失败退避（1s→60s）、未登记时 30s 低频刷新、恢复后补一次全量刷新与按 host+bot 定向失效。用例：`tests/chat-warm-cache.test.tsx`（人工延迟下 A→B→A 先显示 A 的历史、首次打开仍走 loading、异 epoch 整页替换、同名 agent 跨 host 不串）、`tests/timeline-cache.test.ts`、`tests/chat-sync.test.tsx`、`tests/chat-subscription.test.ts`；其中 A 的 `before` 请求数断言为 0。**真实宿主实测（2026-12-01，本机 Paseo 0.18.2 daemon 127.0.0.1:6767，进程内直调 `timeline.refetch`，不含 UI↔daemon 传输）**：尾页 40 条 `p50≈2.1ms / p95≈14.1ms`，`before` 页 `p50≈1ms`（12/6 次采样）。这说明本地 daemon 的尾页本身很快，温切缓存的收益主要是回到聊天时不出现空白、并且不触发额外翻页，而不是省掉显著延迟；**跨网络 host 的 p50/p95 仍未测**，需要在远端 host 上重复同一测量。

**任务编排层落地记录（阶段 2 之后新增，独立于切换优化）。** Orca 的 group room 把成员变更、发送与停止按 room 排队，并给每个成员独立 turn；Paseo 不需要共享讨论串，缺的是“派出去的工作有没有回执、证据是否可信、卡在谁那里”。因此新增一层本机任务编排，而不是复制 room：`shared/tasks.ts` 定义 Task/Attempt/Receipt/Inbox/Gate 与状态机（`pending` / `ready` / `dispatched` / `waiting-gate` / `completed` / `failed` / `blocked` / `cancelled`），Task 带 `blockedReason`、依赖、`maxAttempts`、Gate 列表与 `acceptance`，Attempt 带 `retryOf`；`server/tasks.ts` 单写者原子存储，attempt 与 task 分离。MCP 工具为 `create_task`、`dispatch_task`、`report_done`、`list_tasks`、`get_task`、`heartbeat`、`gate_create`、`accept_task`、`block_task`、`unblock_task`、`inbox_list`、`inbox_ack`，RPC 为 `bots.tasks.*`（含 accept / block / unblock）、`bots.gates.resolve` 与 `bots.inbox.*`，`ask_bot` 可选 `task_id` 接入派发序言。协调器按 `requestKey` 幂等建任务、按 `dispatchId` 丢弃陈旧回执、按 `deliveryId` 确认收件箱。`completed` 只表示 worker 已结算（正常回执或兜底），验收由 `accept_task` 写入 `acceptance`，合并最新回执与协调器补充的证据，两者都为空时拒绝；`dependsOn` 只接受已 `completed` 且 `acceptance` 非空的依赖。失败在还有 attempt 时回 `ready`，达到 `max_attempts`（默认 3）才转 `failed`。`gate_create` 产生 `question` 投递，`heartbeat` 每个 dispatch 至多一条投递。被派发聊天带 `paseo-bots.task-worker`，`ask_bot` 委派聊天带 `paseo-bots.asked-by`，两者都不能 create / dispatch / block / unblock 或 ask_bot，只能回执、心跳、建 Gate 和 `list_tasks` / `get_task` 读取；收件箱仅协调者（非 worker、`contactBots` 非 off）可读和 ack，防止请求递归扩散。多道 Gate 必须全部解决才回 `ready`；回答只更新卡片、不唤醒旧 worker，重新派发时新 attempt 序言带入已 resolved Gate 的决策，普通 interaction 卡仍回原聊天。语义与操作见 [paseo-tasks skill](../skills/paseo-tasks/SKILL.md) 和运行手册第 7 节。由 `PASEO_BOTS_TASKS=1` 显式开启，关闭后 `ask_bot` 恢复普通委派，旧链路不受影响。**明确未做**：DAG 自动调度（依赖只作为可派条件，不自动拆图）、跨 host 派发、按任务自动选择或放置 worktree、向多个 Bot 广播同一任务。这些都要等本机回执与 Gate 跑稳后再评估。

### 阶段 3 · 收紧扩展契约与委派身份（3–6 人日）

- **清理工具描述漂移。** 先查 `connect_app` 是否需要保留为旧显示别名，再停止为无处理器名称新发预授权。在 `shared/bot-tools.ts` 留平台无关的工具名与静默资格，在 `server/tools/index.ts` 注册处理器，通过集合一致性测试约束二者；客户端不应因此引入 Node 服务端依赖。保留 provider 的显式兼容规则，无法从宿主核实的能力显示为未知。验收覆盖每个新授权能匹配实际工具、撤销后 relay 拒绝调用、旧聊天依旧可读。[精确授权的 provider 条件](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/shared/bot-tools.ts#L28) · [实际执行边界](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/server/relay.ts#L170)
- **单独验证提案卡跨 provider 的显示。** 用 OMP 用户描述的同一笔 routine 提案，跟踪“存盘→工具返回→识别 proposalId→卡片显示→批准通知”。先评估已有 #24，优先补可复用的归一化或由持久 proposalId 恢复的路径。验收同时覆盖现有 provider，以及工具结果投影缺失但后端有 pending 记录的情况；用户只能确认一次。[当前卡片识别](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/client/chat/stream/rows.tsx#L81) · [上游修复提案](https://github.com/oliexe/paseo-bots/pull/24)
- **给新委派可选的稳定请求键。** 在 `server/tools/bots.ts` 把“请求方聊天、key、目标 Bot、请求摘要”关联到预留的目标 chatId；续聊关联稳定 messageId。宿主响应丢失时先查该身份。保留完成回传的现有收据与 `contactBots` 的确认策略，回执重放前重查当前归属和可见性。验收覆盖相同 key 重试后仅一个工作聊天、有意用新 key 再次委派成功，以及同 key 改内容被拒绝。旧工具调用仍可省略 key；只有提供稳定 key 的调用方才获得重试承诺。

**组织上的具体落点。** 新增文件应以实际出现的第二种职责命名，例如将结果卡投递从 scheduler 提为 `server/routine-result-delivery.ts`，将有第二个消费者的例程契约放入 `shared/routine-runs.ts`，从旧出口继续导出。其他 RPC 随各自功能修改时再按域移动。Paseo 已有 `shared/handoff.ts`、`shared/interaction.ts` 和 `server/tools/` 作先例。无需同时搬动所有组件、改名所有文件，或把已正常工作的 Markdown 记忆系统换成数据库。[现有分域契约](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/shared/handoff.ts#L1) · [交互卡契约](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/shared/interaction.ts#L1)

**已落地与验收证据（阶段 3）。** 工具描述漂移已收口：`shared/bot-tools.ts` 的 `BOT_TOOL_NAMES` 是唯一名称表（12 项，已无 `connect_app`），`tests/tools.test.ts` 的「keeps the advertised tool names and the registered handlers identical」强制它与 `server/tools/index.ts` 的处理器集合相等，「only sends grants to providers that take exact grants」保留 claude/codex/opencode 的显式兼容规则。提案卡恢复改为按持久 proposalId：「finds the proposal behind a finished propose_skill call」覆盖工具结果投影缺失、后端仍有 pending 记录的情形。委派身份：`ask_bot` 支持可选请求键，把「请求方聊天 + key + 目标 Bot + 请求摘要」关联到预留的 chatId，续聊使用稳定 messageId；`tests/ask-bot-retry.test.ts` 4 项（同 key 同消息复用首个工作聊天、同 key 改内容被拒、宿主不可读时返回 unknown 而不是再派发一次、keyed 续聊固定 messageId）。**未按建议改名**：结果卡投递仍留在 `server/scheduler.ts`，因为目前只有一个写者和一个消费者，拆成独立文件只增加跳转，等出现第二个消费者时再提。

### 阶段 4 · 让用户找到真正需要处理的事（首版 3–5 人日，按需求进入）

先做**当前安装内的只读待处理列表**，复用 pending permission、pending proposal、需要用户回答的 interaction 三种已有事实。每行显示 Bot、请求类型、时间与原聊天入口，以 `host + agentId + 类型 + 原请求ID` 定位；沿原有页面完成决定并移出列表。按现有 query/订阅更新，允许失联时标明数据时间。项目用户报告的关键问题是“要去哪里找、会不会漏掉”，只摆总数仍要逐个点开。[已有桶语义](https://github.com/oliexe/paseo-bots/blob/3a85a8d7f0340fff46376c6b202e818a33efb3f1/shared/sidebar.ts#L16) · [Paseo 用户现场](https://github.com/oliexe/paseo-bots/issues/17) · [Orca 多 Bot 用户现场](https://github.com/stablyai/orca/issues/48900)

先用两个 Bot 混合产生一条宿主 permission、一次 proposal 和一道 interaction，验证列表各出现一次、准确回到对应记录、另一个设备已回答时不再次执行。**需将回答的事项与普通未读消息分开**；routine 静默成功默认不打扰，失败或待批才提示。若公开 SDK 无法枚举某类 pending 或挂原生通知，首版注明覆盖范围，在插件内提供入口；系统级通知与跨安装聚合另立宿主需求。高频 webhook 的结果可先按 routine 折叠链接到各次执行，保留审计；只有用户明确要求同一上下文持续运行时，才引入复用执行 chat 的模式，并测 turn 标识、并发归属及取消语义。

**已落地与验收证据（阶段 4 首版）。** `shared/pending.ts` 做纯数据归一化（三类事实统一为 `botId/agentId/kind/requestId/title/createdAt`，按 `kind+requestId` 去重，时间新→旧、同类按宿主权限→提案→交互排序）；`server/pending.ts` 提供 `bots.pending.list` 的只读聚合，三类来源各自容错并以 `coverage` 披露读取失败，运行在其他 host、本机无法枚举的 Bot 计入 `remoteSkipped` 而不是静默丢弃；`client/PendingScreen.tsx` 只读展示，行点击回到原聊天由原卡片完成决定，不提供任何决策按钮。入口是侧栏底部 Inbox（`client/BotSidebar.tsx` Footer），桌面为右栏、手机为滑层。用例：`tests/pending.test.ts`（归一化/去重/排序/过滤）、`tests/pending-rpc.test.ts`（分页采集、单类失败时 coverage 部分为 false、已删除 Bot 的残留记录被排除）。**真实宿主实测（2026-12-01，本机 Paseo 0.18.2）**：`paseo plugin reload paseo-bots` 后宿主编译通过，daemon 日志列出已注册方法（含 `bots.pending.list`、`bots.fleet.plan`、`bots.fleet.apply`），插件状态 running、日志 `Plugin ready`；让真实 daemon 执行一次聚合，`coverage` 三项全 true、`remoteSkipped: 0`。首次真实运行暴露了一个缺陷：Bot 库已清空（`bots: 0`）时列表仍返回一条已删除 Bot 的旧提案（提案存全局 `proposals.json`，不随 Bot 删除清理）。修复为只保留当前库内 Bot 的记录，同一真实数据随后返回 0 条。**入口可见性（2026-12-02 修正）**：原先入口只是底部一个无文字的图标，tooltip 写的是「Pending」，实际很难被发现；现改为信封图标加可见文字「Inbox」，并用窗口截图确认可见。**真实 UI 逐项验收（2026-12-02，本机 Paseo 0.18.2）**：先让两个临时 Bot 各真实跑一轮——Drill A 用 `propose_skill` 产生一条待批技能提案（`weekly-digest`），Drill B 用 `show_card` 产生一张选择题卡（`Ship on Friday?`，选项 Yes / No）；真实 daemon 的 `bots.pending.list` 返回 `coverage` 三项全 true、`remoteSkipped: 0`、恰好两条记录，顺序为先提案后问题。随后通过辅助功能接口执行真实点击（不是脚本伪造数据）：点侧栏 Inbox → 列表显示 `2 items` 与 Proposal / Question 两个分组；点提案行 → 打开 Drill A 的原聊天并显示真实提案卡 → Dismiss → 回 Inbox 变为 `1 item`；点问题行 → 打开 Drill B 的原聊天 → 选择 Yes → Submit → Inbox 变为 `0 items` 并显示 `Nothing needs you right now`。**未覆盖**：宿主 permission 一类本次没有制造（需真实 agent 触发授权提示），仅由单元用例与 `coverage` 字段覆盖；宿主 permission 没有独立时间戳，`createdAt` 为 `null` 并排在末尾。组件渲染已补 `tests/pending-screen.test.tsx`（5 项：分组与点击回到原聊天、空态、coverage 缺失提示、远端跳过提示、刷新失败时保留上次列表）。

**Gate 与任务如何接入 PendingScreen。** 任务编排不另做一套待处理入口：`client/PendingScreen.tsx` 在原有 permission / proposal / interaction 三组之外增加只读的 Tasks 与 Gates 分组，数据来自一次 `bots.tasks.list`（同时返回 tasks 与 gates）；界面只取 `failed`、`blocked`、`waiting-gate` 的任务和 `pending` 的 Gate，行按 `host + agentId + 类型 + 请求ID`（Gate 用 `gateId`）定位，点击回到原聊天或发起派发的那条聊天完成回答。这里只负责“找到并跳转”，回答由卡片自动触发服务端 resolveGate，`bots.gates.resolve` 仅作手工兜底；已 `completed` 的任务默认不进列表，避免把审计记录混进待办。协调器判断“是否还有人要做决定”与界面读同一份状态，不靠聊天文本推断。首版不做批量批准、跨 Bot 汇总计数或系统通知，覆盖范围以 `coverage` 字段披露。

### 发布顺序与停止条件

**建议第一批只排阶段 0 和 1（估计 5–9 人日）。** 一次可控故障演练应能从 runId 找到执行状态、结果卡送达状态及下一步恢复动作。第二批评估已有用户能直接感知的切换和订阅；第三批对齐工具契约与委派重试。待决列表有两边用户的需求旁证，可等前三阶段提供稳定的状态源后再做。

所有写入改动先在旧版 `routines.json`、已裁剪历史、待交付记录和无新字段的插件设置上做兼容测试。上线时抽样检查重复启动数、待送条目年龄、终态后仍显示 running 的卡片数、切换首屏耗时及每次事件的目录请求数。任何重复执行、跨聊天显示或已确认决定被再次发送都应暂停该阶段扩量。旧二进制若会剥离未知字段，应先停接新工作、排空待送记录并备份，再降级。本文未实测迁移后的性能收益；上述数字均为测试结果、用户自报或排期估计，未将目标指标写作现状。

## 五、跨环境统一管理 Bot

### 5.1 总体架构与执行边界

**采用一个管理入口、一份可恢复的工作记录、多个分环境执行器。** 管理 Bot 部署在管理用 Paseo 实例中，供人查询“哪个项目出了问题、目前在哪个环境、下一步由谁处理”。后台协调器在聊天关闭后仍推进流程。开发、测试、生产可以分别有多台服务器，每台服务器可以运行多个 daemon；同一项目在不同环境中分别绑定 project 和 workspace。已有 CI/CD 接管构建与发布，已有监控接管采样；Paseo 提供目标机器上的工作空间、agent 和例程执行能力。[修复与发布流转图](incident-promotion.html)

一个典型部署如下。实例数量、项目与环境的分布均由清单决定。

```text
负责人 / 值班人员 ── 管理 Bot ── 协调器 ── 环境清单、事件记录、待发动作
监控 / 拨测 / CI 回调 ──────────┘    │
                                   ├── 开发执行器 → 指定 dev daemon → 修复 worktree → PR / CI 制品
                                   ├── 测试执行器 → 指定 test daemon → 沙箱验证 → 测试报告
                                   └── 生产执行器 → 指定 prod daemon → 只读观察 / 拨测
                                         └── 发布适配器 → 既有 CD → 灰度、观察、回滚
```

**与现版 paseo-bots 的接缝。** 插件的 `startChat` 明确限制从当前安装启动异宿主 Bot 聊天，记忆和本机 relay 也属于所在安装。因此跨机任务由协调器通过 CLI 适配器定向派发。远端 `paseo run` 启动的是指定工作区的 Paseo agent；需要本地插件 Bot 的技能、记忆或工具时，在目标实例安装并配置相应 Bot，再通过该安装支持的入口提交。开发会话的密钥和记忆不随工单传到生产。本机核对的 CLI 版本为 0.18.2，上一节分析的插件依赖 SDK 0.16.0；接入时按目标 daemon 实测能力。[插件宿主限制](../server/chats.ts) · [插件远程能力说明](../README.md) · [Paseo 跨机器编排](https://paseo.sh/docs/orchestration-workflows)

### 5.2 管理 Bot 的职责说明与环境背景

下面这段可作为管理 Bot 的常驻职责说明。部署时从经过版本管理的清单生成环境表，并附上清单版本。任务启动时另附该事件的生产版本、上下游依赖和当时的能力快照；环境表过期或主机身份变化时先重新解析绑定。

> 我负责维护项目在开发、测试、生产环境的资源索引，接收线上事件，记录影响面、负责人和当前阶段，按项目发布策略把工作交给有相应权限的执行器。我向每个执行者交付明确的输入、完成条件和证据存放位置；向值班人报告阻塞、执行结果与送达状态。我的上下文引用环境清单与脱敏证据，所有写操作由对应环境的执行器复核目标和权限。

| 环境 | 应写入职责说明的背景和依赖 | 可执行动作与晋级条件 |
|---|---|---|
| 开发 | 仓库与负责人、受支持分支、当前生产提交、上游 API/数据库契约、可写工作区、构建流水线 | 按事件开隔离 worktree，用脱敏样例复现，提交并推送受控分支或创建 PR。记录 commit SHA、CI 记录和候选制品摘要。 |
| 测试 | 目标测试实例、沙箱数据与测试账号、依赖服务版本、必测套件、报告位置、共享测试环境的占用者 | 部署指定摘要，运行回归、依赖契约和必要拨测。报告记录实际部署摘要、套件版本、结果和日志引用。失败回开发，环境故障进入等待。 |
| 生产 | 在线服务与区域、运行版本、SLO 与基线、发布窗口、维护冻结、值班人、受控 CD 入口、前一健康制品 | 观察与拨测使用只读身份。发布适配器凭通过的测试记录和项目已有发布策略晋级；支持自动晋级的项目自动执行，需要签核的项目等待相应记录。 |

**配置与真实状态分开。** 逻辑地址为 `环境 / projectKey / workspaceKey`。执行地址为 `serverId + projectId + workspaceId`，agent 与 schedule 的 ID 也和各自 serverId 成对保存。endpointRef 在运行时解析为 CLI 的 `--host` 连接目标；主机标签、注册记录 ID 和 serverId 各有用途。目录包含用途、仓库、目标机绝对路径、依赖项目、网络可达性、策略引用、工单和发布系统引用。引入多项目时校验依赖存在、依赖环以及兼容版本；上下游需要同时变更时建立同一发布批次，顺序执行或共同验证。示例中的 payments-api 通过 externalDependencies 引用已有上游，接入时替换为实际服务目录标识。[三环境清单样例](../skills/paseo-env-bootstrap/environment.example.yaml)

### 5.3 模块与状态所有者

以下为拟新增的模块边界。首版可将协调器、目录和 CLI 适配器放在管理主机的同一服务内。表中接口按职责划分，无需一开始部署多个微服务。

| 模块 | 拥有的状态及接口 | 与现有能力的分工 |
|---|---|---|
| 管理 Bot 与审批入口 | 查询事件、发起请求、展示当前阶段、缺失证据、允许的下一步；每次请求带稳定 ID | 对话和卡片复用现有 proposal/interaction。关闭聊天、重开或重复点击均回到同一工单。发布批准绑定具体候选摘要及策略版本。 |
| 环境目录与策略解析 | 版本化的期望清单；按逻辑键查询目标，维护已核实的资源绑定和发现时间 | 从各 daemon 只读盘点，区分未创建、失联、配置漂移。实际执行前再次核对 serverId、环境权限和目标目录。 |
| 事件协调器与持久存储 | incident、attempt、transition、待发动作、投递回执和证据引用。按事件串行推进；按项目＋环境锁定共享验证或发布槽位 | 首版可在单写者进程用 SQLite 事务同时写入状态变化和待发动作。聊天卡只是投影；多副本前须有共享事务存储与租约。 |
| Paseo CLI 执行适配器 | 将类型化动作映射成固定 CLI 子命令，解析 JSON；持有操作 ID、目标地址、返回的 workspace/agent/schedule ID | 可按环境使用独立服务身份或在环境侧部署领取任务的运行器。执行器用参数数组与允许的动作模板，重新检查权限；生产观察身份仅可读。 |
| 定时与运维目录 | 管理 jobKey、环境、执行者、时区、错过触发策略、并发上限、最近一次成功和下次运行 | 每个 job 选唯一触发源：daemon schedule、已有插件 routine、监控平台或 CI。集中管理期望配置和差异，各环境本地执行。 |
| 拨测与告警接入 | 接收探测状态、采样位置、时间窗、影响服务、发布版本与脱敏证据；映射到项目和 incident | 高频探测用监控平台或确定性脚本，agent 负责异常研判、日报和后续协作。控制面失联时，目标侧保留样本并走已有值班告警。 |
| CI/CD 与发布适配器 | 从可信 CI 获取 commit、制品摘要与测试报告；按发布请求 ID 查询 CD 的灰度、终态及回滚记录 | Git 承载提交，制品库承载交付物。发布由既有 CD 身份执行；agent 的完成消息触发核查，CI/CD 的实际记录决定晋级。 |

### 5.4 关键流程 A：生产发现问题到上线

| 阶段 | 触发、执行与交接材料 | 下一步与异常分支 |
|---|---|---|
| 发现与归并 | 生产探针连续越过项目阈值，或接收已有监控告警。按来源 deliveryId 去重，按项目、区域、症状和时间窗合并同一事件；记录首次/最近观测、当前生产 SHA/摘要及影响。 | 依赖服务同时告警时关联主事件；无法归属则分派值班人。短暂抖动经恢复窗口确认后结案，保留记录。 |
| 开发与提交 | 用 incidentId 创建开发 attempt。基于受影响生产版本或项目指定维护分支创建独立 worktree，交付脱敏输入与复现判据。开发 agent 提交修复和回归用例，按项目规则推送 PR。 | CI 成功构建后，协调器绑定 commit、PR 和不可变制品摘要。共享分支前进、合并或重建使摘要变化时，按新候选重新验证。 |
| 测试验证 | 测试实例领取候选摘要，确认沙箱依赖版本，部署并运行回归、契约测试和原告警对应的拨测。报告附运行 ID、环境和实际部署摘要。 | 产品断言失败，带失败证据回开发并开启新 attempt；测试环境失联或依赖不可用，挂起并释放或续租测试槽。过时报告不能覆盖新 attempt。 |
| 晋级与上线 | 校验测试摘要等于候选摘要、变更依赖满足、生产基线未被其他发布替换、处在允许窗口且策略要求的审核已满足。按“项目＋环境”串行向 CD 提交一次发布。 | 返回 deploymentId 后观察灰度。生产冻结则排队；调用超时先按请求 ID 查询 CD。无法确认是否已受理时记录 unknown，交接值班人核实。 |
| 观察与结案 | 在配置的观察窗内对照发布前基线及用户路径拨测。记录实际线上摘要、可用率、延迟与错误率，回写事件和聊天。 | 连续健康且达到晋级策略才关闭。指标恶化按预案停止扩大流量或回滚至前一健康摘要，重新拨测；不可逆迁移或回滚失败则停止自动变更并升级值班。 |

**贯穿例子。** 假设 checkout 的支付回调超时。管理 Bot 给开发者的是“生产摘要 A、脱敏请求、上游 payments-api 版本和超时判据”；给测试者的是“候选摘要 B、该路径的回归用例和测试账号”；给发布者的是“同一 B 的通过报告、当前在线 A 和回滚目标 A”。若 B 的灰度拨测仍超时，事件保持打开，记录这一次 deploymentId 与回滚后的实测。即使聊天里已有“修复完成”，值班人也能看到真实服务状态。

**重启与重复回调。** 每个副作用以 `incidentId / attempt / stage / action` 为稳定键并保存请求摘要；同键内容冲突直接进入核对。先在事务里写待发动作，再派发，再以版本条件写回结果。发现孤立 worktree、agent 或发布请求时，按稳定标签或外部请求 ID 回读。CLI 的 `run --no-wait` 返回仅代表已启动；响应遗失且查不到唯一记录时保留 unknown。重启后先恢复未结案工单和未确认待发动作，再消费新告警。

### 5.5 关键流程 B：定时任务、运维与持续拨测

1. **编排计划。** 每个 job 在配置中声明 project、环境、调度源、时区、cron、owner、超时、重叠处理与预期输出。统一视图汇总暂停、下一次计划、最近成功和积压。修改 cadence 用已有 scheduleId 原地更新；外部监控拥有的探针保持单一触发源。Paseo 的新 agent schedule 每次创建运行 workspace，项目要明确运行结束后的归档策略。[Paseo 定时任务](https://paseo.sh/docs/schedules)
2. **执行运维。** 例行巡检可在目标 daemon 使用 `schedule create`。结构化运维动作（如测试环境重启已列名的服务）由执行器调用工作区内已登记的 script，事前核对环境、维护窗口、动作允许列表与期望版本，事后核对实际健康。失败按重试预算退避；未知结果先查实际状态。超预算生成 incident，不无限重启。
3. **判断在线状态。** 关键链路从服务内和用户侧分别采样；阈值、连续失败次数、恢复窗口和维护静默均随项目配置。采集器失联记作“无数据”，另发采集链路告警；外部探针能报错而内部正常时，在工单保留两个观测点。定时任务连续漏跑也可作为事件源。以 `jobKey + 计划触发时刻` 关联实际执行，区分业务健康、探针健康与管理服务健康。

### 5.6 关键流程 C：用同一份 skill 批量建环境

交付物为 [paseo-env-bootstrap](../skills/paseo-env-bootstrap/SKILL.md) 及[清单示例](../skills/paseo-env-bootstrap/environment.example.yaml)。在有 CLI 访问权的管理用工作区启用该 skill；通过插件从仓库导入时选择整个 skill 目录，以带上示例。调用示例：“使用 paseo-env-bootstrap，根据 checkout 清单为 dev、test 生成 plan；对已授权的 dev 差异执行 apply，再报告哪些资源仍有漂移。”

| 动作 | 本机 CLI 0.18.2 已核对的命令形式 | 运行时校验 |
|---|---|---|
| 确认目标与盘点 | `paseo --host "$endpoint" status --json`；其后使用同一目标的 `project ls`、`workspace ls --background`、`schedule ls` | 按资源 ID 和目标端路径核对，纳入隐藏 workspace；失联保留最近结果并标注时间。 |
| 创建项目与隔离区 | `project create "$rootPath"`；`workspace create --project "$projectId" --path "$rootPath" --isolation worktree --mode branch-off --new-branch "$branch" --base "$baseRef"` | 以上均在显式 --host 下执行。目标无源码时，可在宿主支持且清单授权时 clone 已知仓库。回读实际 ID，避免 clone 后再建重复 workspace。 |
| 派发与核对 | `run --workspace "$workspaceId" --provider "$provider" --label "incident=$incidentId" --no-wait "$task"`；`inspect "$agentId"`、`logs "$agentId"` | 始终绑定同一 serverId。用 CI、测试报告、拨测或发布回执核对完成条件。 |
| 脚本与计划 | `script ls --workspace "$workspaceId"`、`script start "$name" --workspace "$workspaceId"`；`schedule create`、`schedule inspect`、`schedule update`、`schedule pause`、`schedule resume`、`schedule logs` | 跨机定时任务显式提供目标端 cwd 与时区；新建 schedule 可开始触发。要求先禁用的任务应留在草案，待启用策略满足再创建。 |

以上是 CLI 子命令示意。可执行工作流、完整参数与冲突处理见 skill。预期每次运行均先盘点、计算 create/update/reuse/conflict，再逐项提交并落下回执；断点恢复后重新计算，验收条件是对相同清单再跑一次 plan，创建和更新均为零。Paseo daemon 的开通、网络连通与运行身份由现有基础设施提供。[官方 CLI 参考](https://paseo.sh/docs/cli) · [远程连接前提](https://paseo.sh/docs/connectivity)

**已落地与验收证据（阶段 5 首版）。** 契约层：`shared/fleet.ts`（清单 schema、`parseManifest`/`validateManifest`、逻辑地址 `project/environment/server/key`、`dependencyOrder` 依赖排序与环检测、`fingerprint` 漂移比对）、`shared/fleet-yaml.ts`（自带 YAML 子集解析，不引第三方依赖）、`shared/jobs.ts`（job 目录、`durationMs` 只认文档形式、漏跑/从未运行/不可核实三分、`alertForJobFinding` 与 `alertForProbe` 归一，采集器无数据单独成事件而不算服务故障）、`shared/incident.ts`（阶段状态机、attempt、candidate、证据与探针样本）。执行层：`server/fleet/bootstrap.ts` 的 plan/apply 只建缺失项、serverId 不符拒写、cadence 漂移原地更新、断点后重算收敛；`server/fleet/cli.ts` 用参数数组调用 `paseo`（不做 shell 拼接），`endpointRef` 在运行时映射为 `--host`；`server/fleet/coordinator.ts`（704 行）负责事件合并去重、状态机守卫、待发动作 outbox 与 unknown 对账、失败回滚与持续失败阻断、重启后接续；`server/fleet/state.ts` 与 `coordinator-store.ts` 是单写者存储；`server/fleet/simulated.ts` 是 CI/CD/拨测的确定性替身，协调器自身从不下「构建通过」或「发布成功」的判断。RPC 为 `bots.fleet.plan` 与 `bots.fleet.apply`：清单只描述期望，endpoints 随请求传入，凭据不进清单与回执，`apply` 需要调用方显式确认。用例：`tests/fleet-manifest.test.ts` 4 项、`tests/fleet-bootstrap.test.ts` 3 项（只建缺失、serverId 不符拒写、cadence 漂移更新）、`tests/fleet-coordinator.test.ts` 7 项、`tests/fleet-drill.test.ts` 4 项（一条告警走完开发→发布→回滚→复测结案、重启不二次发版、测试未过不发布、发布系统拒绝则阻断）、`tests/fleet-jobs.test.ts` 8 项；`skills/paseo-env-bootstrap/` 的两份示例清单与 job 目录由 `tests/fleet-manifest.test.ts` 直接解析校验。**真实隔离演练（2026-12-02）**：在本机起一个独立 daemon（独立 `PASEO_HOME`、`127.0.0.1:6777`、自己的 serverId），用临时清单真实执行 plan → apply → 再 plan：首次为 `create 3`（project / workspace / schedule），apply 全部成功，第二次 plan 为 `create 0 / update 0 / reuse 3`，并用 CLI 回读确认项目路径与 schedule 名称。演练当场暴露一个缺陷：回执里的 `fingerprint` 原先保存 desired 结构的完整 JSON，schedule 的 prompt 一长就超过 `FleetBindingSchema` 的 128 字符上限，apply 写入后读取回执即抛错、此后 plan/apply 全部不可用（首个 apply 成功、第二次失败，正好是验收要防的情形）。已改为定长 64 位摘要（`fp:` 前缀），并补回归 `tests/fleet-bootstrap.test.ts`「keeps the receipts readable when a schedule's prompt is long」（未修复时该用例失败，已实测）。**仍未覆盖**：未接真实 CI/CD、监控与远端 host；未在用户主 daemon 的业务资源上执行 `apply`（需另行授权）；协调器是单写者，多副本需要共享事务存储与租约。

### 5.7 与原路线图的衔接

| 交付批次 | 范围与关键依赖 | 放行演练 |
|---|---|---|
| A · 单项目三环境盘点 | 与原阶段 0 并行。选一个项目、一台管理实例和三个环境绑定。用 skill 产出 plan、回执与 Bot 职责说明；生产先接只读探测。 | 两个 daemon 有同名 workspace 时选对目标；一台离线不会误建；同一清单二次执行收敛。 |
| B · 开发到测试闭环 | 复用原阶段 1 的持久待发与终态补送思路。新增工作记录、CLI 派发和 CI 证据适配，将测试失败接回开发。 | 重复告警产生一个事件；协调器重启可接续；两次开发产生不同摘要时仅最新合格候选可晋级。 |
| C · 生产灰度与回滚 | 接入真实项目的发布系统、窗口、灰度观测和回滚动作。演练通过后，才为已授权的项目开放自动上线。 | 测试不通过或摘要不符时生产发布调用数为零；发布响应遗失不会重复发版；灰度劣化后有回滚记录及复测证据。 |
| D · 多项目推广 | 用相同清单和 skill 接第二个项目、第二台同环境 daemon，纳入依赖排序、作业对账与值班视图。 | 共享测试槽有互斥，上游未满足时下游等待；管理实例重启期间探测仍可告警，恢复后事件可追溯。 |

本节交付设计、流转图和可复用的指令型 skill。示例名称、路径、provider 和时区用于演示；实际主机清单、依赖版本、CI/CD 接口、可自动发布的项目范围及 SLO 阈值仍需由部署方提供。本次验证覆盖本地 CLI 帮助、文档与示例的一致性，未连接目标环境或执行部署。

### 全量验证记录（2026-12-01）

- 类型检查：`./node_modules/.bin/tsc --noEmit`，0 错误。
- 全量测试：`./node_modules/.bin/vitest run --no-file-parallelism`，67 个文件 / 712 个用例全过（约 16 秒）。默认并行模式在本机 Paseo 应用与 daemon 同时运行时偶有 1–4 项时序抖动（`tests/storage-safety.test.ts` 的 sandbox broker socket、`tests/scheduler.test.ts`、`tests/proposal-decisions.test.ts`），每项单跑均通过，与实现无关。
- 真实宿主：`paseo plugin reload paseo-bots` 后插件状态 running、日志 `Plugin ready`，daemon 日志列出 `bots.pending.list`、`bots.fleet.plan`、`bots.fleet.apply`；用真实数据执行一次 `bots.pending.list`，`coverage` 三项全 true、`remoteSkipped: 0`。
- 真实隔离演练（2026-12-02）：独立 daemon（`PASEO_HOME=/tmp/paseo-fleet-drill`，127.0.0.1:6777）上执行 `plan → apply → plan`，`create 3` 全部成功，第二次 plan 为 `create 0 / update 0 / reuse 3`；由此发现并修复回执 `fingerprint` 超过 128 字符导致回执无法读回的缺陷。
- 仍未做的真实环境项：跨网络远端 host 的尾页 p50/p95（本机无已连接 host，无法伪造）、在用户主 daemon 的业务资源上执行 `bots.fleet.apply`（需另行授权）。侧栏 Inbox 入口现在显示信封图标加可见文字「Inbox」，并已用真实点击走完「2 items → 提案 Dismiss → 1 item → 问题 Yes/Submit → 0 items 空态」全流程。
