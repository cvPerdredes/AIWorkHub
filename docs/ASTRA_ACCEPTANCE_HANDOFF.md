# Codex-Astra V0.1 独立验收与复测交接指引

**工程目录**：[D:\Workspace\AIWorkHub\workhub](file:///D:/Workspace/AIWorkHub/workhub)  
**上游 Paperclip 源码基线**：`D:\Workspace\AIWorkHub\phase0\evidence\paperclip-source-v2026.1202.0`（`v2026.1202.0`，commit `1ffe1fecb0d2dab06987d89069fe502842f75d9b`，0 Core 修改）  
**总评审包**：`D:\Workspace\AIWorkHub\AIWorkHub_V01_ReviewPack.zip`

---

## 1. 里程碑与文件完整性核验

在 [workhub](file:///D:/Workspace/AIWorkHub/workhub) 中核验 Git 标签与文件哈希：

```powershell
Set-Location D:\Workspace\AIWorkHub\workhub
git log --oneline --decorate -n 5
Get-Content docs\v01-hashes.sha256.txt
```

同时确认历史审查阶段文件夹（`phase0/`、`phase0.5a/`、`phase0.5b/`、`reviews/`）与此前所有 `.zip` 审查包未被篡改。

---

## 2. 启动基线 Paperclip 守护进程（External-first）

> 在 Windows 上启动 Paperclip 嵌入式 PostgreSQL 时请使用非提权包装脚本（或使用已内置的辅助脚本）：

```powershell
Set-Location D:\Workspace\AIWorkHub\workhub
powershell -ExecutionPolicy Bypass -File scripts/start-paperclip-nonadmin.ps1 -LogPrefix "astra-v01" -TimeoutSeconds 90
```

等待 `http://127.0.0.1:3100/api/health` 返回 `ok`。

---

## 3. 一键复跑全部 6 项 V0.1 测试与验收套件

```powershell
Set-Location D:\Workspace\AIWorkHub\workhub

node tests/validate-trace.mjs
node tests/integration.test.mjs
node tests/r1-remediation.test.mjs
node tests/r2-remediation.test.mjs
node tests/v01a-restore-invariants.test.mjs
node tests/v01-browser-e2e.test.mjs
```

### 预期通过判定标准
1. 全部 6 个命令退出码均为 `0`。
2. `v01a-restore-invariants.test.mjs` 完整涵盖原 `check-r2.mjs` 全部 16 项检查及 3 项 A3 组合检查，共 `19 / 19 PASS`。
3. `v01-browser-e2e.test.mjs` 输出 [v01-e2e-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/v01-e2e-report.json) 中 `"pass": true`、`"paperclipHeartbeatRuns": 0`、`"paperclipCredentialLeaks": 0`、`"xssImgCount": 0`、`"consoleErrorsCount": 0`、`"pageErrorsCount": 0`。

---

## 4. 清理测试后运行环境

```powershell
Set-Location D:\Workspace\AIWorkHub\workhub
powershell -ExecutionPolicy Bypass -File scripts/stop-workhub.ps1
```

核验 `3100`、`3210`、`3255`、`3256`、`54329` 无监听端口且无残留 `postgres.exe`。
