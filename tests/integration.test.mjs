import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { createWorkHubServer } from "../src/server.mjs";
import { canonicalStringify, sha256Hex, validateCanonicalTrace } from "../src/trace-validator.mjs";
import { createTestWorkspace, ensureSyntheticPaperclipSeed, PAPERCLIP_URL, WORKHUB_CMD } from "./test-helpers.mjs";

const execFileAsync = promisify(execFile);

const TEST_DIR = createTestWorkspace("v01-integration-");
const CRUD_FIXTURE = await ensureSyntheticPaperclipSeed(PAPERCLIP_URL);
const COMPANY_ID = CRUD_FIXTURE.companyId;
const ISSUE_ID = CRUD_FIXTURE.issueId;

const DB_PATH = path.join(TEST_DIR, "workhub-test.sqlite");
const LOG_PATH = path.join(TEST_DIR, "workhub-test-server.log");
const RESTORE_LOG_PATH = path.join(TEST_DIR, "workhub-restore-test.log");
const RESTORE_DB_PATH = path.join(TEST_DIR, "workhub-restore-test.sqlite");
const BACKUP_DB_PATH = path.join(TEST_DIR, "workhub-vacuum-backup.sqlite");
const REPORT_PATH = path.join(TEST_DIR, "b2-integration-report.json");
const BUNDLE_PATH = path.join(TEST_DIR, "b2-exported-bundle.json");

const OWNER_CONFIG = {
  ownerId: "owner_r1_admin",
  username: "r1owner",
  displayName: "R1 Human Owner",
  password: "r1-synthetic-owner-pass-2026",
  paperclipUserRef: "local-board",
};

for (const f of [
  DB_PATH,
  `${DB_PATH}-wal`,
  `${DB_PATH}-shm`,
  LOG_PATH,
  RESTORE_DB_PATH,
  `${RESTORE_DB_PATH}-wal`,
  `${RESTORE_DB_PATH}-shm`,
  RESTORE_LOG_PATH,
  BACKUP_DB_PATH,
]) {
  rmSync(f, { force: true });
}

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
  return { status: res.status, ok: res.ok, json };
}

async function loginOwner(baseUrl) {
  const res = await reqJson(baseUrl, "POST", "/v1/owner/login", {
    body: { username: OWNER_CONFIG.username, password: OWNER_CONFIG.password },
  });
  assert.equal(res.status, 200, `Owner login failed: ${JSON.stringify(res)}`);
  assert.ok(res.json.sessionToken);
  return { "x-workhub-owner-session": res.json.sessionToken };
}

async function getPaperclipHeartbeatCount() {
  const res = await reqJson(PAPERCLIP_URL, "GET", `/api/companies/${COMPANY_ID}/heartbeat-runs`);
  assert.equal(res.status, 200);
  return Array.isArray(res.json) ? res.json.length : -1;
}

const results = [];
function record(name, detail) {
  results.push({ name, status: "PASS", detail });
  console.log(`PASS: ${name}`);
}

let srv1 = createWorkHubServer({
  port: 3218,
  dbPath: DB_PATH,
  logPath: LOG_PATH,
  paperclipUrl: PAPERCLIP_URL,
  staleTtlMs: 30_000,
  allowTestClock: true,
  bootstrapOwner: OWNER_CONFIG,
});
let info1 = await srv1.start();
const BASE1 = info1.url;

try {
  const initialRuns = await getPaperclipHeartbeatCount();
  assert.equal(initialRuns, 0);

  const OWNER_HEADERS = await loginOwner(BASE1);

  // 1. Health + Authenticated Status
  const h = await reqJson(BASE1, "GET", "/v1/health");
  assert.equal(h.status, 200);
  assert.equal(h.json.managedMode, "disabled");
  assert.equal("paperclipReachable" in h.json, false, "Public /v1/health must not expose Paperclip metadata");

  const st = await reqJson(BASE1, "GET", "/v1/status", { headers: OWNER_HEADERS });
  assert.equal(st.status, 200);
  assert.equal(st.json.paperclipReachable, true);
  assert.equal(st.json.ownerId, OWNER_CONFIG.ownerId);
  record("B2-Health-And-Paperclip-Link", st.json);

  // 2. Register 2 distinct Mock Agents on SAME Paperclip Issue (Executor + AI Reviewer)
  const badUrlReg = await reqJson(BASE1, "POST", "/v1/sessions", {
    headers: OWNER_HEADERS,
    body: {
      issueId: ISSUE_ID,
      principalId: "mock-codex-exec",
      role: "executor",
      toolId: "codex-cli-mock",
      agentId: "agent-codex-mock",
      externalUrl: "https://user:secretpass@chat.example.com/c/123?token=abc#frag",
    },
  });
  assert.equal(badUrlReg.status, 400);

  const missingIssueReg = await reqJson(BASE1, "POST", "/v1/sessions", {
    headers: OWNER_HEADERS,
    body: {
      issueId: "00000000-0000-0000-0000-000000000000",
      principalId: "mock-codex-exec",
      role: "executor",
      toolId: "codex-cli-mock",
      agentId: "agent-codex-mock",
    },
  });
  assert.equal(missingIssueReg.status, 404);

  const execReg = await reqJson(BASE1, "POST", "/v1/sessions", {
    headers: OWNER_HEADERS,
    body: {
      issueId: ISSUE_ID,
      principalId: "mock-codex-exec",
      role: "executor",
      toolId: "codex-cli-mock",
      agentId: "agent-codex-mock",
      externalUrl: "https://chat.example.com/session/abc?auth=secret_param#hashpart",
      workdir: "D:\\Workspace\\SyntheticRepo",
    },
  });
  assert.equal(execReg.status, 201);
  assert.equal(execReg.json.session.sanitizedUrl, "https://chat.example.com/session/abc");
  const execSessId = execReg.json.session.sessionId;
  const execToken = execReg.json.token;

  const revReg = await reqJson(BASE1, "POST", "/v1/sessions", {
    headers: OWNER_HEADERS,
    body: {
      issueId: ISSUE_ID,
      principalId: "mock-astra-reviewer",
      role: "ai_reviewer",
      toolId: "astra-review-mock",
      agentId: "agent-astra-mock",
    },
  });
  assert.equal(revReg.status, 201);
  const revSessId = revReg.json.session.sessionId;
  const revToken = revReg.json.token;
  record("B2-Multi-Agent-Session-Registration", {
    execSessId,
    revSessId,
    sanitizedUrl: execReg.json.session.sanitizedUrl,
  });

  // 3. Security & Forgery negative tests
  assert.equal(srv1.db.prepare("SELECT count(*) AS cnt FROM trace_events").get().cnt, 0);

  const noTok = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    body: {
      eventId: "neg-1",
      runId: "r1",
      producerSeq: 1,
      occurredAt: "2026-12-06T01:00:00Z",
      eventType: "external.run.started",
      payload: { runState: "running" },
    },
  });
  assert.equal(noTok.status, 401);

  const crossSess = await reqJson(BASE1, "POST", `/v1/sessions/${revSessId}/events`, {
    headers: { authorization: `Bearer ${execToken}` },
    body: {
      eventId: "neg-2",
      runId: "r1",
      producerSeq: 1,
      occurredAt: "2026-12-06T01:00:00Z",
      eventType: "external.run.started",
      payload: { runState: "running" },
    },
  });
  assert.equal(crossSess.status, 403);

  for (const [label, badBody] of [
    [
      "injected-actor",
      {
        eventId: "neg-3",
        runId: "r1",
        producerSeq: 1,
        occurredAt: "2026-12-06T01:00:00Z",
        eventType: "external.run.started",
        actor: { principalType: "human" },
        payload: { runState: "running" },
      },
    ],
    [
      "raw-prompt",
      {
        eventId: "neg-4",
        runId: "r1",
        producerSeq: 1,
        occurredAt: "2026-12-06T01:00:00Z",
        eventType: "external.run.started",
        raw_prompt: "secret",
        payload: { runState: "running" },
      },
    ],
    [
      "human-verified",
      {
        eventId: "neg-5",
        runId: "r1",
        producerSeq: 1,
        occurredAt: "2026-12-06T01:00:00Z",
        eventType: "external.run.started",
        payload: { runState: "running", human_verified: true },
      },
    ],
    [
      "done-claim",
      {
        eventId: "neg-6",
        runId: "r1",
        producerSeq: 1,
        occurredAt: "2026-12-06T01:00:00Z",
        eventType: "external.run.status_reported",
        payload: { runState: "done" },
      },
    ],
    [
      "bad-date",
      {
        eventId: "neg-7",
        runId: "r1",
        producerSeq: 1,
        occurredAt: "2026-02-30T01:00:00Z",
        eventType: "external.run.started",
        payload: { runState: "running" },
      },
    ],
  ]) {
    const r = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
      headers: { authorization: `Bearer ${execToken}` },
      body: badBody,
    });
    assert.equal(r.status, 400, `Expected 400 for ${label}, got ${r.status}`);
  }

  const extOnOwner = await reqJson(BASE1, "POST", "/v1/sessions", {
    headers: { authorization: `Bearer ${execToken}` },
    body: { issueId: ISSUE_ID },
  });
  assert.equal(extOnOwner.status, 403);
  assert.equal(srv1.db.prepare("SELECT count(*) AS cnt FROM trace_events").get().cnt, 0);
  record("B2-Forgery-CrossSession-Schema-Rejections", { checked: 8, persistedRowsAfter: 0 });

  // 4. R3 Lifecycle: Run 1 start -> artifact v1 -> out-of-order seq 4 then 3 -> 20x concurrency -> conflict -> seq conflict -> terminal -> stale -> Run 2
  const T0 = "2026-12-06T01:00:00.000Z";
  const rStart = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: { authorization: `Bearer ${execToken}`, "x-workhub-test-now": T0 },
    body: {
      eventId: "evt-exec-1",
      runId: "run-exec-1",
      producerSeq: 1,
      occurredAt: T0,
      eventType: "external.run.started",
      payload: { runState: "running" },
    },
  });
  assert.equal(rStart.status, 200);

  const rArt1 = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: { authorization: `Bearer ${execToken}`, "x-workhub-test-now": "2026-12-06T01:01:00.000Z" },
    body: {
      eventId: "evt-exec-2",
      runId: "run-exec-1",
      producerSeq: 2,
      occurredAt: "2026-12-06T01:01:00Z",
      eventType: "external.artifact.published",
      artifactMetadata: {
        artifactVersionId: "art-v1",
        label: "Synthetic Draft v1",
        sha256: "1111111111111111111111111111111111111111111111111111111111111111",
        mediaType: "text/markdown",
      },
      payload: { artifactVersionId: "art-v1" },
    },
  });
  assert.equal(rArt1.status, 200);
  assert.equal(rArt1.json.event.artifactVersion.digestBasis, "agent_reported");

  // Out-of-order: seq 4 (waiting) BEFORE seq 3 (heartbeat)
  const rSeq4 = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: { authorization: `Bearer ${execToken}`, "x-workhub-test-now": "2026-12-06T01:02:00.000Z" },
    body: {
      eventId: "evt-exec-4",
      runId: "run-exec-1",
      producerSeq: 4,
      occurredAt: "2026-12-06T01:02:00Z",
      eventType: "external.run.status_reported",
      payload: { runState: "waiting", progressSummary: "Waiting on check" },
    },
  });
  assert.equal(rSeq4.status, 200);
  assert.equal(rSeq4.json.runProjectionApplied, true);

  const rSeq3 = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: { authorization: `Bearer ${execToken}`, "x-workhub-test-now": "2026-12-06T01:02:05.000Z" },
    body: {
      eventId: "evt-exec-3",
      runId: "run-exec-1",
      producerSeq: 3,
      occurredAt: "2026-12-06T01:01:30Z",
      eventType: "external.run.heartbeat",
      payload: { runState: "running", progressSummary: "Late running heartbeat" },
    },
  });
  assert.equal(rSeq3.status, 200);
  assert.equal(rSeq3.json.runProjectionApplied, false);
  assert.equal(rSeq3.json.domainEffectApplied, false);

  const runAfterOoo = srv1.db
    .prepare("SELECT run_state, highest_producer_seq, sequence_gaps_json FROM external_runs WHERE run_id = ?")
    .get("run-exec-1");
  assert.equal(runAfterOoo.run_state, "waiting");
  assert.equal(runAfterOoo.highest_producer_seq, 4);
  assert.deepEqual(JSON.parse(runAfterOoo.sequence_gaps_json), []);

  // 20x concurrent identical requests
  const dupPayload = {
    eventId: "evt-exec-5-dup",
    runId: "run-exec-1",
    producerSeq: 5,
    occurredAt: "2026-12-06T01:03:00Z",
    eventType: "external.run.heartbeat",
    payload: { runState: "running", progressSummary: "Concurrent step" },
  };
  const dupResponses = await Promise.all(
    Array.from({ length: 20 }, (_, idx) =>
      reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
        headers: {
          authorization: `Bearer ${execToken}`,
          "x-workhub-test-now": `2026-12-06T01:03:${String(idx).padStart(2, "0")}.000Z`,
        },
        body: dupPayload,
      })
    )
  );
  assert.ok(dupResponses.every((r) => r.status === 200));
  assert.equal(dupResponses.filter((r) => r.json.idempotent === false).length, 1);
  assert.equal(
    srv1.db.prepare("SELECT count(*) AS cnt FROM trace_events WHERE event_id = ?").get("evt-exec-5-dup").cnt,
    1
  );

  // Same eventId, different payload -> 409
  const idConflict = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: { authorization: `Bearer ${execToken}` },
    body: { ...dupPayload, payload: { runState: "blocked", progressSummary: "Tampered" } },
  });
  assert.equal(idConflict.status, 409);
  assert.equal(idConflict.json.error, "event_id_conflict");

  // 2x concurrent seq=6 race -> 200 + 409
  const seqRace = await Promise.all([
    reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
      headers: { authorization: `Bearer ${execToken}` },
      body: {
        eventId: "evt-exec-6a",
        runId: "run-exec-1",
        producerSeq: 6,
        occurredAt: "2026-12-06T01:04:00Z",
        eventType: "external.run.heartbeat",
        payload: { runState: "running" },
      },
    }),
    reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
      headers: { authorization: `Bearer ${execToken}` },
      body: {
        eventId: "evt-exec-6b",
        runId: "run-exec-1",
        producerSeq: 6,
        occurredAt: "2026-12-06T01:04:00Z",
        eventType: "external.run.heartbeat",
        payload: { runState: "waiting" },
      },
    }),
  ]);
  assert.deepEqual(seqRace.map((r) => r.status).sort(), [200, 409]);
  assert.equal(
    srv1.db.prepare("SELECT count(*) AS cnt FROM trace_events WHERE run_id = ? AND producer_seq = 6").get("run-exec-1").cnt,
    1
  );

  // Request review & complete run-exec-1
  const rReqRev = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: { authorization: `Bearer ${execToken}`, "x-workhub-test-now": "2026-12-06T01:04:30.000Z" },
    body: {
      eventId: "evt-exec-7",
      runId: "run-exec-1",
      producerSeq: 7,
      occurredAt: "2026-12-06T01:04:30Z",
      eventType: "external.review.requested",
      payload: { artifactVersionId: "art-v1", summary: "Ready for review" },
    },
  });
  assert.equal(rReqRev.status, 200);

  const rDone = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: { authorization: `Bearer ${execToken}`, "x-workhub-test-now": "2026-12-06T01:05:00.000Z" },
    body: {
      eventId: "evt-exec-8",
      runId: "run-exec-1",
      producerSeq: 8,
      occurredAt: "2026-12-06T01:05:00Z",
      eventType: "external.run.status_reported",
      payload: { runState: "completed_reported", progressSummary: "Draft v1 finished" },
    },
  });
  assert.equal(rDone.status, 200);

  const rLateAfterTerm = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: { authorization: `Bearer ${execToken}`, "x-workhub-test-now": "2026-12-06T01:06:00.000Z" },
    body: {
      eventId: "evt-exec-9-late",
      runId: "run-exec-1",
      producerSeq: 9,
      occurredAt: "2026-12-06T01:06:00Z",
      eventType: "external.run.heartbeat",
      payload: { runState: "running" },
    },
  });
  assert.equal(rLateAfterTerm.status, 409);

  // Second run in SAME session
  const rRun2 = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: { authorization: `Bearer ${execToken}`, "x-workhub-test-now": "2026-12-06T01:06:30.000Z" },
    body: {
      eventId: "evt-exec2-1",
      runId: "run-exec-2",
      producerSeq: 1,
      occurredAt: "2026-12-06T01:06:30Z",
      eventType: "external.run.started",
      payload: { runState: "running" },
    },
  });
  assert.equal(rRun2.status, 200);

  const staleCheck = await reqJson(BASE1, "GET", `/v1/issues/${ISSUE_ID}/external-runs`, {
    headers: { ...OWNER_HEADERS, "x-workhub-test-now": "2026-12-06T03:00:00.000Z" },
  });
  assert.equal(staleCheck.status, 200);
  const run1View = staleCheck.json.runs.find((r) => r.runId === "run-exec-1");
  const run2View = staleCheck.json.runs.find((r) => r.runId === "run-exec-2");
  assert.equal(run1View.effectiveRunState, "completed_reported");
  assert.equal(run2View.effectiveRunState, "stale");
  assert.equal(staleCheck.json.paperclipIssue.taskState, "in_progress");
  record("B2-Concurrency-Idempotency-OutOfOrder-MultiRun-Stale", {
    run1State: run1View.effectiveRunState,
    run2StateAtT2h: run2View.effectiveRunState,
  });

  // 5. R1 & R4: AI Reviewer vs Human Review/Approval & Version Binding
  const execTryAiRev = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: { authorization: `Bearer ${execToken}` },
    body: {
      eventId: "evt-bad-airev",
      runId: "run-exec-2",
      occurredAt: "2026-12-06T01:07:00Z",
      eventType: "ai.review.recorded",
      payload: { artifactVersionId: "art-v1", recommendation: "go", summary: "self-approve" },
    },
  });
  assert.equal(execTryAiRev.status, 403);

  const aiRevOk = await reqJson(BASE1, "POST", `/v1/sessions/${revSessId}/events`, {
    headers: { authorization: `Bearer ${revToken}`, "x-workhub-test-now": "2026-12-06T01:07:30.000Z" },
    body: {
      eventId: "evt-airev-1",
      runId: "run-rev-1",
      occurredAt: "2026-12-06T01:07:30Z",
      eventType: "ai.review.recorded",
      payload: {
        artifactVersionId: "art-v1",
        recommendation: "conditional_go",
        summary: "Draft v1 meets criteria with minor note.",
        defects: [{ severity: "minor", title: "Clarify scope note" }],
      },
    },
  });
  assert.equal(aiRevOk.status, 200);

  const aiTryApprove = await reqJson(BASE1, "POST", `/v1/artifact-versions/art-v1/approvals`, {
    headers: { authorization: `Bearer ${revToken}` },
    body: { eventId: "evt-bad-app", occurredAt: "2026-12-06T01:08:00Z", decision: "approved", explicitConfirmation: true },
  });
  assert.equal(aiTryApprove.status, 403);

  const noConfirm = await reqJson(BASE1, "POST", `/v1/artifact-versions/art-v1/approvals`, {
    headers: OWNER_HEADERS,
    body: { eventId: "evt-bad-app2", occurredAt: "2026-12-06T01:08:05Z", decision: "approved" },
  });
  assert.equal(noConfirm.status, 400);

  const humRev = await reqJson(BASE1, "POST", `/v1/artifact-versions/art-v1/reviews`, {
    headers: OWNER_HEADERS,
    body: { eventId: "evt-humrev-1", occurredAt: "2026-12-06T01:08:10Z", decision: "accepted", comment: "Reviewed v1" },
  });
  assert.equal(humRev.status, 201);

  const humApp = await reqJson(BASE1, "POST", `/v1/artifact-versions/art-v1/approvals`, {
    headers: OWNER_HEADERS,
    body: {
      eventId: "evt-humapp-1",
      occurredAt: "2026-12-06T01:08:20Z",
      decision: "approved",
      comment: "Approved v1",
      explicitConfirmation: true,
    },
  });
  assert.equal(humApp.status, 201);
  assert.equal(humApp.json.event.actor.principalId, OWNER_CONFIG.ownerId);

  const rArt2 = await reqJson(BASE1, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: { authorization: `Bearer ${execToken}`, "x-workhub-test-now": "2026-12-06T01:09:00.000Z" },
    body: {
      eventId: "evt-exec2-2",
      runId: "run-exec-2",
      producerSeq: 2,
      occurredAt: "2026-12-06T01:09:00Z",
      eventType: "external.artifact.published",
      artifactMetadata: { artifactVersionId: "art-v2", label: "Synthetic Draft v2" },
      payload: { artifactVersionId: "art-v2" },
    },
  });
  assert.equal(rArt2.status, 200);

  const artCheck = await reqJson(BASE1, "GET", `/v1/issues/${ISSUE_ID}/external-runs`, { headers: OWNER_HEADERS });
  const v1 = artCheck.json.artifactVersions.find((a) => a.artifactVersionId === "art-v1");
  const v2 = artCheck.json.artifactVersions.find((a) => a.artifactVersionId === "art-v2");
  assert.equal(v1.aiReviewState, "reviewed");
  assert.equal(v1.approvalState, "approved");
  assert.equal(v2.approvalState, "pending");
  record("B2-R1-R4-AI-Review-And-Version-Approval-Isolation", {
    v1Approval: v1.approvalState,
    v2Approval: v2.approvalState,
  });

  // 6. R2 Human Task-level Trace without session/run/producerSeq
  const humProg = await reqJson(BASE1, "POST", `/v1/issues/${ISSUE_ID}/human-events`, {
    headers: OWNER_HEADERS,
    body: {
      eventId: "evt-hum-prog-1",
      occurredAt: "2026-12-06T01:10:00Z",
      eventType: "human.task.progress_recorded",
      payload: { summary: "Manual review in ChatGPT completed", statusNote: "Proceed to CLI test" },
    },
  });
  assert.equal(humProg.status, 201);
  assert.equal(humProg.json.event.producerSeq, undefined);
  assert.equal(humProg.json.event.externalSessionId, undefined);

  const humHandoff = await reqJson(BASE1, "POST", `/v1/issues/${ISSUE_ID}/human-events`, {
    headers: OWNER_HEADERS,
    body: {
      eventId: "evt-hum-hand-1",
      occurredAt: "2026-12-06T01:10:10Z",
      eventType: "human.task.handoff_recorded",
      payload: { fromParticipant: "codex-mock", toParticipant: "astra-reviewer-mock", summary: "Handoff for v2 check" },
    },
  });
  assert.equal(humHandoff.status, 201);
  record("B2-R2-Human-Task-Level-Trace", { progressEventId: "evt-hum-prog-1", handoffEventId: "evt-hum-hand-1" });

  // 7. Revoke AI Reviewer session -> subsequent event must return 401
  const revokeRes = await reqJson(BASE1, "POST", `/v1/sessions/${revSessId}/revoke`, {
    headers: OWNER_HEADERS,
    body: {},
  });
  assert.equal(revokeRes.status, 200);
  const afterRevoke = await reqJson(BASE1, "POST", `/v1/sessions/${revSessId}/events`, {
    headers: { authorization: `Bearer ${revToken}` },
    body: {
      eventId: "evt-revoked-attempt",
      runId: "run-rev-1",
      occurredAt: "2026-12-06T01:11:00Z",
      eventType: "ai.review.recorded",
      payload: { artifactVersionId: "art-v2", recommendation: "go", summary: "should fail" },
    },
  });
  assert.equal(afterRevoke.status, 401);
  assert.equal(afterRevoke.json.error, "session_revoked");
  record("B2-Session-Revocation", { revSessId, statusAfterRevoke: afterRevoke.status });

  // 8. B2-4 Universal CLI Prototype test (WORKHUB_TOKEN via env, NOT plaintext CLI arg!)
  const { stdout: cliOut } = await execFileAsync(
    "cmd.exe",
    [
      "/c",
      WORKHUB_CMD,
      "report",
      "--url",
      BASE1,
      "--session-id",
      execSessId,
      "--run-id",
      "run-exec-2",
      "--seq",
      "3",
      "--status",
      "waiting_review",
      "--artifact-version",
      "art-v2",
      "--summary",
      "CLI prototype requested review for v2",
    ],
    { encoding: "utf8", env: { ...process.env, WORKHUB_TOKEN: execToken } }
  );
  const cliJson = JSON.parse(cliOut);
  assert.equal(cliJson.event.eventType, "external.review.requested");
  record("B2-4-Universal-CLI-Prototype", { eventId: cliJson.event.eventId, eventType: cliJson.event.eventType });

  // 9. Restart WorkHub server and verify persistence
  await srv1.close();
  srv1 = createWorkHubServer({
    port: 3218,
    dbPath: DB_PATH,
    logPath: LOG_PATH,
    paperclipUrl: PAPERCLIP_URL,
    staleTtlMs: 30_000,
    allowTestClock: true,
  });
  info1 = await srv1.start();

  const postRestart = await reqJson(BASE1, "GET", `/v1/issues/${ISSUE_ID}/external-runs`, { headers: OWNER_HEADERS });
  assert.equal(postRestart.status, 200);
  const revSessAfter = postRestart.json.sessions.find((s) => s.sessionId === revSessId);
  assert.ok(revSessAfter.revokedAt);
  assert.equal(postRestart.json.artifactVersions.find((a) => a.artifactVersionId === "art-v1").approvalState, "approved");

  // 10. Full backup export, scoped read-only export check, tamper conflict detection, isolated empty-DB restore & VACUUM INTO backup
  const scopedExportRes = await reqJson(BASE1, "GET", `/v1/traces/export?companyId=${COMPANY_ID}`, {
    headers: OWNER_HEADERS,
  });
  assert.equal(scopedExportRes.status, 200);
  assert.equal(scopedExportRes.json.manifest.exportScope, "company_filtered_readonly");
  assert.equal(scopedExportRes.json.manifest.restorable, false);

  const exportRes = await reqJson(BASE1, "GET", `/v1/traces/export`, {
    headers: OWNER_HEADERS,
  });
  assert.equal(exportRes.status, 200);
  const bundle = exportRes.json;
  assert.equal(bundle.format, "aiworkhub.trace-bundle.v0.2.1-v0.1");
  assert.equal(bundle.manifest.exportScope, "full_backup");
  assert.equal(bundle.manifest.restorable, true);
  const lines = bundle.traceJsonl.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, bundle.manifest.eventCount);
  for (const evt of lines) {
    const chk = validateCanonicalTrace(evt);
    assert.equal(chk.ok, true, `Exported event ${evt.eventId} failed validation: ${JSON.stringify(chk.errors)}`);
  }
  assert.equal(bundle.traceJsonl.includes("wh_ext_"), false);
  assert.equal(bundle.traceJsonl.includes("wh_own_"), false);
  assert.equal(bundle.traceJsonl.includes("secret_param"), false);
  writeFileSync(BUNDLE_PATH, JSON.stringify(bundle, null, 2));

  const valSame = await reqJson(BASE1, "POST", "/v1/traces/restore/validate", { headers: OWNER_HEADERS, body: bundle });
  assert.equal(valSame.status, 200);
  assert.equal(valSame.json.idempotentSkips, bundle.manifest.eventCount);
  assert.equal(valSame.json.conflicts.length, 0);

  // Tamper one event's occurredAt and update traceJsonlSha256 -> conflict detected
  const tamperedLines = [...lines];
  tamperedLines[0] = { ...tamperedLines[0], occurredAt: "2026-12-06T00:59:59Z" };
  const tamperedJsonl = `${tamperedLines.map((e) => JSON.stringify(e)).join("\n")}\n`;
  const tamperedBundle = {
    ...bundle,
    traceJsonl: tamperedJsonl,
    manifest: { ...bundle.manifest, traceJsonlSha256: sha256Hex(tamperedJsonl) },
  };
  const valTampered = await reqJson(BASE1, "POST", "/v1/traces/restore/validate", {
    headers: OWNER_HEADERS,
    body: tamperedBundle,
  });
  assert.equal(valTampered.status, 409);
  assert.equal(valTampered.json.valid, false);
  assert.equal(valTampered.json.conflicts.length, 1);

  // Scoped company-filtered export MUST be rejected on restore
  const valScoped = await reqJson(BASE1, "POST", "/v1/traces/restore/validate", {
    headers: OWNER_HEADERS,
    body: scopedExportRes.json,
  });
  assert.equal(valScoped.status, 400);
  assert.equal(valScoped.json.error, "scoped_bundle_restore_not_supported");

  // Restore into completely EMPTY second WorkHub instance
  const srv2 = createWorkHubServer({
    port: 3219,
    dbPath: RESTORE_DB_PATH,
    logPath: RESTORE_LOG_PATH,
    paperclipUrl: PAPERCLIP_URL,
    bootstrapOwner: OWNER_CONFIG,
  });
  await srv2.start();
  try {
    const RESTORE_HEADERS = await loginOwner("http://127.0.0.1:3219");
    const valEmpty = await reqJson("http://127.0.0.1:3219", "POST", "/v1/traces/restore/validate", {
      headers: RESTORE_HEADERS,
      body: bundle,
    });
    assert.equal(valEmpty.status, 200);
    assert.equal(valEmpty.json.toInsert, bundle.manifest.eventCount);

    const applyRes = await reqJson("http://127.0.0.1:3219", "POST", "/v1/traces/restore/apply", {
      headers: RESTORE_HEADERS,
      body: bundle,
    });
    assert.equal(applyRes.status, 200);
    assert.equal(applyRes.json.insertedEvents, bundle.manifest.eventCount);

    const restoredView = await reqJson("http://127.0.0.1:3219", "GET", `/v1/issues/${ISSUE_ID}/external-runs`, {
      headers: RESTORE_HEADERS,
    });
    assert.equal(restoredView.status, 200);
    assert.equal(restoredView.json.events.length, bundle.manifest.eventCount);
    assert.equal(restoredView.json.artifactVersions.find((a) => a.artifactVersionId === "art-v1").approvalState, "approved");
    assert.equal(
      restoredView.json.sessions.find((s) => s.sessionId === execSessId).authState,
      "needs_reauthorization"
    );
  } finally {
    await srv2.close();
  }

  const bkRes = await reqJson(BASE1, "POST", "/v1/admin/backup", {
    headers: OWNER_HEADERS,
    body: { backupPath: BACKUP_DB_PATH },
  });
  assert.equal(bkRes.status, 200);
  const bkDb = new DatabaseSync(BACKUP_DB_PATH);
  const integrity = bkDb.prepare("PRAGMA integrity_check").get();
  const bkEvents = bkDb.prepare("SELECT count(*) AS cnt FROM trace_events").get().cnt;
  bkDb.close();
  assert.equal(integrity.integrity_check, "ok");
  assert.equal(bkEvents, bundle.manifest.eventCount);
  record("B2-R6-Restart-Export-Conflict-IsolatedRestore-Backup", {
    exportedEvents: bundle.manifest.eventCount,
    backupIntegrity: integrity.integrity_check,
  });

  const finalRuns = await getPaperclipHeartbeatCount();
  assert.equal(finalRuns - initialRuns, 0);

  const logContent = readFileSync(LOG_PATH, "utf8");
  assert.equal(logContent.includes("wh_ext_"), false);
  assert.equal(logContent.includes("wh_own_"), false);
  assert.equal(logContent.includes(OWNER_CONFIG.password), false);
  assert.equal(logContent.includes("Tampered"), false);
  record("B2-R5-Paperclip-Scheduler-Isolation-And-Log-Hygiene", {
    heartbeatRunsDelta: finalRuns - initialRuns,
    logLines: logContent.trim().split("\n").length,
  });

  writeFileSync(
    REPORT_PATH,
    JSON.stringify({ verifiedAt: new Date().toISOString(), totalPassed: results.length, results }, null, 2)
  );
  console.log(`\nALL ${results.length} INTEGRATION REGRESSION SUITES PASSED!`);
} finally {
  await srv1.close();
}
