# 项目负责人 Bot 上手指南

一个 Bot 可以同时负责同一项目在开发、测试、生产节点上的副本。你在控制端与它对话，它通过 Paseo 连接目标节点，在指定工作区启动 Agent，并把结果带回发起对话。

下文以当前仓库版本和三个测试节点为例。请把示例主机、目录、分支和命令换成自己的值。首次验证请用隔离环境，示例中的 prod-node 也是测试机。配套文档：[产品需求文档（PRD）](product/prd.md) · [关键决策 ADR 0001](adr/0001-project-links-and-remote-dispatch.md) · [验收结果与修订记录](projects-acceptance.zh-CN.md)。

## 0. 先认识几个角色

| 角色 | 负责什么 |
| --- | --- |
| 控制端 | 安装 paseo-bots，运行所有 Bot，保存关联、账本和记忆 |
| 节点（Host） | 运行 Paseo 的开发机、测试机或生产机，执行远端任务 |
| Bot 构建器（Bot Builder） | 提案创建 Bot，管理项目、关联和工作区，默认拥有机群管理员权限 |
| 项目负责人（Project Lead） | 负责一个项目的多个副本，例如 `shop@dev`、`shop@test` 和 `shop@prod` |
| 机群运维（Fleet Ops） | 回答各台机器的运行情况，需要时现场采集 |
| 集群运维（Cluster Ops） | 负责一个集群或一组服务器，使用指定管理节点 |

## 1. 准备控制端和节点

1. 控制端、节点和客户端使用 Paseo 0.22.1 或更高版本。先在控制端和每台节点上用准备选用的 provider（如 Claude 或 Codex）完成一次普通对话，确认登录、模型和审批方式可用。在每台节点打开同一仓库的副本，例如在 Paseo 中打开 `/srv/shop`。还没有项目时见场景七。
2. 在控制端注册互联主机。客户端保存的主机列表与控制端的互联主机列表相互独立。下面假设控制端运行 Paseo 的账号能通过 SSH 登录远端，且远端 Paseo 已运行。核对主机身份后，在控制端执行以下命令。

   ```bash
   paseo host add ssh://dev@buildbox --label dev-node
   paseo host add ssh://qa@testbox --label test-node
   paseo host add ssh://ops@prod-sandbox --label prod-node
   paseo host ls
   ```

   每个节点应显示在线。离线时用 `paseo host inspect hst_...` 查看对应注册记录，检查 SSH 认证和目标端口。请勿为了测试把本地监听端口暴露到公网。
3. 只安装信任的插件，插件使用服务账号的权限。打开控制端的 **设置 → 插件 → Enable plugins**。要验证本分支，在包含这些改动的源码根目录执行以下命令。已发布的 npm 版本可能与本分支不同。

   ```bash
   npm ci
   paseo plugin install "$PWD"
   paseo plugin ls paseo-bots
   ```

   确认插件自己的开关也已打开，状态为 `running`。未运行时查 `paseo plugin logs paseo-bots`。更新插件时请同步更新服务端和客户端界面，旧面板缺少新的编辑冲突检查字段。
4. 在客户端选择控制端的 **Bots**。节点不用安装此插件。下面创建的 Bot 都把 **Host** 留在控制端，跨机工作通过项目关联完成。把 Bot 自身切到其他 Host 会使本机的工具、记忆和交接不可用。

## 2. 场景一　创建 Bot 构建器

打开 **Bots → 新建 Bot**，选 **Bot 构建器** 模板，选择可用模型并保存。在该 Bot 的 **设置 → 自动化 → 项目** 中确认 **机群管理员** 已打开。管理员可在节点创建项目、启动 Agent、管理其他 Bot 的关联。仅给信任的 Bot 授权。

## 3. 场景二　发现并关联所有副本

对构建器说下面这段话。

> 请发现 shop 的开发、测试和生产副本，显示节点、仓库和目录。用项目负责人模板创建 Shop Lead，用机群运维模板创建 Fleet Ops。我保存提案后，请把确认的三个副本分别以 dev、test、prod 关联给 Shop Lead。

1. 检查 `discover_projects` 的在线节点和各条 `ref`（serverId:projectId）。同一 Git remote 是较强的分组依据。多个副本只有目录同名或多个分组并列时，先核对路径，再让构建器用明确的 `ref` 列表调用 `link_projects`。标签、路径和分支只用来推测环境。
2. 构建器用 `propose_changes` 提案。在卡片上核对角色、机群管理和联系其他 Bot 的授权提示，确认后点 **保存**。未保存不会创建。用这四个模板提案新建时，额外指令会保留角色规则。已有 Bot 需要自行核对常驻指令。
3. 让构建器用 `list_projects` 查看 Shop Lead。如果保存后模型没有继续调用工具，补一句“现在把确认的三个副本关联给 Shop Lead”。应看到三个不同的 `lnk_...`，分别对应 `shop@dev`、`shop@test`、`shop@prod` 和正确节点。离线或部分失败时只补关联缺失的副本。
4. 也可以在 Shop Lead 的 **项目 → 查找项目** 搜索 shop，核对分组后点 **关联** 或 **全部关联**。打开 **已关联项目** 中的副本，调整环境标签、用途、笔记、权限，以及 **同时运行的 Agent 数**（1–8）、**Agent 的 Provider** 和 **Agent 的模型**，点 **保存**。Agent 数不是 1–8 的整数时不能保存。重新打开后点 **检查** 核对节点和项目状态。检查不会保存编辑。若提示字段冲突，重新打开，核对最新值后再提交。

## 4. 场景三　让负责人执行远端任务

打开 Shop Lead，对它说下面这段话。请把 main 换成实际工作区名称。

> 只在 shop@dev 的 main 工作区执行 hostname、pwd 和仓库实际的测试命令。报告命令、退出码和结果，不要改代码。

检查 `delegate_task` 返回的派发 ID（`dsp_...`）和目标节点。打开 dev-node 的 Agent 时间线，核对实际目录、测试命令和输出，再与发起对话中的 `[Remote agent report …]` 对照。`done` 只表示该轮结束，测试是否通过要看实际输出和退出码。

| 继续操作 | 工具和核对点 |
| --- | --- |
| 查看进度 | `check_agent` 或 `list_my_agents`。从其他对话查询不会取代给原对话的报告 |
| 让同一个 Agent 继续工作 | `message_agent`，报告仍回到原发起对话 |
| 停止或归档 | `stop_agent`，需要已经确认的远端 Agent ID |
| 在新分支工作 | 先 `create_workspace`，再用返回的工作区 ID 调用 `delegate_task` |
| 处理审批 | 先分清两处审批。负责人请求派发时，在聊天里展开 `Delegate task` 核对项目、工作区和任务。远端 Agent 请求审批时，在项目面板核对派发 ID、Agent ID 和 `[request …]`，再从宿主侧栏打开目标节点工作区中的对应 Agent，核对工具及参数后批准或拒绝。批准后再次请求审批（即使标题相同）也会另发一条报告；`message_agent` 后再次失败同样会再报告。要拒绝并中断也可用 `stop_agent`，它会撤回该任务尚在排队的追加消息 |

重名时，在 `list_projects` 中找关联 ID 和工作区 ID。主机重名时让构建器查 `fleet_overview`，使用 serverId；主机名写错时报 `NO_HOST`，与主机离线（`HOST_OFFLINE`）区分。

Provider 的选择顺序：任务里显式指定的 provider，其次是关联上固定的 provider（面板中的 **Agent 的 Provider**），最后是 Bot 自己的 provider。显式指定或关联固定的 provider 在节点上不可用时直接报错（`NO_PROVIDER`），不会悄悄换用别的 provider。模型依次尝试任务指定值、适用于该 provider 的关联模型、同一 provider 的 Bot 模型、节点默认模型。关联也可只填模型。不可选的模型会跳过，提示会写明实际使用的 provider/model。

要指定推理档位，可以给 `delegate_task` 传 `thinking`，例如 `low`，未指定时使用模型默认值。Antigravity 也支持合并名称 `gemini-helium-low`。优先匹配节点提供的完整模型 ID，否则按该 provider 的约定拆为 `gemini-helium` 和 `low`。显式 `thinking` 优先。拆分后找不到模型或不支持所选档位时拒绝派发。回执中的 provider 和 thinking 是创建请求的配置，核实实际档位请查看远端 Agent。若节点明确拒绝创建，`CREATE_FAILED` 带派发 ID，便于对照面板记录。连接中断且结果未知时先核查原派发，不要直接换键重发。重试应保留原模型和档位。使用 `wait=true` 时，约 50 秒内完成的结果直接随工具返回，超时后由后台继续跟踪。

## 5. 场景四　跨对话复用项目记忆

> 用 update_project_notes 记住 shop@dev 用于开发，main 工作区负责集成。把刚验证的测试命令也记到项目笔记。

用 `list_projects` 核对副本和工作区笔记。新开一个 Shop Lead 对话，问“哪个副本做开发，main 用来做什么，测试命令是什么”，与刚保存的内容对照。

- 插件根据关联生成只读的 `memory/projects.md`，在 **设置 → 知识 → 记忆** 中查看。通过 **项目** 编辑笔记。已有用户文件、旧版文件或手改副本会保留，插件改用 `memory/projects.generated.md`。两个文件名均被占用时跳过生成。
- 新对话的 Projects 段最多 7,000 字符，包含笔记和近期动态摘要。每个副本取前 8 个未归档工作区，笔记共用 960 字符预算，单条最多 400 字符。`list_projects` 每条工作区笔记预览最多 400 字符。信息不足时让 Bot 调用 `list_projects`、`project_activity` 或查看生成文件。不要把密钥写进指令和笔记。

## 6. 场景五　直接在节点操作

在 dev-node 的 shop 项目里直接新建工作区，手动开一个 Agent，问它当前目录。在 **项目 → 项目动态** 核对工作区、标题和回复摘要，再在这个人工对话里完成一次短问答，等下一次巡检后检查新增记录。也可以问 Shop Lead “最近 dev 上有人动过什么”，核对 `project_activity` 中的 `direct` 记录和每日日志。

控制端关联时尝试记录基线，失败时提示并在后续扫描恢复。此后约每 60 秒巡检一次。后台、已归档和插件派发的 Agent 不计入人工动态。两次巡检间完成多轮通常只能看到最后一轮，巡检前已归档的工作可能漏掉。需要继续跟踪已结算的派发时，请通过负责人调用 `message_agent`。

## 7. 场景六　项目 Bot 向运维 Bot 问询

先让构建器在 dev-node 和 prod-node 上分别打开 `/srv/ops`，关联给 Fleet Ops 并标明环境。每台要采集的主机都需要一个这样的项目，可复用已有工作区。目录不存在时按场景七准备。

1. **现场采集。** 对 Shop Lead 说“请问 Fleet Ops，现场采集开发机和生产机当前的 hostname、uptime、df -h 和时间”。检查 `ask_bot` 交接卡，打开 Fleet Ops 的对话，核对两条 `delegate_task`、目标节点、采集时间和结果。两台主机的报告先到 Fleet Ops，它的回复再以 Completion update 回到 Shop Lead。Fleet Ops 在这个对话里每结束一轮都会发一条：第一条通常只说明派发了什么，每份报告到达后的一轮才带结果；之后有人直接在这个对话里让 Fleet Ops 做事，也会继续发给 Shop Lead。
2. **复用已知结果。** 让 Fleet Ops 用 `update_project_notes` 保存结果和时间。再请 Shop Lead 问 Fleet Ops “只按刚才的记录复述采集时间和磁盘结果，无需重新采集”。核对内容一致且无新增派发。未出现交接时，检查两个 Bot 是否都在本机、是否允许联系其他 Bot，并处理待确认请求。
3. **集群运维。** 让构建器按 `cluster-ops` 模板提案创建 Cluster Ops，保存后将测试集群管理机的 ops 项目关联给它。记录测试用的只读 kubectl context 和命名空间。让 Shop Lead 问 Cluster Ops 哪些 Pod 未就绪，对照管理机上 `kubectl --context <测试上下文> -n <命名空间> get pods` 的实际输出。没有 Kubernetes 时可以关联一组测试机，逐台核对主机名和负载。模板中的只读指令仍需配合账号权限。

## 8. 场景七　构建器管理项目、工作区和 Agent

| 对构建器说 | 工具和条件 |
| --- | --- |
| 列出整个机群的项目和负责人 | `fleet_overview`，核对在线状态、serverId 和归属 |
| 在 test-node 上打开 /srv/billing 并关联给已创建的 Billing Lead | `create_project`，传 `host`、`path` 和 `link_to` |
| 为 Shop Lead 的 shop@test 新建 hotfix 分支工作区 | `create_workspace`，传 `bot`、`project` 和 `branch`。先确认有关联、允许创建工作区，且仓库可建 worktree。该分支已有工作区时直接返回它，同一控制端进程会合并重叠的同分支创建请求。复用时保留已有笔记，用 `update_project_notes` 修改。分支已存在但没有工作区时，Paseo 会改用 `分支名-1` 之类的新名字，结果中会写明实际分支 |
| 在 test-node 的 billing 工作区开 Agent 核对目录 | `delegate_task`，给出 `host` 和 `workspace`。`workspace` 可写 ID、名称、完整目录、目录名（如 `billing`）或项目名；工作区 ID 和绝对路径可精确定位，项目名只匹配能确认的主检出。名称、目录名和项目名合起来有多个匹配时报 `AMBIGUOUS` 并列出 ID，找不到时报 `NO_WORKSPACE` 并列出该主机的工作区 |

目录必须是节点上的绝对路径，不能用 `~`。目录不存在时，使用 `bootstrap: true` 派 setup agent 准备目录，可选无内嵌凭据的 `clone_url`。节点上需要已有可用工作区作为启动位置，否则先在节点创建目录并打开。等报告确认命令成功，再用同一 host、path 和 link_to 调用 `create_project` 完成关联。检查再次打开已有目录没有重复建工作区。setup agent 有派发记录和报告，不计入项目动态。setup agent 失败、被停止或丢失后，再次用同一 host 和 path 调用会以新的请求键另派一个，结果中注明是重试；同一节点、同一规范化绝对路径有初始化在运行时，即便换对话也会返回已有派发，报告仍回原对话。

使用 Git 克隆时，复核请再次带上原 `clone_url`，尤其是旧版或已清理的账本。插件核对项目根目录和 Git remote，无法确认会报 `CLONE_UNVERIFIED` 并中止关联。目录可能已被打开，仍需检查 setup 报告中的克隆退出码和实际检出内容。

## 9. 设置面板速查

在 **Bot 设置 → 自动化 → 项目** 查看下列区块。

| 区块 | 核对内容 |
| --- | --- |
| 已关联项目 | 节点、路径、环境、用途、笔记、权限和可用工作区。活跃任务结束或停止后再解除关联 |
| 查找项目 | 按仓库或目录名分组，逐个核对后关联。查询报错时点重试 |
| 远程 Agent | 活跃、近期结束和有无法投递报告的任务。点开核对派发 ID、Agent ID、审批请求 ID（如有）和回复 |
| 项目动态 | 区分 Bot 发起、用户在面板中操作以及直接在主机上的活动 |
| 机群管理员 | 本机授权，允许管理其他 Bot 的关联和跨主机资源 |

## 10. 故障处理和数据边界

- **节点离线或派发结果未知。** 控制端约每 20 秒对账。用 `list_my_agents` 查本地账本。`unknown` 或 `pending` 时先查原派发，等对账确认 ID。不要换键盲目重发。`request_key` 是可选项，复用派发需同一 Bot、发起对话、目标和请求键，保持任务内容一致。
- **Bot 调不到 bots 工具。** Bot 必须运行在会把 MCP 工具交给 Agent 的 provider 上。如果 Bot 回复类似 “server bots is not allowed in this context”，说明当前 provider 或账号策略没有开放 MCP 工具（例如未登录的 antigravity），请换用支持 MCP 的 provider 或先完成登录，不要改动 provider 的安全设置去绕过。远端执行 Agent 不需要 bots 工具，可以继续使用这类 provider。
- **追加和停止。** 唤醒已结束的 Agent 也要占并发名额。已确认排队的追加消息会持续跟踪，离线超过 10 分钟也不会自动当成上一轮完成。等待新一轮启动时，`check_agent` 不显示旧回复。若迟迟没有进展，请在节点检查消息队列。同一派发的追加消息可使用 `request_key`，同键同内容不会再发。返回 `OUTCOME_UNKNOWN` 时先核对节点时间线，请勿换键重发。停止时会检查远端状态和本次派发的排队消息，保留人工消息。收到 `STOP_UNCONFIRMED` 时操作可能继续，请在目标节点检查并重试，旧节点不支持队列查询时也可能出现此提示。
- **运维报告未回传。** 如果 provider 要求批准工具调用，请先打开运维 Bot 的会话审批。现场采集时保持 `ask_bot` 的 `notify` 开启。若关闭了通知，需让负责人用原会话 ID 调用 `check_chat` 取回结果。首次回报可能只有进度，应分别核对所需节点的结果。
- **报告找不到。** 报告发往原对话，不进 Inbox。原对话归档后，可在 **远程 Agent** 打开无法投递的报告。
- **权限。** 新关联默认允许启动 Agent 和创建工作区。例外：某个副本已由其他 Bot 负责时，普通 Bot 自己关联它只得到只读关联，并提示由谁负责；需要时由用户在 **项目** 设置里打开权限。普通 Bot 不能通过重新关联增加现有关联的权限，也不能解除权限受限、并发上限不等于默认值 3、已设 provider 或模型的关联。强制解绑活跃任务只对机群管理员开放，不会停止远端任务。普通 Bot 可以调低同时运行的 Agent 数，但不能调高，可以补填空着的 provider 或模型，但不能替换已设置的值。这些只有用户（面板）或机群管理员能改。请在关联时核对授权，在节点上配置实际访问控制。
- **重启后收到中断报告。** 节点重启后已结束的 Agent 也可能显示 `closed`。如果控制端没收到完成报告，`interrupted` 表示无法确认完成情况。重试前先检查远端时间线和实际产物，避免重复操作。
- **慢节点和丢失更正。** 还没拿到远端 Agent ID 的派发有 10 分钟宽限期，且在本进程创建调用返回前不会被对账判为丢失。对未确认 ID 且仍在账本中的丢失派发，控制端在丢失后的 24 小时内约每分钟按标签复查一次，重启后也会继续。找到时，已发出的丢失报告会得到更正，未发出的会撤回。超出时间窗口或已有 ID 后才消失的任务，请手动核对节点。
- **解绑和删除。** 单独解绑会删除该关联笔记，最后一个关联解除后清理校验通过的生成文件。删除 Bot 后，控制端读到有效配置时清理其关联。历史记录保留，节点上的项目和工作区不受影响。
- **导出和导入。** 关联和机群管理员权限保留在控制端。含记忆导出会过滤带生成标识的项目文件和项目动态日志行。普通记忆或对话摘要中自行写入的项目内容仍可能随包导出，分享前请检查。
