# AI WorkHub V0.1 — 产品功能完成情况及原始需求对照矩阵

**目标交付基线**：Git Annotated Tag `v0.1-rc1`（工程仓库 [workhub](file:///D:/Workspace/AIWorkHub/workhub)）  
**上游锁定基线**：Paperclip `v2026.1202.0`（commit `1ffe1fecb0d2dab06987d89069fe502842f75d9b`，Core `0` 修改）  
**工作模式**：External-first（`HEARTBEAT_SCHEDULER_ENABLED=false`、`Managed Mode = disabled`）

---

## 1. V0.1-A：工程基线固化与 R2-01/R2-02 缺陷关闭

| 需求项 | 实现与交付证据 | 对应文件 / 入口 | 验证测试与状态 |
| --- | --- | --- | --- |
| A0. 独立干净工程仓库 & 锁文件 | 独立 Git 仓库、`package-lock.json`、`.gitignore` 隔离运行时数据与凭证 | [package.json](file:///D:/Workspace/AIWorkHub/workhub/package.json)、[package-lock.json](file:///D:/Workspace/AIWorkHub/workhub/package-lock.json) | **已关闭**（Astra `v0.1-a` 复测 `A — Go`） |
| A1. `R2-01` 跨项目移动恢复一致性 | 以 `(company_id, issue_id)` 为任务锚点，保留历史 `project_id` 事实；跨公司/悬空仍拒 `409` | [service.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/service.mjs) | `npm run test:invariants` **19/19 PASS** |
| A2. `R2-02` `(companyId, eventId)` 复合事件键 | 统一 `eventCompositeKey`，升级 Bundle `v0.1`（兼容 `r1` 导入） | [service.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/service.mjs) | `npm run test:invariants` **PASS** |
| A3. 时钟修复 & 组合恢复不变量 | 隔离墙钟/固定时钟会话，补充 16+3 项组合恢复闭环验证 | [r2-remediation.test.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/r2-remediation.test.mjs)、[v01a-restore-invariants.test.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/v01a-restore-invariants.test.mjs) | `test:r2` **14/14**、`test:invariants` **19/19 PASS** |

---

## 2. V0.1-B：桌面工作台、CLI 生态与日常运维体系

| 需求项 | 实现与交付证据 | 对应文件 / 入口 | 验证测试与状态 |
| --- | --- | --- | --- |
| B1. Dashboard 个人任务总览 | KPI 卡片、Tasks At-a-Glance、Actionable Inbox & Approvals、任务详情（参与者/会话/Run/Artifact/Trace v0.2.1）及人工 Progress/Handoff | [index.html](file:///D:/Workspace/AIWorkHub/workhub/web/index.html)、[app.js](file:///D:/Workspace/AIWorkHub/workhub/web/app.js) | `npm run test:e2e`（Edge 实测 + [v01-dashboard.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-dashboard.png)） |
| B1. Projects & Tasks 创建与管理 | 创建个人 Workspace（Company）、Project、Task（category/stage/nextAction），移动项目/更新状态，`local-board` 自动补齐 | [server.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/server.mjs)、[paperclip-client.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/paperclip-client.mjs) | `npm run test:e2e`（[v01-projects-tasks.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-projects-tasks.png)） |
| B2. 多角色协同绑定 | 支持 `planner`、`executor`、`reviewer`、`ai_reviewer`、`observer`、`human_owner` 绑定与吊销 | [db.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/db.mjs)、`POST /v1/issues/:id/participants` | `npm run test:e2e` & `test:invariants` |
| B2. 外部工具会话与来源证明 | 记录 `toolType`/`threadId`/`deviceId`/`workdir`/`deliverableLocation`，自动追踪 `statusSource`（`manual_registration` → `agent_reported`） | [db.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/db.mjs)、[service.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/service.mjs)、`GET /v1/agents` | `npm run test:e2e`（[v01-agents-tools.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-agents-tools.png)） |
| B3. Inbox 收件箱与已读工作流 | 汇总待人工审阅/审批、Run 完成/阻塞/陈旧通知，支持筛选、单条/全部已读及未读计数徽标 | `inbox_read_state`、`GET /v1/inbox`、`POST /v1/inbox/*/read` | `npm run test:e2e`（[v01-inbox-approval.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-inbox-approval.png)） |
| B3. Timeline & UI 备份恢复 | 全局与按任务过滤 Trace 时间线、真 `.json` 下载、SQLite 热备及上传预检/恢复（`needs_reauthorization` 重授） | `GET /v1/timeline`、`GET /v1/traces/export?download=1` | `npm run test:e2e`（[v01-timeline-backup.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-timeline-backup.png)） |
| B4. CLI 增强与复用 Skill | 支持 `login`/`status`/`report`/`publish-artifact --file`（SHA-256）/ `ai-review`/`handoff`/`backup`/`restore`，严格禁用明文 `--token` | [cli.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/cli.mjs)、[workhub.cmd](file:///D:/Workspace/AIWorkHub/workhub/bin/workhub.cmd)、[SKILL.md](file:///D:/Workspace/AIWorkHub/workhub/skills/workhub-report/SKILL.md) | `npm run test:e2e` + [antigravity-active-reporting.json](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/antigravity-active-reporting.json) |
| B5. Windows 日常运维与双端备份 | Owner 初始化、非提权 Paperclip + WorkHub 启动/状态/停止脚本、WorkHub+PG 配对备份与恢复核验脚本（全部支持相对路径可移植） | `scripts/init-owner.mjs`、`start/status/stop-workhub.ps1`、`backup-all.ps1`、`backup-paperclip-pg.mjs`、`restore-workhub.ps1` | 全量实测 + `npm run test:e2e` |

---

## 3. V0.1-C：端到端验收、真实工具证据与安全边界

| 需求项 | 实现与交付证据 | 对应文件 / 入口 | 验证测试与状态 |
| --- | --- | --- | --- |
| C1. `npm run test:e2e` 缺口补齐与实跑 | 弥补 Astra 在 `v0.1-a` 发现的 `test:e2e` 缺失问题；11 步 Edge 真实浏览器全链路通过且隔离 `git archive` + `npm ci` 验证可用 | [v01-browser-e2e.test.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/v01-browser-e2e.test.mjs) | `npm run test:e2e` **PASS (`pass: true`)** |
| C2. 安全与凭据隔离回归 | 无 Cookie 内存 Bearer、双向 Token 角色隔离、严格 CSP (`style-src 'self'`)、XSS DOM/Storage 零注入、`heartbeatRuns = 0` | [r1-remediation.test.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/r1-remediation.test.mjs)、[r2-remediation.test.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/r2-remediation.test.mjs)、[v01-e2e-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/v01-e2e-report.json) | 1187 次 Paperclip 请求 `0` 泄露、`xssImgCount = 0` |
| C3. 配对灾备与独立验收包 | 生成 5 大交付文档、5 视图截图、真实汇报记录与轻量化 `AIWorkHub_V01_ReleaseCandidate_ReviewPack.zip` | [V01_ACCEPTANCE_REPORT.md](file:///D:/Workspace/AIWorkHub/workhub/docs/V01_ACCEPTANCE_REPORT.md)、[ASTRA_ACCEPTANCE_HANDOFF.md](file:///D:/Workspace/AIWorkHub/workhub/docs/ASTRA_ACCEPTANCE_HANDOFF.md) | 全部通过、待 Astra 终验 |
