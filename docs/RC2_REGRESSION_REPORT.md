# AI WorkHub V0.1 RC2 — 全量回归与专题验证报告

**验证版本**：`v0.1-rc2`  
**仓库位置**：[D:\Workspace\AIWorkHub\workhub](file:///D:/Workspace/AIWorkHub/workhub)  
**上游 Paperclip 固定基线**：`v2026.1202.0`（commit `1ffe1fecb0d2dab06987d89069fe502842f75d9b`，Core `0` 修改）

---

## 一、全部 7 项 `npm run test:*` 套件实测结果（最终代码修改后复跑）

| 套件命令 | 测试脚本 | 规模 | 退出码 | 关键结果与心跳检查 |
| --- | --- | --- | --- | --- |
| `npm run test:trace` | [validate-trace.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/validate-trace.mjs) | 39 向量 | `0` | `v0.2-candidate`: valid `4/4`, invalid `8/8`; `v0.2.1-revised`: valid `11/11`, invalid `16/16` |
| `npm run test:integration` | [integration.test.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/integration.test.mjs) | 10 组 | `0` | `ALL 10 INTEGRATION REGRESSION SUITES PASSED!` |
| `npm run test:r1` | [r1-remediation.test.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/r1-remediation.test.mjs) | 14 项 | `0` | `ALL 14 M1-M3 REMEDIATION CASES PASSED! (Paperclip heartbeat delta=0)` |
| `npm run test:r2` | [r2-remediation.test.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/r2-remediation.test.mjs) | 14 项 | `0` | `ALL 14 P1-01/02/03 R2 REMEDIATION CASES PASSED! (Paperclip heartbeat delta=0)` |
| `npm run test:invariants` | [v01a-restore-invariants.test.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/v01a-restore-invariants.test.mjs) | 19 项 | `0` | `ALL 19 V0.1-A INVARIANT CASES PASSED! (Paperclip heartbeat delta=0)`（含全部 16 项原 Astra 检查 + 3 项 A3 组合） |
| `npm run test:rc2` | [rc2-remediation.test.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/rc2-remediation.test.mjs) | 4 大专项组 | `0` | `ALL RC2 REMEDIATION CHECKS PASSED!`（详见 [rc2-remediation-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/rc2-remediation-report.json)） |
| `npm run test:e2e` | [v01-browser-e2e.test.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/v01-browser-e2e.test.mjs) | 11 步端到端 | `0` | `"pass": true`，Edge `158.0.4370.61`，`paperclipHeartbeatRuns: 0`，`paperclipCredentialLeaks: 0`（`1003` 次请求），`xssImgCount: 0`（详见 [v01-e2e-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/v01-e2e-report.json)） |

---

## 二、RC2 新增专题验证要点（实测摘要）

1. **RC-04（浏览详情后重试）**：空库恢复 1 条事件 → 立即重试写入 0 → 浏览详情 `GET /external-runs` 与 `/workbench` 刷新时间戳 → 再次预检 `valid: true` 并应用写入 0；修改 Paperclip 真实标题并刷新后旧包预检与恢复返回 `409`；公司范围恢复返回 `400`；续写后导出 2 条事件成功恢复至第 3 空库。
2. **RC-02（Inbox 审批准闭环 + P2-B + P2-D）**：
   - 未传版本记录 `toolVersion: "unknown", toolVersionBasis: "unknown"`；显式 `sourceMetadata` 记录真实版本 `codex-cli/0.9.2`（`agent_reported`）。
   - 仅批准留存 `human_review_state='requested'` 并显示 `["accept_review", "request_changes"]`；`Mark Read` 不移除待办；独立 `accepted` 后退出 Inbox；`changes_requested` 后等待新版；原子 `review-and-approve` 对冲突 `eventId` 回滚 `409`，有效请求写两条关联事件并退出 Inbox，重启保持一致。
   - Handoff 区分 `paperclipAssignee: "local-board"`、`currentRunner` 与 `nextResponsible: "observer-demo"`。
3. **RC-01 & P2-E（两代正式配对恢复 & PS 5.1 中文 UTF-8）**：Windows PowerShell `5.1.19041.6456` 调用 `backup-all.ps1` 与 `restore-paired.ps1` 完成第 1 代恢复（5 事件 → 重授续写 → 中文检索完整）与第 2 代恢复（6 事件），核验 `heartbeatRunsForBundleCompanies = 0`；并验证篡改 Manifest、`paperclip` 库及非空目标目录均被拒绝。
4. **RC-03（实例安全启停）**：多轮启停、重复停止（`exit 0`）、重启数据持久化、杀包装进程模拟崩溃后清理孤儿 PG 端口 `54330`、无关合成进程保持存活、以及非本实例监听触发 `REFUSING_TO_KILL_UNOWNED_LISTENER` 安全拒绝（`exit 2`）。

---

## 三、UI 实测截图索引

- [v01-dashboard.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-dashboard.png)（包含 `Handoff -> owner_v01c_e2e`、已关闭审批后的净空待办、及 `#prog-feedback` 状态）
- [v01-inbox-approval.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-inbox-approval.png)（包含 `Accept & Approve` / `Accept Review` / `Request Changes` / `Approve Only` / `Reject` 独立操作与 `Refresh` / `Synced` 状态）
- [v01-projects-tasks.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-projects-tasks.png)
- [v01-agents-tools.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-agents-tools.png)
- [v01-timeline-backup.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-timeline-backup.png)
