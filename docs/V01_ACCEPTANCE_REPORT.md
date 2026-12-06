# AI WorkHub V0.1-RC1 — 综合工程验收报告

**验收日期**：2026-12-06  
**目标版本**：`v0.1-rc1`（仓库 [D:\Workspace\AIWorkHub\workhub](file:///D:/Workspace/AIWorkHub/workhub)）  
**需求对照矩阵**：[V01_REQUIREMENTS_MATRIX.md](file:///D:/Workspace/AIWorkHub/workhub/docs/V01_REQUIREMENTS_MATRIX.md)  
**自动化证据报告**：[v01-e2e-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/v01-e2e-report.json)  
**上游 Paperclip 基线**：`v2026.1202.0`（commit `1ffe1fecb0d2dab06987d89069fe502842f75d9b`，Core `0` 修改）

---

## 1. 解决 Astra V0.1-A 遗留 `test:e2e` 缺口说明

Astra 在 `v0.1-a` 复测报告中指出 `package.json` 声明的 `test:e2e` 引用的 `tests/v01-browser-e2e.test.mjs` 在 `v0.1-a` 标签中尚不存在。在 `v0.1-rc1` 中已正式补全 [v01-browser-e2e.test.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/v01-browser-e2e.test.mjs)，并支持通过环境变量 `PAPERCLIP_SOURCE_DIR` 和 `WORKHUB_E2E_OUTPUT_DIR` 在隔离 `git archive` + `npm ci` 副本中直接运行 `npm run test:e2e`。

---

## 2. 全量 `npm run test:*` 套件实测结果（最终代码定版后）

| npm 脚本 | 测试文件 | 用例规模 | 结果 | 关键指标 |
| --- | --- | --- | --- | --- |
| `npm run test:trace` | [validate-trace.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/validate-trace.mjs) | 39 向量 | **PASS** | v0.2 `4/4+8/8`，v0.2.1 `11/11+16/16` |
| `npm run test:integration` | [integration.test.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/integration.test.mjs) | 10 组 | **10 / 10 PASS** | Paperclip 联动、幂等、乱序/Stale、隔离 |
| `npm run test:r1` | [r1-remediation.test.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/r1-remediation.test.mjs) | 14 项 | **14 / 14 PASS** | 回环限制、拒绝 Fail-open/明文、回滚、`heartbeat delta=0` |
| `npm run test:r2` | [r2-remediation.test.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/r2-remediation.test.mjs) | 14 项 | **14 / 14 PASS** | 内存 Bearer、双向隔离、409 预检、`heartbeat delta=0` |
| `npm run test:invariants` | [v01a-restore-invariants.test.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/v01a-restore-invariants.test.mjs) | 19 项 | **19 / 19 PASS** | Astra `check-r2.mjs` 16/16（`R2-01`/`R2-02`）+ `r1` + A3 闭环 |
| `npm run test:e2e` | [v01-browser-e2e.test.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/v01-browser-e2e.test.mjs) | 11 步端到端 | **PASS (`pass: true`)** | Edge 真实交互、CLI 汇报、双端备份恢复与重授续写 |

---

## 3. V0.1-RC1 浏览器端到端与真实主动汇报证据

依据 [v01-e2e-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/v01-e2e-report.json) 与 [antigravity-active-reporting.json](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/antigravity-active-reporting.json)：
- **浏览器引擎与零报错**：Microsoft Edge `158.0.4370.61`（Headless）；`consoleErrorsCount = 0`、`pageErrorsCount = 0`。
- **Paperclip 零自主调度**：目标 Company `heartbeatRuns = 0`。
- **双 UI 凭据隔离**：同一浏览器上下文访问 Paperclip 观测到 `1187` 次请求，`paperclipCredentialLeaks = 0`。
- **XSS 安全实测**：CLI 发布包含 `art-v01-'"><img src=x onerror=window.__xss=1>` 与 `<script>window.__xss=2</script> Literature Draft v1` 的版本并经 WorkHub UI 多处表格/收件箱/时间线渲染后，`xssImgCount = 0`、`window.__xss === null`、`localStorage = 0`、`sessionStorage = 0`、`document.cookie = ""`。
- **Antigravity + Codex-Astra 主动汇报实证**：
  - 绑定会话后，`GET /v1/agents` 初期 `statusSource = "manual_registration"`。
  - 依据 [SKILL.md](file:///D:/Workspace/AIWorkHub/workhub/skills/workhub-report/SKILL.md) 仅通过 `--token-file` 调用 `bin/workhub.cmd report`（`started` / `completed`）、`node src/cli.mjs publish-artifact`（本地计算 SHA-256 `675e0dc9a20da12374209544400f4ac0f7a93b0bcd5cc763619d6179c47c1ec8`）、`waiting_review`、`ai-review`（`go`）及 `workhub.cmd status --owner-session-file`，完成后 `statusSource` 自动更新为 `"agent_reported"`。
- **配对备份、PostgreSQL 还原核验与 UI 空库续写**：
  - [backup-all.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/backup-all.ps1) 生成 3 份配对产物：`workhub-bundle.json`（20116 bytes）、`workhub-snapshot.sqlite`（139264 bytes）、`paperclip-db.sql.gz`（130389 bytes）。
  - [backup-paperclip-pg.mjs](file:///D:/Workspace/AIWorkHub/workhub/scripts/backup-paperclip-pg.mjs) `--restore-check` 创建临时库执行真实 `runDatabaseRestore`，校验 `companies=33, projects=30, issues=31, heartbeatRuns=0` 后清理临时库。
  - [restore-workhub.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/restore-workhub.ps1) `-ValidateOnly` 预检返回 `valid: true, restoreMode: "empty_target_full_restore", toInsert: 7`；随后第二空库经 UI 恢复成功，Owner 在 **Agents & Tools** 重授 `needs_reauthorization` 会话并签发新 `wh_ext_` 凭证，恢复后 Antigravity CLI 上报新 Run 与 Owner UI 人工进展全部成功。

---

## 4. 五大核心界面实测截图

1. **Dashboard**（任务总览、Inbox 审批、Trace 时间线与 Progress/Handoff）：[v01-dashboard.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-dashboard.png)
2. **Projects & Tasks**（Workspace/Project/Task 创建、多角色联动与作用域 Token 签发）：[v01-projects-tasks.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-projects-tasks.png)
3. **Agents & Tools**（会话来源证明 `agent_reported`、工作目录与设备信息）：[v01-agents-tools.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-agents-tools.png)
4. **Inbox**（未读角标、完成通知、`waiting_review` 审批与已读按钮）：[v01-inbox-approval.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-inbox-approval.png)
5. **Timeline & Backup**（全量 Trace v0.2.1 列表、`.json` 导出与空库校验还原）：[v01-timeline-backup.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-timeline-backup.png)
