import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import { createWorkHubServer } from "../src/server.mjs";
import {
  createTestWorkspace,
  ensureSyntheticPaperclipSeed,
  PAPERCLIP_URL,
  reqJson,
  WORKHUB_CMD,
  WORKHUB_ROOT,
} from "./test-helpers.mjs";

const execFileAsync = promisify(execFile);
const PAPERCLIP_SOURCE_DIR =
  process.env.PAPERCLIP_SOURCE_DIR ?? "D:\\Workspace\\AIWorkHub\\phase0\\evidence\\paperclip-source-v2026.1202.0";
const pgRequire = createRequire(path.join(PAPERCLIP_SOURCE_DIR, "packages", "db", "package.json"));
const postgres = pgRequire("postgres");

const TEST_DIR = createTestWorkspace("rc2-suite-");
const EVIDENCE_DIR = process.env.WORKHUB_RC2_EVIDENCE_DIR
  ? path.resolve(process.env.WORKHUB_RC2_EVIDENCE_DIR)
  : path.join(WORKHUB_ROOT, "docs", "evidence");
mkdirSync(EVIDENCE_DIR, { recursive: true });
const REPORT_OUT = path.join(EVIDENCE_DIR, "rc2-remediation-report.json");

const OWNER = {
  ownerId: "owner_rc2_suite",
  username: "rc2owner",
  displayName: "RC2 Suite Owner",
  password: "rc2-synthetic-owner-pass-2026",
  paperclipUserRef: "local-board",
};

const WIN_PS51 = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;

async function runPs(psExe, args, extraEnv = {}) {
  return execFileAsync(psExe, ["-NoProfile", "-ExecutionPolicy", "Bypass", ...args], {
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
  });
}

async function loginOwner(baseUrl, owner = OWNER) {
  const res = await reqJson(baseUrl, "POST", "/v1/owner/login", {
    body: { username: owner.username, password: owner.password },
  });
  assert.equal(res.status, 200, `Login failed: ${JSON.stringify(res.json)}`);
  return res.json.sessionToken;
}

const seed = await ensureSyntheticPaperclipSeed(PAPERCLIP_URL);
const createdDrDbs = [];
const evidence = { verifiedAt: new Date().toISOString(), paperclipUrl: PAPERCLIP_URL, checks: {} };

try {
  // =========================================================================
  // CHECK 1: RC-04 Idempotent Restore & Cache Metadata Separation
  // =========================================================================
  {
    const db1 = path.join(TEST_DIR, "rc04-1.sqlite");
    const db2 = path.join(TEST_DIR, "rc04-2.sqlite");
    const db3 = path.join(TEST_DIR, "rc04-3.sqlite");
    const srv1 = createWorkHubServer({ port: 3261, dbPath: db1, logPath: path.join(TEST_DIR, "rc04-1.log"), paperclipUrl: PAPERCLIP_URL, bootstrapOwner: OWNER });
    const srv2 = createWorkHubServer({ port: 3262, dbPath: db2, logPath: path.join(TEST_DIR, "rc04-2.log"), paperclipUrl: PAPERCLIP_URL, bootstrapOwner: OWNER });
    const srv3 = createWorkHubServer({ port: 3263, dbPath: db3, logPath: path.join(TEST_DIR, "rc04-3.log"), paperclipUrl: PAPERCLIP_URL, bootstrapOwner: OWNER });
    await srv1.start();
    await srv2.start();
    await srv3.start();

    try {
      const tok1 = await loginOwner("http://127.0.0.1:3261");
      const h1 = { authorization: `Bearer ${tok1}` };
      const reg = await reqJson("http://127.0.0.1:3261", "POST", "/v1/sessions", {
        headers: h1,
        body: { issueId: seed.issueId, toolId: "codex-cli", role: "executor", principalId: "rc04-codex", agentId: "codex-rc04" },
      });
      assert.equal(reg.status, 201);
      const { sessionId } = reg.json.session;
      const extH = { authorization: `Bearer ${reg.json.token}` };

      await reqJson("http://127.0.0.1:3261", "POST", `/v1/sessions/${sessionId}/events`, {
        headers: extH,
        body: { eventId: "rc04_evt_1", runId: "rc04_run", producerSeq: 1, occurredAt: new Date().toISOString(), eventType: "external.run.started", payload: { runState: "running" } },
      });
      const exp1 = await reqJson("http://127.0.0.1:3261", "GET", "/v1/traces/export", { headers: h1 });
      assert.equal(exp1.status, 200);
      const bundleA = exp1.json;

      const tok2 = await loginOwner("http://127.0.0.1:3262");
      const h2 = { authorization: `Bearer ${tok2}` };
      const firstApply = await reqJson("http://127.0.0.1:3262", "POST", "/v1/traces/restore/apply", { headers: h2, body: bundleA });
      assert.equal(firstApply.status, 200);
      assert.equal(firstApply.json.insertedEvents, bundleA.manifest.eventCount);

      const immediateRetry = await reqJson("http://127.0.0.1:3262", "POST", "/v1/traces/restore/apply", { headers: h2, body: bundleA });
      assert.equal(immediateRetry.status, 200);
      assert.equal(immediateRetry.json.insertedEvents, 0);

      // Browse detail + workbench (changes fetched_at and snapshotAt only)
      await new Promise((r) => setTimeout(r, 25));
      const detail = await reqJson("http://127.0.0.1:3262", "GET", `/v1/issues/${seed.issueId}/external-runs`, { headers: h2 });
      assert.equal(detail.status, 200);
      const wb = await reqJson("http://127.0.0.1:3262", "GET", "/v1/workbench", { headers: h2 });
      assert.equal(wb.status, 200);

      // Re-validate and re-apply same bundleA after browsing -> MUST succeed idempotently!
      const afterBrowseVal = await reqJson("http://127.0.0.1:3262", "POST", "/v1/traces/restore/validate", { headers: h2, body: bundleA });
      assert.equal(afterBrowseVal.status, 200);
      assert.equal(afterBrowseVal.json.valid, true);
      const afterBrowseApply = await reqJson("http://127.0.0.1:3262", "POST", "/v1/traces/restore/apply", { headers: h2, body: bundleA });
      assert.equal(afterBrowseApply.status, 200);
      assert.equal(afterBrowseApply.json.insertedEvents, 0);

      // Introduce REAL business change in Paperclip title + refresh detail -> old bundleA MUST be rejected 409!
      const patchRes = await reqJson(PAPERCLIP_URL, "PATCH", `/api/issues/${seed.issueId}`, {
        body: { title: `${seed.issueTitle} [Mutated Business Fact]` },
      });
      assert.equal(patchRes.status, 200);
      await reqJson("http://127.0.0.1:3262", "GET", `/v1/issues/${seed.issueId}/external-runs`, { headers: h2 });
      const mutatedVal = await reqJson("http://127.0.0.1:3262", "POST", "/v1/traces/restore/validate", { headers: h2, body: bundleA });
      assert.equal(mutatedVal.status, 409);
      const mutatedApply = await reqJson("http://127.0.0.1:3262", "POST", "/v1/traces/restore/apply", { headers: h2, body: bundleA });
      assert.equal(mutatedApply.status, 409);

      // Company-scoped bundle & cross-company rejection still enforced
      const scopedVal = await reqJson("http://127.0.0.1:3263", "POST", "/v1/traces/restore/validate", {
        headers: { authorization: `Bearer ${await loginOwner("http://127.0.0.1:3263")}` },
        body: { ...bundleA, companyId: seed.companyId },
      });
      assert.equal(scopedVal.status, 400);

      // Reauthorize on DB2, continue, re-export, and restore into empty DB3
      const reauth = await reqJson("http://127.0.0.1:3262", "POST", `/v1/sessions/${sessionId}/reauthorize`, { headers: h2, body: {} });
      assert.equal(reauth.status, 200);
      const cont = await reqJson("http://127.0.0.1:3262", "POST", `/v1/sessions/${sessionId}/events`, {
        headers: { authorization: `Bearer ${reauth.json.token}` },
        body: { eventId: "rc04_evt_2", runId: "rc04_run", producerSeq: 2, occurredAt: new Date().toISOString(), eventType: "external.run.status_reported", payload: { runState: "completed_reported" } },
      });
      assert.equal(cont.status, 200);
      const exp2 = await reqJson("http://127.0.0.1:3262", "GET", "/v1/traces/export", { headers: h2 });
      assert.equal(exp2.status, 200);
      const tok3 = await loginOwner("http://127.0.0.1:3263");
      const restore3 = await reqJson("http://127.0.0.1:3263", "POST", "/v1/traces/restore/apply", {
        headers: { authorization: `Bearer ${tok3}` },
        body: exp2.json,
      });
      assert.equal(restore3.status, 200);
      assert.equal(restore3.json.insertedEvents, 2);

      evidence.checks.rc04 = { pass: true, firstApply: firstApply.json.insertedEvents, afterBrowseApply: afterBrowseApply.json.insertedEvents, mutatedStatus: mutatedVal.status, db3Restored: restore3.json.insertedEvents };
      console.log("PASS [RC-04-Idempotent-Restore-After-Browse-And-Real-Diff-Reject]");
    } finally {
      await srv1.close();
      await srv2.close();
      await srv3.close();
    }
  }

  // =========================================================================
  // CHECK 2: RC-02 Inbox Review & Approval Closure + P2-D ToolVersion + P2-B Handoff
  // =========================================================================
  {
    const dbPath = path.join(TEST_DIR, "rc02.sqlite");
    let srv = createWorkHubServer({ port: 3264, dbPath, logPath: path.join(TEST_DIR, "rc02.log"), paperclipUrl: PAPERCLIP_URL, bootstrapOwner: OWNER });
    await srv.start();
    const URL_RC02 = "http://127.0.0.1:3264";
    try {
      let tok = await loginOwner(URL_RC02);
      let h = { authorization: `Bearer ${tok}` };

      const reg = await reqJson(URL_RC02, "POST", "/v1/sessions", {
        headers: h,
        body: { issueId: seed.issueId, toolId: "codex-cli", role: "executor", principalId: "rc02-codex", agentId: "codex-rc02" },
      });
      assert.equal(reg.status, 201);
      const extH = { authorization: `Bearer ${reg.json.token}` };
      const sid = reg.json.session.sessionId;

      // P2-D: without sourceMetadata -> unknown / unknown
      const evStart = await reqJson(URL_RC02, "POST", `/v1/sessions/${sid}/events`, {
        headers: extH,
        body: { eventId: "rc02_s1", runId: "rc02_r1", producerSeq: 1, occurredAt: new Date().toISOString(), eventType: "external.run.started", payload: { runState: "running" } },
      });
      assert.equal(evStart.status, 200);
      assert.equal(evStart.json.event.source.toolVersion, "unknown");
      assert.equal(evStart.json.event.source.toolVersionBasis, "unknown");

      // P2-D: with explicit sourceMetadata -> agent_reported real version
      const evPubV1 = await reqJson(URL_RC02, "POST", `/v1/sessions/${sid}/events`, {
        headers: extH,
        body: {
          eventId: "rc02_p1",
          runId: "rc02_r1",
          producerSeq: 2,
          occurredAt: new Date().toISOString(),
          eventType: "external.artifact.published",
          sourceMetadata: { toolVersion: "codex-cli/0.9.2", modelId: "gpt-5", modelVersion: "2026-12" },
          artifactMetadata: { artifactVersionId: "rc02-art-v1", label: "RC02 Draft v1" },
          payload: { artifactVersionId: "rc02-art-v1" },
        },
      });
      assert.equal(evPubV1.status, 200);
      assert.equal(evPubV1.json.event.source.toolVersion, "codex-cli/0.9.2");
      assert.equal(evPubV1.json.event.source.toolVersionBasis, "agent_reported");

      await reqJson(URL_RC02, "POST", `/v1/sessions/${sid}/events`, {
        headers: extH,
        body: { eventId: "rc02_rreq1", runId: "rc02_r1", producerSeq: 3, occurredAt: new Date().toISOString(), eventType: "external.review.requested", payload: { artifactVersionId: "rc02-art-v1", summary: "Please review v1" } },
      });

      // Plain approve ONLY -> humanReviewState remains 'requested'; Inbox keeps v1 with accept_review/request_changes only!
      const appOnly = await reqJson(URL_RC02, "POST", "/v1/artifact-versions/rc02-art-v1/approvals", {
        headers: h,
        body: { eventId: "rc02_app1", occurredAt: new Date().toISOString(), decision: "approved", explicitConfirmation: true, comment: "Plain approve" },
      });
      assert.equal(appOnly.status, 201);

      let inbox = (await reqJson(URL_RC02, "GET", "/v1/inbox", { headers: h })).json;
      let v1Item = inbox.items.find((i) => i.artifact_version_id === "rc02-art-v1");
      assert.ok(v1Item);
      assert.equal(v1Item.human_review_state, "requested");
      assert.equal(v1Item.approval_state, "approved");
      assert.deepEqual(v1Item.pendingActions, ["accept_review", "request_changes"]);

      // Mark Read keeps item in pending Inbox (read state is informational only!)
      const mr = await reqJson(URL_RC02, "POST", `/v1/inbox/${encodeURIComponent(v1Item.itemKey)}/read`, { headers: h, body: {} });
      assert.equal(mr.status, 200);
      inbox = (await reqJson(URL_RC02, "GET", "/v1/inbox", { headers: h })).json;
      v1Item = inbox.items.find((i) => i.artifact_version_id === "rc02-art-v1");
      assert.ok(v1Item?.readAt);
      assert.deepEqual(v1Item.pendingActions, ["accept_review", "request_changes"]);

      // Independent Accept Review -> now both accepted + approved -> exits pending Inbox!
      const revAcc = await reqJson(URL_RC02, "POST", "/v1/artifact-versions/rc02-art-v1/reviews", {
        headers: h,
        body: { eventId: "rc02_rev1", occurredAt: new Date().toISOString(), decision: "accepted", comment: "Review OK" },
      });
      assert.equal(revAcc.status, 201);
      inbox = (await reqJson(URL_RC02, "GET", "/v1/inbox", { headers: h })).json;
      assert.equal(inbox.items.some((i) => i.artifact_version_id === "rc02-art-v1"), false);

      // Publish v2 -> request review -> Request Changes -> exits active queue awaiting v3
      await reqJson(URL_RC02, "POST", `/v1/sessions/${sid}/events`, {
        headers: extH,
        body: { eventId: "rc02_p2", runId: "rc02_r1", producerSeq: 4, occurredAt: new Date().toISOString(), eventType: "external.artifact.published", artifactMetadata: { artifactVersionId: "rc02-art-v2", label: "RC02 Draft v2" }, payload: { artifactVersionId: "rc02-art-v2" } },
      });
      await reqJson(URL_RC02, "POST", `/v1/sessions/${sid}/events`, {
        headers: extH,
        body: { eventId: "rc02_rreq2", runId: "rc02_r1", producerSeq: 5, occurredAt: new Date().toISOString(), eventType: "external.review.requested", payload: { artifactVersionId: "rc02-art-v2" } },
      });
      await reqJson(URL_RC02, "POST", "/v1/artifact-versions/rc02-art-v2/reviews", {
        headers: h,
        body: { eventId: "rc02_chg2", occurredAt: new Date().toISOString(), decision: "changes_requested", comment: "Fix section 2" },
      });
      inbox = (await reqJson(URL_RC02, "GET", "/v1/inbox", { headers: h })).json;
      assert.equal(inbox.items.some((i) => i.artifact_version_id === "rc02-art-v2"), false);

      // Publish v3 -> request review -> test atomic review-and-approve conflict rollback then success
      await reqJson(URL_RC02, "POST", `/v1/sessions/${sid}/events`, {
        headers: extH,
        body: { eventId: "rc02_p3", runId: "rc02_r1", producerSeq: 6, occurredAt: new Date().toISOString(), eventType: "external.artifact.published", artifactMetadata: { artifactVersionId: "rc02-art-v3", label: "RC02 Draft v3" }, payload: { artifactVersionId: "rc02-art-v3" } },
      });
      await reqJson(URL_RC02, "POST", `/v1/sessions/${sid}/events`, {
        headers: extH,
        body: { eventId: "rc02_rreq3", runId: "rc02_r1", producerSeq: 7, occurredAt: new Date().toISOString(), eventType: "external.review.requested", payload: { artifactVersionId: "rc02-art-v3" } },
      });
      const conflictBoth = await reqJson(URL_RC02, "POST", "/v1/artifact-versions/rc02-art-v3/review-and-approve", {
        headers: h,
        body: { reviewEventId: "rc02_both_rev3", approvalEventId: "rc02_app1", occurredAt: new Date().toISOString(), explicitConfirmation: true },
      });
      assert.equal(conflictBoth.status, 409);

      const okBoth = await reqJson(URL_RC02, "POST", "/v1/artifact-versions/rc02-art-v3/review-and-approve", {
        headers: h,
        body: { reviewEventId: "rc02_both_rev3", approvalEventId: "rc02_both_app3", occurredAt: new Date().toISOString(), reviewComment: "Combined rev", approvalComment: "Combined app", explicitConfirmation: true },
      });
      assert.equal(okBoth.status, 201);
      assert.equal(okBoth.json.reviewEvent.eventType, "human.review.recorded");
      assert.equal(okBoth.json.approvalEvent.eventType, "human.approval.recorded");
      inbox = (await reqJson(URL_RC02, "GET", "/v1/inbox", { headers: h })).json;
      assert.equal(inbox.items.some((i) => i.artifact_version_id === "rc02-art-v3"), false);

      // P2-B: Record handoff -> verify distinct paperclipAssignee vs currentRunner vs latestHandoff vs nextResponsible
      const ho = await reqJson(URL_RC02, "POST", `/v1/issues/${seed.issueId}/human-events`, {
        headers: h,
        body: {
          eventId: "rc02_handoff_1",
          occurredAt: new Date().toISOString(),
          eventType: "human.task.handoff_recorded",
          payload: { fromParticipant: OWNER.ownerId, toParticipant: "observer-demo", summary: "Handed off for final check" },
        },
      });
      assert.equal(ho.status, 201);
      const wbRc02 = (await reqJson(URL_RC02, "GET", "/v1/workbench", { headers: h })).json;
      const taskRow = wbRc02.tasks.find((t) => t.id === seed.issueId);
      assert.equal(taskRow.paperclipAssignee, "local-board");
      assert.ok(taskRow.currentRunner.includes("rc02-codex"));
      assert.equal(taskRow.latestHandoff.toParticipant, "observer-demo");
      assert.equal(taskRow.nextResponsible, "observer-demo");

      // Survives server restart with zero regression!
      await srv.close();
      srv = createWorkHubServer({ port: 3264, dbPath, logPath: path.join(TEST_DIR, "rc02.log"), paperclipUrl: PAPERCLIP_URL, bootstrapOwner: OWNER });
      await srv.start();
      tok = await loginOwner(URL_RC02);
      h = { authorization: `Bearer ${tok}` };
      const inboxRestart = (await reqJson(URL_RC02, "GET", "/v1/inbox", { headers: h })).json;
      assert.equal(inboxRestart.items.length, 0);

      evidence.checks.rc02_p2b_p2d = { pass: true, v1StatesAfterPlainApprove: "requested+approved", combinedRollbackStatus: 409, combinedStatus: 201, postRestartPendingItems: inboxRestart.items.length, handoffNextResponsible: taskRow.nextResponsible };
      console.log("PASS [RC-02-Inbox-Closure-And-P2B-P2D]");
    } finally {
      await srv.close();
    }
  }

  // =========================================================================
  // CHECK 3: P2-E + RC-01 Paired Backup, Persistent PG Restore (2 Gens), Chinese UTF-8 via PS 5.1
  // =========================================================================
  {
    const ps51Check = await runPs(WIN_PS51, ["-Command", "$PSVersionTable.PSVersion.ToString()"]);
    const pwFile = path.join(TEST_DIR, "rc01-owner-pw.token");
    writeFileSync(pwFile, OWNER.password, "utf8");

    const dbGen0 = path.join(TEST_DIR, "rc01-gen0.sqlite");
    const srv0 = createWorkHubServer({ port: 3265, dbPath: dbGen0, logPath: path.join(TEST_DIR, "rc01-gen0.log"), paperclipUrl: PAPERCLIP_URL, bootstrapOwner: OWNER });
    await srv0.start();

    let gen1BackupDir = path.join(TEST_DIR, "pair-gen1");
    let gen2BackupDir = path.join(TEST_DIR, "pair-gen2");
    const dr1TargetDb = `rc2_dr_gen1_${Date.now()}`;
    const dr2TargetDb = `rc2_dr_gen2_${Date.now()}`;
    createdDrDbs.push(dr1TargetDb, dr2TargetDb);
    const dr1Dir = path.join(TEST_DIR, "dr-gen1");
    const dr2Dir = path.join(TEST_DIR, "dr-gen2");

    let dr1WhPid = null;
    let dr2WhPid = null;
    let bk1 = null;
    try {
      const tok0 = await loginOwner("http://127.0.0.1:3265");
      const h0 = { authorization: `Bearer ${tok0}` };
      const zhIssueRes = await reqJson("http://127.0.0.1:3265", "POST", "/v1/issues", {
        headers: h0,
        body: {
          companyId: seed.companyId,
          projectId: seed.projectId,
          title: "中文验收任务：配对备份与持久恢复闭环",
          category: "research",
          nextAction: "由协同工具汇报后完成审批",
          status: "in_progress",
        },
      });
      assert.equal(zhIssueRes.status, 201);
      const zhIssueId = zhIssueRes.json.id;

      const reg0 = await reqJson("http://127.0.0.1:3265", "POST", "/v1/sessions", {
        headers: h0,
        body: { issueId: zhIssueId, toolId: "codex-cli", role: "executor", principalId: "zh-codex", agentId: "codex-zh" },
      });
      assert.equal(reg0.status, 201);
      const zhSessId = reg0.json.session.sessionId;
      const zhExtH = { authorization: `Bearer ${reg0.json.token}` };

      await reqJson("http://127.0.0.1:3265", "POST", `/v1/sessions/${zhSessId}/events`, {
        headers: zhExtH,
        body: { eventId: "zh_evt_1", runId: "zh_run_1", producerSeq: 1, occurredAt: new Date().toISOString(), eventType: "external.run.started", payload: { runState: "running" } },
      });
      await reqJson("http://127.0.0.1:3265", "POST", `/v1/sessions/${zhSessId}/events`, {
        headers: zhExtH,
        body: {
          eventId: "zh_evt_2",
          runId: "zh_run_1",
          producerSeq: 2,
          occurredAt: new Date().toISOString(),
          eventType: "external.artifact.published",
          artifactMetadata: { artifactVersionId: "zh-art-v1", label: "中文综述交付稿 v1" },
          payload: { artifactVersionId: "zh-art-v1" },
        },
      });
      await reqJson("http://127.0.0.1:3265", "POST", `/v1/sessions/${zhSessId}/events`, {
        headers: zhExtH,
        body: {
          eventId: "zh_evt_3",
          runId: "zh_run_1",
          producerSeq: 3,
          occurredAt: new Date().toISOString(),
          eventType: "external.review.requested",
          payload: { artifactVersionId: "zh-art-v1", summary: "中文摘要：请审阅并批准" },
        },
      });
      await reqJson("http://127.0.0.1:3265", "POST", "/v1/artifact-versions/zh-art-v1/review-and-approve", {
        headers: h0,
        body: {
          reviewEventId: "zh_rev_1",
          approvalEventId: "zh_app_1",
          occurredAt: new Date().toISOString(),
          reviewComment: "中文审阅意见：逻辑完整",
          approvalComment: "中文批准结论：同意归档",
          explicitConfirmation: true,
        },
      });

      // Run official backup-all.ps1 under Windows PowerShell 5.1! (P2-E + RC-01)
      const { stdout: bk1Out } = await runPs(WIN_PS51, [
        "-File",
        path.join(WORKHUB_ROOT, "scripts", "backup-all.ps1"),
        "-WorkHubUrl",
        "http://127.0.0.1:3265",
        "-PaperclipUrl",
        PAPERCLIP_URL,
        "-Username",
        OWNER.username,
        "-PasswordFile",
        pwFile,
        "-OutDir",
        gen1BackupDir,
      ]);
      bk1 = JSON.parse(bk1Out);
      assert.ok(["v0.1-rc2", "v0.1-rc3"].includes(bk1.manifestVersion));
      assert.equal(bk1.bundleEvents, 5);
    } finally {
      await srv0.close();
    }

    // Negative checks on restore-paired.ps1: tampered manifest, reserved DB 'paperclip', existing non-empty dir
    const tamperedDir = path.join(TEST_DIR, "pair-tampered");
    mkdirSync(tamperedDir, { recursive: true });
    for (const f of ["workhub-bundle.json", "workhub-snapshot.sqlite", "paperclip-db.sql.gz", "backup-manifest.sha256.json"]) {
      writeFileSync(path.join(tamperedDir, f), readFileSync(path.join(gen1BackupDir, f)));
    }
    const tmJson = JSON.parse(readFileSync(path.join(tamperedDir, "backup-manifest.sha256.json"), "utf8"));
    tmJson.files[0].sha256 = "0".repeat(64);
    writeFileSync(path.join(tamperedDir, "backup-manifest.sha256.json"), JSON.stringify(tmJson, null, 2), "utf8");
    await assert.rejects(
      runPs(WIN_PS51, [
        "-File",
        path.join(WORKHUB_ROOT, "scripts", "restore-paired.ps1"),
        "-BackupDir",
        tamperedDir,
        "-TargetDb",
        `rc2_neg_tamper_${Date.now()}`,
        "-TargetDataDir",
        path.join(TEST_DIR, "neg-tamper-dir"),
        "-Username",
        OWNER.username,
        "-PasswordFile",
        pwFile,
      ])
    );

    await assert.rejects(
      runPs(WIN_PS51, [
        "-File",
        path.join(WORKHUB_ROOT, "scripts", "restore-paired.ps1"),
        "-BackupDir",
        gen1BackupDir,
        "-TargetDb",
        "paperclip",
        "-TargetDataDir",
        path.join(TEST_DIR, "neg-dir"),
        "-Username",
        OWNER.username,
        "-PasswordFile",
        pwFile,
      ])
    );

    const negNonEmpty = path.join(TEST_DIR, "neg-nonempty");
    mkdirSync(negNonEmpty, { recursive: true });
    writeFileSync(path.join(negNonEmpty, "keep.txt"), "do not overwrite", "utf8");
    await assert.rejects(
      runPs(WIN_PS51, [
        "-File",
        path.join(WORKHUB_ROOT, "scripts", "restore-paired.ps1"),
        "-BackupDir",
        gen1BackupDir,
        "-TargetDb",
        `rc2_neg_${Date.now()}`,
        "-TargetDataDir",
        negNonEmpty,
        "-Username",
        OWNER.username,
        "-PasswordFile",
        pwFile,
      ])
    );

    // Gen 1 Official Paired DR via scripts/restore-paired.ps1 in Windows PowerShell 5.1!
    const { stdout: dr1Out } = await runPs(WIN_PS51, [
      "-File",
      path.join(WORKHUB_ROOT, "scripts", "restore-paired.ps1"),
      "-BackupDir",
      gen1BackupDir,
      "-TargetDb",
      dr1TargetDb,
      "-TargetDataDir",
      dr1Dir,
      "-InstanceId",
      "rc2-dr1",
      "-PaperclipPort",
      "3114",
      "-WorkHubPort",
      "3234",
      "-PgPort",
      "54329",
      "-Username",
      OWNER.username,
      "-PasswordFile",
      pwFile,
    ]);
    const dr1 = JSON.parse(dr1Out);
    dr1WhPid = true;
    assert.equal(dr1.ok, true);
    assert.equal(dr1.association.heartbeatRunsForBundleCompanies, 0);
    assert.equal(dr1.needsReauthorizationSessions.length, 1);

    // Reauthorize session on DR1, check Chinese strings survived PS5.1 UTF-8 restore, continue CLI event, then Gen-2 backup & Gen-2 DR!
    const tokDr1 = await loginOwner("http://127.0.0.1:3234");
    const hDr1 = { authorization: `Bearer ${tokDr1}` };
    const wbDr1 = (await reqJson("http://127.0.0.1:3234", "GET", "/v1/workbench", { headers: hDr1 })).json;
    const zhTaskDr1 = wbDr1.tasks.find((t) => t.title === "中文验收任务：配对备份与持久恢复闭环");
    assert.ok(zhTaskDr1, "Chinese task title preserved across PG + PS 5.1 WorkHub restore");

    const sidDr1 = dr1.needsReauthorizationSessions[0];
    const reauthDr1 = await reqJson("http://127.0.0.1:3234", "POST", `/v1/sessions/${sidDr1}/reauthorize`, { headers: hDr1, body: {} });
    assert.equal(reauthDr1.status, 200);
    const contDr1 = await reqJson("http://127.0.0.1:3234", "POST", `/v1/sessions/${sidDr1}/events`, {
      headers: { authorization: `Bearer ${reauthDr1.json.token}` },
      body: { eventId: "zh_evt_4_post_dr", runId: "zh_run_2", producerSeq: 1, occurredAt: new Date().toISOString(), eventType: "external.run.started", payload: { runState: "running" } },
    });
    assert.equal(contDr1.status, 200);

    // Second-generation paired backup pointing to dr1TargetDb!
    const { stdout: bk2Out } = await runPs(WIN_PS51, [
      "-File",
      path.join(WORKHUB_ROOT, "scripts", "backup-all.ps1"),
      "-WorkHubUrl",
      "http://127.0.0.1:3234",
      "-PaperclipUrl",
      "http://127.0.0.1:3114",
      "-PgPort",
      "54329",
      "-TargetDb",
      dr1TargetDb,
      "-Username",
      OWNER.username,
      "-PasswordFile",
      pwFile,
      "-OutDir",
      gen2BackupDir,
    ]);
    const bk2 = JSON.parse(bk2Out);
    assert.equal(bk2.bundleEvents, 6);

    // Stop DR1 cleanly before launching DR2
    await runPs(WIN_PS51, [
      "-File",
      path.join(WORKHUB_ROOT, "scripts", "stop-workhub.ps1"),
      "-InstanceId",
      "rc2-dr1",
      "-PaperclipPort",
      "3114",
      "-WorkHubPort",
      "3234",
      "-PgPort",
      "54329",
      "-DbPath",
      path.join(dr1Dir, "workhub.sqlite"),
      "-PaperclipDataDir",
      path.join(dr1Dir, "paperclip-home"),
    ]);
    dr1WhPid = null;

    // Gen 2 DR
    const { stdout: dr2Out } = await runPs(WIN_PS51, [
      "-File",
      path.join(WORKHUB_ROOT, "scripts", "restore-paired.ps1"),
      "-BackupDir",
      gen2BackupDir,
      "-TargetDb",
      dr2TargetDb,
      "-TargetDataDir",
      dr2Dir,
      "-InstanceId",
      "rc2-dr2",
      "-PaperclipPort",
      "3115",
      "-WorkHubPort",
      "3235",
      "-PgPort",
      "54329",
      "-Username",
      OWNER.username,
      "-PasswordFile",
      pwFile,
    ]);
    const dr2 = JSON.parse(dr2Out);
    dr2WhPid = true;
    assert.equal(dr2.ok, true);
    assert.equal(dr2.association.heartbeatRunsForBundleCompanies, 0);

    const tokDr2 = await loginOwner("http://127.0.0.1:3235");
    const expDr2 = (await reqJson("http://127.0.0.1:3235", "GET", "/v1/traces/export", { headers: { authorization: `Bearer ${tokDr2}` } })).json;
    assert.equal(expDr2.manifest.eventCount, 6);
    assert.ok(expDr2.traceJsonl.includes("中文审阅意见：逻辑完整"));

    await runPs(WIN_PS51, [
      "-File",
      path.join(WORKHUB_ROOT, "scripts", "stop-workhub.ps1"),
      "-InstanceId",
      "rc2-dr2",
      "-PaperclipPort",
      "3115",
      "-WorkHubPort",
      "3235",
      "-PgPort",
      "54329",
      "-DbPath",
      path.join(dr2Dir, "workhub.sqlite"),
      "-PaperclipDataDir",
      path.join(dr2Dir, "paperclip-home"),
    ]);
    dr2WhPid = null;

    evidence.checks.rc01_p2e = {
      pass: true,
      ps51Version: ps51Check.stdout.trim(),
      gen1Events: bk1.bundleEvents,
      gen2Events: bk2.bundleEvents,
      dr1TargetDb,
      dr2TargetDb,
      dr1Associations: dr1.association,
      dr2Associations: dr2.association,
    };
    console.log("PASS [RC-01-Paired-Persistent-DR-And-P2E-PS51-Chinese-UTF8]");
  }

  // =========================================================================
  // CHECK 4: RC-03 Safe Scoped Start / Stop / Orphan Crash Cleanup / Unowned Refusal
  // =========================================================================
  {
    const rc03Dir = path.join(TEST_DIR, "rc03-ops");
    const rc03Db = path.join(rc03Dir, "workhub.sqlite");
    const rc03PcHome = path.join(rc03Dir, "paperclip-home");
    const pwFile = path.join(TEST_DIR, "rc03-pw.token");
    writeFileSync(pwFile, OWNER.password, "utf8");
    mkdirSync(rc03Dir, { recursive: true });

    // Start an UNRELATED synthetic process that MUST remain alive across all start/stop/crash operations
    const unrelatedChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: false });
    const unrelatedPid = unrelatedChild.pid;

    const isAlive = (pidVal) => {
      try {
        process.kill(pidVal, 0);
        return true;
      } catch {
        return false;
      }
    };

    let unownedServer = null;
    try {
      await execFileAsync("node", [
        path.join(WORKHUB_ROOT, "scripts", "init-owner.mjs"),
        "--username",
        OWNER.username,
        "--password-file",
        pwFile,
        "--db",
        rc03Db,
      ]);

      // Start #1 (Paperclip auto-selects next free PG port and records it in paperclip-instance.json)
      await runPs(
        WIN_PS51,
        [
          "-File",
          path.join(WORKHUB_ROOT, "scripts", "start-workhub.ps1"),
          "-InstanceId",
          "rc2-ops",
          "-PaperclipPort",
          "3116",
          "-WorkHubPort",
          "3236",
          "-DbPath",
          rc03Db,
          "-PaperclipDataDir",
          rc03PcHome,
        ],
        { WORKHUB_OWNER_USERNAME: OWNER.username, WORKHUB_OWNER_PASSWORD: OWNER.password }
      );
      const pcMeta1 = JSON.parse(readFileSync(path.join(rc03PcHome, "paperclip-instance.json"), "utf8"));
      const opsPgPort = pcMeta1.pgPort;

      // Create Workspace + Project + Issue inside rc2-ops's own isolated Paperclip (3116)
      const tok = await loginOwner("http://127.0.0.1:3236");
      const opsHeaders = { authorization: `Bearer ${tok}` };
      const ws = await reqJson("http://127.0.0.1:3236", "POST", "/v1/workspaces", {
        headers: opsHeaders,
        body: { name: "RC03 Ops Workspace" },
      });
      assert.equal(ws.status, 201);
      const proj = await reqJson("http://127.0.0.1:3236", "POST", "/v1/projects", {
        headers: opsHeaders,
        body: { companyId: ws.json.id, name: "RC03 Ops Project" },
      });
      assert.equal(proj.status, 201);
      const iss = await reqJson("http://127.0.0.1:3236", "POST", "/v1/issues", {
        headers: opsHeaders,
        body: { companyId: ws.json.id, projectId: proj.json.id, title: "RC03 Restart Consistency Issue", status: "todo" },
      });
      assert.equal(iss.status, 201);

      // Clean Stop #1 + Repeat Stop #2 (idempotent exit 0)
      await runPs(WIN_PS51, [
        "-File",
        path.join(WORKHUB_ROOT, "scripts", "stop-workhub.ps1"),
        "-InstanceId",
        "rc2-ops",
        "-PaperclipPort",
        "3116",
        "-WorkHubPort",
        "3236",
        "-DbPath",
        rc03Db,
        "-PaperclipDataDir",
        rc03PcHome,
      ]);
      await runPs(WIN_PS51, [
        "-File",
        path.join(WORKHUB_ROOT, "scripts", "stop-workhub.ps1"),
        "-InstanceId",
        "rc2-ops",
        "-PaperclipPort",
        "3116",
        "-WorkHubPort",
        "3236",
        "-DbPath",
        rc03Db,
        "-PaperclipDataDir",
        rc03PcHome,
      ]);
      assert.equal(isAlive(unrelatedPid), true, "Unrelated synthetic process must stay alive");

      // Restart #2 & verify previous data persisted
      await runPs(WIN_PS51, [
        "-File",
        path.join(WORKHUB_ROOT, "scripts", "start-workhub.ps1"),
        "-InstanceId",
        "rc2-ops",
        "-PaperclipPort",
        "3116",
        "-WorkHubPort",
        "3236",
        "-DbPath",
        rc03Db,
        "-PaperclipDataDir",
        rc03PcHome,
      ]);
      const tokAfterRestart = await loginOwner("http://127.0.0.1:3236");
      const wbAfter = (await reqJson("http://127.0.0.1:3236", "GET", "/v1/workbench", { headers: { authorization: `Bearer ${tokAfterRestart}` } })).json;
      assert.ok(wbAfter.tasks.some((t) => t.title === "RC03 Restart Consistency Issue"));

      // Simulate abnormal parent crash: kill Paperclip wrapper rootPid directly WITHOUT killing child postgres.exe, then run stop-workhub!
      const pcMeta = JSON.parse(readFileSync(path.join(rc03PcHome, "paperclip-instance.json"), "utf8"));
      await execFileAsync("taskkill", ["/PID", String(pcMeta.rootPid), "/F"]).catch(() => {});
      await new Promise((r) => setTimeout(r, 400));
      await runPs(WIN_PS51, [
        "-File",
        path.join(WORKHUB_ROOT, "scripts", "stop-workhub.ps1"),
        "-InstanceId",
        "rc2-ops",
        "-PaperclipPort",
        "3116",
        "-WorkHubPort",
        "3236",
        "-DbPath",
        rc03Db,
        "-PaperclipDataDir",
        rc03PcHome,
      ]);
      assert.equal(isAlive(unrelatedPid), true, "Unrelated process must remain alive after orphan cleanup");

      // Confirm actual PG port of this instance was also released cleanly
      const pgPortStill = await runPs(WIN_PS51, [
        "-Command",
        `@(Get-NetTCPConnection -LocalPort ${opsPgPort} -State Listen -ErrorAction SilentlyContinue).Count`,
      ]);
      assert.equal(Number(pgPortStill.stdout.trim()), 0, `Orphan PG port ${opsPgPort} must be released`);

      // Unowned listener refusal test: bind HTTP server on 3236 -> stop-workhub MUST refuse (exit 2) and leave listener alive!
      unownedServer = http.createServer((_req, res) => {
        res.writeHead(200);
        res.end("unowned-alive");
      });
      await new Promise((r) => unownedServer.listen(3236, "127.0.0.1", r));

      let refusalCode = 0;
      let refusalOut = "";
      try {
        await runPs(WIN_PS51, [
          "-File",
          path.join(WORKHUB_ROOT, "scripts", "stop-workhub.ps1"),
          "-InstanceId",
          "rc2-ops",
          "-PaperclipPort",
          "3116",
          "-WorkHubPort",
          "3236",
          "-PgPort",
          String(opsPgPort),
          "-DbPath",
          rc03Db,
          "-PaperclipDataDir",
          rc03PcHome,
        ]);
      } catch (e) {
        refusalCode = e.code;
        refusalOut = e.stdout ?? "";
      }
      assert.equal(refusalCode, 2);
      assert.match(refusalOut, /REFUSING_TO_KILL_UNOWNED_LISTENER/);
      const stillAliveResp = await (await fetch("http://127.0.0.1:3236/")).text();
      assert.equal(stillAliveResp, "unowned-alive");

      evidence.checks.rc03 = { pass: true, opsPgPort, unrelatedStayedAlive: true, unownedListenerRefusalExitCode: refusalCode };
      console.log("PASS [RC-03-Instance-Safe-Stop-Orphan-Cleanup-Unowned-Refusal]");
    } finally {
      if (unownedServer) {
        await new Promise((r) => unownedServer.close(r));
      }
      try {
        unrelatedChild.kill();
      } catch {}
    }
  }

  evidence.pass = true;
  writeFileSync(REPORT_OUT, JSON.stringify(evidence, null, 2));
  console.log("ALL RC2 REMEDIATION CHECKS PASSED!");
} finally {
  // Cleanup temporary DR databases created in Paperclip PG cluster during RC-01 verification
  const adminUrl = `postgres://paperclip:paperclip@127.0.0.1:${process.env.PAPERCLIP_PG_PORT ?? 54329}/postgres`;
  const adminSql = postgres(adminUrl, { max: 1, connect_timeout: 5 });
  try {
    for (const dbName of createdDrDbs) {
      await adminSql.unsafe(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid()`
      );
      await adminSql.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
    }
  } catch {}
  await adminSql.end().catch(() => {});
  rmSync(TEST_DIR, { recursive: true, force: true });
}
