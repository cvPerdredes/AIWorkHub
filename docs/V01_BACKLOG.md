# AI WorkHub V0.1 — 已关闭问题与 V0.2+ 延后事项清单

## 1. 本阶段已彻底关闭事项（P0 / P1）

| 编号 | 说明 | 闭环版本 |
| --- | --- | --- |
| Phase 0.5-B R1/R2 P0-P1 | 取消隐式登录、回环监听、内存 Bearer 鉴权与双端凭据隔离、原位原子预检/回滚、单调序列与空库重授语义 | Phase 0.5-B R1/R2 |
| R2-01 | 合法将 Issue 在同公司不同 Project 间移动后，保留历史事件与实体原 `project_id` 并在备份恢复时正确通过 | V0.1-A |
| R2-02 | 全链路统一 `(companyId, eventId)` 复合事件主键并在 `v0.1` Bundle 显式记录 `eventMeta.companyId`（兼容导入 `r1`） | V0.1-A |
| V0.1-B/C Workbench 缺陷修复 | 创建实体表单与 `refreshAll()` 异步时序同步、会话连续创建旧 Token 框清理、`human.task.handoff_recorded` 载荷契约对齐、新建任务自动预选下拉框 | V0.1-C |
| V0.1-RC1 便携性与验收补全 | 日常 `.ps1` 相对路径默认定位、`v01-browser-e2e.test.mjs` 补全全部 5 视图截图、真实 CLI 主动汇报证据 JSON、`restore-workhub.ps1` 与隔离 `git archive` 验收支持 | V0.1-RC1 |
| V0.1-RC2 四项 P1 与五项 P2 | 关闭 `RC-01`（官方双端持久恢复 CLI `restore-paired.ps1`）、`RC-02`（Inbox 审批准收尾与 `review-and-approve`）、`RC-03`（实例归属核验启停）、`RC-04`（浏览后幂等恢复归一化）及 `P2-A`–`P2-E` | V0.1-RC2 |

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
