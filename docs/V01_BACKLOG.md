# AI WorkHub V0.1 — 已关闭问题与 V0.2+ 延后事项清单

## 1. 本阶段已彻底关闭事项（P0 / P1）

| 编号 | 说明 | 闭环版本 |
| --- | --- | --- |
| Phase 0.5-B R1/R2 P0-P1 | 取消隐式登录、回环监听、内存 Bearer 鉴权与双端凭据隔离、原位原子预检/回滚、单调序列与空库重授语义 | Phase 0.5-B R1/R2 |
| R2-01 | 合法将 Issue 在同公司不同 Project 间移动后，保留历史事件与实体原 `project_id` 并在备份恢复时正确通过 | V0.1-A |
| R2-02 | 全链路统一 `(companyId, eventId)` 复合事件主键并在 `v0.1` Bundle 显式记录 `eventMeta.companyId`（兼容导入 `r1`） | V0.1-A |
| V0.1-B/C Workbench 缺陷修复 | 创建实体表单与 `refreshAll()` 异步时序同步、会话连续创建旧 Token 框清理、`human.task.handoff_recorded` 载荷契约对齐、新建任务自动预选下拉框 | V0.1-C |
| V0.1-RC1 便携性与验收补全 | 日常 `.ps1` 相对路径默认定位、`v01-browser-e2e.test.mjs` 补全全部 5 视图截图、真实 CLI 主动汇报证据 JSON、`restore-workhub.ps1` 与隔离 `git archive` 验收支持 | V0.1-RC1 |

---

## 2. 非阻塞延后事项（P2 / P3）及后续演进路线

| 优先级 | 编号 | 描述 | 计划阶段 |
| --- | --- | --- | --- |
| P2 | P2-01 | Windows `.cmd` 批处理命令行转义对含双引号及 `<`/`>` 重定向字符的 XSS 调试参数存在 `cmd.exe` shell 限制；常规业务字符串及直接调用 `node src/cli.mjs` 无此问题（后续可补充 PowerShell `.ps1` 包装或 `--payload-file`） | V0.1.1 / V0.2 |
| P2 | P2-02 | Inbox 与 Timeline 支持分页查询及服务端按时间窗/角色过滤，应对个人长期积累数千条 Trace 后的性能需求 | V0.2 |
| P2 | P2-03 | Paperclip PostgreSQL 与 WorkHub Bundle 的统一一站式 UI 还原向导（目前 Paperclip PG 通过 CLI 脚本备份与 `--restore-check`，WorkHub 支持 Web UI 与 CLI 还原） | V0.2 |
| P3 | P3-01 | V0.1-B/C 对话上下文中多个外部工具插件适配器（ChatGPT / Codex / Workbuddy / DSH 专用触发器与自动轮询桥梁） | V0.2 AI Workflow Orchestrator |
| 演进 | V3 / V4 | 经验库与可复用技能引擎（V3 Experience & Skills Engine）及自迭代改进系统（V4 RSI Engine） | V3 / V4 |
