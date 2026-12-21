# 跨机项目负责人第三轮修订 Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development. 按下列任务和验收条件追踪。

**Goal:** 关闭 9802e9a 独立验收的 B-1…3、H-1…5、M-1…3，收紧 E-1…5 的证据要求。
**Architecture:** 利用现有存储写事务决定权限、预占名额和去重。远端状态需要通过快照确认，重启后只依赖账本。工作区按节点、项目和分支串行处理。
**Tech Stack:** TypeScript、Zod、Vitest、Paseo SDK。
**Spec:** docs/adr/0001-project-links-and-remote-dispatch.md 原始需求附录及 docs/projects-guide.zh-CN.md。

## Global Constraints

不提交、不推送、不接触 6767、不修改全局配置或历史日志。只在本仓库工作树修改产品及测试，外部驱动另存新版本。各任务先写反例，运行对应 Vitest 用例观察旧实现失败，再修改、复跑并审查。全量验证使用交接文档第 3 节绑定。保留旧账本兼容性。

### Task 1 权限 B-1、B-2
- [ ] 在 server/remote/stores.ts 和 index.ts 内按副本在同一写事务决定其他负责人及 allow。tests/projects.test.ts 用 Promise.all 并发关联，断言仅一个可写。
- [ ] server/tools/projects.ts 与存储删除路径保护用户限制，普通 Bot 不得通过 force 或解绑再建移除限额及默认值。核实管理员、面板仍可操作，拒绝后笔记及授权保持。

### Task 2 派发 B-3、H-2、M-3
- [ ] server/remote/dispatch.ts、shared/projects.ts 与 watcher.ts 对追加消息原子占位，同键重放只发送和计数一次。模拟两次唤醒争一名额、与新建竞争、发送失败、重启及追加与停止交错。
- [ ] 停止后复查队列和快照。队列查询或撤回失败、持续运行、审批未解除都不能写 stopped。保留人工消息和后续重试路径，测试成功、失败、重试。

### Task 3 恢复 H-1
- [ ] server/remote/watcher.ts、states.ts 按标签有限期低频复查无 ID 的 lost，找到后调用 recoverLost 并消费快照。重新构造 watcher，确认只发一次更正和最终报告，已停止和过期记录不恢复。

### Task 4 路由、工作区和初始化 H-3…5、M-2
- [ ] server/remote/discovery.ts 按精确 ID、路径、其他候选消歧，跨类别冲突断言 AMBIGUOUS 且远端零创建。根目录不明时禁止猜主检出。
- [ ] server/tools/projects.ts 在同一控制端串行检查与创建；复用时更新目录、分支和归档状态，保留用户笔记并说明用途冲突。并行两个请求断言创建一次，失败后可重试。
- [ ] server/remote/dispatch.ts 按节点和规范化路径识别活跃初始化，跨对话复用，冲突不重复派发。克隆失败遗留空目录不得误报成功。验证原对话投递及终态重试。

### Task 5 模型 M-1
- [ ] server/remote/dispatch.ts 覆盖只设模型、无效模型、固定非默认模型和显式 provider。核对提示与实际 config.provider 一致，固定 provider 不可用仍拒绝。

### Task 6 证据与交付 E-1…5、S-1…3
- [ ] 在 e2e-v3/driver.test.ts 隔离新版驱动；核实仓库变化、按派发核对两台机器报告、审批 ID、队列前后值和模型。取消手写采集结论，区分脚本、模型和浏览器验收。不运行会修改外部配置的旧驱动。
- [ ] 更新 docs/projects-guide.zh-CN.md、docs/projects-qa-handoff.zh-CN.md，记录原反例、验证入口、实测范围、真实 MCP、异机断网重启和浏览器人工门槛。
- [ ] 复查 git diff，运行 npm run typecheck、npm test、git diff --check，记录残余风险。
