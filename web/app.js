let selectedIssueId = null;
let currentView = "dashboard";
let cachedHealth = null;
let cachedWorkbench = null;
let cachedInbox = null;
let cachedAgents = null;
let cachedTimeline = null;
let cachedOwner = null;
let cachedIssueDetail = null;
let refreshInFlight = false;
let inboxPollTimer = null;
// P1-01: Hold Owner session token strictly in page memory; never persist to cookies or Web Storage.
let ownerSessionToken = null;

function resolveInitialLang() {
  try {
    const q = new URLSearchParams(window.location.search).get("lang");
    if (q === "en" || q === "zh") return q;
  } catch {}
  try {
    const saved = window.localStorage.getItem("workhub_ui_lang");
    if (saved === "en" || saved === "zh") return saved;
  } catch {}
  return "zh";
}

let currentLang = resolveInitialLang();

const TOOL_PRESETS = {
  codex: {
    id: "codex",
    label: "Codex",
    tier: "cli_active",
    principal: "codex-local",
    agent: "codex-cli",
    partRole: "executor",
    sessRole: "executor",
    urlPlaceholder: "可选：本地或任务参考链接",
  },
  antigravity: {
    id: "antigravity",
    label: "Antigravity",
    tier: "cli_active",
    principal: "antigravity-local",
    agent: "antigravity-agent",
    partRole: "executor",
    sessRole: "executor",
    urlPlaceholder: "可选：本地或任务参考链接",
  },
  workbuddy: {
    id: "workbuddy",
    label: "Workbuddy",
    tier: "cli_active",
    principal: "workbuddy-local",
    agent: "workbuddy-agent",
    partRole: "observer",
    sessRole: "executor",
    urlPlaceholder: "可选：本地或任务参考链接",
  },
  dsh: {
    id: "dsh",
    label: "DSH",
    tier: "cli_active",
    principal: "dsh-local",
    agent: "dsh-cli",
    partRole: "executor",
    sessRole: "executor",
    urlPlaceholder: "可选：本地或任务参考链接",
  },
  "chatgpt-web": {
    id: "chatgpt-web",
    label: "ChatGPT (Web)",
    tier: "web_manual",
    principal: "chatgpt-web",
    agent: "chatgpt-browser",
    partRole: "planner",
    sessRole: "executor",
    urlPlaceholder: "https://chatgpt.com/c/...",
  },
  "gemini-web": {
    id: "gemini-web",
    label: "Gemini (Web)",
    tier: "web_manual",
    principal: "gemini-web",
    agent: "gemini-browser",
    partRole: "reviewer",
    sessRole: "executor",
    urlPlaceholder: "https://gemini.google.com/app/...",
  },
  "claude-web": {
    id: "claude-web",
    label: "Claude (Web)",
    tier: "web_manual",
    principal: "claude-web",
    agent: "claude-browser",
    partRole: "executor",
    sessRole: "executor",
    urlPlaceholder: "https://claude.ai/chat/...",
  },
};

const TASK_TEMPLATES = {
  dev_review: {
    id: "dev_review",
    category: "development",
    stepsZh: ["规划", "实现", "AI评审", "人工批准"],
    stepsEn: ["Plan", "Implement", "AI Review", "Human Approval"],
    nextActionZh: "明确方案边界与修改范围，随后指派 Codex / Antigravity 实现",
    nextActionEn: "Clarify plan scope and assign Codex / Antigravity to implement",
    rolesHintZh: "推荐角色：planner (ChatGPT Web) · executor (Codex / Antigravity) · ai_reviewer (Codex-Astra) · human_owner",
    rolesHintEn: "Recommended roles: planner (ChatGPT Web) · executor (Codex / Antigravity) · ai_reviewer (Codex-Astra) · human_owner",
  },
  research_synthesis: {
    id: "research_synthesis",
    category: "research",
    stepsZh: ["调研", "汇总", "人工定稿"],
    stepsEn: ["Research", "Synthesize", "Final Sign-off"],
    nextActionZh: "收集关键文献/数据并交由 AI 汇总初稿",
    nextActionEn: "Collect references/data and draft structured synthesis",
    rolesHintZh: "推荐角色：planner (Gemini Web / ChatGPT Web) · executor (Antigravity) · reviewer · human_owner",
    rolesHintEn: "Recommended roles: planner (Gemini Web / ChatGPT Web) · executor (Antigravity) · reviewer · human_owner",
  },
  doc_office: {
    id: "doc_office",
    category: "paper",
    stepsZh: ["起草", "审校", "定稿归档"],
    stepsEn: ["Draft", "Review", "Finalize & Archive"],
    nextActionZh: "产出文档初稿并安排结构与文字审校",
    nextActionEn: "Produce initial draft and schedule structured review",
    rolesHintZh: "推荐角色：executor (Claude Web / Antigravity) · reviewer · human_owner",
    rolesHintEn: "Recommended roles: executor (Claude Web / Antigravity) · reviewer · human_owner",
  },
};

const I18N = {
  zh: {
    pageTitle: "AI WorkHub — 个人 AI 任务工作台 (V0.1.1)",
    brandSubtitle: '个人 AI 任务管理工作台 &bull; Paperclip 权威任务底座 + External-First 协同 &bull; 托管模式: <strong>已禁用 (DISABLED)</strong>',
    langToggleBtn: "中文 / EN",
    "login.title": "Owner 管理员登录",
    "login.desc": "任务管理、外部 AI 会话绑定及人工审批均需显式登录 Owner 账号。会话凭证仅保存于当前页面内存，绝不写入 Cookie 或持久存储。",
    "login.username": "用户名",
    "login.password": "密码",
    "login.submit": "登录",
    "nav.dashboard": "总览看板",
    "nav.projects": "项目与任务",
    "nav.agents": "AI 工具与会话",
    "nav.inbox": "收件箱审批",
    "nav.timeline": "时间线与备份",
    "common.refresh": "刷新",
    "common.markAllRead": "全部标为已读",
    "common.keepUnchanged": "（保持不变）",
    "common.noneOption": "（无项目）",
    "common.allTasks": "全部任务",
    "common.inspect": "查看",
    "common.copied": "已复制",
    "common.copyFailed": "复制失败，请手动复制",
    "common.signOut": "退出登录",
    "dash.tasksTitle": "任务总览",
    "dash.loadingTasks": "正在加载任务列表...",
    "dash.inboxTitle": "待办收件箱与审批",
    "dash.loadingInbox": "正在加载收件箱...",
    "dash.detailTitle": "当前任务详情 — 参与角色、运行记录、交付物与时间线",
    "dash.copyContextBtn": "一键复制任务上下文（发给网页版 AI）",
    "dash.exportBtn": "导出并下载备份",
    "dash.detailEmpty": "请在上方选择一个任务，查看参与角色、外部工具会话、交付物与 Trace 时间线。",
    "dash.progressCardTitle": "记录人工进展 / 网页结论回填与一键交接",
    "dash.progSummaryLabel": "进展 / 交接摘要（可粘贴网页版 AI 结论）",
    "dash.progSummaryPh": "例如：已汇总 ChatGPT 方案论证，现交接 Codex 进入实现阶段",
    "dash.progPickParticipant": "快捷选择来源 / 交接对象",
    "dash.progPickDefault": "-- 可选：从当前任务绑定工具/角色选择 --",
    "dash.progNoteLabel": "交接对象 ID / 备注",
    "dash.progNotePh": "可选：目标参与者 ID 或补充说明",
    "dash.progStageLabel": "顺带更新当前阶段（可选）",
    "dash.progStagePh": "例如：实现 / AI评审 / 人工批准",
    "dash.progNextLabel": "顺带更新下一步动作（可选）",
    "dash.progNextPh": "例如：由 Codex 提交初版 PR",
    "dash.logProgressBtn": "记录进展",
    "dash.logHandoffBtn": "记录交接",
    "proj.wsCardTitle": "创建工作区与项目",
    "proj.wsNameLabel": "个人工作区名称",
    "proj.wsNamePh": "例如：科研与日常工程",
    "proj.wsSubmitBtn": "创建工作区",
    "proj.projCompanyLabel": "所属工作区",
    "proj.projNameLabel": "项目名称",
    "proj.projNamePh": "例如：文献综述与 V0.1 验证",
    "proj.projSubmitBtn": "创建项目",
    "proj.taskCardTitle": "创建任务 / 阶段模板与项目调整",
    "proj.taskCompanyLabel": "工作区",
    "proj.taskProjectLabel": "所属项目",
    "proj.taskTemplateLabel": "协作流程模板（可选，自动填充初始阶段与建议角色）",
    "proj.taskTitleLabel": "任务标题",
    "proj.taskTitlePh": "例如：完成文献对比综述并输出实验结论",
    "proj.taskCatLabel": "工作分类",
    "proj.taskStageLabel": "初始阶段（可选）",
    "proj.taskStagePh": "例如：规划 / 调研 / 起草",
    "proj.taskNextLabel": "下一步动作（可选）",
    "proj.taskNextPh": "例如：指派 Codex 执行调研",
    "proj.taskSubmitBtn": "创建任务",
    "proj.moveTitle": "调整任务阶段 / 状态或移动项目",
    "proj.moveTaskLabel": "目标任务",
    "proj.moveProjectLabel": "目标项目",
    "proj.moveStatusLabel": "Paperclip 状态",
    "proj.moveStageLabel": "更新当前阶段",
    "proj.moveStagePh": "可选：如 实现 / AI评审",
    "proj.moveNextLabel": "更新下一步动作",
    "proj.moveNextPh": "可选：更新后的下一步动作",
    "proj.moveSubmitBtn": "更新任务",
    "proj.partCardTitle": "绑定参与角色（仅限当前任务范围）",
    "proj.partTaskLabel": "目标任务",
    "proj.presetLabel": "常用 AI 工具快选（支持下方自由修改）",
    "proj.partPrincipalLabel": "参与者 ID / 名称",
    "proj.partPrincipalPh": "例如：codex-astra 或 owner",
    "proj.partRoleLabel": "任务角色",
    "proj.partToolLabel": "AI 工具 / 实例名称（可选）",
    "proj.partToolPh": "例如：ChatGPT (Web) / Codex / Antigravity / DSH",
    "proj.partSubmitBtn": "绑定参与者",
    "proj.sessCardTitle": "绑定外部工具会话（签发作用域隔离 Token）",
    "proj.sessTaskLabel": "目标任务",
    "proj.sessToolLabel": "工具 ID",
    "proj.sessRoleLabel": "执行角色",
    "proj.sessPrincipalLabel": "Principal ID",
    "proj.sessAgentLabel": "Agent 实例名",
    "proj.sessThreadLabel": "外部 Thread / 会话 ID",
    "proj.sessThreadPh": "可选：外部线程或对话 ID",
    "proj.sessDeviceLabel": "设备 ID",
    "proj.sessDevicePh": "例如：win10-workstation",
    "proj.sessWorkdirLabel": "本地工作目录",
    "proj.sessWorkdirPh": "例如：D:\\Workspace\\Project",
    "proj.sessUrlLabel": "外部会话链接 (http/https)",
    "proj.sessDeliverableLabel": "交付物路径 / 位置",
    "proj.sessDeliverablePh": "例如：artifacts/report.md",
    "proj.sessSubmitBtn": "创建作用域会话",
    "agents.title": "外部 AI 工具会话、接入分层与状态来源",
    "agents.subtitle": "区分 CLI 主动汇报与网页人工同步，以及手工登记与真实工具上报状态来源",
    "agents.loading": "正在加载 AI 工具与会话列表...",
    "inbox.title": "通知收件箱与人工审查 / 审批",
    "inbox.filterAll": "全部通知",
    "inbox.filterUnread": "仅未读",
    "inbox.filterWaiting": "待审查 / 待批准",
    "inbox.filterCompleted": "已完成运行",
    "inbox.filterAlert": "阻塞 / 失败 / 陈旧",
    "inbox.loading": "正在加载通知列表...",
    "tl.backupTitle": "数据备份与空库恢复",
    "tl.backupDesc": "V0.1 支持完整无过滤 Bundle 备份导出、恢复预检、空库事务恢复与 SQLite 在线热备份（VACUUM INTO）。恢复后的历史外部会话均自动置为“待重新授权”，需重授后再恢复外部汇报。",
    "tl.downloadBtn": "下载完整 .json 备份",
    "tl.sqliteBtn": "创建 SQLite 热备份",
    "tl.restoreSub": "备份文件预检与空库还原",
    "tl.restoreFileLabel": "选择导出的备份文件 (.json)",
    "tl.validateBtn": "预检校验",
    "tl.applyBtn": "执行空库恢复",
    "tl.timelineTitle": "Trace v0.2.1 全局时间线",
    "tl.allTasks": "全部任务",
    "tl.loading": "正在加载时间线...",
    "cat.research": "科研 (research)",
    "cat.development": "开发 (development)",
    "cat.office": "办公 (office)",
    "cat.study": "学习 (study)",
    "cat.paper": "论文 / 写作 (paper)",
    "cat.general": "通用 (general)",
  },
  en: {
    pageTitle: "AI WorkHub — Personal AI Task Manager (V0.1.1)",
    brandSubtitle: 'Personal AI Task Manager &bull; Paperclip Task Authority + External-First Workbench &bull; Managed Mode: <strong>DISABLED</strong>',
    langToggleBtn: "中文 / EN",
    "login.title": "Human Owner Sign-In",
    "login.desc": "Tasks, external agent sessions, and human approvals require explicit Owner login. Credentials live strictly in page memory only and never use host-shared cookies or persistent storage.",
    "login.username": "Owner Username",
    "login.password": "Password",
    "login.submit": "Sign In",
    "nav.dashboard": "Dashboard",
    "nav.projects": "Projects & Tasks",
    "nav.agents": "Agents & Tools",
    "nav.inbox": "Inbox",
    "nav.timeline": "Timeline & Backup",
    "common.refresh": "Refresh",
    "common.markAllRead": "Mark All Read",
    "common.keepUnchanged": "(keep unchanged)",
    "common.noneOption": "(none)",
    "common.allTasks": "All Tasks",
    "common.inspect": "Inspect",
    "common.copied": "Copied!",
    "common.copyFailed": "Copy failed",
    "common.signOut": "Sign Out",
    "dash.tasksTitle": "Tasks At-a-Glance",
    "dash.loadingTasks": "Loading tasks...",
    "dash.inboxTitle": "Actionable Inbox & Approvals",
    "dash.loadingInbox": "Loading inbox...",
    "dash.detailTitle": "Selected Task — Participants, Runs, Artifacts & Trace",
    "dash.copyContextBtn": "Copy Task Context (for Web AI)",
    "dash.exportBtn": "Export & Download Backup",
    "dash.detailEmpty": "Select a task above to inspect participants, external sessions, deliverables, and timeline.",
    "dash.progressCardTitle": "Record Manual Task Progress, Web Backfill or Handoff",
    "dash.progSummaryLabel": "Progress / Handoff Summary",
    "dash.progSummaryPh": "e.g. Synthesized ChatGPT findings and handed off implementation to Codex",
    "dash.progPickParticipant": "Quick Pick Source / Target Participant",
    "dash.progPickDefault": "-- Optional: pick bound participant or tool --",
    "dash.progNoteLabel": "Next Action / Target Agent",
    "dash.progNotePh": "Optional next step or recipient ID",
    "dash.progStageLabel": "Update Stage (Optional)",
    "dash.progStagePh": "e.g. Implement / AI Review / Human Approval",
    "dash.progNextLabel": "Update Next Action (Optional)",
    "dash.progNextPh": "e.g. Assign Codex for initial draft",
    "dash.logProgressBtn": "Log Progress",
    "dash.logHandoffBtn": "Log Handoff",
    "proj.wsCardTitle": "Create Workspace & Project",
    "proj.wsNameLabel": "Personal Workspace Name",
    "proj.wsNamePh": "e.g. Research & Daily Engineering",
    "proj.wsSubmitBtn": "Create Workspace",
    "proj.projCompanyLabel": "Workspace",
    "proj.projNameLabel": "Project Name",
    "proj.projNamePh": "e.g. Paper Reading & V0.1 Experiments",
    "proj.projSubmitBtn": "Create Project",
    "proj.taskCardTitle": "Create Task / Workflow Templates & Stage Update",
    "proj.taskCompanyLabel": "Workspace",
    "proj.taskProjectLabel": "Project",
    "proj.taskTemplateLabel": "Collaboration Template (Optional)",
    "proj.taskTitleLabel": "Task Title",
    "proj.taskTitlePh": "e.g. Implement literature survey synthesis",
    "proj.taskCatLabel": "Work Category",
    "proj.taskStageLabel": "Initial Stage (Optional)",
    "proj.taskStagePh": "e.g. Plan / Research / Draft",
    "proj.taskNextLabel": "Next Action (Optional)",
    "proj.taskNextPh": "e.g. Assign Antigravity executor",
    "proj.taskSubmitBtn": "Create Task",
    "proj.moveTitle": "Move Task / Update Stage & Paperclip Status",
    "proj.moveTaskLabel": "Task",
    "proj.moveProjectLabel": "Target Project",
    "proj.moveStatusLabel": "Paperclip Status",
    "proj.moveStageLabel": "Stage Label",
    "proj.moveStagePh": "Optional updated stage",
    "proj.moveNextLabel": "Next Action",
    "proj.moveNextPh": "Optional updated next action",
    "proj.moveSubmitBtn": "Update Task",
    "proj.partCardTitle": "Link Participant Role (Task Scope Only)",
    "proj.partTaskLabel": "Task",
    "proj.presetLabel": "Quick Preset AI Tool (Optional, editable below)",
    "proj.partPrincipalLabel": "Participant ID / Name",
    "proj.partPrincipalPh": "e.g. codex-astra or owner",
    "proj.partRoleLabel": "Role",
    "proj.partToolLabel": "AI Tool / Instance (Optional)",
    "proj.partToolPh": "e.g. ChatGPT (Web) / Codex / Antigravity / DSH",
    "proj.partSubmitBtn": "Link Participant",
    "proj.sessCardTitle": "Bind External Tool Session (Issues Scoped Reporting Token)",
    "proj.sessTaskLabel": "Task",
    "proj.sessToolLabel": "Tool ID",
    "proj.sessRoleLabel": "Execution Role",
    "proj.sessPrincipalLabel": "Principal ID",
    "proj.sessAgentLabel": "Agent Instance",
    "proj.sessThreadLabel": "Thread / Session ID",
    "proj.sessThreadPh": "Optional conversation or thread ID",
    "proj.sessDeviceLabel": "Device ID",
    "proj.sessDevicePh": "e.g. win10-workstation",
    "proj.sessWorkdirLabel": "Workspace Directory",
    "proj.sessWorkdirPh": "e.g. D:\\Workspace\\Project",
    "proj.sessUrlLabel": "Session Link (http/https)",
    "proj.sessDeliverableLabel": "Deliverable Location",
    "proj.sessDeliverablePh": "e.g. artifacts/report.md",
    "proj.sessSubmitBtn": "Create Scoped Session",
    "agents.title": "External Sessions, Tool Tiers & Status Provenance",
    "agents.subtitle": "Distinguishes CLI Active Reporting vs Web/Manual Sync and manual_registration vs agent_reported",
    "agents.loading": "Loading agents & sessions...",
    "inbox.title": "Notifications & Human Decisions",
    "inbox.filterAll": "All Notifications",
    "inbox.filterUnread": "Unread Only",
    "inbox.filterWaiting": "Waiting Review / Approval",
    "inbox.filterCompleted": "Completed Runs",
    "inbox.filterAlert": "Blocked / Failed / Stale",
    "inbox.loading": "Loading notifications...",
    "tl.backupTitle": "Backup & Empty-DB Restore",
    "tl.backupDesc": "V0.1 supports full unfiltered bundle backups, preflight checks, empty-DB restore, and hot SQLite backups (`VACUUM INTO`). Restored external sessions start as `needs_reauthorization`.",
    "tl.downloadBtn": "Download Full .json Backup",
    "tl.sqliteBtn": "Create Hot SQLite Backup",
    "tl.restoreSub": "Preflight & Restore from Backup File",
    "tl.restoreFileLabel": "Select Exported Backup (.json)",
    "tl.validateBtn": "Preflight Validate",
    "tl.applyBtn": "Apply Empty-DB Restore",
    "tl.timelineTitle": "Recent Trace v0.2.1 Timeline",
    "tl.allTasks": "All Tasks",
    "tl.loading": "Loading timeline...",
    "cat.research": "Research",
    "cat.development": "Development",
    "cat.office": "Office",
    "cat.study": "Study",
    "cat.paper": "Paper / Writing",
    "cat.general": "General",
  },
};

const ZH_STATUS_MAP = {
  ok: "正常",
  unknown: "未知",
  disabled: "已禁用 (DISABLED)",
  reachable: "已连通",
  unreachable: "不可达",
  todo: "待开始 (todo)",
  in_progress: "进行中 (in_progress)",
  done: "已完成 (done)",
  started: "已启动 (started)",
  running: "运行中 (running)",
  waiting: "等待中 (waiting)",
  waiting_review: "待审阅 (waiting_review)",
  blocked: "已阻塞 (blocked)",
  completed: "已完成 (completed)",
  completed_reported: "工具已报完成",
  failed: "失败 (failed)",
  stale: "可能陈旧 (stale)",
  none: "无",
  pending: "待处理",
  accepted: "已通过 (accepted)",
  changes_requested: "待修改 (changes_requested)",
  approved: "已批准 (approved)",
  rejected: "已驳回 (rejected)",
  go: "建议通过 (go)",
  conditional_go: "有条件通过 (conditional_go)",
  no_go: "不建议通过 (no_go)",
  active: "有效 (active)",
  needs_reauthorization: "待重新授权 (needs_reauthorization)",
  revoked: "已吊销 (revoked)",
  agent_reported: "工具主动汇报",
  manual_registration: "手工登记",
  run_completed: "运行已完成",
  waiting_review_item: "待审查交付物",
  waiting_approval: "待人工批准",
  blocked_or_error: "阻塞或异常",
  stale_run: "运行可能已陈旧",
  planner: "规划 (planner)",
  executor: "执行 (executor)",
  reviewer: "审查 (reviewer)",
  ai_reviewer: "AI评审 (ai_reviewer)",
  observer: "观察 (observer)",
  human_owner: "Owner (human_owner)",
};

function t(key) {
  return I18N[currentLang]?.[key] ?? I18N.en[key] ?? key;
}

function zhOrEn(zhText, enText) {
  return currentLang === "zh" ? zhText : enText;
}

function tStatus(val) {
  if (!val) return currentLang === "zh" ? "无" : "none";
  if (currentLang === "en") return String(val);
  return ZH_STATUS_MAP[val] ?? String(val);
}

function classifyToolTier(toolTypeOrId, sanitizedUrl) {
  const s = String(toolTypeOrId ?? "").trim().toLowerCase();
  if (/^(codex|antigravity|workbuddy|dsh)/.test(s)) return "cli_active";
  if (/web/.test(s) || /(chatgpt|gemini|claude)/.test(s)) return "web_manual";
  if (sanitizedUrl && /(chatgpt\.com|chat\.openai\.com|gemini\.google\.com|claude\.ai)/i.test(sanitizedUrl)) {
    return "web_manual";
  }
  return "cli_active";
}

function tTierLabel(tier) {
  if (tier === "web_manual") return zhOrEn("网页链接 / 人工同步", "Web Link / Manual Sync");
  return zhOrEn("CLI 主动汇报", "CLI Active Report");
}

function sanitizeNoSecret(text) {
  return String(text ?? "").replace(/\bwh_(ext|own)_[A-Za-z0-9_-]+\b/g, "[REDACTED_TOKEN]");
}

function safeFileSlug(raw) {
  const cleaned = String(raw ?? "tool").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "tool";
}

async function copyToClipboard(text, btn = null, feedbackEl = null) {
  const safeText = sanitizeNoSecret(text);
  let ok = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(safeText);
      ok = true;
    }
  } catch {}
  if (!ok) {
    try {
      const ta = document.createElement("textarea");
      ta.value = safeText;
      ta.className = "hidden";
      document.body.appendChild(ta);
      ta.classList.remove("hidden");
      ta.select();
      ok = document.execCommand("copy");
      ta.remove();
    } catch {}
  }
  if (btn) {
    const prev = btn.dataset.origLabel || btn.textContent;
    btn.dataset.origLabel = prev;
    btn.textContent = ok ? t("common.copied") : t("common.copyFailed");
    setTimeout(() => {
      if (btn.isConnected && btn.dataset.origLabel) {
        btn.textContent = btn.dataset.origLabel;
      }
    }, 1800);
  }
  if (feedbackEl) {
    feedbackEl.className = ok ? "ok-text" : "error-text";
    feedbackEl.textContent = ok ? t("common.copied") : t("common.copyFailed");
  }
  return ok;
}

function buildReportingPrompt(session, taskInfo = {}) {
  const origin = window.location.origin;
  const toolSlug = safeFileSlug(session.toolType || session.toolId || "tool");
  const shortSess = String(session.sessionId ?? "sess").replace(/^sess_/, "").slice(0, 8) || "session";
  const dateCompact = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const runId = `run-${toolSlug}-${dateCompact}-1`;
  const tokenFile = `D:\\Workspace\\AIWorkHub\\prod-v0.1\\credentials\\${toolSlug}-${shortSess}.token`;
  const skillPath = `D:\\Workspace\\AIWorkHub\\workhub\\skills\\workhub-report\\SKILL.md`;
  const cmdPath = `D:\\Workspace\\AIWorkHub\\workhub\\bin\\workhub.cmd`;
  const taskLine = taskInfo.identifier ? `${taskInfo.identifier}: ${taskInfo.title ?? ""}` : session.issueId;
  const isReviewer = session.role === "ai_reviewer";

  if (currentLang === "en") {
    const lines = [
      `Please read ${skillPath} and report progress for task "${taskLine}" to AI WorkHub:`,
      `- WorkHub URL: ${origin}`,
      `- Session ID: ${session.sessionId}`,
      `- Role: ${session.role}`,
      `- Recommended Run ID: ${runId}`,
      `- Token File (--token-file): ${tokenFile}`,
      `- CLI Launcher: ${cmdPath}`,
      `Security rule: Always use --token-file (never pass plaintext tokens via --token) and increment --seq monotonically (1, 2, 3...).`,
      "",
      isReviewer
        ? `Example command (ai_reviewer):`
        : `Example lifecycle commands:`,
      ...(isReviewer
        ? [
            `${cmdPath} ai-review --url ${origin} --session-id ${session.sessionId} --token-file "${tokenFile}" --run-id ${runId} --seq 1 --artifact-version art-v1 --recommendation go --summary "Verification passed"`,
          ]
        : [
            `1) Start: ${cmdPath} report --url ${origin} --session-id ${session.sessionId} --token-file "${tokenFile}" --run-id ${runId} --seq 1 --status started`,
            `2) Publish artifact: ${cmdPath} publish-artifact --url ${origin} --session-id ${session.sessionId} --token-file "${tokenFile}" --run-id ${runId} --seq 2 --artifact-version art-v1 --label "Draft v1" --file <deliverable_path>`,
            `3) Request review: ${cmdPath} report --url ${origin} --session-id ${session.sessionId} --token-file "${tokenFile}" --run-id ${runId} --seq 3 --status waiting_review --artifact-version art-v1 --summary "Ready for Owner review"`,
            `4) Complete: ${cmdPath} report --url ${origin} --session-id ${session.sessionId} --token-file "${tokenFile}" --run-id ${runId} --seq 4 --status completed --summary "Execution complete"`,
          ]),
    ];
    return sanitizeNoSecret(lines.join("\n"));
  }

  const lines = [
    `请先阅读 ${skillPath}，并按规范向 AI WorkHub 汇报任务「${taskLine}」的进展：`,
    `- WorkHub URL：${origin}`,
    `- Session ID：${session.sessionId}`,
    `- 执行角色：${session.role}`,
    `- 推荐 Run ID：${runId}`,
    `- Token 文件路径：${tokenFile}`,
    `- 上报 CLI：${cmdPath}`,
    `安全约束：严禁在命令行中明文传入 --token，必须使用 --token-file；同一 Run ID 下每次上报严格递增 --seq (1, 2, 3...)。`,
    "",
    isReviewer ? "AI 评审示例命令：" : "常用生命周期汇报命令：",
    ...(isReviewer
      ? [
          `${cmdPath} ai-review --url ${origin} --session-id ${session.sessionId} --token-file "${tokenFile}" --run-id ${runId} --seq 1 --artifact-version art-v1 --recommendation go --summary "已完成独立复核"`,
        ]
      : [
          `1) 开始执行：${cmdPath} report --url ${origin} --session-id ${session.sessionId} --token-file "${tokenFile}" --run-id ${runId} --seq 1 --status started`,
          `2) 发布交付物：${cmdPath} publish-artifact --url ${origin} --session-id ${session.sessionId} --token-file "${tokenFile}" --run-id ${runId} --seq 2 --artifact-version art-v1 --label "交付物 v1" --file <产物文件路径>`,
          `3) 请求人工审查：${cmdPath} report --url ${origin} --session-id ${session.sessionId} --token-file "${tokenFile}" --run-id ${runId} --seq 3 --status waiting_review --artifact-version art-v1 --summary "已完成并提交人工审查"`,
          `4) 完成汇报：${cmdPath} report --url ${origin} --session-id ${session.sessionId} --token-file "${tokenFile}" --run-id ${runId} --seq 4 --status completed --summary "执行已完成"`,
        ]),
  ];
  return sanitizeNoSecret(lines.join("\n"));
}

function buildWebContextPrompt(detail) {
  if (!detail?.paperclipIssue) return "";
  const issue = detail.paperclipIssue;
  const meta = detail.taskMeta ?? {};
  const parts = (detail.roleBindings ?? []).filter((b) => !b.revoked_at);
  const sessions = detail.sessions ?? [];
  const runs = detail.runs ?? [];
  const artifacts = detail.artifactVersions ?? [];
  const humanEvents = (detail.events ?? [])
    .filter((e) => String(e.eventType ?? "").startsWith("human.task."))
    .slice(-3);

  const partText =
    parts.length > 0
      ? parts.map((b) => `${b.display_name || b.principal_id} (${b.role}${b.tool_type ? ` / ${b.tool_type}` : ""})`).join("；")
      : zhOrEn("暂无绑定角色", "None bound");
  const sessText =
    sessions.length > 0
      ? sessions
          .map((s) => {
            const rawTool = s.toolType || s.toolId;
            const toolDisp = TOOL_PRESETS[rawTool]?.label ?? rawTool;
            const tier = classifyToolTier(rawTool, s.sanitizedUrl);
            return `${toolDisp} [${tTierLabel(tier)}] (${s.role}, session=${s.sessionId}${s.deliverableLocation ? `, 交付=${s.deliverableLocation}` : ""})`;
          })
          .join("；")
      : zhOrEn("暂无外部会话", "None bound");
  const artText =
    artifacts.length > 0
      ? artifacts.slice(-3).map((a) => `${a.artifactVersionId} (${a.label}) [AI:${a.aiReviewState} / 人工:${a.humanReviewState} / 审批:${a.approvalState}]`).join("；")
      : zhOrEn("暂无交付物", "None");
  const runText =
    runs.length > 0
      ? runs.slice(-2).map((r) => `${r.runId} (${r.principalId}): ${r.effectiveRunState} (seq ${r.highestProducerSeq})`).join("；")
      : zhOrEn("暂无运行记录", "None");
  const humanText =
    humanEvents.length > 0
      ? humanEvents
          .map((e) => {
            const p = e.payload ?? {};
            const target = p.toParticipant ? ` -> ${p.toParticipant}` : "";
            return `[${e.eventType}${target}] ${p.summary ?? ""}`;
          })
          .join(" | ")
      : zhOrEn("暂无人工进展或交接记录", "None");

  if (currentLang === "en") {
    return sanitizeNoSecret(
      [
        `# AI WorkHub Task Context`,
        `- Task: ${issue.identifier || issue.id} — ${issue.title ?? ""}`,
        `- Paperclip Status: ${issue.taskState ?? "unknown"} | Stage: ${meta.stageLabel ?? "unset"} | Category: ${meta.category ?? "general"}`,
        `- Next Action: ${meta.nextAction ?? "unset"}`,
        `- Participants: ${partText}`,
        `- Bound Sessions: ${sessText}`,
        `- Recent Runs: ${runText}`,
        `- Recent Human Progress / Handoffs: ${humanText}`,
        `- Latest Artifacts: ${artText}`,
        "",
        `Please provide concise conclusions, concrete next steps, or draft content for this stage so I can paste your output back into WorkHub.`,
      ].join("\n")
    );
  }

  return sanitizeNoSecret(
    [
      `# AI WorkHub 任务协同上下文`,
      `- 任务：${issue.identifier || issue.id} — ${issue.title ?? ""}`,
      `- 任务状态：${tStatus(issue.taskState)} | 当前阶段：${meta.stageLabel ?? "未设置"} | 分类：${meta.category ?? "general"}`,
      `- 下一步动作：${meta.nextAction ?? "未设置"}`,
      `- 参与角色与工具：${partText}`,
      `- 已绑定会话：${sessText}`,
      `- 最近运行状态：${runText}`,
      `- 最近人工进展/交接：${humanText}`,
      `- 最新交付物状态：${artText}`,
      "",
      `请基于以上上下文直接给出当前阶段的分析结论、修改建议或可执行产出，便于我回填至 AI WorkHub 并交接下一步。`,
    ].join("\n")
  );
}

function applyStaticTranslations() {
  document.documentElement.lang = currentLang === "zh" ? "zh-CN" : "en";
  document.title = t("pageTitle");
  const sub = document.getElementById("brand-subtitle");
  if (sub) sub.innerHTML = t("brandSubtitle");
  const langBtn = document.getElementById("lang-toggle-btn");
  if (langBtn) {
    langBtn.textContent = currentLang === "zh" ? "中文 / EN" : "EN / 中文";
  }

  for (const node of document.querySelectorAll("[data-i18n]")) {
    const key = node.getAttribute("data-i18n");
    if (key) node.textContent = t(key);
  }
  for (const node of document.querySelectorAll("[data-i18n-placeholder]")) {
    const key = node.getAttribute("data-i18n-placeholder");
    if (key) node.placeholder = t(key);
  }

  // Template select labels
  const tmplSel = document.getElementById("task-template");
  if (tmplSel) {
    const map = {
      "": zhOrEn("-- 不使用模板（自由填写）--", "-- No template (custom) --"),
      dev_review: zhOrEn("开发协作：规划 → 实现 → AI评审 → 人工批准", "Dev Loop: Plan → Implement → AI Review → Human Approval"),
      research_synthesis: zhOrEn("科研汇总：调研 → 汇总 → 人工定稿", "Research: Research → Synthesize → Final Sign-off"),
      doc_office: zhOrEn("文档写作：起草 → 审校 → 定稿归档", "Writing: Draft → Review → Finalize & Archive"),
    };
    for (const opt of tmplSel.options) {
      if (map[opt.value] !== undefined) opt.textContent = map[opt.value];
    }
    updateTemplateHint();
  }

  // Tool preset optgroups & placeholder options
  for (const selId of ["part-tool-preset", "sess-tool-preset"]) {
    const sel = document.getElementById(selId);
    if (!sel) continue;
    const groups = sel.querySelectorAll("optgroup");
    if (groups[0]) groups[0].label = zhOrEn("本地可主动汇报工具 (CLI 主动汇报)", "Local Active Reporting Tools (CLI)");
    if (groups[1]) groups[1].label = zhOrEn("网页 / 人工同步工具 (网页链接/人工回填)", "Web / Manual Sync Tools (Web Link / Backfill)");
    if (sel.options[0]) {
      sel.options[0].textContent = zhOrEn("-- 选择预设工具或直接自定义 --", "-- Pick preset tool or customize below --");
    }
  }
  updateSessionTierHint();

  const pickSel = document.getElementById("prog-participant-select");
  if (pickSel && pickSel.options[0]) {
    pickSel.options[0].textContent = t("dash.progPickDefault");
  }
}

function updateTemplateHint() {
  const sel = document.getElementById("task-template");
  const hint = document.getElementById("task-template-hint");
  if (!sel || !hint) return;
  const tpl = TASK_TEMPLATES[sel.value];
  if (!tpl) {
    hint.classList.add("hidden");
    hint.textContent = "";
    return;
  }
  const steps = currentLang === "zh" ? tpl.stepsZh : tpl.stepsEn;
  const roleHint = currentLang === "zh" ? tpl.rolesHintZh : tpl.rolesHintEn;
  hint.classList.remove("hidden");
  hint.textContent = `${zhOrEn("预设阶段流程：", "Stage flow: ")}${steps.join(" → ")} | ${roleHint}`;
}

function updateSessionTierHint() {
  const hint = document.getElementById("sess-tier-hint");
  const toolVal = document.getElementById("sess-tool")?.value ?? "";
  const urlVal = document.getElementById("sess-url")?.value ?? "";
  if (!hint) return;
  const tier = classifyToolTier(toolVal, urlVal);
  if (tier === "web_manual") {
    hint.textContent = zhOrEn(
      "接入分层：网页链接 / 人工同步 — 建议填写外部会话链接，后续在看板使用“一键复制任务上下文”与快捷回填同步进展。",
      "Tier: Web Link / Manual Sync — bind the https:// session link and sync via Copy Task Context + quick backfill."
    );
  } else {
    hint.textContent = zhOrEn(
      "接入分层：CLI 主动汇报 — 创建会话后将签发 wh_ext_... 凭证，可一键复制标准汇报提示词给本地工具执行。",
      "Tier: CLI Active Report — issues scoped wh_ext_... credential with one-click reporting prompt."
    );
  }
}

function setSyncStatus(text, isError = false) {
  for (const id of ["dash-sync-status", "inbox-sync-status"]) {
    const node = document.getElementById(id);
    if (!node) continue;
    node.className = isError ? "error-text" : "muted";
    node.textContent = text;
  }
}

function stopInboxPolling() {
  if (inboxPollTimer !== null) {
    clearInterval(inboxPollTimer);
    inboxPollTimer = null;
  }
}

function startInboxPolling() {
  stopInboxPolling();
  inboxPollTimer = setInterval(() => {
    if (!ownerSessionToken || document.visibilityState !== "visible" || refreshInFlight) return;
    void refreshAll();
  }, 12000);
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "className") node.className = v;
    else if (k === "textContent") node.textContent = String(v ?? "");
    else if (k === "type") node.type = v;
    else if (k === "value") node.value = String(v ?? "");
    else if (k === "selected") node.selected = Boolean(v);
    else if (k === "title") node.title = String(v ?? "");
    else if (k.startsWith("data-")) node.setAttribute(k, String(v ?? ""));
  }
  for (const child of children) {
    if (typeof child === "string") {
      node.appendChild(document.createTextNode(child));
    } else if (child) {
      node.appendChild(child);
    }
  }
  return node;
}

function makeSafeExternalLink(rawUrl, customLabel = null) {
  try {
    const parsed = new URL(String(rawUrl));
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const a = document.createElement("a");
    a.href = parsed.toString();
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    if (customLabel) {
      a.className = "btn-link";
      a.textContent = customLabel;
      a.title = parsed.toString();
    } else {
      a.textContent = parsed.toString();
    }
    return a;
  } catch {
    return null;
  }
}

function renderStageStepper(stageLabel) {
  if (!stageLabel) return null;
  const trimmed = String(stageLabel).trim();
  let matchedSteps = null;
  let activeIdx = -1;
  for (const tpl of Object.values(TASK_TEMPLATES)) {
    const zhIdx = tpl.stepsZh.indexOf(trimmed);
    if (zhIdx !== -1) {
      matchedSteps = currentLang === "zh" ? tpl.stepsZh : tpl.stepsEn;
      activeIdx = zhIdx;
      break;
    }
    const enIdx = tpl.stepsEn.indexOf(trimmed);
    if (enIdx !== -1) {
      matchedSteps = currentLang === "zh" ? tpl.stepsZh : tpl.stepsEn;
      activeIdx = enIdx;
      break;
    }
  }
  if (!matchedSteps) return null;

  const nodes = [
    el("span", { className: "muted", textContent: zhOrEn("阶段进度：", "Workflow Stage: ") }),
  ];
  matchedSteps.forEach((step, idx) => {
    const cls = idx < activeIdx ? "stage-step done" : idx === activeIdx ? "stage-step current" : "stage-step";
    nodes.push(el("span", { className: cls, textContent: step }));
    if (idx < matchedSteps.length - 1) {
      nodes.push(el("span", { className: "stage-arrow", textContent: "→" }));
    }
  });
  return el("div", { className: "stage-stepper", "data-testid": "stage-stepper" }, nodes);
}

function clearSensitiveDom() {
  selectedIssueId = null;
  cachedWorkbench = null;
  cachedInbox = null;
  cachedAgents = null;
  cachedTimeline = null;
  cachedIssueDetail = null;
  document.getElementById("kpi-strip").replaceChildren();
  document.getElementById("issues-list").replaceChildren();
  document.getElementById("inbox-list").replaceChildren();
  document.getElementById("issue-detail-body").replaceChildren();
  document.getElementById("agents-table-wrap").replaceChildren();
  document.getElementById("full-inbox-wrap").replaceChildren();
  document.getElementById("timeline-table-wrap").replaceChildren();
  document.getElementById("export-preview").textContent = "";
  const copyFb = document.getElementById("detail-copy-feedback");
  if (copyFb) copyFb.textContent = "";
  const progFb = document.getElementById("prog-feedback");
  if (progFb) {
    progFb.className = "muted";
    progFb.textContent = "";
  }
  setSyncStatus("");
  document.getElementById("sess-token-output").replaceChildren();
  document.getElementById("agent-reauth-output").replaceChildren();
}

async function api(url, opts = {}) {
  if (typeof url !== "string" || !url.startsWith("/") || url.startsWith("//")) {
    throw new Error("Refusing non-same-origin request URL");
  }
  const headers = { ...(opts.headers ?? {}) };
  if (ownerSessionToken && !opts.skipOwnerAuth) {
    headers.authorization = `Bearer ${ownerSessionToken}`;
  }
  let res;
  try {
    res = await fetch(url, { ...opts, headers, credentials: "omit" });
  } catch (err) {
    return {
      ok: false,
      status: 0,
      networkError: true,
      json: { error: err instanceof Error ? err.message : "network_error" },
    };
  }
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = {};
  }
  if (res.status === 401 && ownerSessionToken && !opts.skipAutoReset) {
    ownerSessionToken = null;
    stopInboxPolling();
    clearSensitiveDom();
  }
  return { ok: res.ok, status: res.status, json };
}

function switchView(viewName) {
  currentView = viewName;
  for (const btn of document.querySelectorAll("#nav-tabs .nav-tab")) {
    btn.classList.toggle("active", btn.getAttribute("data-view") === viewName);
  }
  for (const name of ["dashboard", "projects", "agents", "inbox", "timeline"]) {
    const panel = document.getElementById(`view-${name}`);
    if (panel) panel.classList.toggle("hidden", name !== viewName);
  }
}

function renderBadges({ health, workbench, owner }) {
  const container = document.getElementById("health-badges");
  const whStatus = tStatus(health?.status ?? "unknown");
  const mmStatus = tStatus(health?.managedMode ?? "disabled");
  const items = [
    el("span", { className: "badge ok", textContent: `WorkHub: ${whStatus}` }),
    el("span", { className: "badge warn", textContent: zhOrEn(`托管模式: ${mmStatus}`, `Managed Mode: ${health?.managedMode ?? "disabled"}`) }),
  ];
  if (owner) {
    items.push(
      el("span", {
        className: `badge ${workbench?.paperclipReachable ? "ok" : "stale"}`,
        textContent: `Paperclip: ${workbench?.paperclipReachable ? tStatus("reachable") : tStatus("unreachable")}`,
      })
    );
    items.push(
      el("span", {
        className: "badge ok",
        textContent: `Owner: ${owner.displayName} (${owner.ownerId})`,
      })
    );
    const logoutBtn = el("button", { className: "secondary", type: "button", textContent: t("common.signOut") });
    logoutBtn.addEventListener("click", async () => {
      if (ownerSessionToken) {
        await api("/v1/owner/logout", { method: "POST", skipAutoReset: true });
      }
      ownerSessionToken = null;
      clearSensitiveDom();
      await checkAuthAndRender();
    });
    items.push(logoutBtn);
  } else {
    items.push(el("span", { className: "badge warn", textContent: zhOrEn("认证: 需登录", "Auth: Sign-In Required") }));
  }
  container.replaceChildren(...items);
}

function renderKpis(workbench, agentsData, inboxData) {
  const strip = document.getElementById("kpi-strip");
  const tasks = workbench?.tasks ?? [];
  const projects = workbench?.projects ?? [];
  const agents = agentsData?.agents ?? [];
  const activeAgents = agents.filter((a) => a.authState === "active").length;
  const staleAgents = agents.filter((a) => a.latestRun?.effectiveRunState === "stale").length;
  const unread = inboxData?.unreadCount ?? 0;

  const badgeEl = document.getElementById("nav-inbox-count");
  badgeEl.textContent = unread > 0 ? `(${unread})` : "";

  strip.replaceChildren(
    el("div", { className: "kpi-box" }, [
      el("div", { className: "kpi-label", textContent: zhOrEn("项目总数", "Projects") }),
      el("div", { className: "kpi-value", textContent: String(projects.length) }),
    ]),
    el("div", { className: "kpi-box" }, [
      el("div", { className: "kpi-label", textContent: zhOrEn("活跃任务", "Active Tasks") }),
      el("div", { className: "kpi-value", textContent: String(tasks.length) }),
    ]),
    el("div", { className: "kpi-box" }, [
      el("div", { className: "kpi-label", textContent: zhOrEn("活跃 / 陈旧会话", "Active / Stale Sessions") }),
      el("div", { className: "kpi-value", textContent: `${activeAgents} / ${staleAgents}` }),
    ]),
    el("div", { className: "kpi-box" }, [
      el("div", { className: "kpi-label", textContent: zhOrEn("未读通知", "Unread Inbox Alerts") }),
      el("div", { className: "kpi-value", textContent: String(unread) }),
    ])
  );
}

function renderDashboardIssues(tasks) {
  const issuesEl = document.getElementById("issues-list");
  if (tasks.length === 0) {
    issuesEl.replaceChildren(
      el("div", {
        className: "muted",
        textContent: zhOrEn("暂无任务，请前往「项目与任务」创建第一个任务。", "No tasks yet. Create one in Projects & Tasks."),
      })
    );
    return;
  }
  if (!selectedIssueId || !tasks.some((t) => t.id === selectedIssueId)) {
    selectedIssueId = tasks[0].id;
  }
  const rows = tasks.map((tItem) => {
    const btn = el("button", { type: "button", textContent: t("common.inspect") });
    btn.addEventListener("click", () => {
      selectedIssueId = tItem.id;
      void loadIssueDetail(tItem.id);
    });
    const statusParts = [
      el("span", { className: "badge", title: tItem.paperclipStatus ?? "", textContent: tStatus(tItem.paperclipStatus ?? "") }),
    ];
    if (tItem.latestAgentRun) {
      const rState = tItem.latestAgentRun.effectiveRunState;
      statusParts.push(
        document.createTextNode(" "),
        el("span", {
          className: `badge ${rState === "stale" ? "stale" : "info"}`,
          title: rState,
          textContent: zhOrEn(`运行: ${tStatus(rState)}`, `Run: ${rState}`),
        })
      );
    }
    if (tItem.pendingApprovalsCount > 0) {
      statusParts.push(
        document.createTextNode(" "),
        el("span", {
          className: "badge warn",
          textContent: zhOrEn(`${tItem.pendingApprovalsCount} 项待审批`, `${tItem.pendingApprovalsCount} pending`),
        })
      );
    }

    const stagePart = tItem.stageLabel ? ` • ${zhOrEn(`阶段:${tItem.stageLabel}`, tItem.stageLabel)}` : "";
    const nextPart = tItem.nextAction ? ` • ${zhOrEn("下一步", "Next")}: ${tItem.nextAction}` : "";

    return el("tr", {}, [
      el("td", {}, [el("code", { textContent: tItem.identifier || String(tItem.id).slice(0, 8) })]),
      el("td", {}, [
        el("strong", { textContent: tItem.title ?? "" }),
        document.createElement("br"),
        el("span", {
          className: "muted",
          textContent: `${tItem.projectName} • ${tItem.category}${stagePart}${nextPart}`,
        }),
      ]),
      el("td", {}, [
        document.createTextNode(tItem.currentRunner ?? tItem.paperclipAssignee ?? zhOrEn("未指派", "Unassigned")),
        tItem.paperclipAssignee && tItem.currentRunner && tItem.paperclipAssignee !== tItem.currentRunner
          ? el("div", { className: "muted", textContent: `${zhOrEn("指派人", "Assignee")}: ${tItem.paperclipAssignee}` })
          : null,
        tItem.latestHandoff?.toParticipant
          ? el("div", {}, [
              el("span", {
                className: "badge info",
                textContent: `${zhOrEn("交接", "Handoff")} -> ${tItem.latestHandoff.toParticipant}`,
              }),
            ])
          : null,
      ]),
      el("td", {}, statusParts),
      el("td", {}, [btn]),
    ]);
  });

  issuesEl.replaceChildren(
    el("table", {}, [
      el("thead", {}, [
        el("tr", {}, [
          el("th", { textContent: zhOrEn("编号", "Key") }),
          el("th", { textContent: zhOrEn("任务 / 项目 / 阶段与下一步", "Task / Project / Stage & Next") }),
          el("th", { textContent: zhOrEn("当前执行 / 指派 / 交接", "Runner / Assignee / Handoff") }),
          el("th", { textContent: zhOrEn("状态", "Status") }),
          el("th", { textContent: "" }),
        ]),
      ]),
      el("tbody", {}, rows),
    ])
  );
}

function buildInboxArtifactButtons(artifactVersionId, pendingActions = [], readAt = null, itemKey = null) {
  const btns = [];
  if (pendingActions.includes("review_and_approve")) {
    const bothBtn = el("button", {
      className: "approve",
      type: "button",
      textContent: zhOrEn("审查通过并批准", "Accept & Approve"),
    });
    bothBtn.addEventListener("click", () => void reviewAndApproveVersion(artifactVersionId));
    btns.push(bothBtn);
  }
  if (pendingActions.includes("accept_review")) {
    const accBtn = el("button", {
      className: "secondary",
      type: "button",
      textContent: zhOrEn("审查通过", "Accept Review"),
    });
    accBtn.addEventListener("click", () => void acceptReview(artifactVersionId));
    btns.push(accBtn);
  }
  if (pendingActions.includes("request_changes")) {
    const chgBtn = el("button", {
      className: "secondary",
      type: "button",
      textContent: zhOrEn("要求修改", "Request Changes"),
    });
    chgBtn.addEventListener("click", () => void requestReviewChanges(artifactVersionId));
    btns.push(chgBtn);
  }
  if (pendingActions.includes("approve")) {
    const hasBoth = pendingActions.includes("review_and_approve");
    const appBtn = el("button", {
      className: hasBoth ? "secondary" : "approve",
      type: "button",
      textContent: hasBoth ? zhOrEn("仅批准", "Approve Only") : zhOrEn("批准版本", "Approve Version"),
    });
    appBtn.addEventListener("click", () => void approveVersion(artifactVersionId));
    btns.push(appBtn);
  }
  if (pendingActions.includes("reject")) {
    const rejBtn = el("button", {
      className: "danger",
      type: "button",
      textContent: zhOrEn("驳回", "Reject"),
    });
    rejBtn.addEventListener("click", () => void rejectVersion(artifactVersionId));
    btns.push(rejBtn);
  }
  if (!readAt && itemKey) {
    const readBtn = el("button", {
      className: "ghost",
      type: "button",
      textContent: zhOrEn("标为已读", "Mark Read"),
    });
    readBtn.addEventListener("click", () => void markRead(itemKey));
    btns.push(readBtn);
  }
  return btns;
}

function renderDashboardInbox(inboxData) {
  const inboxEl = document.getElementById("inbox-list");
  const items = inboxData?.items ?? [];
  const notifications = inboxData?.notifications ?? [];

  if (items.length === 0 && notifications.length === 0) {
    inboxEl.replaceChildren(
      el("div", {
        className: "muted",
        textContent: zhOrEn("当前无待审查、待批准或异常通知。", "No pending reviews, approvals, or run alerts."),
      })
    );
    return;
  }

  const artifactRows = items.map((item) => {
    const btns = buildInboxArtifactButtons(item.artifact_version_id, item.pendingActions ?? [], item.readAt, item.itemKey);
    const actionCell = el("td", {}, [el("div", { className: "actions-row" }, btns)]);

    const aiText = item.latest_ai_recommendation
      ? `${tStatus(item.ai_review_state)} (${tStatus(item.latest_ai_recommendation)})`
      : tStatus(item.ai_review_state);

    return el("tr", {}, [
      el("td", {}, [
        !item.readAt ? el("span", { className: "unread-dot" }) : null,
        el("strong", { textContent: item.label }),
        document.createElement("br"),
        el("code", { textContent: item.artifact_version_id }),
        document.createElement("br"),
        el("span", { className: "muted", textContent: `${item.identifier || item.issue_id} • ${tStatus(item.status_source ?? "agent")}` }),
      ]),
      el("td", { textContent: aiText }),
      el("td", {}, [
        document.createTextNode(`${zhOrEn("审查", "Rev")}: ${tStatus(item.human_review_state)}`),
        document.createElement("br"),
        document.createTextNode(`${zhOrEn("审批", "App")}: `),
        el("strong", { textContent: tStatus(item.approval_state) }),
      ]),
      actionCell,
    ]);
  });

  const runAlerts = notifications.filter((n) => !n.artifactVersionId).slice(0, 5);
  const children = [];
  if (artifactRows.length > 0) {
    children.push(
      el("table", {}, [
        el("thead", {}, [
          el("tr", {}, [
            el("th", { textContent: zhOrEn("交付物", "Artifact") }),
            el("th", { textContent: zhOrEn("AI 评审", "AI Review") }),
            el("th", { textContent: zhOrEn("人工审查 / 审批", "Human / Approval") }),
            el("th", { textContent: zhOrEn("操作", "Action") }),
          ]),
        ]),
        el("tbody", {}, artifactRows),
      ])
    );
  }
  if (runAlerts.length > 0) {
    children.push(el("h3", { className: "section-sub", textContent: zhOrEn("近期执行通知", "Recent Execution Notifications") }));
    children.push(
      el("table", {}, [
        el(
          "tbody",
          {},
          runAlerts.map((n) =>
            el("tr", {}, [
              el("td", {}, [
                !n.readAt ? el("span", { className: "unread-dot" }) : null,
                el("span", {
                  className: `badge ${n.kind === "run_completed" ? "ok" : "stale"}`,
                  title: n.kind,
                  textContent: tStatus(n.kind),
                }),
              ]),
              el("td", { textContent: `${n.identifier || n.issueId}: ${n.summary}` }),
              el("td", {}, [
                n.readAt
                  ? el("span", { className: "muted", textContent: zhOrEn("已读", "Read") })
                  : (() => {
                      const b = el("button", { className: "ghost", type: "button", textContent: zhOrEn("标为已读", "Mark Read") });
                      b.addEventListener("click", () => void markRead(n.itemKey));
                      return b;
                    })(),
              ]),
            ])
          )
        ),
      ])
    );
  }

  inboxEl.replaceChildren(...children);
}

function populateProgressParticipants(d) {
  const sel = document.getElementById("prog-participant-select");
  if (!sel) return;
  const seen = new Set();
  const opts = [el("option", { value: "", textContent: t("dash.progPickDefault") })];

  for (const b of d?.roleBindings ?? []) {
    if (b.revoked_at) continue;
    const pid = String(b.principal_id ?? "").trim();
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    const toolPart = b.tool_type ? `${b.tool_type} / ` : "";
    opts.push(el("option", { value: pid, textContent: `${toolPart}${b.role} — ${pid}` }));
  }

  for (const s of d?.sessions ?? []) {
    if (s.authState === "revoked") continue;
    const pid = String(s.principalId ?? "").trim();
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    opts.push(el("option", { value: pid, textContent: `${s.toolType || s.toolId} / ${s.role} — ${pid}` }));
  }

  if (cachedOwner?.ownerId && !seen.has(cachedOwner.ownerId)) {
    opts.push(el("option", { value: cachedOwner.ownerId, textContent: `human_owner — ${cachedOwner.ownerId}` }));
  }

  sel.replaceChildren(...opts);
}

function renderIssueDetail(d) {
  const detailEl = document.getElementById("issue-detail-body");
  if (!d) {
    detailEl.replaceChildren(el("div", { className: "muted", textContent: t("dash.detailEmpty") }));
    return;
  }

  const issue = d.paperclipIssue;
  const id = issue?.id ?? selectedIssueId;
  const latestRun = (d.runs ?? []).slice(-1)[0] ?? null;
  const latestArt = (d.artifactVersions ?? []).slice(-1)[0] ?? null;
  const fragments = [];

  fragments.push(
    el("div", { className: "status-pills" }, [
      el("strong", { textContent: `${issue?.identifier || id}: ${issue?.title ?? ""}` }),
      el("span", { className: "badge", title: issue?.taskState ?? "unknown", textContent: `${zhOrEn("Paperclip 状态", "Paperclip Task")}: ${tStatus(issue?.taskState ?? "unknown")}` }),
      el("span", {
        className: `badge ${latestRun?.effectiveRunState === "stale" ? "stale" : "info"}`,
        title: latestRun?.effectiveRunState ?? "none",
        textContent: `${zhOrEn("Agent 运行", "Agent Run")}: ${latestRun ? tStatus(latestRun.effectiveRunState) : tStatus("none")}`,
      }),
      el("span", {
        className: "badge",
        title: latestArt?.aiReviewState ?? "none",
        textContent: `${zhOrEn("AI 评审", "AI Review")}: ${latestArt ? tStatus(latestArt.aiReviewState) : tStatus("none")}`,
      }),
      el("span", {
        className: `badge ${latestArt?.approvalState === "approved" ? "ok" : "warn"}`,
        title: latestArt?.approvalState ?? "none",
        textContent: `${zhOrEn("人工审批", "Approval")}: ${latestArt ? tStatus(latestArt.approvalState) : tStatus("none")}`,
      }),
      d.taskMeta?.stageLabel
        ? el("span", { className: "badge info", textContent: `${zhOrEn("当前阶段", "Stage")}: ${d.taskMeta.stageLabel}` })
        : null,
      el("span", { className: "badge", textContent: `${zhOrEn("指派人", "Paperclip Assignee")}: ${d.paperclipAssignee ?? zhOrEn("未指派", "Unassigned")}` }),
      el("span", { className: "badge", textContent: `${zhOrEn("当前执行者", "Runner")}: ${d.currentRunner ?? zhOrEn("无", "None")}` }),
      d.latestHandoff?.toParticipant
        ? el("span", { className: "badge info", textContent: `${zhOrEn("交接", "Handoff")} -> ${d.latestHandoff.toParticipant}` })
        : null,
      d.taskMeta?.nextAction
        ? el("span", { className: "badge info", textContent: `${zhOrEn("下一步", "Next")}: ${d.taskMeta.nextAction}` })
        : null,
    ])
  );

  const stepper = renderStageStepper(d.taskMeta?.stageLabel);
  if (stepper) fragments.push(stepper);

  if ((d.roleBindings ?? []).length > 0) {
    fragments.push(el("h3", { className: "section-sub", textContent: zhOrEn("参与角色列表", "Participants & Roles") }));
    fragments.push(
      el("table", {}, [
        el("thead", {}, [
          el("tr", {}, [
            el("th", { textContent: zhOrEn("参与者", "Participant") }),
            el("th", { textContent: zhOrEn("角色", "Role") }),
            el("th", { textContent: zhOrEn("工具 / 接入层", "Tool / Tier") }),
            el("th", { textContent: zhOrEn("状态", "Status") }),
          ]),
        ]),
        el(
          "tbody",
          {},
          d.roleBindings.map((b) => {
            const tier = b.tool_type ? classifyToolTier(b.tool_type, null) : null;
            const toolCell = el("td", {}, [
              document.createTextNode(b.tool_type || "-"),
              tier
                ? el("span", {
                    className: `badge ${tier === "web_manual" ? "tier-badge-web" : "tier-badge-cli"}`,
                    textContent: tTierLabel(tier),
                  })
                : null,
            ]);
            return el("tr", {}, [
              el("td", { textContent: b.display_name || b.principal_id }),
              el("td", {}, [el("span", { className: "badge info", textContent: tStatus(b.role) })]),
              toolCell,
              el("td", { textContent: b.revoked_at ? `${tStatus("revoked")} (${b.revoked_at})` : tStatus("active") }),
            ]);
          })
        ),
      ])
    );
  }

  if ((d.sessions ?? []).length > 0) {
    fragments.push(el("h3", { className: "section-sub", textContent: zhOrEn("已绑定外部工具会话与工作区", "External Sessions & Workspaces") }));
    const sRows = d.sessions.map((s) => {
      const tier = classifyToolTier(s.toolType || s.toolId, s.sanitizedUrl);
      const linkCell = el("td");
      const safeLink = s.sanitizedUrl ? makeSafeExternalLink(s.sanitizedUrl, zhOrEn("打开外部链接", "Open Link")) : null;
      if (safeLink) linkCell.appendChild(safeLink);
      else linkCell.textContent = "-";

      const dirCell = el("td", {}, [
        el("div", {
          textContent: `${s.workdir || "-"}${s.deviceId ? ` @ ${s.deviceId}` : ""}${s.deliverableLocation ? ` | ${zhOrEn("交付", "Deliverable")}: ${s.deliverableLocation}` : ""}`,
        }),
      ]);
      const copyRow = el("div", { className: "inline-copy-row" });
      if (s.workdir) {
        const copyDirBtn = el("button", { className: "ghost btn-xs", type: "button", textContent: zhOrEn("复制目录", "Copy Dir") });
        copyDirBtn.addEventListener("click", () => void copyToClipboard(s.workdir, copyDirBtn));
        copyRow.appendChild(copyDirBtn);
      }
      if (s.deliverableLocation) {
        const copyDelivBtn = el("button", { className: "ghost btn-xs", type: "button", textContent: zhOrEn("复制交付路径", "Copy Deliverable") });
        copyDelivBtn.addEventListener("click", () => void copyToClipboard(s.deliverableLocation, copyDelivBtn));
        copyRow.appendChild(copyDelivBtn);
      }
      if (tier === "cli_active" && s.authState !== "revoked") {
        const promptBtn = el("button", {
          className: "secondary btn-xs",
          type: "button",
          "data-testid": "copy-report-prompt-btn",
          textContent: zhOrEn("复制汇报提示词", "Copy Report Prompt"),
        });
        promptBtn.addEventListener("click", () => {
          const txt = buildReportingPrompt(s, issue);
          void copyToClipboard(txt, promptBtn, document.getElementById("detail-copy-feedback"));
        });
        copyRow.appendChild(promptBtn);
      }
      if (copyRow.childNodes.length > 0) dirCell.appendChild(copyRow);

      return el("tr", {}, [
        el("td", {}, [el("code", { textContent: s.sessionId })]),
        el("td", {}, [
          el("div", { textContent: `${s.toolType || s.toolId} / ${s.agentId} (${s.role})` }),
          el("span", {
            className: `badge ${tier === "web_manual" ? "tier-badge-web" : "tier-badge-cli"}`,
            textContent: tTierLabel(tier),
          }),
        ]),
        el("td", {}, [
          el("span", {
            className: `badge ${s.statusSource === "agent_reported" ? "ok" : "warn"}`,
            title: s.statusSource ?? "manual_registration",
            textContent: tStatus(s.statusSource ?? "manual_registration"),
          }),
        ]),
        dirCell,
        el("td", {}, [
          el("span", {
            className: `badge ${s.authState === "active" ? "ok" : "warn"}`,
            title: s.authState,
            textContent: tStatus(s.authState),
          }),
        ]),
        linkCell,
      ]);
    });

    fragments.push(
      el("table", {}, [
        el("thead", {}, [
          el("tr", {}, [
            el("th", { textContent: zhOrEn("会话 ID", "Session ID") }),
            el("th", { textContent: zhOrEn("工具 / 接入分层", "Tool / Tier") }),
            el("th", { textContent: zhOrEn("状态来源", "Status Source") }),
            el("th", { textContent: zhOrEn("工作目录 / 交付与快捷操作", "WorkDir / Deliverable & Actions") }),
            el("th", { textContent: zhOrEn("授权状态", "Auth State") }),
            el("th", { textContent: zhOrEn("外部链接", "Sanitized Link") }),
          ]),
        ]),
        el("tbody", {}, sRows),
      ])
    );
  }

  if ((d.runs ?? []).length === 0) {
    fragments.push(el("div", { className: "muted", textContent: zhOrEn("暂无外部运行记录。", "No external runs yet.") }));
  } else {
    fragments.push(el("h3", { className: "section-sub", textContent: zhOrEn("外部执行记录", "Execution Runs") }));
    const rRows = d.runs.map((r) => {
      const gapText =
        (r.sequenceGaps ?? []).length > 0
          ? `${r.highestProducerSeq} (${zhOrEn("缺口", "gaps")}: ${r.sequenceGaps.map((g) => `[${g[0]}..${g[1]}]`).join(", ")})`
          : String(r.highestProducerSeq);
      return el("tr", {}, [
        el("td", {}, [el("code", { textContent: r.runId })]),
        el("td", { textContent: `${r.principalId} (${r.role})` }),
        el("td", {}, [
          el("span", {
            className: `badge ${r.effectiveRunState === "stale" ? "stale" : r.effectiveRunState === "completed_reported" ? "ok" : "info"}`,
            title: r.effectiveRunState,
            textContent: tStatus(r.effectiveRunState),
          }),
        ]),
        el("td", { textContent: gapText }),
        el("td", { className: "muted", textContent: r.lastReportedAt }),
      ]);
    });
    fragments.push(
      el("table", {}, [
        el("thead", {}, [
          el("tr", {}, [
            el("th", { textContent: "Run ID" }),
            el("th", { textContent: zhOrEn("参与者", "Principal") }),
            el("th", { textContent: zhOrEn("运行状态", "Run State") }),
            el("th", { textContent: zhOrEn("序号 / 缺口", "Seq / Gaps") }),
            el("th", { textContent: zhOrEn("最近汇报时间", "Last Report") }),
          ]),
        ]),
        el("tbody", {}, rRows),
      ])
    );
  }

  if ((d.artifactVersions ?? []).length > 0) {
    fragments.push(el("h3", { className: "section-sub", textContent: zhOrEn("交付物版本列表", "Deliverable Artifact Versions") }));
    const aRows = d.artifactVersions.map((a) =>
      el("tr", {}, [
        el("td", {}, [el("code", { textContent: a.artifactVersionId })]),
        el("td", { textContent: a.label }),
        el("td", { textContent: a.digestBasis }),
        el("td", {
          textContent: a.latestAiRecommendation ? `${tStatus(a.aiReviewState)} (${tStatus(a.latestAiRecommendation)})` : tStatus(a.aiReviewState),
        }),
        el("td", { textContent: tStatus(a.humanReviewState) }),
        el("td", {}, [el("strong", { textContent: tStatus(a.approvalState) })]),
      ])
    );
    fragments.push(
      el("table", {}, [
        el("thead", {}, [
          el("tr", {}, [
            el("th", { textContent: zhOrEn("版本 ID", "Version ID") }),
            el("th", { textContent: zhOrEn("名称", "Label") }),
            el("th", { textContent: zhOrEn("摘要依据", "Digest Basis") }),
            el("th", { textContent: zhOrEn("AI 评审", "AI Review") }),
            el("th", { textContent: zhOrEn("人工审查", "Human Review") }),
            el("th", { textContent: zhOrEn("人工审批", "Approval") }),
          ]),
        ]),
        el("tbody", {}, aRows),
      ])
    );
  }

  const events = d.events ?? [];
  fragments.push(
    el("h3", {
      className: "section-sub",
      textContent: zhOrEn(`Trace v0.2.1 时间线（共 ${events.length} 条）`, `Trace v0.2.1 Timeline (${events.length} events)`),
    })
  );
  const tRows = events.slice(-15).map((ev) =>
    el("tr", {}, [
      el("td", { textContent: String(ev.serverSeq) }),
      el("td", { textContent: ev.eventScope }),
      el("td", {}, [el("code", { textContent: ev.eventType })]),
      el("td", { textContent: `${ev.actor?.principalId ?? ""} (${ev.actor?.principalType ?? ""})` }),
      el("td", {}, [el("code", { textContent: JSON.stringify(ev.payload) })]),
    ])
  );
  fragments.push(
    el("table", {}, [
      el("thead", {}, [
        el("tr", {}, [
          el("th", { textContent: "#" }),
          el("th", { textContent: zhOrEn("作用域", "Scope") }),
          el("th", { textContent: zhOrEn("事件类型", "Type") }),
          el("th", { textContent: zhOrEn("操作者", "Actor") }),
          el("th", { textContent: zhOrEn("载荷", "Payload") }),
        ]),
      ]),
      el("tbody", {}, tRows),
    ])
  );

  detailEl.replaceChildren(...fragments);
}

async function loadIssueDetail(id) {
  const res = await api(`/v1/issues/${encodeURIComponent(id)}/external-runs`);
  const detailEl = document.getElementById("issue-detail-body");
  if (!res.ok) {
    cachedIssueDetail = null;
    detailEl.replaceChildren(
      el("div", {
        className: "error-text",
        textContent: zhOrEn(`加载任务详情失败: ${res.json?.error ?? res.status}`, `Failed to load issue: ${res.json?.error ?? res.status}`),
      })
    );
    return;
  }
  cachedIssueDetail = res.json;
  populateProgressParticipants(cachedIssueDetail);
  renderIssueDetail(cachedIssueDetail);
}

function populateSelectOptions(workbench) {
  const companies = workbench?.companies ?? [];
  const projects = workbench?.projects ?? [];
  const tasks = workbench?.tasks ?? [];

  for (const id of ["proj-company", "task-company"]) {
    const sel = document.getElementById(id);
    if (!sel) continue;
    const prev = sel.value;
    sel.replaceChildren(...companies.map((c) => el("option", { value: c.id, textContent: c.name, selected: c.id === prev })));
  }

  for (const id of ["task-project", "move-project-id"]) {
    const sel = document.getElementById(id);
    if (!sel) continue;
    const prev = sel.value;
    const opts = [el("option", { value: "", textContent: t("common.noneOption") })].concat(
      projects.map((p) =>
        el("option", { value: p.id, textContent: `${p.companyName ? `${p.companyName} / ` : ""}${p.name}`, selected: p.id === prev })
      )
    );
    sel.replaceChildren(...opts);
  }

  for (const id of ["move-task-id", "part-task-id", "sess-task-id"]) {
    const sel = document.getElementById(id);
    if (!sel) continue;
    const prev = sel.value;
    sel.replaceChildren(
      ...tasks.map((tItem) =>
        el("option", { value: tItem.id, textContent: `${tItem.identifier || tItem.id.slice(0, 8)} — ${tItem.title}`, selected: tItem.id === prev })
      )
    );
  }

  const tlFilter = document.getElementById("tl-issue-filter");
  if (tlFilter) {
    const prev = tlFilter.value;
    tlFilter.replaceChildren(
      el("option", { value: "", textContent: t("tl.allTasks") }),
      ...tasks.map((tItem) =>
        el("option", { value: tItem.id, textContent: `${tItem.identifier || tItem.id.slice(0, 8)} — ${tItem.title}`, selected: tItem.id === prev })
      )
    );
  }
}

function renderAgentsView(agentsData) {
  const wrap = document.getElementById("agents-table-wrap");
  const agents = agentsData?.agents ?? [];
  if (agents.length === 0) {
    wrap.replaceChildren(
      el("div", {
        className: "muted",
        textContent: zhOrEn("尚未登记外部 AI 工具会话。", "No external tool sessions registered yet."),
      })
    );
    return;
  }

  const rows = agents.map((a) => {
    const tier = classifyToolTier(a.toolType || a.toolId, a.sanitizedUrl);
    const actBtns = [];
    if (tier === "cli_active" && a.authState === "active") {
      const promptBtn = el("button", {
        type: "button",
        className: "secondary btn-xs",
        "data-testid": "agent-copy-prompt-btn",
        textContent: zhOrEn("复制汇报提示词", "Copy Report Prompt"),
      });
      promptBtn.addEventListener("click", () => {
        const txt = buildReportingPrompt(a, { identifier: a.issueIdentifier, title: a.issueTitle });
        void copyToClipboard(txt, promptBtn);
      });
      actBtns.push(promptBtn);
    }
    if (a.sanitizedUrl) {
      const openLink = makeSafeExternalLink(a.sanitizedUrl, zhOrEn("打开链接", "Open Link"));
      if (openLink) actBtns.push(openLink);
    }
    if (a.authState === "needs_reauthorization") {
      const b = el("button", { type: "button", className: "approve", textContent: zhOrEn("重新授权", "Reauthorize") });
      b.addEventListener("click", () => void reauthorizeSession(a.sessionId));
      actBtns.push(b);
    }
    if (a.authState !== "revoked") {
      const rev = el("button", { type: "button", className: "danger", textContent: zhOrEn("吊销", "Revoke") });
      rev.addEventListener("click", () => void revokeSession(a.sessionId));
      actBtns.push(rev);
    }

    const dirCell = el("td", {}, [
      el("div", {
        textContent: `${a.workdir || "-"}${a.deviceId ? ` (${a.deviceId})` : ""}${a.deliverableLocation ? ` | ${a.deliverableLocation}` : ""}`,
      }),
    ]);
    const copyRow = el("div", { className: "inline-copy-row" });
    if (a.workdir) {
      const bDir = el("button", { type: "button", className: "ghost btn-xs", textContent: zhOrEn("复制目录", "Copy Dir") });
      bDir.addEventListener("click", () => void copyToClipboard(a.workdir, bDir));
      copyRow.appendChild(bDir);
    }
    if (a.deliverableLocation) {
      const bDeliv = el("button", { type: "button", className: "ghost btn-xs", textContent: zhOrEn("复制交付路径", "Copy Deliverable") });
      bDeliv.addEventListener("click", () => void copyToClipboard(a.deliverableLocation, bDeliv));
      copyRow.appendChild(bDeliv);
    }
    if (copyRow.childNodes.length > 0) dirCell.appendChild(copyRow);

    return el("tr", {}, [
      el("td", {}, [
        el("strong", { textContent: `${a.toolType || a.toolId} / ${a.agentId}` }),
        document.createTextNode(" "),
        el("span", {
          className: `badge ${tier === "web_manual" ? "tier-badge-web" : "tier-badge-cli"}`,
          textContent: tTierLabel(tier),
        }),
        document.createElement("br"),
        el("code", { textContent: a.sessionId }),
      ]),
      el("td", { textContent: tStatus(a.role) }),
      el("td", { textContent: a.issueIdentifier ? `${a.issueIdentifier}: ${a.issueTitle}` : a.issueId }),
      dirCell,
      el("td", {}, [
        el("span", {
          className: `badge ${a.statusSource === "agent_reported" ? "ok" : "warn"}`,
          title: a.statusSource,
          textContent: tStatus(a.statusSource),
        }),
      ]),
      el("td", {}, [
        el("span", {
          className: `badge ${a.authState === "active" ? "ok" : "warn"}`,
          title: a.authState,
          textContent: tStatus(a.authState),
        }),
      ]),
      el("td", {
        textContent: a.latestRun ? `${tStatus(a.latestRun.effectiveRunState)} (seq ${a.latestRun.highestProducerSeq})` : "-",
      }),
      el("td", {}, [el("div", { className: "actions-row" }, actBtns)]),
    ]);
  });

  wrap.replaceChildren(
    el("table", {}, [
      el("thead", {}, [
        el("tr", {}, [
          el("th", { textContent: zhOrEn("工具 / 会话与分层", "Tool / Session & Tier") }),
          el("th", { textContent: zhOrEn("角色", "Role") }),
          el("th", { textContent: zhOrEn("关联任务", "Task") }),
          el("th", { textContent: zhOrEn("工作目录 / 交付位置", "WorkDir / Deliverable") }),
          el("th", { textContent: zhOrEn("状态来源", "Status Source") }),
          el("th", { textContent: zhOrEn("授权状态", "Auth State") }),
          el("th", { textContent: zhOrEn("最新运行", "Latest Run") }),
          el("th", { textContent: zhOrEn("操作", "Actions") }),
        ]),
      ]),
      el("tbody", {}, rows),
    ])
  );
}

function renderFullInboxView(inboxData) {
  const wrap = document.getElementById("full-inbox-wrap");
  const filter = document.getElementById("inbox-filter")?.value ?? "all";
  let list = inboxData?.notifications ?? [];

  if (filter === "unread") list = list.filter((n) => !n.readAt);
  else if (filter === "waiting") list = list.filter((n) => n.kind.startsWith("waiting"));
  else if (filter === "completed") list = list.filter((n) => n.kind === "run_completed");
  else if (filter === "alert") list = list.filter((n) => n.kind === "blocked_or_error" || n.kind === "stale_run");

  if (list.length === 0) {
    wrap.replaceChildren(el("div", { className: "muted", textContent: zhOrEn("没有匹配的通知条目。", "No matching notifications.") }));
    return;
  }

  const rows = list.map((n) => {
    const btns = n.artifactVersionId
      ? buildInboxArtifactButtons(n.artifactVersionId, n.pendingActions ?? [], n.readAt, n.itemKey)
      : !n.readAt
        ? buildInboxArtifactButtons(null, [], n.readAt, n.itemKey)
        : [];
    return el("tr", {}, [
      el("td", {}, [
        !n.readAt ? el("span", { className: "unread-dot" }) : null,
        el("span", {
          className: `badge ${n.kind === "run_completed" ? "ok" : n.kind.startsWith("waiting") ? "warn" : "stale"}`,
          title: n.kind,
          textContent: tStatus(n.kind),
        }),
      ]),
      el("td", { textContent: n.identifier ? `${n.identifier}: ${n.issueTitle}` : n.issueId }),
      el("td", { textContent: n.summary }),
      el("td", { textContent: n.statusSource ? tStatus(n.statusSource) : "-" }),
      el("td", { className: "muted", textContent: n.occurredAt }),
      el("td", {}, [el("div", { className: "actions-row" }, btns)]),
    ]);
  });

  wrap.replaceChildren(
    el("table", {}, [
      el("thead", {}, [
        el("tr", {}, [
          el("th", { textContent: zhOrEn("类型", "Kind") }),
          el("th", { textContent: zhOrEn("关联任务", "Task") }),
          el("th", { textContent: zhOrEn("摘要", "Summary") }),
          el("th", { textContent: zhOrEn("来源", "Source") }),
          el("th", { textContent: zhOrEn("时间", "When") }),
          el("th", { textContent: zhOrEn("操作", "Actions") }),
        ]),
      ]),
      el("tbody", {}, rows),
    ])
  );
}

function renderTimelineView(tlData) {
  const wrap = document.getElementById("timeline-table-wrap");
  const events = tlData?.events ?? [];
  if (events.length === 0) {
    wrap.replaceChildren(el("div", { className: "muted", textContent: zhOrEn("暂无 Trace 事件记录。", "No Trace events recorded yet.") }));
    return;
  }
  const rows = events.map((ev) =>
    el("tr", {}, [
      el("td", { textContent: String(ev.serverSeq) }),
      el("td", { textContent: ev.issueIdentifier || ev.issueId }),
      el("td", { textContent: ev.eventScope }),
      el("td", {}, [el("code", { textContent: ev.eventType })]),
      el("td", { textContent: `${ev.actor?.principalId ?? ""} (${ev.actor?.assignedRole ?? ev.actor?.principalType ?? ""})` }),
      el("td", {}, [el("code", { textContent: JSON.stringify(ev.payload) })]),
    ])
  );
  wrap.replaceChildren(
    el("table", {}, [
      el("thead", {}, [
        el("tr", {}, [
          el("th", { textContent: "#" }),
          el("th", { textContent: zhOrEn("任务", "Task") }),
          el("th", { textContent: zhOrEn("作用域", "Scope") }),
          el("th", { textContent: zhOrEn("事件类型", "Type") }),
          el("th", { textContent: zhOrEn("操作者 / 角色", "Actor / Role") }),
          el("th", { textContent: zhOrEn("载荷", "Payload") }),
        ]),
      ]),
      el("tbody", {}, rows),
    ])
  );
}

function rerenderFromCache() {
  applyStaticTranslations();
  renderBadges({ health: cachedHealth, workbench: cachedWorkbench, owner: cachedOwner });
  if (!ownerSessionToken || !cachedWorkbench) return;
  renderKpis(cachedWorkbench, cachedAgents, cachedInbox);
  renderDashboardIssues(cachedWorkbench.tasks ?? []);
  renderDashboardInbox(cachedInbox);
  populateSelectOptions(cachedWorkbench);
  renderAgentsView(cachedAgents);
  renderFullInboxView(cachedInbox);
  renderTimelineView(cachedTimeline);
  if (cachedIssueDetail) {
    populateProgressParticipants(cachedIssueDetail);
    renderIssueDetail(cachedIssueDetail);
  }
}

async function refreshAll(cachedHealthArg = null, cachedOwnerArg = null) {
  if (refreshInFlight) return;
  refreshInFlight = true;
  try {
    const issueFilter = document.getElementById("tl-issue-filter")?.value || "";
    const [healthRes, meRes, wbRes, inboxRes, agentsRes, tlRes] = await Promise.all([
      cachedHealthArg ? Promise.resolve({ ok: true, json: cachedHealthArg }) : api("/v1/health", { skipOwnerAuth: true }),
      cachedOwnerArg ? Promise.resolve({ ok: true, json: { owner: cachedOwnerArg } }) : api("/v1/owner/me"),
      api("/v1/workbench"),
      api("/v1/inbox"),
      api("/v1/agents"),
      api(issueFilter ? `/v1/timeline?issueId=${encodeURIComponent(issueFilter)}` : "/v1/timeline"),
    ]);

    if (healthRes.ok) cachedHealth = healthRes.json;

    if (!meRes.ok && meRes.status === 401) {
      await checkAuthAndRender();
      return;
    }
    if (!meRes.ok || !wbRes.ok || !inboxRes.ok || !agentsRes.ok || !tlRes.ok) {
      const failed = [meRes, wbRes, inboxRes, agentsRes, tlRes].find((r) => !r.ok);
      setSyncStatus(
        zhOrEn(
          `数据可能已陈旧 — 刷新失败 (${failed?.status ?? "err"}: ${failed?.json?.error ?? "request_failed"})`,
          `Data may be stale — refresh failed (${failed?.status ?? "err"}: ${failed?.json?.error ?? "request_failed"})`
        ),
        true
      );
      return;
    }

    cachedWorkbench = wbRes.json;
    cachedInbox = inboxRes.json;
    cachedAgents = agentsRes.json;
    cachedTimeline = tlRes.json;
    cachedOwner = meRes.json.owner ?? null;

    rerenderFromCache();
    const nowTime = new Date().toLocaleTimeString();
    setSyncStatus(zhOrEn(`已同步 ${nowTime}`, `Synced ${nowTime}`), false);

    if (selectedIssueId) {
      await loadIssueDetail(selectedIssueId);
    }
  } catch (err) {
    setSyncStatus(
      zhOrEn(
        `数据可能已陈旧 — 刷新失败 (${err instanceof Error ? err.message : String(err)})`,
        `Data may be stale — refresh failed (${err instanceof Error ? err.message : String(err)})`
      ),
      true
    );
  } finally {
    refreshInFlight = false;
  }
}

async function checkAuthAndRender() {
  applyStaticTranslations();
  const healthRes = await api("/v1/health", { skipOwnerAuth: true });
  cachedHealth = healthRes.json;
  const loginCard = document.getElementById("login-card");
  const grid = document.getElementById("workspace-grid");

  if (!ownerSessionToken) {
    stopInboxPolling();
    cachedOwner = null;
    clearSensitiveDom();
    loginCard.classList.remove("hidden");
    grid.classList.add("hidden");
    renderBadges({ health: healthRes.json, workbench: null, owner: null });
    return;
  }

  const meRes = await api("/v1/owner/me");
  if (!meRes.ok || !meRes.json?.authenticated) {
    stopInboxPolling();
    ownerSessionToken = null;
    cachedOwner = null;
    clearSensitiveDom();
    loginCard.classList.remove("hidden");
    grid.classList.add("hidden");
    renderBadges({ health: healthRes.json, workbench: null, owner: null });
    return;
  }

  loginCard.classList.add("hidden");
  grid.classList.remove("hidden");
  await refreshAll(healthRes.json, meRes.json.owner);
  startInboxPolling();
}

async function approveVersion(versionId) {
  await api(`/v1/artifact-versions/${encodeURIComponent(versionId)}/approvals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      eventId: `evt_ui_app_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      occurredAt: new Date().toISOString(),
      decision: "approved",
      comment: "Approved via WorkHub UI",
      explicitConfirmation: true,
    }),
  });
  await refreshAll();
}

async function rejectVersion(versionId) {
  await api(`/v1/artifact-versions/${encodeURIComponent(versionId)}/approvals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      eventId: `evt_ui_rej_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      occurredAt: new Date().toISOString(),
      decision: "rejected",
      comment: "Rejected via WorkHub UI",
      explicitConfirmation: true,
    }),
  });
  await refreshAll();
}

async function acceptReview(versionId) {
  await api(`/v1/artifact-versions/${encodeURIComponent(versionId)}/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      eventId: `evt_ui_rev_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      occurredAt: new Date().toISOString(),
      decision: "accepted",
      comment: "Review accepted via WorkHub UI",
    }),
  });
  await refreshAll();
}

async function reviewAndApproveVersion(versionId) {
  const stamp = `${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
  await api(`/v1/artifact-versions/${encodeURIComponent(versionId)}/review-and-approve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      reviewEventId: `evt_ui_rev_${stamp}`,
      approvalEventId: `evt_ui_app_${stamp}`,
      occurredAt: new Date().toISOString(),
      reviewComment: "Review accepted via WorkHub UI",
      approvalComment: "Approved via WorkHub UI",
      explicitConfirmation: true,
    }),
  });
  await refreshAll();
}

async function requestReviewChanges(versionId) {
  await api(`/v1/artifact-versions/${encodeURIComponent(versionId)}/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      eventId: `evt_ui_rev_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      occurredAt: new Date().toISOString(),
      decision: "changes_requested",
      comment: "Changes requested via WorkHub UI",
    }),
  });
  await refreshAll();
}

async function markRead(itemKey) {
  await api(`/v1/inbox/${encodeURIComponent(itemKey)}/read`, { method: "POST" });
  await refreshAll();
}

async function markAllRead() {
  await api("/v1/inbox/read-all", { method: "POST" });
  await refreshAll();
}

function renderSessionTokenPanel(container, sessionObj, tokenValue, isReauth = false) {
  const tier = classifyToolTier(sessionObj.toolType || sessionObj.toolId, sessionObj.sanitizedUrl);
  const headText = isReauth
    ? zhOrEn(
        `已重新授权 ${sessionObj.sessionId}。请立即保存作用域 Token 至文件/环境变量（仅显示这一次）：`,
        `Reauthorized ${sessionObj.sessionId}. Save new scoped token to file/env (shown once):`
      )
    : zhOrEn(
        `会话 ${sessionObj.sessionId} 创建成功。请妥善保存以下作用域 Token（仅展示一次，切勿写入 Agent 代码或提示词）：`,
        `Session ${sessionObj.sessionId} created. Store this token securely (shown once, never store in agent code):`
      );
  const items = [
    el("div", { className: "ok-text", textContent: headText }),
    el("pre", {
      className: "token-box",
      textContent: `WORKHUB_SESSION_ID=${sessionObj.sessionId}\nWORKHUB_TOKEN=${tokenValue}`,
    }),
  ];
  if (tier === "cli_active") {
    const row = el("div", { className: "actions-row" });
    const promptBtn = el("button", {
      type: "button",
      className: "secondary",
      "data-testid": "sess-copy-prompt-btn",
      textContent: zhOrEn("一键复制汇报提示词（不含 Token 明文）", "Copy Reporting Prompt (Token-Free)"),
    });
    promptBtn.addEventListener("click", () => {
      const taskItem = (cachedWorkbench?.tasks ?? []).find((x) => x.id === sessionObj.issueId) ?? {};
      const txt = buildReportingPrompt(sessionObj, taskItem);
      void copyToClipboard(txt, promptBtn);
    });
    row.appendChild(promptBtn);
    items.push(row);
  }
  container.replaceChildren(...items);
}

async function reauthorizeSession(sessionId) {
  const res = await api(`/v1/sessions/${encodeURIComponent(sessionId)}/reauthorize`, { method: "POST", body: "{}" });
  const out = document.getElementById("agent-reauth-output");
  if (res.ok && res.json?.token) {
    const sess = (cachedAgents?.agents ?? []).find((x) => x.sessionId === sessionId) ?? { sessionId };
    renderSessionTokenPanel(out, sess, res.json.token, true);
  } else {
    out.replaceChildren(
      el("div", {
        className: "error-text",
        textContent: zhOrEn(`重新授权失败: ${res.json?.error ?? res.status}`, `Reauthorize failed: ${res.json?.error ?? res.status}`),
      })
    );
  }
  await refreshAll();
}

async function revokeSession(sessionId) {
  await api(`/v1/sessions/${encodeURIComponent(sessionId)}/revoke`, { method: "POST", body: "{}" });
  await refreshAll();
}

async function submitTaskHumanEvent(eventType) {
  const fb = document.getElementById("prog-feedback");
  if (!selectedIssueId) {
    if (fb) {
      fb.className = "error-text";
      fb.textContent = zhOrEn("请先在上方任务列表中选择一个任务再保存进展或交接。", "Select a task first before saving progress or handoff.");
    }
    return;
  }
  const summaryEl = document.getElementById("prog-summary");
  const noteEl = document.getElementById("prog-note");
  const stageEl = document.getElementById("prog-stage");
  const nextEl = document.getElementById("prog-next-action");
  const pickEl = document.getElementById("prog-participant-select");

  const summary = summaryEl.value.trim();
  const note = noteEl.value.trim();
  const stageLabel = stageEl ? stageEl.value.trim() : "";
  const nextAction = nextEl ? nextEl.value.trim() : "";

  if (!summary) {
    if (fb) {
      fb.className = "error-text";
      fb.textContent = zhOrEn("请填写进展或交接摘要。", "Summary is required.");
    }
    return;
  }
  if (fb) {
    fb.className = "muted";
    fb.textContent = zhOrEn("正在保存...", "Saving...");
  }
  const payload =
    eventType === "human.task.handoff_recorded"
      ? {
          fromParticipant: cachedOwner?.ownerId ?? "human_owner",
          toParticipant: note || "next-participant",
          summary,
        }
      : { summary, ...(note ? { statusNote: note } : {}) };
  const res = await api(`/v1/issues/${encodeURIComponent(selectedIssueId)}/human-events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      eventId: `evt_ui_hum_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      occurredAt: new Date().toISOString(),
      eventType,
      payload,
    }),
  });
  if (!res.ok) {
    // P2-C: Preserve user inputs on write failure and display explicit error for retry.
    if (fb) {
      fb.className = "error-text";
      fb.textContent = zhOrEn(
        `保存失败 (${res.status}): ${res.json?.error ?? "request_failed"}。草稿已保留，可直接重试。`,
        `Save failed (${res.status}): ${res.json?.error ?? "request_failed"}. Draft preserved; retry when ready.`
      );
    }
    return;
  }

  if (stageLabel || nextAction) {
    const patchBody = {};
    if (stageLabel) patchBody.stageLabel = stageLabel;
    if (nextAction) patchBody.nextAction = nextAction;
    const patchRes = await api(`/v1/issues/${encodeURIComponent(selectedIssueId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patchBody),
    });
    if (!patchRes.ok) {
      if (fb) {
        fb.className = "error-text";
        fb.textContent = zhOrEn(
          `进展已保存，但更新阶段/下一步动作失败 (${patchRes.status}): ${patchRes.json?.error ?? "request_failed"}。`,
          `Save failed (${patchRes.status}): ${patchRes.json?.error ?? "request_failed"}. Draft preserved; retry when ready.`
        );
      }
      await refreshAll();
      return;
    }
  }

  summaryEl.value = "";
  noteEl.value = "";
  if (stageEl) stageEl.value = "";
  if (nextEl) nextEl.value = "";
  if (pickEl) pickEl.value = "";
  if (fb) {
    fb.className = "ok-text";
    fb.textContent =
      eventType === "human.task.handoff_recorded"
        ? zhOrEn("已记录任务交接。", "Handoff recorded.")
        : zhOrEn("已记录人工进展。", "Progress recorded.");
  }
  await refreshAll();
}

async function exportBundle({ download = false } = {}) {
  const res = await api(download ? "/v1/traces/export?download=1" : "/v1/traces/export");
  const preview = document.getElementById("export-preview");
  const bkOut = document.getElementById("backup-result");
  if (res.ok && res.json?.manifest) {
    const msg = zhOrEn(
      `已导出 ${res.json.manifest.eventCount} 条事件 (${res.json.format}) | SHA-256: ${res.json.manifest.traceJsonlSha256}`,
      `Exported ${res.json.manifest.eventCount} events (${res.json.format}) | SHA-256: ${res.json.manifest.traceJsonlSha256}`
    );
    if (preview) preview.textContent = msg;
    if (bkOut) bkOut.textContent = msg;
    if (download) {
      const blob = new Blob([JSON.stringify(res.json, null, 2)], { type: "application/json" });
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = `workhub-backup-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(blobUrl);
    }
  } else {
    const errMsg = zhOrEn(`导出失败: ${res.json?.error ?? res.status}`, `Export failed: ${res.json?.error ?? res.status}`);
    if (preview) preview.textContent = errMsg;
    if (bkOut) bkOut.textContent = errMsg;
  }
}

async function createSqliteBackup() {
  const res = await api("/v1/admin/backup", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  const bkOut = document.getElementById("backup-result");
  bkOut.textContent = res.ok
    ? zhOrEn(`SQLite 热备份已创建: ${res.json.backupPath}`, `SQLite hot backup created: ${res.json.backupPath}`)
    : zhOrEn(`备份失败: ${res.json?.error ?? res.status}`, `Backup failed: ${res.json?.error ?? res.status}`);
}

async function runRestoreFromFile(applyMode) {
  const fileEl = document.getElementById("restore-file-input");
  const out = document.getElementById("restore-result");
  const file = fileEl.files?.[0];
  if (!file) {
    out.textContent = zhOrEn("请先选择一个 .json 备份文件。", "Please choose a .json backup bundle first.");
    return;
  }
  let bundle;
  try {
    bundle = JSON.parse(await file.text());
  } catch {
    out.textContent = zhOrEn("JSON 文件格式无效。", "Invalid JSON file.");
    return;
  }
  const route = applyMode ? "/v1/traces/restore/apply" : "/v1/traces/restore/validate";
  const res = await api(route, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(bundle),
  });
  out.textContent = res.ok
    ? JSON.stringify(res.json)
    : zhOrEn(
        `校验/恢复被拒绝 (${res.status}): ${res.json?.error ?? "failed"} ${res.json?.details ? JSON.stringify(res.json.details) : ""}`,
        `Rejected (${res.status}): ${res.json?.error ?? "failed"} ${res.json?.details ? JSON.stringify(res.json.details) : ""}`
      );
  if (applyMode && res.ok) await refreshAll();
}

// Event Listeners
document.getElementById("lang-toggle-btn").addEventListener("click", () => {
  currentLang = currentLang === "zh" ? "en" : "zh";
  try {
    window.localStorage.setItem("workhub_ui_lang", currentLang);
  } catch {}
  rerenderFromCache();
});

document.querySelectorAll("#nav-tabs .nav-tab").forEach((btn) => {
  btn.addEventListener("click", () => switchView(btn.getAttribute("data-view")));
});

document.getElementById("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = document.getElementById("login-error");
  errEl.textContent = "";
  const username = document.getElementById("login-username").value.trim();
  const password = document.getElementById("login-password").value;
  const res = await api("/v1/owner/login", {
    method: "POST",
    skipOwnerAuth: true,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok || !res.json?.sessionToken) {
    errEl.textContent = zhOrEn(`登录失败: ${res.json?.error ?? res.status}`, `Sign-in failed: ${res.json?.error ?? res.status}`);
    return;
  }
  ownerSessionToken = res.json.sessionToken;
  document.getElementById("login-password").value = "";
  await checkAuthAndRender();
});

document.getElementById("refresh-btn").addEventListener("click", () => void refreshAll());
document.getElementById("inbox-refresh-btn").addEventListener("click", () => void refreshAll());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && ownerSessionToken) {
    void refreshAll();
  }
});
document.getElementById("dash-mark-read-btn").addEventListener("click", () => void markAllRead());
document.getElementById("inbox-mark-all-btn").addEventListener("click", () => void markAllRead());
document.getElementById("inbox-filter").addEventListener("change", () => {
  if (cachedInbox) renderFullInboxView(cachedInbox);
});
document.getElementById("tl-issue-filter").addEventListener("change", () => void refreshAll());
document.getElementById("export-btn").addEventListener("click", () => void exportBundle({ download: true }));
document.getElementById("copy-task-context-btn").addEventListener("click", async () => {
  const btn = document.getElementById("copy-task-context-btn");
  const fb = document.getElementById("detail-copy-feedback");
  if (!cachedIssueDetail) {
    if (fb) {
      fb.className = "error-text";
      fb.textContent = zhOrEn("请先选择一个任务。", "Select a task first.");
    }
    return;
  }
  const text = buildWebContextPrompt(cachedIssueDetail);
  await copyToClipboard(text, btn, fb);
});

document.getElementById("prog-participant-select").addEventListener("change", (e) => {
  const val = e.target.value;
  if (val) {
    document.getElementById("prog-note").value = val;
  }
});

document.getElementById("task-template").addEventListener("change", (e) => {
  const tpl = TASK_TEMPLATES[e.target.value];
  updateTemplateHint();
  if (!tpl) return;
  document.getElementById("task-category").value = tpl.category;
  document.getElementById("task-stage").value = currentLang === "zh" ? tpl.stepsZh[0] : tpl.stepsEn[0];
  document.getElementById("task-next-action").value = currentLang === "zh" ? tpl.nextActionZh : tpl.nextActionEn;
});

document.getElementById("part-tool-preset").addEventListener("change", (e) => {
  const preset = TOOL_PRESETS[e.target.value];
  if (!preset) return;
  document.getElementById("part-tool").value = preset.label;
  document.getElementById("part-principal").value = preset.principal;
  document.getElementById("part-role").value = preset.partRole;
});

document.getElementById("sess-tool-preset").addEventListener("change", (e) => {
  const preset = TOOL_PRESETS[e.target.value];
  if (!preset) {
    updateSessionTierHint();
    return;
  }
  document.getElementById("sess-tool").value = preset.id;
  document.getElementById("sess-principal").value = preset.principal;
  document.getElementById("sess-agent").value = preset.agent;
  document.getElementById("sess-role").value = preset.sessRole;
  const urlInput = document.getElementById("sess-url");
  if (urlInput && preset.urlPlaceholder) urlInput.placeholder = preset.urlPlaceholder;
  updateSessionTierHint();
});

document.getElementById("sess-tool").addEventListener("input", () => updateSessionTierHint());
document.getElementById("sess-url").addEventListener("input", () => updateSessionTierHint());

document.getElementById("tl-download-backup-btn").addEventListener("click", () => void exportBundle({ download: true }));
document.getElementById("tl-sqlite-backup-btn").addEventListener("click", () => void createSqliteBackup());
document.getElementById("restore-validate-btn").addEventListener("click", () => void runRestoreFromFile(false));
document.getElementById("restore-apply-btn").addEventListener("click", () => void runRestoreFromFile(true));
document.getElementById("prog-submit").addEventListener("click", () => void submitTaskHumanEvent("human.task.progress_recorded"));
document.getElementById("handoff-submit").addEventListener("click", () => void submitTaskHumanEvent("human.task.handoff_recorded"));

document.getElementById("create-ws-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = document.getElementById("ws-name").value.trim();
  const fb = document.getElementById("proj-feedback");
  const res = await api("/v1/workspaces", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
  if (res.ok) document.getElementById("ws-name").value = "";
  await refreshAll();
  fb.textContent = res.ok
    ? zhOrEn(`工作区已创建: ${res.json.name}`, `Workspace created: ${res.json.name}`)
    : zhOrEn(`失败: ${res.json?.error ?? res.status}`, `Error: ${res.json?.error ?? res.status}`);
});

document.getElementById("create-proj-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const companyId = document.getElementById("proj-company").value;
  const name = document.getElementById("proj-name").value.trim();
  const fb = document.getElementById("proj-feedback");
  const res = await api("/v1/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ companyId, name }) });
  if (res.ok) document.getElementById("proj-name").value = "";
  await refreshAll();
  fb.textContent = res.ok
    ? zhOrEn(`项目已创建: ${res.json.name}`, `Project created: ${res.json.name}`)
    : zhOrEn(`失败: ${res.json?.error ?? res.status}`, `Error: ${res.json?.error ?? res.status}`);
});

document.getElementById("create-task-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const companyId = document.getElementById("task-company").value;
  const projectId = document.getElementById("task-project").value || undefined;
  const title = document.getElementById("task-title").value.trim();
  const category = document.getElementById("task-category").value;
  const stageLabel = document.getElementById("task-stage").value.trim() || undefined;
  const nextAction = document.getElementById("task-next-action").value.trim() || undefined;
  const fb = document.getElementById("task-feedback");
  const res = await api("/v1/issues", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ companyId, projectId, title, category, stageLabel, nextAction, status: "in_progress" }),
  });
  if (res.ok) {
    selectedIssueId = res.json.id;
    document.getElementById("task-title").value = "";
    document.getElementById("task-stage").value = "";
    document.getElementById("task-next-action").value = "";
    document.getElementById("task-template").value = "";
    updateTemplateHint();
  }
  await refreshAll();
  if (res.ok) {
    for (const selId of ["move-task-id", "part-task-id", "sess-task-id"]) {
      const selEl = document.getElementById(selId);
      if (selEl) selEl.value = res.json.id;
    }
  }
  fb.textContent = res.ok
    ? zhOrEn(`任务已创建: ${res.json.identifier} (${res.json.title})`, `Task created: ${res.json.identifier} (${res.json.title})`)
    : zhOrEn(`失败: ${res.json?.error ?? res.status}`, `Error: ${res.json?.error ?? res.status}`);
});

document.getElementById("move-task-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const issueId = document.getElementById("move-task-id").value;
  const projectId = document.getElementById("move-project-id").value || undefined;
  const status = document.getElementById("move-status").value || undefined;
  const stageLabel = document.getElementById("move-stage").value.trim();
  const nextAction = document.getElementById("move-next-action").value.trim();
  const body = {};
  if (projectId) body.projectId = projectId;
  if (status) body.status = status;
  if (stageLabel) body.stageLabel = stageLabel;
  if (nextAction) body.nextAction = nextAction;
  const fb = document.getElementById("task-feedback");
  const res = await api(`/v1/issues/${encodeURIComponent(issueId)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.ok) {
    document.getElementById("move-stage").value = "";
    document.getElementById("move-next-action").value = "";
  }
  await refreshAll();
  fb.textContent = res.ok
    ? zhOrEn("任务已更新。", "Task updated.")
    : zhOrEn(`失败: ${res.json?.error ?? res.status}`, `Error: ${res.json?.error ?? res.status}`);
});

document.getElementById("participant-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const issueId = document.getElementById("part-task-id").value;
  const principalId = document.getElementById("part-principal").value.trim();
  const role = document.getElementById("part-role").value;
  const toolType = document.getElementById("part-tool").value.trim() || undefined;
  const fb = document.getElementById("part-feedback");
  const res = await api(`/v1/issues/${encodeURIComponent(issueId)}/participants`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ principalId, role, toolType }),
  });
  if (res.ok) {
    document.getElementById("part-principal").value = "";
    document.getElementById("part-tool").value = "";
    document.getElementById("part-tool-preset").value = "";
  }
  await refreshAll();
  fb.textContent = res.ok
    ? zhOrEn(`已绑定参与者 ${principalId} (${role})。`, `Linked ${principalId} (${role}).`)
    : zhOrEn(`失败: ${res.json?.error ?? res.status}`, `Error: ${res.json?.error ?? res.status}`);
});

document.getElementById("session-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const body = {
    issueId: document.getElementById("sess-task-id").value,
    toolId: document.getElementById("sess-tool").value.trim(),
    toolType: document.getElementById("sess-tool").value.trim(),
    role: document.getElementById("sess-role").value,
    principalId: document.getElementById("sess-principal").value.trim(),
    agentId: document.getElementById("sess-agent").value.trim(),
    threadId: document.getElementById("sess-thread").value.trim() || undefined,
    deviceId: document.getElementById("sess-device").value.trim() || undefined,
    workdir: document.getElementById("sess-workdir").value.trim() || undefined,
    externalUrl: document.getElementById("sess-url").value.trim() || undefined,
    deliverableLocation: document.getElementById("sess-deliverable").value.trim() || undefined,
  };
  const out = document.getElementById("sess-token-output");
  out.textContent = zhOrEn("正在创建会话...", "Creating session...");
  const res = await api("/v1/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  await refreshAll();
  if (res.ok && res.json?.token) {
    renderSessionTokenPanel(out, res.json.session, res.json.token, false);
  } else {
    out.replaceChildren(
      el("div", {
        className: "error-text",
        textContent: zhOrEn(`会话创建失败: ${res.json?.error ?? res.status}`, `Session creation failed: ${res.json?.error ?? res.status}`),
      })
    );
  }
});

void checkAuthAndRender();
