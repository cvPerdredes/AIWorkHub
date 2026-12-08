# Codex-Astra V0.1 RC3 定向发布复验交接指引

**RC3 审查交付包**：`D:\Workspace\AIWorkHub\AIWorkHub_V01_RC3_ReviewPack.zip`  
**工程仓库**：[D:\Workspace\AIWorkHub\workhub](file:///D:/Workspace/AIWorkHub/workhub)（Annotated Tag：`v0.1-rc3`）  
**上游 Paperclip 源码基线**：`D:\Workspace\AIWorkHub\phase0\evidence\paperclip-source-v2026.1202.0`（`v2026.1202.0`，commit `1ffe1fecb0d2dab06987d89069fe502842f75d9b`，Core `0` 修改）

---

## 1. RC3 基线核验与隔离导出

```powershell
Set-Location D:\Workspace\AIWorkHub\workhub
git show --no-patch v0.1-rc3
git diff --stat v0.1-rc2 v0.1-rc3

$iso = Join-Path $env:TEMP ("astra-v01rc3-" + [guid]::NewGuid().ToString("N").Substring(0,8))
$isoZip = "$iso.zip"
New-Item -ItemType Directory -Force -Path $iso | Out-Null
git archive --format=zip -o $isoZip v0.1-rc3
Expand-Archive -Path $isoZip -DestinationPath $iso -Force
Set-Location $iso
npm ci --ignore-scripts --no-audit --no-fund
```

---

## 2. 启动隔离基线 Paperclip（External-first）

```powershell
$env:PAPERCLIP_SOURCE_DIR = "D:\Workspace\AIWorkHub\phase0\evidence\paperclip-source-v2026.1202.0"
powershell -ExecutionPolicy Bypass -File scripts\start-paperclip-nonadmin.ps1 -InstanceId astra-rc3 -LogPrefix "astra-rc3" -TimeoutSeconds 120
```

确认 `http://127.0.0.1:3100/api/health` 返回 `status: "ok"`。

---

## 3. 运行全量 9 项测试套件（含 WP1 / WP2 专项及历史回归）

> 如从隔离目录运行且避免向仓库目录写入证据文件，可设置 `$env:WORKHUB_E2E_OUTPUT_DIR`、`$env:WORKHUB_RC2_EVIDENCE_DIR` 与 `$env:WORKHUB_RC3_EVIDENCE_DIR` 到临时路径。

```powershell
npm run test:trace
npm run test:integration
npm run test:r1
npm run test:r2
npm run test:invariants
npm run test:rc2
npm run test:wp1
npm run test:wp2
npm run test:e2e
```

重点定向复核内容：
1. `test:wp1`：重点验证 **WP1 系统不变量 I1–I6 与 9 组组合场景**——尤其在 Paperclip 原生移动项目、改标题、改状态/负责人后**完全不访问 Sidecar 详情**的场景下，直接运行 `backup-all.ps1` 是否能产出通过 `--verify-paired-backup` 的新备份并两代恢复、旧包在同状态下是否被严格 `409` 拒绝，同时保留历史 Trace 原 `projectId`、纯浏览刷新保持 `200 idempotent_retry`、Paperclip 不可达返回 `503` 且 `?readonly=1` 不混淆为可恢复备份。
2. `test:wp2`：重点验证 **WP2 生命周期与精确归属 11 组场景**——包括 `2s` 真实健康等待超时后返回 8 秒无残留与无迟到监听、延迟衍生子进程清扫、部分服务失败回滚、wrapper 强杀孤儿清理、**独立只读观察程序读取 `paperclip-instance.json` 与命令行含目录的无关进程存活**、未归属监听拒绝（退出 `2` + `DEGRADED` 元数据）以及 `-DatabaseUrl` 外部共享 PG 存活保护。

---

## 4. 按正式说明手工复核与干净停止

按 [BACKUP_AND_RESTORE.md](file:///D:/Workspace/AIWorkHub/workhub/docs/BACKUP_AND_RESTORE.md) 与 [USER_GUIDE.md](file:///D:/Workspace/AIWorkHub/workhub/docs/USER_GUIDE.md) 直接验证 `scripts/backup-all.ps1`、`scripts/restore-paired.ps1`、`scripts/status-workhub.ps1` 与 `scripts/stop-workhub.ps1`。

全部测试完成后停止主 Paperclip 实例：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\stop-paperclip.ps1 -InstanceId astra-rc3 -Port 3100 -PgPort 54329
```
