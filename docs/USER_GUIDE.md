# AI WorkHub V0.1 — 用户使用指南

**适用版本**：AI WorkHub V0.1（Paperclip Core `v2026.1202.0` + WorkHub Sidecar Extension Service）  
**工作模式**：External-first、Managed-compatible（Scheduler 禁用、Managed Mode 禁用）

---

## 1. 启动、状态检查与停止

> 注：Paperclip 嵌入式 PostgreSQL（`initdb`）在 Windows 上要求非提权运行。日常脚本会通过非提权启动包装自动拉起 Paperclip，默认隔离数据目录位于 `D:\Workspace\AIWorkHub\workhub\data\paperclip-home`。

### 1.1 首次初始化 Owner 账号

请使用密码文件或环境变量传入初始口令，严禁在命令行参数中直接传递 `--password`：

```powershell
Set-Location D:\Workspace\AIWorkHub\workhub
$env:WORKHUB_OWNER_USERNAME = "owner"
$env:WORKHUB_OWNER_PASSWORD = "请替换为强口令"
node scripts/init-owner.mjs --username owner
```

### 1.2 日常启动与状态查看（均支持仓库内相对路径自动定位）

```powershell
powershell -ExecutionPolicy Bypass -File scripts/start-workhub.ps1
powershell -ExecutionPolicy Bypass -File scripts/status-workhub.ps1
```

> 若 Paperclip 上游源码未位于默认路径 `D:\Workspace\AIWorkHub\phase0\evidence\paperclip-source-v2026.1202.0`，可通过 `$env:PAPERCLIP_SOURCE_DIR` 或 `-PaperclipDir` 显式指定。

默认本地访问地址：
- **WorkHub Workbench UI**：`http://127.0.0.1:3210/`
- **Paperclip Native UI**：`http://127.0.0.1:3100/`

### 1.3 安全停止服务

```powershell
powershell -ExecutionPolicy Bypass -File scripts/stop-workhub.ps1
```

停止后，`3210`、`3100`、`54329` 端口应均无监听且无残留 `postgres.exe` 进程。

---

## 2. Workbench 五视图日常操作闭环

1. **登录认证**：打开 `http://127.0.0.1:3210/`，使用 Owner 账号登录。认证凭证仅存放在页面内存中（不写入 Cookie 或 Web Storage），刷新页面后需重新登录。
2. **Projects & Tasks**：
   - 创建个人 Workspace（对应 Paperclip Company）与 Project。
   - 创建任务，可选分类（`research` / `development` / `office` / `study` / `paper` / `general`）与 Next Action。
   - 在多角色协同区块关联参与者：`planner`、`executor`、`reviewer`、`ai_reviewer`、`observer`、`human_owner`。
   - 为外部 AI 工具（Antigravity、ChatGPT、Codex、DSH、Workbuddy 等）创建 **External Session**，记录 `toolId`/`toolType`、`threadId`、`deviceId`、`workdir`、`externalUrl`、`deliverableLocation`，并将一次性显示的 `WORKHUB_SESSION_ID` 与 `WORKHUB_TOKEN`（`wh_ext_...`）写入安全的 `.token` 文件或环境变量。
3. **Dashboard**：查看任务总览（当前执行人、Run 状态、待审数量）、处理 Inbox 待办、检查选中任务的参与者、会话、成果版本与 Trace v0.2.1 时间线，并可手动记录任务进展（`Log Progress`）或交接（`Log Handoff`）。
4. **Agents & Tools**：按任务与会话查看 `status_source`（区分 `manual_registration` 与 `agent_reported`）、运行状态，并在需要时吊销会话或对恢复后的会话执行重新授权（`Reauthorize`）。
5. **Inbox**：集中查看待审批成果、`run_completed` / `blocked` / `stale` 运行提醒、支持筛选未读、单条标为已读及全部标为已读。
6. **Timeline & Backup**：查看全局/按任务过滤的 Trace v0.2.1 审计事件流，一键下载全量 `.json` 备份包、触发 SQLite 热备份，或上传 `.json` 备份文件执行校验与空库恢复。

---

## 3. 外部 AI 工具 CLI 主动汇报（与 Skill）

外部 AI 工具严格使用作用域隔离的 `wh_ext_...` 凭证（通过 `--token-file` 或 `WORKHUB_TOKEN` 传入，禁止使用 `--token` 明文传参，也禁止接触 Owner 凭证）：

```powershell
# 1. 开始执行
bin\workhub.cmd report --url http://127.0.0.1:3210 --session-id <SESSION_ID> --token-file <TOKEN_FILE> --run-id run-1 --seq 1 --status started

# 2. 发布成果（--file 自动在本地计算 SHA-256 与 mediaType）
bin\workhub.cmd publish-artifact --url http://127.0.0.1:3210 --session-id <SESSION_ID> --token-file <TOKEN_FILE> --run-id run-1 --seq 2 --artifact-version art-v1 --label "Draft v1" --file .\deliverable.md

# 3. 请求人工审查
bin\workhub.cmd report --url http://127.0.0.1:3210 --session-id <SESSION_ID> --token-file <TOKEN_FILE> --run-id run-1 --seq 3 --status waiting_review --artifact-version art-v1 --summary "Ready for review"

# 4. 完成汇报
bin\workhub.cmd report --url http://127.0.0.1:3210 --session-id <SESSION_ID> --token-file <TOKEN_FILE> --run-id run-1 --seq 4 --status completed --summary "Execution complete"
```

若配置了独立的 AI Reviewer（`ai_reviewer` 角色会话）：

```powershell
bin\workhub.cmd ai-review --url http://127.0.0.1:3210 --session-id <REV_SESSION_ID> --token-file <REV_TOKEN_FILE> --run-id rev-1 --seq 1 --artifact-version art-v1 --recommendation go --summary "Checks passed"
```

可复用规范模板参见 [workhub-report SKILL](file:///D:/Workspace/AIWorkHub/workhub/skills/workhub-report/SKILL.md)。
