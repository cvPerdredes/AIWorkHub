# Codex-Astra V0.1 RC3.1 定向热修复复验交接指引

**RC3.1 审查交付包**：`D:\Workspace\AIWorkHub\AIWorkHub_V01_RC31_ReviewPack.zip`  
**工程仓库**：[D:\Workspace\AIWorkHub\workhub](file:///D:/Workspace/AIWorkHub/workhub)（Annotated Tag：`v0.1-rc3.1`，基于 `v0.1-rc3` 热修复）  
**上游 Paperclip 源码基线**：`D:\Workspace\AIWorkHub\phase0\evidence\paperclip-source-v2026.1202.0`（`v2026.1202.0`，commit `1ffe1fecb0d2dab06987d89069fe502842f75d9b`，Core `0` 修改）

---

## 1. 基线核验与隔离导出

```powershell
Set-Location D:\Workspace\AIWorkHub\workhub
git show --no-patch v0.1-rc3.1
git diff --stat v0.1-rc3 v0.1-rc3.1

$iso = Join-Path $env:TEMP ("astra-v01rc31-" + [guid]::NewGuid().ToString("N").Substring(0,8))
$isoZip = "$iso.zip"
New-Item -ItemType Directory -Force -Path $iso | Out-Null
git archive --format=zip -o $isoZip v0.1-rc3.1
Expand-Archive -Path $isoZip -DestinationPath $iso -Force
Set-Location $iso
npm ci --ignore-scripts --no-audit --no-fund
```

---

## 2. 启动隔离基线 Paperclip（External-first）

```powershell
$env:PAPERCLIP_SOURCE_DIR = "D:\Workspace\AIWorkHub\phase0\evidence\paperclip-source-v2026.1202.0"
powershell -ExecutionPolicy Bypass -File scripts\start-paperclip-nonadmin.ps1 -InstanceId astra-rc31 -LogPrefix "astra-rc31" -TimeoutSeconds 120
```

确认 `http://127.0.0.1:3100/api/health` 返回 `status: "ok"`。

---

## 3. 运行全量 10 组测试套件（含 `test:rc31` 与连续两次 `test:e2e`）

```powershell
npm run test:trace
npm run test:integration
npm run test:r1
npm run test:r2
npm run test:invariants
npm run test:rc2
npm run test:wp1
npm run test:wp2
npm run test:rc31
npm run test:e2e
npm run test:e2e
```

重点定向复核内容：
1. **RC-04 纯缓存隔离**：空库登录 Web UI、连续刷新 `/v1/workbench` 与 `/v1/issues/:id/external-runs`（含未纳管任务），确认 `task_snapshots` 保持 `0`；即使用户或遗留路径向空库写入可重建缓存或预检后写入缓存，空库恢复仍正常通过并回滚安全；恢复后浏览未纳管任务不破坏同包幂等重试且不进入新导出。
2. **Browser E2E 稳定性**：连续两次独立运行 `npm run test:e2e` 均正常通过 `#restore-apply-btn` 与全流程。

---

## 4. 干净停止

```powershell
powershell -ExecutionPolicy Bypass -File scripts\stop-paperclip.ps1 -InstanceId astra-rc31 -Port 3100 -PgPort 54329
```
