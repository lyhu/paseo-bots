# 跨机项目负责人 Bot · 合并与独立验收交接

2026-12-21，仓库 `/Users/lyhu/project/paseo-bots`，本地分支 `main`。

**本次交付已合入本地 main，自动化回归通过，真实环境验收仍待完成。** 本文是实施方记录。评审者请自行核实需求、代码、测试和原始日志，并报告反例。

## 1. 先固定审查范围

| 锚点 | 含义 |
| --- | --- |
| `9bdb9a8` | 合并前本地 main，已含面板调宽功能 |
| `f76a5f7` | Paseo SDK 升级到 0.22.1，适配可空 project 等接口 |
| `3da5330` | 跨机项目关联、派发、活动记忆和角色模板 |
| `2d6d9a6` | 第一版 E2E 后的修订、指南和 ADR |
| `18d623c` | 早期交接的交付版本，含原始需求 |
| `70f4ec91c4f3eadea947e79c0a7beb4246707a8f` | 本轮 QA 修订与测试提交，合并后测试所用的代码版本 |

本轮修订先在功能分支完成，提交为 `70f4ec9` 后以 fast-forward 方式合入本地 `main`，无冲突；功能分支随后已删除，本地现只有 `main`（第二轮验收修订另在 `fix/projects-qa-r2`，见第 6 节）。请用下方提交号而不是分支名核对范围。交接文档随后单独提交。未合入上游远端分支或工具快照，未推送、发布或部署。请从本机工作区评审。

| 应查范围 | 预期差异 |
| --- | --- |
| `9bdb9a8..18d623c` | 旧交付，4 个提交，41 个文件 |
| `18d623c..70f4ec9` | 本轮修订，33 个文件，新增 1,344 行、删除 537 行 |
| `9bdb9a8..70f4ec9` | 完整功能，5 个提交，53 个文件，新增 4,818 行、删除 102 行 |
| `70f4ec9..main` | 本次交接时只有本文。若之后有其他差异，请独立列出 |

**操作边界**　只读质检。不要接触、探测、重启或重载 6767 的正式 daemon，不改 `~/.paseo/config.json`、Paseo 源码或全局 Git 配置，不推送，不修代码。下方测试不需要启动 daemon。确需启动测试实例时只能用 `/Users/lyhu/project/paseo-space/bots-v1/spike/bin/px`，先确认独立测试地址及数据目录。该包装器会移除 `PASEO_HOME`，不能仅靠此环境变量隔离实例。隔离条件不满足时跳过实机测试并注明原因。

## 2. 需求、修订及复查入口

先读 [ADR 原始需求附录](adr/0001-project-links-and-remote-dispatch.md#appendix-original-requirements-verbatim-chinese) 第 42 行起、[新用户指南](projects-guide.zh-CN.md)，再读本机旧交接 `/Users/lyhu/project/paseo-space/bots-v1/交接文档-质检用.md` 的 第 1.2、8 和 9 节。旧交接中的代码统计和测试结果仅适用于 `18d623c`。下表行号以 `70f4ec9` 为准，文件路径相对仓库根目录。

| 原始需求 | 曾发现的问题和本次做法 | 代码与验证入口 |
| --- | --- | --- |
| 1. 同时支持多种负责人 | 提案附加指令会覆盖角色规则。四种项目模板新建时保留常驻规则，明确显示隐含授权。已有 Bot 不自动迁移 | `shared/templates.ts`、`shared/changes.ts:464,771`、`tests/projects-panel.test.ts:10–29` |
| 2. 一个项目分布多节点 | `pre-prod` 可能误判为生产，重名可派错主机或工作区。修正环境识别，完整分页后按 ID 消歧，重复名称拒绝选择 | `shared/projects.ts:207`、`server/remote/discovery.ts:29`、`server/remote/dispatch.ts:42`、`tests/projects-sync.test.ts:161` |
| 3. 自动发现并关联 | 同名目录可能批量误绑，普通 Bot 可重新授予权限。弱匹配要求明确 refs，存储层检查增权，普通 Bot 不能解除受限关联。创建提案仍需用户保存 | `server/tools/projects.ts:119`、`server/remote/stores.ts:69`、`tests/projects.test.ts:524–567`、`tests/projects-sync.test.ts:75` |
| 4. 远程执行和进度 | 未知 ID 时曾假报停止，其他对话查询可能吞掉原报告。现在拒绝未确认的停止，按派发标签恢复 ID，报告回原对话，显式 provider 不可用时失败 | `server/remote/dispatch.ts:130,250,280`、`server/remote/watcher.ts:153,221`、`tests/projects.test.ts:379–459,568–636` |
| 5. 跨对话记忆 | 同名文件可能被覆盖，生成内容随导出外泄。校验生成文件内容，保护用户文件，过滤生成记忆和项目日志。提示词区分指令与引用数据 | `server/memory.ts:92`、`server/remote/memory.ts:58,138,147`、`server/share.ts:68`、`tests/projects-memory.test.ts:37–127` |
| 6. 人工操作入记忆 | 快速完成的旧对话或第二页 Agent 可能漏记，其他 Bot 的派发可能被当成人工操作。比较最后用户消息时间，完整扫描，排除 Bot 和初始化 Agent | `server/remote/observer.ts:32`、`tests/projects-sync.test.ts:53,64,128,161` |
| 7. 构建器建项目、工作区和 Agent | 无法为其他 Bot 创建工作区，安装目录指令不明确。支持指定 Bot 并检查 manage，初始化使用绝对路径，成功后再次打开并关联 | `server/tools/projects.ts:343,411`、`tests/projects.test.ts:637–673` |
| 8. Bot 间问询及运维采集 | 沿用 ask_bot 和 Completion update。模板要求先看记忆，信息不足再采集。已补齐机群和集群运维操作说明，两条路径仍需真实模型验证 | `server/tools/bots.ts:122`、`server/handoff-notifications.ts:101`、`shared/templates.ts`、指南第 90 行起 |

### 还需审查的跨模块行为

- **面板和权限。** `client/panel/ProjectsSection.tsx`、`server/registration/projects.ts`、`shared/rpc/projects.ts`。编辑只提交发生变化的字段及其原值，服务端拒绝冲突。面板不再强制解绑，保留活跃任务和投递失败详情，查询失败可重试。新 RPC 需要匹配版本的客户端和服务端。复核工具入口与面板入口的权限区别。
- **容量和投递。** `server/remote/stores.ts:161`、`server/remote/states.ts:143`、`server/document-store.ts`。旧账本超过 8 MiB 会无法读取。现在以 8 MiB、2,000 条、30 天为历史清理目标，保留活跃任务和未投递记录，账本读写硬上限 64 MiB。活动和关联文件超限时保留原件。复核达到硬上限、磁盘写失败、重启重放、并发重试时的状态与副作用。第 31 条报告和第 41 条任务的回归见 `tests/projects.test.ts:276,514`。
- **生命周期。** `server/remote/index.ts:128,143,200`。有效配置删除最后一个 Bot 时清理关联和巡检状态，无法读取配置时不清理。关联成功但写活动日志失败会提示部分成功。解绑最后一项后移除校验通过的生成文件。复核巡检与解绑并发、失联和配置切换。
- **隐私。** 默认生成 `memory/projects.md`，被占用时改用 `memory/projects.generated.md`，都被占用则跳过。旧文件和手改文件保留。常见凭据脱敏和提示词区隔不能保证识别所有敏感信息或阻断所有提示注入。远端执行仍收到原始任务，普通记忆和对话摘要可能携带项目内容。节点实际权限由 Paseo 和系统账号控制。

## 3. 合并后实测与复现

本机 Node v24.22.1，npm 11.19.1，Vitest 4.1.12。`package.json` 提供 `npm run typecheck` 和 `npm test`。现有 node_modules 带 Linux 原生绑定，本机测试进程临时引用已有的同版本 Darwin ARM64 绑定，没有更改依赖或全局配置。其他环境若依赖匹配，跳过 export 一行。

```bash
cd /Users/lyhu/project/paseo-bots
git status --short --branch
git log --oneline --reverse 9bdb9a8..main
git merge-base --is-ancestor 70f4ec9 main && echo merged
git diff --stat 9bdb9a8..70f4ec9
git diff --check 9bdb9a8..main
git diff 9bdb9a8..70f4ec9
git diff 18d623c..70f4ec9
export NAPI_RS_NATIVE_LIBRARY_PATH="$PWD/../tom-product/web/node_modules/.pnpm/@rolldown+binding-darwin-arm64@1.2.19/node_modules/@rolldown/binding-darwin-arm64"
npm run typecheck
npm test
npx vitest run tests/projects* tests/chat-placement.test.ts --reporter=verbose
```

| 本轮实际执行 | 合并后结果 |
| --- | --- |
| `git diff --check 9bdb9a8..70f4ec9` | 无输出，退出码 0 |
| `npm run typecheck` | `tsc --noEmit` 无诊断 |
| `npm test` | 95 个文件，995 项全部通过，耗时 2.74 秒。旧交接为 91 个文件、949 项 |
| 专项复跑 | 6 个文件，66 项全部通过。该批用例已含在全量结果内 |

专项组成如下，均位于 `tests/`。

| 文件 | 通过数 | 验证方式 |
| --- | ---: | --- |
| `projects.test.ts` | 30 | 状态规则、模拟多主机、工具调用与报告 |
| `projects-memory.test.ts` | 9 | 临时目录真实文件读写、导出、日志及提示词 |
| `projects-panel.test.ts` | 9 | 提案和 RPC 处理函数 |
| `projects-panel-ui.test.tsx` | 4 | React 测试渲染器，模拟原生控件和服务，出现 react-test-renderer 弃用警告 |
| `projects-sync.test.ts` | 11 | 分页、巡检、配置变更、旧记录、超限和部分成功 |
| `chat-placement.test.ts` | 3 | 背景工作区和 projectId 为空时的处理 |

修订阶段先复现再修复的例子包括未知派发误报停止、旧对话快速结束漏记、跨页重名、超限账本、待发报告被淘汰及活跃任务从列表消失。本表为本次终端输出摘要。完整旧 E2E 日志位于下一节，未在本次合并后重跑。

## 4. 历史 E2E 证据的适用范围

本机目录 `/Users/lyhu/project/paseo-space/bots-v1/e2e-v1/` 下的证据早于本轮修订，不可作为合并版本的实机结果。

- `E2E-结果.md` 与 `logs/vitest-final.log` 记录一个驱动用例执行通过。对照 `driver.test.ts:211–215` 和 `logs/driver-transcript.md:122,157–158`，其中 “12 passed” 由 echo 打印，只能证明这段文本得到回传。
- `logs/driver-transcript.md:300–345,436–449,493–495` 可核对脚本化的 ask_bot、Completion update 和采集输出。多节点返回相同的 agy-docker 主机名。不能据此证明独立物理机网络、模型自主选择工具或“已知时不派发”。
- `logs/mock-a.ndjson`、`mock-b.ndjson`、`mock-c.ndjson` 为累积日志，请按时间、派发 ID 和 Agent ID 交叉核对。驱动第 49、64、283–284 行会写日志和 Bot 配置。不要在只读审查中直接运行原驱动或覆盖历史证据。

## 5. 建议独立验收的重点

1. **路由与副作用。** 在隔离测试中让两个节点、两个工作区同名，分别包含 dev、pre-prod 和 prod。模糊请求应失败且远端创建次数为 0。再用精确 ID 派发，核对唯一目标、实际目录和真实命令退出码。
2. **生命周期与投递。** 覆盖创建已成功但本地落盘失败、未知结果下停止、断线恢复、重启、重复请求、审批与拒绝、跨对话查询。核对派发 ID、远端 Agent 数、原对话报告数以及归档后的可见性。
3. **记忆和并发。** 用普通同名文件、旧生成文件、手改副本各试一次。跨对话读取项目及工作区用途，模拟面板和 Bot 同时修改，最后解绑并导出。对比文件内容及包内数据。轮询约 60 秒，短时间内多轮可能合并，巡检前已归档的 Agent 可能漏记。
4. **真实模型及 UI。** 如果另获实机测试授权，按指南用纯自然语言创建负责人，不注入 CALL 或预设结果。分别验证项目负责人、机群运维、集群运维，检查已有答案时没有新派发，缺信息时在正确节点现场采集。另查实际 UI 长文本、错误、权限卡片和远程审批。没有运行的场景一律注明未验证。

请按 8 条需求分别报告实现、实测证据与缺口。问题按阻断、重要、一般、建议分级，写清文件行号、可复现步骤、预期与实际、影响及修复建议。最后给出通过、有条件通过或不通过的独立结论。

## 6. 第二轮验收修订（分支 `fix/projects-qa-r2`）

独立验收给出“有条件通过”后，在 `fix/projects-qa-r2`（起点 `main@f603ce4`）上修订，已以 fast-forward 合入本地 `main`（`f603ce4..c51a494`），未推送。

| 提交 | 内容 |
| --- | --- |
| `c3c4f05` | 同标题第二次审批、追加消息后同样的失败都会再报告（报告 ID 含 followUps 与审批请求 ID）；未确认创建有 10 分钟宽限，创建中不判丢失，丢失后出现会补发更正；唤醒已结束 Agent 计入并发上限；stop 撤回排队追加消息；固定 provider 不可用报 `NO_PROVIDER`，不提供的模型忽略并说明；未知主机报 `NO_HOST`；普通 Bot 不能调高上限或替换已设 provider/model；他人已负责的副本只得只读；bootstrap 重试换新请求键；面板新增上限、provider、model 字段，面板 RPC 仅限本机 Bot |
| `efc67bc` | 构建器用 `host` 派发时，`workspace` 可写目录名或项目名（项目名只匹配主检出）；找不到时列出该主机的工作区 |
| `7fa0749` | `create_workspace` 遇到已有工作区的分支时直接返回该工作区；Paseo 因分支已存在改用 `-1` 名称时如实说明 |

**自动化。** `npm run typecheck` 退出码 0；`npm test` 95 个文件、1013 个用例全部通过。新增回归集中在 `tests/projects.test.ts` 的 `acceptance review regressions` 及 `tests/projects-panel*.test.ts(x)`。

**实机 E2E（第二轮）。** 三个隔离 daemon：A `127.0.0.1:6811`（控制端，装插件）、B `6812`（dev-node）、C `6813`（prod-node），全程未接触 6767。驱动与证据在 `/Users/lyhu/project/paseo-space/bots-v1/e2e-v2/`，最终一次完整运行为 `logs/final-run4-{transcript.md,checks.ndjson,vitest-run.log}`：50 项脚本断言通过。部分检查只匹配文本或汇总计数，不能单独证明执行地点、测试成功、审批对应关系、两节点独立采集或停止后队列清空。第三轮证据见下。

- 远端执行 Agent 与“有人直接在节点开的 Agent”使用真实模型 `antigravity/gemini-4-neon`，测试输出、主机信息、git remote 均为真实命令结果。
- Bot 本身用确定性 mock ACP（消息中的 `CALL bots <tool> <json>` 调真实插件工具）。原因：本机 antigravity provider 不向 Agent 暴露任何 MCP 工具（`server bots is not allowed in this context`，见 `logs/agy-mcp-blocked.txt`），属 provider 访问策略，未绕过。因此“Bot 用自然语言自主选择工具”“运维 Bot 已知时直接回答”仍未用真实模型验证，需在支持 MCP 的 provider 上补测。
- 三个节点在同一台机器上，主机名相同（agy-docker），不能证明真实跨网络部署；真实 UI 未在浏览器中验证，依赖渲染测试。

## 7. 第三轮修订与验收（2026-12-21）

基于 9802e9a 的工作树，见[修订计划](superpowers/plans/2026-12-21-projects-qa-r3.md)。同第 3 节执行类型检查和全量测试，95 个文件、1045 个用例通过。新增用例主要验证权限、并发、状态不确定、节点路由、工作区和模型选择。受控竞态和时间推进以单元测试为准。

本机证据目录为 /Users/lyhu/project/paseo-space/bots-v1/e2e-v3/。分阶段重载本地插件，A/B/C 分别监听回环地址 16811/16812/16813。real.mjs 使用独立的 Paseo 0.22.1、Codex gpt-6.2-sol 和测试 Git 仓库。用户提供自然语言、确认提案和审批工具。logs/actions.ndjson 保存操作，logs/ 下以会话 UUID 开头的 JSON 保存时间线。在证据目录运行 python3 verify.py 可离线复查关键断言。不要将含会话内容的原始日志公开。

| 原始需求 | 实现和现场证据（会话前缀） | 边界 |
|---|---|---|
| 1 多负责人 | 构建器 08077 提案创建 Shop Lead、Fleet Ops、Cluster Ops | 需用户批准 |
| 2 多副本 | 按 Git remote 分组，项目账本中 shop 三副本和 ops 三关联 | 同机独立目录和节点 |
| 3 发现与关联 | 08077 自主发现和关联，创建后经追问继续 | 未证明单轮无人干预完成 |
| 4 远端执行 | c7c6 → f1e69 在开发目录跑测试，退出 0、通过 2 项。7c39 → 0820 断言失败，退出 1 并回传 ERR_ASSERTION | done 只表示轮次结束 |
| 5 记忆 | 项目和工作区笔记，新会话 7c2d 无工具复述标记和测试命令 | 未做长期保留测试 |
| 6 直接操作 | 在 B 通过 SDK 创建 qa-direct 和 f669，核对活动账本和每日日志 | 未用宿主 UI 手动创建 |
| 7 构建器 | 08077 打开已有目录、两次 qa-reuse 返回同一 ID、按 shop 目录派到生产副本 a90e | 空目录克隆失败和并发建分支由自动化覆盖 |
| 8 跨 Bot | cd99 → f04e 查询管理节点，eee1、c6e4 各取本地标记、时间和磁盘用量，32870 无工具复述并回传 cc809 | 管理节点为测试目录，未连接真实集群 |

停止验证见 logs/stop-r3.log，真实节点同键两次追加仅排队一条，停止后队列为空、远端 idle。恢复验证用独立账本模拟缺失 Agent ID，按真实节点标签找回 f1e69，核对 lost、更正和 done。两项直接调用派发模块，未模拟真实网络分区。

浏览器证据位于 browser/run-TunIhM/。Chrome 渲染真实面板组件，检查 390 和 800 宽度、无效输入拦截、合法值写入及重开。宿主容器为模拟，未验证完整应用的插件加载、登录和真实 RPC。driver.test.ts 是另备的 Linux 隔离脚本，本机未跑该脚本。

**实测中发现并复测的差异**

1. 0da274ad 自行关闭通知，审批后未自动取回结果。工具说明已建议现场采集使用异步通知。03439983 打开了通知，但生产 Agent 2610 错把来源主机当成执行环境，负责人如实报告缺项。
2. 普通任务提示补充目标节点和当前工作区。重载后 bfebc423 自主使用 wait=false、notify=true，b942df23 派发 e1d38315 和 7d3d7c68，批准后在两个目录分别执行 cat 和 date。负责人自动汇总 dev-8C476CEE（21:17:33 CST）和 prod-F1ABBFE8（21:17:39 CST）。此次 Fleet Ops 的任务正文也强调直接执行，不能把成功完全归因于提示改动。
3. logs/restart-b.log 记录同一 serverId 在线、离线、重新在线。B 重启后已完成的 Agent 也会显示 closed。此前断言模拟丢失后一定找回 done 在重启后失败。真实账本仍为 done，独立丢失账本仅能确认 interrupted。最后修订中断提示，分别保留重启前后两种断言。该提示用新源码直连重启后的节点验证，未重跑全部模型场景。

**发布判断** 本机限定试用通过。规模化上线前需在独立机器上验证真实网络中断、重连、权限和长任务恢复，并在完整宿主 UI 验证插件加载、关联、审批及重开。目标 provider 需实测开放所用 MCP 工具。记录的模型行为不保证其他模型或每一轮都选择相同工具。

## 8. 完整浏览器宿主补验（2026-12-21）

本节更新第 7 节的 UI 结论。完整 Web 宿主的本地项目流程通过。使用本机 Paseo 0.22.1 发行包内的 app-dist，浏览器从本地文件加载发行版静态资源，使用独立浏览器上下文和宿主的初始连接提示。仅放行三个回环测试端口，实际浏览器连接控制端 16811，控制端连接另外两台节点。插件授权、真实 RPC、模型调用和两级审批均走宿主。未覆盖公网资源加载、首次账号登录、原生客户端或真实异机。

证据在 /Users/lyhu/project/paseo-space/bots-v1/e2e-v3/host-ui/。系统 Chrome 中创建项目负责人后会话中断，改用 Playwright Chromium 重新授权并继续。run-5chYeM 记录创建后的空项目面板，run-8jGWra 记录主流程，run-nQx2d2 记录新会话重开验证。浏览器操作记录包括探索时的定位失败。无需起实例即可在该目录运行 python3 verify.py 复核已保存的时间线、面板文本和账本。上轮脚本改为核对原有六条关联 ID，新增 UI 测试 Bot 的三条关联单独校验。

| 检查 | 证据和结果 |
|---|---|
| 授权、发现、配置 | 01、03–10。shop 三副本，阻止空值、0、1.5、abc、9。保存并发 2、限制创建工作区、笔记与模型。26、31–34 核对刷新和窄屏保存读回 |
| UI-531 | 13–25。聊天中展开派发参数并仅允许一次，活跃时禁止解绑。开发目录实际执行 cat ./node.txt 和 git branch --show-current，均退出 0。回传标记 dev-F653089F 和分支 main，刷新后保留 |
| 面板来源修复 | 原先面板关联和解绑被写成 Bot 发起。现在新记录区分 panel、bot、direct，旧记录保留原样。28–29 验证取消解绑、确认解绑和重新关联，并核对活动与每日日志 |
| 详情修复 | 原先仅显示 Agent ID 和审批标题。27、34 和 38 核对新增的派发 ID 与请求 ID。没有请求 ID 时不显示空标记 |
| UI-532 | 35–46。重载修订版后再派新 Agent。比对面板和实际待批请求，在第二个宿主标签页通过 dev-node 的 main 工作区批准一次 inspect_workspace。实际只调用一次，工作区 wks_97eecaa80e8f3806，负责人自动回传 ID 和目录。刷新后仍可见 |

最终自动化结果为类型检查通过、95 个文件 1048 个用例通过、git diff --check 通过。三实例已停止。生产推广仍需在独立机器验证网络中断、重连、审批及任务恢复。
