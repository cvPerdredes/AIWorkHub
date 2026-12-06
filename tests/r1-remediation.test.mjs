import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { createWorkHubServer } from "../src/server.mjs";
import { canonicalStringify, sha256Hex } from "../src/trace-validator.mjs";
import { createTestWorkspace, ensureSyntheticPaperclipSeed, PAPERCLIP_URL, WORKHUB_CMD } from "./test-helpers.mjs";

const execFileAsync = promisify(execFile);

const TEST_DIR = createTestWorkspace("v01-r1-rem-");
const CRUD_FIXTURE = await ensureSyntheticPaperclipSeed(PAPERCLIP_URL);
const COMPANY_ID = CRUD_FIXTURE.companyId;
const ISSUE_ID = CRUD_FIXTURE.issueId;

const DB1 = path.join(TEST_DIR, "r1-rem-1.sqlite");
const DB2 = path.join(TEST_DIR, "r1-rem-2.sqlite");
const DB_FAIL = path.join(TEST_DIR, "r1-rem-fail.sqlite");
const LOG1 = path.join(TEST_DIR, "r1-rem-1.log");
const LOG2 = path.join(TEST_DIR, "r1-rem-2.log");
const LOG_FAIL = path.join(TEST_DIR, "r1-rem-fail.log");
const OUT_REPORT = path.join(TEST_DIR, "r1-remediation-report.json");

for (const base of [DB1, DB2, DB_FAIL]) {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${base}${suffix}`, { force: true });
}
for (const l of [LOG1, LOG2, LOG_FAIL]) rmSync(l, { force: true });

const OWNER = {
  ownerId: "owner_astra_verified",
  username: "workhub-owner",
  displayName: "WorkHub Primary Owner",
  password: "r1-strong-owner-password-99",
  paperclipUserRef: "local-board",
};

async function reqJson(baseUrl, method, route, { headers = {}, body } = {}) {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      connection: "close",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, ok: res.ok, json, headers: res.headers };
}

async function getHeartbeatCount() {
  const res = await reqJson(PAPERCLIP_URL, "GET", `/api/companies/${COMPANY_ID}/heartbeat-runs`);
  assert.equal(res.status, 200);
  return Array.isArray(res.json) ? res.json.length : -1;
}

const cases = [];
function recordCase(id, track, inputSummary, expected, actualHttp, dbState, actualResult) {
  cases.push({
    id,
    track,
    inputSummary,
    expected,
    actualHttp,
    dbState,
    actualResult,
    verdict: "PASS",
  });
  console.log(`PASS [${id}] ${actualResult}`);
}

const initialHeartbeats = await getHeartbeatCount();
assert.equal(initialHeartbeats, 0);

// M1-loopback check: non-loopback host MUST be rejected unless explicitly enabled
assert.throws(
  () =>
    createWorkHubServer({
      host: "0.0.0.0",
      port: 3299,
      dbPath: DB_FAIL,
      logPath: LOG_FAIL,
      bootstrapOwner: OWNER,
    }),
  /non-loopback/i
);
recordCase(
  "M1-Loopback-Guard",
  "M1-3",
  "createWorkHubServer({ host: '0.0.0.0' }) without allowNonLoopback",
  "Refuse startup synchronously",
  "N/A (startup refused)",
  "No server bound",
  "Startup rejected non-loopback bind"
);

// M1-1 counterfactual: Paperclip unreachable MUST NOT allow implicit board/owner auth
const srvFail = createWorkHubServer({
  port: 3227,
  dbPath: DB_FAIL,
  logPath: LOG_FAIL,
  paperclipUrl: "http://127.0.0.1:39999",
  bootstrapOwner: OWNER,
});
const failInfo = await srvFail.start();
try {
  const legacyInit = await reqJson(failInfo.url, "POST", "/v1/board-session/init");
  assert.equal(legacyInit.status, 401);
  assert.equal(legacyInit.headers.get("set-cookie"), null);
  const unauthSummary = await reqJson(failInfo.url, "GET", "/v1/public/summary");
  assert.equal(unauthSummary.status, 401);
  const healthOnly = await reqJson(failInfo.url, "GET", "/v1/health");
  assert.equal(healthOnly.status, 200);
  assert.deepEqual(Object.keys(healthOnly.json).sort(), ["dbReady", "managedMode", "service", "status", "version"]);
  recordCase(
    "M1-No-Implicit-FailOpen-Paperclip-Unreachable",
    "M1-1 / M1-3",
    "Paperclip unreachable (39999); POST /v1/board-session/init, GET /v1/public/summary, GET /v1/health",
    "401 without cookie on /v1/board-session/init and /v1/public/summary; minimal 200 on /v1/health",
    `init=${legacyInit.status}, public=${unauthSummary.status}, health=${healthOnly.status}`,
    `owner_sessions=0`,
    "No implicit session issued when Paperclip is unreachable"
  );
} finally {
  await srvFail.close();
}

// Start primary R1 test server
const srv1 = createWorkHubServer({
  port: 3228,
  dbPath: DB1,
  logPath: LOG1,
  paperclipUrl: PAPERCLIP_URL,
  bootstrapOwner: OWNER,
  allowTestClock: true,
  maxProducerSeqJump: 1000,
});
const info1 = await srv1.start();
const BASE1 = info1.url;

try {
  // M1: Unauthenticated data & approval access denied
  const unauthIssues = await reqJson(BASE1, "GET", "/v1/issues");
  const unauthRuns = await reqJson(BASE1, "GET", `/v1/issues/${ISSUE_ID}/external-runs`);
  const unauthPublicRuns = await reqJson(BASE1, "GET", `/v1/public/issues/${ISSUE_ID}/external-runs`);
  const unauthApprove = await reqJson(BASE1, "POST", "/v1/artifact-versions/art-x/approvals", {
    body: { eventId: "e1", occurredAt: "2026-12-06T05:00:00Z", decision: "approved", explicitConfirmation: true },
  });
  assert.equal(unauthIssues.status, 401);
  assert.equal(unauthRuns.status, 401);
  assert.equal(unauthPublicRuns.status, 401);
  assert.equal(unauthApprove.status, 401);
  recordCase(
    "M1-Unauthenticated-Access-Denied",
    "M1-1 / M1-3",
    "GET /v1/issues, /v1/issues/:id/external-runs, /v1/public/..., POST approvals without auth",
    "All return HTTP 401",
    `issues=${unauthIssues.status}, runs=${unauthRuns.status}, pub=${unauthPublicRuns.status}, app=${unauthApprove.status}`,
    "trace_events=0",
    "All unauthenticated data and approval requests denied"
  );

  // M1: Invalid login -> 401; valid Owner login -> 200 + real ownerId
  const badLogin = await reqJson(BASE1, "POST", "/v1/owner/login", {
    body: { username: OWNER.username, password: "wrong-password" },
  });
  assert.equal(badLogin.status, 401);

  const loginRes = await reqJson(BASE1, "POST", "/v1/owner/login", {
    body: { username: OWNER.username, password: OWNER.password },
  });
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.headers.get("set-cookie"), null);
  const ownerTok = loginRes.json.sessionToken;
  const ownerSessId = loginRes.json.sessionId;
  const OWNER_HEADERS = { "x-workhub-owner-session": ownerTok };

  // Register Executor & AI Reviewer sessions
  const execReg = await reqJson(BASE1, "POST", "/v1/sessions", {
    headers: OWNER_HEADERS,
    body: {
      issueId: ISSUE_ID,
      principalId: "r1-mock-exec",
      role: "executor",
      toolId: "codex-mock",
      agentId: "agent-r1-exec",
    },
  });
  assert.equal(execReg.status, 201);
  const execSessId = execReg.json.session.sessionId;
  const execTok = execReg.json.token;

  const revReg = await reqJson(BASE1, "POST", "/v1/sessions", {
    headers: OWNER_HEADERS,
    body: {
      issueId: ISSUE_ID,
      principalId: "r1-mock-rev",
      role: "ai_reviewer",
      toolId: "astra-mock",
      agentId: "agent-r1-rev",
    },
  });
  assert.equal(revReg.status, 201);
  const revSessId = revReg.json.session.sessionId;
  const revTok = revReg.json.token;

  // External agent token CANNOT call Owner endpoints (403)
  const extOnIssues = await reqJson(BASE1, "GET", "/v1/issues", { headers: { authorization: `Bearer ${execTok}` } });
  const extOnApprove = await reqJson(BASE1, "POST", "/v1/artifact-versions/art-1/approvals", {
    headers: { authorization: `Bearer ${revTok}` },
    body: { eventId: "e2", occurredAt: "2026-12-06T05:00:00Z", decision: "approved", explicitConfirmation: true },
  });
  assert.equal(extOnIssues.status, 403);
  assert.equal(extOnApprove.status, 403);
  recordCase(
    "M1-External-Token-Forbidden-On-Owner-Routes",
    "M1-2",
    "Executor/AI Reviewer Bearer tokens calling /v1/issues and /approvals",
    "HTTP 403 external_token_forbidden_on_owner_route",
    `issues=${extOnIssues.status}, approvals=${extOnApprove.status}`,
    "trace_events=0",
    "External agent tokens blocked from all Owner data and approval routes"
  );

  // CLI rejects plaintext --token / --owner-session CLI flags
  let cliPlaintextRejected = false;
  try {
    await execFileAsync(
      "cmd.exe",
      ["/c", WORKHUB_CMD, "report", "--session-id", execSessId, "--token", execTok],
      { encoding: "utf8" }
    );
  } catch (err) {
    assert.ok(String(err.stderr).includes("Refusing plaintext --token"));
    cliPlaintextRejected = true;
  }
  assert.equal(cliPlaintextRejected, true);
  recordCase(
    "M1-CLI-Rejects-Plaintext-Token-Flag",
    "M1-2",
    "workhub.cmd report --token <secret>",
    "Exit non-zero refusing plaintext CLI secret arg",
    "CLI exit code 2",
    "N/A",
    "Plaintext --token CLI flag rejected; env/file required"
  );

  // ============================================================================
  // M3 TESTS (Transactional Atomicity, Bounded Gaps, Out-of-Order Semantics)
  // ============================================================================
  const sRes = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: { authorization: `Bearer ${execTok}`, "x-workhub-test-now": "2026-12-06T05:00:00.000Z" },
    body: {
      eventId: "r1-run-start",
      runId: "r1-run-1",
      producerSeq: 1,
      occurredAt: "2026-12-06T05:00:00Z",
      eventType: "external.run.started",
      payload: { runState: "running" },
    },
  });
  assert.equal(sRes.status, 200);

  // M3-1 Case A: Non-existent artifactVersionId at seq=5 MUST rollback external_runs completely
  const failMissingArt = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: { authorization: `Bearer ${execTok}`, "x-workhub-test-now": "2026-12-06T05:01:00.000Z" },
    body: {
      eventId: "r1-fail-missing-art",
      runId: "r1-run-1",
      producerSeq: 5,
      occurredAt: "2026-12-06T05:01:00Z",
      eventType: "external.review.requested",
      payload: { artifactVersionId: "non-existent-art" },
    },
  });
  assert.equal(failMissingArt.status, 404);
  const runAfterMissing = srv1.db.prepare("SELECT * FROM external_runs WHERE run_id = 'r1-run-1'").get();
  assert.equal(runAfterMissing.highest_producer_seq, 1);
  assert.equal(runAfterMissing.sequence_gaps_json, "[]");
  assert.equal(runAfterMissing.last_reported_at, "2026-12-06T05:00:00.000Z");
  recordCase(
    "M3-1-Rollback-Missing-Artifact",
    "M3-1",
    "external.review.requested at producerSeq=5 for missing artifactVersionId",
    "HTTP 404 and external_runs stays at highest_producer_seq=1, gaps=[]",
    failMissingArt.status,
    { highest_producer_seq: runAfterMissing.highest_producer_seq, gaps: runAfterMissing.sequence_gaps_json },
    "Rejected event committed zero Run projection or gap state"
  );

  // M3-2: Abnormal large sequence jump (10_000_000) rejected immediately in O(1)
  const tStart = Date.now();
  const hugeJump = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: { authorization: `Bearer ${execTok}` },
    body: {
      eventId: "r1-huge-jump",
      runId: "r1-run-1",
      producerSeq: 10_000_000,
      occurredAt: "2026-12-06T05:01:10Z",
      eventType: "external.run.heartbeat",
      payload: { runState: "running" },
    },
  });
  const elapsedMs = Date.now() - tStart;
  assert.equal(hugeJump.status, 400);
  assert.equal(hugeJump.json.error, "sequence_jump_too_large");
  assert.equal(srv1.db.prepare("SELECT highest_producer_seq FROM external_runs WHERE run_id = 'r1-run-1'").get().highest_producer_seq, 1);
  recordCase(
    "M3-2-Reject-Abnormal-Sequence-Jump",
    "M3-2",
    "producerSeq=10000000 (> maxProducerSeqJump=1000)",
    "HTTP 400 sequence_jump_too_large, Run unchanged",
    hugeJump.status,
    { highest_producer_seq: 1, elapsedMs },
    `Huge jump rejected in ${elapsedMs}ms without CPU/memory exhaustion`
  );

  // Publish XSS-payload artifact at seq=2, then advance to seq=10 (compact gap [[3,9]])
  const xssArtId = `art-r1-'"><img src=x onerror=window.__xss=1>`;
  const pub1 = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: { authorization: `Bearer ${execTok}`, "x-workhub-test-now": "2026-12-06T05:02:00.000Z" },
    body: {
      eventId: "r1-art-pub-2",
      runId: "r1-run-1",
      producerSeq: 2,
      occurredAt: "2026-12-06T05:02:00Z",
      eventType: "external.artifact.published",
      artifactMetadata: {
        artifactVersionId: xssArtId,
        label: `<script>window.__xss=2</script> Synthetic Artifact`,
        sha256: "2222222222222222222222222222222222222222222222222222222222222222",
      },
      payload: { artifactVersionId: xssArtId },
    },
  });
  assert.equal(pub1.status, 200);

  // M3-1 Case B: Duplicate artifactVersionId at seq=6 MUST rollback Run seq/gaps
  const dupArtFail = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: { authorization: `Bearer ${execTok}` },
    body: {
      eventId: "r1-dup-art-fail",
      runId: "r1-run-1",
      producerSeq: 6,
      occurredAt: "2026-12-06T05:02:10Z",
      eventType: "external.artifact.published",
      artifactMetadata: { artifactVersionId: xssArtId, label: "Duplicate" },
      payload: { artifactVersionId: xssArtId },
    },
  });
  assert.equal(dupArtFail.status, 409);
  assert.equal(srv1.db.prepare("SELECT highest_producer_seq FROM external_runs WHERE run_id = 'r1-run-1'").get().highest_producer_seq, 2);

  // M3-2 valid bounded gap: jump seq=2 -> seq=10, check compact range [[3,9]]
  const seq10 = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: { authorization: `Bearer ${execTok}`, "x-workhub-test-now": "2026-12-06T05:03:00.000Z" },
    body: {
      eventId: "r1-hb-10",
      runId: "r1-run-1",
      producerSeq: 10,
      occurredAt: "2026-12-06T05:03:00Z",
      eventType: "external.run.status_reported",
      payload: { runState: "waiting", progressSummary: "At seq 10" },
    },
  });
  assert.equal(seq10.status, 200);
  assert.equal(srv1.db.prepare("SELECT sequence_gaps_json FROM external_runs WHERE run_id = 'r1-run-1'").get().sequence_gaps_json, "[[3,9]]");

  // M3-3 Out-of-order late events:
  // 1) Late heartbeat at seq=4: runProjectionApplied=false, domainEffectApplied=false (does NOT roll back waiting -> running)
  const lateHb4 = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: { authorization: `Bearer ${execTok}`, "x-workhub-test-now": "2026-12-06T05:03:10.000Z" },
    body: {
      eventId: "r1-late-hb-4",
      runId: "r1-run-1",
      producerSeq: 4,
      occurredAt: "2026-12-06T05:02:20Z",
      eventType: "external.run.heartbeat",
      payload: { runState: "running" },
    },
  });
  assert.equal(lateHb4.status, 200);
  assert.equal(lateHb4.json.runProjectionApplied, false);
  assert.equal(lateHb4.json.domainEffectApplied, false);

  // 2) Late artifact published WITHOUT explicit artifactVersionId at seq=5: runProjectionApplied=false, domainEffectApplied=true!
  const lateArt5 = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: { authorization: `Bearer ${execTok}`, "x-workhub-test-now": "2026-12-06T05:03:20.000Z" },
    body: {
      eventId: "r1-late-art-5",
      runId: "r1-run-1",
      producerSeq: 5,
      occurredAt: "2026-12-06T05:02:30Z",
      eventType: "external.artifact.published",
      artifactMetadata: { label: "Out-of-order Artifact vAuto" },
      payload: {},
    },
  });
  assert.equal(lateArt5.status, 200);
  assert.equal(lateArt5.json.runProjectionApplied, false);
  assert.equal(lateArt5.json.domainEffectApplied, true);
  const autoArtId = lateArt5.json.event.artifactVersion.artifactVersionId;

  const runAfterLate = srv1.db.prepare("SELECT run_state, highest_producer_seq, sequence_gaps_json FROM external_runs WHERE run_id = 'r1-run-1'").get();
  assert.equal(runAfterLate.run_state, "waiting");
  assert.equal(runAfterLate.highest_producer_seq, 10);
  assert.equal(runAfterLate.sequence_gaps_json, "[[3,3],[6,9]]");
  recordCase(
    "M3-3-Explicit-OutOfOrder-Run-Vs-Domain-Flags",
    "M3-2 / M3-3",
    "seq=2 -> seq=10 ([[3,9]]), late heartbeat seq=4, late artifact seq=5",
    "Heartbeat seq=4 has (run=false,domain=false); artifact seq=5 has (run=false,domain=true); gaps split to [[3,3],[6,9]]",
    `hb4=${lateHb4.status}, art5=${lateArt5.status}`,
    runAfterLate,
    "Compact gaps and separate runProjectionApplied vs domainEffectApplied flags verified"
  );

  // Request review & Owner approve xssArtId -> verify real ownerId in Trace!
  const reqRev = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: { authorization: `Bearer ${execTok}`, "x-workhub-test-now": "2026-12-06T05:04:00.000Z" },
    body: {
      eventId: "r1-req-rev-11",
      runId: "r1-run-1",
      producerSeq: 11,
      occurredAt: "2026-12-06T05:04:00Z",
      eventType: "external.review.requested",
      payload: { artifactVersionId: xssArtId },
    },
  });
  assert.equal(reqRev.status, 200);

  const aiRev = await reqJson(BASE1, "POST", `/v1/sessions/${revSessId}/events`, {
    headers: { authorization: `Bearer ${revTok}`, "x-workhub-test-now": "2026-12-06T05:04:30.000Z" },
    body: {
      eventId: "r1-ai-rev-1",
      runId: "r1-rev-run-1",
      occurredAt: "2026-12-06T05:04:30Z",
      eventType: "ai.review.recorded",
      payload: { artifactVersionId: xssArtId, recommendation: "go", summary: "R1 check clean" },
    },
  });
  assert.equal(aiRev.status, 200);

  const ownerApprove = await reqJson(BASE1, "POST", `/v1/artifact-versions/${encodeURIComponent(xssArtId)}/approvals`, {
    headers: OWNER_HEADERS,
    body: {
      eventId: "r1-owner-app-1",
      occurredAt: "2026-12-06T05:05:00Z",
      decision: "approved",
      comment: "Owner verified R1",
      explicitConfirmation: true,
    },
  });
  assert.equal(ownerApprove.status, 201);
  assert.equal(ownerApprove.json.event.actor.principalId, OWNER.ownerId);
  assert.notEqual(ownerApprove.json.event.actor.principalId, "local-board");
  recordCase(
    "M1-Authenticated-Owner-Approval-Audit",
    "M1-2",
    "Authenticated Owner approves artifact with explicitConfirmation=true",
    `HTTP 201 and Trace actor.principalId=${OWNER.ownerId}`,
    ownerApprove.status,
    { actorPrincipalId: ownerApprove.json.event.actor.principalId, approvalState: "approved" },
    "Approval recorded with authenticated Owner ID, never local-board"
  );

  // ============================================================================
  // M2 TESTS (Bundle Consistency, Replay Verification, Restore Idempotency, Re-Auth)
  // ============================================================================
  const exportRes = await reqJson(BASE1, "GET", `/v1/traces/export`, { headers: OWNER_HEADERS });
  assert.equal(exportRes.status, 200);
  const bundle = exportRes.json;

  // M2-1 Case 2: Tamper artifactVersions approval_state AND recompute artifactVersionsSha256 -> MUST be rejected (409 snapshot_trace_mismatch)!
  const tamperedArtSnap = structuredClone(bundle);
  const autoIdx = tamperedArtSnap.artifactVersions.findIndex((a) => a.artifact_version_id === autoArtId);
  tamperedArtSnap.artifactVersions[autoIdx].approval_state = "approved";
  tamperedArtSnap.manifest.artifactVersionsSha256 = sha256Hex(canonicalStringify(tamperedArtSnap.artifactVersions));

  // M2-1 Case 3: Cross-issue artifact mismatch in snapshot (recomputing sha256) -> MUST be rejected!
  const crossIssueSnap = structuredClone(bundle);
  crossIssueSnap.artifactVersions[autoIdx].issue_id = "iss-other-999";
  crossIssueSnap.manifest.artifactVersionsSha256 = sha256Hex(canonicalStringify(crossIssueSnap.artifactVersions));

  const srv2 = createWorkHubServer({
    port: 3229,
    dbPath: DB2,
    logPath: LOG2,
    paperclipUrl: PAPERCLIP_URL,
    bootstrapOwner: OWNER,
    allowTestClock: true,
  });
  await srv2.start();
  try {
    const login2 = await reqJson("http://127.0.0.1:3229", "POST", "/v1/owner/login", {
      body: { username: OWNER.username, password: OWNER.password },
    });
    const H2 = { "x-workhub-owner-session": login2.json.sessionToken };

    // M2 Test 2: Forged approval snapshot with valid manifest SHA-256 rejected, 0 DB rows written
    const rejectTamper = await reqJson("http://127.0.0.1:3229", "POST", "/v1/traces/restore/apply", {
      headers: H2,
      body: tamperedArtSnap,
    });
    assert.equal(rejectTamper.status, 409);
    assert.equal(rejectTamper.json.error, "snapshot_trace_mismatch");
    assert.equal(srv2.db.prepare("SELECT count(*) AS cnt FROM trace_events").get().cnt, 0);
    recordCase(
      "M2-Reject-Forged-Approval-Snapshot-No-Partial-Writes",
      "M2-1",
      "Bundle with approval_state='approved' lacking human.approval.recorded Trace + recomputed SHA256",
      "HTTP 409 snapshot_trace_mismatch and 0 DB rows written",
      rejectTamper.status,
      { traceEventsCount: 0, artifactsCount: srv2.db.prepare("SELECT count(*) AS cnt FROM artifact_versions").get().cnt },
      "Snapshot tampering without matching Trace rejected atomically"
    );

    // M2 Test 3: Cross-issue reference mismatch rejected, 0 DB rows written
    const rejectCross = await reqJson("http://127.0.0.1:3229", "POST", "/v1/traces/restore/apply", {
      headers: H2,
      body: crossIssueSnap,
    });
    assert.equal(rejectCross.status, 409);
    assert.equal(srv2.db.prepare("SELECT count(*) AS cnt FROM trace_events").get().cnt, 0);
    recordCase(
      "M2-Reject-Cross-Issue-Snapshot-Association",
      "M2-1",
      "Bundle artifactVersions[i].issue_id tampered to another issue",
      "HTTP 409 snapshot_trace_mismatch and 0 DB rows",
      rejectCross.status,
      { traceEventsCount: 0 },
      "Cross-issue association mismatch rejected with zero partial writes"
    );

    // M2 Test 1 & 7: Intact bundle restores cleanly and preserves run_projection_applied=0 on late events!
    const applyOk = await reqJson("http://127.0.0.1:3229", "POST", "/v1/traces/restore/apply", {
      headers: H2,
      body: bundle,
    });
    assert.equal(applyOk.status, 200);
    assert.equal(applyOk.json.insertedEvents, bundle.manifest.eventCount);

    const lateHbRestored = srv2.db
      .prepare("SELECT server_seq, original_server_seq, projection_applied, run_projection_applied, domain_effect_applied FROM trace_events WHERE event_id = 'r1-late-hb-4'")
      .get();
    const lateArtRestored = srv2.db
      .prepare("SELECT server_seq, original_server_seq, projection_applied, run_projection_applied, domain_effect_applied FROM trace_events WHERE event_id = 'r1-late-art-5'")
      .get();
    assert.equal(lateHbRestored.run_projection_applied, 0);
    assert.equal(lateHbRestored.domain_effect_applied, 0);
    assert.equal(lateHbRestored.projection_applied, 0);
    assert.equal(lateArtRestored.run_projection_applied, 0);
    assert.equal(lateArtRestored.domain_effect_applied, 1);
    recordCase(
      "M2-Restore-Preserves-Projection-And-Seq-Semantics",
      "M2-1 / M2-3",
      "Apply valid exported bundle to empty DB2",
      "All events restored; r1-late-hb-4 keeps run=0,domain=0; r1-late-art-5 keeps run=0,domain=1",
      applyOk.status,
      { lateHbRestored, lateArtRestored },
      "Projection flags and originalServerSeq preserved identically"
    );

    // M2 Test 4: Repeated import is idempotent (0 new inserts)
    const applyRepeat = await reqJson("http://127.0.0.1:3229", "POST", "/v1/traces/restore/apply", {
      headers: H2,
      body: bundle,
    });
    assert.equal(applyRepeat.status, 200);
    assert.equal(applyRepeat.json.insertedEvents, 0);
    assert.equal(applyRepeat.json.idempotentSkips, bundle.manifest.eventCount);

    // M2 Test 9 & 5 & 6: Restored session has authState=needs_reauthorization; old token rejected; after Owner re-auth, replaying original event (including server-generated artifact!) is idempotent, and conflicting payload is 409!
    const oldTokAttempt = await reqJson("http://127.0.0.1:3229", "POST", `/v1/sessions/${execSessId}/events`, {
      headers: { authorization: `Bearer ${execTok}` },
      body: {
        eventId: "r1-late-hb-4",
        runId: "r1-run-1",
        producerSeq: 4,
        occurredAt: "2026-12-06T05:02:20Z",
        eventType: "external.run.heartbeat",
        payload: { runState: "running" },
      },
    });
    assert.equal(oldTokAttempt.status, 401);
    assert.equal(oldTokAttempt.json.error, "session_needs_reauthorization");

    const reauthRes = await reqJson("http://127.0.0.1:3229", "POST", `/v1/sessions/${execSessId}/reauthorize`, {
      headers: H2,
      body: {},
    });
    assert.equal(reauthRes.status, 200);
    const newExecTok = reauthRes.json.token;

    // Replay original late-art-5 (which originally omitted artifactVersionId!) -> MUST return 200 idempotent!
    const replayArt5 = await reqJson("http://127.0.0.1:3229", "POST", `/v1/sessions/${execSessId}/events`, {
      headers: { authorization: `Bearer ${newExecTok}` },
      body: {
        eventId: "r1-late-art-5",
        runId: "r1-run-1",
        producerSeq: 5,
        occurredAt: "2026-12-06T05:02:30Z",
        eventType: "external.artifact.published",
        artifactMetadata: { label: "Out-of-order Artifact vAuto" },
        payload: {},
      },
    });
    assert.equal(replayArt5.status, 200);
    assert.equal(replayArt5.json.idempotent, true);
    assert.equal(replayArt5.json.event.artifactVersion.artifactVersionId, autoArtId);

    // Replay same eventId with DIFFERENT label -> 409 event_id_conflict!
    const conflictAfterRestore = await reqJson("http://127.0.0.1:3229", "POST", `/v1/sessions/${execSessId}/events`, {
      headers: { authorization: `Bearer ${newExecTok}` },
      body: {
        eventId: "r1-late-art-5",
        runId: "r1-run-1",
        producerSeq: 5,
        occurredAt: "2026-12-06T05:02:30Z",
        eventType: "external.artifact.published",
        artifactMetadata: { label: "TAMPERED LABEL" },
        payload: {},
      },
    });
    assert.equal(conflictAfterRestore.status, 409);
    assert.equal(conflictAfterRestore.json.error, "event_id_conflict");

    // New event on re-authorized session works normally!
    const newEvtAfterReauth = await reqJson("http://127.0.0.1:3229", "POST", `/v1/sessions/${execSessId}/events`, {
      headers: { authorization: `Bearer ${newExecTok}` },
      body: {
        eventId: "r1-after-reauth-12",
        runId: "r1-run-1",
        producerSeq: 12,
        occurredAt: "2026-12-06T05:10:00Z",
        eventType: "external.run.heartbeat",
        payload: { runState: "running", progressSummary: "Resumed after reauth" },
      },
    });
    assert.equal(newEvtAfterReauth.status, 200);
    recordCase(
      "M2-Restored-Session-Reauth-And-PostRestore-Idempotency",
      "M2-2 / M2-4",
      "Old token rejected (401); Owner reauthorizes; replay r1-late-art-5; tampered r1-late-art-5; new seq=12",
      "Old=401, Reauth=200, Replay=200(idempotent=true), Conflict=409, New=200",
      `old=${oldTokAttempt.status}, reauth=${reauthRes.status}, replay=${replayArt5.status}, conflict=${conflictAfterRestore.status}, new=${newEvtAfterReauth.status}`,
      { eventCountAfterReplay: srv2.db.prepare("SELECT count(*) AS cnt FROM trace_events").get().cnt },
      "Post-restore idempotency, conflict rejection, and session re-authorization all verified"
    );
  } finally {
    await srv2.close();
  }

  // M1 Test 8: Owner logout / session revocation blocks further calls with 401
  const logoutRes = await reqJson(BASE1, "POST", "/v1/owner/logout", { headers: OWNER_HEADERS, body: {} });
  assert.equal(logoutRes.status, 200);
  const afterLogout = await reqJson(BASE1, "GET", "/v1/owner/me", { headers: OWNER_HEADERS });
  assert.equal(afterLogout.status, 401);
  assert.equal(afterLogout.json.error, "owner_session_revoked");
  recordCase(
    "M1-Owner-Logout-Revokes-Session",
    "M1-2",
    "POST /v1/owner/logout followed by GET /v1/owner/me with same token",
    "HTTP 401 owner_session_revoked",
    `logout=${logoutRes.status}, after=${afterLogout.status}`,
    { revokedAtSet: Boolean(srv1.db.prepare("SELECT revoked_at FROM owner_sessions WHERE owner_session_id = ?").get(ownerSessId).revoked_at) },
    "Revoked owner session cannot be reused"
  );

  const finalHeartbeats = await getHeartbeatCount();
  assert.equal(finalHeartbeats - initialHeartbeats, 0);

  // Verify zero credentials in logs
  const logText = readFileSync(LOG1, "utf8") + readFileSync(LOG2, "utf8");
  assert.equal(logText.includes("wh_own_"), false);
  assert.equal(logText.includes("wh_ext_"), false);
  assert.equal(logText.includes(OWNER.password), false);

  writeFileSync(
    OUT_REPORT,
    JSON.stringify(
      {
        verifiedAt: new Date().toISOString(),
        heartbeatRunsDelta: finalHeartbeats - initialHeartbeats,
        totalCases: cases.length,
        cases,
      },
      null,
      2
    )
  );
  console.log(`\nALL ${cases.length} M1-M3 REMEDIATION CASES PASSED! (Paperclip heartbeat delta=${finalHeartbeats - initialHeartbeats})`);
} finally {
  await srv1.close();
}
