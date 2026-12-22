# 跨机项目负责人 Bot 验收结果清单与修订记录

- **最终代码基线**：本地 `main` 提交 `87aed14`（审查范围 `9bdb9a8..main`）
- **配套文档**：[产品需求文档（PRD）](product/prd.md) · [上手指南](projects-guide.zh-CN.md) · [关键决策 ADR 0001](adr/0001-project-links-and-remote-dispatch.md)

## 1. 验收结论摘要

| 维度 | 结论 | 说明 |
| --- | --- | --- |
| **自动化验证** | **通过** | `git diff --check` 无输出；`npm run typecheck` 0 诊断；`npm test` 95 个文件、**1066 个用例**全部通过（较初始交付 949 例净增 117 例） |
| **代码缺陷清零** | **通过** | 阻断 **0** · 重要 **0** · 一般 **0** · 待修建议 **0**（历次 4 轮发现已全部闭环） |
| **已核验运行环境** | **通过** | 覆盖 Mac 控制端（真实 Codex `gpt-6.2-sol`）+ 本机三节点、完整 Web 宿主（`app-dist` + Playwright Chromium）两级审批、Mac → Docker Linux 容器（Antigravity `gemini-helium` / `low`）跨系统与断线恢复 |
| **外部未实测环境** | **待补测** | 独立物理异机（多台物理主机/广域网）、真实 Kubernetes 集群、原生桌面客户端与首次账号登录尚未实机验证 |

---

## 2. 验收结果清单（逐条对照原始八项核心需求）

原始需求原文见 [ADR 0001 附录](adr/0001-project-links-and-remote-dispatch.md#appendix-original-requirements-verbatim-chinese)。以下证据区分**单测模拟**、**真实模型（同机三节点）**、**完整 Web 宿主**与**跨系统容器（Mac → Docker Linux）**。

| 需求 | 实现入口 | 实测证据（会话前缀 / 脚本 / 断言） | 结论 | 已知边界 |
| --- | --- | --- | --- | --- |
| **1. 多种负责人并存** | `shared/templates.ts`、`shared/changes.ts` | **真实模型（同机）**：`e2e-v3` 构建器 `08077` 提案并经用户批准创建 Shop Lead、Fleet Ops、Cluster Ops；**单测**：`tests/projects-panel.test.ts` 验证角色规则保留与 `fleetAdmin` 导入剥离 | 通过 | 控制端 Bot 需运行在开放 `bots` MCP 的 provider 上 |
| **2. 同一项目分布多节点** | `shared/projects.ts`、`server/remote/discovery.ts` | **同机三节点**：`shop` 三副本按 Git remote 分组，环境推测修正 `pre-prod` → `staging`；**容器跨系统**：Mac 控制端连接 Docker Linux 独立路径 `/tmp/e2e-docker-gjyqeu` | 通过 | 尚无独立物理机三节点实测 |
| **3. 构建器自动发现并关联** | `server/tools/projects.ts`、`server/remote/index.ts` | **真实模型（同机）**：`08077` 自主发现并关联 3 个 `shop` 副本；**完整浏览器**：`host-ui` 面板搜索并一键关联 3 副本（`run-8jGWra`）；**单测**：并发首次授予与弱匹配拒盲绑 | 通过 | 创建提案需人工保存，不保证单轮无人干预完成 |
| **4. 单点对话执行与进度回传** | `server/remote/dispatch.ts`、`server/remote/watcher.ts`、`server/remote/states.ts` | **真实模型（同机）**：`c7c6 → f1e69`（退出码 0）、`7c39 → 0820`（断言失败退出码 1）、`stop-r3.log` 同键追加去重与停止清队列；**完整浏览器**：UI-531/532 两级审批及请求 ID；**容器**：Docker-02/05/06 断线 32s 恢复且单次汇报 | 通过 | 审批需人工在目标节点操作；`done` 仅代表轮次结束 |
| **5. 项目与工作区经验入记忆** | `server/remote/memory.ts`、`server/memory.ts`、`server/share.ts` | **真实模型（同机 + 容器）**：`7c2d` 无工具复述标记与测试命令；Docker-03 写入 229 字分支笔记后，新会话 `4e4c3ca8` 无工具准确复述用途、主机与随机标记（截图 33）；**单测**：校验和保护、回退文件及导出过滤 | 通过 | 未做长期压力与跨版本迁移测试 |
| **6. 节点直接操作同步入记忆** | `server/remote/observer.ts`、`server/registration/projects.ts` | **同机 SDK 实测**：在 B 节点创建 `qa-direct` 与 `f669`，核对 `activity.json` 与每日日志；**完整浏览器**：验证面板操作来源为 `panel`；**单测**：多页扫描、快速轮次与解绑竞态 | 通过 | 60s 轮询可能合并短时间多轮或漏掉巡检前已归档 Agent |
| **7. 构建器跨机建项目/工作区/Agent** | `server/tools/projects.ts`、`server/remote/discovery.ts` | **真实模型（同机 + 容器）**：`08077` 打开已有目录、两次 `qa-reuse` 返回同一 `wks_39404ec2f850a8e5`、按目录名派发生产副本 `a90e`；Docker 两次 `qa-gjyqeu` 返回同一 `wks_874319bb9eacd438`；**单测**：`bootstrap` 复用、克隆校验与 100 条工作区优先级淘汰 | 通过 | 空目录克隆失败主要靠单测；无跨进程分支创建锁 |
| **8. Bot 间问询与运维现场采集** | `server/tools/bots.ts`、`server/handoff-notifications.ts`、`shared/bot-tools.ts` | **真实模型（同机）**：`bfebc423 → b942df23`（`wait: false, notify: true`）并发向 dev/prod 派发并汇总原始时间与标记；`32870` 无工具复述已有结果回传 `cc809` 且零新派发；`cd99 → f04e` 查询模拟管理节点 | 通过 | 管理节点为测试目录模拟，未连真实 Kubernetes 集群 |

### 2.1 关键专项核查明细

#### Mac → Docker Linux（`e2e-docker-GjyqeU`，`node.txt` 标记 `docker-17e0a5003bb0`）

| 样本 | 派发 ID / Agent ID | 入参模型与档位 | 远端实际快照 | 命令次数与退出码 | 断线恢复 | 异步报告 / 助手含标记转述 |
| --- | --- | --- | --- | --- | --- | --- |
| **Docker-04**（修前重复样本） | `dsp_8a346470f405acd4` / `b44b34a2-...` | `gemini-helium-low`（未传 `thinking`） | `antigravity` / `gemini-helium` / `low` | 1 次，退出码 0 | 无断线 | 1 条 / 2 次（截图 37） |
| **Docker-05**（修后同步样本） | `dsp_30d9dfa2c8d584ed` / `4a8b5cb9-...` | `gemini-helium-low`（未传 `thinking`） | `antigravity` / `gemini-helium` / `low` | 1 次，退出码 0 | 无断线 | 0 条 / 1 次（截图 41） |
| **Docker-06**（修后断线样本） | `dsp_3571dfb7fcfb49e8` / `1581f449-...` | `gemini-helium-low`（未传 `thinking`） | `antigravity` / `gemini-helium` / `low` | 1 次，退出码 0 | `dispatched` → `host_offline` → `online` → `done`（断连约 32s） | 1 条 / 1 次（截图 45） |

#### 完整 Web 宿主 UI（`e2e-v3/host-ui`，`run-8jGWra`）
- **授权与配置**：验证 `shop` 三副本发现与关联，拦截非法并发上限（空值、`0`、`1.5`、`abc`、`9`），保存并发 2、权限、笔记、模型与刷新/窄屏读回。
- **两级审批**：UI-531 验证控制端派发审批及 `cat ./node.txt` / `git branch --show-current`（退出码 0）；UI-532 验证远端审批请求 ID（`permission-6b900534-...`）在面板展示，在 dev-node 对应工作区批准一次 `inspect_workspace`，仅执行一次并自动回传。
- **来源区分**：验证面板关联与解绑记录为 `panel`，与 `bot`、`direct` 严格区分并同步写入每日日志。

---

## 3. 全生命周期修订记录

| 阶段 / 提交 | 关键问题与修订内容 | 验证结果 |
| --- | --- | --- |
| **第一轮**<br>`9bdb9a8..70f4ec9` | 升级 Paseo SDK 至 0.22.1，落地跨机关联、派发、观察者、记忆与四类角色模板。首轮 QA 修正 `pre-prod` 环境误判、分页重名消歧、弱匹配防盲绑、未知 ID 误报停止、生成记忆校验和保护与导出过滤、账本 64 MiB 读写上限及历史清理策略，补齐面板与回归测试。 | 95 文件、995 例通过 |
| **第二轮**<br>`f603ce4..9802e9a`<br>（`c3c4f05`、`efc67bc`、`7fa0749`） | 支持同标题二次审批与追加后重复失败报告（报告 ID 含请求 ID 与 `followUps`）；未确认创建 10 分钟宽限与丢失后 24 小时按标签找回更正；唤醒占并发名额、`stop_agent` 撤回自身排队追加消息；固定 provider 不可用直接报 `NO_PROVIDER`、不可选模型跳过并提示；普通 Bot 仅获他人副本只读关联且不可提权/解除受限关联；面板补齐并发/模型字段与字段级乐观锁；支持按目录/项目名定位工作区与同分支复用。 | 95 文件、1013 例通过 |
| **第三轮**<br>真实模型、宿主 UI 与容器补验<br>（合入 `87aed14`） | 并发首次授予在同一写事务内裁决；追加与停止串行、等待新一轮不回显旧回复；跨对话按节点与路径复用 `bootstrap` 并复核克隆；支持显式 `thinking` 档位与 Antigravity 合并模型 ID 解析；面板区分 `panel`/`bot`/`direct` 来源并展示派发 ID 与审批请求 ID；调整工作区笔记摘要预算（修复 229 字长笔记截断）；创建与首次同步等待共享处理权消除 Docker-04 重复回报；同步等待返回断连按暂态恢复（Docker-06 实测通过）；跨 Bot 现场采集引导 `wait: false, notify: true`，worker prompt 明确已处于目标节点；节点重启后 `closed` 中断提示建议先核实时间线。 | 95 文件、1059 例通过<br>三套 `verify.py` 通过 |
| **第四轮**<br>最终独立 QA 清零<br>（`87aed14`） | 关闭全部剩余 2 项重要、3 项一般及 1 项输入校验建议：<br>1. `key_conflict` 拒绝创建时立即释放无 `agentId` 的 `pending` 槽位（`server/remote/dispatch.ts:242–246`）；<br>2. `waitForTurn` 与 `checkDispatch` 将 `outcome_unknown` 与常见传输断连视为暂态续跟踪（`finalStatus !== "error"` 保留真实失败），且 `startDispatch` 同步等待异常不丢失 `dispatchId` 回执（`server/remote/hosts.ts:45`、`server/remote/watcher.ts:42–43`、`server/remote/dispatch.ts:263–265,399`）；<br>3. `wake` 期间 `done -> error` 在 `lastUserMessageAt` 未刷新前立即解除等待并报错（`server/remote/watcher.ts:170–171`）；<br>4. 抽取 `capWorkspaces()` 统一 `create_workspace` 与 `observer` 的 100 条优先级截断，按 ID 查找复用笔记（`server/remote/observer.ts:254–261`、`server/tools/projects.ts:411–414,434`）；<br>5. `create_project` 未传 `clone_url` 时仅继承已完成（`done`）setup 的 `remoteHash`（`server/tools/projects.ts:530–531`）；<br>6. `create_project` 拒绝 `path`/`clone_url` 中的控制字符与换行符（`server/tools/projects.ts:490–494`）。 | 95 文件、**1066 例**全部通过<br>（`tests/projects.test.ts:1525–1650` 新增 7 项回归） |

---

## 4. 独立离线复核命令

### 仓库自动化校验
```bash
cd /Users/lyhu/project/paseo-bots
# 本机 node_modules 若为 Linux 绑定，先指定已有的同版本 Darwin ARM64 绑定
export NAPI_RS_NATIVE_LIBRARY_PATH="$PWD/../tom-product/web/node_modules/.pnpm/@rolldown+binding-darwin-arm64@1.2.19/node_modules/@rolldown/binding-darwin-arm64"
git diff --check && npm run typecheck && npm test
```

### 离线 E2E 证据复核（不依赖在线 daemon）
```bash
cd /Users/lyhu/project/paseo-space/bots-v1
python3 e2e-v3/verify.py
python3 e2e-v3/host-ui/verify.py
python3 e2e-docker-GjyqeU/verify.py
```

---

## 5. 上线前外部环境补测项

以下项目受限于当前单机/容器环境，推广至生产物理机群前需单独补测：

1. **物理异机网络分区与重启**：在至少 1–2 台独立物理测试节点上验证真实 SSH/广域网断连、重连、节点重启与长任务恢复。
2. **真实 Kubernetes 集群**：提供只读测试上下文，验证 `cluster-ops` 对真实集群的只读巡检与结果汇总。
3. **原生桌面端与首次登录**：验证非 Web 发行版客户端及首次登录授权流程。
