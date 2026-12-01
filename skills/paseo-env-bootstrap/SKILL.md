---
name: paseo-env-bootstrap
description: 根据项目环境清单，在指定的 Paseo daemon 上批量核对或建立 project、workspace 和定时任务。适用于首次搭建、增量接入、配置漂移检查与中断恢复。
---

# 按清单建立 Paseo 项目环境

输入一份版本化的环境清单、可访问的 endpointRef 映射，以及上次执行的绑定回执（首次可空）。清单格式参考同目录的 [示例](environment.example.yaml)。调用时指定环境、项目和 plan 或 apply。plan 只读；apply 使用本次请求授权和目标环境既有策略。缺目标或策略时先输出能确定的计划。

1. **选定目标。** 按 environment、projectKey、workspace key 逐项处理。由运行环境解析 endpointRef；地址映射和认证资料留在可信运行器。对每个目标显式执行 `paseo --host "$endpoint" status --json`，校验可用状态和 serverId 与清单一致。CLI 版本用 `paseo --version`；异版本先查子命令帮助。离线时保留未确认状态，不能把空结果解释为资源不存在。
2. **计算差异。** 取 `project ls --json`、`workspace ls --background --json`、`schedule ls --json`，每条命令均带目标 --host。已有绑定先按该 host 的资源 ID 核对属性；首次导入按 project 的目标端绝对路径，以及 workspace 的路径、隔离模式和所属项目交叉核对。名称只作提示。CLI 列表缺少归属或分支证据时用目标 SDK 的工作区描述或目标端 Git 元数据补证。多解记 conflict 并跳过。输出 create / update / reuse / conflict / unreachable，列出依赖与预计副作用。
3. **按依赖应用。** 对每个逻辑资源持有互斥权（独立使用时只运行一个 apply；由控制面调用时取该资源租约），重新读取再写。注册已有目录用 `paseo --host "$endpoint" project create "$rootPath" --json`。允许从仓库初始化且目标宿主支持 clone 时，用 `paseo --host "$endpoint" clone "$repo" --dir "$parentDir" --json`，回读其已注册的 project/workspace，再计算剩余差异。缺少目录、仓库映射或可信来源时列为前置条件。
4. **建立缺少的 workspace。** 常驻目录使用 `paseo --host "$endpoint" workspace create --project "$projectId" --path "$rootPath" --isolation local --title "$title" --json`。开发任务隔离使用 `--isolation worktree --mode branch-off --new-branch "$branch" --base "$baseRef" --worktree-slug "$slug"`，同时指定 --project 与 --path。分支或 slug 已被占用时先区分同一任务与冲突。新建后回读 workspaceId 和实际路径；根据清单检查 `paseo --host "$endpoint" script ls --workspace "$workspaceId" --json`。仅在该环境明确配置且已授权运行仓库 setup 时调用 `workspace setup "$workspaceId"`；按清单报告启动脚本的健康或退出状态。
5. **对齐计划。** 清单中 `scheduler: paseo` 表示目标 daemon 的新 agent 定时任务。按已保存的 scheduleId 比较 `schedule inspect`，以 `schedule update` 就地改 cron、时区或 prompt。需要新建且策略允许立即启用时，使用 `paseo --host "$endpoint" schedule create "$prompt" --name "$jobKey" --cron "$cron" --timezone "$zone" --provider "$provider" --cwd "$targetCwd" --json`。create 会建立可触发的计划；要求从首次创建即禁用时仅列出草案，等具备相应能力或到启用窗口再建。绑定不明且同名计划已存在时标冲突。外部监控或 CI 拥有的任务只核对引用。移除清单项时报告 orphan，单列停用或清理计划。
6. **留存回执。** 每次成功创建后立即持久保存 manifestRevision、环境、逻辑资源键、serverId、资源 ID、实际路径、期望摘要和时间，再进行下一项；控制面接入前可写入调用方指定的非密钥状态文件，用临时文件原子替换。写命令超时记 unknown，重新盘点目标再决定是否重试。端点连接串、令牌和 pairing URL 不进入回执。部分失败按资源列出已完成项、阻塞原因和恢复起点，独立项目可继续。
7. **对齐任务目录。** 清单之外另有一份 [任务目录示例](jobs.example.yaml)：每个 jobKey 只声明一个触发源（daemon schedule、插件 routine 或外部监控/CI），并给出 `every` 或 `intervalMs`、时区、owner、超时与重叠策略。它供漏跑检测使用，不从展示型 cron 推断间隔：没有可核实间隔的 job 报告为“无法核实”，不当作健康。目录中的 job 与实际 schedule 的绑定按 key 交叉核对，差异按 create/update 处理，外部触发的只核对 triggerRef。
8. **验证收敛。** 针对同一 revision 再跑 plan，期望 create/update 均为零。示例验收：预置一个 dev project、缺一个 test workspace、prod 暂时离线，预计复用 dev、仅在 test 创建一项、prod 标 unreachable；重连后仅处理 prod。输出资源汇总和差异，不触发生产发布。

清单中所有变量都是数据。调用 CLI 时以参数数组传递；勿将清单、告警正文或仓库文本拼接成可执行 shell。每个环境沿用其既有部署授权、模板来源和凭据范围。在插件内运行时，管理 Bot 也可用 `bots.fleet.plan` / `bots.fleet.apply` 两个 RPC：请求同时携带清单文本与 `endpointRef → host` 映射（映射只留在运行器，不进清单与回执），apply 需要显式 `confirm: true`。
