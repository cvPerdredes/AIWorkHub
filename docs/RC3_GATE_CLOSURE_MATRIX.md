# AI WorkHub V0.1 RC3 — 发布门禁与工作包闭合矩阵

**发布门禁总览**：`RC-01`（WP1）、`RC-02`（RC2 已关闭保留回归）、`RC-03`（WP2）、`RC-04`（WP1）及历史 6 组回归 + 新增 WP1/WP2 组合专项在 `v0.1-rc3` 本地工程验证阶段全部通过，现提交 Codex-Astra 独立复验与 ChatGPT 综合审查后由人工裁决正式启用。

---

## 1. 四项 P1 发布门禁与五项 P2 状态

| 门禁 / 事项 | 归属工作包 | RC2 裁决状态 | RC3 工程整改与自验闭环情况 | 关键验证证据 |
|---|---|---|---|---|
| **RC-01 · 双端持久化恢复与跨端一致性** | WP1 | 部分通过（原生移动直接备份产出不一致） | `exportTraceBundle` 实时读取 Paperclip 权威状态构建 `taskMappings`；`backup-all.ps1` 强制 `--verify-paired-backup` 对实际 PG 转储与 SQLite 热备做跨端核验；通过 `v0.1-rc3` 两代移项目配对备份与 `restore-paired.ps1` 空库持久恢复闭环 | [wp1-consistency-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/wp1-consistency-report.json)、[rc2-remediation-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/rc2-remediation-report.json)、[test-wp1.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-wp1.txt) |
| **RC-02 · Inbox 审批准收尾** | 历史已关闭 | **已关闭** | 零回归：`Approve Only` 与 `Accept Review` 保持独立，`Accept & Approve` 原子收尾及冲突回滚、重启/恢复后 `accepted / approved` 均保持通过 | [rc2-remediation-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/rc2-remediation-report.json)、[v01-e2e-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/v01-e2e-report.json) |
| **RC-03 · 实例生命周期与精确进程归属** | WP2 | 部分通过（超时迟到监听；目录子串误命中只读程序） | 移除目录子串终止规则，改为 `launchToken` / 指纹 / 经校验后代 / `postmaster.pid` 多因子归属；实现 `STARTING`/`RUNNING`/`STOPPING`/`STOPPED`/`FAILED`/`DEGRADED` 状态机、启动部分失败回滚与迟到子进程清扫 | [wp2-lifecycle-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/wp2-lifecycle-report.json)、[test-wp2.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-wp2.txt) |
| **RC-04 · 恢复预检与严格权威幂等** | WP1 | 部分通过（未开详情时旧包误判 `200 idempotent_retry`） | `validateRestoreBundle` / `applyRestoreBundle` 实时核验 Paperclip 权威任务状态与 Sidecar 当前状态：仅浏览时间戳变化返回 `200` / `0` 插入；原生或 WorkHub 任一业务字段变更直接返回 `409`；Paperclip 不可达返回 `503`；严格拒绝不安全跨公司/跨任务及只读导出 | [wp1-consistency-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/wp1-consistency-report.json)、[test-wp1.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-wp1.txt) |
| **P2-A–P2-E** | RC2 已通过项 | **全部通过** | 全部保留：Inbox 轮询与 `stale` 提示、交接责任人展示、503 草稿保留重试、诚实 `toolVersion`（`unknown`/`agent_reported`）、Windows PowerShell 5.1 UTF-8 字节安全传输及中文数据全链路保留 | [test-rc2.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-rc2.txt)、[test-e2e.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-e2e.txt) |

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
