import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import { createWorkHubServer } from "../src/server.mjs";
import { createTestWorkspace, PAPERCLIP_URL, WORKHUB_CMD, WORKHUB_ROOT } from "./test-helpers.mjs";

const execFileAsync = promisify(execFile);
const PAPERCLIP_SOURCE_DIR =
  process.env.PAPERCLIP_SOURCE_DIR ?? "D:/Workspace/AIWorkHub/phase0/evidence/paperclip-source-v2026.1202.0";
const coreRequire = createRequire(path.join(PAPERCLIP_SOURCE_DIR, "package.json"));
const { chromium } = coreRequire("@playwright/test");

const TEST_DIR = createTestWorkspace("v01c-e2e-");
const DOCS_OUT_DIR = process.env.WORKHUB_E2E_OUTPUT_DIR
  ? path.resolve(process.env.WORKHUB_E2E_OUTPUT_DIR)
  : path.join(WORKHUB_ROOT, "docs");
const SCREENSHOTS_DIR = path.join(DOCS_OUT_DIR, "screenshots");
const EVIDENCE_DIR = path.join(DOCS_OUT_DIR, "evidence");
mkdirSync(SCREENSHOTS_DIR, { recursive: true });
mkdirSync(EVIDENCE_DIR, { recursive: true });

const DB1 = path.join(TEST_DIR, "e2e-primary.sqlite");
const LOG1 = path.join(TEST_DIR, "e2e-primary.log");
const DB2 = path.join(TEST_DIR, "e2e-restored.sqlite");
const LOG2 = path.join(TEST_DIR, "e2e-restored.log");
const REPORT_OUT = path.join(DOCS_OUT_DIR, "v01-e2e-report.json");
const REPORTING_OUT = path.join(EVIDENCE_DIR, "antigravity-active-reporting.json");

const OWNER = {
  ownerId: "owner_v01c_e2e",
  username: "e2eowner",
  displayName: "V0.1 E2E Owner",
  password: "e2e-synthetic-owner-pass-2026",
  paperclipUserRef: "local-board",
};

const srv1 = createWorkHubServer({
  port: 3255,
  host: "127.0.0.1",
  dbPath: DB1,
  logPath: LOG1,
  paperclipUrl: PAPERCLIP_URL,
  bootstrapOwner: OWNER,
});
await srv1.start();
const URL1 = "http://127.0.0.1:3255";

let browser;
const httpErrors = [];
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1340, height: 920 }, acceptDownloads: true });
  const page = await ctx.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  const loginSetCookies = [];
  let browserOwnerToken = null;
  let expectSimulatedError = false;
  page.on("console", (m) => {
    if (m.type() === "error" && !expectSimulatedError) consoleErrors.push(m.text());
  });
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  page.on("response", async (r) => {
    if (r.status() >= 400 && !r.url().endsWith("/v1/owner/me") && !expectSimulatedError) {
      let bodyText = "";
      try {
        bodyText = await r.text();
      } catch {}
      httpErrors.push(`${r.status()} ${r.url()} -> ${bodyText}`);
    }
    if (r.url() === `${URL1}/v1/owner/login`) {
      if (r.headers()["set-cookie"]) loginSetCookies.push(r.headers()["set-cookie"]);
      try {
        const j = await r.json();
        if (j?.sessionToken) browserOwnerToken = j.sessionToken;
      } catch {}
    }
  });

  // Pre-login gate
  await page.goto(`${URL1}/?lang=en`);
  await page.locator("#login-username").waitFor();
  assert.equal(await page.locator("#workspace-grid").isHidden(), true);

  // Sign in as Human Owner
  await page.locator("#login-username").fill(OWNER.username);
  await page.locator("#login-password").fill(OWNER.password);
  await page.locator("#login-submit").click();
  await page.locator("#workspace-grid").waitFor({ state: "visible" });
  assert.ok(browserOwnerToken?.startsWith("wh_own_"));
  assert.equal(loginSetCookies.length, 0);

  // Step 1 & 2: Create Personal Workspace, Project, and Synthetic Task in Projects & Tasks tab
  await page.locator('#nav-tabs button[data-view="projects"]').click();
  const wsName = `Personal V01 Workspace ${Date.now()}`;
  await page.locator("#ws-name").fill(wsName);
  await page.locator("#ws-submit").click();
  await page.locator("#proj-feedback").getByText(`Workspace created: ${wsName}`).waitFor();

  await page.locator("#proj-company").selectOption({ label: wsName });
  await page.locator("#proj-name").fill("Research Synthesis Pilot");
  await page.locator("#proj-submit").click();
  await page.locator("#proj-feedback").getByText("Project created: Research Synthesis Pilot").waitFor();

  await page.locator("#task-company").selectOption({ label: wsName });
  const expectedProjLabel = `${wsName} / Research Synthesis Pilot`;
  const projOptVal = await page.locator("#task-project option").evaluateAll(
    (opts, targetLabel) => {
      const match = opts.find((o) => o.textContent.trim() === targetLabel);
      return match ? match.value : "";
    },
    expectedProjLabel
  );
  assert.ok(projOptVal, `Expected project option not found: ${expectedProjLabel}`);
  await page.locator("#task-project").selectOption(projOptVal);
  const taskTitle = "Synthesize Literature & Verify Active Reporting";
  await page.locator("#task-title").fill(taskTitle);
  await page.locator("#task-category").selectOption("research");
  await page.locator("#task-next-action").fill("Run Antigravity executor via workhub CLI");
  const [createIssueResp] = await Promise.all([
    page.waitForResponse((r) => r.url() === `${URL1}/v1/issues` && r.request().method() === "POST"),
    page.locator("#task-submit").click(),
  ]);
  const createdIssueJson = await createIssueResp.json();
  const createdTaskId = createdIssueJson.id;
  const createdTaskIdentifier = createdIssueJson.identifier;
  assert.ok(createdTaskId);
  await page.locator("#task-feedback").getByText(taskTitle).waitFor();
  assert.equal(await page.locator("#move-task-id").inputValue(), createdTaskId);

  // Step 3: Link multi-role participants (planner, observer, reviewer) & bind Antigravity executor + ai_reviewer sessions
  for (const [principal, role, tool] of [
    ["chatgpt-planner", "planner", "ChatGPT"],
    ["workbuddy-observer", "observer", "Workbuddy"],
    ["codex-astra-reviewer", "reviewer", "Codex-Astra"],
  ]) {
    await page.locator("#part-task-id").selectOption(createdTaskId);
    await page.locator("#part-principal").fill(principal);
    await page.locator("#part-role").selectOption(role);
    await page.locator("#part-tool").fill(tool);
    await page.locator("#part-submit").click();
    await page.locator("#part-feedback").getByText(`Linked ${principal} (${role})`).waitFor();
  }

  // Bind Antigravity executor session via UI & save scoped token to .token file
  await page.locator("#sess-task-id").selectOption(createdTaskId);
  await page.locator("#sess-tool").fill("antigravity");
  await page.locator("#sess-role").selectOption("executor");
  await page.locator("#sess-principal").fill("antigravity-e2e");
  await page.locator("#sess-agent").fill("antigravity-desktop");
  await page.locator("#sess-thread").fill("thread-e2e-ag-01");
  await page.locator("#sess-device").fill("win10-workstation");
  await page.locator("#sess-workdir").fill(TEST_DIR);
  await page.locator("#sess-url").fill("https://antigravity.local/threads/ag-01");
  await page.locator("#sess-deliverable").fill("deliverable-v1.md");
  await page.locator("#sess-submit").click();
  await page.locator("#sess-token-output pre.token-box").waitFor();
  const agTokenText = await page.locator("#sess-token-output pre.token-box").innerText();
  const agSessId = agTokenText.match(/WORKHUB_SESSION_ID=(\S+)/)[1];
  const agToken = agTokenText.match(/WORKHUB_TOKEN=(\S+)/)[1];
  const agTokFile = path.join(TEST_DIR, "ag-exec.token");
  writeFileSync(agTokFile, agToken, "utf8");

  // Bind Codex-Astra AI Reviewer session via UI & save scoped token to .token file
  await page.locator("#sess-task-id").selectOption(createdTaskId);
  await page.locator("#sess-tool").fill("codex-astra");
  await page.locator("#sess-role").selectOption("ai_reviewer");
  await page.locator("#sess-principal").fill("astra-e2e-rev");
  await page.locator("#sess-agent").fill("astra-reviewer");
  await page.locator("#sess-submit").click();
  await page.locator("#sess-token-output pre.token-box").waitFor();
  const revTokenText = await page.locator("#sess-token-output pre.token-box").innerText();
  const revSessId = revTokenText.match(/WORKHUB_SESSION_ID=(\S+)/)[1];
  const revToken = revTokenText.match(/WORKHUB_TOKEN=(\S+)/)[1];
  assert.notEqual(revSessId, agSessId);
  const revTokFile = path.join(TEST_DIR, "astra-rev.token");
  writeFileSync(revTokFile, revToken, "utf8");

  // Verify zero Owner secrets in external tokens
  assert.ok(agToken.startsWith("wh_ext_"));
  assert.ok(revToken.startsWith("wh_ext_"));
  assert.notEqual(agToken, browserOwnerToken);

  // Capture Projects & Tasks view screenshot after Workspace, Project, Task, 3 participants, and 2 sessions
  await page.screenshot({ path: path.join(SCREENSHOTS_DIR, "v01-projects-tasks.png"), fullPage: true });

  // Verify initial session statusSource provenance = manual_registration before CLI reporting
  const agentsBeforeRes = await fetch(`${URL1}/v1/agents`, { headers: { authorization: `Bearer ${browserOwnerToken}` } });
  assert.equal(agentsBeforeRes.status, 200);
  const agentsBeforeJson = await agentsBeforeRes.json();
  const agBefore = agentsBeforeJson.agents.find((s) => s.sessionId === agSessId);
  assert.equal(agBefore?.statusSource, "manual_registration");

  // Step 4: Real Antigravity CLI active reporting following skills/workhub-report/SKILL.md (--token-file)
  const CLI_MJS = path.join(WORKHUB_ROOT, "src", "cli.mjs");
  const sanitizeArgs = (cliArgs) => cliArgs.map((a) => String(a).replaceAll(TEST_DIR, "<E2E_TMP>"));
  const cliTranscript = [];
  const runCli = async (stepLabel, cliArgs) => {
    const { stdout } = await execFileAsync("cmd.exe", ["/c", WORKHUB_CMD, ...cliArgs], { encoding: "utf8" });
    const parsed = JSON.parse(stdout);
    cliTranscript.push({
      step: stepLabel,
      launcher: "bin/workhub.cmd",
      args: sanitizeArgs(cliArgs),
      exitCode: 0,
      eventId: parsed?.event?.eventId ?? null,
      serverSeq: parsed?.event?.serverSeq ?? null,
      eventType: parsed?.event?.eventType ?? null,
      sha256: parsed?.event?.artifactVersion?.sha256 ?? null,
    });
    return parsed;
  };
  const runNodeCli = async (stepLabel, cliArgs) => {
    const { stdout } = await execFileAsync(process.execPath, [CLI_MJS, ...cliArgs], { encoding: "utf8" });
    const parsed = JSON.parse(stdout);
    cliTranscript.push({
      step: stepLabel,
      launcher: "node src/cli.mjs",
      args: sanitizeArgs(cliArgs),
      exitCode: 0,
      eventId: parsed?.event?.eventId ?? null,
      serverSeq: parsed?.event?.serverSeq ?? null,
      eventType: parsed?.event?.eventType ?? null,
      sha256: parsed?.event?.artifactVersion?.sha256 ?? null,
    });
    return parsed;
  };

  const deliverablePath = path.join(TEST_DIR, "deliverable-v1.md");
  writeFileSync(deliverablePath, "# V0.1 Synthetic Literature Synthesis\nVerified active reporting artifact.\n", "utf8");
  const xssArtId = `art-v01-'"><img src=x onerror=window.__xss=1>`;
  const xssArtLabel = `<script>window.__xss=2</script> Literature Draft v1`;

  await runCli("1_started", ["report", "--url", URL1, "--session-id", agSessId, "--token-file", agTokFile, "--run-id", "run-ag-e2e", "--seq", "1", "--status", "started"]);
  await runNodeCli("2_publish_artifact", [
    "publish-artifact",
    "--url",
    URL1,
    "--session-id",
    agSessId,
    "--token-file",
    agTokFile,
    "--run-id",
    "run-ag-e2e",
    "--seq",
    "2",
    "--artifact-version",
    xssArtId,
    "--label",
    xssArtLabel,
    "--file",
    deliverablePath,
  ]);
  await runNodeCli("3_waiting_review", [
    "report",
    "--url",
    URL1,
    "--session-id",
    agSessId,
    "--token-file",
    agTokFile,
    "--run-id",
    "run-ag-e2e",
    "--seq",
    "3",
    "--status",
    "waiting_review",
    "--artifact-version",
    xssArtId,
    "--summary",
    "Draft ready for Owner inspection",
  ]);
  await runNodeCli("4_ai_review", [
    "ai-review",
    "--url",
    URL1,
    "--session-id",
    revSessId,
    "--token-file",
    revTokFile,
    "--run-id",
    "run-rev-e2e",
    "--artifact-version",
    xssArtId,
    "--recommendation",
    "go",
    "--summary",
    "Astra verified citations and formatting",
  ]);
  await runCli("5_completed", [
    "report",
    "--url",
    URL1,
    "--session-id",
    agSessId,
    "--token-file",
    agTokFile,
    "--run-id",
    "run-ag-e2e",
    "--seq",
    "4",
    "--status",
    "completed",
    "--summary",
    "Antigravity execution complete",
  ]);
  const ownerTokFile = path.join(TEST_DIR, "owner-session.token");
  writeFileSync(ownerTokFile, browserOwnerToken, "utf8");
  const cliStatus = await runCli("6_owner_status", ["status", "--url", URL1, "--owner-session-file", ownerTokFile]);
  assert.equal(cliStatus.ownerId, OWNER.ownerId);
  assert.equal(cliStatus.paperclipReachable, true);

  const agentsAfterRes = await fetch(`${URL1}/v1/agents`, { headers: { authorization: `Bearer ${browserOwnerToken}` } });
  assert.equal(agentsAfterRes.status, 200);
  const agentsAfterJson = await agentsAfterRes.json();
  const agAfter = agentsAfterJson.agents.find((s) => s.sessionId === agSessId);
  assert.equal(agAfter?.statusSource, "agent_reported");

  writeFileSync(
    REPORTING_OUT,
    JSON.stringify(
      {
        capturedAt: new Date().toISOString(),
        skillPath: "skills/workhub-report/SKILL.md",
        taskId: createdTaskId,
        taskIdentifier: createdTaskIdentifier,
        executorSessionId: agSessId,
        reviewerSessionId: revSessId,
        statusSourceTransition: {
          beforeCliReporting: agBefore?.statusSource,
          afterCliReporting: agAfter?.statusSource,
        },
        secretHandling: "tokens supplied exclusively via --token-file / --owner-session-file; zero plaintext tokens logged",
        steps: cliTranscript,
      },
      null,
      2
    )
  );

  // Step 5 & 6: Inspect Agents & Tools (statusSource=agent_reported) & Inbox UI (completion + pending approval + unread badge)
  await page.locator('#nav-tabs button[data-view="dashboard"]').click();
  await page.locator("#refresh-btn").click();
  await page.locator("#inbox-list").getByText(xssArtId).first().waitFor();

  // Check XSS safety & WebStorage/Cookie emptiness right after rendering untrusted payload
  const domSecurity = await page.evaluate(() => ({
    imgCount: document.querySelectorAll("img").length,
    xssVal: window.__xss ?? null,
    localStorageCount: window.localStorage.length,
    sessionStorageCount: window.sessionStorage.length,
    docCookie: document.cookie,
  }));
  assert.equal(domSecurity.imgCount, 0);
  assert.equal(domSecurity.xssVal, null);
  assert.equal(domSecurity.localStorageCount, 0);
  assert.equal(domSecurity.sessionStorageCount, 0);
  assert.equal(domSecurity.docCookie, "");

  // Capture Inbox view screenshot before approval + verify P2-A refresh & stale warning without clearing DOM
  await page.locator('#nav-tabs button[data-view="inbox"]').click();
  await page.locator("#full-inbox-wrap").getByText("run_completed").first().waitFor();
  await page.locator("#inbox-refresh-btn").waitFor();
  await page.screenshot({ path: path.join(SCREENSHOTS_DIR, "v01-inbox-approval.png"), fullPage: true });

  expectSimulatedError = true;
  await page.route("**/v1/inbox", (route) =>
    route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "simulated_inbox_503" }) })
  );
  await page.locator("#inbox-refresh-btn").click();
  await page.locator("#inbox-sync-status").getByText("Data may be stale").waitFor();
  assert.equal(await page.locator("#full-inbox-wrap").getByText("run_completed").first().isVisible(), true);
  await page.unroute("**/v1/inbox");
  expectSimulatedError = false;
  await page.locator("#inbox-refresh-btn").click();
  await page.locator("#inbox-sync-status").getByText("Synced").waitFor();

  // Capture Agents & Tools screenshot showing agent_reported provenance
  await page.locator('#nav-tabs button[data-view="agents"]').click();
  await page.locator("#agents-table-wrap").getByText("agent_reported").first().waitFor();
  await page.screenshot({ path: path.join(SCREENSHOTS_DIR, "v01-agents-tools.png"), fullPage: true });

  // Step 7 & 8: Back on Dashboard -> test P2-C failure draft preservation -> retry Handoff (P2-B) -> Accept & Approve closure (RC-02)
  await page.locator('#nav-tabs button[data-view="dashboard"]').click();
  await page.locator("#prog-summary").fill("Verified Antigravity synthesis and handing off final polish");
  await page.locator("#prog-note").fill("owner_v01c_e2e");

  expectSimulatedError = true;
  await page.route("**/v1/issues/*/human-events", (route) =>
    route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "simulated_save_503" }) })
  );
  await page.locator("#handoff-submit").click();
  await page.locator("#prog-feedback").getByText("Save failed (503)").waitFor();
  assert.equal(await page.locator("#prog-summary").inputValue(), "Verified Antigravity synthesis and handing off final polish");
  assert.equal(await page.locator("#prog-note").inputValue(), "owner_v01c_e2e");
  await page.unroute("**/v1/issues/*/human-events");
  expectSimulatedError = false;

  await page.locator("#handoff-submit").click();
  await page.locator("#issue-detail-body").getByText("human.task.handoff_recorded").waitFor();
  await page.locator("#issues-list").getByText("Handoff -> owner_v01c_e2e").first().waitFor();

  assert.equal(await page.locator("#inbox-list button.approve").first().innerText(), "Accept & Approve");
  await page.locator("#inbox-list button.approve").first().click();
  await page.locator("#issue-detail-body").getByText("human.review.recorded").waitFor();
  await page.locator("#issue-detail-body").getByText("human.approval.recorded").waitFor();
  assert.equal(await page.locator("#inbox-list").getByText(xssArtId).count(), 0);
  await page.screenshot({ path: path.join(SCREENSHOTS_DIR, "v01-dashboard.png"), fullPage: true });

  // Dual-UI Paperclip origin credential isolation verification in SAME browser context
  const cookiesPaperclip = await ctx.cookies(`${PAPERCLIP_URL}/`);
  assert.equal(cookiesPaperclip.some((c) => c.name === "workhub_owner_session" || c.value.includes("wh_own_")), false);
  const pcPage = await ctx.newPage();
  const pcLeaks = [];
  let pcReqs = 0;
  pcPage.on("request", (req) => {
    pcReqs += 1;
    const h = req.headers();
    if ((h.cookie || "").includes("wh_own_") || (h.authorization || "").includes("wh_own_") || req.url().includes(browserOwnerToken)) {
      pcLeaks.push(req.url());
    }
  });
  await pcPage.goto(PAPERCLIP_URL, { waitUntil: "domcontentloaded" });
  await pcPage.waitForTimeout(500);
  await pcPage.close();
  assert.ok(pcReqs >= 1);
  assert.equal(pcLeaks.length, 0);

  // Step 9: Download actual .json backup via Timeline & Backup tab + capture screenshot + test paired backup-all.ps1
  await page.locator('#nav-tabs button[data-view="timeline"]').click();
  await page.locator("#timeline-table-wrap").getByText("human.approval.recorded").first().waitFor();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator("#tl-download-backup-btn").click(),
  ]);
  const uiBackupFile = path.join(TEST_DIR, "ui-downloaded-backup.json");
  await download.saveAs(uiBackupFile);
  const downloadedBundle = JSON.parse(readFileSync(uiBackupFile, "utf8"));
  assert.equal(downloadedBundle.format, "aiworkhub.trace-bundle.v0.2.1-v0.1");
  await page.locator("#backup-result").getByText("Exported").waitFor();
  await page.screenshot({ path: path.join(SCREENSHOTS_DIR, "v01-timeline-backup.png"), fullPage: true });

  const pairedOutDir = path.join(TEST_DIR, "paired-backup");
  const ownerPwFile = path.join(TEST_DIR, "owner-pw.token");
  writeFileSync(ownerPwFile, OWNER.password, "utf8");
  const { stdout: bkAllOut } = await execFileAsync(
    "powershell",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      path.join(WORKHUB_ROOT, "scripts", "backup-all.ps1"),
      "-WorkHubUrl",
      URL1,
      "-Username",
      OWNER.username,
      "-PasswordFile",
      ownerPwFile,
      "-OutDir",
      pairedOutDir,
    ],
    { encoding: "utf8" }
  );
  const bkManifest = JSON.parse(bkAllOut);
  assert.equal(bkManifest.files.length, 3);
  const pgBackupFile = path.join(pairedOutDir, "paperclip-db.sql.gz");
  const { stdout: pgRestoreCheckOut } = await execFileAsync(
    "node",
    [path.join(WORKHUB_ROOT, "scripts", "backup-paperclip-pg.mjs"), "--restore-check", pgBackupFile],
    { encoding: "utf8" }
  );
  const pgRestoreCheck = JSON.parse(pgRestoreCheckOut);
  assert.equal(pgRestoreCheck.ok, true);

  // Step 10 & 11: Validate via restore-workhub.ps1, restore into clean EMPTY second WorkHub instance via UI, reauthorize session, continue progress & CLI reporting!
  const srv2 = createWorkHubServer({
    port: 3256,
    host: "127.0.0.1",
    dbPath: DB2,
    logPath: LOG2,
    paperclipUrl: PAPERCLIP_URL,
    bootstrapOwner: OWNER,
  });
  await srv2.start();
  const URL2 = "http://127.0.0.1:3256";
  let restoreScriptValidate = null;
  try {
    const { stdout: rsOut } = await execFileAsync(
      "powershell",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        path.join(WORKHUB_ROOT, "scripts", "restore-workhub.ps1"),
        "-BundlePath",
        path.join(pairedOutDir, "workhub-bundle.json"),
        "-WorkHubUrl",
        URL2,
        "-Username",
        OWNER.username,
        "-PasswordFile",
        ownerPwFile,
        "-ValidateOnly",
      ],
      { encoding: "utf8" }
    );
    const valLine = rsOut
      .split(/\r?\n/)
      .find((l) => l.startsWith("Preflight Validation: "));
    assert.ok(valLine, `Unexpected restore-workhub.ps1 output: ${rsOut}`);
    restoreScriptValidate = JSON.parse(valLine.slice("Preflight Validation: ".length));
    assert.equal(restoreScriptValidate.valid, true);
    const page2 = await ctx.newPage();
    page2.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(`page2: ${m.text()}`);
    });
    page2.on("pageerror", (e) => pageErrors.push(`page2: ${String(e)}`));
    await page2.goto(`${URL2}/?lang=en`);
    await page2.locator("#login-username").fill(OWNER.username);
    await page2.locator("#login-password").fill(OWNER.password);
    await page2.locator("#login-submit").click();
    await page2.locator("#workspace-grid").waitFor({ state: "visible" });

    await page2.locator('#nav-tabs button[data-view="timeline"]').click();
    await page2.locator("#restore-file-input").setInputFiles(uiBackupFile);
    await page2.locator("#restore-validate-btn").click();
    await page2.locator("#restore-result").getByText('"valid":true').waitFor();

    await page2.locator("#restore-apply-btn").click();
    await page2.locator("#restore-result").getByText('"restored":true').waitFor();

    // Reauthorize Antigravity session in Agents & Tools tab
    await page2.locator('#nav-tabs button[data-view="agents"]').click();
    await page2.locator("#agents-table-wrap tr", { hasText: agSessId }).locator("button.approve").click();
    await page2.locator("#agent-reauth-output pre.token-box").waitFor();
    const reauthText = await page2.locator("#agent-reauth-output pre.token-box").innerText();
    const newAgTok = reauthText.match(/WORKHUB_TOKEN=(\S+)/)[1];
    const newAgTokFile = path.join(TEST_DIR, "ag-reauth.token");
    writeFileSync(newAgTokFile, newAgTok, "utf8");

    // Continue post-restore Antigravity CLI event & Owner UI progress event
    await runCli("7_post_restore_started", [
      "report",
      "--url",
      URL2,
      "--session-id",
      agSessId,
      "--token-file",
      newAgTokFile,
      "--run-id",
      "run-ag-e2e-post-restore",
      "--seq",
      "1",
      "--status",
      "started",
    ]);
    await page2.locator('#nav-tabs button[data-view="dashboard"]').click();
    await page2.locator("#issues-list tr", { hasText: createdTaskIdentifier }).locator("button", { hasText: "Inspect" }).click();
    await page2.locator("#prog-summary").fill("Post-restore Owner follow-up verified");
    await page2.locator("#prog-submit").click();
    await page2.locator("#issue-detail-body").getByText("Post-restore Owner follow-up verified").waitFor();
    await page2.close();
  } finally {
    await srv2.close();
  }

  assert.equal(httpErrors.length, 0, `HTTP errors: ${JSON.stringify(httpErrors)}`);
  assert.equal(consoleErrors.length, 0, `Console errors: ${JSON.stringify(consoleErrors)}`);
  assert.equal(pageErrors.length, 0, `Page errors: ${JSON.stringify(pageErrors)}`);

  const companyInfo = downloadedBundle.taskMappings[0].company_id;
  const hb = await (await fetch(`${PAPERCLIP_URL}/api/companies/${companyInfo}/heartbeat-runs`)).json();
  assert.equal(hb.length, 0);

  const report = {
    verifiedAt: new Date().toISOString(),
    browser: browser.version(),
    paperclipHeartbeatRuns: hb.length,
    createdTaskId,
    agSessId,
    revSessId,
    exportedEventCount: downloadedBundle.manifest.eventCount,
    pairedBackupFiles: bkManifest.files,
    pgRestoreCheck,
    restoreScriptValidate,
    statusSourceTransition: {
      before: agBefore?.statusSource,
      after: agAfter?.statusSource,
    },
    activeReportingEvidence: path.relative(WORKHUB_ROOT, REPORTING_OUT),
    paperclipCredentialLeaks: pcLeaks.length,
    paperclipRequestsObserved: pcReqs,
    xssImgCount: domSecurity.imgCount,
    consoleErrorsCount: consoleErrors.length,
    pageErrorsCount: pageErrors.length,
    screenshots: [
      path.join(SCREENSHOTS_DIR, "v01-dashboard.png"),
      path.join(SCREENSHOTS_DIR, "v01-projects-tasks.png"),
      path.join(SCREENSHOTS_DIR, "v01-agents-tools.png"),
      path.join(SCREENSHOTS_DIR, "v01-inbox-approval.png"),
      path.join(SCREENSHOTS_DIR, "v01-timeline-backup.png"),
    ],
    pass: true,
  };
  writeFileSync(REPORT_OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (err) {
  console.error("E2E FAILURE HTTP ERRORS:", httpErrors);
  throw err;
} finally {
  if (browser) await browser.close();
  await srv1.close();
}
