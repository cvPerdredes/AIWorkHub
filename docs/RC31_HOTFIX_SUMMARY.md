# AI WorkHub V0.1 RC3.1 — 发布热修复摘要

**基线**：`v0.1-rc3`（commit `c1b5d7fc49b0fa94a698c7762f3781071e350814`）→ `v0.1-rc3.1`  
**范围**：仅针对 Astra RC3 独立复验发现的最后一项阻塞条件（`RC-04` 空库浏览缓存自污染）实施轻量热修复；不重构总体架构，不引入 T3 Code、TaroBird 或 Paperclip 迁移。Paperclip Core（`v2026.1202.0`）保持 **0 修改**，`package-lock.json` 无改动。

---

## 1. 根因分析与定点修复

Astra RC3 复验（`empty-target-browse-repro.json` 及两次 `test:e2e` 失败）暴露出的问题根因在于：`task_snapshots` 缓存表同时混用于“界面只读展示缓存”和“业务纳管任务状态判定”。在空库登录后浏览界面（`GET /v1/workbench`、`GET /v1/issues/:id/external-runs`）触发 `resolveIssueSnapshot` 写入 `task_snapshots`，导致 `validateRestoreBundle` 误将空库判定为非空（`409`）。

本次在 [service.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/service.mjs)、[server.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/server.mjs) 与 [backup-paperclip-pg.mjs](file:///D:/Workspace/AIWorkHub/workhub/scripts/backup-paperclip-pg.mjs) 完成以下统一语义收敛：

1. **界定真实业务表（`REAL_BUSINESS_TABLES`）**：明确业务空库与纳管任务集合仅由 `task_role_bindings`、`external_sessions`、`external_runs`、`artifact_versions`、`trace_events`、`task_workhub_meta` 六张真实业务表决定，`task_snapshots` 仅作为可重建显示缓存，排除于 `countRealBusinessRows()` 之外。
2. **只读接口零缓存写库**：`getIssueExternalRuns` 传入 `{ persistCache: "none" }`、`getWorkbench` 移除行内 `UPDATE task_snapshots`；`POST /v1/issues` 与 `PATCH /v1/issues/:id` 未写入 `taskMeta` 时采用 `{ persistCache: "if_managed" }`，纯 GET、登录及浏览动作不再向空库或未纳管任务写入缓存行。
3. **恢复空库判定与事务内安全清理**：`validateRestoreBundle` 复用 `countRealBusinessRows()` 判断空库；`applyRestoreBundle` 在事务内复用同一规则二次校验后，先安全清理可重建缓存 `DELETE FROM task_snapshots`（绝不删除真实业务数据、Trace、`audit_conflicts`、`owner_accounts`、`owner_sessions`、`inbox_read_state`），再写入托管任务的最新映射；若事务中止，缓存清理与所有表写入完整回滚。
4. **导出、幂等与配对核验统一边界**：`exportTraceBundle`、`compareTargetDbToBundle` 及 `backup-paperclip-pg.mjs --verify-paired-backup` 均仅以六张真实业务表界定的托管任务范围（`getManagedBusinessIssueIds` / `getBundleManagedIssueIds`）为准；浏览未纳管任务不再污染导出范围或破坏严格同包幂等重试，Paperclip 权威校验（含 `503` 离线拒绝）与真实业务冲突拒绝（`409`）保持严格不变。
5. **旧版合法 Bundle 兼容策略**：Phase 1 仍完整校验旧版 Bundle 的 `taskMappings` 结构体与 `taskMappingsSha256` 清单完整性；Phase 2 及恢复落库与幂等比对仅采信由 Bundle 内真实业务实体引用的受管 `taskMappings` 子集（`managedBundleTasks`），忽略无业务实体支撑的历史纯缓存条目，从而在不破坏旧包安全前提下保证恢复与重复重试闭环。

---

## 2. 全量 10 组套件验证结果（含连续两次 `test:e2e`）

所有测试均在最终代码修改完成后，于隔离 Paperclip（`rc31-default`，`127.0.0.1:3100` / PG `54329`）下实跑通过：

| 套件 | 结果 / 规模 | 退出码 | 耗时 (ms) | 日志 / 证据 |
|---|---|---|---|---|
| `npm run test:trace` | `39/39` 向量通过 | `0` | `435` | [test-trace.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-trace.txt) |
| `npm run test:integration` | `10/10` 集成套件通过 | `0` | `1628` | [test-integration.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-integration.txt) |
| `npm run test:r1` | `14/14` R1 用例（`heartbeat delta=0`） | `0` | `980` | [test-r1.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-r1.txt) |
| `npm run test:r2` | `14/14` R2 用例（`heartbeat delta=0`） | `0` | `2123` | [test-r2.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-r2.txt) |
| `npm run test:invariants` | `19/19` V0.1-A 恢复不变量 | `0` | `3913` | [test-invariants.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-invariants.txt) |
| `npm run test:rc2` | `4/4` RC2 专项回归 | `0` | `185250` | [test-rc2.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-rc2.txt) |
| `npm run test:wp1` | `9/9` WP1 组合场景 + `6/6` 不变量（含原生移动配对备份与两代 DR） | `0` | `120735` | [test-wp1.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-wp1.txt)、[wp1-consistency-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/wp1-consistency-report.json) |
| `npm run test:wp2` | `11/11` WP2 生命周期与精确进程归属 | `0` | `214612` | [test-wp2.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-wp2.txt)、[wp2-lifecycle-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/wp2-lifecycle-report.json) |
| `npm run test:rc31` | **新增 10/10 RC3.1 缓存隔离与反例回归** | `0` | `5210` | [test-rc31.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-rc31.txt)、[rc31-hotfix-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/rc31-hotfix-report.json) |
| `npm run test:e2e`（第 1 次） | Edge `158.0.4370.61` E2E 通过（1002 请求 0 泄露） | `0` | `63604` | [test-e2e-run1.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-e2e-run1.txt) |
| `npm run test:e2e`（第 2 次） | Edge `158.0.4370.61` E2E 通过（1221 请求 0 泄露、0 错误、0 心跳） | `0` | `59725` | [test-e2e-run2.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/test-e2e-run2.txt)、[v01-e2e-report.json](file:///D:/Workspace/AIWorkHub/workhub/docs/v01-e2e-report.json) |

停机清理后验证端口 `3100..3295` 与 `54329..54345` 监听数为 **`0`**，`postgres.exe` 进程数为 **`0`**。

---

## 3. 代码差异摘要索引

完整 `v0.1-rc3..v0.1-rc3.1` 变更文件列表、统计与核心源码 Unified Diff 归档于 [rc3-vs-rc31-diff.txt](file:///D:/Workspace/AIWorkHub/workhub/docs/evidence/test-runs/rc3-vs-rc31-diff.txt)。
