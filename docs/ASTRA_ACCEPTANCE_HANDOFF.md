# Codex-Astra V0.1-RC1 产品完整独立验收交接指引

**交付包**：`D:\Workspace\AIWorkHub\AIWorkHub_V01_ReleaseCandidate_ReviewPack.zip`  
**工程仓库**：[D:\Workspace\AIWorkHub\workhub](file:///D:/Workspace/AIWorkHub/workhub)（Annotated Tag：`v0.1-rc1`）  
**上游 Paperclip 源码基线**：`D:\Workspace\AIWorkHub\phase0\evidence\paperclip-source-v2026.1202.0`（`v2026.1202.0`，commit `1ffe1fecb0d2dab06987d89069fe502842f75d9b`，Core `0` 修改）

---

## 1. 基线核验与隔离复现环境准备

1. 核验带注释标签 `v0.1-rc1`、锁文件 [package-lock.json](file:///D:/Workspace/AIWorkHub/workhub/package-lock.json) 与 [v01-hashes.sha256.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/v01-hashes.sha256.txt)：

```powershell
Set-Location D:\Workspace\AIWorkHub\workhub
git tag -v v0.1-rc1 2>$null; git show --no-patch v0.1-rc1
Get-FileHash package-lock.json -Algorithm SHA256
```

2. 按需导出隔离副本并从锁文件离线安装依赖：

```powershell
$iso = Join-Path $env:TEMP ("astra-v01rc-" + [guid]::NewGuid().ToString("N").Substring(0,8))
$isoZip = "$iso.zip"
New-Item -ItemType Directory -Force -Path $iso | Out-Null
git archive --format=zip -o $isoZip v0.1-rc1
Expand-Archive -Path $isoZip -DestinationPath $iso -Force
Set-Location $iso
npm ci --ignore-scripts --no-audit --no-fund
```

---

## 2. 启动隔离 Paperclip 基线守护进程（External-first）

```powershell
$env:PAPERCLIP_SOURCE_DIR = "D:\Workspace\AIWorkHub\phase0\evidence\paperclip-source-v2026.1202.0"
powershell -ExecutionPolicy Bypass -File scripts\start-paperclip-nonadmin.ps1 -LogPrefix "astra-v01rc" -TimeoutSeconds 90
```

确认 `http://127.0.0.1:3100/api/health` 返回 `status: "ok"` 与 `deploymentMode: "local_trusted"`。

---

## 3. 执行全部 6 项 `npm run test:*`（含已补全的 `test:e2e`）

> 若在隔离目录运行且不希望污染本地目录，可指定 `$env:WORKHUB_E2E_OUTPUT_DIR = Join-Path $iso "e2e-out"`。

```powershell
npm run test:trace
npm run test:integration
npm run test:r1
npm run test:r2
npm run test:invariants
npm run test:e2e
```

### 通过判定标准
1. 全部 6 条命令退出码均为 `0`（原 `v0.1-a` 中缺失的 `tests/v01-browser-e2e.test.mjs` 现已就位并可通过 `npm run test:e2e` 直接执行）。
2. `test:e2e` 输出 JSON `"pass": true`、`"paperclipHeartbeatRuns": 0`、`"paperclipCredentialLeaks": 0`、`"xssImgCount": 0`、`"consoleErrorsCount": 0`、`"pageErrorsCount": 0`、`"pgRestoreCheck.ok": true` 与 `"restoreScriptValidate.valid": true`。

---

## 4. 体验运行产品 & 安全清理环境

手动体验日常完整产品启动/状态/停止闭环：

```powershell
$env:WORKHUB_OWNER_USERNAME = "owner"
$env:WORKHUB_OWNER_PASSWORD = "astra-verify-pass-2026"
node scripts\init-owner.mjs --username owner
powershell -ExecutionPolicy Bypass -File scripts\start-workhub.ps1
powershell -ExecutionPolicy Bypass -File scripts\status-workhub.ps1
# 浏览 http://127.0.0.1:3210/ 与 http://127.0.0.1:3100/
powershell -ExecutionPolicy Bypass -File scripts\stop-workhub.ps1
```

停止后核验 `3100`、`3210`、`3255`、`3256`、`54329` 无监听端口且无残留 `postgres.exe`。
