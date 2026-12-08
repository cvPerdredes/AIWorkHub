# AI WorkHub V0.1 — 用户使用指南

**适用版本**：AI WorkHub V0.1 RC3（Paperclip Core `v2026.1202.0` + WorkHub Sidecar Extension Service）  
**工作模式**：External-first、Managed-compatible（Scheduler 禁用、Managed Mode 禁用）

---

## 1. 启动、生命周期状态检查与安全停止

> 注：Paperclip 嵌入式 PostgreSQL（`initdb`）在 Windows 上要求非提权运行。日常脚本会通过非提权启动包装自动拉起 Paperclip，默认隔离数据目录位于 `workhub\data\paperclip-home`。

### 1.1 首次初始化 Owner 账号

请使用密码文件或环境变量传入初始口令，严禁在命令行参数中直接传递 `--password`：

```powershell
Set-Location D:\Workspace\AIWorkHub\workhub
$env:WORKHUB_OWNER_USERNAME = "owner"
$env:WORKHUB_OWNER_PASSWORD = "请替换为强口令"
node scripts/init-owner.mjs --username owner
```

### 1.2 日常启动、生命周期语义与状态查看

```powershell
powershell -ExecutionPolicy Bypass -File scripts/start-workhub.ps1
powershell -ExecutionPolicy Bypass -File scripts/status-workhub.ps1
```

- 默认本地访问地址：**WorkHub Workbench UI** `http://127.0.0.1:3210/`；**Paperclip Native UI** `http://127.0.0.1:3100/`。
- 实例元数据（`workhub-instance-<id>.json` 与 `paperclip-instance.json`）明确维护以下生命周期状态：
  - `STOPPED`：实例已确认干净停止，端口已释放。
  - `STARTING`：已登记本次唯一 `launchToken` 与根进程指纹，正在轮询健康检查并追踪派生子进程。
  - `RUNNING`：Paperclip 与 WorkHub 健康检查均已通过。
  - `STOPPING`：正在按叶先父后顺序回收本次归属进程并执行多轮迟到进程清扫。
  - `FAILED`：启动超时或部分服务失败，且已确认全部归属进程清理完毕、目标端口已释放（**保留数据目录不删除**）。
  - `DEGRADED`：停止或中止过程中发现外部未归属监听（返回退出码 `2`）或存在残留未回收进程，元数据保留并写入 `remediationHint`。
- **部分失败自动回滚**：若 `start-workhub.ps1` 成功拉起 Paperclip，但 Owner 账号校验失败或 WorkHub 未通过健康检查，脚本将自动中止并回滚刚启动的 Paperclip 与嵌入式 PG 进程。
- 如运行独立恢复实例或连接已有外部共享 PostgreSQL，可传入 `-InstanceId`、`-PaperclipPort`、`-WorkHubPort`、`-DatabaseUrl`、`-PaperclipTimeoutSeconds` 等参数（参见 [BACKUP_AND_RESTORE.md](file:///D:/Workspace/AIWorkHub/workhub/docs/BACKUP_AND_RESTORE.md)）。
- 若 Paperclip 上游源码未位于默认路径 `D:\Workspace\AIWorkHub\phase0\evidence\paperclip-source-v2026.1202.0`，可通过 `$env:PAPERCLIP_SOURCE_DIR` 指定。

### 1.3 安全停止服务（严格多因子归属核验）

```powershell
powershell -ExecutionPolicy Bypass -File scripts/stop-workhub.ps1
```

停止脚本通过共享模块 [instance-lifecycle.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/instance-lifecycle.ps1) 执行多因子归属核验（不再单独依赖命令行包含目录字符串）：
1. 已登记的 `rootPid` / `workhubPid` / `wrapperPid` / `ownedProcesses` 指纹（`PID + CreationDate + ExecutablePath`，防止 PID 复用）；
2. 创建时间校验证明后的父子后代进程树；
3. 白名单运行时进程（`cmd.exe`、`node.exe`、`tsx.exe`、`pnpm.exe`）中显式携带本次唯一 `WORKHUB_LAUNCH_TOKEN` 或 `WORKHUB_INSTANCE_ID` 的进程；
4. 仅当未使用 `-DatabaseUrl` 时，校验 `<PaperclipDataDir>\instances\default\db\postmaster.pid` 第 1 行 PID 与第 2 行/命令行 DB 路径的 `postgres.exe`。

**安全保护边界**：
- **不误杀独立读取者与无关进程**：读取 `paperclip-instance.json` 的外部状态监控程序，以及命令行碰巧包含实例目录路径的无关进程，不会被误选或终止。
- **不误杀外部共享 PostgreSQL**：使用 `-DatabaseUrl` 连接外部共享 PG 时，`usesExternalDatabaseUrl = true` 会跳过 `postmaster.pid` 与 `$PgPort` 检查。
- **未归属监听安全拒绝**：若目标端口被非本实例外部进程占用，脚本写入 `DEGRADED` 元数据提示后安全拒绝并返回退出码 `2`。
- 已停止时重复执行停止幂等返回 `0`。

---

## 2. Workbench 五视图日常操作闭环

1. **登录认证**：打开 `http://127.0.0.1:3210/` 使用 Owner 账号登录。会话凭证仅保存于页面内存中，刷新页面后需重新登录。
2. **Projects & Tasks**：创建 Workspace（Company）、Project 与 Task（含分类与 Next Action）；关联 6 种任务角色参与者（`planner`、`executor`、`reviewer`、`ai_reviewer`、`observer`、`human_owner`）；为外部工具创建作用域会话（支持 `toolId`/`toolType`、`threadId`、`deviceId`、`workdir`、`externalUrl`、`deliverableLocation`），并将一次性生成的 `.token` 保存至安全文件。
3. **Dashboard**：
   - 在 **Tasks At-a-Glance** 直接查看任务状态、**Paperclip Assignee**、**Current Runner**、最近 **Handoff** 目标对象（`Handoff -> <participant>`）与 **Next** 责任指示。
   - 查看选中任务的参与者、会话工作区与成果交付路径、Run 状态与 Trace v0.2.1 时间线。
   - 使用 **Log Progress / Log Handoff** 记录人工进展或交接；**若保存失败（如网络/5xx 异常），页面会自动保留已输入的草稿并提示失败原因，便于直接重试**。
4. **Agents & Tools**：核验会话来源（区分 `manual_registration` 与真实汇报后转入的 `agent_reported`）、WorkDir/Device/Deliverable 路径；支持吊销或重授恢复后的 `needs_reauthorization` 会话。
5. **Inbox**：
   - 审查与批准状态相互独立：待人工审查且待批准的成果版本默认提供 **Accept & Approve**（原子写入 `human.review.recorded` + `human.approval.recorded`）、**Accept Review**、**Request Changes**、**Approve Only**、**Reject** 五项精确控制；若仅做过 Approve Only，条目会继续停留在待审队列且仅保留剩余的审查操作直至收尾退出待办列表。
   - 具备独立 **Refresh** 按钮；在已登录且浏览器标签页可见时每 12 秒自动轻量轮询；若刷新失败会提示 `Data may be stale` 并保留当前视图数据。
   - **Mark Read / Mark All Read** 仅管理个人通知阅读标记，不替代业务审批准收尾。
6. **Timeline & Backup**：查看全局与按任务过滤的 Trace v0.2.1 事件、下载全量 `.json` 导出、创建 SQLite 热备份或上传 `.json` 进行预检与空库还原；若 Paperclip 离线，全量正式导出将明确失败（需显式使用 `?readonly=1` 才能获取不可用于恢复的只读导出）。

---

## 3. 外部 AI 工具 CLI 主动汇报（与 Skill）

外部 AI 工具严格使用作用域隔离的 `wh_ext_...` 凭证（通过 `--token-file` 或 `WORKHUB_TOKEN`，禁止 `--token` 明文传参），亦可通过可选 `--tool-version` / `--model-id` / `--model-version` 上报真实工具版本（缺省记录 `unknown`）：

```powershell
# 1. 开始执行
bin\workhub.cmd report --url http://127.0.0.1:3210 --session-id <SESSION_ID> --token-file <TOKEN_FILE> --run-id run-1 --seq 1 --status started --tool-version "codex-cli/0.9.x"

# 2. 发布成果（--file 自动在本地计算 SHA-256 与 mediaType）
bin\workhub.cmd publish-artifact --url http://127.0.0.1:3210 --session-id <SESSION_ID> --token-file <TOKEN_FILE> --run-id run-1 --seq 2 --artifact-version art-v1 --label "Draft v1" --file .\deliverable.md

# 3. 请求人工审查
bin\workhub.cmd report --url http://127.0.0.1:3210 --session-id <SESSION_ID> --token-file <TOKEN_FILE> --run-id run-1 --seq 3 --status waiting_review --artifact-version art-v1 --summary "Ready for review"

# 4. 完成汇报
bin\workhub.cmd report --url http://127.0.0.1:3210 --session-id <SESSION_ID> --token-file <TOKEN_FILE> --run-id run-1 --seq 4 --status completed --summary "Execution complete"
```

可复用汇报 Skill 参见：[workhub-report/SKILL.md](file:///D:/Workspace/AIWorkHub/workhub/skills/workhub-report/SKILL.md)。
