# AI WorkHub V0.1 — 双端配对备份与恢复手册

## 1. 为什么必须双端配对备份

AI WorkHub V0.1 遵守双写权威边界：
- **Paperclip PostgreSQL**：保存 Company、Project、Issue 权威任务主数据。
- **WorkHub SQLite + Trace Bundle**：保存角色绑定、External Session/Run、成果版本、Review/Approval 决策、Workbench 元数据与不可变 Trace v0.2.1 审计日志。

因此完整灾备必须成对保存 WorkHub Bundle/SQLite 与 Paperclip PostgreSQL 转储。

---

## 2. 一键全量配对备份

使用 [backup-all.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/backup-all.ps1)：

```powershell
Set-Location D:\Workspace\AIWorkHub\workhub
powershell -ExecutionPolicy Bypass -File scripts/backup-all.ps1 `
  -WorkHubUrl http://127.0.0.1:3210 `
  -Username owner `
  -PasswordFile C:\path\to\owner-pw.token
```

默认输出至 `workhub/backups/backup-<yyyyMMdd-HHmmss>/`，生成 4 个文件：
1. `workhub-bundle.json`：规范化全量 Trace 与投影导出包（格式 `aiworkhub.trace-bundle.v0.2.1-v0.1`，内含 SHA-256 校验清单）。
2. `workhub-snapshot.sqlite`：SQLite `VACUUM INTO` 热备份快照。
3. `paperclip-db.sql.gz`：通过 Paperclip `packages/db/src/backup-lib.ts`（`backupEngine: "javascript"`）生成的 PostgreSQL 逻辑转储。
4. `backup-manifest.sha256.json`：三份产物的字节大小与 SHA-256 校验清单一览。

> **安全边界**：`workhub-bundle.json` 中绝不包含 Owner 登录密码哈希、Owner 会话令牌、外部会话凭证哈希或任何明文 Token。

### 验证 Paperclip PostgreSQL 备份可用性

使用 [backup-paperclip-pg.mjs](file:///D:/Workspace/AIWorkHub/workhub/scripts/backup-paperclip-pg.mjs) 对 `.sql.gz` 执行真实临时库恢复核验（完成后自动删除临时库，不影响线上 `paperclip` 库）：

```powershell
node scripts/backup-paperclip-pg.mjs --restore-check backups/backup-.../paperclip-db.sql.gz
```

### 实测核验参考（`v0.1-rc1` E2E）
- [backup-all.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/backup-all.ps1) 生成 3 份配对产物：`workhub-bundle.json`（`aiworkhub.trace-bundle.v0.2.1-v0.1`）、`workhub-snapshot.sqlite` 与 `paperclip-db.sql.gz`。
- `node scripts/backup-paperclip-pg.mjs --restore-check` 已实测将 PostgreSQL 逻辑转储还原至临时库并核验表行数后自动清理，返回 `ok: true`。
- [restore-workhub.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/restore-workhub.ps1) `-ValidateOnly` 已实测返回 `valid: true, restoreMode: "empty_target_full_restore"`。

---

## 3. WorkHub 空库校验与恢复

### 3.1 通过 Web UI 恢复

1. 在目标空库 WorkHub 实例登录后打开 **Timeline & Backup** 视图。
2. 选择 `workhub-bundle.json`，点击 **Validate Bundle (Dry-Run)**（调用 `POST /v1/traces/restore/validate`）。
3. 确认返回 `"valid":true` 后，点击 **Apply Restore (Empty DB)**（调用 `POST /v1/traces/restore/apply`）。

### 3.2 通过脚本恢复

使用 [restore-workhub.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/restore-workhub.ps1)：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/restore-workhub.ps1 `
  -BundlePath backups/backup-.../workhub-bundle.json `
  -Username owner `
  -PasswordFile C:\path\to\owner-pw.token `
  -ValidateOnly
```

去掉 `-ValidateOnly` 即可在目标空库执行事务级恢复。

---

## 4. 恢复后的安全语义与必须步骤

1. **只恢复至空数据库（或幂等重放同一全量快照）**：向已存在不同演化状态的非空库盲目增量合并会被预检以 HTTP `409` 拒绝。
2. **恢复后的外部会话处于 `needs_reauthorization`**：由于旧 Token 密钥绝不进入备份包，所有未吊销的外部会话在恢复后处于待重授状态，外部工具此时尝试汇报将被拒绝。
3. **重新授权并续写**：Owner 需前往 **Agents & Tools** 视图点击对应会话的 **Reauthorize**（或调用 `POST /v1/sessions/:id/reauthorize`）签发新 `wh_ext_...` 凭证后，外部工具才可继续安全汇报且保持 `serverSeq` 单调递增与历史上下文（含合法跨项目移动记录）完整。
