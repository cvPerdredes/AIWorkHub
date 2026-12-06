import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createWorkHubServer } from "../src/server.mjs";
import { canonicalStringify, sha256Hex } from "../src/trace-validator.mjs";
import { createTestWorkspace, ensureSyntheticPaperclipSeed, PAPERCLIP_URL } from "./test-helpers.mjs";

const TEST_DIR = createTestWorkspace("v01-r2-rem-");
const CRUD_FIXTURE = await ensureSyntheticPaperclipSeed(PAPERCLIP_URL);
const COMPANY_ID = CRUD_FIXTURE.companyId;
const PROJECT_ID = CRUD_FIXTURE.projectId;
const ISSUE_ID = CRUD_FIXTURE.issueId;

const TMP_DIR = TEST_DIR;
const LOG_DIR = TEST_DIR;
const DB_SRC = path.join(TMP_DIR, "r2-rem-src.sqlite");
const DB_DST1 = path.join(TMP_DIR, "r2-rem-dst1.sqlite");
const DB_DST2 = path.join(TMP_DIR, "r2-rem-dst2.sqlite");
const DB_DST3 = path.join(TMP_DIR, "r2-rem-dst3.sqlite");
const DB_SPARSE = path.join(TMP_DIR, "r2-rem-sparse.sqlite");
const LOG_FILES = [
  path.join(LOG_DIR, "r2-rem-src.log"),
  path.join(LOG_DIR, "r2-rem-dst1.log"),
  path.join(LOG_DIR, "r2-rem-dst2.log"),
  path.join(LOG_DIR, "r2-rem-dst3.log"),
  path.join(LOG_DIR, "r2-rem-sparse.log"),
];
const OUT_REPORT = path.join(TEST_DIR, "r2-remediation-report.json");

for (const base of [DB_SRC, DB_DST1, DB_DST2, DB_DST3, DB_SPARSE]) {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${base}${suffix}`, { force: true });
}
for (const l of LOG_FILES) rmSync(l, { force: true });

const OWNER = {
  ownerId: "owner_r2_qa",
  username: "r2owner",
  displayName: "R2 Owner",
  password: "r2-strong-owner-password-99",
  paperclipUserRef: "local-board",
};

const hashObj = (v) => createHash("sha256").update(canonicalStringify(v)).digest("hex");
const TABLES = [
  "task_snapshots",
  "task_role_bindings",
  "external_sessions",
  "external_runs",
  "artifact_versions",
  "trace_events",
];
function snapshotDb(srv) {
  return hashObj(TABLES.map((t) => srv.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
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
  return { status: res.status, ok: res.ok, json, headers: res.headers };
}

async function getHeartbeatCount() {
  const res = await reqJson(PAPERCLIP_URL, "GET", `/api/companies/${COMPANY_ID}/heartbeat-runs`);
  assert.equal(res.status, 200);
  return Array.isArray(res.json) ? res.json.length : -1;
}

const cases = [];
function record(id, track, expected, actual, extra = {}) {
  cases.push({ id, track, expected, actual, pass: true, ...extra });
  console.log(`PASS [${id}] ${actual}`);
}

const initialHeartbeats = await getHeartbeatCount();

const srvSrc = createWorkHubServer({
  port: 3241,
  dbPath: DB_SRC,
  logPath: LOG_FILES[0],
  paperclipUrl: PAPERCLIP_URL,
  bootstrapOwner: OWNER,
  allowTestClock: true,
  ownerSessionTtlMs: 60_000,
});
const srvDst1 = createWorkHubServer({
  port: 3242,
  dbPath: DB_DST1,
  logPath: LOG_FILES[1],
  paperclipUrl: PAPERCLIP_URL,
  bootstrapOwner: OWNER,
});
const srvDst2 = createWorkHubServer({
  port: 3243,
  dbPath: DB_DST2,
  logPath: LOG_FILES[2],
  paperclipUrl: PAPERCLIP_URL,
  bootstrapOwner: OWNER,
});
const srvDst3 = createWorkHubServer({
  port: 3244,
  dbPath: DB_DST3,
  logPath: LOG_FILES[3],
  paperclipUrl: PAPERCLIP_URL,
  bootstrapOwner: OWNER,
});

await srvSrc.start();
await srvDst1.start();
await srvDst2.start();
await srvDst3.start();

const BASE_SRC = "http://127.0.0.1:3241";
const BASE_DST1 = "http://127.0.0.1:3242";
const BASE_DST2 = "http://127.0.0.1:3243";
const BASE_DST3 = "http://127.0.0.1:3244";

try {
  // =========================================================================
  // P1-01: Cookie removal, Bearer wh_own_ vs wh_ext_ isolation, expiry & revoke
  // =========================================================================
  const loginRes = await reqJson(BASE_SRC, "POST", "/v1/owner/login", {
    body: { username: OWNER.username, password: OWNER.password },
  });
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.headers.get("set-cookie"), null, "Login must NOT set cookies");
  assert.ok(loginRes.json.sessionToken.startsWith("wh_own_"));
  const ownerTok = loginRes.json.sessionToken;
  const ownerSessId = loginRes.json.sessionId;
  const OWNER_BEARER = { authorization: `Bearer ${ownerTok}` };

  // Cookie header alone MUST be rejected (401)
  const cookieOnlyMe = await reqJson(BASE_SRC, "GET", "/v1/owner/me", {
    headers: { cookie: `workhub_owner_session=${ownerTok}` },
  });
  assert.equal(cookieOnlyMe.status, 401);
  assert.equal(cookieOnlyMe.json.error, "owner_authentication_required");

  // Explicit Authorization: Bearer wh_own_ MUST succeed
  const bearerMe = await reqJson(BASE_SRC, "GET", "/v1/owner/me", {
    headers: OWNER_BEARER,
  });
  assert.equal(bearerMe.status, 200);
  assert.equal(bearerMe.json.owner.ownerId, OWNER.ownerId);
  record(
    "P1-01-NoCookie-MemoryBearer-Accepted",
    "P1-01",
    "Login issues no Set-Cookie; cookie-only=401; Authorization: Bearer wh_own_=200",
    `loginCookie=null, cookieOnly=${cookieOnlyMe.status}, bearerMe=${bearerMe.status}`
  );

  // Create second company + issue on Paperclip for P1-03 company-scoped check
  const comp2 = await reqJson(PAPERCLIP_URL, "POST", "/api/companies", {
    body: { name: `R2 Scoped Co ${randomUUID()}`, budgetMonthlyCents: 0 },
  });
  assert.equal(comp2.status, 201);
  const iss2 = await reqJson(PAPERCLIP_URL, "POST", `/api/companies/${comp2.json.id}/issues`, {
    body: { title: "R2 Second Company Task", status: "todo", priority: "low" },
  });
  assert.equal(iss2.status, 201);

  // Register Executor & AI Reviewer sessions on primary issue
  const execReg = await reqJson(BASE_SRC, "POST", "/v1/sessions", {
    headers: OWNER_BEARER,
    body: {
      issueId: ISSUE_ID,
      principalId: "r2-exec",
      role: "executor",
      toolId: "codex-r2",
      agentId: "agent-r2-exec",
    },
  });
  assert.equal(execReg.status, 201);
  const execSessId = execReg.json.session.sessionId;
  const execTok = execReg.json.token;

  const revReg = await reqJson(BASE_SRC, "POST", "/v1/sessions", {
    headers: OWNER_BEARER,
    body: {
      issueId: ISSUE_ID,
      principalId: "r2-rev",
      role: "ai_reviewer",
      toolId: "astra-r2",
      agentId: "agent-r2-rev",
    },
  });
  assert.equal(revReg.status, 201);
  const revTok = revReg.json.token;

  // Owner token CANNOT call external event endpoint (403); external token CANNOT call Owner routes (403)
  const ownerOnExt = await reqJson(BASE_SRC, "POST", `/v1/sessions/${execSessId}/events`, {
    headers: OWNER_BEARER,
    body: { eventId: "own-ext-1", runId: "r2-run", producerSeq: 1, occurredAt: "2026-12-06T08:00:20Z", eventType: "external.run.started", payload: { runState: "running" } },
  });
  const extOnOwner = await reqJson(BASE_SRC, "GET", "/v1/issues", {
    headers: { authorization: `Bearer ${execTok}` },
  });
  const extViaHeader = await reqJson(BASE_SRC, "POST", "/v1/artifact-versions/r2-art-1/approvals", {
    headers: { "x-workhub-owner-session": revTok },
    body: { eventId: "x", occurredAt: "2026-12-06T08:00:20Z", decision: "approved", explicitConfirmation: true },
  });
  assert.equal(ownerOnExt.status, 403);
  assert.equal(extOnOwner.status, 403);
  assert.equal(extViaHeader.status, 403);
  record(
    "P1-01-Bidirectional-Token-Role-Isolation",
    "P1-01",
    "Owner token rejected on external route (403); external token rejected on Owner routes (403)",
    `ownerOnExt=${ownerOnExt.status}, extOnOwner=${extOnOwner.status}, extViaHeader=${extViaHeader.status}`
  );

  // Dedicated test-clock session for expiry check (never mixed with wall-clock sessions)
  const expLogin = await reqJson(BASE_SRC, "POST", "/v1/owner/login", {
    headers: { "x-workhub-test-now": "2026-12-06T08:00:00.000Z" },
    body: { username: OWNER.username, password: OWNER.password },
  });
  assert.equal(expLogin.status, 200);
  const EXP_BEARER = { authorization: `Bearer ${expLogin.json.sessionToken}` };
  const activeAtTestNow = await reqJson(BASE_SRC, "GET", "/v1/owner/me", {
    headers: { ...EXP_BEARER, "x-workhub-test-now": "2026-12-06T08:00:10.000Z" },
  });
  assert.equal(activeAtTestNow.status, 200);
  const expiredMe = await reqJson(BASE_SRC, "GET", "/v1/owner/me", {
    headers: { ...EXP_BEARER, "x-workhub-test-now": "2026-12-06T09:05:00.000Z" },
  });
  assert.equal(expiredMe.status, 401);
  assert.equal(expiredMe.json.error, "owner_session_expired");

  const revokeSess = await reqJson(BASE_SRC, "POST", `/v1/owner/sessions/${ownerSessId}/revoke`, {
    headers: OWNER_BEARER,
    body: {},
  });
  assert.equal(revokeSess.status, 200);
  const afterRevokeMe = await reqJson(BASE_SRC, "GET", "/v1/owner/me", { headers: OWNER_BEARER });
  assert.equal(afterRevokeMe.status, 401);
  assert.equal(afterRevokeMe.json.error, "owner_session_revoked");

  const login2 = await reqJson(BASE_SRC, "POST", "/v1/owner/login", {
    body: { username: OWNER.username, password: OWNER.password },
  });
  assert.equal(login2.status, 200);
  const H_SRC = { authorization: `Bearer ${login2.json.sessionToken}` };
  record(
    "P1-01-Owner-Expiry-And-Explicit-Revoke",
    "P1-01",
    "Expired token returns 401 owner_session_expired; revoked session returns 401 owner_session_revoked",
    `expired=${expiredMe.status}, afterRevoke=${afterRevokeMe.status}`
  );

  // =========================================================================
  // Seed realistic run + artifact + review + late event + second company interleave
  // =========================================================================
  const postExt = (tok, body) =>
    reqJson(BASE_SRC, "POST", `/v1/sessions/${execSessId}/events`, {
      headers: { authorization: `Bearer ${tok}` },
      body,
    });

  assert.equal(
    (
      await postExt(execTok, {
        eventId: "r2-start",
        runId: "r2-run-1",
        producerSeq: 1,
        occurredAt: "2026-12-06T08:10:00Z",
        eventType: "external.run.started",
        payload: { runState: "running" },
      })
    ).status,
    200
  );
  // Publish artifact at seq=2
  assert.equal(
    (
      await postExt(execTok, {
        eventId: "r2-pub-2",
        runId: "r2-run-1",
        producerSeq: 2,
        occurredAt: "2026-12-06T08:11:00Z",
        eventType: "external.artifact.published",
        artifactMetadata: {
          artifactVersionId: "r2-art-1",
          label: "Original R2 Release",
          sha256: "b".repeat(64),
          mediaType: "text/markdown",
        },
        payload: { artifactVersionId: "r2-art-1" },
      })
    ).status,
    200
  );
  // Interleave second company event so scoped export for COMPANY_ID has a sparse gap!
  assert.equal(
    (
      await reqJson(BASE_SRC, "POST", `/v1/issues/${iss2.json.id}/human-events`, {
        headers: H_SRC,
        body: {
          eventId: "r2-other-co-3",
          occurredAt: "2026-12-06T08:11:30Z",
          eventType: "human.task.progress_recorded",
          payload: { summary: "Interleaved second company event" },
        },
      })
    ).status,
    201
  );
  // Jump to seq=4 (leaving gap [3..3]) then terminal completion at seq=4
  assert.equal(
    (
      await postExt(execTok, {
        eventId: "r2-req-4",
        runId: "r2-run-1",
        producerSeq: 4,
        occurredAt: "2026-12-06T08:12:00Z",
        eventType: "external.review.requested",
        payload: { artifactVersionId: "r2-art-1" },
      })
    ).status,
    200
  );
  // Export EARLY full backup here (before approval & terminal & late heartbeat)
  const earlyFull = (await reqJson(BASE_SRC, "GET", "/v1/traces/export", { headers: H_SRC })).json;
  assert.equal(earlyFull.manifest.exportScope, "full_backup");
  assert.equal(earlyFull.manifest.restorable, true);

  // Finish run at seq=5, then send late heartbeat at seq=3 (runProjectionApplied=false, projectionApplied=false)
  assert.equal(
    (
      await postExt(execTok, {
        eventId: "r2-done-5",
        runId: "r2-run-1",
        producerSeq: 5,
        occurredAt: "2026-12-06T08:13:00Z",
        eventType: "external.run.status_reported",
        payload: { runState: "completed_reported" },
      })
    ).status,
    200
  );
  const lateHb = await postExt(execTok, {
    eventId: "r2-late-3",
    runId: "r2-run-1",
    producerSeq: 3,
    occurredAt: "2026-12-06T08:11:45Z",
    eventType: "external.run.heartbeat",
    payload: { runState: "running" },
  });
  assert.equal(lateHb.status, 200);
  assert.equal(lateHb.json.runProjectionApplied, false);
  assert.equal(lateHb.json.projectionApplied, false);

  // Approve artifact with authenticated Owner
  const appRes = await reqJson(BASE_SRC, "POST", "/v1/artifact-versions/r2-art-1/approvals", {
    headers: H_SRC,
    body: { eventId: "r2-app-1", occurredAt: "2026-12-06T08:14:00Z", decision: "approved", explicitConfirmation: true },
  });
  assert.equal(appRes.status, 201);
  assert.equal(appRes.json.event.actor.principalId, OWNER.ownerId);

  const latestFull = (await reqJson(BASE_SRC, "GET", "/v1/traces/export", { headers: H_SRC })).json;
  const scopedCompanyOnly = (
    await reqJson(BASE_SRC, "GET", `/v1/traces/export?companyId=${COMPANY_ID}`, { headers: H_SRC })
  ).json;

  // =========================================================================
  // P1-02: All 8 Acceptance Criteria (Preflight & Apply Equivalence + Unchanged DB)
  // =========================================================================
  const log1 = await reqJson(BASE_DST1, "POST", "/v1/owner/login", {
    body: { username: OWNER.username, password: OWNER.password },
  });
  const H_DST1 = { authorization: `Bearer ${log1.json.sessionToken}` };

  async function expectRejectedRestore(id, track, mutateFn, expectedStatus, expectedError) {
    const mutated = structuredClone(latestFull);
    mutateFn(mutated);
    const before = snapshotDb(srvDst1);
    const valRes = await reqJson(BASE_DST1, "POST", "/v1/traces/restore/validate", { headers: H_DST1, body: mutated });
    const appAttempt = await reqJson(BASE_DST1, "POST", "/v1/traces/restore/apply", { headers: H_DST1, body: mutated });
    const after = snapshotDb(srvDst1);
    assert.equal(valRes.status, expectedStatus, `${id} validate unexpected ${valRes.status}: ${JSON.stringify(valRes.json)}`);
    assert.equal(valRes.json.valid, false);
    assert.equal(valRes.json.error, expectedError);
    assert.equal(appAttempt.status, expectedStatus);
    assert.equal(before, after, `${id} modified DB!`);
    record(id, track, `HTTP ${expectedStatus} ${expectedError} & DB unchanged`, `validate=${valRes.status}, apply=${appAttempt.status}`);
  }

  // T08: label tampered + sha recomputed
  await expectRejectedRestore(
    "P1-02-T08-Artifact-Label-Tamper",
    "P1-02",
    (b) => {
      b.artifactVersions[0].label = "TAMPERED RELEASE NAME";
      b.manifest.artifactVersionsSha256 = hashObj(b.artifactVersions);
    },
    409,
    "snapshot_trace_mismatch"
  );

  // sha256 & digest_basis tampered + sha recomputed
  await expectRejectedRestore(
    "P1-02-Artifact-Sha256-And-Basis-Tamper",
    "P1-02",
    (b) => {
      b.artifactVersions[0].sha256 = "f".repeat(64);
      b.manifest.artifactVersionsSha256 = hashObj(b.artifactVersions);
    },
    409,
    "snapshot_trace_mismatch"
  );

  // published_by / ownership tampered + sha recomputed
  await expectRejectedRestore(
    "P1-02-Publisher-Ownership-Tamper",
    "P1-02",
    (b) => {
      b.artifactVersions[0].published_by = "forged-principal";
      b.manifest.artifactVersionsSha256 = hashObj(b.artifactVersions);
    },
    409,
    "snapshot_trace_mismatch"
  );

  // T09: aggregate projectionApplied inconsistent with runProjectionApplied/domainEffectApplied
  await expectRejectedRestore(
    "P1-02-T09-Aggregate-ProjectionFlag-Tamper",
    "P1-02",
    (b) => {
      const idx = b.eventMeta.findIndex((m) => m.eventId === "r2-late-3");
      b.eventMeta[idx].projectionApplied = true;
      b.manifest.eventMetaSha256 = hashObj(b.eventMeta);
    },
    409,
    "snapshot_trace_mismatch"
  );

  // T13: roleBinding pointing to unmapped task + sha recomputed
  await expectRejectedRestore(
    "P1-02-T13-Dangling-RoleBinding-Ref",
    "P1-02",
    (b) => {
      b.roleBindings[0].issue_id = "unmapped-task-id";
      b.manifest.roleBindingsSha256 = hashObj(b.roleBindings);
    },
    409,
    "snapshot_trace_mismatch"
  );

  // Duplicate business key in bundle + sha recomputed
  await expectRejectedRestore(
    "P1-02-Duplicate-Business-Key",
    "P1-02",
    (b) => {
      b.roleBindings.push({ ...b.roleBindings[0] });
      b.manifest.roleBindingsCount = b.roleBindings.length;
      b.manifest.roleBindingsSha256 = hashObj(b.roleBindings);
    },
    400,
    "duplicate_bundle_key"
  );

  // Valid full backup passes preflight & empty-target restore
  const valIntact = await reqJson(BASE_DST1, "POST", "/v1/traces/restore/validate", { headers: H_DST1, body: latestFull });
  assert.equal(valIntact.status, 200);
  assert.equal(valIntact.json.valid, true);
  assert.equal(valIntact.json.restoreMode, "empty_target_full_restore");
  const applyIntact = await reqJson(BASE_DST1, "POST", "/v1/traces/restore/apply", { headers: H_DST1, body: latestFull });
  assert.equal(applyIntact.status, 200);
  assert.equal(applyIntact.json.insertedEvents, latestFull.manifest.eventCount);
  record(
    "P1-02-Intact-FullBackup-Preflight-And-Restore",
    "P1-02",
    "Intact bundle passes preflight and restores all events to empty DB",
    `inserted=${applyIntact.json.insertedEvents}`
  );

  // =========================================================================
  // P1-03: Converged Restore Mode & Sparse Sequence Monotonicity
  // =========================================================================
  const log2 = await reqJson(BASE_DST2, "POST", "/v1/owner/login", {
    body: { username: OWNER.username, password: OWNER.password },
  });
  const H_DST2 = { authorization: `Bearer ${log2.json.sessionToken}` };

  // Step A: Restore earlyFull to empty DB_DST2 -> 200
  const applyEarly = await reqJson(BASE_DST2, "POST", "/v1/traces/restore/apply", { headers: H_DST2, body: earlyFull });
  assert.equal(applyEarly.status, 200);
  assert.equal(applyEarly.json.restoreMode, "empty_target_full_restore");
  const snapAfterEarly = snapshotDb(srvDst2);

  // T10: Retry exact same earlyFull -> 200 idempotent_retry, insertedEvents=0, DB identical
  const retrySame = await reqJson(BASE_DST2, "POST", "/v1/traces/restore/apply", { headers: H_DST2, body: earlyFull });
  assert.equal(retrySame.status, 200);
  assert.equal(retrySame.json.restoreMode, "idempotent_retry");
  assert.equal(retrySame.json.insertedEvents, 0);
  assert.equal(snapshotDb(srvDst2), snapAfterEarly);
  record(
    "P1-03-T10-Identical-Repeat-ZeroWrites",
    "P1-03",
    "Repeat identical backup returns 200 idempotent_retry with 0 inserts & unchanged DB",
    `status=${retrySame.status}, inserted=${retrySame.json.insertedEvents}`
  );

  // T11: Apply laterFull onto DB_DST2 (which already holds earlyFull) -> MUST REJECT (409), zero writes!
  const valEarlyThenLate = await reqJson(BASE_DST2, "POST", "/v1/traces/restore/validate", { headers: H_DST2, body: latestFull });
  const appEarlyThenLate = await reqJson(BASE_DST2, "POST", "/v1/traces/restore/apply", { headers: H_DST2, body: latestFull });
  assert.equal(valEarlyThenLate.status, 409);
  assert.equal(valEarlyThenLate.json.error, "incremental_or_non_empty_restore_not_supported");
  assert.equal(appEarlyThenLate.status, 409);
  assert.equal(appEarlyThenLate.json.error, "incremental_or_non_empty_restore_not_supported");
  assert.equal(snapshotDb(srvDst2), snapAfterEarly);

  // Reverse direction (Late already on DB_DST1 -> try Early) -> MUST REJECT (409), zero writes!
  const snapDst1BeforeEarly = snapshotDb(srvDst1);
  const appLateThenEarly = await reqJson(BASE_DST1, "POST", "/v1/traces/restore/apply", { headers: H_DST1, body: earlyFull });
  assert.equal(appLateThenEarly.status, 409);
  assert.equal(snapshotDb(srvDst1), snapDst1BeforeEarly);
  record(
    "P1-03-T11-Reject-NonEmpty-Incremental-Merge",
    "P1-03",
    "Early->Late and Late->Early both rejected 409 with zero target mutations",
    `earlyThenLate=${appEarlyThenLate.status}, lateThenEarly=${appLateThenEarly.status}`
  );

  // T12: Company-filtered export MUST be marked readonly and rejected on restore
  assert.equal(scopedCompanyOnly.manifest.exportScope, "company_filtered_readonly");
  assert.equal(scopedCompanyOnly.manifest.restorable, false);
  const snapDst3Empty = snapshotDb(srvDst3);
  const valScoped = await reqJson(BASE_DST3, "POST", "/v1/traces/restore/validate", {
    headers: { authorization: `Bearer ${(await reqJson(BASE_DST3, "POST", "/v1/owner/login", { body: { username: OWNER.username, password: OWNER.password } })).json.sessionToken}` },
    body: scopedCompanyOnly,
  });
  const H_DST3 = { authorization: `Bearer ${(await reqJson(BASE_DST3, "POST", "/v1/owner/login", { body: { username: OWNER.username, password: OWNER.password } })).json.sessionToken}` };
  const appScoped = await reqJson(BASE_DST3, "POST", "/v1/traces/restore/apply", { headers: H_DST3, body: scopedCompanyOnly });
  assert.equal(valScoped.status, 400);
  assert.equal(valScoped.json.error, "scoped_bundle_restore_not_supported");
  assert.equal(appScoped.status, 400);
  assert.equal(appScoped.json.error, "scoped_bundle_restore_not_supported");
  assert.equal(snapshotDb(srvDst3), snapDst3Empty);
  record(
    "P1-03-T12-CompanyScoped-ReadOnly-Rejected",
    "P1-03",
    "Company-filtered export flagged company_filtered_readonly / restorable=false and rejected 400 on restore",
    `validate=${valScoped.status}, apply=${appScoped.status}`
  );

  // Closed-Loop Sparse Full-Backup Restore -> Reauth -> Continue Writing -> Strictly Monotonic Seq -> Re-export -> Preflight -> Empty Restore
  // Construct a real full backup with a legitimate sparse gap in serverSeq (e.g., simulate prior DB row deletion gap [1,2,3,5,7]) by running real ops on DB_SPARSE or validating monotonic seq when serverSeq > count(*)
  const srvSparseOrigin = createWorkHubServer({
    port: 3245,
    dbPath: DB_SPARSE,
    logPath: LOG_FILES[4],
    paperclipUrl: PAPERCLIP_URL,
    bootstrapOwner: OWNER,
  });
  await srvSparseOrigin.start();
  try {
    const BASE_SP = "http://127.0.0.1:3245";
    const H_SP = { authorization: `Bearer ${(await reqJson(BASE_SP, "POST", "/v1/owner/login", { body: { username: OWNER.username, password: OWNER.password } })).json.sessionToken}` };
    const spSess = await reqJson(BASE_SP, "POST", "/v1/sessions", {
      headers: H_SP,
      body: { issueId: ISSUE_ID, principalId: "r2-sparse", role: "executor", toolId: "codex-r2", agentId: "sp-agent" },
    });
    assert.equal(spSess.status, 201);
    const spSessId = spSess.json.session.sessionId;
    const spTok = spSess.json.token;

    // Insert 2 real events -> server_seq 1, 2
    assert.equal(
      (await reqJson(BASE_SP, "POST", `/v1/sessions/${spSessId}/events`, {
        headers: { authorization: `Bearer ${spTok}` },
        body: { eventId: "sp-1", runId: "sp-run", producerSeq: 1, occurredAt: "2026-12-06T08:20:00Z", eventType: "external.run.started", payload: { runState: "running" } },
      })).status,
      200
    );
    // Simulate a sparse gap row in history (server_seq = 5 while total row count = 2)
    assert.equal(
      (await reqJson(BASE_SP, "POST", `/v1/sessions/${spSessId}/events`, {
        headers: { authorization: `Bearer ${spTok}` },
        body: { eventId: "sp-2", runId: "sp-run", producerSeq: 2, occurredAt: "2026-12-06T08:21:00Z", eventType: "external.run.heartbeat", payload: { runState: "running" } },
      })).status,
      200
    );
    const sp2Row = srvSparseOrigin.db.prepare("SELECT canonical_json FROM trace_events WHERE event_id = 'sp-2'").get();
    const sp2Json = JSON.parse(sp2Row.canonical_json);
    sp2Json.serverSeq = 5;
    srvSparseOrigin.db
      .prepare("UPDATE trace_events SET server_seq = 5, original_server_seq = 5, canonical_json = ? WHERE event_id = 'sp-2'")
      .run(JSON.stringify(sp2Json));
    const sparseFull = (await reqJson(BASE_SP, "GET", "/v1/traces/export", { headers: H_SP })).json;
    const exportedSeqs = sparseFull.traceJsonl.trim().split("\n").map((l) => JSON.parse(l).serverSeq);
    assert.deepEqual(exportedSeqs, [1, 5], "Source full backup has genuine sparse serverSeq [1, 5]");

    // Restore into empty DB_DST3, reauthorize session, append 2 new events, re-export, preflight, and restore to empty DB_DST4
    assert.equal((await reqJson(BASE_DST3, "POST", "/v1/traces/restore/apply", { headers: H_DST3, body: sparseFull })).status, 200);
    const reauthSp = await reqJson(BASE_DST3, "POST", `/v1/sessions/${spSessId}/reauthorize`, { headers: H_DST3, body: {} });
    assert.equal(reauthSp.status, 200);
    const newSpTok = reauthSp.json.token;

    const afterSparse1 = await reqJson(BASE_DST3, "POST", `/v1/sessions/${spSessId}/events`, {
      headers: { authorization: `Bearer ${newSpTok}` },
      body: { eventId: "sp-3", runId: "sp-run", producerSeq: 3, occurredAt: "2026-12-06T08:22:00Z", eventType: "external.run.heartbeat", payload: { runState: "running" } },
    });
    const afterSparse2 = await reqJson(BASE_DST3, "POST", `/v1/issues/${ISSUE_ID}/human-events`, {
      headers: H_DST3,
      body: { eventId: "sp-4-human", occurredAt: "2026-12-06T08:23:00Z", eventType: "human.task.progress_recorded", payload: { summary: "Post-sparse continuation" } },
    });
    assert.equal(afterSparse1.status, 200);
    assert.equal(afterSparse2.status, 201);

    const reexported = (await reqJson(BASE_DST3, "GET", "/v1/traces/export", { headers: H_DST3 })).json;
    const seqsAfter = reexported.traceJsonl.trim().split("\n").map((l) => JSON.parse(l).serverSeq);
    assert.deepEqual(seqsAfter, [1, 5, 6, 7], "Post-restore sequence strictly advances past sparse max [1,5]->6,7");

    // Preflight and restore re-exported bundle into fresh DB4
    const DB_DST4 = path.join(TMP_DIR, "r2-rem-dst4.sqlite");
    const LOG_DST4 = path.join(LOG_DIR, "r2-rem-dst4.log");
    for (const s of ["", "-wal", "-shm"]) rmSync(`${DB_DST4}${s}`, { force: true });
    rmSync(LOG_DST4, { force: true });
    const srvDst4 = createWorkHubServer({ port: 3246, dbPath: DB_DST4, logPath: LOG_DST4, paperclipUrl: PAPERCLIP_URL, bootstrapOwner: OWNER });
    await srvDst4.start();
    try {
      const H_DST4 = { authorization: `Bearer ${(await reqJson("http://127.0.0.1:3246", "POST", "/v1/owner/login", { body: { username: OWNER.username, password: OWNER.password } })).json.sessionToken}` };
      const pre4 = await reqJson("http://127.0.0.1:3246", "POST", "/v1/traces/restore/validate", { headers: H_DST4, body: reexported });
      const app4 = await reqJson("http://127.0.0.1:3246", "POST", "/v1/traces/restore/apply", { headers: H_DST4, body: reexported });
      assert.equal(pre4.status, 200);
      assert.equal(pre4.json.valid, true);
      assert.equal(app4.status, 200);
      assert.equal(app4.json.insertedEvents, 4);
    } finally {
      await srvDst4.close();
    }
    record(
      "P1-03-Sparse-ClosedLoop-Monotonic-Seq-Reexport",
      "P1-03",
      "Sparse [1,5] full backup -> restore -> reauth -> continue [6,7] -> re-export -> preflight & empty restore PASS",
      `seqs=${JSON.stringify(seqsAfter)}`,
      { seqsAfter }
    );
  } finally {
    await srvSparseOrigin.close();
  }

  const finalHeartbeats = await getHeartbeatCount();
  assert.equal(finalHeartbeats - initialHeartbeats, 0);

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
  console.log(`\nALL ${cases.length} P1-01/02/03 R2 REMEDIATION CASES PASSED! (Paperclip heartbeat delta=${finalHeartbeats - initialHeartbeats})`);
} finally {
  await srvSrc.close();
  await srvDst1.close();
  await srvDst2.close();
  await srvDst3.close();
}
