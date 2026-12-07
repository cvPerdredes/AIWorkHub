# AI WorkHub V0.1 RC2 — 缺陷整改与改进总结

**基线演变**：`v0.1-rc1`（`b7ab55c43217c9bb28d114cc1660e14fb12998b4`） → `v0.1-rc2`  
**整改范围**：关闭 ChatGPT 裁决与 Astra 独立验收报告中的全部 4 项 P1 发布阻塞（`RC-01`–`RC-04`）及 5 项低成本体验/真实性改进（`P2-A`–`P2-E`）。  
**上游 Paperclip Core**：继续保持零修改（`v2026.1202.0`，`HEARTBEAT_SCHEDULER_ENABLED=false`，`managedMode=disabled`）。

---

## 一、四项 P1 发布阻塞修复前后对比

### 1. `RC-01`：双端持久化恢复（正式 CLI 与操作流程）
- **RC1 遗留证据**：[BACKUP_AND_RESTORE.md](file:///D:/Workspace/AIWorkHub/workhub/docs/BACKUP_AND_RESTORE.md) 仅提供 `--restore-check`（检查完即删除临时库），未提供普通用户可将 Paperclip PostgreSQL 转储持久化还原至独立空库并重连两端服务的正式产品命令。
- **RC2 整改实施**：
  - [backup-all.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/backup-all.ps1)：升级协调快照 Manifest 为 `manifestVersion: "v0.1-rc2"`（含 `consistencyMode: "coordinated_snapshot"`、`workhubBundleFormat`、`paperclipBaseline`、`bundleTraceSha256` 及产物哈希），新增 `-TargetDb` 支持从恢复实例再次完整备份，且备份过程建议先暂停外部写入或配合本地独立重启窗口保持两端一致。
  - [backup-paperclip-pg.mjs](file:///D:/Workspace/AIWorkHub/workhub/scripts/backup-paperclip-pg.mjs)：新增正式命令 `--restore-persistent <in.sql.gz> --target-db <db>`（仅允许回环主机，严格拒绝 `paperclip` / `postgres` / `template*` 及任何已存在库，创建新库并持久化保留；失败自动安全回滚删除新建空库）与 `--verify-association`（逐一核验 Bundle `taskMappings` 与恢复库内 Company / Project / Issue 关联及 `heartbeat_runs = 0`）。
  - [restore-paired.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/restore-paired.ps1)：新增官方双端持久灾难恢复入口，按“校验 Manifest 与 SHA-256 → 校验空目标目录及空闲端口 → PG 持久恢复 → 关联核验 → Owner 初始化 → 拉起指向恢复库的新 Paperclip & Sidecar 实例 → 还原 WorkHub Bundle → 验证 `needs_reauthorization` 会话并输出重授与回滚指引”全流程运行。
- **RC2 验证证据**：`npm run test:rc2` Check 3 仅使用正式脚本完成第 1 代备份（5 事件）→ `restore-paired.ps1` → 中文恢复验证 → 重授与续写 → 第 2 代备份（6 事件）→ 第 2 代持久恢复，两代 `heartbeatRunsForBundleCompanies = 0`；并验证拒绝篡改 Manifest、拒绝覆盖 `"paperclip"` 及拒绝非空目标目录。

### 2. `RC-02`：Inbox 审查及审批收尾与状态独立
- **RC1 遗留证据**：当成果版本已请求人类审查（`human_review_state = 'requested'`）后，Owner 在 Inbox 点击 Approve Version，`approval_state` 变为 `approved` 而 `human_review_state` 仍为 `requested`，导致条目滞留 Inbox 且仅剩 Mark Read 按钮。
- **RC2 整改实施**：
  - [service.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/service.mjs) 与 [server.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/server.mjs)：保持 AI Review、Human Review、Human Approval、Task State、Run State 五者完全独立；普通批准绝不隐式改写审查状态；新增事务级 `recordHumanReviewAndApprove`（`POST /v1/artifact-versions/:id/review-and-approve`），显式确认后在同一事务内原子写入 `human.review.recorded` (`accepted`) 与 `human.approval.recorded` (`approved`)。
  - `getInbox`：精确计算 `needsHumanReview` 与 `needsHumanApproval` 并输出剩余操作清单 `pendingActions`（`review_and_approve`、`accept_review`、`request_changes`、`approve`、`reject`）；全部必要动作完成后自动退出待处理列表；`changes_requested` 后等待 Agent 提交新版本；`readAt` 严格仅表示通知已读。
  - [app.js](file:///D:/Workspace/AIWorkHub/workhub/web/app.js)：Dashboard 与 Inbox 视图均按 `pendingActions` 渲染全部对应操作按钮（如 `Accept & Approve`、`Accept Review`、`Request Changes`、`Approve Only`、`Reject`）。
- **RC2 验证证据**：`npm run test:rc2` Check 2（独立审批保留审查待办、Mark Read 不移除待办、独立 Accept Review 后退出列表、`changes_requested` 流程、组合端点冲突回滚 `409` 与原子成功 `201`、重启与恢复后一致）与 `npm run test:e2e`（浏览器点击 `Accept & Approve` 生成两条规范 Trace 并退出待审列表，见 [v01-inbox-approval.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-inbox-approval.png) 与 [v01-dashboard.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-dashboard.png)）。

### 3. `RC-03`：安全可靠的一键停止与进程归属校验
- **RC1 遗留证据**：RC1 `stop-paperclip.ps1` 存在通过通用 `dev-runner.ts` 字样和按端口盲杀进程的风险，且在嵌套进程退出后发生过 1 次 54329 `postgres.exe` 残留。
- **RC2 整改实施**：
  - [start-paperclip-nonadmin.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/start-paperclip-nonadmin.ps1) 与 [start-workhub.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/start-workhub.ps1)：以 `bInheritHandles = false` 启动后台进程（彻底杜绝管道句柄继承阻塞），嵌入实例标识 `WORKHUB_INSTANCE_ID=<id>`，并将 root/child 进程 `(pid, creationDate, executablePath)`、`postmaster.pid` 校验的真实 `pgPort` 及 `usesExternalDatabaseUrl` 固化至 `paperclip-instance.json` 和 `workhub-instance-<id>.json`。
  - [stop-paperclip.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/stop-paperclip.ps1) 与 [stop-workhub.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/stop-workhub.ps1)：彻底移除通用 `dev-runner.ts` 正则与按端口盲杀逻辑；仅对通过元数据指纹、父子进程树、`DataDir`/`WORKHUB_INSTANCE_ID` 边界或 `postmaster.pid` 确认归属的进程按叶节点优先顺序终止，使用外部连接时绝不关闭共享 PG；若端口仍由未确认归属的外部进程占用，安全拒绝（返回退出码 `2` 并提示端口/PID/可执行文件信息）；重复执行停止幂等返回 `0`。
- **RC2 验证证据**：`npm run test:rc2` Check 4（连续启停、重复停止退出码 `0`、重启任务与数据一致、人为杀父进程模拟崩溃后清理孤儿 `postgres.exe` 释放实际端口 `54330`、无关合成进程保持存活、未归属 HTTP 监听安全拒绝退出码 `2` 且保留监听存活）。

### 4. `RC-04`：浏览详情后的恢复严格幂等与缓存边界
- **RC1 遗留证据**：空库恢复后调用任务详情 `GET /v1/issues/:id/external-runs` 更新了 `task_snapshots.fetched_at` 与 `task_context_json.snapshotAt`，导致再次预检/应用同一份备份时被 `compareTargetDbToBundle` 误判差异并返回 `409`。
- **RC2 整改实施**：
  - [service.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/service.mjs)：新增 `normalizeTaskSnapshotBusinessFacts`，在 `compareTargetDbToBundle` 中对 `task_snapshots` 比较业务事实字段（`issue_id`、`company_id`、`project_id`、`identifier`、`title`、`status`、`assignee_user_id` 及 `{ goal, acceptanceCriteria }`），明确排除纯缓存时间戳 `fetched_at`、`snapshotAt` 与读取角色字段 `role`；其余表和实体的全部业务与血缘检查保持严格逐字段一致。
- **RC2 验证证据**：`npm run test:rc2` Check 1（空库恢复 → 立即重试 `200/0` → 浏览详情及工作台刷新缓存 → 再次预检 `valid=true` 且应用 `200/0` → 在 Paperclip 修改真实任务标题后旧包预检与恢复立即返回 `409` → 公司范围备份仍拒 `400` → 重授续写并导出恢复至第三空库成功）。

---

## 二、五项低成本 P2 改进落实情况

| 编号 | 改进内容 | 实现位置 | 验证证据 |
| --- | --- | --- | --- |
| **P2-A** | Inbox 独立 `Refresh` 按钮、仅在登录且页面可见时触发单飞 12s 自动轮询、`visibilitychange` 同步；刷新失败保留现有 DOM 并提示 `Data may be stale` | [index.html](file:///D:/Workspace/AIWorkHub/workhub/web/index.html)、[app.js](file:///D:/Workspace/AIWorkHub/workhub/web/app.js) | `npm run test:e2e`（拦截 503 验证过期横幅与 DOM 保留 + 恢复同步） |
| **P2-B** | 在任务总览与详情区分 `Paperclip Assignee`、`Current Runner`、`Latest Handoff (Handoff -> <target>)` 与 `nextResponsible` | [service.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/service.mjs)、[app.js](file:///D:/Workspace/AIWorkHub/workhub/web/app.js) | `test:rc2` Check 2 & `test:e2e`（[v01-dashboard.png](file:///D:/Workspace/AIWorkHub/workhub/docs/screenshots/v01-dashboard.png)） |
| **P2-C** | 人工进度与交接保存失败时保留输入框内容、在 `#prog-feedback` 展示明确错误状态码，仅成功后清空 | [index.html](file:///D:/Workspace/AIWorkHub/workhub/web/index.html)、[app.js](file:///D:/Workspace/AIWorkHub/workhub/web/app.js) | `npm run test:e2e`（拦截 503 验证保留草稿并一次重试成功） |
| **P2-D** | 移除 `0.1-mock` 硬编码：默认记录 `toolVersion: "unknown", toolVersionBasis: "unknown"`；仅显式提供 `sourceMetadata` / CLI 参数时标为 `agent_reported` | [trace-v0.2.1-ingest-external.schema.json](file:///D:/Workspace/AIWorkHub/workhub/schemas/trace-v0.2.1-ingest-external.schema.json)、[service.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/service.mjs)、[cli.mjs](file:///D:/Workspace/AIWorkHub/workhub/src/cli.mjs) | `test:rc2` Check 2 |
| **P2-E** | 备份、恢复与校验脚本统一以原始 UTF-8 字节传输 JSON 并内置 `.NET SHA256` 校验，全面兼容 Windows PowerShell 5.1 与 PowerShell 7 | [backup-all.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/backup-all.ps1)、[restore-workhub.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/restore-workhub.ps1)、[build-v01-review-pack.ps1](file:///D:/Workspace/AIWorkHub/workhub/scripts/build-v01-review-pack.ps1) | `test:rc2` Check 3（Windows PowerShell `5.1.19041.6456` 全链路中文恢复通过） |
