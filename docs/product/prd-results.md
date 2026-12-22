# 跨机负责人 Bot 本地验收记录

2026-12-22，按[先行用例表](prd-cases.md)执行 23 条。1a、3c 首测发现缺陷，修复后均通过。7a 的机群概览也受 3c 影响，已复核。编号同时对应操作步骤与预期。以下结论限于所列样本。

## 运行方式与证据范围

- 本机原实例 6767 已加载仓库插件，真实调用项目发现返回本机在线，未注册其他节点。为避免污染已有会话，写入、审批与断连在本机独立 Paseo 0.22.3 实例 A/B/C（17831–17833）及现有 agy-dev 容器 D（16767）执行。A 加载工作目录插件，B 为 dev-node，C 为 pre-prod。基线为 f825edc 对应的工作区，另含本次修复。
- 使用实际插件 MCP、面板 RPC、Paseo SDK、Web 宿主和真实 Codex gpt-6.2-sol、Antigravity。部分精确参数由测试客户端直接调用插件，未要求模型自行产生错误参数。三角色提案由真实构建器生成，通过客户端保存逻辑接受，另在 Web 中点保存验证第四种模板。项目面板批量关联使用 Web，乐观锁用两次携带原值的面板请求验证。
- 路径前缀为 `/private/tmp/botsqa.EWKHs9`。报告保留派发号和关键输出供核对。断连模拟仅禁用 A 到 D 的注册连接。未把旧验收文档、模拟测试或 Agent 的 done 状态当作命令成功证据。

## 逐条实测

|编号|实际现象|与预期一致|通过|
|---|---|---|---|
|1a|保存前仅 Bot Builder，保存后三个新 Bot 均保留各自规则和“QA限定只读采集”。补测 builder 卡首测缺正文，修后显示权限及“QA授权核对785”，点击保存后角色、指令、管理员标记均正确。|修后是|是|
|1b|管理员含记忆导出 2559 字符，无 fleetAdmin、关联 ID、主机 ID、生成文件和关联日志，导入后管理员标记为空。负责人导出也无项目标记及关联 ID。|是|是|
|2a|example.invalid/acme/shop 下有 3 份，A/B/C 分别 test、dev、staging。C 的路径含 prod，仍正确。|是|是|
|2b|dev-node 上两个 main 返回 AMBIGUOUS，列出 wks_67218208be0accfa 和 wks_50eb7232cacec754。missing-qa 返回 NO_WORKSPACE 及候选路径和 ID。|是|是|
|3a|构建器 query shop 生成 lnk_0e6d0fd2758d、lnk_dd1aa4b472db、lnk_1eb80d1dd4d7，分别对应 pro、dev-node、pre-prod 的 fixtures/{test,dev,prod}/shop。Web 搜索 ops 显示已有 Fleet Ops，点击全部关联后提示已关联 2 个项目副本。|是|是|
|3b|query weak 提示无共同 remote，列出两个 ref，未写入。指定 dev 的 ref 后只新增 lnk_2471d6508d2e。|是|是|
|3c|已连接节点断开时能看到状态。首次连接即失败的 qa-unreachable 原先消失，修后显示 offline 和 Cannot reach host，在线 shop 组仍为 3 份。|修后是|是|
|4a|qa-1 首次等待超时后保留 dsp_0ce239e5741c6d1f，重发复用，改任务返回 REQUEST_KEY_CONFLICT。原聊天收到一次 dev-0dfc89c6、退出码 0。另用 D 的 dsp_9ce7642562dc97ab 同步返回 /tmp/botsqa-EWKHs9、退出码 0，原聊天无该派发的异步报告。|是|是|
|4b|重复 m1 只追加一次。等待时提示 Still waiting，无旧结果。同一 Agent 9c0353b8-e61b-4098-a51e-546fa206ac50 第二轮返回 dev-a8b18e02、退出码 0。列表为 done，原聊天 1403a6f6 两轮各一份报告。|是|是|
|4c|首任务 dsp_bb44196fcc4888a9 占满 1/1，第二次报 MAX_CONCURRENT。停止后可启动 dsp_be8a771c15dd5d52。两次停止后账本 stopped，远端均 idle。|是|是|
|4d|missing-qa 和 bogus-qa 分别返回 NO_PROVIDER 和 NO_THINKING_OPTION。D 的 dsp_a89dda73099466b3 在远端快照显示 gemini-helium 和 low，pwd 返回指定目录，退出码 0。|是|是|
|4e|控制端 permission-725986eb-e8c0-484d-8b71-d6a406cf42c7 展示 shop@test、任务及 approveQa，批准后派发 dsp_a8d9348bb0d47f1d。另一笔克隆在 B 等待批准，面板数据及原聊天报告同含 dsp_19dc751fa52071d7、f56151e4-bea4-4ea2-9b7c-c6f513657a8d 和 permission-exec-decf3bc4-a57c-4136-921e-59ec5d1fb506。批准后克隆完成。|是|是|
|4f|D 执行 sleep 35 后读取路径，禁用连接后 check_agent 仍返回 dsp_0b896ee1dab3bbb7 和 host_offline。恢复后 running → done，原聊天 cf99eb85 一次完成报告，路径匹配且退出码 0。|是|是|
|5a|文件和 1666 字符的 project_data 段中有 WS-7812，提示明确标为不可信。新对话无工具复述 dev-node、核对商品库存、npm run qa:stock、main 的 WS-7812。|是|是|
|5b|主文件追加 MANUAL 后备用文件含 fallback1。备用改成 USER-FILE 后更新 skip2 未覆盖任一文件。解绑后关联消失，手改内容仍在。|是|是|
|5c|首写 abc，旧原值写 xyz 报 Project notes changed 并要求重开。0、9 分别报 too_small、too_big，8、1 成功读回，abc 保持。|是|是|
|6a|关联后历史 main 未报新增。巡检抓到 qa-direct 建立、人工验收标记启动及完成三条 direct，日志和记忆含 dev-0dfc89c6。关联记录可区分 panel 与 bot，初始化未计为人工活动。|是|是|
|7a|概览显示主机、归属和 Shop Lead 的 3 links、0 active。两次打开 dev/ops 同为 prj_ca61028d82d055ac，仅一个工作区。两次创建 qa-reuse 均为 wks_35a4459a8c0c0f90，keep 笔记保留。未握手节点见 3c。|修后是|是|
|7b|x、~/x、内嵌换行、-x URL、带测试用户名密码 URL 全部 INVALID，未增加派发。|是|是|
|7c|通过回环 HTTP 测试仓库完成 bootstrap，读取 test-36482de7，正确 URL 重开后可关联，替换为 other.git 报 CLONE_UNVERIFIED，负责人未新增错误关联。|是|是|
|7d|普通 Bot 不暴露 fleet_overview，调用返回 Unknown tool。重复关联 shop 提示只读，force 解绑受限关联和并发 1 提至 2 均 NOT_ALLOWED。|是|是|
|8a|新会话 207e5196 无工具回复两份标记和 UTC 时间，机群派发仍为 2 条，check_chat 取回结果一致。|是|是|
|8b|运维聊天 cd7cc33c 的两笔派发在 04:10:33、04:10:45 UTC 启动，执行时间重叠。原聊天 e0108ab8 收到汇总，dev-065f0de7 对应 04:11:26，prod-a246653a 对应 04:11:18。notify=false 提示用 check_chat 和 207e5196-2fa0-439e-a54c-ecf3fb4d14eb。|是|是|

## 失败复现与复测

1. **3c / 7a** 在控制端注册未监听的 127.0.0.1:17849，命名 qa-unreachable。等 host ls 为 offline，再查找 shop 并查看机群概览。原实现过滤 serverId 为空的注册项，两个入口都漏报。增加回归用例后先得到 1 failed。修改 RemoteHosts.list，在首次握手前用注册 ID 标识离线项。重载隔离插件后同一节点返回 hst_8be385f7-70e6-4d56-8fd1-5283aaad9f5f、offline 和连接失败原因，两个入口均可见，回归转绿。
2. **1a** 构建器提案新建 QA Builder，附加指令 QA授权核对785，查看待确认卡 p-918319addf。原卡只写 new instructions，正文仅在用户消息里，操作为“应用更改”。按卡内文字断言失败。修复后附加指令以脱敏纯文本分 Bot 展示，保留权限警告，Bot 提案按钮改为“保存”。同一卡片重新加载，正文和权限断言通过，点击后显示已应用设置更改，读回角色、授权和附加指令均匹配。
3. **测试环境** 首次 npm test 因现有 node_modules 只有 Linux 原生组件而无法启动。补装对应版本 @rolldown/binding-darwin-arm64 1.2.19 到本地依赖目录，未改包清单或锁文件。修复前 1068 项通过，最终 96 文件、1069 项通过，npm run typecheck 与 git diff --check 通过。Web 宿主改用已安装的 Chrome 运行，临时浏览器脚本的遮罩及按钮定位问题已排除。

## 边界与观察

- 8b 实际有三次按轮次产生的 Completion update，前两次为接单和单节点进展，第三次包含完整汇总。PRD 未限定此通知次数。4a、4f 的远端报告单独按派发 ID 核对。
- 两级审批采用两个任务分别触发。并发冲突通过面板 RPC 验证。未实等 24 小时找回、30 天清理或构造 64 MiB 账本，未覆盖所有模型和多进程竞态。23 条通过不代表所有 PRD 分支均做过实机验证。
