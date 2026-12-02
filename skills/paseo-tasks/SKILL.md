---
name: paseo-tasks
description: 在多个 Paseo Bot 之间分派任务、等待 worker 回执、核对证据并处理 Gate 与收件箱。适用于需要跟踪完成度、重试或人工决策的跨 Bot 协作；一次性提问，或无需监督的完整交接，不要用本 skill。
---

# 用任务协调多个 Bot

本 skill 管理“谁在做什么、做到哪一步、结果是否可信”。任务、尝试（attempt）、回执、Gate 和收件箱消息都记录在本机 Paseo 的插件存储中，聊天只是投影。它不是一次性的委派：完整交接用 `paseo-handoff`，跨环境建资源用 `paseo-env-bootstrap`。功能由环境变量 `PASEO_BOTS_TASKS=1` 显式开启；未开启时相关工具不注册，`ask_bot` 的旧行为不变。

## 何时使用

- 工作要拆给多个 Bot，需要知道每一项是待派、在跑、等人、完成还是失败。
- 派出去的工作必须带回可核对的结果，而不是一句“已完成”。
- 需要重试、补派或把失败升级给人，且不能因重启或重复点击而派两次。
- 某个步骤卡在人的决定上，需要一条能被收件箱和待处理界面看到的 Gate。

## 何时不要用

- 一次提问、取一段信息、让另一个 Bot 顺手改一处：直接 `ask_bot`；已经建好的单个任务可用 `ask_bot` 带 `task_id` 投递，不必自己跑完整协调循环。
- 把整件事连同上下文交给另一个 Bot 后不再监督：用 `paseo-handoff`。
- 需要跨主机、跨环境或在远端 worktree 上执行：本 skill 只编排本机 Bot，见运行手册的 fleet 章节。

## 协调器循环

协调器（Lead Bot 或它运行的脚本）按同一顺序重复，每次只推进能推进的任务：

1. **取可派任务。** `list_tasks`（或 RPC `bots.tasks.list`）筛选 `ready`，再自行确认 `dependsOn` 都已是 `completed` 且 `acceptance` 非空、没有未解决的 Gate、attempt 未用尽；存储会在派发时再校验依赖并拒绝未满足的任务。任务创建时直接进入 `ready`。不要从聊天历史推断状态。
2. **派发。** `dispatch_task`（RPC `bots.tasks.dispatch`）为本次派发生成新的 `dispatchId`，并把任务写入 `dispatched`。实际投递用 `ask_bot` 携带 `task_id`；派发序言会带上 `taskId`、`dispatchId`、完成条件、证据要求和 `report_done` 说明，并给 worker 聊天打上 `paseo-bots.task-worker` 标签。`retry_of` 只能指向同一任务的旧 attempt，不能指向当前活动 attempt；它只用于标注重试来源，不改变 `requestKey`。同一个 `requestKey` 重试只会复用同一任务，不会新建。
3. **等待。** `bots.tasks.watch` 带 `taskIds`、`kinds`、`timeoutMs`（默认 15 分钟，最大 15 分钟）。它先返回匹配且未 ack 的投递，再等新投递；不自动 ack。常用 `kinds: ["worker_done", "escalation", "question", "heartbeat", "gate_resolved"]`。处理完并 `inbox_ack` 后再次 watch；未 ack 的投递会重复返回。超时是正常返回，不是失败。`worker_done` 是回执，`escalation` 表示 attempt 已用尽、需要人接手，`question` 是 worker 新建的 Gate，`heartbeat` 表示长任务仍在跑，`gate_resolved` 表示 Gate 已被回答。
4. **校验证据。** 用 `get_task` 读取任务、attempt、Gate、回执与 `acceptance`。逐项核对 `evidence` 里的命令、测试名、URL、文件路径与说明。成功的 `report_done`（或 agent 结束后的兜底结算）会把任务置 `completed`，但这只是“worker 已结算”，不是验收通过。
5. **验收。** 证据充分时调用 `accept_task`（RPC `bots.tasks.accept`），记录验收人、证据与备注；accept 使用最新 receipt 的 evidence，并合并协调器补充的自己核实的 evidence，两者都为空时会被拒绝。重复 accept 是幂等的。证据不足就不要 accept：任务保持 `completed` 但 `acceptance` 为空，依赖它的任务无法派发；补做的工作另建任务并引用原任务号，不要伪造验收。
6. **收尾。** 需要人拍板时让 worker 用 `gate_create`；协调器也可用 `block_task` 暂停任务，等外部条件具备再 `unblock_task`。Gate 兑现后任务回 `ready`，必须由协调器重新派发；旧 worker 不会被唤醒，新 attempt 的序言会带入所有已 resolved Gate 的问题、回答与备注，新 worker 要先按这些决策继续。attempt 达到 `max_attempts`（默认 3）时任务自动转 `failed` 并升级，不再自动派发。
7. **确认收件箱。** 读完 `inbox_list`（RPC `bots.inbox.list`）的条目后调用 `inbox_ack`（RPC `bots.inbox.ack`），按 `deliveryId` 标记已读。不 ack 的条目会被 `watch` 和 `inbox_list` 重复返回。

## worker 契约

被派发的 Bot 在结束这一轮之前必须调用 `report_done`，成功和失败都要：

| 字段 | 要求 |
|---|---|
| `task_id` / `dispatch_id` | 派发时收到的 ID；不得改写、代报别的任务或用旧 dispatch 结束新 attempt。 |
| `outcome` | 只有 `succeeded` / `failed`；做不下去但不是要人决策时用 `failed` 并在 `remaining` 写清。 |
| `summary` | 做了什么、结论是什么，失败时写清卡在哪一步。 |
| `files` | 新增或修改的文件路径；没有就写空数组。 |
| `evidence` | 数组，每项 `{ kind: "test" \| "command" \| "url" \| "note", text }`；给命令与结果、测试名、URL 或文件:行号。失败也要给能复现的命令。 |
| `remaining` | 尚未完成的部分；没有可省略。 |

长任务按派发序言给出的间隔调用 `heartbeat`（带同一组 `task_id`、`dispatch_id`），让协调器区分“在跑”和“失联”。需要人决定时用 `gate_create` 提问并结束本轮，不要在原聊天里空等；一个任务可以有多道 Gate，全部解决后才会回到 `ready`。用户在卡片上回答或 dismiss 后，服务端会按 interactionId 自动兑现 Gate（value 取 text/selected/action，dismiss 记为 `dismissed`），不需要协调器再调一次 RPC；回答不会发回这个聊天，也不会唤醒本轮 worker，协调器会重新派发，新 attempt 的序言带入所有已 resolved Gate 的决策。`question` 投递只是通知。不要在 `report_done` 里夹带未决问题。

**防递归限制。** 被派发的 worker 聊天带 `paseo-bots.task-worker` 标签，任何 `ask_bot` 委派聊天带 `paseo-bots.asked-by` 标签；这类聊天不能调用 `create_task`、`dispatch_task`、`block_task`、`unblock_task` 或 `ask_bot`，只能 `report_done`、`heartbeat`、`gate_create` 以及 `list_tasks`、`get_task` 读取。收件箱工具 `inbox_list` / `inbox_ack` 仅协调者（非 worker、`contactBots` 非 off）可用，worker 不能读取或 ack。需要再分派时，把方案写进回执交回协调器，由上层决定。

## 证据门槛

- `completed` 表示 worker 已结算（正常回执或 agent 结束后的兜底），`acceptance` 表示协调器核对证据后的验收；两者分开存。`completed` 且 `acceptance` 为空就是“尚未验收”，依赖它的任务不能派发。
- `accept_task` 只对 `completed` 任务有效；它取该任务最新 receipt 中的 evidence，并合并调用时补充的 evidence，两者都为空时拒绝。
- 可接受的证据：实际执行过的测试命令及通过数、构建或类型检查输出、带时间的日志片段、可打开的链接、明确的文件与行号、CI 或制品摘要。
- 不可接受的证据：复述任务要求、“应该没问题”、只贴代码不贴运行结果、无法回查的截图描述。
- 证据与任务目标不对应时不要 accept；补做用新任务并写清缺口，不要把整个任务重做一遍。
- 高风险动作（删除数据、发布、改共享分支）即使自报成功，也必须以外部记录核对，不能只看回执。

## 状态机与恢复

任务状态：`pending`（预留）→ `ready`（可派，创建即进入）→ `dispatched`（已派，等回执）→ `waiting-gate`（等人）→ `completed` / `failed` / `blocked`，任一非终态都可转 `cancelled`。`completed` 只表示 worker 已结算（回执或兜底），验收记录在同任务的 `acceptance` 字段；`dependsOn` 要求依赖已 `completed` 且 `acceptance` 非空。`completed`、`failed`、`cancelled` 是终态，不能重开、再派或 block。attempt 与 task 分开存：一个任务可有多条 attempt，每条有自己的 `dispatchId`、`retryOf`、起止时间、心跳、回执和错误；任务级状态由 attempt 结果汇总，不覆盖历史。

- **验收。** `accept_task` 写入 `acceptance`（时间、验收人、证据、备注），只接受 `completed` 任务，且要求该任务已有回执或调用方提供 evidence；重复 accept 幂等。未 accept 的 `completed` 任务仍会显示为已完成，但不会放行下游依赖。历史任务可能停在 `completed` 且 `acceptance = null`：协调器需带自己核实的 evidence 补 accept，否则依赖会永久不可派发。
- **失败。** `report_done outcome=failed` 在还有 attempt 时把任务放回 `ready`；达到 `max_attempts` 时转 `failed` 并写一条 `escalation`。
- **暂停与恢复。** `block_task`（RPC `bots.tasks.block`）把任意非终态任务置为 `blocked`，放弃正在跑的 attempt，并把原因写进 `blockedReason`。`unblock_task`（RPC `bots.tasks.unblock`）只在没有待解决 Gate、attempt 未用尽时回到 `ready`；若 attempts 已用尽，`unblock` 同样拒绝，此时只能 `cancel` 或新建任务。
- **重启。** 先读存储再行动；`dispatched` 但超过心跳窗口没有回执的 attempt 记为可疑，先查目标聊天是否仍在跑，再决定重派还是 `block_task`。不要因为进程重启就无条件重派，也不要手工改状态。
- **陈旧回执。** 回执里的 `dispatchId` 不是当前活动 attempt 时按重复回执返回，不改变任务状态；它可能来自上一轮超时后被重派的 worker。
- **Gate 未解决。** 任务停在 `waiting-gate`，协调器不得绕过；`gate_create` 会同时写一条 `question` 投递，仅用于通知。用户在卡片上回答或 dismiss 后，服务端按 interactionId 自动调用 resolveGate，最后一道 Gate 兑现后才回 `ready`。回答只更新卡片并兑现 Gate，不会发消息唤醒旧 worker（旧 attempt 已 `abandoned`）；协调器要重新派发，新 attempt 的序言会列出所有已 resolved Gate 的 question/value/note，新 worker 必须据此继续。普通 `show_card` 交互卡仍会把回答送回原聊天。只有卡片没有自动兑现（例如恢复旧卡片或事件丢失）时才手动调用 `bots.gates.resolve`；Gate 过期或被取消时不会自行放行。
- **心跳。** `heartbeat` 为每个 dispatch 产生至多一条 `heartbeat` 投递（同一 dispatch 重复心跳复用同一条），协调器可用它确认长任务仍在跑；不代替最终回执。
- **取消。** `cancelled` 是终态，迟到的回执只记录不改变状态。

## 安全边界

- 只编排本机 Paseo 上的 Bot。跨 host 需要目标实例自己的插件与凭据，本 skill 不转发密钥，也不假装能远程执行。
- worktree 是隔离目录，不是安全沙箱：同一用户权限下的进程仍可读写仓库外文件。派发前限定可写范围，禁止在任务里附带全局 `git reset`、强推或清理他人工作区的指令。
- worker 和 ask_bot 委派聊天不能继续分派或再问别的 Bot，防止一次请求无限扩散；绕过标签限制不属于支持用法。
- 不自动合并、不自动发布；这类动作走既有审批或 Gate。
- 工具仅在 `PASEO_BOTS_TASKS=1` 时注册。关闭开关后任务工具不再注册，旧任务留在存储中但不再推进，`ask_bot` 恢复为普通委派（不再有 `task_id` 派发通道），`check_chat` 等既有能力照常可用。
