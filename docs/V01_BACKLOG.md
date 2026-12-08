# AI WorkHub V0.1 — 问题闭环状态与 V0.2+ 延后事项清单

## 1. 阶段闭环与独立复验状态汇总（截至正式发布 `v0.1.0`）

> **正式发布结论（A — Release Go）**：经第三方独立发布复验与 ChatGPT 综合核验，`RC-01` 至 `RC-04` 全部发布阻塞 P1 已正式关闭，五项 P2 改善通过，V0.1 正式发布于 Tag `v0.1.0`（Commit `5a81f0535e8ca2941ad316973834acb1c4c7007d`）。后续仅在必要时处理实际使用缺陷，不扩大 V0.1 功能范围；V0.2-A 继续在独立隔离目录 `D:\Workspace\AIWorkHub\v0.2a-t3bridge\` 开展。

| 编号 | 说明 | 工程整改版本 | 独立复验状态（截至已冻结裁决） |
| --- | --- | --- | --- |
| Phase 0.5-B R1/R2 P0-P1 | 取消隐式登录、回环监听、内存 Bearer 鉴权与双端凭据隔离、原位原子预检/回滚、单调序列与空库重授语义 | Phase 0.5-B R1/R2 | Astra & ChatGPT 复验通过（已进入 V0.1） |
| R2-01 | 合法将 Issue 在同公司不同 Project 间移动后，保留历史事件与实体原 `project_id` 并在备份恢复时正确通过 | V0.1-A | Astra V0.1-A 复测通过 |
| R2-02 | 全链路统一 `(companyId, eventId)` 复合事件主键并在 `v0.1` Bundle 显式记录 `eventMeta.companyId`（兼容导入 `r1`） | V0.1-A | Astra V0.1-A 复测通过 |
| V0.1-B/C Workbench 缺陷修复 | 创建实体表单与 `refreshAll()` 异步时序同步、会话连续创建旧 Token 框清理、`human.task.handoff_recorded` 载荷契约对齐、新建任务自动预选下拉框 | V0.1-C | Edge E2E 复验通过 |
| `RC-02` 与五项 P2 (`P2-A`–`P2-E`) | Inbox 审批准独立及收尾、`review-and-approve` 原子接口、自动轮询与 `stale` 提示、交接展示、503 草稿保留、诚实 `toolVersion`、PS 5.1/7 UTF-8 编码 | V0.1-RC2 | **Astra RC2 & RC3 独立复验确认关闭（零回归）** |
| `RC-01`（WP1 主体） | 权威任务状态校验、原生移动后直接配对备份、PG 交叉一致性验证及两代持久化空库恢复 | V0.1-RC3 | **Astra RC3 独立复验正式关闭（ChatGPT 确认关闭）** |
| `RC-03`（WP2） | 实例生命周期状态机、冷启动超时/部分失败回滚、精确多因子进程归属、独立只读观察者与外部共享 PG 保护 | V0.1-RC3 | **Astra RC3 独立复验正式关闭（ChatGPT 确认关闭）** |
| `RC-04`（纯缓存与真实业务边界） | RC3.1 通过真实业务表判定、只读零写库、事务内清理可重建缓存及统一托管范围彻底收敛；`test:rc31` (10/10) 与连续两次 `test:e2e` 通过 | V0.1-RC3.1 / `v0.1.0` | **第三方独立复验与 ChatGPT 综合核验正式确认关闭（A — Release Go）** |

---

## 2. 非阻塞延后事项（P2 / P3）及后续演进路线

| 优先级 | 编号 | 描述 | 计划阶段 |
| --- | --- | --- | --- |
| P2 | P2-01 | Windows `.cmd` 批处理命令行转义对含双引号及 `<`/`>` 重定向字符的 XSS 调试参数存在 `cmd.exe` shell 限制；常规中文/英文业务字符串及直接调用 `node src/cli.mjs` 不受影响 | V0.1.x / V0.2 |
| P2 | P2-02 | Inbox 与 Timeline 分页及服务端多条件查询（应对个人长期数千条 Trace 累积场景） | V0.2 |
| P2 | P2-03 | Web UI 图形化双端一站式还原向导（当前已正式提供 `scripts/restore-paired.ps1` CLI 闭环与 Web UI 单端扩展还原） | V0.2 |
| P2 | P2-04 | 统一表单内暴露 `stageLabel`、自定义 `taskMeta`、Bundle 个人已读标记跨还原同步及单会话多交付路径列表可视化 | V0.1.x / V0.2 |
| P3 | P3-01 | V0.1-B/C 对话上下文中多个外部工具插件适配器（ChatGPT / Codex / Workbuddy / DSH 专用触发器与自动轮询桥梁） | V0.2 AI Workflow Orchestrator |
| 演进 | V3 / V4 | 经验库与可复用技能引擎（V3 Experience & Skills Engine）及自迭代改进系统（V4 RSI Engine） | V3 / V4 |
