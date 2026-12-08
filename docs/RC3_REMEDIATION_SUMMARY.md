# AI WorkHub V0.1 RC3 — 最终发布整改总结

**基线演进**：`v0.1-rc2`（peeled commit `0fd3d68f2f704fdcfedc5e820e35fbbc72c46059`）→ `v0.1-rc3`  
**固定上游底座**：Paperclip `v2026.1202.0`（commit `1ffe1fecb0d2dab06987d89069fe502842f75d9b`，Paperclip Core `0` 修改，Scheduler 禁用，Managed Mode 禁用）  
**架构约束**：继续冻结 Paperclip Core + WorkHub Sidecar（SQLite + Web UI）+ External-first + 本机回环监听 + `package-lock.json` 零新增依赖。

---

## 1. 两个技术工作包的共同根因与系统级整改

针对 Astra RC2 独立复验指出的三项阻塞条件（`RC-01`、`RC-03`、`RC-04`），本轮收敛为 **WP1** 与 **WP2** 两个工作包，直接消除共同根因：

### 1.1 WP1：权威业务数据与备份恢复一致性（对应 `RC-01`、`RC-04`）

#### 根因
此前 WorkHub 导出（`exportTraceBundle`）直接读取 Sidecar 缓存表 `task_snapshots`，而恢复校验（`validateRestoreBundle`）和目标比对（`compareTargetDbToBundle`）仅比较 `task_snapshots` 与 Bundle。当用户在 Paperclip 原生 UI/API 直接移动项目、修改标题或更改状态/负责人且未打开 Sidecar 详情页时：
1. Sidecar 的 `task_snapshots` 仍保留过期归属；新导出的 `workhub-bundle.json` 与同代 `paperclip-db.sql.gz` 产生跨库矛盾（`moved-restore-association.json`），导致正式空库恢复关联校验失败。
2. 目标库 `task_snapshots` 未刷新时，旧备份在非空库上被 `compareTargetDbToBundle` 误判为与当前状态一致并返回 `200 idempotent_retry`（`native-project-move.json`）。

#### 统一三类数据语义与共用模块
新增统一模块 [authoritative-sync.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/authoritative-sync.mjs)，明确并隔离三类数据边界：
1. **Authoritative State**：Paperclip 当前 Company、Project、Issue、`title`、`status`、`assigneeUserId` 与任务上下文，通过 `normalizePaperclipIssueRecord`、`buildAuthoritativeTaskSnapshotRow` 与 `fetchAuthoritativeIssues` 读取并规范化（同时兼容 REST camelCase 与 PostgreSQL snake_case）。
2. **Cached State**：WorkHub SQLite `task_snapshots` 仅供离线摘要与界面渲染；通过 `normalizeTaskSnapshotBusinessFacts` 剔除缓存时间戳字段（`fetched_at`、`snapshotAt`、`role`），使纯浏览刷新缓存不影响严格幂等决策。
3. **Historical Facts**：`trace_events`、`external_sessions`、`external_runs`、`artifact_versions`、`task_role_bindings` 中的事件发生时刻上下文（含历史 `projectId`）。当前权威状态变化绝不改写历史 Trace。

#### 正式备份路径与跨端一致性核验
- **在线权威导出**（[service.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/service.mjs)、[server.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/server.mjs)）：正式无过滤全量导出（`GET /v1/traces/export`）强制实时向 Paperclip 查询并核验所有关联 `issueId` 的当前权威事实，直接以此生成 `taskMappings` 并仅刷新 `task_snapshots` 缓存表；历史表与 Trace 保持零改写。Paperclip 不可达时默认严格 fail-closed 返回 `503 paperclip_unreachable_for_backup`。
- **只读独立导出隔离**：仅当显式传入 `?readonly=1`（或 `?companyId=...`）时才允许离线或按公司过滤导出，并明确标记为 `exportScope: "unverified_readonly"` 或 `"company_filtered_readonly"` 且 `restorable: false`，恢复端点以 `400` 拒绝，杜绝与正式配对备份混淆。
- **跨端配对核验**（[backup-all.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/backup-all.ps1)、[backup-paperclip-pg.mjs](file:///D:/Workspace/AIWorkHub/workhub/scripts/backup-paperclip-pg.mjs)）：`backup-all.ps1` 前置检查 Paperclip `/api/health`，完成导出、SQLite 热备份和 PG 转储后，调用 `backup-paperclip-pg.mjs --verify-paired-backup` **将实际 PG 转储恢复至临时库并逐任务与 `workhub-bundle.json` 及 `workhub-snapshot.sqlite` 做全字段 `compareAuthoritativeIssueToTaskMapping` 核对**。任一不一致立即中止并清理 Manifest，不再生成不可恢复的成功清单；仅当全部通过后才写出 `manifestVersion: "v0.1-rc3"`（`consistencyMode: "verified_paired_snapshot"`）。
- **恢复预检与应用**（`validateRestoreBundle` / `applyRestoreBundle`）：不依赖用户是否访问过 Sidecar 详情，无论空库或非空库幂等重试均实时核验 Paperclip 权威状态与当前 Sidecar 状态；Paperclip 不可达返回 `503`（绝不错误确认 `valid` 或 `idempotent_retry`）；真实业务变更返回 `409` 且零写入；仅当权威状态、Sidecar 业务事实及 Trace 历史全一致且仅浏览时间戳变化时返回 `200 idempotent_retry`。

---

### 1.2 WP2：实例生命周期及精确进程归属（对应 `RC-03`）

#### 根因
1. `start-paperclip-nonadmin.ps1` 超时退出后未执行启动中止清理，且未防备 `cmd / npx / pnpm / node / postgres` 子进程在脚本返回后迟到启动监听；同时在失败路径中若 `taskkill` 遇到已自行退出的 PID 触发 `$ErrorActionPreference = "Stop"` 异常，可能中断清理状态落盘。
2. `stop-paperclip.ps1` 与 `start-paperclip-nonadmin.ps1` 原采用命令行包含数据目录子串（`$hasExactDir` / `$matchesDir`）的宽泛规则判定归属，导致仅以只读方式读取实例状态文件的独立观察者（Astra 复现 `python.exe` 读取 `paperclip-home/paperclip-instance.json`）被误选中。

#### 生命周期状态机与精确多因子归属
新增共用模块 [instance-lifecycle.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/instance-lifecycle.ps1)，重构 [start-paperclip-nonadmin.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/start-paperclip-nonadmin.ps1)、[stop-paperclip.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/stop-paperclip.ps1)、[start-workhub.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/start-workhub.ps1)、[stop-workhub.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/stop-workhub.ps1)、[status-workhub.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/status-workhub.ps1) 与 [restore-paired.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/restore-paired.ps1)：
1. **明确生命周期状态**：`STARTING` → `RUNNING` → `STOPPING` → `STOPPED`，异常或清理未净分别转入 `FAILED`（可验证已归零）或 `DEGRADED`（保留元文件与可操作 `remediationHint`）。
2. **移除宽泛目录匹配规则**：完全删除基于 `$ResolvedDataDir` 字符串匹配的进程选中逻辑。Paperclip 仅凭四重精确证据归属：`rootPid` + `CreationDate` + `ExecutablePath` 指纹（防 PID 复用）、创建时间戳校验证明后的父子树后代、白名单运行时（`cmd.exe`/`node.exe`/`tsx.exe`/`pnpm.exe`）命令行携带本次唯一 `WORKHUB_LAUNCH_TOKEN=<token>`（或 `WORKHUB_INSTANCE_ID` + 运行时标记）、以及仅在非外部 DB 模式下通过 `<DataDir>\instances\default\db\postmaster.pid` 第 1 行 PID 与第 2 行/命令行 DB 目录双校验确认的 `postgres.exe`。
3. **事务性启动回滚与迟到子进程清扫**：`start-paperclip-nonadmin.ps1` 在拉起进程前先落盘 `STARTING` 元数据与 `launchToken`，轮询期间持续增量记录子进程指纹；超时或早退时调用叶先父后终止 `Stop-VerifiedPidSet` 与多轮稳定窗口校验 `Invoke-PostStopVerification`，拦截并回收迟到子进程与端口监听，且绝不自动删除 `$DataDir`。`start-workhub.ps1` 若 Paperclip 启动成功但后续步骤或 WorkHub 健康失败，自动回滚刚拉起的 Paperclip 与 PG。
4. **外部共享 PostgreSQL 与独立读取者保护**：使用 `-DatabaseUrl` 时标记 `usesExternalDatabaseUrl = true`，跳过 `postmaster.pid` 与 `$PgPort` 检查；独立只读状态查看程序和命令行携带实例目录的无关进程保持完全存活。

---

## 2. 原失败场景（RC2）与修复后对照证据

| 对比项 | Astra RC2 失败证据（`reviews/v0.1-rc2`） | RC3 修复后验证结果（`v0.1-rc3`） |
|---|---|---|
| **原生移动后直接配对备份** | `moved-restore-association.json`：`bundleProject` 仍为旧项目 `ad5e9879...`，PG 为新项目 `80ca4808...`，关联校验退出 `1` | `WP1-S1-NativeMove`（[wp1-consistency-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/wp1-consistency-report.json)）：不访问 Sidecar 详情直接 `backup-all.ps1`，`--verify-paired-backup` 通过，`restore-paired.ps1` 两代空库恢复 `verifiedTasksCount = 2`、新项目与历史 Trace 各自准确 |
| **原生移动后旧包恢复误判** | `native-project-move.json`：未刷新详情时旧包 validate 与 apply 均返回 `200 idempotent_retry` | `WP1-S1` / `WP1-S2` / `WP1-S3`：原生移动、改标题、改状态/负责人且不打开 Sidecar 时，旧包对非空与空库均被拒绝 `409` 且 DB 零写入；仅浏览刷新仍保持 `200 idempotent_retry` |
| **启动超时迟到监听与残留** | `timeout-cleanup.json`：首次专项 3115 超时返回失败后本实例进程仍在 3115 监听 | `WP2-S3-RealTimeoutCleanup` & `WP2-S4-DelayedChildSweep`（[wp2-lifecycle-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/wp2-lifecycle-report.json)）：2s 真实超时与延迟派生子进程均在中止窗口清理归零，返回后连续 8 秒复测监听为 `0`、`launchToken` 进程为 `0`，元文件记录 `FAILED` |
| **只读观察程序进程误匹配** | `ownership-predicate.json`：只读读取 `paperclip-home/paperclip-instance.json` 的外部程序被原 `directoryPredicateMatches: true` 选中 | `WP2-S7-StatusReaderSurvives` & `WP2-S8-UnrelatedDataDirSurvives`：持续读取 `paperclip-instance.json` 的 `node` 观察者（`readerPid` 连续采样 562 条）及命令行带 `PaperclipDataDir` 的无关进程在多次 `stop-workhub.ps1` 与 wrapper 崩溃清理后均保持存活 |

### 2.1 RC2 冷启动超时历史记录保留

按审查要求如实保留历史事实：**在 RC2 独立复验中，同一快照前两次专项运行分别在第二代恢复实例（`3115`）与运维实例（`3116`）冷启动阶段等待健康检查超时，第三次在设置 `npm_config_offline=true` 与较短临时根目录后通过。上述环境调整从未被认定为超时问题根因；RC3 通过上述 WP2 启动事务、状态机、中止清理及返回后迟到进程验证机制从工程根因上使启动超时变得完全可控与可清理。**
