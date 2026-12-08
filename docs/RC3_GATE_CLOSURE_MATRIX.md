# AI WorkHub V0.1 RC3 / RC3.1 — 发布门禁与工作包闭合矩阵

**发布门禁总览**：根据 Astra RC3 独立复验裁决，`RC-01`、`RC-02`、`RC-03` 及 `P2-A`–`P2-E` 已正式关闭；`RC3.1` 热修复（`v0.1-rc3.1`）已解决剩余 `RC-04` 空库浏览缓存自污染问题，并通过全量 10 组套件（含新增 10 项 `test:rc31` 反例及连续两次 `test:e2e`），现交由 Astra 定向复验。

---

## 1. 四项 P1 发布门禁与五项 P2 状态

| 门禁 / 事项 | 归属工作包 | Astra RC3 独立裁决 | RC3.1 热修复与验证闭合情况 | 关键验证证据 |
|---|---|---|---|---|
| **RC-01 · 双端持久化恢复与跨端一致性** | WP1 | **已关闭（Astra 确认）** | 保持通过：`WP1` 原生组合修改（不访问 Sidecar）后直接配对备份并两代空库恢复持续通过（`test:wp1` 0 退出，`test:e2e` 2/2 通过） | [wp1-consistency-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/wp1-consistency-report.json)、[test-wp1.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-wp1.txt) |
| **RC-02 · Inbox 审批准收尾** | RC2 已关闭 | **已关闭（零回归）** | 保持通过：`Approve Only` 与 `Accept Review` 独立、原子合并审批及重启/恢复保留均零回归 | [rc2-remediation-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/rc2-remediation-report.json)、[v01-e2e-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/v01-e2e-report.json) |
| **RC-03 · 实例生命周期与精确进程归属** | WP2 | **已关闭（Astra 确认）** | 保持通过：冷启动超时清理、延迟子进程拦截、部分失败回滚、只读观察者与外部共享 PG 保护均零回归 | [wp2-lifecycle-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/wp2-lifecycle-report.json)、[test-wp2.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-wp2.txt) |
| **RC-04 · 恢复预检与严格权威幂等** | WP1 + RC3.1 | 部分通过（RC3 存在空库 UI/GET 缓存写库致 `409`） | **RC3.1 热修复完成并自验通过（待 Astra 复验关闭）**：只读浏览零写库、空库判定与事务内清理仅针对六张真实业务表外可重建缓存，已通过 10 项反例与连续两次 `test:e2e` | [rc31-hotfix-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/rc31-hotfix-report.json)、[test-rc31.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-rc31.txt)、[test-e2e-run1.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-e2e-run1.txt)、[test-e2e-run2.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-e2e-run2.txt) |
| **P2-A–P2-E** | RC2 已通过项 | **全部核对通过** | 零回归 | [test-rc2.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-rc2.txt)、[test-e2e-run2.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-e2e-run2.txt) |

---

## 2. WP1 系统不变量（I1–I6）与 9 组组合验证映射

| 不变量 / 场景 | 验证结果 | 说明 |
|---|---|---|
| **I1** 正式报告成功的支持范围配对备份可通过空库恢复 | **PASS** | `WP1-S1` / `WP1-S6` / `WP1-S9`（PG 转储校验 + SQLite + Bundle 一致且 `restore-paired.ps1` 成功） |
| **I2** 恢复后当前任务状态与权威业务状态一致 | **PASS** | `WP1-S1` / `WP1-S2` / `WP1-S3` / `WP1-S4`（新项目归属、标题、状态、负责人恢复一致） |
| **I3** 历史 Trace 不因当前权威状态变化而改写 | **PASS** | `WP1-S1` / `WP1-S6`（移动前历史 Trace 保留旧 `projectId`，移动后新事件记录新 `projectId`） |
| **I4** 纯浏览与缓存时间戳变化不破坏严格幂等重试 | **PASS** | `WP1-S5`（刷新 `/external-runs` 与 `/workbench` 后同包返回 `200 idempotent_retry`、0 写入） |
| **I5** 真实业务变化不因 Sidecar 缓存未刷新而被忽略 | **PASS** | `WP1-S1` / `WP1-S2` / `WP1-S3`（不访问 Sidecar 时原生移动/标题/状态/负责人更改即触发旧包 `409`） |
| **I6** 非法关联与不支持恢复及不可达场景被拒绝且零写入 | **PASS** | `WP1-S7` / `WP1-S8`（跨公司 `409`、跨任务 `409`、PG-Bundle 漂移拒收、Paperclip 不可达 `503`、只读包 `400`） |

---

## 3. WP2 生命周期与精确进程归属（11 组场景）映射

| 用例编号 | 场景 | 验证结果 |
|---|---|---|
| `WP2-S1-NormalLifecycle` | 正常连续启停与 `RUNNING` / `STOPPED` 状态检查 | **PASS** |
| `WP2-S2-RepeatStop` | 重复执行 `stop-workhub.ps1` 幂等返回 `0` | **PASS** |
| `WP2-S3-RealTimeoutCleanup` | 真实 `2s` 健康检查超时中止清理，返回后 `8s` 观测 0 残留监听、0 `launchToken` 进程，`FAILED` | **PASS** |
| `WP2-S4-DelayedChildSweep` | 启动失败后延迟派生子进程在中止校验窗口被拦截清扫，无残留监听 | **PASS** |
| `WP2-S5-PartialFailureRollback` | Paperclip 就绪而 WorkHub 启动失败时自动回滚 Paperclip 与嵌入式 PG | **PASS** |
| `WP2-S6-WrapperAbnormalExit` | 强杀主 wrapper（`rootPid`）后 `stop-workhub.ps1` 释放孤儿 `postgres.exe` 与端口 | **PASS** |
| `WP2-S7-StatusReaderSurvives` | 独立只读状态观察者持续读取 `paperclip-instance.json` 全程存活并继续采样（`samplesAfterStop = 562`） | **PASS** |
| `WP2-S8-UnrelatedDataDirSurvives` | 命令行含完整 `PaperclipDataDir` 与工作目录的无关进程全程存活 | **PASS** |
| `WP2-S9-UnownedListenerRefusal` | 端口被未归属监听占用时启动拒绝；停止退出 `2`、保留 `DEGRADED` 元数据且未杀外部监听 | **PASS** |
| `WP2-S10-ExternalPgProtected` | `-DatabaseUrl` 连接外部共享 PG 时启停后外部 PG 保持存活与可查询 | **PASS** |
| `WP2-S11-RestartPersistence` | 停机后重启读回 Workspace 与任务数据持久化保持 | **PASS** |
