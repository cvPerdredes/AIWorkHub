# AI WorkHub V0.1 — 双端配对备份与持久灾难恢复手册

## 1. 数据语义边界与导出范围区分

AI WorkHub V0.1 明确区分三类数据与两种导出形式，禁止混淆使用：

### 1.1 三类数据语义
1. **Authoritative State（权威业务事实）**：Paperclip PostgreSQL 中的 Company、Project、Issue、`title`、`status`、`assigneeUserId` 等当前权威任务状态。
2. **Cached State（界面展示缓存）**：WorkHub SQLite `task_snapshots` 表，仅供 Workbench 离线摘要与界面展示；正式备份导出与恢复幂等判断绝不信任未经核验的过期缓存。
3. **Historical Facts（不可变历史事实）**：`trace_events`、`external_sessions`、`external_runs`、`artifact_versions`、`task_role_bindings` 中记录的事件发生当时项目归属与历史轨迹。当前任务归属或标题变更时，**历史事实永不改写**。

### 1.2 正式配对备份 vs 独立 Trace 导出

| 类型 | 入口 | `exportScope` / `restorable` | 权威校验 | 用途 |
|---|---|---|---|---|
| **正式配对备份**（`backup-all.ps1`） | `scripts/backup-all.ps1`（内部调用 `GET /v1/traces/export` + SQLite 热备 + PG 转储 + `--verify-paired-backup`） | `full_backup` / `true` | 前置实时向 Paperclip API 校验全部任务权威状态，并将实际 PG 转储恢复至临时库与 WorkHub Bundle / SQLite 逐字段交叉核对通过后才写出成功清单（`manifestVersion: "v0.1-rc3"`） | V0.1 官方灾难恢复（`restore-paired.ps1`）与全量空库重建 |
| **独立 Trace 只读导出（含按公司过滤 / 离线只读）** | `GET /v1/traces/export?companyId=<id>` 或 `GET /v1/traces/export?readonly=1` | `company_filtered_readonly` 或 `unverified_readonly` / **`false`** | 不作为双端权威还原依据 | 仅限审计、排障、数据分析与局部阅读；**所有 V0.1 恢复接口严格以 `400` 拒绝还原** |

> **Fail-Closed 原则**：若 Paperclip 不可达、存在不一致的跨端任务映射或 PG 转储核验未通过，正式全量导出（`/v1/traces/export`）返回 `503`/`409`，`backup-all.ps1` 直接报错退出且绝不写出成功 Manifest。
> **恢复安全红线**：**绝不默认覆盖用户当前正式数据库或非空数据目录**；任何校验或关联检查失败均保留原数据并零写入中止。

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
1. `workhub-bundle.json`：全量 Trace 与已实时核验的权威任务映射导出包（格式 `aiworkhub.trace-bundle.v0.2.1-v0.1`，绝对不包含 Owner 口令或外部会话密钥）。
2. `workhub-snapshot.sqlite`：SQLite `VACUUM INTO` 热快照（已同步最新 `task_snapshots` 权威事实，历史表零改写）。
3. `paperclip-db.sql.gz`：Paperclip PostgreSQL 逻辑转储（`backupEngine: "javascript"`）。
4. `backup-manifest.sha256.json`：`manifestVersion: "v0.1-rc3"`，`consistencyMode: "verified_paired_snapshot"`，记录 `pairedVerification` 结果、Paperclip 基线版本与三份产物的字节大小及 SHA-256。

### 仅做一次性 PG 转储校验或手动交叉验证（可选，自动销毁临时库）

```powershell
node scripts/backup-paperclip-pg.mjs --restore-check backups/backup-.../paperclip-db.sql.gz
node scripts/backup-paperclip-pg.mjs --verify-paired-backup backups/backup-.../paperclip-db.sql.gz --bundle backups/backup-.../workhub-bundle.json --sqlite backups/backup-.../workhub-snapshot.sqlite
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
1. **Manifest、恢复范围与 SHA-256 校验**：核对 `manifestVersion`（支持 `v0.1-rc2`/`v0.1-rc3`）、Bundle `exportScope == "full_backup"` 及三份文件存在性、字节数与 SHA-256（任何差异立即拒绝，零写入）。
2. **目标环境防覆盖检查**：拒绝已存在且非空的 `-TargetDataDir`，拒绝使用被占用的端口，拒绝保留数据库名（`paperclip`、`postgres`、`template0`、`template1`）或已存在的数据库。
3. **PostgreSQL 持久恢复**（`backup-paperclip-pg.mjs --restore-persistent`）：新建独立空库 `-TargetDb`、确认空库、还原并保留持久化。
4. **跨库全字段关联与零调度核验**（`backup-paperclip-pg.mjs --verify-association`）：逐条校验 `taskMappings` 与已恢复 PG 库中 Issue 的公司、项目、编号、标题、状态、负责人与任务上下文完全一致，且 `heartbeat_runs = 0`。
5. **Owner 初始化**：在全新 `<TargetDataDir>\workhub.sqlite` 初始化 Owner 账号。
6. **双端连接启动**：以 `-DatabaseUrl` 指向 `-TargetDb` 通过事务性 `start-workhub.ps1` 拉起独立 Paperclip 与 WorkHub Sidecar 实例；若启动阶段任一步失败则自动中止、清理本次已启动进程并保留 `-TargetDataDir` 供排查。
7. **WorkHub 扩展数据还原**：调用 [restore-workhub.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/restore-workhub.ps1) 预检并应用 `workhub-bundle.json`（同步实时核验 Paperclip 权威状态）。
8. **实况核对与后续提示**：查询 `/v1/workbench` 与 `/v1/agents`，返回恢复任务/会话数、待重授列表（`needs_reauthorization`）与安全停止命令。

### 若任意一步校验失败的安全回退方式
- 您的**原正式库与原数据目录全程未被触碰**；
- 若在恢复启动期间中断：`restore-paired.ps1` 已自动执行对应实例进程清理；核实端口释放后（可通过 `status-workhub.ps1` 查看）删除未使用的 `-TargetDb` 与 `-TargetDataDir` 后重试即可。

---

## 4. 恢复后必做动作、严格权威幂等与范围说明

1. **会话重新授权**：恢复后的非吊销外部会话处于 `needs_reauthorization`（历史 Token 密钥永不写入备份）。请登录恢复后的 WorkHub Workbench → **Agents & Tools** → 点击 **Reauthorize** 签发新 `wh_ext_...` 凭证后继续汇报。
2. **浏览任务后的严格幂等重放**：同一份全量备份在恢复到空库、且用户仅在浏览器或 API 查看过任务详情（刷新 `fetched_at`/`snapshotAt` 缓存时间戳）后，再次预检或应用同一备份仍返回 `200 idempotent_retry` / 零新增。
3. **权威变更不依赖 Sidecar 刷新**：无论用户是否访问过 Sidecar 详情页，只要 Paperclip 原生任务或 WorkHub 发生了真实业务修改（项目归属、标题、状态、负责人、审查审批或新事件），再次验证或应用旧备份一律严格拒绝（`409`）；若 Paperclip 不可达则拒绝（`503`），绝不错误返回一致。
4. **不支持范围**：V0.1 严格支持全量空库恢复与严格同包幂等重试，**不支持非空库增量合并、不同历史合并及按公司过滤导出恢复**。
5. **Inbox 已读状态与编码兼容**：个人通知阅读标记（`inbox_read_state.read_at`）按 V0.1 边界不参与权威重建；[backup-all.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/backup-all.ps1) 与 [restore-workhub.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/restore-workhub.ps1) 已在 Windows PowerShell `5.1` 与 PowerShell `7` 上通过 UTF-8 中文全链路实测。
