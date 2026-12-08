import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import { createTestWorkspace, PAPERCLIP_URL, reqJson, WORKHUB_ROOT } from "./test-helpers.mjs";

const execFileAsync = promisify(execFile);
const WIN_PS51 = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
const SHARED_PG_PORT = Number(process.env.PAPERCLIP_PG_PORT ?? 54329);
const PAPERCLIP_SOURCE_DIR =
  process.env.PAPERCLIP_SOURCE_DIR ?? "D:\\Workspace\\AIWorkHub\\phase0\\evidence\\paperclip-source-v2026.1202.0";
const pgRequire = createRequire(path.join(PAPERCLIP_SOURCE_DIR, "packages", "db", "package.json"));
const postgres = pgRequire("postgres");

const TEST_DIR = createTestWorkspace("wp2-life-");
const EVIDENCE_DIR = process.env.WORKHUB_RC3_EVIDENCE_DIR
  ? path.resolve(process.env.WORKHUB_RC3_EVIDENCE_DIR)
  : path.join(WORKHUB_ROOT, "docs", "evidence");
mkdirSync(EVIDENCE_DIR, { recursive: true });
const REPORT_OUT = path.join(EVIDENCE_DIR, "wp2-lifecycle-report.json");

const OWNER = {
  username: "wp2owner",
  password: "wp2-synthetic-owner-pass-2026",
};

async function runPs(args, extraEnv = {}) {
  return execFileAsync(WIN_PS51, ["-NoProfile", "-ExecutionPolicy", "Bypass", ...args], {
    encoding: "utf8",
    env: { ...process.env, npm_config_offline: "true", ...extraEnv },
  });
}

async function runPsCapture(args, extraEnv = {}) {
  try {
    const res = await runPs(args, extraEnv);
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
}

async function getListeningOnPorts(ports) {
  const portCsv = ports.join(",");
  const { stdout } = await runPs([
    "-Command",
    `@(Get-NetTCPConnection -LocalPort ${portCsv} -State Listen -ErrorAction SilentlyContinue | Select-Object LocalPort, OwningProcess) | ConvertTo-Json -Compress`,
  ]);
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed);
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function findProcsMatching(marker) {
  const esc = marker.replaceAll("'", "''");
  const { stdout } = await runPs([
    "-Command",
    `@(Get-CimInstance Win32_Process | Where-Object { [int]$_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine -match '${esc}' } | Select-Object ProcessId, Name, CommandLine) | ConvertTo-Json -Compress`,
  ]);
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function isPidAlive(pidVal) {
  try {
    process.kill(pidVal, 0);
    return true;
  } catch {
    return false;
  }
}

const pwFile = path.join(TEST_DIR, "wp2-owner-pw.token");
writeFileSync(pwFile, OWNER.password, "utf8");

const report = {
  verifiedAt: new Date().toISOString(),
  paperclipUrl: PAPERCLIP_URL,
  sharedPgPort: SHARED_PG_PORT,
  historicalRc2TimeoutRecord: {
    preservedFact:
      "RC2 first two independent suite runs timed out on cold start at ports 3115/3116; third run succeeded under npm_config_offline=true and shorter temp root. Those environmental adjustments were NOT claimed as the timeout root-cause fix; RC3 closes the root cause via STARTING/STOPPING/FAILED/DEGRADED state machine, abort cleanup, and post-timeout late-starter verification.",
  },
  scenarios: [],
  pass: false,
};

function record(id, name, details) {
  report.scenarios.push({ id, name, pass: true, ...details });
  console.log(`PASS [${id}] ${name}`);
}

const spawnedChildren = [];
const createdDbs = [];
const opsDir = path.join(TEST_DIR, "wp2-ops");
const opsDb = path.join(opsDir, "workhub.sqlite");
const opsPcHome = path.join(opsDir, "paperclip-home");
const OPS_PC_PORT = 3124;
const OPS_WH_PORT = 3278;
const OPS_INST = "wp2-ops";

try {
  mkdirSync(opsDir, { recursive: true });
  await execFileAsync(process.execPath, [
    path.join(WORKHUB_ROOT, "scripts", "init-owner.mjs"),
    "--username",
    OWNER.username,
    "--password-file",
    pwFile,
    "--db",
    opsDb,
  ]);

  // =========================================================================
  // SCENARIOS 7 & 8 PRE-START: Spawn BOTH an independent read-only status reader
  // (reading paperclip-instance.json) AND an unrelated process whose CommandLine
  // contains exact PaperclipDataDir and WorkHubDir paths.
  // =========================================================================
  const pcMetaPath = path.join(opsPcHome, "paperclip-instance.json");
  const pcMetaSlashPath = pcMetaPath.replaceAll("\\", "/");
  const readerLogPath = path.join(TEST_DIR, "reader-heartbeats.log");
  const readerProc = spawn(
    process.execPath,
    [
      "-e",
      `const fs=require('fs');const p=process.argv[1];const o=process.argv[3];setInterval(()=>{let st='missing';try{st=JSON.parse(fs.readFileSync(p,'utf8')).lifecycleState||'seen';}catch{}fs.appendFileSync(o,Date.now()+':'+st+'\\n');},150);`,
      pcMetaPath,
      pcMetaSlashPath,
      readerLogPath,
    ],
    { stdio: "ignore", detached: false }
  );
  spawnedChildren.push(readerProc);

  const unrelatedProc = spawn(
    process.execPath,
    ["-e", "setInterval(()=>{}, 500);", opsPcHome, opsPcHome.replaceAll("\\", "/"), opsDir],
    { stdio: "ignore", detached: false }
  );
  spawnedChildren.push(unrelatedProc);
  await new Promise((r) => setTimeout(r, 400));

  // =========================================================================
  // SCENARIOS 1, 2, 7, 8, 11: Consecutive start/stop, repeated stop, restart persistence,
  // and live survival of independent status reader & unrelated DataDir-arg process
  // =========================================================================
  await runPs([
    "-File",
    path.join(WORKHUB_ROOT, "scripts", "start-workhub.ps1"),
    "-InstanceId",
    OPS_INST,
    "-PaperclipPort",
    String(OPS_PC_PORT),
    "-WorkHubPort",
    String(OPS_WH_PORT),
    "-DbPath",
    opsDb,
    "-PaperclipDataDir",
    opsPcHome,
    "-PaperclipTimeoutSeconds",
    "120",
  ]);
  const pcMeta1 = JSON.parse(readFileSync(pcMetaPath, "utf8"));
  const opsPgPort = pcMeta1.pgPort;
  assert.equal(pcMeta1.lifecycleState, "RUNNING");

  const statusRunningOut = await runPs([
    "-File",
    path.join(WORKHUB_ROOT, "scripts", "status-workhub.ps1"),
    "-InstanceId",
    OPS_INST,
    "-PaperclipPort",
    String(OPS_PC_PORT),
    "-WorkHubPort",
    String(OPS_WH_PORT),
    "-PgPort",
    String(opsPgPort),
    "-DbPath",
    opsDb,
    "-PaperclipDataDir",
    opsPcHome,
  ]);
  const statusRunning = JSON.parse(statusRunningOut.stdout);
  assert.equal(statusRunning.paperclipLifecycleState, "RUNNING");
  assert.equal(statusRunning.workhubLifecycleState, "RUNNING");

  // Write durable data on Run #1
  const login1 = await reqJson(`http://127.0.0.1:${OPS_WH_PORT}`, "POST", "/v1/owner/login", {
    body: { username: OWNER.username, password: OWNER.password },
  });
  assert.equal(login1.status, 200);
  const hOps = { authorization: `Bearer ${login1.json.sessionToken}` };
  const ws = await reqJson(`http://127.0.0.1:${OPS_WH_PORT}`, "POST", "/v1/workspaces", {
    headers: hOps,
    body: { name: "WP2 Persistence Workspace" },
  });
  assert.equal(ws.status, 201);
  const iss = await reqJson(`http://127.0.0.1:${OPS_WH_PORT}`, "POST", "/v1/issues", {
    headers: hOps,
    body: { companyId: ws.json.id, title: "WP2 Persistent Task Across Stop-Start", status: "todo" },
  });
  assert.equal(iss.status, 201);

  // Clean Stop #1 + Repeated Stop #2 (idempotent exit 0)
  await runPs([
    "-File",
    path.join(WORKHUB_ROOT, "scripts", "stop-workhub.ps1"),
    "-InstanceId",
    OPS_INST,
    "-PaperclipPort",
    String(OPS_PC_PORT),
    "-WorkHubPort",
    String(OPS_WH_PORT),
    "-PgPort",
    String(opsPgPort),
    "-DbPath",
    opsDb,
    "-PaperclipDataDir",
    opsPcHome,
  ]);
  const repeatStop = await runPsCapture([
    "-File",
    path.join(WORKHUB_ROOT, "scripts", "stop-workhub.ps1"),
    "-InstanceId",
    OPS_INST,
    "-PaperclipPort",
    String(OPS_PC_PORT),
    "-WorkHubPort",
    String(OPS_WH_PORT),
    "-PgPort",
    String(opsPgPort),
    "-DbPath",
    opsDb,
    "-PaperclipDataDir",
    opsPcHome,
  ]);
  assert.equal(repeatStop.code, 0);
  assert.equal((await getListeningOnPorts([OPS_PC_PORT, OPS_WH_PORT, opsPgPort])).length, 0);
  assert.equal(isPidAlive(readerProc.pid), true, "Independent read-only status reader MUST stay alive after stop");
  assert.equal(isPidAlive(unrelatedProc.pid), true, "Unrelated DataDir-arg process MUST stay alive after stop");

  const statusStopped = JSON.parse(
    (
      await runPs([
        "-File",
        path.join(WORKHUB_ROOT, "scripts", "status-workhub.ps1"),
        "-InstanceId",
        OPS_INST,
        "-PaperclipPort",
        String(OPS_PC_PORT),
        "-WorkHubPort",
        String(OPS_WH_PORT),
        "-PgPort",
        String(opsPgPort),
        "-DbPath",
        opsDb,
        "-PaperclipDataDir",
        opsPcHome,
      ])
    ).stdout
  );
  assert.equal(statusStopped.paperclipLifecycleState, "STOPPED");
  assert.equal(statusStopped.workhubLifecycleState, "STOPPED");

  // Restart #2 + Verify task persisted!
  await runPs([
    "-File",
    path.join(WORKHUB_ROOT, "scripts", "start-workhub.ps1"),
    "-InstanceId",
    OPS_INST,
    "-PaperclipPort",
    String(OPS_PC_PORT),
    "-WorkHubPort",
    String(OPS_WH_PORT),
    "-DbPath",
    opsDb,
    "-PaperclipDataDir",
    opsPcHome,
    "-PaperclipTimeoutSeconds",
    "120",
  ]);
  const login2 = await reqJson(`http://127.0.0.1:${OPS_WH_PORT}`, "POST", "/v1/owner/login", {
    body: { username: OWNER.username, password: OWNER.password },
  });
  const wb2 = (
    await reqJson(`http://127.0.0.1:${OPS_WH_PORT}`, "GET", "/v1/workbench", {
      headers: { authorization: `Bearer ${login2.json.sessionToken}` },
    })
  ).json;
  assert.ok(wb2.tasks.some((t) => t.title === "WP2 Persistent Task Across Stop-Start"));

  record("WP2-S1-NormalLifecycle", "Normal consecutive start/stop with RUNNING/STOPPED status transitions", {
    opsPgPort,
  });
  record("WP2-S2-RepeatStop", "Repeated stop-workhub.ps1 exits 0 cleanly", { exitCode: repeatStop.code });
  record("WP2-S11-RestartPersistence", "Stop -> restart -> task persistence verified", {
    tasksCount: wb2.tasks.length,
  });

  // =========================================================================
  // SCENARIO 6: Main wrapper abnormal exit (`taskkill /PID <rootPid> /F`), leaving child postgres alive,
  // then `stop-workhub.ps1` cleans orphans and frees PG port!
  // =========================================================================
  const pcMeta2 = JSON.parse(readFileSync(pcMetaPath, "utf8"));
  await execFileAsync("taskkill", ["/PID", String(pcMeta2.rootPid), "/F"]).catch(() => {});
  await new Promise((r) => setTimeout(r, 400));
  await runPs([
    "-File",
    path.join(WORKHUB_ROOT, "scripts", "stop-workhub.ps1"),
    "-InstanceId",
    OPS_INST,
    "-PaperclipPort",
    String(OPS_PC_PORT),
    "-WorkHubPort",
    String(OPS_WH_PORT),
    "-PgPort",
    String(opsPgPort),
    "-DbPath",
    opsDb,
    "-PaperclipDataDir",
    opsPcHome,
  ]);
  assert.equal((await getListeningOnPorts([OPS_PC_PORT, OPS_WH_PORT, opsPgPort])).length, 0);
  assert.equal(isPidAlive(readerProc.pid), true, "Status reader MUST survive orphan crash stop");
  assert.equal(isPidAlive(unrelatedProc.pid), true, "Unrelated DataDir process MUST survive orphan crash stop");
  const linesBefore = readFileSync(readerLogPath, "utf8").trim().split("\n").length;
  await new Promise((r) => setTimeout(r, 500));
  const linesAfter = readFileSync(readerLogPath, "utf8").trim().split("\n").length;
  assert.ok(linesAfter > linesBefore, "Independent status reader continued sampling after stop-workhub completed");

  record("WP2-S6-WrapperAbnormalExit", "Wrapper kill orphan cleanup freed Paperclip, WorkHub & PG ports cleanly", {
    killedRootPid: pcMeta2.rootPid,
    opsPgPort,
  });
  record("WP2-S7-StatusReaderSurvives", "Independent read-only status reader inspecting paperclip-instance.json survived all stops and kept sampling", {
    readerPid: readerProc.pid,
    samplesAfterStop: linesAfter,
  });
  record("WP2-S8-UnrelatedDataDirSurvives", "Unrelated process with PaperclipDataDir and WorkHubDir in CommandLine stayed alive", {
    unrelatedPid: unrelatedProc.pid,
  });

  // =========================================================================
  // SCENARIO 3: Real cold-start health check timeout -> cleanup + post-return 8s late-process watch
  // =========================================================================
  {
    const toPcHome = path.join(TEST_DIR, "wp2-timeout-pc");
    const TO_PORT = 3125;
    const TO_PG_PORT = 54337;
    const TO_INST = "wp2-real-to";
    const toRes = await runPsCapture([
      "-File",
      path.join(WORKHUB_ROOT, "scripts", "start-paperclip-nonadmin.ps1"),
      "-InstanceId",
      TO_INST,
      "-Port",
      String(TO_PORT),
      "-PgPort",
      String(TO_PG_PORT),
      "-DataDir",
      toPcHome,
      "-TimeoutSeconds",
      "2",
    ]);
    assert.notEqual(toRes.code, 0, "Short 2s cold-start timeout must fail non-zero");

    // Verify AFTER return over an 8s watch window that NO late-starting processes or listeners appear!
    const toMeta = JSON.parse(readFileSync(path.join(toPcHome, "paperclip-instance.json"), "utf8"));
    assert.equal(toMeta.lifecycleState, "FAILED");
    assert.equal(toMeta.failureReason, "health_check_timeout");
    assert.equal(toMeta.cleanupResult.clean, true);

    for (let checkIdx = 0; checkIdx < 8; checkIdx += 1) {
      await new Promise((r) => setTimeout(r, 1000));
      const strayListeners = await getListeningOnPorts([TO_PORT, TO_PG_PORT]);
      assert.equal(strayListeners.length, 0, `Late listener detected at watch tick ${checkIdx + 1}: ${JSON.stringify(strayListeners)}`);
      const strayProcs = await findProcsMatching(toMeta.launchToken);
      assert.equal(strayProcs.length, 0, `Late process with launchToken detected at tick ${checkIdx + 1}: ${JSON.stringify(strayProcs)}`);
    }
    record("WP2-S3-RealTimeoutCleanup", "Real 2s health-check timeout cleaned all processes and left 0 listeners over 8s post-return observation", {
      failureReason: toMeta.failureReason,
      stoppedPids: toMeta.cleanupResult.initialStoppedPids,
      lateCaught: toMeta.cleanupResult.lateStartersCaught,
    });
  }

  // =========================================================================
  // SCENARIO 4: Delayed/late-starting child spawn during timeout sweep
  // =========================================================================
  {
    const mockDir = path.join(TEST_DIR, "wp2-mock-delayed-pc");
    const mockServerDir = path.join(mockDir, "server");
    const mockPcHome = path.join(TEST_DIR, "wp2-late-pc-home");
    const LATE_PORT = 3126;
    const DELAYED_CHILD_PORT = 3196;
    mkdirSync(mockServerDir, { recursive: true });
    writeFileSync(
      path.join(mockDir, "package.json"),
      JSON.stringify({ name: "mock-paperclip-ws", private: true }),
      "utf8"
    );
    writeFileSync(path.join(mockDir, "pnpm-workspace.yaml"), "packages:\n  - 'server'\n", "utf8");
    const delayedChildCode = `const http=require('http');http.createServer((q,s)=>s.end('late')).listen(${DELAYED_CHILD_PORT},'127.0.0.1');setInterval(()=>{},1000);`;
    writeFileSync(
      path.join(mockServerDir, "dev.mjs"),
      `import { spawn } from 'node:child_process';
setTimeout(() => {
  spawn(process.execPath, ['-e', ${JSON.stringify(delayedChildCode)}], { stdio: 'ignore', detached: true }).unref();
}, 1200);
setInterval(() => {}, 1000);
`,
      "utf8"
    );
    writeFileSync(
      path.join(mockServerDir, "package.json"),
      JSON.stringify({ name: "@paperclipai/server", version: "0.0.1", type: "module", scripts: { dev: "node dev.mjs" } }),
      "utf8"
    );

    const lateRes = await runPsCapture([
      "-File",
      path.join(WORKHUB_ROOT, "scripts", "start-paperclip-nonadmin.ps1"),
      "-InstanceId",
      "wp2-late",
      "-Port",
      String(LATE_PORT),
      "-PgPort",
      "54338",
      "-DataDir",
      mockPcHome,
      "-PaperclipDir",
      mockDir,
      "-TimeoutSeconds",
      "3",
    ]);
    assert.notEqual(lateRes.code, 0);
    await new Promise((r) => setTimeout(r, 3500));
    const lateListeners = await getListeningOnPorts([LATE_PORT, DELAYED_CHILD_PORT]);
    assert.equal(lateListeners.length, 0, "Delayed detached child process must be swept and never survive startup abort");
    const lateMeta = JSON.parse(readFileSync(path.join(mockPcHome, "paperclip-instance.json"), "utf8"));
    assert.equal(lateMeta.lifecycleState, "FAILED");
    record("WP2-S4-DelayedChildSweep", "Delayed-spawning child process caught & cleaned during abort verification window", {
      lifecycleState: lateMeta.lifecycleState,
      lateCaught: lateMeta.cleanupResult.lateStartersCaught,
    });
  }

  // =========================================================================
  // SCENARIO 5: Partial service failure (Paperclip starts OK, WorkHub fails -> rolls back Paperclip & PG cleanly)
  // =========================================================================
  {
    const partDir = path.join(TEST_DIR, "wp2-partial");
    const partPcHome = path.join(partDir, "paperclip-home");
    const partDb = path.join(partDir, "missing-uninitialized-workhub.sqlite");
    mkdirSync(partDir, { recursive: true });

    // Clear owner env so Step 1 (Paperclip on 3127 / PG 54339) succeeds, then Step 2 fails before WorkHub starts!
    const partRes = await runPsCapture(
      [
        "-File",
        path.join(WORKHUB_ROOT, "scripts", "start-workhub.ps1"),
        "-InstanceId",
        "wp2-partial",
        "-PaperclipPort",
        "3127",
        "-WorkHubPort",
        "3279",
        "-PgPort",
        "54339",
        "-DbPath",
        partDb,
        "-PaperclipDataDir",
        partPcHome,
        "-PaperclipTimeoutSeconds",
        "120",
      ],
      { WORKHUB_OWNER_USERNAME: "", WORKHUB_OWNER_PASSWORD: "" }
    );
    assert.notEqual(partRes.code, 0);
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal((await getListeningOnPorts([3127, 3279, 54339])).length, 0, "Partial start rollback must leave zero listeners");
    const partWhMeta = JSON.parse(readFileSync(path.join(partDir, "workhub-instance-wp2-partial.json"), "utf8"));
    assert.equal(partWhMeta.lifecycleState, "FAILED");
    assert.equal(partWhMeta.cleanupResult.paperclipRollbackOk, true);
    record("WP2-S5-PartialFailureRollback", "Paperclip-ready / WorkHub-failed partial startup automatically rolled back Paperclip & PG", {
      lifecycleState: partWhMeta.lifecycleState,
      rollbackOk: partWhMeta.cleanupResult.paperclipRollbackOk,
    });
  }

  // =========================================================================
  // SCENARIO 9: Unowned listener refused (exit 2, stays alive, DEGRADED metadata retained)
  // =========================================================================
  {
    const unownedSrv = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end("wp2-unowned");
    });
    await new Promise((r) => unownedSrv.listen(OPS_WH_PORT, "127.0.0.1", r));
    try {
      const refuseStart = await runPsCapture([
        "-File",
        path.join(WORKHUB_ROOT, "scripts", "start-workhub.ps1"),
        "-InstanceId",
        OPS_INST,
        "-PaperclipPort",
        String(OPS_PC_PORT),
        "-WorkHubPort",
        String(OPS_WH_PORT),
        "-DbPath",
        opsDb,
        "-PaperclipDataDir",
        opsPcHome,
      ]);
      assert.notEqual(refuseStart.code, 0, "start-workhub must refuse occupied WorkHub port");

      const refuseStop = await runPsCapture([
        "-File",
        path.join(WORKHUB_ROOT, "scripts", "stop-workhub.ps1"),
        "-InstanceId",
        OPS_INST,
        "-PaperclipPort",
        String(OPS_PC_PORT),
        "-WorkHubPort",
        String(OPS_WH_PORT),
        "-PgPort",
        String(opsPgPort),
        "-DbPath",
        opsDb,
        "-PaperclipDataDir",
        opsPcHome,
      ]);
      assert.equal(refuseStop.code, 2);
      assert.match(refuseStop.stdout, /REFUSING_TO_KILL_UNOWNED_LISTENER/);
      assert.equal(await (await fetch(`http://127.0.0.1:${OPS_WH_PORT}/`)).text(), "wp2-unowned");
      const degMeta = JSON.parse(readFileSync(path.join(opsDir, `workhub-instance-${OPS_INST}.json`), "utf8"));
      assert.equal(degMeta.lifecycleState, "DEGRADED");
      assert.ok(degMeta.remediationHint);

      record("WP2-S9-UnownedListenerRefusal", "Unowned listener refused with exit 2, left alive, DEGRADED metadata retained", {
        stopExitCode: refuseStop.code,
        lifecycleState: degMeta.lifecycleState,
      });
    } finally {
      await new Promise((r) => unownedSrv.close(r));
    }
  }

  // =========================================================================
  // SCENARIO 10: External shared PostgreSQL protection (-DatabaseUrl)
  // =========================================================================
  {
    const extDbName = `wp2_ext_pg_${Date.now()}`;
    createdDbs.push(extDbName);
    const adminUrl = `postgres://paperclip:paperclip@127.0.0.1:${SHARED_PG_PORT}/postgres`;
    const adminSql = postgres(adminUrl, { max: 1, connect_timeout: 5 });
    try {
      await adminSql.unsafe(`CREATE DATABASE "${extDbName}"`);
    } finally {
      await adminSql.end();
    }
    const extDbUrl = `postgres://paperclip:paperclip@127.0.0.1:${SHARED_PG_PORT}/${extDbName}`;
    const extDir = path.join(TEST_DIR, "wp2-ext-pg");
    const extWhDb = path.join(extDir, "workhub.sqlite");
    const extPcHome = path.join(extDir, "paperclip-home");
    mkdirSync(extDir, { recursive: true });
    await execFileAsync(process.execPath, [
      path.join(WORKHUB_ROOT, "scripts", "init-owner.mjs"),
      "--username",
      OWNER.username,
      "--password-file",
      pwFile,
      "--db",
      extWhDb,
    ]);

    await runPs([
      "-File",
      path.join(WORKHUB_ROOT, "scripts", "start-workhub.ps1"),
      "-InstanceId",
      "wp2-ext",
      "-PaperclipPort",
      "3128",
      "-WorkHubPort",
      "3280",
      "-PgPort",
      String(SHARED_PG_PORT),
      "-DatabaseUrl",
      extDbUrl,
      "-DbPath",
      extWhDb,
      "-PaperclipDataDir",
      extPcHome,
      "-PaperclipTimeoutSeconds",
      "120",
    ]);

    const extStatus = JSON.parse(
      (
        await runPs([
          "-File",
          path.join(WORKHUB_ROOT, "scripts", "status-workhub.ps1"),
          "-InstanceId",
          "wp2-ext",
          "-PaperclipPort",
          "3128",
          "-WorkHubPort",
          "3280",
          "-PgPort",
          String(SHARED_PG_PORT),
          "-DbPath",
          extWhDb,
          "-PaperclipDataDir",
          extPcHome,
        ])
      ).stdout
    );
    assert.equal(extStatus.usesExternalDatabaseUrl, true);
    assert.equal(extStatus.paperclipLifecycleState, "RUNNING");

    await runPs([
      "-File",
      path.join(WORKHUB_ROOT, "scripts", "stop-workhub.ps1"),
      "-InstanceId",
      "wp2-ext",
      "-PaperclipPort",
      "3128",
      "-WorkHubPort",
      "3280",
      "-PgPort",
      String(SHARED_PG_PORT),
      "-DbPath",
      extWhDb,
      "-PaperclipDataDir",
      extPcHome,
    ]);

    // Shared external PG on SHARED_PG_PORT MUST STILL BE ALIVE & queryable!
    assert.equal((await getListeningOnPorts([3128, 3280])).length, 0);
    assert.ok((await getListeningOnPorts([SHARED_PG_PORT])).length >= 1, "Shared external PG must stay listening");
    const verifySql = postgres(extDbUrl, { max: 1, connect_timeout: 5 });
    try {
      const [row] = await verifySql`SELECT current_database() AS db`;
      assert.equal(row.db, extDbName);
    } finally {
      await verifySql.end();
    }

    record("WP2-S10-ExternalPgProtected", "External shared PostgreSQL remained alive and queryable after stopping -DatabaseUrl instance", {
      extDbName,
      sharedPgPort: SHARED_PG_PORT,
    });
  }

  assert.equal(report.scenarios.length, 11, `Expected 11 scenarios, got ${report.scenarios.length}`);
  report.pass = true;
  writeFileSync(REPORT_OUT, JSON.stringify(report, null, 2), "utf8");
  console.log(`\nALL ${report.scenarios.length} WP2 LIFECYCLE & OWNERSHIP SCENARIOS PASSED!`);
} finally {
  for (const ch of spawnedChildren) {
    try {
      ch.kill();
    } catch {}
  }
  await runPsCapture([
    "-File",
    path.join(WORKHUB_ROOT, "scripts", "stop-workhub.ps1"),
    "-InstanceId",
    OPS_INST,
    "-PaperclipPort",
    String(OPS_PC_PORT),
    "-WorkHubPort",
    String(OPS_WH_PORT),
    "-DbPath",
    opsDb,
    "-PaperclipDataDir",
    opsPcHome,
  ]).catch(() => {});
  const adminUrl = `postgres://paperclip:paperclip@127.0.0.1:${SHARED_PG_PORT}/postgres`;
  const adminSql = postgres(adminUrl, { max: 1, connect_timeout: 5 });
  try {
    for (const dbName of createdDbs) {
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
