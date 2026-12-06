let selectedIssueId = null;
// P1-01: Hold Owner session token strictly in page memory; never persist to cookies or Web Storage.
let ownerSessionToken = null;

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "className") node.className = v;
    else if (k === "textContent") node.textContent = String(v ?? "");
    else if (k === "type") node.type = v;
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
  document.getElementById("issues-list").replaceChildren();
  document.getElementById("inbox-list").replaceChildren();
  document.getElementById("issue-detail-body").replaceChildren();
  document.getElementById("export-preview").textContent = "";
}

async function api(url, opts = {}) {
  if (typeof url !== "string" || !url.startsWith("/") || url.startsWith("//")) {
    throw new Error("Refusing non-same-origin request URL");
  }
  const headers = { ...(opts.headers ?? {}) };
  if (ownerSessionToken && !opts.skipOwnerAuth) {
    headers.authorization = `Bearer ${ownerSessionToken}`;
  }
  const res = await fetch(url, { ...opts, headers, credentials: "omit" });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = {};
  }
  if (res.status === 401 && ownerSessionToken && !opts.skipAutoReset) {
    ownerSessionToken = null;
    clearSensitiveDom();
  }
  return { ok: res.ok, status: res.status, json };
}

function renderBadges({ health, statusData, owner }) {
  const container = document.getElementById("health-badges");
  const items = [
    el("span", { className: "badge ok", textContent: `WorkHub: ${health?.status ?? "unknown"}` }),
    el("span", { className: "badge warn", textContent: `Managed Mode: ${health?.managedMode ?? "disabled"}` }),
  ];
  if (owner) {
    items.push(
      el("span", {
        className: `badge ${statusData?.paperclipReachable ? "ok" : "stale"}`,
        textContent: `Paperclip: ${statusData?.paperclipReachable ? "reachable" : "unreachable"}`,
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

async function checkAuthAndRender() {
  const healthRes = await api("/v1/health", { skipOwnerAuth: true });
  const loginCard = document.getElementById("login-card");
  const grid = document.getElementById("workspace-grid");

  if (!ownerSessionToken) {
    clearSensitiveDom();
    loginCard.classList.remove("hidden");
    grid.classList.add("hidden");
    renderBadges({ health: healthRes.json, statusData: null, owner: null });
    return;
  }

  const meRes = await api("/v1/owner/me");
  if (!meRes.ok || !meRes.json?.authenticated) {
    ownerSessionToken = null;
    clearSensitiveDom();
    loginCard.classList.remove("hidden");
    grid.classList.add("hidden");
    renderBadges({ health: healthRes.json, statusData: null, owner: null });
    return;
  }

  loginCard.classList.add("hidden");
  grid.classList.remove("hidden");
  await refreshAll(healthRes.json, meRes.json.owner);
}

async function refreshAll(cachedHealth = null, cachedOwner = null) {
  const [healthRes, meRes, statusRes, issuesRes, inboxRes] = await Promise.all([
    cachedHealth ? Promise.resolve({ json: cachedHealth }) : api("/v1/health"),
    cachedOwner ? Promise.resolve({ ok: true, json: { owner: cachedOwner } }) : api("/v1/owner/me"),
    api("/v1/status"),
    api("/v1/issues"),
    api("/v1/inbox"),
  ]);

  if (!meRes.ok) {
    await checkAuthAndRender();
    return;
  }

  renderBadges({
    health: healthRes.json,
    statusData: statusRes.json,
    owner: meRes.json.owner,
  });

  renderIssues(issuesRes.json.issues ?? []);
  renderInbox(inboxRes.json.items ?? []);

  if (selectedIssueId) {
    await loadIssueDetail(selectedIssueId);
  }
}

function renderIssues(issues) {
  const issuesEl = document.getElementById("issues-list");
  if (issues.length === 0) {
    issuesEl.replaceChildren(el("div", { className: "muted", textContent: "No Paperclip issues found." }));
    return;
  }
  if (!selectedIssueId) {
    selectedIssueId = issues[0].id || issues[0].issue_id;
  }
  const tbody = el(
    "tbody",
    {},
    issues.map((i) => {
      const id = i.id || i.issue_id;
      const btn = el("button", { type: "button", textContent: "Inspect" });
      btn.addEventListener("click", () => {
        selectedIssueId = id;
        void loadIssueDetail(id);
      });
      return el("tr", {}, [
        el("td", {}, [el("code", { textContent: i.identifier || String(id).slice(0, 8) })]),
        el("td", { textContent: i.title ?? "" }),
        el("td", {}, [el("span", { className: "badge", textContent: i.status ?? "" })]),
        el("td", {}, [btn]),
      ]);
    })
  );
  const table = el("table", {}, [
    el("thead", {}, [
      el("tr", {}, [
        el("th", { textContent: "Key" }),
        el("th", { textContent: "Title" }),
        el("th", { textContent: "Paperclip State" }),
        el("th", { textContent: "" }),
      ]),
    ]),
    tbody,
  ]);
  issuesEl.replaceChildren(table);
}

function renderInbox(inbox) {
  const inboxEl = document.getElementById("inbox-list");
  if (inbox.length === 0) {
    inboxEl.replaceChildren(el("div", { className: "muted", textContent: "No pending review or approval items." }));
    return;
  }
  const tbody = el(
    "tbody",
    {},
    inbox.map((item) => {
      const actionCell = el("td");
      if (item.approval_state === "pending") {
        const approveBtn = el("button", { className: "approve", type: "button", textContent: "Approve Version" });
        approveBtn.addEventListener("click", () => void approveVersion(item.artifact_version_id));
        actionCell.appendChild(approveBtn);
      } else {
        actionCell.textContent = "Done";
      }

      const aiText = item.latest_ai_recommendation
        ? `${item.ai_review_state} (${item.latest_ai_recommendation})`
        : item.ai_review_state;

      return el("tr", {}, [
        el("td", {}, [
          el("strong", { textContent: item.label }),
          document.createElement("br"),
          el("code", { textContent: item.artifact_version_id }),
          document.createElement("br"),
          el("span", { className: "muted", textContent: item.identifier || item.issue_id }),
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
    })
  );

  const table = el("table", {}, [
    el("thead", {}, [
      el("tr", {}, [
        el("th", { textContent: "Artifact" }),
        el("th", { textContent: "AI Review" }),
        el("th", { textContent: "Human / Approval" }),
        el("th", { textContent: "Action" }),
      ]),
    ]),
    tbody,
  ]);
  inboxEl.replaceChildren(table);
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
  const fragments = [];

  fragments.push(
    el("div", { style: "margin-bottom:10px;" }, [
      el("strong", { textContent: issue?.identifier || id }),
      document.createTextNode(`: ${issue?.title ?? ""} • Paperclip Task State: `),
      el("span", { className: "badge", textContent: issue?.taskState ?? "unknown" }),
      el("span", {
        className: "muted",
        textContent: " (External Run completed_reported does NOT mark Paperclip issue done)",
      }),
    ])
  );

  // Sessions & authState (including safe sanitized link rendering)
  if ((d.sessions ?? []).length > 0) {
    fragments.push(el("h3", { textContent: "External Sessions" }));
    const sRows = d.sessions.map((s) => {
      const linkCell = el("td");
      const safeLink = s.sanitizedUrl ? makeSafeExternalLink(s.sanitizedUrl) : null;
      if (safeLink) linkCell.appendChild(safeLink);
      else linkCell.textContent = "-";
      return el("tr", {}, [
        el("td", {}, [el("code", { textContent: s.sessionId })]),
        el("td", { textContent: `${s.toolId}/${s.agentId} (${s.role})` }),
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
    const rRows = d.runs.map((r) => {
      const gapText = (r.sequenceGaps ?? []).length > 0
        ? `${r.highestProducerSeq} (gaps: ${r.sequenceGaps.map((g) => `[${g[0]}..${g[1]}]`).join(", ")})`
        : String(r.highestProducerSeq);
      return el("tr", {}, [
        el("td", {}, [el("code", { textContent: r.runId })]),
        el("td", { textContent: r.principalId }),
        el("td", {}, [el("span", { className: "badge", textContent: r.role })]),
        el("td", {}, [
          el("span", {
            className: `badge ${r.effectiveRunState === "stale" ? "stale" : "ok"}`,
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
            el("th", { textContent: "Agent / Tool" }),
            el("th", { textContent: "Role" }),
            el("th", { textContent: "External Run State" }),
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
    fragments.push(el("h3", { textContent: "Artifact Versions" }));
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
  fragments.push(el("h3", { textContent: `Trace v0.2.1 Timeline (${events.length} events)` }));
  const tRows = events.slice(-12).map((e) =>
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

async function approveVersion(versionId) {
  await api(`/v1/artifact-versions/${encodeURIComponent(versionId)}/approvals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      eventId: `evt_ui_app_${Date.now()}`,
      occurredAt: new Date().toISOString(),
      decision: "approved",
      comment: "Approved via WorkHub UI",
      explicitConfirmation: true,
    }),
  });
  await refreshAll();
}

async function submitProgress() {
  if (!selectedIssueId) return;
  const summaryEl = document.getElementById("prog-summary");
  const noteEl = document.getElementById("prog-note");
  const summary = summaryEl.value.trim();
  const statusNote = noteEl.value.trim();
  if (!summary) return;
  await api(`/v1/issues/${encodeURIComponent(selectedIssueId)}/human-events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      eventId: `evt_ui_prog_${Date.now()}`,
      occurredAt: new Date().toISOString(),
      eventType: "human.task.progress_recorded",
      payload: statusNote ? { summary, statusNote } : { summary },
    }),
  });
  summaryEl.value = "";
  noteEl.value = "";
  await refreshAll();
}

async function exportBundle() {
  const res = await api("/v1/traces/export");
  const preview = document.getElementById("export-preview");
  if (res.ok && res.json?.manifest) {
    preview.textContent = `Exported ${res.json.manifest.eventCount} events | SHA-256: ${res.json.manifest.traceJsonlSha256}`;
  } else {
    preview.textContent = `Export failed: ${res.json?.error ?? res.status}`;
  }
}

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

document.getElementById("export-btn").addEventListener("click", () => void exportBundle());
document.getElementById("prog-submit").addEventListener("click", () => void submitProgress());

void checkAuthAndRender();
