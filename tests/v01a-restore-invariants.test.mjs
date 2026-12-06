import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createWorkHubServer } from "../src/server.mjs";
import { canonicalStringify, sha256Hex } from "../src/trace-validator.mjs";
import { createTestWorkspace, ensureSyntheticPaperclipSeed, PAPERCLIP_URL, reqJson, snapshotDbTables } from "./test-helpers.mjs";

const TEST_DIR = createTestWorkspace("v01a-inv-");
const seed = await ensureSyntheticPaperclipSeed(PAPERCLIP_URL);
const at = new Date().toISOString();
const owner = { ownerId: "v01a-owner", username: "v01aowner", password: randomUUID(), displayName: "V01A QA" };
const hash = (v) => createHash("sha256").update(canonicalStringify(v)).digest("hex");

const cases = [];
function check(id, pass, actual) {
  cases.push({ id, pass: Boolean(pass), actual });
  assert.ok(pass, `Invariant failed [${id}]: ${JSON.stringify(actual)}`);
  console.log(`PASS [${id}]`);
}

async function newService(name) {
  const app = createWorkHubServer({
    port: 0,
    host: "127.0.0.1",
    allowTestClock: false,
    bootstrapOwner: owner,
    dbPath: path.join(TEST_DIR, `${name}.sqlite`),
    logPath: path.join(TEST_DIR, `${name}.log`),
    paperclipUrl: PAPERCLIP_URL,
  });
  await app.start();
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = await reqJson(base, "POST", "/v1/owner/login", {
    body: { username: owner.username, password: owner.password },
  });
  assert.equal(login.status, 200);
  return { app, base, headers: { authorization: `Bearer ${login.json.sessionToken}` } };
}

async function good(base, route, body, headers = {}) {
  const res = await reqJson(base, body === undefined ? "GET" : "POST", route, { headers, body });
  assert.ok(res.status >= 200 && res.status < 300, `${route} failed: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json;
}

const opened = [];
try {
  // =========================================================================
  // Part 1: Full Astra check-r2.mjs 16-Case Invariant Suite (T01-T13 + R2-01 + R2-02)
  // =========================================================================
  const src = await newService("source");
  opened.push(src);
  const dst = await newService("target");
  opened.push(dst);
  const post = (s, r, b) => good(s.base, r, b, s.headers);
  const apply = (s, b) => reqJson(s.base, "POST", "/v1/traces/restore/apply", { headers: s.headers, body: b });
  const bundle = (s) => post(s, "/v1/traces/export");

  const other = await good(PAPERCLIP_URL, `/api/companies/${seed.companyId}/issues`, {
    projectId: seed.projectId,
    title: "Synthetic QA second task",
    status: "todo",
    priority: "low",
  });

  async function worker(srv, issueId, role) {
    const s = await post(srv, "/v1/sessions", { issueId, principalId: randomUUID(), role, toolId: "qa", agentId: "mock" });
    return {
      session: s.session,
      token: s.token,
      send: (b) =>
        reqJson(srv.base, "POST", `/v1/sessions/${s.session.sessionId}/events`, {
          headers: { authorization: `Bearer ${s.token}` },
          body: b,
        }),
    };
  }

  const wA = await worker(src, seed.issueId, "executor");
  const wB = await worker(src, other.id, "executor");
  const evt = (id, run, seq, type, payload) => ({ eventId: id, runId: run, producerSeq: seq, occurredAt: at, eventType: type, payload });
  for (const [w, run] of [
    [wA, "a"],
    [wB, "b"],
  ]) {
    assert.equal((await w.send(evt(`start-${run}`, run, 1, "external.run.started", { runState: "running" }))).status, 200);
  }
  const publication = {
    ...evt("publish", "a", 2, "external.artifact.published", { artifactVersionId: "qa-v1" }),
    artifactMetadata: { artifactVersionId: "qa-v1", label: "Synthetic release", sha256: "a".repeat(64) },
  };
  assert.equal((await wA.send(publication)).status, 200);

  async function rejected(id, send, body, expectedStatus) {
    const before = snapshotDbTables(src.app.db);
    const res = await send(body);
    const after = snapshotDbTables(src.app.db);
    check(id, res.status === expectedStatus && before === after, { http: res.status, error: res.json.error, unchanged: before === after });
  }
  const review = (id, run, seq, art) => evt(id, run, seq, "external.review.requested", { artifactVersionId: art });
  await rejected("T01-missing-artifact", wA.send, review("missing", "a", 3, "absent"), 404);
  await rejected("T02-cross-task", wB.send, review("cross", "b", 2, "qa-v1"), 403);
  await rejected("T03-duplicate-version", wA.send, { ...publication, eventId: "duplicate", producerSeq: 3 }, 409);
  await rejected("T04-unowned-run", wB.send, evt("wrong-run", "a", 3, "external.run.heartbeat", { runState: "running" }), 403);

  const early = await bundle(src);
  assert.equal((await wA.send(evt("finish", "a", 4, "external.run.status_reported", { runState: "completed_reported" }))).status, 200);
  await rejected("T05-terminal-transition", wA.send, evt("resume", "a", 5, "external.run.heartbeat", { runState: "running" }), 409);

  const late = await wA.send(evt("late", "a", 3, "external.run.heartbeat", { runState: "running" }));
  const runRow = src.app.db.prepare("SELECT run_state, highest_producer_seq, is_terminal FROM external_runs WHERE run_id='a'").get();
  check("T06-late-terminal", late.status === 200 && !late.json.runProjectionApplied && runRow.is_terminal === 1 && runRow.run_state === "completed_reported", { http: late.status, runRow });

  await post(src, "/v1/artifact-versions/qa-v1/approvals", { eventId: "approval", occurredAt: at, decision: "approved", explicitConfirmation: true });
  const latest = await bundle(src);

  const initial = snapshotDbTables(dst.app.db);
  dst.app.db.exec("CREATE TEMP TRIGGER qa_disk_fault BEFORE INSERT ON trace_events BEGIN SELECT RAISE(ABORT,'synthetic write failure'); END");
  const aborted = await apply(dst, latest);
  dst.app.db.exec("DROP TRIGGER qa_disk_fault");
  check("T07-interrupted-restore", aborted.status >= 400 && initial === snapshotDbTables(dst.app.db), { http: aborted.status });

  const labelCopy = structuredClone(latest);
  labelCopy.artifactVersions[0].label = "Other synthetic release";
  labelCopy.manifest.artifactVersionsSha256 = hash(labelCopy.artifactVersions);
  const labelCheck = await reqJson(dst.base, "POST", "/v1/traces/restore/validate", { headers: dst.headers, body: labelCopy });
  check("T08-identity-preflight", labelCheck.status >= 400 && labelCheck.json.valid === false, { http: labelCheck.status });

  const flagsCopy = structuredClone(latest);
  flagsCopy.eventMeta.find((m) => m.eventId === "late").projectionApplied = true;
  flagsCopy.manifest.eventMetaSha256 = hash(flagsCopy.eventMeta);
  const flagsCheck = await reqJson(dst.base, "POST", "/v1/traces/restore/validate", { headers: dst.headers, body: flagsCopy });
  check("T09-aggregate-flag-preflight", flagsCheck.status >= 400 && flagsCheck.json.valid === false, { http: flagsCheck.status });

  assert.equal((await apply(dst, early)).status, 200);
  const original = snapshotDbTables(dst.app.db);
  const repeat = await apply(dst, early);
  check("T10-identical-repeat", repeat.status === 200 && repeat.json.insertedEvents === 0 && original === snapshotDbTables(dst.app.db), { http: repeat.status, inserted: repeat.json.insertedEvents });

  const incremental = await apply(dst, latest);
  check("T11-two-normal-backups", incremental.status === 409 && original === snapshotDbTables(dst.app.db), { http: incremental.status, error: incremental.json.error });

  const company2 = await good(PAPERCLIP_URL, "/api/companies", { name: `Synthetic sequence check ${randomUUID()}`, budgetMonthlyCents: 0 });
  const issue2 = await good(PAPERCLIP_URL, `/api/companies/${company2.id}/issues`, { title: "Synthetic company filter", status: "todo", priority: "low" });
  const manual = (s, issue, id) =>
    post(s, `/v1/issues/${issue}/human-events`, { eventId: id, occurredAt: at, eventType: "human.task.progress_recorded", payload: { summary: "Synthetic sequence control" } });
  await manual(src, issue2.id, "other-company");
  await manual(src, seed.issueId, "last-first-company");
  const filtered = await post(src, `/v1/traces/export?companyId=${seed.companyId}`);
  const fresh = await newService("filtered");
  opened.push(fresh);
  const beforeScoped = snapshotDbTables(fresh.app.db);
  const rejectedScope = await apply(fresh, filtered);
  check("T12-scoped-backup", rejectedScope.status === 400 && rejectedScope.json.error === "scoped_bundle_restore_not_supported" && snapshotDbTables(fresh.app.db) === beforeScoped, { http: rejectedScope.status, error: rejectedScope.json.error });

  const rolesCopy = structuredClone(latest);
  rolesCopy.roleBindings[0].issue_id = "unmapped-qa-task";
  rolesCopy.manifest.roleBindingsSha256 = hash(rolesCopy.roleBindings);
  const roleCheck = await reqJson(dst.base, "POST", "/v1/traces/restore/validate", { headers: dst.headers, body: rolesCopy });
  check("T13-role-reference-preflight", roleCheck.status >= 400 && roleCheck.json.valid === false, { http: roleCheck.status });

  const clean = await newService("complete");
  opened.push(clean);
  const full = await bundle(src);
  const restored = await apply(clean, full);
  assert.equal(restored.status, 200);
  const added = await manual(clean, seed.issueId, "continued-after-recovery");
  const continued = await bundle(clean);
  const round2 = await newService("round2");
  opened.push(round2);
  const pre2 = await reqJson(round2.base, "POST", "/v1/traces/restore/validate", { headers: round2.headers, body: continued });
  const applied2 = await apply(round2, continued);
  const secondExport = await bundle(round2);
  check(
    "R2-full-roundtrip",
    pre2.json.valid === true &&
      applied2.status === 200 &&
      continued.traceJsonl === secondExport.traceJsonl &&
      hash(continued.eventMeta) === hash(secondExport.eventMeta) &&
      hash(continued.artifactVersions) === hash(secondExport.artifactVersions),
    { preflight: pre2.status, secondApply: applied2.status }
  );

  // R2-01 FIX VERIFICATION: Issue transfer across projects within same company -> backup restores cleanly!
  const destProj = await good(PAPERCLIP_URL, `/api/companies/${seed.companyId}/projects`, { name: "Synthetic transfer destination", status: "in_progress" });
  const moved = await reqJson(PAPERCLIP_URL, "PATCH", `/api/issues/${other.id}`, { body: { projectId: destProj.id } });
  assert.equal(moved.status, 200);
  assert.equal(moved.json.projectId, destProj.id);
  const moveEvent = await manual(src, other.id, "after-project-move");
  assert.equal(moveEvent.event.projectId, destProj.id);
  const movedFull = await bundle(src);
  const movedTarget = await newService("move-target");
  opened.push(movedTarget);
  const movePre = await reqJson(movedTarget.base, "POST", "/v1/traces/restore/validate", { headers: movedTarget.headers, body: movedFull });
  const moveApp = await apply(movedTarget, movedFull);
  const movedReexport = await bundle(movedTarget);
  const moveTarget2 = await newService("move-target-2");
  opened.push(moveTarget2);
  const moveApp2 = await apply(moveTarget2, movedReexport);
  check(
    "R2-01-Normal-Issue-Transfer-Restore-And-Roundtrip",
    movePre.status === 200 && movePre.json.valid === true && moveApp.status === 200 && moveApp2.status === 200 && movedFull.traceJsonl === movedReexport.traceJsonl,
    { preflight: movePre.status, apply1: moveApp.status, apply2: moveApp2.status, details: movePre.json.details }
  );

  // R2-02 FIX VERIFICATION: Two companies legitimately using identical eventId -> full backup restores & preserves both!
  const commonId = "shared-step-number-1";
  const firstRec = await manual(clean, seed.issueId, commonId);
  const secondRec = await manual(clean, issue2.id, commonId);
  assert.notEqual(firstRec.event.companyId, secondRec.event.companyId);
  const idFull = await bundle(clean);
  const idTarget = await newService("id-target");
  opened.push(idTarget);
  const idPre = await reqJson(idTarget.base, "POST", "/v1/traces/restore/validate", { headers: idTarget.headers, body: idFull });
  const idApply = await apply(idTarget, idFull);
  // Same-company conflict still rejected cleanly after restore!
  const dupConflict = await reqJson(idTarget.base, "POST", `/v1/issues/${seed.issueId}/human-events`, {
    headers: idTarget.headers,
    body: { eventId: commonId, occurredAt: at, eventType: "human.task.progress_recorded", payload: { summary: "CONFLICTING PAYLOAD" } },
  });
  // Idempotent retry on same (company, eventId) returns 200 idempotent!
  const sameRetry = await reqJson(idTarget.base, "POST", `/v1/issues/${seed.issueId}/human-events`, {
    headers: idTarget.headers,
    body: { eventId: commonId, occurredAt: at, eventType: "human.task.progress_recorded", payload: { summary: "Synthetic sequence control" } },
  });
  const countShared = idTarget.app.db.prepare("SELECT count(*) AS cnt FROM trace_events WHERE event_id = ?").get(commonId).cnt;
  check(
    "R2-02-Company-Scoped-Event-Key-And-PostRestore-Semantics",
    idPre.status === 200 && idApply.status === 200 && countShared === 2 && dupConflict.status === 409 && sameRetry.status === 200 && sameRetry.json.idempotent === true,
    { preflight: idPre.status, apply: idApply.status, countShared, dupConflict: dupConflict.status, sameRetry: sameRetry.status }
  );

  // =========================================================================
  // Part 2: A3 Unified Combinatorial Restore Invariant & Backward Compatibility
  // =========================================================================
  // Verify: legacy r1 bundle format (no companyId in eventMeta) still passes restore validation cleanly,
  // while cross-company / cross-issue references stay rejected!
  const legacyR1Bundle = structuredClone(idFull);
  legacyR1Bundle.format = "aiworkhub.trace-bundle.v0.2.1-r1";
  legacyR1Bundle.manifest.bundleVersion = "r1";
  legacyR1Bundle.eventMeta = legacyR1Bundle.eventMeta.map(({ companyId: _drop, ...rest }) => rest);
  legacyR1Bundle.manifest.eventMetaSha256 = hash(legacyR1Bundle.eventMeta);
  const legacyTarget = await newService("legacy-r1-target");
  opened.push(legacyTarget);
  const legacyApp = await apply(legacyTarget, legacyR1Bundle);
  check("A3-Legacy-R1-Bundle-Backward-Compat", legacyApp.status === 200 && legacyApp.json.insertedEvents === idFull.manifest.eventCount, { status: legacyApp.status });

  // Combinatorial negative guard: session belonging to company1 claiming company2's project/company must fail!
  const crossCoBundle = structuredClone(movedFull);
  crossCoBundle.sessions[0].companyId = company2.id;
  crossCoBundle.manifest.sessionsSha256 = hash(crossCoBundle.sessions);
  const emptyNeg = await newService("neg-guard");
  opened.push(emptyNeg);
  const beforeNeg = snapshotDbTables(emptyNeg.app.db);
  const crossCoPre = await reqJson(emptyNeg.base, "POST", "/v1/traces/restore/validate", { headers: emptyNeg.headers, body: crossCoBundle });
  check("A3-Cross-Company-Reference-Still-Rejected", crossCoPre.status === 409 && snapshotDbTables(emptyNeg.app.db) === beforeNeg, { status: crossCoPre.status });

  // Verify post-transfer continue writing on movedTarget + reauthorize + export + empty DB3 restore
  const reauthRes = await post(movedTarget, `/v1/sessions/${wB.session.sessionId}/reauthorize`, {});
  assert.ok(reauthRes.token.startsWith("wh_ext_"));
  const contExt = await reqJson(movedTarget.base, "POST", `/v1/sessions/${wB.session.sessionId}/events`, {
    headers: { authorization: `Bearer ${reauthRes.token}` },
    body: { eventId: "post-move-ext-2", runId: "b", producerSeq: 2, occurredAt: at, eventType: "external.run.status_reported", payload: { runState: "completed_reported", progressSummary: "Done after move & restore" } },
  });
  assert.equal(contExt.status, 200);
  const db3Bundle = await bundle(movedTarget);
  const db3Target = await newService("db3-target");
  opened.push(db3Target);
  const db3App = await apply(db3Target, db3Bundle);
  check("A3-Combinatorial-Full-Closed-Loop", db3App.status === 200 && db3App.json.insertedEvents === db3Bundle.manifest.eventCount, { inserted: db3App.json.insertedEvents });

  const hb = await reqJson(PAPERCLIP_URL, "GET", `/api/companies/${seed.companyId}/heartbeat-runs`);
  assert.equal(hb.status, 200);
  assert.equal(hb.json.length, 0);

  console.log(`\nALL ${cases.length} V0.1-A INVARIANT CASES PASSED! (Paperclip heartbeat delta=0)`);
} finally {
  for (const s of opened.reverse()) await s.app.close();
}
