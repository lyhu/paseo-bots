# 项目负责人 Bot 上手指南：一个 Bot 管一个跨机项目

这份指南讲清楚三件事：

- 怎样让**一个 bot 负责一个项目**，即使这个项目的开发、测试、生产副本分布在不同的 Paseo 节点上；
- 怎样**只和负责人 bot 对话**，就能在任意节点上开 agent 干活、收进度；
- 怎样让 **bot 之间互相问询**，例如项目 bot 问运维 bot：“各台服务器现在怎么样？”

全程约 15 分钟。实现原理见 [ADR 0001](adr/0001-project-links-and-remote-dispatch.md)。

---

## 0. 先认识几个角色

| 角色 | 是什么 | 从哪里来 |
| --- | --- | --- |
| **控制端** | 装了 paseo-bots 的那台 Paseo，所有 bot 都住在这里 | 你平时打开 Bots 的那台 |
| **节点（host）** | 其他运行 Paseo 的机器：开发机、测试机、生产机… | 在控制端用 `paseo host add` 接入 |
| **Bot 构建器（Bot Builder）** | 内置的“造 bot 的 bot”，拥有**机群管理员**权限 | 新建 Bot → 选 **Bot 构建器** 模板 |
| **项目负责人（Project Lead）** | 负责一个项目的 bot | 让 Bot 构建器提案创建，或用模板新建 |
| **机群运维（Fleet Ops）** | 负责所有 Paseo 机器的 bot | 同上 |
| **集群运维（Cluster Ops）** | 负责一个集群（K8s 或一组服务器）的 bot | 同上 |
| **项目关联（Project link）** | “某个 bot 负责某台节点上的某个 project”这条记录，带环境标签（dev/test/prod）、用途和笔记 | 自动发现后一键关联 |

一个项目在三台节点上各有一个副本，关联给同一个负责人 bot 后，显示为 `shop@dev`、`shop@test`、`shop@prod`。

---

## 1. 准备（一次性）

**① 每台节点都要装好 Paseo（0.22.1 及以上），并在上面打开过项目。**
在节点上打开项目目录就行，例如 Paseo 里 *Open folder* 选 `/srv/shop`。也可以先不打开，之后让 Bot 构建器替你建（见场景 7）。

**② 在控制端接入每台节点：**

```bash
paseo host add ws://10.0.0.11:6767 --label dev-node
paseo host add ws://10.0.0.12:6767 --label test-node
paseo host add ws://10.0.0.13:6767 --label prod-node
paseo host ls          # 确认都是 online
```

标签起得有意义一些，比如带上 `dev`、`test`、`prod`。bot 会参考标签和路径猜测每个副本属于哪个环境。

**③ 在控制端安装插件：**

```bash
paseo plugin install npm:@oliexe/paseo-bots     # 或本地检出目录：paseo plugin install "$PWD"
```

**④ 节点上要有可用的 agent provider**（Claude / Codex / OpenCode 等），否则远端 agent 起不来。

> [!NOTE]
> 插件只需装在控制端。节点上不用装任何东西：控制端通过 Paseo 自带的多主机连接去节点上开 workspace 和 agent。

---

## 2. 场景一：创建 Bot 构建器

1. 打开 **Bots** → **新建 Bot** → 选模板 **Bot 构建器**，保存。
2. 打开它的设置 → **自动化** 分组 → **项目**，可以看到 **机群管理员** 开关已经打开。

机群管理员可以看到所有节点，能在任意节点上建 project / workspace / agent，也能把项目关联给别的 bot。这个权限只在本机有效，导出或导入 bot 时会自动去掉。

---

## 3. 场景二：说一句话，造出项目负责人并自动关联所有副本

对 Bot 构建器说：

```text
帮我建一个负责 shop 项目的 bot（开发、测试、生产各一个副本），再建一个负责所有 Paseo 机器的运维 bot。
```

它会这样做：

1. 调用 `discover_projects` 扫描所有在线节点。同一个 git remote（或同名目录）的副本会被归为一组，例如：

   ```text
   shop (match 100%) — 3 copies · remote:github.com/acme/shop
   - host dev-node   · /root/e2e/b/shop       · looks like dev
   - host prod-node  · /root/e2e/c/shop       · looks like prod
   - host controller · /root/e2e/a/shop-test  · looks like test
   ```

2. 调用 `propose_changes`，在对话里出一张卡片，内容是新建 **Shop Lead**（项目负责人模板）和 **Fleet Ops**（机群运维模板）。
3. **你点卡片上的保存**，bot 才会真正创建。创建 bot 永远需要你确认。
4. 接着对它说“把 shop 的所有副本关联给 Shop Lead”，它会调用 `link_projects`：

   ```text
   Shop Lead now leads 3 project copies (3 new):
   - shop@dev  on dev-node   · /root/e2e/b/shop
   - shop@prod on prod-node  · /root/e2e/c/shop
   - shop@test on controller · /root/e2e/a/shop-test
   ```

也可以手动关联：打开 Shop Lead 的设置 → **项目** → **查找项目**，搜 `shop`，点 **全部关联**。

> [!TIP]
> 环境猜错了，或者想写清楚用途，就在 **已关联项目** 里点开某个副本，改 **环境标签**、**用途**、**笔记**，再点 **检查**，验证它在节点上还存在。

---

## 4. 场景三：只和负责人 bot 说话，它去节点上干活

打开 Shop Lead，直接说：

```text
在开发环境跑一遍测试，告诉我结果。
```

接下来发生的事：

1. Shop Lead 调用 `delegate_task`，在 **dev-node** 的 shop 项目里开一个 coding agent，并立刻回复 “Started an agent in shop@dev …”。
2. 远端 agent 干完活（或需要审批、失败、被中断、节点掉线）时，控制端会自动往 Shop Lead 的这个对话里发一条 **远程 agent 报告**：

   ```text
   [Remote agent report from paseo-bots …]
   project: shop@dev (host dev-node) · workspace master
   state: done (turn 1)
   reply: tests: 12 passed, 0 failed
   ```

3. Shop Lead 读到报告后，用人话告诉你结果。

后续你可以接着说：

| 你说 | bot 用的工具 |
| --- | --- |
| “让它顺便把 lint 也修了” | `message_agent`：给同一个 agent 追加指令 |
| “现在跑到哪了？” | `check_agent` / `list_my_agents` |
| “停掉它” | `stop_agent`（加上归档也行） |
| “在 dev 上开个新分支 feature-x 做这个需求” | `create_workspace`（git worktree）+ `delegate_task` |

**远程 Agent** 面板（设置 → 项目）里能看到 bot 在各节点上开的所有 agent 和它们的状态。

> [!IMPORTANT]
> 远端 agent 需要审批时，报告会告诉你是哪台节点、哪个 agent。审批要去那台节点上做：在 Paseo 里切到那台 host 打开该 agent，或者让 bot 用 `stop_agent` 拒绝。

---

## 5. 场景四：项目记忆，跨节点、跨对话都记得

负责人 bot 会把每个副本 / workspace 是干什么的记下来。你也可以直接要求：

```text
记住：dev 是做功能开发的，测试命令是 make test，目前 12 个用例全过。
```

bot 会调用 `update_project_notes`，结果写到两个地方：

- 这个 bot 的记忆文件 `memory/projects.md`（设置 → 知识 → 记忆 里能看到）；
- 每个新对话的系统提示词里的 **Projects** 段：链接、用途、笔记、最近动态都在里面。下次开新对话，bot 一上来就知道 `shop@prod` 在哪台机器、怎么测试。

每次派发的结果也会自动记成**项目动态**，并写进每日日志。

---

## 6. 场景五：你直接在节点上操作，负责人 bot 也会知道

特殊情况下你可能会绕过 bot，直接到 dev-node 的 shop 项目里新建 workspace / worktree、开 agent 聊天。这没问题：

- 控制端大约每 **60 秒**巡检一次所有已关联的项目；
- 新的 workspace、不是 bot 开的 agent 开始或结束，都会被记成 `direct` 类型的**项目动态**，带上 agent 的标题和最后回复摘要；
- 这些动态会写进负责人 bot 的 `memory/projects.md` 和提示词，你问 “最近 dev 上有人动过什么？” 它就能回答（工具 `project_activity`）。

设置 → 项目 → **项目动态** 里也能直接看到。

---

## 7. 场景六：项目 bot 找运维 bot，运维 bot 现场采集

**先给运维 bot 配上“采集点”。** 对 Bot 构建器说：

```text
在 dev-node 的 /srv/ops 和 prod-node 的 /srv/ops 建项目，关联给 Fleet Ops，作为运维采集点。
```

Bot 构建器调用 `create_project`。目录已存在就直接打开成项目并关联（重复调用也不会多开 workspace）。目录不存在时，加上 `bootstrap` 它会先派一个 setup agent 去建目录（可选 clone 仓库），等报告回来再建项目、关联。setup agent 借用该节点上已有的某个 workspace 运行，所以节点上至少要打开过一个项目。

**然后对 Shop Lead 说：**

```text
发布前帮我问问运维：开发机和生产机现在磁盘、负载怎么样？
```

链路是这样的：

```mermaid
sequenceDiagram
  participant U as 你
  participant L as Shop Lead
  participant O as Fleet Ops
  participant D as dev-node agent
  participant P as prod-node agent
  U->>L: 问服务器情况
  L->>O: ask_bot（不等待）
  alt Fleet Ops 记忆里已有新鲜信息
    O-->>L: 直接回答（Completion update）
  else 不清楚
    O->>D: delegate_task 采集 hostname / uptime / df
    O->>P: delegate_task 采集
    D-->>O: 远程 agent 报告
    P-->>O: 远程 agent 报告
    O-->>L: 汇总回答（Completion update）
  end
  L-->>U: 转告结论
```

- Shop Lead 用 `ask_bot` 给 Fleet Ops 发消息，你能看到一张交接卡，点开就是 Fleet Ops 的对话；
- Fleet Ops 记得就直接答；不记得就对自己的 ops 采集点 `delegate_task`，现场收集；
- 报告回到 Fleet Ops 的对话。Fleet Ops 每答完一轮，答复都会以 **Completion update**（一条来自另一个 agent 的消息）自动推回 Shop Lead 的对话；
- Fleet Ops 会用 `update_project_notes` 把结论记下来，下次同样的问题可以直接回答。

运维模板的常驻指令里已经写好了“先查记忆、不够再采集、只读命令”的规矩，不用你额外交代。

---

## 8. 场景七：Bot 构建器在任意节点上建 project / workspace / agent

Bot 构建器是机群管理员，可以直接说：

| 你说 | 它用的工具 |
| --- | --- |
| “给我看看整个机群：每台机器上有哪些项目，各归哪个 bot” | `fleet_overview` |
| “在 prod-node 上把 /srv/billing 建成项目，关联给 Billing Lead” | `create_project` + `link_to` |
| “在 test-node 的 shop 上开个 hotfix 分支的 workspace” | `create_workspace` |
| “在 prod-node 的 billing 里开个 agent 看看日志目录” | `delegate_task`（`host` + `workspace`，不需要事先关联） |

---

## 9. 设置面板速查（Bot 设置 → 自动化 → 项目）

| 区块 | 作用 |
| --- | --- |
| **已关联项目** | 每个副本的节点、路径、环境、状态（正常 / 节点离线 / 已失效）。点开可以改环境标签、用途、笔记、权限（**启动 Agent** / **创建工作区**），也可以 **检查**、**解除关联** |
| **查找项目** | 跨节点搜索，按 git remote / 目录名分组，**关联** 或 **全部关联** |
| **远程 Agent** | 这个 bot 在各节点上开的 agent，以及它们的状态 |
| **项目动态** | bot 的派发结果，以及人在节点上的直接操作 |
| **机群管理员** | 是否允许这个 bot 管理所有节点和其他 bot 的项目 |

---

## 10. 常见问题与限制

- **节点离线怎么办？** 派发账本存在控制端，`list_my_agents` 照样能看。节点掉线约 1 分钟后，bot 会收到一条“节点离线”报告；节点恢复后会继续对账（每 20 秒一次），agent 干完了照样补发报告。
- **重复派发？** bot 重试时会带上同一个 `request_key`，同一个任务不会被开两次。
- **权限是安全边界吗？** 不是。**启动 Agent** / **创建工作区** 开关和机群管理员只是防止 bot 误操作的护栏。能连上节点的人本来就能直接操作节点，节点本身的访问控制请在 Paseo 层面做。
- **在节点上直接继续 bot 开的 agent？** 可以，但这个 agent 的报告已经结算过，后续对话不会再回推，只会作为 agent 级动态出现。
- **巡检延迟：** 直接操作大约 60 秒后才会出现在动态里。关联建立的那一刻会立即记下基线，所以关联之前的历史不会刷屏，关联之后的操作也不会漏。
- **报告去哪了？** 报告会进入发起派发的那个 bot 对话，不进 Inbox。对话被归档的话，报告会标记为无法投递，可以在 **远程 Agent** 里查看结果。
- **删除 bot 后：** 它的项目关联会被自动清理，节点上的 project 和 workspace 不受影响。
- **导出 / 导入 bot：** 关联和机群管理员权限都不会随 bot 导出，它们只属于这台控制端。
