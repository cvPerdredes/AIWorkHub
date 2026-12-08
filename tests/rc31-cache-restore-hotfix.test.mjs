import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createWorkHubServer } from "../src/server.mjs";
import { canonicalStringify, sha256Hex } from "../src/trace-validator.mjs";
import {
  BUSINESS_TABLES,
  createTestWorkspace,
  ensureSyntheticPaperclipSeed,
  PAPERCLIP_URL,
  reqJson,
  WORKHUB_ROOT,
} from "./test-helpers.mjs";

const TEST_DIR = createTestWorkspace("rc31-hotfix-");
const EVIDENCE_DIR = process.env.WORKHUB_RC31_EVIDENCE_DIR
  ? path.resolve(process.env.WORKHUB_RC31_EVIDENCE_DIR)
  : path.join(WORKHUB_ROOT, "docs", "evidence");
mkdirSync(EVIDENCE_DIR, { recursive: true });
const REPORT_OUT = path.join(EVIDENCE_DIR, "rc31-hotfix-report.json");

const OWNER = {
  ownerId: "owner_rc31_suite",
  username: "rc31owner",
  displayName: "RC3.1 Hotfix Owner",
  password: "rc31-synthetic-owner-pass-2026",
  paperclipUserRef: "local-board",
};

const ALL_TABLES_WITH_META = [...BUSINESS_TABLES, "task_workhub_meta", "audit_conflicts", "owner_accounts"];
function fullStateDigest(db) {
  return sha256Hex(
    canonicalStringify(ALL_TABLES_WITH_META.map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()))
  );
}

async function loginOwner(baseUrl) {
  const res = await reqJson(baseUrl, "POST", "/v1/owner/login", {
    body: { username: OWNER.username, password: OWNER.password },
  });
  assert.equal(res.status, 200, `Owner login failed: ${JSON.stringify(res.json)}`);
  return { authorization: `Bearer ${res.json.sessionToken}` };
}

const seed = await ensureSyntheticPaperclipSeed(PAPERCLIP_URL);
const opened = [];
const report = {
  verifiedAt: new Date().toISOString(),
  paperclipUrl: PAPERCLIP_URL,
  scenarios: [],
  pass: false,
};

function record(id, name, details = {}) {
  report.scenarios.push({ id, name, pass: true, ...details });
  console.log(`PASS [${id}] ${name}`);
}

async function createIsolatedServer(name, port, paperclipUrl = PAPERCLIP_URL, dbFileOverride = null) {
  const dbPath = dbFileOverride ?? path.join(TEST_DIR, `${name}.sqlite`);
  const srv = createWorkHubServer({
    port,
    dbPath,
    logPath: path.join(TEST_DIR, `${name}.log`),
    paperclipUrl,
    bootstrapOwner: OWNER,
  });
  await srv.start();
  opened.push(srv);
  return { srv, dbPath, baseUrl: `http://127.0.0.1:${port}` };
}

try {
  // Create a second project and a second UNMANAGED Paperclip issue (so UI/API browsing hits both managed and unmanaged tasks)
  const proj2Res = await reqJson(PAPERCLIP_URL, "POST", `/api/companies/${seed.companyId}/projects`, {
    body: { name: "RC3.1 Target Project B", status: "in_progress" },
  });
  assert.equal(proj2Res.status, 201);
  const projectA = seed.projectId;
  const projectB = proj2Res.json.id;

  const unmanRes = await reqJson(PAPERCLIP_URL, "POST", `/api/companies/${seed.companyId}/issues`, {
    body: {
      projectId: projectA,
      title: "RC3.1 Unmanaged Browsed Task",
      status: "todo",
      priority: "low",
    },
  });
  assert.equal(unmanRes.status, 201);
  const managedIssueId = seed.issueId;
  const unmanagedIssueId = unmanRes.json.id;

  // Source server with managedIssueId only (one external session + start + artifact + approval)
  const src = await createIsolatedServer("src", 3281);
  const hSrc = await loginOwner(src.baseUrl);
  const reg = await reqJson(src.baseUrl, "POST", "/v1/sessions", {
    headers: hSrc,
    body: {
      issueId: managedIssueId,
      toolId: "codex-cli",
      role: "executor",
      principalId: "rc31-codex",
      agentId: "codex-rc31",
    },
  });
  assert.equal(reg.status, 201);
  const sessId = reg.json.session.sessionId;
  const extH = { authorization: `Bearer ${reg.json.token}` };

  assert.equal(
    (
      await reqJson(src.baseUrl, "POST", `/v1/sessions/${sessId}/events`, {
        headers: extH,
        body: {
          eventId: "rc31_evt_start",
          runId: "rc31_run_1",
          producerSeq: 1,
          occurredAt: new Date().toISOString(),
          eventType: "external.run.started",
          payload: { runState: "running" },
        },
      })
    ).status,
    200
  );
  assert.equal(
    (
      await reqJson(src.baseUrl, "POST", `/v1/sessions/${sessId}/events`, {
        headers: extH,
        body: {
          eventId: "rc31_evt_art",
          runId: "rc31_run_1",
          producerSeq: 2,
          occurredAt: new Date().toISOString(),
          eventType: "external.artifact.published",
          artifactMetadata: { artifactVersionId: "rc31-art-1", label: "RC3.1 Artifact v1" },
          payload: { artifactVersionId: "rc31-art-1" },
        },
      })
    ).status,
    200
  );
  assert.equal(
    (
      await reqJson(src.baseUrl, "POST", "/v1/artifact-versions/rc31-art-1/approvals", {
        headers: hSrc,
        body: {
          eventId: "rc31_evt_app",
          occurredAt: new Date().toISOString(),
          decision: "approved",
          explicitConfirmation: true,
        },
      })
    ).status,
    201
  );

  const expRes = await reqJson(src.baseUrl, "GET", "/v1/traces/export", { headers: hSrc });
  assert.equal(expRes.status, 200);
  const bundle = expRes.json;
  assert.equal(bundle.taskMappings.length, 1);
  assert.equal(bundle.taskMappings[0].issue_id, managedIssueId);

  // =========================================================================
  // 1. Empty target direct restore
  // =========================================================================
  {
    const dst1 = await createIsolatedServer("dst1-direct", 3282);
    const hDst1 = await loginOwner(dst1.baseUrl);
    const val1 = await reqJson(dst1.baseUrl, "POST", "/v1/traces/restore/validate", { headers: hDst1, body: bundle });
    assert.equal(val1.status, 200);
    assert.equal(val1.json.restoreMode, "empty_target_full_restore");
    const app1 = await reqJson(dst1.baseUrl, "POST", "/v1/traces/restore/apply", { headers: hDst1, body: bundle });
    assert.equal(app1.status, 200);
    assert.equal(app1.json.restoreMode, "empty_target_full_restore");
    assert.equal(app1.json.insertedEvents, bundle.manifest.eventCount);
    record("RC31-S1-EmptyDirect", "Empty target direct restore succeeds", {
      insertedEvents: app1.json.insertedEvents,
    });
  }

  // =========================================================================
  // 2. Empty target login + UI startup flow (/v1/workbench + /v1/issues/:id/external-runs) -> zero cache pollution -> restore succeeds
  // =========================================================================
  {
    const dst2 = await createIsolatedServer("dst2-ui-flow", 3283);
    const hDst2 = await loginOwner(dst2.baseUrl);
    assert.equal((await reqJson(dst2.baseUrl, "GET", "/v1/workbench", { headers: hDst2 })).status, 200);
    assert.equal(
      (await reqJson(dst2.baseUrl, "GET", `/v1/issues/${managedIssueId}/external-runs`, { headers: hDst2 })).status,
      200
    );
    assert.equal(
      (await reqJson(dst2.baseUrl, "GET", `/v1/issues/${unmanagedIssueId}/external-runs`, { headers: hDst2 })).status,
      200
    );
    const snapCountAfterBrowse = dst2.srv.db.prepare("SELECT count(*) AS cnt FROM task_snapshots").get().cnt;
    assert.equal(snapCountAfterBrowse, 0, "Read-only login/workbench/external-runs must write 0 rows to task_snapshots");

    const val2 = await reqJson(dst2.baseUrl, "POST", "/v1/traces/restore/validate", { headers: hDst2, body: bundle });
    assert.equal(val2.status, 200);
    assert.equal(val2.json.restoreMode, "empty_target_full_restore");
    const app2 = await reqJson(dst2.baseUrl, "POST", "/v1/traces/restore/apply", { headers: hDst2, body: bundle });
    assert.equal(app2.status, 200);
    assert.equal(app2.json.insertedEvents, bundle.manifest.eventCount);
    record("RC31-S2-EmptyUIFlow", "Empty target after login + workbench + external-runs has 0 task_snapshots and restores cleanly", {
      snapCountAfterBrowse,
      insertedEvents: app2.json.insertedEvents,
    });
  }

  // =========================================================================
  // 3. Pre-polluted empty business DB (stale task_snapshots + audit_conflicts + owner_accounts) -> safe cache cleanup + restore
  // =========================================================================
  {
    const dst3 = await createIsolatedServer("dst3-polluted", 3284);
    const hDst3 = await loginOwner(dst3.baseUrl);

    // Simulate cache pollution on an empty business DB alongside preserved audit & owner records
    dst3.srv.db
      .prepare(
        `INSERT INTO task_snapshots (issue_id, company_id, project_id, identifier, title, status, assignee_user_id, task_context_json, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        managedIssueId,
        seed.companyId,
        "stale-proj-id",
        seed.issueIdentifier,
        "Stale Cached Title",
        "todo",
        null,
        JSON.stringify({ goal: "Stale", acceptanceCriteria: ["Stale"], role: "human_owner", snapshotAt: "2026-01-01T00:00:00Z" }),
        "2026-01-01T00:00:00Z"
      );
    dst3.srv.db
      .prepare(
        `INSERT INTO task_snapshots (issue_id, company_id, project_id, identifier, title, status, assignee_user_id, task_context_json, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        unmanagedIssueId,
        seed.companyId,
        projectA,
        "UNM-1",
        "Polluted Unmanaged Cache",
        "todo",
        null,
        JSON.stringify({ goal: "Unmanaged", acceptanceCriteria: ["Unmanaged"], role: "human_owner", snapshotAt: "2026-01-01T00:00:00Z" }),
        "2026-01-01T00:00:00Z"
      );
    dst3.srv.db
      .prepare(
        "INSERT INTO audit_conflicts (company_id, event_id, session_id, conflict_kind, detail, recorded_at) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(seed.companyId, "audit_keep_1", null, "test_marker", "Must survive cache cleanup", "2026-01-01T00:00:00Z");

    const val3 = await reqJson(dst3.baseUrl, "POST", "/v1/traces/restore/validate", { headers: hDst3, body: bundle });
    assert.equal(val3.status, 200);
    assert.equal(val3.json.restoreMode, "empty_target_full_restore");

    const app3 = await reqJson(dst3.baseUrl, "POST", "/v1/traces/restore/apply", { headers: hDst3, body: bundle });
    assert.equal(app3.status, 200);
    assert.equal(app3.json.insertedEvents, bundle.manifest.eventCount);

    const snapsAfter = dst3.srv.db.prepare("SELECT issue_id, title FROM task_snapshots").all();
    assert.equal(snapsAfter.length, 1);
    assert.equal(snapsAfter[0].issue_id, managedIssueId);
    assert.equal(snapsAfter[0].title, seed.issueTitle);
    assert.equal(dst3.srv.db.prepare("SELECT count(*) AS cnt FROM audit_conflicts").get().cnt, 1);
    assert.equal(dst3.srv.db.prepare("SELECT count(*) AS cnt FROM owner_accounts").get().cnt, 1);
    record("RC31-S3-PollutedEmptyCacheCleaned", "Cache-polluted empty DB clears rebuildable cache cleanly while keeping audit & owner tables", {
      snapsAfterCount: snapsAfter.length,
    });
  }

  // =========================================================================
  // 4. Pure cache write occurring AFTER validate and BEFORE apply
  // =========================================================================
  {
    const dst4 = await createIsolatedServer("dst4-between-val-apply", 3285);
    const hDst4 = await loginOwner(dst4.baseUrl);
    const val4 = await reqJson(dst4.baseUrl, "POST", "/v1/traces/restore/validate", { headers: hDst4, body: bundle });
    assert.equal(val4.status, 200);
    assert.equal(val4.json.restoreMode, "empty_target_full_restore");

    // Inject pure cache row right between validate and apply
    dst4.srv.db
      .prepare(
        `INSERT INTO task_snapshots (issue_id, company_id, project_id, identifier, title, status, assignee_user_id, task_context_json, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        unmanagedIssueId,
        seed.companyId,
        projectA,
        "UNM-MID",
        "Mid-flight cache",
        "todo",
        null,
        JSON.stringify({ goal: "Mid", acceptanceCriteria: ["Mid"], role: "human_owner", snapshotAt: "2026-01-01T00:00:00Z" }),
        "2026-01-01T00:00:00Z"
      );

    const app4 = await reqJson(dst4.baseUrl, "POST", "/v1/traces/restore/apply", { headers: hDst4, body: bundle });
    assert.equal(app4.status, 200);
    assert.equal(app4.json.insertedEvents, bundle.manifest.eventCount);
    assert.equal(dst4.srv.db.prepare("SELECT count(*) AS cnt FROM task_snapshots").get().cnt, 1);
    record("RC31-S4-CacheWriteBetweenValAndApply", "Pure cache write between preflight validate and apply does not abort apply", {
      insertedEvents: app4.json.insertedEvents,
    });
  }

  // =========================================================================
  // 5 & 6. Restored DB browse managed AND unmanaged tasks -> same-bundle idempotent retry stays 200 / 0 writes, export excludes unmanaged
  // =========================================================================
  const dstShared = await createIsolatedServer("dst56-restored", 3286);
  const hShared = await loginOwner(dstShared.baseUrl);
  assert.equal((await reqJson(dstShared.baseUrl, "POST", "/v1/traces/restore/apply", { headers: hShared, body: bundle })).status, 200);

  // Browse managed + unmanaged via API and also simulate direct display-cache timestamp refresh & unmanaged cache row
  assert.equal((await reqJson(dstShared.baseUrl, "GET", `/v1/issues/${managedIssueId}/external-runs`, { headers: hShared })).status, 200);
  assert.equal((await reqJson(dstShared.baseUrl, "GET", `/v1/issues/${unmanagedIssueId}/external-runs`, { headers: hShared })).status, 200);
  assert.equal((await reqJson(dstShared.baseUrl, "GET", "/v1/workbench", { headers: hShared })).status, 200);

  const retryManagedBrowse = await reqJson(dstShared.baseUrl, "POST", "/v1/traces/restore/apply", {
    headers: hShared,
    body: bundle,
  });
  assert.equal(retryManagedBrowse.status, 200);
  assert.equal(retryManagedBrowse.json.restoreMode, "idempotent_retry");
  assert.equal(retryManagedBrowse.json.insertedEvents, 0);

  // Even if an unmanaged issue is cached in task_snapshots, strict idempotent retry & export stay scoped to managed tasks!
  dstShared.srv.db
    .prepare(
      `INSERT INTO task_snapshots (issue_id, company_id, project_id, identifier, title, status, assignee_user_id, task_context_json, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      unmanagedIssueId,
      seed.companyId,
      projectA,
      "UNM-CACHED",
      "Unmanaged display row",
      "todo",
      null,
      JSON.stringify({ goal: "U", acceptanceCriteria: ["U"], role: "human_owner", snapshotAt: new Date().toISOString() }),
      new Date().toISOString()
    );
  dstShared.srv.db
    .prepare("UPDATE task_snapshots SET fetched_at = ? WHERE issue_id = ?")
    .run(new Date().toISOString(), managedIssueId);

  const retryWithUnmanagedCacheVal = await reqJson(dstShared.baseUrl, "POST", "/v1/traces/restore/validate", {
    headers: hShared,
    body: bundle,
  });
  const retryWithUnmanagedCacheApp = await reqJson(dstShared.baseUrl, "POST", "/v1/traces/restore/apply", {
    headers: hShared,
    body: bundle,
  });
  assert.equal(retryWithUnmanagedCacheVal.status, 200);
  assert.equal(retryWithUnmanagedCacheVal.json.restoreMode, "idempotent_retry");
  assert.equal(retryWithUnmanagedCacheApp.status, 200);
  assert.equal(retryWithUnmanagedCacheApp.json.insertedEvents, 0);

  const reExportScoped = (await reqJson(dstShared.baseUrl, "GET", "/v1/traces/export", { headers: hShared })).json;
  assert.equal(reExportScoped.taskMappings.length, 1);
  assert.equal(reExportScoped.taskMappings[0].issue_id, managedIssueId);

  record("RC31-S5-ManagedBrowseIdempotent", "Restored DB browsing managed task preserves 200 idempotent_retry with 0 inserts", {
    restoreMode: retryManagedBrowse.json.restoreMode,
  });
  record("RC31-S6-UnmanagedBrowseIdempotent", "Restored DB browsing/caching unmanaged task preserves 200 idempotent_retry and stays excluded from export", {
    exportedTaskCount: reExportScoped.taskMappings.length,
  });

  // =========================================================================
  // 7. Real business mutations (participant, human progress, artifact, Paperclip native move) MUST reject old bundle 409!
  // =========================================================================
  {
    const dstPart = await createIsolatedServer("dst7-participant", 3287);
    const hPart = await loginOwner(dstPart.baseUrl);
    assert.equal((await reqJson(dstPart.baseUrl, "POST", "/v1/traces/restore/apply", { headers: hPart, body: bundle })).status, 200);
    // Linking a participant on previously-unmanaged issue makes it a managed task -> old bundle MUST be rejected 409!
    assert.equal(
      (
        await reqJson(dstPart.baseUrl, "POST", `/v1/issues/${unmanagedIssueId}/participants`, {
          headers: hPart,
          body: { principalId: "obs-1", role: "observer" },
        })
      ).status,
      201
    );
    const digestPartBefore = fullStateDigest(dstPart.srv.db);
    const rejPart = await reqJson(dstPart.baseUrl, "POST", "/v1/traces/restore/validate", { headers: hPart, body: bundle });
    assert.equal(rejPart.status, 409);
    assert.equal(fullStateDigest(dstPart.srv.db), digestPartBefore);

    // Human progress on managed task -> 409
    const dstProg = await createIsolatedServer("dst7-progress", 3288);
    const hProg = await loginOwner(dstProg.baseUrl);
    assert.equal((await reqJson(dstProg.baseUrl, "POST", "/v1/traces/restore/apply", { headers: hProg, body: bundle })).status, 200);
    assert.equal(
      (
        await reqJson(dstProg.baseUrl, "POST", `/v1/issues/${managedIssueId}/human-events`, {
          headers: hProg,
          body: { eventId: "rc31_prog_1", occurredAt: new Date().toISOString(), eventType: "human.task.progress_recorded", payload: { summary: "Real change" } },
        })
      ).status,
      201
    );
    assert.equal((await reqJson(dstProg.baseUrl, "POST", "/v1/traces/restore/validate", { headers: hProg, body: bundle })).status, 409);

    // Artifact publish after reauth -> 409
    const reauth = await reqJson(dstProg.baseUrl, "POST", `/v1/sessions/${sessId}/reauthorize`, { headers: hProg, body: {} });
    assert.equal(reauth.status, 200);
    assert.equal(
      (
        await reqJson(dstProg.baseUrl, "POST", `/v1/sessions/${sessId}/events`, {
          headers: { authorization: `Bearer ${reauth.json.token}` },
          body: {
            eventId: "rc31_evt_art2",
            runId: "rc31_run_1",
            producerSeq: 3,
            occurredAt: new Date().toISOString(),
            eventType: "external.artifact.published",
            artifactMetadata: { artifactVersionId: "rc31-art-2", label: "RC3.1 Artifact v2" },
            payload: { artifactVersionId: "rc31-art-2" },
          },
        })
      ).status,
      200
    );
    assert.equal((await reqJson(dstProg.baseUrl, "POST", "/v1/traces/restore/apply", { headers: hProg, body: bundle })).status, 409);

    // Paperclip native project move (without opening Sidecar) on previously clean restored dstShared -> 409!
    assert.equal(
      (await reqJson(PAPERCLIP_URL, "PATCH", `/api/issues/${managedIssueId}`, { body: { projectId: projectB } })).status,
      200
    );
    const rejNative = await reqJson(dstShared.baseUrl, "POST", "/v1/traces/restore/validate", {
      headers: hShared,
      body: bundle,
    });
    assert.equal(rejNative.status, 409);

    record("RC31-S7-RealBusinessMutationsReject", "Real mutations (participant, progress, artifact, Paperclip native move) all reject old bundle 409", {
      partReject: rejPart.status,
      nativeReject: rejNative.status,
    });
  }

  // =========================================================================
  // 8. Transaction fault during restore on cache-polluted empty DB -> full atomic rollback (cache + audit + business all intact)
  // =========================================================================
  {
    // Export current moved state so authoritative check passes against Paperclip live projectB
    const freshAfterMove = (await reqJson(src.baseUrl, "GET", "/v1/traces/export", { headers: hSrc })).json;
    const dstFault = await createIsolatedServer("dst8-fault", 3289);
    const hFault = await loginOwner(dstFault.baseUrl);
    dstFault.srv.db
      .prepare(
        `INSERT INTO task_snapshots (issue_id, company_id, project_id, identifier, title, status, assignee_user_id, task_context_json, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        unmanagedIssueId,
        seed.companyId,
        projectA,
        "UNM-RB",
        "Must Rollback Cache",
        "todo",
        null,
        JSON.stringify({ goal: "RB", acceptanceCriteria: ["RB"], role: "human_owner", snapshotAt: "2026-01-01T00:00:00Z" }),
        "2026-01-01T00:00:00Z"
      );
    dstFault.srv.db
      .prepare(
        "INSERT INTO audit_conflicts (company_id, event_id, session_id, conflict_kind, detail, recorded_at) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(seed.companyId, "audit_rb_1", null, "rollback_guard", "Keep audit row", "2026-01-01T00:00:00Z");

    const snapBeforeFault = fullStateDigest(dstFault.srv.db);
    const cacheBeforeFault = sha256Hex(
      canonicalStringify(dstFault.srv.db.prepare("SELECT * FROM task_snapshots ORDER BY issue_id").all())
    );
    dstFault.srv.db.exec(
      "CREATE TEMP TRIGGER rc31_fault BEFORE INSERT ON trace_events BEGIN SELECT RAISE(ABORT, 'synthetic restore abort'); END;"
    );
    const faultApply = await reqJson(dstFault.baseUrl, "POST", "/v1/traces/restore/apply", {
      headers: hFault,
      body: freshAfterMove,
    });
    dstFault.srv.db.exec("DROP TRIGGER rc31_fault;");
    assert.ok(faultApply.status >= 400);
    assert.equal(fullStateDigest(dstFault.srv.db), snapBeforeFault);
    assert.equal(
      sha256Hex(canonicalStringify(dstFault.srv.db.prepare("SELECT * FROM task_snapshots ORDER BY issue_id").all())),
      cacheBeforeFault,
      "Transaction rollback must even restore pre-existing cache state identically"
    );
    record("RC31-S8-TransactionFaultRollback", "Restore fault rolls back DELETE task_snapshots and all tables atomically", {
      faultStatus: faultApply.status,
    });
  }

  // =========================================================================
  // 9. Paperclip unreachable -> 503 fail-closed on empty validate/apply, non-empty retry, and formal export
  // =========================================================================
  {
    const freshAfterMove = (await reqJson(src.baseUrl, "GET", "/v1/traces/export", { headers: hSrc })).json;
    const srvOffEmpty = await createIsolatedServer("dst9-offline-empty", 3290, "http://127.0.0.1:39997");
    const hOffE = await loginOwner(srvOffEmpty.baseUrl);
    const offVal = await reqJson(srvOffEmpty.baseUrl, "POST", "/v1/traces/restore/validate", {
      headers: hOffE,
      body: freshAfterMove,
    });
    const offApp = await reqJson(srvOffEmpty.baseUrl, "POST", "/v1/traces/restore/apply", {
      headers: hOffE,
      body: freshAfterMove,
    });
    const offExp = await reqJson(srvOffEmpty.baseUrl, "GET", "/v1/traces/export", { headers: hOffE });
    assert.equal(offVal.status, 503);
    assert.equal(offApp.status, 503);
    assert.equal(offExp.status, 503);

    // Non-empty DB offline validate/apply MUST also reject 503 (never return 200 idempotent_retry)
    const nonEmptyOfflineDb = path.join(TEST_DIR, "dst9-offline-nonempty.sqlite");
    const onlineSetup = await createIsolatedServer("dst9-setup", 3292, PAPERCLIP_URL, nonEmptyOfflineDb);
    const hSetup = await loginOwner(onlineSetup.baseUrl);
    assert.equal((await reqJson(onlineSetup.baseUrl, "POST", "/v1/traces/restore/apply", { headers: hSetup, body: freshAfterMove })).status, 200);
    await onlineSetup.srv.close();
    const srvOffNonEmpty = await createIsolatedServer("dst9-offline-ne", 3293, "http://127.0.0.1:39997", nonEmptyOfflineDb);
    const hOffNE = await loginOwner(srvOffNonEmpty.baseUrl);
    const offNeVal = await reqJson(srvOffNonEmpty.baseUrl, "POST", "/v1/traces/restore/validate", { headers: hOffNE, body: freshAfterMove });
    const offNeApp = await reqJson(srvOffNonEmpty.baseUrl, "POST", "/v1/traces/restore/apply", { headers: hOffNE, body: freshAfterMove });
    assert.equal(offNeVal.status, 503);
    assert.equal(offNeApp.status, 503);
    record("RC31-S9-PaperclipUnreachable", "Paperclip unreachable safely rejects empty & non-empty restore and formal export with 503", {
      emptyValidate: offVal.status,
      emptyApply: offApp.status,
      nonEmptyValidate: offNeVal.status,
      nonEmptyApply: offNeApp.status,
      exportStatus: offExp.status,
    });
  }

  // =========================================================================
  // 10. Legacy bundle compatibility: valid bundle with extra pure-cache taskMappings entry restores & idempotent retries cleanly
  // =========================================================================
  {
    const freshAfterMove = (await reqJson(src.baseUrl, "GET", "/v1/traces/export", { headers: hSrc })).json;
    const legacyBundle = structuredClone(freshAfterMove);
    legacyBundle.taskMappings.push({
      issue_id: unmanagedIssueId,
      company_id: seed.companyId,
      project_id: projectA,
      identifier: "LEGACY-CACHE",
      title: "Legacy Pure-Cache Entry",
      status: "todo",
      assignee_user_id: null,
      task_context_json: JSON.stringify({
        goal: "Legacy Pure-Cache Entry",
        acceptanceCriteria: ["Legacy Pure-Cache Entry"],
        role: "human_owner",
        snapshotAt: "2026-12-01T00:00:00Z",
      }),
      fetched_at: "2026-12-01T00:00:00Z",
    });
    legacyBundle.manifest.taskMappingsCount = legacyBundle.taskMappings.length;
    legacyBundle.manifest.taskMappingsSha256 = sha256Hex(canonicalStringify(legacyBundle.taskMappings));

    const dstLegacy = await createIsolatedServer("dst10-legacy", 3291);
    const hLeg = await loginOwner(dstLegacy.baseUrl);
    const legVal = await reqJson(dstLegacy.baseUrl, "POST", "/v1/traces/restore/validate", {
      headers: hLeg,
      body: legacyBundle,
    });
    assert.equal(legVal.status, 200);
    assert.equal(legVal.json.restoreMode, "empty_target_full_restore");

    const legApp = await reqJson(dstLegacy.baseUrl, "POST", "/v1/traces/restore/apply", {
      headers: hLeg,
      body: legacyBundle,
    });
    assert.equal(legApp.status, 200);
    assert.equal(dstLegacy.srv.db.prepare("SELECT count(*) AS cnt FROM task_snapshots").get().cnt, 1);

    const legRetry = await reqJson(dstLegacy.baseUrl, "POST", "/v1/traces/restore/apply", {
      headers: hLeg,
      body: legacyBundle,
    });
    assert.equal(legRetry.status, 200);
    assert.equal(legRetry.json.restoreMode, "idempotent_retry");
    assert.equal(legRetry.json.insertedEvents, 0);

    record("RC31-S10-LegacyPureCacheCompat", "Legacy bundle with extra pure-cache taskMappings row restores cleanly and retries idempotently", {
      restoredTasksCount: 1,
      retryMode: legRetry.json.restoreMode,
    });
  }

  assert.equal(report.scenarios.length, 10);
  report.pass = true;
  writeFileSync(REPORT_OUT, JSON.stringify(report, null, 2), "utf8");
  console.log(`\nALL ${report.scenarios.length} RC3.1 CACHE-ISOLATION & RESTORE SCENARIOS PASSED!`);
} finally {
  for (const srv of opened.reverse()) {
    await srv.close().catch(() => {});
  }
  rmSync(TEST_DIR, { recursive: true, force: true });
}
