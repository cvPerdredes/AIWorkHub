# AI WorkHub V0.1-A — 工程基线固化与 R2-01/R2-02 缺陷关闭报告

**Git Tag**：`v0.1-a`  
**工程仓库**：[workhub](file:///D:/Workspace/AIWorkHub/workhub)  
**上游锁定基线**：Paperclip `v2026.1202.0`（commit `1ffe1fecb0d2dab06987d89069fe502842f75d9b`，Core 零修改）

---

## 1. 工程基线建立

- 建立独立 Git 仓库 `D:\Workspace\AIWorkHub\workhub\`，源码、Web 界面、Schema、脚本、CLI 与测试完全自包含，去除对 `phase0.5b/` 目录的硬编码依赖。
- `.gitignore` 显式排除 `node_modules/`、`data/`、`backups/`、`*.sqlite*`、`*.token`、`*.log`、`.env`、`tmp/` 与运行时日志。
- 上游基线元数据固化于 [paperclip-baseline.json](file:///D:/Workspace/AIWorkHub/workhub/upstream/paperclip-baseline.json)。

---

## 2. R2-01：合法任务跨项目移动后的完整备份恢复

- **根因**：旧版 `validateRestoreBundle` 在跨实体一致性检查中错误地要求历史 `task_role_bindings.project_id`、`external_sessions.project_id`、`external_runs.project_id`、`artifact_versions.project_id` 与 `trace_events.projectId` 必须等于任务最新快照 `task_snapshots.project_id`。当同一个公司内的 Issue 从 Project A 移至 Project B 并继续记录进展后，整包预检误报 `409 snapshot_trace_mismatch`。
- **修复**（[service.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/service.mjs)）：
  - 以 `(company_id, issue_id)` 作为稳定任务身份锚点，校验所有实体的所属公司 `company_id` 必须与任务快照一致且持有有效非空 `project_id`，保留移动前的历史项目上下文。
  - 在单个 Session 血缘内部仍严格保持上下文一致：`run` 必须匹配其 `session` 的 `(companyId, projectId, issueId, principalId, role)`，`artifactVersion` 必须匹配其 `session` 与 `run`，外部 `traceEvent` 必须匹配其 `session`。
  - 悬空 `issue_id`（`T13`）、跨任务归属与跨公司引用继续原子拒绝（`409 snapshot_trace_mismatch`）。

---

## 3. R2-02：事件复合身份 `(companyId, eventId)` 全链路统一

- **根因**：实时表以 `(company_id, event_id)` 为复合主键，但旧导出格式 `eventMeta` 未携带 `companyId`，且 `validateRestoreBundle` 与 `replayCanonicalEventsForBundle` 以全局 `eventId` 建立索引，导致两家公司合法共用相同 `eventId` 时误报 `400 duplicate_bundle_key`。
- **修复**（[service.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/service.mjs)）：
  - 引入统一助手 `eventCompositeKey(companyId, eventId)`，统一 `replayCanonicalEventsForBundle`、`exportTraceBundle`、`validateRestoreBundle`、`compareTargetDbToBundle` 与 `applyRestoreBundle` 的事件索引。
  - 将导出 Bundle 升级为 `format: "aiworkhub.trace-bundle.v0.2.1-v0.1"`（`manifest.bundleVersion: "v0.1"`），在 `eventMeta` 中显式附带 `companyId`；同时在 `validateRestoreBundle` 中兼容导入旧版 `aiworkhub.trace-bundle.v0.2.1-r1`（通过唯一 `originalServerSeq` 自动对齐规范事件的 `companyId`）。
  - 同公司重复 `eventId` 冲突（`409`）与内容一致重试（`200 idempotent=true`）在恢复前后均严格保持。

---

## 4. V0.1-A 回归与统一恢复不变量实测

1. **修复专项时钟混用**：重构 [r2-remediation.test.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/r2-remediation.test.mjs) 将 `ownerSessionTtlMs` 过期验证隔离到独立的测试时钟会话，消除了墙钟与固定时钟混用问题。
2. **新增组合与复测套件**（[v01a-restore-invariants.test.mjs](file:///D:/Workspace/AIWorkHub/workhub/tests/v01a-restore-invariants.test.mjs)）：
   - 完整覆盖 Astra `check-r2.mjs` 全部 16 项检查（`T01–T13`、`R2-full-roundtrip`、`R2-01-Normal-Issue-Transfer-Restore-And-Roundtrip`、`R2-02-Company-Scoped-Event-Key-And-PostRestore-Semantics`），**16 / 16 全部 `PASS`**。
   - 另加 `r1` 旧格式向后兼容恢复、跨公司引用拒绝及完整闭环续写与二次恢复测试，总计 **19 / 19 `PASS`**。
3. **全量复跑结果**：
   - `validate-trace.mjs`：39/39 向量 `PASS`（v0.2 `4/4+8/8`，v0.2.1 `11/11+16/16`）
   - `integration.test.mjs`：**10 / 10 `PASS`**
   - `r1-remediation.test.mjs`：**14 / 14 `PASS`**
   - `r2-remediation.test.mjs`：**14 / 14 `PASS`**
   - `v01a-restore-invariants.test.mjs`：**19 / 19 `PASS`**
   - 全程 Paperclip `heartbeatRunsDelta = 0`。
