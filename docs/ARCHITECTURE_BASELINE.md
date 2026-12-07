# AI WorkHub V0.1 — 冻结架构基线说明

## 1. 版本与源码基线

- **工程仓库**：[D:\Workspace\AIWorkHub\workhub](file:///D:/Workspace/AIWorkHub/workhub)（独立 Git 仓库，主分支 `main`）
- **里程碑 Tags**：`v0.1-a`、`v0.1-b`、`v0.1-c`、`v0.1-rc1`、`v0.1-rc2`
- **上游 Paperclip 固定基线**：
  - Version：`v2026.1202.0`
  - Commit：`1ffe1fecb0d2dab06987d89069fe502842f75d9b`
  - 源码目录：`D:\Workspace\AIWorkHub\phase0\evidence\paperclip-source-v2026.1202.0`
  - Package Version：`0.3.1`
  - **Paperclip Core 修改数**：`0`

配置文件见 [paperclip-baseline.json](file:///D:/Workspace/AIWorkHub/workhub/upstream/paperclip-baseline.json)。

---

## 2. 冻结架构与核心边界

V0.1 采用：
**Paperclip Native UI + WorkHub 独立 Workbench UI + WorkHub Sidecar Extension Service + Paperclip PostgreSQL + WorkHub SQLite + 统一 CLI / REST 状态汇报协议 + Trace v0.2.1**。

关键约束：
1. **Paperclip Core 零修改**：所有任务治理、多角色参与者、成果版本、Review/Approval 与审计能力全部位于 WorkHub Sidecar。
2. **Task Authority Split**：Paperclip PostgreSQL 是 Company / Project / Issue 的权威主数据来源；WorkHub 独立管理 `task_role_bindings`、`external_sessions`、`external_runs`、`artifact_versions`、`task_workhub_meta`、`inbox_read_state` 与 `trace_events`。
3. **External-first & Managed Disabled**：强制 `HEARTBEAT_SCHEDULER_ENABLED=false` 与 `managedMode="disabled"`；所有回归均校验目标 Company `heartbeat-runs = 0`。
4. **严格回环监听**：默认仅允许 `127.0.0.1` / `::1` / `localhost` 绑定；非回环绑定在启动阶段即拒绝。

---

## 3. 安全与权限隔离边界

1. **Human Owner 身份**：
   - Owner 登录凭 `owner_accounts` + `scrypt` 哈希验证，禁止 Fail-open 隐式 `local-board` 自动签发。
   - Browser 会话令牌（`wh_own_...`）**仅存在于前端页面内存中**，通过同源 `Authorization: Bearer` 传递，**零 Cookie、零 Web Storage（`localStorage`/`sessionStorage`）、零 URL 传递**，确保跨端口运行 Paperclip（`3100`）与 WorkHub（`3210`）时浏览器凭证绝不自动泄漏到 Paperclip 源站。
   - **local_trusted 说明**：Paperclip 自身以单机 `local_trusted` 模式挂载于 `127.0.0.1:3100`；Paperclip 对外部完全不感知 WorkHub Owner 凭证，同时外部 Agent 凭证也绝不能调用 Owner 路由或 Paperclip 写接口。
2. **External Agent 身份与角色隔离**：
   - 外部 Agent 使用绑定到单一 `(issueId, principalId, role)` 的 `wh_ext_...` Token（服务端仅存 `SHA-256` 哈希）。
   - `executor` 不可调用 `ai.review.recorded`；任何外部 Agent 均不可提交人类审批、读写 Owner 视图或创建/移动任务。
   - `cli.mjs` 与 `init-owner.mjs` 均拒绝明文 `--token` / `--password` CLI 参数。
3. **Web UI XSS 与 CSP**：
   - WorkHub UI 采用严格 `Content-Security-Policy`（`default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'`）。
   - 零内联脚本、零内联样式、零 `innerHTML` 拼接；不可信链接经 `URL` 协议白名单校验（仅限 `http:`/`https:`）。

---

## 4. 数据契约与兼容基线

- **Trace 事件协议**：Trace `v0.2.1`（见 [trace-v0.2.1-revised.schema.json](file:///D:/Workspace/AIWorkHub/workhub/schemas/trace-v0.2.1-revised.schema.json)），事件全局与恢复复合键统一为 `(companyId, eventId)`。
- **备份 Bundle 格式**：`aiworkhub.trace-bundle.v0.2.1-v0.1`（`manifest.bundleVersion = "v0.1"`，包含 `eventMeta.companyId` 与 `taskMeta`），同时向后兼容导入 `aiworkhub.trace-bundle.v0.2.1-r1`。
- **历史跨项目移动保留（R2-01）**：以 `(company_id, issue_id)` 作为稳定任务身份锚点，合法将 Issue 从同公司 Project A 移至 Project B 后，保留历史会话/Run/成果/事件的原 `project_id` 审计事实，避免误报 409。
