# Codex-Astra V0.1 RC2 定向发布复验交接指引

**RC2 审查交付包**：`D:\Workspace\AIWorkHub\AIWorkHub_V01_RC2_ReviewPack.zip`  
**工程仓库**：[D:\Workspace\AIWorkHub\workhub](file:///D:/Workspace/AIWorkHub/workhub)（Annotated Tag：`v0.1-rc2`）  
**上游 Paperclip 源码基线**：`D:\Workspace\AIWorkHub\phase0\evidence\paperclip-source-v2026.1202.0`（`v2026.1202.0`，commit `1ffe1fecb0d2dab06987d89069fe502842f75d9b`，Core `0` 修改）

---

## 1. RC2 基线核验与隔离导出

```powershell
Set-Location D:\Workspace\AIWorkHub\workhub
git show --no-patch v0.1-rc2
git diff --stat v0.1-rc1 v0.1-rc2

$iso = Join-Path $env:TEMP ("astra-v01rc2-" + [guid]::NewGuid().ToString("N").Substring(0,8))
$isoZip = "$iso.zip"
New-Item -ItemType Directory -Force -Path $iso | Out-Null
git archive --format=zip -o $isoZip v0.1-rc2
Expand-Archive -Path $isoZip -DestinationPath $iso -Force
Set-Location $iso
npm ci --ignore-scripts --no-audit --no-fund
```

---

## 2. 启动隔离基线 Paperclip（External-first）

```powershell
$env:PAPERCLIP_SOURCE_DIR = "D:\Workspace\AIWorkHub\phase0\evidence\paperclip-source-v2026.1202.0"
powershell -ExecutionPolicy Bypass -File scripts\start-paperclip-nonadmin.ps1 -LogPrefix "astra-rc2" -TimeoutSeconds 90
```

确认 `http://127.0.0.1:3100/api/health` 返回 `status: "ok"`。

---

## 3. 运行全量 7 项测试套件（含新增 RC2 专项与中文 PS5.1 测试）

> 如从隔离目录运行且避免向仓库目录写入证据文件，可设置 `$env:WORKHUB_E2E_OUTPUT_DIR` 与 `$env:WORKHUB_RC2_EVIDENCE_DIR` 到临时路径。

```powershell
npm run test:trace
npm run test:integration
npm run test:r1
npm run test:r2
npm run test:invariants
npm run test:rc2
npm run test:e2e
```

预期全部 7 条命令退出码为 `0`：
- `test:rc2` 将完整按正式脚本实跑：`RC-04`（详情刷新后幂等恢复 + 真实差异 409）、`RC-02`（Inbox 审批准独立及收尾 + `review-and-approve`）、`RC-01` & `P2-E`（PS 5.1 下 `backup-all.ps1` + `restore-paired.ps1` 两代持久 PG 恢复闭环及负向拒绝）、`RC-03`（实例归属安全停机、崩溃孤儿 `postgres.exe` 清理、无关进程保留与未归属监听安全拒绝 `exit 2`）。

---

## 4. 按正式说明手工复核持久恢复与安全停止（不依赖验收辅助脚本）

按 [BACKUP_AND_RESTORE.md](file:///D:/Workspace/AIWorkHub/workhub/docs/BACKUP_AND_RESTORE.md) 第 2–3 节直接执行 `scripts/backup-all.ps1`、`scripts/restore-paired.ps1`、`scripts/status-workhub.ps1` 与 `scripts/stop-workhub.ps1`。

全部测试完成后停止主 Paperclip 实例：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\stop-workhub.ps1
```
