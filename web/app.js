let selectedIssueId = null;
let currentView = "dashboard";
let cachedWorkbench = null;
let cachedInbox = null;
let cachedAgents = null;
let cachedTimeline = null;
let cachedOwner = null;
let refreshInFlight = false;
let inboxPollTimer = null;
// P1-01: Hold Owner session token strictly in page memory; never persist to cookies or Web Storage.
let ownerSessionToken = null;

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

function makeSafeExternalLink(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl));
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const a = document.createElement("a");
    a.href = parsed.toString();
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = parsed.toString();
    return a;
  } catch {
    return null;
  }
}

function clearSensitiveDom() {
  selectedIssueId = null;
  cachedWorkbench = null;
  cachedInbox = null;
  cachedAgents = null;
  cachedTimeline = null;
  document.getElementById("kpi-strip").replaceChildren();
  document.getElementById("issues-list").replaceChildren();
  document.getElementById("inbox-list").replaceChildren();
  document.getElementById("issue-detail-body").replaceChildren();
  document.getElementById("agents-table-wrap").replaceChildren();
  document.getElementById("full-inbox-wrap").replaceChildren();
  document.getElementById("timeline-table-wrap").replaceChildren();
  document.getElementById("export-preview").textContent = "";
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
  const items = [
    el("span", { className: "badge ok", textContent: `WorkHub: ${health?.status ?? "unknown"}` }),
    el("span", { className: "badge warn", textContent: `Managed Mode: ${health?.managedMode ?? "disabled"}` }),
  ];
  if (owner) {
    items.push(
      el("span", {
        className: `badge ${workbench?.paperclipReachable ? "ok" : "stale"}`,
        textContent: `Paperclip: ${workbench?.paperclipReachable ? "reachable" : "unreachable"}`,
      })
    );
    items.push(
      el("span", {
        className: "badge ok",
        textContent: `Owner: ${owner.displayName} (${owner.ownerId})`,
      })
    );
    const logoutBtn = el("button", { className: "secondary", type: "button", textContent: "Sign Out" });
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
    items.push(el("span", { className: "badge warn", textContent: "Auth: Sign-In Required" }));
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
      el("div", { className: "kpi-label", textContent: "Projects" }),
      el("div", { className: "kpi-value", textContent: String(projects.length) }),
    ]),
    el("div", { className: "kpi-box" }, [
      el("div", { className: "kpi-label", textContent: "Active Tasks" }),
      el("div", { className: "kpi-value", textContent: String(tasks.length) }),
    ]),
    el("div", { className: "kpi-box" }, [
      el("div", { className: "kpi-label", textContent: "Active / Stale Sessions" }),
      el("div", { className: "kpi-value", textContent: `${activeAgents} / ${staleAgents}` }),
    ]),
    el("div", { className: "kpi-box" }, [
      el("div", { className: "kpi-label", textContent: "Unread Inbox Alerts" }),
      el("div", { className: "kpi-value", textContent: String(unread) }),
    ])
  );
}

function renderDashboardIssues(tasks) {
  const issuesEl = document.getElementById("issues-list");
  if (tasks.length === 0) {
    issuesEl.replaceChildren(el("div", { className: "muted", textContent: "No tasks yet. Create one in Projects & Tasks." }));
    return;
  }
  if (!selectedIssueId || !tasks.some((t) => t.id === selectedIssueId)) {
    selectedIssueId = tasks[0].id;
  }
  const rows = tasks.map((t) => {
    const btn = el("button", { type: "button", textContent: "Inspect" });
    btn.addEventListener("click", () => {
      selectedIssueId = t.id;
      void loadIssueDetail(t.id);
    });
    const statusParts = [el("span", { className: "badge", textContent: t.paperclipStatus ?? "" })];
    if (t.latestAgentRun) {
      statusParts.push(
        document.createTextNode(" "),
        el("span", {
          className: `badge ${t.latestAgentRun.effectiveRunState === "stale" ? "stale" : "info"}`,
          textContent: `Run: ${t.latestAgentRun.effectiveRunState}`,
        })
      );
    }
    if (t.pendingApprovalsCount > 0) {
      statusParts.push(
        document.createTextNode(" "),
        el("span", { className: "badge warn", textContent: `${t.pendingApprovalsCount} pending` })
      );
    }

    return el("tr", {}, [
      el("td", {}, [el("code", { textContent: t.identifier || String(t.id).slice(0, 8) })]),
      el("td", {}, [
        el("strong", { textContent: t.title ?? "" }),
        document.createElement("br"),
        el("span", {
          className: "muted",
          textContent: `${t.projectName} • ${t.category}${t.stageLabel ? ` • ${t.stageLabel}` : ""}${t.nextAction ? ` • Next: ${t.nextAction}` : ""}`,
        }),
      ]),
      el("td", {}, [
        document.createTextNode(t.currentRunner ?? t.paperclipAssignee ?? "Unassigned"),
        t.paperclipAssignee && t.currentRunner && t.paperclipAssignee !== t.currentRunner
          ? el("div", { className: "muted", textContent: `Assignee: ${t.paperclipAssignee}` })
          : null,
        t.latestHandoff?.toParticipant
          ? el("div", {}, [el("span", { className: "badge info", textContent: `Handoff -> ${t.latestHandoff.toParticipant}` })])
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
          el("th", { textContent: "Key" }),
          el("th", { textContent: "Task / Project / Stage & Next" }),
          el("th", { textContent: "Runner / Assignee / Handoff" }),
          el("th", { textContent: "Status" }),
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
    const bothBtn = el("button", { className: "approve", type: "button", textContent: "Accept & Approve" });
    bothBtn.addEventListener("click", () => void reviewAndApproveVersion(artifactVersionId));
    btns.push(bothBtn);
  }
  if (pendingActions.includes("accept_review")) {
    const accBtn = el("button", { className: "secondary", type: "button", textContent: "Accept Review" });
    accBtn.addEventListener("click", () => void acceptReview(artifactVersionId));
    btns.push(accBtn);
  }
  if (pendingActions.includes("request_changes")) {
    const chgBtn = el("button", { className: "secondary", type: "button", textContent: "Request Changes" });
    chgBtn.addEventListener("click", () => void requestReviewChanges(artifactVersionId));
    btns.push(chgBtn);
  }
  if (pendingActions.includes("approve")) {
    const appBtn = el("button", { className: pendingActions.includes("review_and_approve") ? "secondary" : "approve", type: "button", textContent: pendingActions.includes("review_and_approve") ? "Approve Only" : "Approve Version" });
    appBtn.addEventListener("click", () => void approveVersion(artifactVersionId));
    btns.push(appBtn);
  }
  if (pendingActions.includes("reject")) {
    const rejBtn = el("button", { className: "danger", type: "button", textContent: "Reject" });
    rejBtn.addEventListener("click", () => void rejectVersion(artifactVersionId));
    btns.push(rejBtn);
  }
  if (!readAt && itemKey) {
    const readBtn = el("button", { className: "ghost", type: "button", textContent: "Mark Read" });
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
    inboxEl.replaceChildren(el("div", { className: "muted", textContent: "No pending reviews, approvals, or run alerts." }));
    return;
  }

  const artifactRows = items.map((item) => {
    const btns = buildInboxArtifactButtons(item.artifact_version_id, item.pendingActions ?? [], item.readAt, item.itemKey);
    const actionCell = el("td", {}, [el("div", { className: "actions-row" }, btns)]);

    const aiText = item.latest_ai_recommendation
      ? `${item.ai_review_state} (${item.latest_ai_recommendation})`
      : item.ai_review_state;

    return el("tr", {}, [
      el("td", {}, [
        !item.readAt ? el("span", { className: "unread-dot" }) : null,
        el("strong", { textContent: item.label }),
        document.createElement("br"),
        el("code", { textContent: item.artifact_version_id }),
        document.createElement("br"),
        el("span", { className: "muted", textContent: `${item.identifier || item.issue_id} • ${item.status_source ?? "agent"}` }),
      ]),
      el("td", { textContent: aiText }),
      el("td", {}, [
        document.createTextNode(`Rev: ${item.human_review_state}`),
        document.createElement("br"),
        document.createTextNode("App: "),
        el("strong", { textContent: item.approval_state }),
      ]),
      actionCell,
    ]);
  });

  // Also show recent non-artifact notifications (run_completed / blocked / stale) cleanly below if present
  const runAlerts = notifications.filter((n) => !n.artifactVersionId).slice(0, 5);
  const children = [];
  if (artifactRows.length > 0) {
    children.push(
      el("table", {}, [
        el("thead", {}, [
          el("tr", {}, [
            el("th", { textContent: "Artifact" }),
            el("th", { textContent: "AI Review" }),
            el("th", { textContent: "Human / Approval" }),
            el("th", { textContent: "Action" }),
          ]),
        ]),
        el("tbody", {}, artifactRows),
      ])
    );
  }
  if (runAlerts.length > 0) {
    children.push(el("h3", { className: "section-sub", textContent: "Recent Execution Notifications" }));
    children.push(
      el("table", {}, [
        el("tbody", {}, runAlerts.map((n) =>
          el("tr", {}, [
            el("td", {}, [
              !n.readAt ? el("span", { className: "unread-dot" }) : null,
              el("span", { className: `badge ${n.kind === "run_completed" ? "ok" : "stale"}`, textContent: n.kind }),
            ]),
            el("td", { textContent: `${n.identifier || n.issueId}: ${n.summary}` }),
            el("td", {}, [
              n.readAt
                ? el("span", { className: "muted", textContent: "Read" })
                : (() => {
                    const b = el("button", { className: "ghost", type: "button", textContent: "Mark Read" });
                    b.addEventListener("click", () => void markRead(n.itemKey));
                    return b;
                  })(),
            ]),
          ])
        ))
      ])
    );
  }

  inboxEl.replaceChildren(...children);
}

async function loadIssueDetail(id) {
  const res = await api(`/v1/issues/${encodeURIComponent(id)}/external-runs`);
  const detailEl = document.getElementById("issue-detail-body");
  if (!res.ok) {
    detailEl.replaceChildren(el("div", { className: "error-text", textContent: `Failed to load issue: ${res.json?.error ?? res.status}` }));
    return;
  }
  const d = res.json;
  const issue = d.paperclipIssue;
  const latestRun = (d.runs ?? []).slice(-1)[0] ?? null;
  const latestArt = (d.artifactVersions ?? []).slice(-1)[0] ?? null;
  const fragments = [];

  fragments.push(
    el("div", { className: "status-pills" }, [
      el("strong", { textContent: `${issue?.identifier || id}: ${issue?.title ?? ""}` }),
      el("span", { className: "badge", textContent: `Paperclip Task: ${issue?.taskState ?? "unknown"}` }),
      el("span", {
        className: `badge ${latestRun?.effectiveRunState === "stale" ? "stale" : "info"}`,
        textContent: `Agent Run: ${latestRun ? latestRun.effectiveRunState : "none"}`,
      }),
      el("span", {
        className: "badge",
        textContent: `AI Review: ${latestArt ? latestArt.aiReviewState : "none"}`,
      }),
      el("span", {
        className: `badge ${latestArt?.approvalState === "approved" ? "ok" : "warn"}`,
        textContent: `Approval: ${latestArt ? latestArt.approvalState : "none"}`,
      }),
      d.taskMeta?.stageLabel
        ? el("span", { className: "badge", textContent: `Stage: ${d.taskMeta.stageLabel}` })
        : null,
      el("span", { className: "badge", textContent: `Paperclip Assignee: ${d.paperclipAssignee ?? "Unassigned"}` }),
      el("span", { className: "badge", textContent: `Runner: ${d.currentRunner ?? "None"}` }),
      d.latestHandoff?.toParticipant
        ? el("span", { className: "badge info", textContent: `Handoff -> ${d.latestHandoff.toParticipant}` })
        : null,
      d.taskMeta?.nextAction
        ? el("span", { className: "badge info", textContent: `Next: ${d.taskMeta.nextAction}` })
        : null,
    ])
  );

  // Participants (multi-role view)
  if ((d.roleBindings ?? []).length > 0) {
    fragments.push(el("h3", { className: "section-sub", textContent: "Participants & Roles" }));
    fragments.push(
      el("table", {}, [
        el("thead", {}, [
          el("tr", {}, [
            el("th", { textContent: "Participant" }),
            el("th", { textContent: "Role" }),
            el("th", { textContent: "Tool" }),
            el("th", { textContent: "Status" }),
          ]),
        ]),
        el(
          "tbody",
          {},
          d.roleBindings.map((b) =>
            el("tr", {}, [
              el("td", { textContent: b.display_name || b.principal_id }),
              el("td", {}, [el("span", { className: "badge info", textContent: b.role })]),
              el("td", { textContent: b.tool_type || "-" }),
              el("td", { textContent: b.revoked_at ? `revoked (${b.revoked_at})` : "active" }),
            ])
          )
        ),
      ])
    );
  }

  // Sessions & workspace metadata
  if ((d.sessions ?? []).length > 0) {
    fragments.push(el("h3", { className: "section-sub", textContent: "External Sessions & Workspaces" }));
    const sRows = d.sessions.map((s) => {
      const linkCell = el("td");
      const safeLink = s.sanitizedUrl ? makeSafeExternalLink(s.sanitizedUrl) : null;
      if (safeLink) linkCell.appendChild(safeLink);
      else linkCell.textContent = "-";
      return el("tr", {}, [
        el("td", {}, [el("code", { textContent: s.sessionId })]),
        el("td", { textContent: `${s.toolType || s.toolId} / ${s.agentId} (${s.role})` }),
        el("td", {}, [el("span", { className: "badge", textContent: s.statusSource ?? "manual_registration" })]),
        el("td", {
          textContent: `${s.workdir || "-"}${s.deviceId ? ` @ ${s.deviceId}` : ""}${s.deliverableLocation ? ` | Deliverable: ${s.deliverableLocation}` : ""}`,
        }),
        el("td", {}, [el("span", { className: `badge ${s.authState === "active" ? "ok" : "warn"}`, textContent: s.authState })]),
        linkCell,
      ]);
    });
    fragments.push(
      el("table", {}, [
        el("thead", {}, [
          el("tr", {}, [
            el("th", { textContent: "Session ID" }),
            el("th", { textContent: "Tool / Agent" }),
            el("th", { textContent: "Status Source" }),
            el("th", { textContent: "WorkDir / Device" }),
            el("th", { textContent: "Auth State" }),
            el("th", { textContent: "Sanitized Link" }),
          ]),
        ]),
        el("tbody", {}, sRows),
      ])
    );
  }

  // Runs
  if ((d.runs ?? []).length === 0) {
    fragments.push(el("div", { className: "muted", textContent: "No external runs yet." }));
  } else {
    fragments.push(el("h3", { className: "section-sub", textContent: "Execution Runs" }));
    const rRows = d.runs.map((r) => {
      const gapText =
        (r.sequenceGaps ?? []).length > 0
          ? `${r.highestProducerSeq} (gaps: ${r.sequenceGaps.map((g) => `[${g[0]}..${g[1]}]`).join(", ")})`
          : String(r.highestProducerSeq);
      return el("tr", {}, [
        el("td", {}, [el("code", { textContent: r.runId })]),
        el("td", { textContent: `${r.principalId} (${r.role})` }),
        el("td", {}, [
          el("span", {
            className: `badge ${r.effectiveRunState === "stale" ? "stale" : r.effectiveRunState === "completed_reported" ? "ok" : "info"}`,
            textContent: r.effectiveRunState,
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
            el("th", { textContent: "Principal" }),
            el("th", { textContent: "Run State" }),
            el("th", { textContent: "Seq / Gaps" }),
            el("th", { textContent: "Last Report" }),
          ]),
        ]),
        el("tbody", {}, rRows),
      ])
    );
  }

  // Artifacts
  if ((d.artifactVersions ?? []).length > 0) {
    fragments.push(el("h3", { className: "section-sub", textContent: "Deliverable Artifact Versions" }));
    const aRows = d.artifactVersions.map((a) =>
      el("tr", {}, [
        el("td", {}, [el("code", { textContent: a.artifactVersionId })]),
        el("td", { textContent: a.label }),
        el("td", { textContent: a.digestBasis }),
        el("td", {
          textContent: a.latestAiRecommendation ? `${a.aiReviewState} (${a.latestAiRecommendation})` : a.aiReviewState,
        }),
        el("td", { textContent: a.humanReviewState }),
        el("td", {}, [el("strong", { textContent: a.approvalState })]),
      ])
    );
    fragments.push(
      el("table", {}, [
        el("thead", {}, [
          el("tr", {}, [
            el("th", { textContent: "Version ID" }),
            el("th", { textContent: "Label" }),
            el("th", { textContent: "Digest Basis" }),
            el("th", { textContent: "AI Review" }),
            el("th", { textContent: "Human Review" }),
            el("th", { textContent: "Approval" }),
          ]),
        ]),
        el("tbody", {}, aRows),
      ])
    );
  }

  // Trace Timeline
  const events = d.events ?? [];
  fragments.push(el("h3", { className: "section-sub", textContent: `Trace v0.2.1 Timeline (${events.length} events)` }));
  const tRows = events.slice(-15).map((e) =>
    el("tr", {}, [
      el("td", { textContent: String(e.serverSeq) }),
      el("td", { textContent: e.eventScope }),
      el("td", {}, [el("code", { textContent: e.eventType })]),
      el("td", { textContent: `${e.actor?.principalId ?? ""} (${e.actor?.principalType ?? ""})` }),
      el("td", {}, [el("code", { textContent: JSON.stringify(e.payload) })]),
    ])
  );
  fragments.push(
    el("table", {}, [
      el("thead", {}, [
        el("tr", {}, [
          el("th", { textContent: "#" }),
          el("th", { textContent: "Scope" }),
          el("th", { textContent: "Type" }),
          el("th", { textContent: "Actor" }),
          el("th", { textContent: "Payload" }),
        ]),
      ]),
      el("tbody", {}, tRows),
    ])
  );

  detailEl.replaceChildren(...fragments);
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
    const opts = [el("option", { value: "", textContent: "(none)" })].concat(
      projects.map((p) => el("option", { value: p.id, textContent: `${p.companyName ? `${p.companyName} / ` : ""}${p.name}`, selected: p.id === prev }))
    );
    sel.replaceChildren(...opts);
  }

  for (const id of ["move-task-id", "part-task-id", "sess-task-id"]) {
    const sel = document.getElementById(id);
    if (!sel) continue;
    const prev = sel.value;
    sel.replaceChildren(
      ...tasks.map((t) =>
        el("option", { value: t.id, textContent: `${t.identifier || t.id.slice(0, 8)} — ${t.title}`, selected: t.id === prev })
      )
    );
  }

  const tlFilter = document.getElementById("tl-issue-filter");
  if (tlFilter) {
    const prev = tlFilter.value;
    tlFilter.replaceChildren(
      el("option", { value: "", textContent: "All Tasks" }),
      ...tasks.map((t) => el("option", { value: t.id, textContent: `${t.identifier || t.id.slice(0, 8)} — ${t.title}`, selected: t.id === prev }))
    );
  }
}

function renderAgentsView(agentsData) {
  const wrap = document.getElementById("agents-table-wrap");
  const agents = agentsData?.agents ?? [];
  if (agents.length === 0) {
    wrap.replaceChildren(el("div", { className: "muted", textContent: "No external tool sessions registered yet." }));
    return;
  }

  const rows = agents.map((a) => {
    const actBtns = [];
    if (a.authState === "needs_reauthorization") {
      const b = el("button", { type: "button", className: "approve", textContent: "Reauthorize" });
      b.addEventListener("click", () => void reauthorizeSession(a.sessionId));
      actBtns.push(b);
    }
    if (a.authState !== "revoked") {
      const rev = el("button", { type: "button", className: "danger", textContent: "Revoke" });
      rev.addEventListener("click", () => void revokeSession(a.sessionId));
      actBtns.push(rev);
    }
    return el("tr", {}, [
      el("td", {}, [
        el("strong", { textContent: `${a.toolType || a.toolId} / ${a.agentId}` }),
        document.createElement("br"),
        el("code", { textContent: a.sessionId }),
      ]),
      el("td", { textContent: a.role }),
      el("td", { textContent: a.issueIdentifier ? `${a.issueIdentifier}: ${a.issueTitle}` : a.issueId }),
      el("td", {
        textContent: `${a.workdir || "-"}${a.deviceId ? ` (${a.deviceId})` : ""}${a.deliverableLocation ? ` | ${a.deliverableLocation}` : ""}`,
      }),
      el("td", {}, [el("span", { className: `badge ${a.statusSource === "agent_reported" ? "ok" : "warn"}`, textContent: a.statusSource })]),
      el("td", {}, [el("span", { className: `badge ${a.authState === "active" ? "ok" : "warn"}`, textContent: a.authState })]),
      el("td", { textContent: a.latestRun ? `${a.latestRun.effectiveRunState} (seq ${a.latestRun.highestProducerSeq})` : "-" }),
      el("td", {}, [el("div", { className: "actions-row" }, actBtns)]),
    ]);
  });

  wrap.replaceChildren(
    el("table", {}, [
      el("thead", {}, [
        el("tr", {}, [
          el("th", { textContent: "Tool / Session" }),
          el("th", { textContent: "Role" }),
          el("th", { textContent: "Task" }),
          el("th", { textContent: "WorkDir / Device" }),
          el("th", { textContent: "Status Source" }),
          el("th", { textContent: "Auth State" }),
          el("th", { textContent: "Latest Run" }),
          el("th", { textContent: "Actions" }),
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
    wrap.replaceChildren(el("div", { className: "muted", textContent: "No matching notifications." }));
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
        el("span", { className: `badge ${n.kind === "run_completed" ? "ok" : n.kind.startsWith("waiting") ? "warn" : "stale"}`, textContent: n.kind }),
      ]),
      el("td", { textContent: n.identifier ? `${n.identifier}: ${n.issueTitle}` : n.issueId }),
      el("td", { textContent: n.summary }),
      el("td", { textContent: n.statusSource ?? "-" }),
      el("td", { className: "muted", textContent: n.occurredAt }),
      el("td", {}, [el("div", { className: "actions-row" }, btns)]),
    ]);
  });

  wrap.replaceChildren(
    el("table", {}, [
      el("thead", {}, [
        el("tr", {}, [
          el("th", { textContent: "Kind" }),
          el("th", { textContent: "Task" }),
          el("th", { textContent: "Summary" }),
          el("th", { textContent: "Source" }),
          el("th", { textContent: "When" }),
          el("th", { textContent: "Actions" }),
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
    wrap.replaceChildren(el("div", { className: "muted", textContent: "No Trace events recorded yet." }));
    return;
  }
  const rows = events.map((e) =>
    el("tr", {}, [
      el("td", { textContent: String(e.serverSeq) }),
      el("td", { textContent: e.issueIdentifier || e.issueId }),
      el("td", { textContent: e.eventScope }),
      el("td", {}, [el("code", { textContent: e.eventType })]),
      el("td", { textContent: `${e.actor?.principalId ?? ""} (${e.actor?.assignedRole ?? e.actor?.principalType ?? ""})` }),
      el("td", {}, [el("code", { textContent: JSON.stringify(e.payload) })]),
    ])
  );
  wrap.replaceChildren(
    el("table", {}, [
      el("thead", {}, [
        el("tr", {}, [
          el("th", { textContent: "#" }),
          el("th", { textContent: "Task" }),
          el("th", { textContent: "Scope" }),
          el("th", { textContent: "Type" }),
          el("th", { textContent: "Actor / Role" }),
          el("th", { textContent: "Payload" }),
        ]),
      ]),
      el("tbody", {}, rows),
    ])
  );
}

async function refreshAll(cachedHealth = null, cachedOwnerArg = null) {
  if (refreshInFlight) return;
  refreshInFlight = true;
  try {
    const issueFilter = document.getElementById("tl-issue-filter")?.value || "";
    const [healthRes, meRes, wbRes, inboxRes, agentsRes, tlRes] = await Promise.all([
      cachedHealth ? Promise.resolve({ ok: true, json: cachedHealth }) : api("/v1/health", { skipOwnerAuth: true }),
      cachedOwnerArg ? Promise.resolve({ ok: true, json: { owner: cachedOwnerArg } }) : api("/v1/owner/me"),
      api("/v1/workbench"),
      api("/v1/inbox"),
      api("/v1/agents"),
      api(issueFilter ? `/v1/timeline?issueId=${encodeURIComponent(issueFilter)}` : "/v1/timeline"),
    ]);

    if (!meRes.ok && meRes.status === 401) {
      await checkAuthAndRender();
      return;
    }
    if (!meRes.ok || !wbRes.ok || !inboxRes.ok || !agentsRes.ok || !tlRes.ok) {
      const failed = [meRes, wbRes, inboxRes, agentsRes, tlRes].find((r) => !r.ok);
      setSyncStatus(`Data may be stale — refresh failed (${failed?.status ?? "err"}: ${failed?.json?.error ?? "request_failed"})`, true);
      return;
    }

    cachedWorkbench = wbRes.json;
    cachedInbox = inboxRes.json;
    cachedAgents = agentsRes.json;
    cachedTimeline = tlRes.json;
    cachedOwner = meRes.json.owner ?? null;

    renderBadges({ health: healthRes.json, workbench: cachedWorkbench, owner: meRes.json.owner });
    renderKpis(cachedWorkbench, cachedAgents, cachedInbox);
    renderDashboardIssues(cachedWorkbench.tasks ?? []);
    renderDashboardInbox(cachedInbox);
    populateSelectOptions(cachedWorkbench);
    renderAgentsView(cachedAgents);
    renderFullInboxView(cachedInbox);
    renderTimelineView(cachedTimeline);
    setSyncStatus(`Synced ${new Date().toLocaleTimeString()}`, false);

    if (selectedIssueId) {
      await loadIssueDetail(selectedIssueId);
    }
  } catch (err) {
    setSyncStatus(`Data may be stale — refresh failed (${err instanceof Error ? err.message : String(err)})`, true);
  } finally {
    refreshInFlight = false;
  }
}

async function checkAuthAndRender() {
  const healthRes = await api("/v1/health", { skipOwnerAuth: true });
  const loginCard = document.getElementById("login-card");
  const grid = document.getElementById("workspace-grid");

  if (!ownerSessionToken) {
    stopInboxPolling();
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

async function reauthorizeSession(sessionId) {
  const res = await api(`/v1/sessions/${encodeURIComponent(sessionId)}/reauthorize`, { method: "POST", body: "{}" });
  const out = document.getElementById("agent-reauth-output");
  if (res.ok && res.json?.token) {
    out.replaceChildren(
      el("div", { className: "ok-text", textContent: `Reauthorized ${sessionId}. Save new scoped token to file/env (shown once):` }),
      el("pre", { className: "token-box", textContent: `WORKHUB_SESSION_ID=${sessionId}\nWORKHUB_TOKEN=${res.json.token}` })
    );
  } else {
    out.replaceChildren(el("div", { className: "error-text", textContent: `Reauthorize failed: ${res.json?.error ?? res.status}` }));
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
      fb.textContent = "Select a task first before saving progress or handoff.";
    }
    return;
  }
  const summaryEl = document.getElementById("prog-summary");
  const noteEl = document.getElementById("prog-note");
  const summary = summaryEl.value.trim();
  const note = noteEl.value.trim();
  if (!summary) {
    if (fb) {
      fb.className = "error-text";
      fb.textContent = "Summary is required.";
    }
    return;
  }
  if (fb) {
    fb.className = "muted";
    fb.textContent = "Saving...";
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
      fb.textContent = `Save failed (${res.status}): ${res.json?.error ?? "request_failed"}. Draft preserved; retry when ready.`;
    }
    return;
  }
  summaryEl.value = "";
  noteEl.value = "";
  if (fb) {
    fb.className = "ok-text";
    fb.textContent = eventType === "human.task.handoff_recorded" ? "Handoff recorded." : "Progress recorded.";
  }
  await refreshAll();
}

async function exportBundle({ download = false } = {}) {
  const res = await api(download ? "/v1/traces/export?download=1" : "/v1/traces/export");
  const preview = document.getElementById("export-preview");
  const bkOut = document.getElementById("backup-result");
  if (res.ok && res.json?.manifest) {
    const msg = `Exported ${res.json.manifest.eventCount} events (${res.json.format}) | SHA-256: ${res.json.manifest.traceJsonlSha256}`;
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
    const errMsg = `Export failed: ${res.json?.error ?? res.status}`;
    if (preview) preview.textContent = errMsg;
    if (bkOut) bkOut.textContent = errMsg;
  }
}

async function createSqliteBackup() {
  const res = await api("/v1/admin/backup", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  const bkOut = document.getElementById("backup-result");
  bkOut.textContent = res.ok ? `SQLite hot backup created: ${res.json.backupPath}` : `Backup failed: ${res.json?.error ?? res.status}`;
}

async function runRestoreFromFile(applyMode) {
  const fileEl = document.getElementById("restore-file-input");
  const out = document.getElementById("restore-result");
  const file = fileEl.files?.[0];
  if (!file) {
    out.textContent = "Please choose a .json backup bundle first.";
    return;
  }
  let bundle;
  try {
    bundle = JSON.parse(await file.text());
  } catch {
    out.textContent = "Invalid JSON file.";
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
    : `Rejected (${res.status}): ${res.json?.error ?? "failed"} ${res.json?.details ? JSON.stringify(res.json.details) : ""}`;
  if (applyMode && res.ok) await refreshAll();
}

// Event Listeners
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
    errEl.textContent = `Sign-in failed: ${res.json?.error ?? res.status}`;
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
  fb.textContent = res.ok ? `Workspace created: ${res.json.name}` : `Error: ${res.json?.error ?? res.status}`;
});

document.getElementById("create-proj-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const companyId = document.getElementById("proj-company").value;
  const name = document.getElementById("proj-name").value.trim();
  const fb = document.getElementById("proj-feedback");
  const res = await api("/v1/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ companyId, name }) });
  if (res.ok) document.getElementById("proj-name").value = "";
  await refreshAll();
  fb.textContent = res.ok ? `Project created: ${res.json.name}` : `Error: ${res.json?.error ?? res.status}`;
});

document.getElementById("create-task-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const companyId = document.getElementById("task-company").value;
  const projectId = document.getElementById("task-project").value || undefined;
  const title = document.getElementById("task-title").value.trim();
  const category = document.getElementById("task-category").value;
  const nextAction = document.getElementById("task-next-action").value.trim() || undefined;
  const fb = document.getElementById("task-feedback");
  const res = await api("/v1/issues", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ companyId, projectId, title, category, nextAction, status: "in_progress" }),
  });
  if (res.ok) {
    selectedIssueId = res.json.id;
    document.getElementById("task-title").value = "";
    document.getElementById("task-next-action").value = "";
  }
  await refreshAll();
  if (res.ok) {
    for (const selId of ["move-task-id", "part-task-id", "sess-task-id"]) {
      const selEl = document.getElementById(selId);
      if (selEl) selEl.value = res.json.id;
    }
  }
  fb.textContent = res.ok ? `Task created: ${res.json.identifier} (${res.json.title})` : `Error: ${res.json?.error ?? res.status}`;
});

document.getElementById("move-task-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const issueId = document.getElementById("move-task-id").value;
  const projectId = document.getElementById("move-project-id").value || undefined;
  const status = document.getElementById("move-status").value || undefined;
  const nextAction = document.getElementById("move-next-action").value.trim();
  const body = {};
  if (projectId) body.projectId = projectId;
  if (status) body.status = status;
  if (nextAction) body.nextAction = nextAction;
  const fb = document.getElementById("task-feedback");
  const res = await api(`/v1/issues/${encodeURIComponent(issueId)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  await refreshAll();
  fb.textContent = res.ok ? `Task updated.` : `Error: ${res.json?.error ?? res.status}`;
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
  }
  await refreshAll();
  fb.textContent = res.ok ? `Linked ${principalId} (${role}).` : `Error: ${res.json?.error ?? res.status}`;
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
  out.textContent = "Creating session...";
  const res = await api("/v1/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  await refreshAll();
  if (res.ok && res.json?.token) {
    out.replaceChildren(
      el("div", { className: "ok-text", textContent: `Session ${res.json.session.sessionId} created. Store this token securely (shown once, never store in agent code):` }),
      el("pre", {
        className: "token-box",
        textContent: `WORKHUB_SESSION_ID=${res.json.session.sessionId}\nWORKHUB_TOKEN=${res.json.token}`,
      })
    );
  } else {
    out.replaceChildren(el("div", { className: "error-text", textContent: `Session creation failed: ${res.json?.error ?? res.status}` }));
  }
});

void checkAuthAndRender();
