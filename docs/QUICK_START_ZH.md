# AI WorkHub V0.1 — 中文快速使用指南

> 正式版本：`v0.1.0`（Commit `5a81f0535e8ca2941ad316973834acb1c4c7007d` · Paperclip Core `v2026.1202.0`）  
> 工作模式：External-first（仅本机回环地址监听，Scheduler 与 Managed Mode 默认禁用）

---

## 0. 极简双击使用（推荐日常入口）

打开正式运行目录 `D:\Workspace\AIWorkHub\prod-v0.1\`，直接双击以下 `.bat` 文件即可完成全部日常操作（均已配置 UTF-8 防乱码及运行后暂停防闪退）：

| 文件名 | 用途说明 |
| --- | --- |
| `首次初始化账号.bat` | **仅首次使用执行一次**：引导创建 Owner 用户名及密码（隐藏输入，不落明文），也可用于重置口令 |
| `一键启动AIWorkHub.bat` | 启动 Paperclip 与 WorkHub，就绪后自动在默认浏览器打开 `http://127.0.0.1:3210/`；未初始化账号时会自动提醒先运行初始化 |
| `查看运行状态.bat` | 一键查看 WorkHub / Paperclip 状态、生命周期及 `3100 / 3210 / 54329` 端口监听情况 |
| `一键备份数据.bat` | 交互式隐藏输入 Owner 密码，生成经过跨库一致性校验的双端配对备份至 `backups\` |
| `一键关闭AIWorkHub.bat` | 安全停止 WorkHub 与 Paperclip 后台进程，并核验所有端口已释放 |

**首次使用三步走**：
1. 双击 `首次初始化账号.bat` → 设置并确认 Owner 密码。
2. 双击 `一键启动AIWorkHub.bat` → 等待约 20~60 秒自动弹出浏览器登录 `http://127.0.0.1:3210/`。
3. 使用结束后双击 `一键关闭AIWorkHub.bat` → 确认端口已释放后再关闭窗口（注意：直接关闭启动窗口不会停止后台服务）。

---

## 1. 启动和打开 AI WorkHub（命令行方式）

正式环境根目录：`D:\Workspace\AIWorkHub\prod-v0.1\`（所有操作命令均在该目录下运行，PowerShell 或 CMD 均可，`.ps1` 与 `.cmd` 配套提供）。

1. **首次初始化 Owner 账号密码（仅首次执行一次）**：
   ```powershell
   Set-Location D:\Workspace\AIWorkHub\prod-v0.1
   .\init-owner.ps1
   ```
   按提示输入用户名（默认 `owner`）、显示名称，并隐藏输入两次强口令（至少 8 位，建议 12 位以上，口令不会写入明文文件或命令行参数）。

2. **一键启动、查看状态与访问界面**：
   ```powershell
   .\start.ps1
   .\status.ps1
   ```
   * **WorkHub Workbench UI**（主工作台）：`http://127.0.0.1:3210/`
   * **Paperclip Native UI**（底层任务视图）：`http://127.0.0.1:3100/`
   * 在浏览器打开 `http://127.0.0.1:3210/`，使用你刚才设置的 Owner 账号登录（会话凭证仅驻留内存，刷新页面后需重新登录）。

---

## 2. 创建项目、任务及登记外部 AI 会话

1. 进入顶部 **Projects & Tasks** 视图：
   * 先创建 **Workspace (Company)**，再创建 **Project**，然后创建 **Task**（可填写分类与初始 **Next Action**）。
2. 为任务绑定参与角色（支持 6 种角色：`planner`、`executor`、`reviewer`、`ai_reviewer`、`observer`、`human_owner`）。
3. 为要接入的外部 AI 工具创建 **External Session**（填写 `toolId` / `toolType`、工作目录 `workdir`、线程 `threadId`、设备 `deviceId`、外部链接或期望交付路径 `deliverableLocation` 等）。
4. 创建成功后，界面会**仅显示一次**作用域隔离的外部凭证（格式为 `wh_ext_...`）。请将其保存为纯文本文件放入正式凭证目录，例如：
   `D:\Workspace\AIWorkHub\prod-v0.1\credentials\codex-task1.token`
   > **安全提醒**：切勿向外部 AI 工具提供人类 Owner 密码，也不要在命令行参数中直接传 `--token <明文>`，始终使用 `--token-file`。

---

## 3. 配置 AI 工具主动汇报 Skill

WorkHub 自带标准主动汇报 Skill：[skills/workhub-report/SKILL.md](file:///D:/Workspace/AIWorkHub/workhub/skills/workhub-report/SKILL.md)。

* **Antigravity / Codex / Claude 等工具通用配置方式**：
  * **方式 A（推荐，按需引用）**：在工具读取路径或任务提示词中直接提供路径 `D:\Workspace\AIWorkHub\workhub\skills\workhub-report\SKILL.md`。
  * **方式 B（全局安装，由你按需手动执行）**：将该文件复制到对应工具的用户 Skill 目录，例如：
    * Antigravity 全局技能：`%USERPROFILE%\.gemini\antigravity\skills\workhub-report\SKILL.md`
    * Codex 技能：`%USERPROFILE%\.codex\skills\workhub-report\SKILL.md`

---

## 4. 让 Codex、Antigravity 等工具汇报任务进展

登记会话并保存 `.token` 后，给外部 AI 工具发送类似如下指令即可让其主动汇报（将 `<SESSION_ID>`、`<TOKEN_FILE>`、`<RUN_ID>` 替换为实际值）：

```text
请读取 D:\Workspace\AIWorkHub\workhub\skills\workhub-report\SKILL.md 并按规范向 AI WorkHub 汇报本任务进展：
- WorkHub URL：http://127.0.0.1:3210
- Session ID：<SESSION_ID>
- Token 文件：D:\Workspace\AIWorkHub\prod-v0.1\credentials\<TOKEN_FILE>
- Run ID：<RUN_ID>
请通过 D:\Workspace\AIWorkHub\workhub\bin\workhub.cmd 依次上报：
1) 开始时汇报 started (seq=1)；
2) 阻塞或需要人工决策时汇报 blocked (seq=2)；
3) 产出成果后用 publish-artifact 发布交付物并汇报 waiting_review；
4) 若你是 ai_reviewer，使用 ai-review 上报 go / conditional_go / no_go；
5) 完成后汇报 completed。每次递增 --seq。
```

**常用手写参考命令**（工具自行调用或人工排障时使用）：
```powershell
# 开始执行
D:\Workspace\AIWorkHub\workhub\bin\workhub.cmd report --url http://127.0.0.1:3210 --session-id <SESSION_ID> --token-file D:\Workspace\AIWorkHub\prod-v0.1\credentials\<TOKEN_FILE> --run-id <RUN_ID> --seq 1 --status started

# 发布成果（自动本地计算 SHA-256）
D:\Workspace\AIWorkHub\workhub\bin\workhub.cmd publish-artifact --url http://127.0.0.1:3210 --session-id <SESSION_ID> --token-file D:\Workspace\AIWorkHub\prod-v0.1\credentials\<TOKEN_FILE> --run-id <RUN_ID> --seq 2 --artifact-version art-v1 --label "交付物 v1" --file <产物路径>

# 请求人工审查
D:\Workspace\AIWorkHub\workhub\bin\workhub.cmd report --url http://127.0.0.1:3210 --session-id <SESSION_ID> --token-file D:\Workspace\AIWorkHub\prod-v0.1\credentials\<TOKEN_FILE> --run-id <RUN_ID> --seq 3 --status waiting_review --artifact-version art-v1 --summary "已完成，请人工审查"

# 独立 AI 审查（仅限 ai_reviewer 角色会话）
D:\Workspace\AIWorkHub\workhub\bin\workhub.cmd ai-review --url http://127.0.0.1:3210 --session-id <REV_SESSION_ID> --token-file D:\Workspace\AIWorkHub\prod-v0.1\credentials\<REV_TOKEN_FILE> --run-id rev-1 --seq 1 --artifact-version art-v1 --recommendation go --summary "复核通过"
```

外部工具真实上报一次后，在 **Agents & Tools** 视图中该会话来源会自动从 `manual_registration` 切换为 `agent_reported`。

---

## 5. 查看 Inbox、处理审查及人工审批

1. 打开顶部 **Inbox** 视图（已登录且页面可见时每 12 秒自动刷新，也可随时点击 **Refresh**）。
2. 待处理成果版本会显示其**审查状态**与**审批状态**（二者独立）：
   * **Accept & Approve**：一次性原子记录“审查通过 + 人工批准”，并使条目从待办队列收尾。
   * **Accept Review** / **Request Changes**：仅记录审查意见（打回修改需后续重新提交审查）。
   * **Approve Only**：仅记录人工批准；若尚未审查完成，条目会继续留在待审队列中等待剩余审查动作，不会漏审。
   * **Reject**：驳回本次成果。
3. 列表中的 **Mark Read / Mark All Read** 仅用于管理个人提醒已读状态，不代替业务审查或审批。

---

## 6. 记录任务交接及下一步行动

1. 打开 **Dashboard**，在左侧 **Tasks At-a-Glance** 选中目标任务，即可直接查看当前 **Paperclip Assignee**、**Current Runner**、最近一次 **Handoff**（`Handoff -> <角色/参与者>`）以及 **Next** 行动。
2. 在右侧 **Log Progress / Log Handoff** 表单中：
   * 记录人工推进说明，指定交接目标参与者（`toParticipantId`）及下一阶段责任人/行动（`nextAction`）。
   * 若提交时恰逢网络或服务端异常，表单会自动保留你已填写的草稿并提示失败原因，可直接点击重试。

---

## 7. 日常备份、恢复及停止服务

### 7.1 数据、备份与日志位置

| 类别 | 正式路径 |
| --- | --- |
| WorkHub 正式 SQLite 数据库 | `D:\Workspace\AIWorkHub\prod-v0.1\data\workhub.sqlite` |
| Paperclip Home 与嵌入式 PG 数据 | `D:\Workspace\AIWorkHub\prod-v0.1\paperclip-home\` |
| 日常双端配对备份目录 | `D:\Workspace\AIWorkHub\prod-v0.1\backups\backup-YYYYMMDD-HHMMSS\` |
| 灾难恢复目标目录 | `D:\Workspace\AIWorkHub\prod-v0.1\restores\dr-YYYYMMDD-HHMMSS\` |
| 外部会话 Token 建议存放目录 | `D:\Workspace\AIWorkHub\prod-v0.1\credentials\` |
| 运行日志目录 | `D:\Workspace\AIWorkHub\workhub\data\logs\`（`workhub-server-prod-v01.log`、`paperclip-prod-v01-prod-v01.*.log`） |

### 7.2 日常双端配对备份（建议每周或重要里程碑前执行）

在服务运行状态下，执行：
```powershell
Set-Location D:\Workspace\AIWorkHub\prod-v0.1
.\backup.ps1
```
脚本会自动同时导出并交叉校验 WorkHub Bundle（`workhub-bundle.json`）、WorkHub SQLite 热备份（`workhub-snapshot.sqlite`）、Paperclip PG 备份（`paperclip-db.sql.gz`）以及 `backup-manifest.sha256.json`。

### 7.3 灾难恢复

* **完整双端恢复到新隔离恢复实例**（不覆盖现有正式库）：
  ```powershell
  Set-Location D:\Workspace\AIWorkHub\prod-v0.1
  .\restore.ps1 -Mode Paired -BackupDir .\backups\backup-YYYYMMDD-HHMMSS
  ```
* **仅向新初始化的空 WorkHub 库恢复扩展状态**：
  ```powershell
  .\restore.ps1 -Mode WorkHubOnly -BackupDir .\backups\backup-YYYYMMDD-HHMMSS
  ```
> 恢复完成后，未吊销的历史外部会话均会处于 `needs_reauthorization` 状态，请登录 **Agents & Tools** 手动重新授权生成新 Token 后再继续外部汇报。

### 7.4 安全停止服务

```powershell
Set-Location D:\Workspace\AIWorkHub\prod-v0.1
.\stop.ps1
.\status.ps1
```
确认返回 `WorkHub [prod-v01] (3210) and Paperclip (3100) stopped cleanly.` 且 `listeningPorts` 为空后即可关闭终端或关机。
