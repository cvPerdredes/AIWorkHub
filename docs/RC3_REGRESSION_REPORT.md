# AI WorkHub V0.1 RC3 — 全量测试与回归报告

**验证环境**：Windows + Windows PowerShell 5.1 / Node.js v26.13.1 + 隔离本机回环 Paperclip `v2026.1202.0`（端口 `3100`，嵌入式 PG `54329`，Scheduler 禁用，Managed Mode 禁用）+ Microsoft Edge `158.0.4370.61`。

---

## 1. 全量 9 组测试套件实跑结果

所有 9 组套件均在**最终代码冻结后**实跑通过，全部退出码为 `0`，无跳过或放宽断言，完整原始运行输出已归档于 `docs/evidence/test-runs/`：

| 套件命令 | 用例规模 / 核心内容 | 退出码 | 耗时 (ms) | 原始日志与 JSON 证据 |
|---|---|---|---|---|
| `npm run test:trace` | Trace v0.2 (`4+8`) + v0.2.1 (`11+16`) 共 **39** 项协议向量 | `0` | `422` | [test-trace.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-trace.txt) |
| `npm run test:integration` | 核心 Sidecar + Paperclip 集成 **10** 组 | `0` | `1335` | [test-integration.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-integration.txt) |
| `npm run test:r1` | Phase 0.5-B R1 鉴权与一致性整改 **14** 项（`heartbeat delta = 0`） | `0` | `963` | [test-r1.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-r1.txt) |
| `npm run test:r2` | Phase 0.5-B R2 凭证隔离与原子回滚 **14** 项（`heartbeat delta = 0`） | `0` | `2092` | [test-r2.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-r2.txt) |
| `npm run test:invariants` | V0.1-A 恢复不变量与向后兼容 **19** 项（`heartbeat delta = 0`） | `0` | `3665` | [test-invariants.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-invariants.txt) |
| `npm run test:rc2` | RC2 专项回归 **4** 大场景（Inbox 收尾、P2-B/D/E、两代 PS5.1 配对恢复、安全停机） | `0` | `176046` | [test-rc2.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-rc2.txt)、[rc2-remediation-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/rc2-remediation-report.json) |
| `npm run test:wp1` | WP1 **9** 组组合场景 & **6** 项系统不变量 (`I1`–`I6`)，含未访问 Sidecar 原生移动两代 DR | `0` | `111626` | [test-wp1.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-wp1.txt)、[wp1-consistency-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/wp1-consistency-report.json) |
| `npm run test:wp2` | WP2 **11** 组实例生命周期、超时迟到清理、部分失败回滚、只读观察者与外部共享 PG 保护 | `0` | `210319` | [test-wp2.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-wp2.txt)、[wp2-lifecycle-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/wp2-lifecycle-report.json) |
| `npm run test:e2e` | Microsoft Edge `158.0.4370.61` 端到端全流程（1,001 次 Paperclip 请求 `0` 凭据外传、`0` 控制台/页面错误、`0` 心跳调度、`5` 视图截图更新） | `0` | `63197` | [test-e2e.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-e2e.txt)、[v01-e2e-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/v01-e2e-report.json) |

---

## 2. 收尾隔离检查与基线完整度

- **Paperclip Core 基线**：`v2026.1202.0`（commit `1ffe1fecb0d2dab06987d89069fe502842f75d9b`）保持 **0 修改**（`upstream/paperclip-baseline.json`）。
- **依赖锁文件**：`git diff v0.1-rc2 -- package-lock.json` 为空，未引入任何外部依赖。
- **测试后收尾验证**：主测试实例 `[rc3-default]` 已通过 `scripts/stop-paperclip.ps1` 干净停机；全量端口扫描（`3100..3290` 与 `54329..54345`）监听数为 **`0`**，`postgres.exe` 进程数为 **`0`**。
- **UI 截图证据**（来自 `test:e2e` 本轮实跑）：
  - [v01-dashboard.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-dashboard.png)
  - [v01-projects-tasks.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-projects-tasks.png)
  - [v01-agents-tools.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-agents-tools.png)
  - [v01-inbox-approval.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-inbox-approval.png)
  - [v01-timeline-backup.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-timeline-backup.png)
