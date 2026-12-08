import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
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

const execFileAsync = promisify(execFile);
const WIN_PS51 = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
const PG_PORT = Number(process.env.PAPERCLIP_PG_PORT ?? 54329);
const PAPERCLIP_SOURCE_DIR =
  process.env.PAPERCLIP_SOURCE_DIR ?? "D:\\Workspace\\AIWorkHub\\phase0\\evidence\\paperclip-source-v2026.1202.0";
const pgRequire = createRequire(path.join(PAPERCLIP_SOURCE_DIR, "packages", "db", "package.json"));
const postgres = pgRequire("postgres");

const TEST_DIR = createTestWorkspace("wp1-cons-");
const EVIDENCE_DIR = process.env.WORKHUB_RC3_EVIDENCE_DIR
  ? path.resolve(process.env.WORKHUB_RC3_EVIDENCE_DIR)
  : path.join(WORKHUB_ROOT, "docs", "evidence");
mkdirSync(EVIDENCE_DIR, { recursive: true });
const REPORT_OUT = path.join(EVIDENCE_DIR, "wp1-consistency-report.json");

const OWNER = {
  ownerId: "owner_wp1_suite",
  username: "wp1owner",
  displayName: "WP1 Suite Owner",
  password: "wp1-synthetic-owner-pass-2026",
  paperclipUserRef: "local-board",
};

const ALL_TABLES = [...BUSINESS_TABLES, "task_workhub_meta"];
function fullDbDigest(db) {
  return sha256Hex(canonicalStringify(ALL_TABLES.map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all())));
}

async function runPs(args, extraEnv = {}) {
  return execFileAsync(WIN_PS51, ["-NoProfile", "-ExecutionPolicy", "Bypass", ...args], {
    encoding: "utf8",
    env: { ...process.env, npm_config_offline: "true", ...extraEnv },
  });
}

async function runNodeScript(args) {
  return execFileAsync(process.execPath, args, { encoding: "utf8", env: { ...process.env } });
}

async function loginOwner(baseUrl, owner = OWNER) {
  const res = await reqJson(baseUrl, "POST", "/v1/owner/login", {
    body: { username: owner.username, password: owner.password },
  });
  assert.equal(res.status, 200, `Owner login failed: ${JSON.stringify(res.json)}`);
  return res.json.sessionToken;
}

const seed = await ensureSyntheticPaperclipSeed(PAPERCLIP_URL);
const pwFile = path.join(TEST_DIR, "wp1-owner-pw.token");
writeFileSync(pwFile, OWNER.password, "utf8");

const createdDrDbs = [];
const openedServers = [];
const activeDrInstances = [];
const report = {
  verifiedAt: new Date().toISOString(),
  paperclipUrl: PAPERCLIP_URL,
  pgPort: PG_PORT,
  invariants: {
    I1_formal_paired_backup_empty_restore: false,
    I2_restored_state_matches_authoritative: false,
    I3_historical_trace_not_rewritten: false,
    I4_browse_cache_refresh_preserves_idempotency: false,
    I5_real_business_mutation_never_ignored: false,
    I6_illegal_and_unreachable_ops_rejected_zero_writes: false,
  },
  scenarios: [],
  pass: false,
};

function recordScenario(id, name, details) {
  report.scenarios.push({ id, name, pass: true, ...details });
  console.log(`PASS [${id}] ${name}`);
}

try {
  // Seed a second project under seed.companyId so legal same-company project moves work
  const proj2Res = await reqJson(PAPERCLIP_URL, "POST", `/api/companies/${seed.companyId}/projects`, {
    body: { name: "Synthetic Target Project B", status: "in_progress" },
  });
  assert.equal(proj2Res.status, 201);
  const projectA = seed.projectId;
  const projectB = proj2Res.json.id;

  const issBRes = await reqJson(PAPERCLIP_URL, "POST", `/api/companies/${seed.companyId}/issues`, {
    body: {
      projectId: projectA,
      title: "WP1 Secondary Authoritative Test Issue",
      description: "Initial line 1\nInitial line 2",
      status: "todo",
      priority: "medium",
    },
  });
  assert.equal(issBRes.status, 201);
  const issueA = seed.issueId;
  const issueB = issBRes.json.id;

  const db1Path = path.join(TEST_DIR, "wp1-primary.sqlite");
  const srv1 = createWorkHubServer({
    port: 3271,
    dbPath: db1Path,
    logPath: path.join(TEST_DIR, "wp1-primary.log"),
    paperclipUrl: PAPERCLIP_URL,
    bootstrapOwner: OWNER,
  });
  await srv1.start();
  openedServers.push(srv1);
  const URL1 = "http://127.0.0.1:3271";

  const tok1 = await loginOwner(URL1);
  const h1 = { authorization: `Bearer ${tok1}` };

  // Register sessions and record initial historical Trace events in Project A
  const regA = await reqJson(URL1, "POST", "/v1/sessions", {
    headers: h1,
    body: { issueId: issueA, toolId: "codex-cli", role: "executor", principalId: "wp1-codex-a", agentId: "codex-wp1" },
  });
  assert.equal(regA.status, 201);
  const sessA = regA.json.session.sessionId;
  const extHA = { authorization: `Bearer ${regA.json.token}` };

  assert.equal(
    (
      await reqJson(URL1, "POST", `/v1/sessions/${sessA}/events`, {
        headers: extHA,
        body: {
          eventId: "wp1_a_start",
          runId: "wp1_run_a",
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
      await reqJson(URL1, "POST", `/v1/sessions/${sessA}/events`, {
        headers: extHA,
        body: {
          eventId: "wp1_a_art",
          runId: "wp1_run_a",
          producerSeq: 2,
          occurredAt: new Date().toISOString(),
          eventType: "external.artifact.published",
          artifactMetadata: { artifactVersionId: "wp1-art-1", label: "WP1 Draft v1" },
          payload: { artifactVersionId: "wp1-art-1" },
        },
      })
    ).status,
    200
  );
  assert.equal(
    (
      await reqJson(URL1, "POST", "/v1/artifact-versions/wp1-art-1/approvals", {
        headers: h1,
        body: {
          eventId: "wp1_a_app",
          occurredAt: new Date().toISOString(),
          decision: "approved",
          explicitConfirmation: true,
        },
      })
    ).status,
    201
  );

  // Also bind issueB so both tasks are present
  const regB = await reqJson(URL1, "POST", "/v1/sessions", {
    headers: h1,
    body: { issueId: issueB, toolId: "workbuddy", role: "executor", principalId: "wp1-wb-b", agentId: "wb-wp1" },
  });
  assert.equal(regB.status, 201);
  assert.equal(
    (
      await reqJson(URL1, "POST", `/v1/sessions/${regB.json.session.sessionId}/events`, {
        headers: { authorization: `Bearer ${regB.json.token}` },
        body: {
          eventId: "wp1_b_start",
          runId: "wp1_run_b",
          producerSeq: 1,
          occurredAt: new Date().toISOString(),
          eventType: "external.run.started",
          payload: { runState: "running" },
        },
      })
    ).status,
    200
  );

  // Export Baseline Bundle0 & Run Baseline Paired Backup0
  const exp0Res = await reqJson(URL1, "GET", "/v1/traces/export", { headers: h1 });
  assert.equal(exp0Res.status, 200);
  const bundle0 = exp0Res.json;
  assert.equal(bundle0.manifest.authoritativeVerification.verified, true);
  assert.equal(bundle0.taskMappings.find((t) => t.issue_id === issueA).project_id, projectA);

  const bk0Dir = path.join(TEST_DIR, "backup-gen0");
  const { stdout: bk0Raw } = await runPs([
    "-File",
    path.join(WORKHUB_ROOT, "scripts", "backup-all.ps1"),
    "-WorkHubUrl",
    URL1,
    "-PaperclipUrl",
    PAPERCLIP_URL,
    "-PgPort",
    String(PG_PORT),
    "-Username",
    OWNER.username,
    "-PasswordFile",
    pwFile,
    "-OutDir",
    bk0Dir,
  ]);
  const bk0 = JSON.parse(bk0Raw);
  assert.equal(bk0.manifestVersion, "v0.1-rc3");
  assert.equal(bk0.consistencyMode, "verified_paired_snapshot");
  assert.equal(bk0.pairedVerification.ok, true);

  // =========================================================================
  // SCENARIO 1 & 9: Native Paperclip project move (WITHOUT opening Sidecar or sending new events)
  // + stale bundle0 rejection + formal paired backup + empty DR restore + post-restore reauth/continue/gen2 DR
  // =========================================================================
  {
    const moveRes = await reqJson(PAPERCLIP_URL, "PATCH", `/api/issues/${issueA}`, {
      body: { projectId: projectB },
    });
    assert.equal(moveRes.status, 200);
    assert.equal(moveRes.json.projectId, projectB);

    // Crucial: DO NOT open /v1/workbench or /v1/issues/:id/external-runs or send new events!
    // Check SQLite task_snapshots still caches projectA before export/restore checks
    const staleRow = srv1.db.prepare("SELECT project_id FROM task_snapshots WHERE issue_id = ?").get(issueA);
    assert.equal(staleRow.project_id, projectA, "Precondition: Sidecar cache was still unrefreshed before check");

    // Old bundle0 against non-empty srv1 MUST return 409 (MUST NOT report idempotent_retry!)
    const srv1BeforeOldVal = fullDbDigest(srv1.db);
    const oldValNonEmpty = await reqJson(URL1, "POST", "/v1/traces/restore/validate", { headers: h1, body: bundle0 });
    const oldAppNonEmpty = await reqJson(URL1, "POST", "/v1/traces/restore/apply", { headers: h1, body: bundle0 });
    assert.equal(oldValNonEmpty.status, 409);
    assert.equal(oldValNonEmpty.json.valid, false);
    assert.equal(oldAppNonEmpty.status, 409);
    assert.equal(fullDbDigest(srv1.db), srv1BeforeOldVal, "Rejected restore left srv1 DB completely untouched");

    // Old bundle0 against an EMPTY target when live Paperclip already moved to projectB MUST ALSO fail 409!
    const srvEmpty = createWorkHubServer({
      port: 3272,
      dbPath: path.join(TEST_DIR, "wp1-empty-check.sqlite"),
      logPath: path.join(TEST_DIR, "wp1-empty-check.log"),
      paperclipUrl: PAPERCLIP_URL,
      bootstrapOwner: OWNER,
    });
    await srvEmpty.start();
    openedServers.push(srvEmpty);
    const hEmpty = { authorization: `Bearer ${await loginOwner("http://127.0.0.1:3272")}` };
    const beforeEmpty = fullDbDigest(srvEmpty.db);
    const oldOnEmpty = await reqJson("http://127.0.0.1:3272", "POST", "/v1/traces/restore/apply", {
      headers: hEmpty,
      body: bundle0,
    });
    assert.equal(oldOnEmpty.status, 409);
    assert.equal(oldOnEmpty.json.error, "authoritative_state_mismatch");
    assert.equal(fullDbDigest(srvEmpty.db), beforeEmpty);

    // Run formal paired backup WITHOUT visiting Sidecar!
    const bkMovedDir = path.join(TEST_DIR, "backup-after-native-move");
    const { stdout: bkMovedRaw } = await runPs([
      "-File",
      path.join(WORKHUB_ROOT, "scripts", "backup-all.ps1"),
      "-WorkHubUrl",
      URL1,
      "-PaperclipUrl",
      PAPERCLIP_URL,
      "-PgPort",
      String(PG_PORT),
      "-Username",
      OWNER.username,
      "-PasswordFile",
      pwFile,
      "-OutDir",
      bkMovedDir,
    ]);
    const bkMoved = JSON.parse(bkMovedRaw);
    assert.equal(bkMoved.manifestVersion, "v0.1-rc3");
    assert.equal(bkMoved.pairedVerification.ok, true);

    const movedBundle = JSON.parse(readFileSync(path.join(bkMovedDir, "workhub-bundle.json"), "utf8"));
    assert.equal(movedBundle.taskMappings.find((t) => t.issue_id === issueA).project_id, projectB);
    const histEventsA = movedBundle.traceJsonl
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((e) => e.issueId === issueA);
    assert.ok(histEventsA.length >= 3);
    assert.ok(histEventsA.every((e) => e.projectId === projectA), "Historical Trace MUST retain original projectA");

    // Official empty-target restore via restore-paired.ps1 (Gen 1 after move)
    const dr1Db = `wp1_dr1_${Date.now()}`;
    createdDrDbs.push(dr1Db);
    const dr1Dir = path.join(TEST_DIR, "wp1-dr1-dir");
    const dr1Inst = "wp1-dr1";
    activeDrInstances.push({
      instanceId: dr1Inst,
      pcPort: 3121,
      whPort: 3275,
      dbPath: path.join(dr1Dir, "workhub.sqlite"),
      pcDir: path.join(dr1Dir, "paperclip-home"),
    });
    const { stdout: dr1Raw } = await runPs([
      "-File",
      path.join(WORKHUB_ROOT, "scripts", "restore-paired.ps1"),
      "-BackupDir",
      bkMovedDir,
      "-TargetDb",
      dr1Db,
      "-TargetDataDir",
      dr1Dir,
      "-InstanceId",
      dr1Inst,
      "-PaperclipPort",
      "3121",
      "-WorkHubPort",
      "3275",
      "-PgPort",
      String(PG_PORT),
      "-Username",
      OWNER.username,
      "-PasswordFile",
      pwFile,
    ]);
    const dr1 = JSON.parse(dr1Raw);
    assert.equal(dr1.ok, true);
    assert.equal(dr1.association.verifiedTasksCount, 2);
    assert.equal(dr1.association.heartbeatRunsForBundleCompanies, 0);

    // Check DR1 Workbench & Timeline & PG state match authoritative Project B + historical Project A
    const tokDr1 = await loginOwner("http://127.0.0.1:3275");
    const hDr1 = { authorization: `Bearer ${tokDr1}` };
    const wbDr1 = (await reqJson("http://127.0.0.1:3275", "GET", "/v1/workbench", { headers: hDr1 })).json;
    const taskADr1 = wbDr1.tasks.find((t) => t.id === issueA);
    assert.equal(taskADr1.projectId, projectB);

    const tlDr1 = (await reqJson("http://127.0.0.1:3275", "GET", `/v1/timeline?issueId=${issueA}`, { headers: hDr1 })).json;
    assert.ok(tlDr1.events.every((e) => e.projectId === projectA));

    // Scenario 9 closed-loop on DR1: reauthorize session, continue external reporting, backup again, restore Gen2!
    const reauth1 = await reqJson("http://127.0.0.1:3275", "POST", `/v1/sessions/${sessA}/reauthorize`, {
      headers: hDr1,
      body: {},
    });
    assert.equal(reauth1.status, 200);
    const contEvt = await reqJson("http://127.0.0.1:3275", "POST", `/v1/sessions/${sessA}/events`, {
      headers: { authorization: `Bearer ${reauth1.json.token}` },
      body: {
        eventId: "wp1_post_dr1_evt",
        runId: "wp1_run_a",
        producerSeq: 3,
        occurredAt: new Date().toISOString(),
        eventType: "external.run.status_reported",
        payload: { runState: "completed_reported", progressSummary: "Continued after DR1" },
      },
    });
    assert.equal(contEvt.status, 200);

    const bkGen2Dir = path.join(TEST_DIR, "backup-gen2");
    const { stdout: bkGen2Raw } = await runPs([
      "-File",
      path.join(WORKHUB_ROOT, "scripts", "backup-all.ps1"),
      "-WorkHubUrl",
      "http://127.0.0.1:3275",
      "-PaperclipUrl",
      "http://127.0.0.1:3121",
      "-PgPort",
      String(PG_PORT),
      "-TargetDb",
      dr1Db,
      "-Username",
      OWNER.username,
      "-PasswordFile",
      pwFile,
      "-OutDir",
      bkGen2Dir,
    ]);
    const bkGen2 = JSON.parse(bkGen2Raw);
    assert.equal(bkGen2.bundleEvents, 5);
    assert.equal(bkGen2.pairedVerification.ok, true);

    // Stop DR1 cleanly before Gen2 DR restore
    await runPs([
      "-File",
      path.join(WORKHUB_ROOT, "scripts", "stop-workhub.ps1"),
      "-InstanceId",
      dr1Inst,
      "-PaperclipPort",
      "3121",
      "-WorkHubPort",
      "3275",
      "-PgPort",
      String(PG_PORT),
      "-DbPath",
      path.join(dr1Dir, "workhub.sqlite"),
      "-PaperclipDataDir",
      path.join(dr1Dir, "paperclip-home"),
    ]);

    const dr2Db = `wp1_dr2_${Date.now()}`;
    createdDrDbs.push(dr2Db);
    const dr2Dir = path.join(TEST_DIR, "wp1-dr2-dir");
    const dr2Inst = "wp1-dr2";
    activeDrInstances.push({
      instanceId: dr2Inst,
      pcPort: 3122,
      whPort: 3276,
      dbPath: path.join(dr2Dir, "workhub.sqlite"),
      pcDir: path.join(dr2Dir, "paperclip-home"),
    });
    const { stdout: dr2Raw } = await runPs([
      "-File",
      path.join(WORKHUB_ROOT, "scripts", "restore-paired.ps1"),
      "-BackupDir",
      bkGen2Dir,
      "-TargetDb",
      dr2Db,
      "-TargetDataDir",
      dr2Dir,
      "-InstanceId",
      dr2Inst,
      "-PaperclipPort",
      "3122",
      "-WorkHubPort",
      "3276",
      "-PgPort",
      String(PG_PORT),
      "-Username",
      OWNER.username,
      "-PasswordFile",
      pwFile,
    ]);
    const dr2 = JSON.parse(dr2Raw);
    assert.equal(dr2.ok, true);
    assert.equal(dr2.association.verifiedTasksCount, 2);
    assert.equal(dr2.association.heartbeatRunsForBundleCompanies, 0);

    await runPs([
      "-File",
      path.join(WORKHUB_ROOT, "scripts", "stop-workhub.ps1"),
      "-InstanceId",
      dr2Inst,
      "-PaperclipPort",
      "3122",
      "-WorkHubPort",
      "3276",
      "-PgPort",
      String(PG_PORT),
      "-DbPath",
      path.join(dr2Dir, "workhub.sqlite"),
      "-PaperclipDataDir",
      path.join(dr2Dir, "paperclip-home"),
    ]);

    report.invariants.I1_formal_paired_backup_empty_restore = true;
    report.invariants.I2_restored_state_matches_authoritative = true;
    report.invariants.I3_historical_trace_not_rewritten = true;
    recordScenario("WP1-S1-NativeMove", "Native Paperclip project move (no Sidecar refresh) -> old bundle 409, new paired backup & empty DR succeed, historical Trace preserved", {
      dr1Db,
      dr2Db,
      oldValStatus: oldValNonEmpty.status,
      oldOnEmptyStatus: oldOnEmpty.status,
    });
    recordScenario("WP1-S9-ClosedLoop", "Post-restore reauthorize, continue reporting, Gen-2 backup-all & Gen-2 restore-paired closed loop", {
      gen2Events: bkGen2.bundleEvents,
    });
  }

  // =========================================================================
  // SCENARIO 5: Browse-only (cache fetched_at/snapshotAt changes only) -> 200 idempotent_retry, 0 writes
  // =========================================================================
  {
    const srvBrowse = createWorkHubServer({
      port: 3273,
      dbPath: path.join(TEST_DIR, "wp1-browse.sqlite"),
      logPath: path.join(TEST_DIR, "wp1-browse.log"),
      paperclipUrl: PAPERCLIP_URL,
      bootstrapOwner: OWNER,
    });
    await srvBrowse.start();
    openedServers.push(srvBrowse);
    const hBr = { authorization: `Bearer ${await loginOwner("http://127.0.0.1:3273")}` };

    const exp5Res = await reqJson(URL1, "GET", "/v1/traces/export", { headers: h1 });
    assert.equal(exp5Res.status, 200, `exp5Res failed: ${JSON.stringify(exp5Res.json)}`);
    const freshExport = exp5Res.json;
    const firstApp = await reqJson("http://127.0.0.1:3273", "POST", "/v1/traces/restore/apply", {
      headers: hBr,
      body: freshExport,
    });
    assert.equal(firstApp.status, 200, `firstApp failed: ${JSON.stringify(firstApp.json)}`);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal((await reqJson("http://127.0.0.1:3273", "GET", `/v1/issues/${issueA}/external-runs`, { headers: hBr })).status, 200);
    assert.equal((await reqJson("http://127.0.0.1:3273", "GET", "/v1/workbench", { headers: hBr })).status, 200);

    const beforeRetry = fullDbDigest(srvBrowse.db);
    const retryVal = await reqJson("http://127.0.0.1:3273", "POST", "/v1/traces/restore/validate", {
      headers: hBr,
      body: freshExport,
    });
    const retryApp = await reqJson("http://127.0.0.1:3273", "POST", "/v1/traces/restore/apply", {
      headers: hBr,
      body: freshExport,
    });
    assert.equal(retryVal.status, 200);
    assert.equal(retryVal.json.restoreMode, "idempotent_retry");
    assert.equal(retryApp.status, 200);
    assert.equal(retryApp.json.insertedEvents, 0);
    assert.equal(fullDbDigest(srvBrowse.db), beforeRetry);
    report.invariants.I4_browse_cache_refresh_preserves_idempotency = true;
    recordScenario("WP1-S5-BrowseOnly", "Browse task details & workbench does not break strict idempotent retry", {
      restoreMode: retryApp.json.restoreMode,
    });

    // =========================================================================
    // SCENARIO 2: Native title change (no Sidecar visit) -> old bundle 409, new bundle restores
    // =========================================================================
    const newTitle = "WP1 Native Title Mutated";
    assert.equal(
      (await reqJson(PAPERCLIP_URL, "PATCH", `/api/issues/${issueB}`, { body: { title: newTitle } })).status,
      200
    );
    const beforeTitleReject = fullDbDigest(srvBrowse.db);
    const valOldAfterTitle = await reqJson("http://127.0.0.1:3273", "POST", "/v1/traces/restore/validate", {
      headers: hBr,
      body: freshExport,
    });
    assert.equal(valOldAfterTitle.status, 409);
    assert.equal(fullDbDigest(srvBrowse.db), beforeTitleReject);

    // =========================================================================
    // SCENARIO 3: Native status & assignee change (no Sidecar visit) -> old bundle 409, new bundle restores
    // =========================================================================
    const expAfterTitle = (await reqJson(URL1, "GET", "/v1/traces/export", { headers: h1 })).json;
    assert.equal(expAfterTitle.taskMappings.find((t) => t.issue_id === issueB).title, newTitle);
    assert.equal(
      (
        await reqJson(PAPERCLIP_URL, "PATCH", `/api/issues/${issueB}`, {
          body: { status: "in_progress", assigneeUserId: "local-board" },
        })
      ).status,
      200
    );
    const valOldAfterStatus = await reqJson("http://127.0.0.1:3273", "POST", "/v1/traces/restore/validate", {
      headers: hBr,
      body: expAfterTitle,
    });
    assert.equal(valOldAfterStatus.status, 409);

    const expAfterStatus = (await reqJson(URL1, "GET", "/v1/traces/export", { headers: h1 })).json;
    const issBMap = expAfterStatus.taskMappings.find((t) => t.issue_id === issueB);
    assert.equal(issBMap.status, "in_progress");
    assert.equal(issBMap.assignee_user_id, "local-board");
    report.invariants.I5_real_business_mutation_never_ignored = true;
    recordScenario("WP1-S2-NativeTitle", "Native Paperclip title change (no Sidecar visit) rejected 409 on old bundle & captured in new export", {
      statusOnOld: valOldAfterTitle.status,
    });
    recordScenario("WP1-S3-NativeStatusAssignee", "Native Paperclip status/assignee change (no Sidecar visit) rejected 409 on old bundle & captured in new export", {
      statusOnOld: valOldAfterStatus.status,
    });

    // =========================================================================
    // SCENARIO 4: WorkHub PATCH /v1/issues/:id + SCENARIO 6: Multi-mutation combo
    // =========================================================================
    const whPatch = await reqJson(URL1, "PATCH", `/v1/issues/${issueB}`, {
      headers: h1,
      body: {
        projectId: projectB,
        title: "WP1 WorkHub Combo Updated Title",
        status: "done",
        category: "development",
        nextAction: "Verify combo bundle",
      },
    });
    assert.equal(whPatch.status, 200);
    // Also record a new human event after move on issueB so trace spans both Project A and Project B!
    const postMoveHuman = await reqJson(URL1, "POST", `/v1/issues/${issueB}/human-events`, {
      headers: h1,
      body: {
        eventId: "wp1_b_after_move",
        occurredAt: new Date().toISOString(),
        eventType: "human.task.progress_recorded",
        payload: { summary: "Updated in Project B" },
      },
    });
    assert.equal(postMoveHuman.status, 201);
    assert.equal(postMoveHuman.json.event.projectId, projectB);

    const oldComboReject = await reqJson("http://127.0.0.1:3273", "POST", "/v1/traces/restore/validate", {
      headers: hBr,
      body: expAfterStatus,
    });
    assert.equal(oldComboReject.status, 409);

    const comboBundle = (await reqJson(URL1, "GET", "/v1/traces/export", { headers: h1 })).json;
    const srvCombo = createWorkHubServer({
      port: 3274,
      dbPath: path.join(TEST_DIR, "wp1-combo.sqlite"),
      logPath: path.join(TEST_DIR, "wp1-combo.log"),
      paperclipUrl: PAPERCLIP_URL,
      bootstrapOwner: OWNER,
    });
    await srvCombo.start();
    openedServers.push(srvCombo);
    const hCombo = { authorization: `Bearer ${await loginOwner("http://127.0.0.1:3274")}` };
    const appCombo = await reqJson("http://127.0.0.1:3274", "POST", "/v1/traces/restore/apply", {
      headers: hCombo,
      body: comboBundle,
    });
    assert.equal(appCombo.status, 200);
    const comboEventsB = comboBundle.traceJsonl
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((e) => e.issueId === issueB);
    assert.equal(comboEventsB.find((e) => e.eventId === "wp1_b_start").projectId, projectA);
    assert.equal(comboEventsB.find((e) => e.eventId === "wp1_b_after_move").projectId, projectB);

    recordScenario("WP1-S4-WorkHubPatch", "WorkHub PATCH /v1/issues/:id keeps authoritative state and taskMeta consistent", {
      taskMetaCategory: whPatch.json.taskMeta?.category,
    });
    recordScenario("WP1-S6-MultiCombo", "Combined native + WorkHub edits restore cleanly while historical Trace retains prior projectId", {
      restoredEvents: appCombo.json.insertedEvents,
    });

    // =========================================================================
    // SCENARIO 7: Paperclip unreachable -> fail-closed formal backup & restore verification; readonly distinct
    // =========================================================================
    const srvUnreach = createWorkHubServer({
      port: 3277,
      dbPath: path.join(TEST_DIR, "wp1-unreach.sqlite"),
      logPath: path.join(TEST_DIR, "wp1-unreach.log"),
      paperclipUrl: "http://127.0.0.1:39998",
      bootstrapOwner: OWNER,
    });
    await srvUnreach.start();
    openedServers.push(srvUnreach);
    const hUnreach = { authorization: `Bearer ${await loginOwner("http://127.0.0.1:3277")}` };

    const failExport = await reqJson("http://127.0.0.1:3277", "GET", "/v1/traces/export", { headers: hUnreach });
    assert.equal(failExport.status, 503);
    assert.equal(failExport.json.error, "paperclip_unreachable_for_backup");

    const readonlyExport = await reqJson("http://127.0.0.1:3277", "GET", "/v1/traces/export?readonly=1", {
      headers: hUnreach,
    });
    assert.equal(readonlyExport.status, 200);
    assert.equal(readonlyExport.json.manifest.exportScope, "unverified_readonly");
    assert.equal(readonlyExport.json.manifest.restorable, false);

    // Reject restoring an unverified_readonly export on a live healthy WorkHub instance too!
    const rejectUnverified = await reqJson("http://127.0.0.1:3272", "POST", "/v1/traces/restore/validate", {
      headers: { authorization: `Bearer ${await loginOwner("http://127.0.0.1:3272")}` },
      body: readonlyExport.json,
    });
    assert.equal(rejectUnverified.status, 400);
    assert.equal(rejectUnverified.json.error, "unverified_bundle_restore_not_supported");

    // Empty restore validate/apply when Paperclip is unreachable MUST fail 503
    const unreachVal = await reqJson("http://127.0.0.1:3277", "POST", "/v1/traces/restore/validate", {
      headers: hUnreach,
      body: comboBundle,
    });
    assert.equal(unreachVal.status, 503);

    // Non-empty DB with matching bundle MUST ALSO fail 503 (never return 200 idempotent_retry) when Paperclip is unreachable!
    await srvCombo.close();
    const srvUnreachNonEmpty = createWorkHubServer({
      port: 3279,
      dbPath: path.join(TEST_DIR, "wp1-combo.sqlite"),
      logPath: path.join(TEST_DIR, "wp1-unreach-nonempty.log"),
      paperclipUrl: "http://127.0.0.1:39998",
      bootstrapOwner: OWNER,
    });
    await srvUnreachNonEmpty.start();
    openedServers.push(srvUnreachNonEmpty);
    const hUnreachNE = { authorization: `Bearer ${await loginOwner("http://127.0.0.1:3279")}` };
    const unreachNonEmptyVal = await reqJson("http://127.0.0.1:3279", "POST", "/v1/traces/restore/validate", {
      headers: hUnreachNE,
      body: comboBundle,
    });
    assert.equal(unreachNonEmptyVal.status, 503);

    // backup-all.ps1 against unreachable Paperclip MUST throw and emit NO manifest
    const failBkDir = path.join(TEST_DIR, "backup-fail-unreach");
    await assert.rejects(
      runPs([
        "-File",
        path.join(WORKHUB_ROOT, "scripts", "backup-all.ps1"),
        "-WorkHubUrl",
        "http://127.0.0.1:3277",
        "-PaperclipUrl",
        "http://127.0.0.1:39998",
        "-PgPort",
        String(PG_PORT),
        "-Username",
        OWNER.username,
        "-PasswordFile",
        pwFile,
        "-OutDir",
        failBkDir,
      ])
    );
    assert.equal(existsSync(path.join(failBkDir, "backup-manifest.sha256.json")), false);

    recordScenario("WP1-S7-PaperclipUnreachable", "Paperclip unreachable fails closed on formal backup and restore verification; readonly export clearly marked non-restorable", {
      exportStatus: failExport.status,
      restoreValidateStatus: unreachVal.status,
      unverifiedRejectedStatus: rejectUnverified.status,
    });

    // =========================================================================
    // SCENARIO 8: Illegal cross-company/cross-task references + --verify-paired-backup mismatch rejection
    // =========================================================================
    const srvNeg = createWorkHubServer({
      port: 3278,
      dbPath: path.join(TEST_DIR, "wp1-neg.sqlite"),
      logPath: path.join(TEST_DIR, "wp1-neg.log"),
      paperclipUrl: PAPERCLIP_URL,
      bootstrapOwner: OWNER,
    });
    await srvNeg.start();
    openedServers.push(srvNeg);
    const hNeg = { authorization: `Bearer ${await loginOwner("http://127.0.0.1:3278")}` };
    const beforeNeg = fullDbDigest(srvNeg.db);

    const crossCompanyBundle = structuredClone(comboBundle);
    crossCompanyBundle.sessions[0].companyId = "00000000-0000-4000-8000-000000000999";
    crossCompanyBundle.manifest.sessionsSha256 = sha256Hex(canonicalStringify(crossCompanyBundle.sessions));
    const crossCompRes = await reqJson("http://127.0.0.1:3278", "POST", "/v1/traces/restore/apply", {
      headers: hNeg,
      body: crossCompanyBundle,
    });
    assert.equal(crossCompRes.status, 409);

    const crossTaskBundle = structuredClone(comboBundle);
    crossTaskBundle.artifactVersions[0].issue_id = issueB;
    crossTaskBundle.manifest.artifactVersionsSha256 = sha256Hex(canonicalStringify(crossTaskBundle.artifactVersions));
    const crossTaskRes = await reqJson("http://127.0.0.1:3278", "POST", "/v1/traces/restore/apply", {
      headers: hNeg,
      body: crossTaskBundle,
    });
    assert.equal(crossTaskRes.status, 409);
    assert.equal(fullDbDigest(srvNeg.db), beforeNeg, "Rejected illegal bundles left DB completely unchanged");

    // Cross-store verifier rejects stale bundle paired with newer PG dump!
    const bkComboDir = path.join(TEST_DIR, "backup-combo");
    await runPs([
      "-File",
      path.join(WORKHUB_ROOT, "scripts", "backup-all.ps1"),
      "-WorkHubUrl",
      URL1,
      "-PaperclipUrl",
      PAPERCLIP_URL,
      "-PgPort",
      String(PG_PORT),
      "-Username",
      OWNER.username,
      "-PasswordFile",
      pwFile,
      "-OutDir",
      bkComboDir,
    ]);
    await assert.rejects(
      runNodeScript([
        path.join(WORKHUB_ROOT, "scripts", "backup-paperclip-pg.mjs"),
        "--verify-paired-backup",
        path.join(bkComboDir, "paperclip-db.sql.gz"),
        "--bundle",
        path.join(bk0Dir, "workhub-bundle.json"),
        "--pg-port",
        String(PG_PORT),
      ])
    );

    report.invariants.I6_illegal_and_unreachable_ops_rejected_zero_writes = true;
    recordScenario("WP1-S8-IllegalAndDriftReject", "Cross-company, cross-task, and PG-dump-vs-bundle drift rejected with zero writes", {
      crossCompanyStatus: crossCompRes.status,
      crossTaskStatus: crossTaskRes.status,
    });
  }

  report.pass = Object.values(report.invariants).every(Boolean) && report.scenarios.length === 9;
  assert.equal(report.pass, true);
  writeFileSync(REPORT_OUT, JSON.stringify(report, null, 2), "utf8");
  console.log(`\nALL ${report.scenarios.length} WP1 COMBINATORIAL SCENARIOS & 6 INVARIANTS PASSED!`);
} finally {
  for (const inst of activeDrInstances) {
    await runPs([
      "-File",
      path.join(WORKHUB_ROOT, "scripts", "stop-workhub.ps1"),
      "-InstanceId",
      inst.instanceId,
      "-PaperclipPort",
      String(inst.pcPort),
      "-WorkHubPort",
      String(inst.whPort),
      "-PgPort",
      String(PG_PORT),
      "-DbPath",
      inst.dbPath,
      "-PaperclipDataDir",
      inst.pcDir,
    ]).catch(() => {});
  }
  for (const srv of openedServers.reverse()) {
    await srv.close().catch(() => {});
  }
  const adminUrl = `postgres://paperclip:paperclip@127.0.0.1:${PG_PORT}/postgres`;
  const adminSql = postgres(adminUrl, { max: 1, connect_timeout: 5 });
  try {
    for (const dbName of createdDrDbs) {
      await adminSql
        .unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid()`)
        .catch(() => {});
      await adminSql.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`).catch(() => {});
    }
  } finally {
    await adminSql.end().catch(() => {});
  }
  rmSync(TEST_DIR, { recursive: true, force: true });
}
