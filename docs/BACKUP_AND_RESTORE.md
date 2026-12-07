# AI WorkHub V0.1 — 双端配对备份与持久灾难恢复手册

## 1. 一致性边界与核心原则

AI WorkHub V0.1 遵守双存储权威边界：
- **Paperclip PostgreSQL**：保存 Company、Project、Issue 权威任务主数据。
- **WorkHub SQLite + Trace Bundle**：保存任务角色、External Session/Run、成果版本、Review/Approval 决策、Workbench 元数据、Inbox 已读记录与不可变 Trace v0.2.1 日志。

> **一致备份建议**：为避免备份过程中两端写入竞态，建议在执行 `backup-all.ps1` 前暂停外部工具继续向正在备份的实例提交事件（无需关闭单机回环服务）。  
> **恢复安全红线**：**绝不默认覆盖用户当前正式数据库或非空数据目录**；任何校验或关联检查失败均保留原数据并中止写入。

---

## 2. 一键全量配对备份（支持 Windows PowerShell 5.1 & 7 UTF-8）

使用 [backup-all.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/backup-all.ps1)：

```powershell
Set-Location D:\Workspace\AIWorkHub\workhub
powershell -ExecutionPolicy Bypass -File scripts/backup-all.ps1 `
  -WorkHubUrl http://127.0.0.1:3210 `
  -PaperclipUrl http://127.0.0.1:3100 `
  -Username owner `
  -PasswordFile C:\path\to\owner-pw.token
```

若需要从已恢复的持久 PostgreSQL 目标库（例如 `workhub_dr_202612`）再次执行二次备份，附加 `-TargetDb workhub_dr_202612`（及对应实例化端口 `-WorkHubUrl` / `-PaperclipUrl`）即可。

默认输出至 `workhub/backups/backup-<yyyyMMdd-HHmmss>/`，包含 4 个配对文件：
1. `workhub-bundle.json`：全量 Trace 与投影导出包（格式 `aiworkhub.trace-bundle.v0.2.1-v0.1`），绝对不包含 Owner 口令或外部会话密钥。
2. `workhub-snapshot.sqlite`：SQLite `VACUUM INTO` 热快照。
3. `paperclip-db.sql.gz`：Paperclip PostgreSQL 逻辑转储（`backupEngine: "javascript"`）。
4. `backup-manifest.sha256.json`：`manifestVersion: "v0.1-rc2"`，记录一致性模式、Bundle 格式/事件数、Paperclip 基线版本与三份产物的字节大小及 SHA-256。

### 仅做一次性 PG 转储校验（可选，自动销毁临时库）

```powershell
node scripts/backup-paperclip-pg.mjs --restore-check backups/backup-.../paperclip-db.sql.gz
```

---

## 3. 官方双端持久化灾难恢复流程（`restore-paired.ps1`）

使用 [restore-paired.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/restore-paired.ps1) 完成从同一代配对备份到独立空目标的持久恢复与启动：

```powershell
Set-Location D:\Workspace\AIWorkHub\workhub
powershell -ExecutionPolicy Bypass -File scripts/restore-paired.ps1 `
  -BackupDir backups\backup-20261207-120000 `
  -TargetDb workhub_dr_gen1 `
  -TargetDataDir D:\Workspace\AIWorkHub\dr-gen1-data `
  -InstanceId dr-gen1 `
  -PaperclipPort 3112 `
  -WorkHubPort 3232 `
  -PgPort 54329 `
  -Username owner `
  -PasswordFile C:\path\to\owner-pw.token
```

### 该命令依次执行以下 8 个安全步骤：
1. **Manifest 与 SHA-256 校验**：核对 `backup-manifest.sha256.json` 中三份文件存在性、字节数与 SHA-256（任何差异立即拒绝，零写入）。
2. **目标环境防覆盖检查**：拒绝已存在且非空的 `-TargetDataDir`，拒绝使用被占用的端口，拒绝保留数据库名（`paperclip`、`postgres`、`template0`、`template1`）或已存在的数据库。
3. **PostgreSQL 持久恢复**（底层调用 `node scripts/backup-paperclip-pg.mjs --restore-persistent`）：新建独立空库 `-TargetDb`、确认空库、还原并保留持久化。
4. **跨库关联与零调度核验**（底层调用 `node scripts/backup-paperclip-pg.mjs --verify-association`）：逐条校验 `taskMappings` 对应 Company/Project/Issue 在已恢复 PG 库中存在且归属一致，且 `heartbeat_runs = 0`。
5. **Owner 初始化**：在全新 `<TargetDataDir>\workhub.sqlite` 初始化 Owner 账号。
6. **双端连接启动**：以 `-DatabaseUrl` 指向 `-TargetDb` 拉起独立 Paperclip 与 WorkHub Sidecar 实例。
7. **WorkHub 扩展数据还原**：调用 UTF-8 安全的 [restore-workhub.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/restore-workhub.ps1) 预检并应用 `workhub-bundle.json`。
8. **实况核对与后续提示**：查询 `/v1/workbench` 与 `/v1/agents`，返回恢复任务/会话数、待重授列表（`needs_reauthorization`）与安全停止命令。

### 若任意一步校验失败的安全回退方式
- 您的**原正式库与原数据目录全程未被触碰**；
- 若在恢复期间发生中断：执行脚本输出的 `stop-workhub.ps1` 命令，清理 `-TargetDataDir`，并在排查核对后删除未使用的 `-TargetDb` 后重试即可。

---

## 4. 恢复后必做动作、严格幂等与 Inbox 范围说明

1. **会话重新授权**：恢复后的非吊销外部会话处于 `needs_reauthorization`（因历史 Token 密钥从不写入备份）。请登录恢复后的 WorkHub Workbench → **Agents & Tools** → 点击对应会话 **Reauthorize** 签发新 `wh_ext_...` 凭证后，外部 AI 工具方可继续汇报。
2. **浏览任务后的幂等重放**：同一份全量备份在恢复到空库、且用户在浏览器或 API 查看过任务详情（刷新 `fetched_at`/`snapshotAt` 缓存）后，再次预检或应用同一备份仍返回 `200` / 零新增；若目标库已发生真实业务变更（如任务标题、状态、归属或审批变更），再次恢复旧包会被严格拒绝（`409`）。
3. **Inbox 已读状态范围**：Bundle 恢复严格保留所有业务状态、审批结论与 Trace；个人通知阅读标记（`inbox_read_state.read_at`）不参与业务权威重建，恢复后未关闭待办需重新处理（若已审毕则自动退出待办队列）。
4. **PowerShell 版本兼容**：[backup-all.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/backup-all.ps1) 与 [restore-workhub.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/restore-workhub.ps1) 均以原始 UTF-8 字节及 `.NET SHA256` 发送与校验，已在 Windows PowerShell `5.1`（`5.1.19041.6456`）与 PowerShell `7` 上实测中文全链路通过。
