import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { compareAuthoritativeIssueToTaskMapping, normalizeTaskSnapshotBusinessFacts } from "../src/authoritative-sync.mjs";
import { canonicalStringify } from "../src/trace-validator.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PAPERCLIP_ROOT =
  process.env.PAPERCLIP_SOURCE_DIR ?? "D:\\Workspace\\AIWorkHub\\phase0\\evidence\\paperclip-source-v2026.1202.0";
const require = createRequire(path.join(PAPERCLIP_ROOT, "packages", "db", "package.json"));
const postgres = require("postgres");

const backupLib = await import(
  new URL(`file:///${path.join(PAPERCLIP_ROOT, "packages", "db", "dist", "backup-lib.js").replaceAll("\\", "/")}`).href
).catch(async () =>
  import(new URL(`file:///${path.join(PAPERCLIP_ROOT, "packages", "db", "src", "backup-lib.ts").replaceAll("\\", "/")}`).href)
);

const argv = process.argv.slice(2);
const mode = argv[0];
const positional = [];
const opts = {};
for (let i = 1; i < argv.length; i += 1) {
  const tok = argv[i];
  if (tok.startsWith("--")) {
    const key = tok.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      opts[key] = true;
    } else {
      opts[key] = next;
      i += 1;
    }
  } else {
    positional.push(tok);
  }
}

function isLoopbackHost(hostname) {
  const h = String(hostname ?? "").toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

function resolveBaseConnStr() {
  const pgPort = Number(opts["pg-port"] ?? process.env.PAPERCLIP_PG_PORT ?? 54329);
  const raw = opts["pg-url"] ?? process.env.PAPERCLIP_DATABASE_URL ?? `postgres://paperclip:paperclip@127.0.0.1:${pgPort}/paperclip`;
  const parsed = new URL(raw);
  assert.ok(isLoopbackHost(parsed.hostname), `Refusing non-loopback PostgreSQL host: ${parsed.hostname}`);
  return parsed.toString();
}

function assertSafeTargetDbName(dbName) {
  assert.equal(typeof dbName, "string", "Missing --target-db <name>");
  const trimmed = dbName.trim();
  assert.match(trimmed, /^[a-z][a-z0-9_]{2,62}$/, `Invalid PostgreSQL database name "${trimmed}" (must match ^[a-z][a-z0-9_]{2,62}$)`);
  const forbidden = new Set(["paperclip", "postgres", "template0", "template1"]);
  assert.ok(!forbidden.has(trimmed), `Refusing to target reserved/default database "${trimmed}". Use a new empty database name.`);
  return trimmed;
}

async function evaluateAssociation(sql, bundle, targetDb) {
  const taskMappings = Array.isArray(bundle.taskMappings) ? bundle.taskMappings : [];
  const missingIssues = [];
  const mismatchedCompanies = [];
  const mismatchedProjects = [];
  const mismatchedTasks = [];
  const matched = [];
  const companyIds = new Set();

  for (const m of taskMappings) {
    companyIds.add(m.company_id);
    const rows = await sql`
      SELECT i.id, i.identifier, i.title, i.description, i.status, i.assignee_user_id,
             i.company_id, i.project_id,
             p.name AS project_name, c.name AS company_name
      FROM issues i
      JOIN companies c ON c.id = i.company_id
      LEFT JOIN projects p ON p.id = i.project_id AND p.company_id = i.company_id
      WHERE i.id = ${m.issue_id}
    `;
    if (rows.length === 0) {
      missingIssues.push(m.issue_id);
      continue;
    }
    const row = rows[0];
    const cmp = compareAuthoritativeIssueToTaskMapping(row, m);
    if (!cmp.match) {
      mismatchedTasks.push({ issueId: m.issue_id, diffs: cmp.diffs });
    }
    if (row.company_id !== m.company_id) {
      mismatchedCompanies.push({ issueId: m.issue_id, bundleCompany: m.company_id, pgCompany: row.company_id });
    }
    const bundleProjectNorm = m.project_id && m.project_id !== "unassigned" ? m.project_id : null;
    const pgProjectNorm = row.project_id ?? null;
    if (bundleProjectNorm !== pgProjectNorm) {
      mismatchedProjects.push({ issueId: m.issue_id, bundleProject: m.project_id, pgProject: row.project_id });
    }
    matched.push({
      issueId: row.id,
      identifier: row.identifier,
      title: row.title,
      status: row.status,
      assigneeUserId: row.assignee_user_id ?? null,
      companyId: row.company_id,
      companyName: row.company_name,
      projectId: row.project_id,
      projectName: row.project_name,
    });
  }

  let heartbeatRuns = 0;
  for (const cid of companyIds) {
    const [hb] = await sql`SELECT count(*)::int AS cnt FROM heartbeat_runs WHERE company_id = ${cid}`;
    heartbeatRuns += hb.cnt;
  }

  const ok =
    missingIssues.length === 0 &&
    mismatchedCompanies.length === 0 &&
    mismatchedProjects.length === 0 &&
    mismatchedTasks.length === 0;
  return {
    ok,
    targetDatabase: targetDb,
    verifiedTasksCount: ok ? matched.length : 0,
    totalBundleTasks: taskMappings.length,
    bundleSessionsCount: Array.isArray(bundle.sessions) ? bundle.sessions.length : 0,
    bundleEventsCount: bundle.manifest?.eventCount ?? 0,
    heartbeatRunsForBundleCompanies: heartbeatRuns,
    missingIssues,
    mismatchedCompanies,
    mismatchedProjects,
    mismatchedTasks,
    matchedTasks: matched,
  };
}

if (mode === "--backup") {
  const backupOutFile = path.resolve(positional[0] ?? path.resolve(__dirname, "../backups/paperclip-db.sql.gz"));
  const baseConnStr = resolveBaseConnStr();
  const tempDir = path.join(path.dirname(backupOutFile), ".pg-tmp");
  mkdirSync(tempDir, { recursive: true });
  try {
    const res = await backupLib.runDatabaseBackup({
      connectionString: baseConnStr,
      backupDir: tempDir,
      retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 3 },
      filenamePrefix: "paperclip",
      backupEngine: "javascript",
    });
    copyFileSync(res.backupFile, backupOutFile);
    const bytes = await readFile(backupOutFile);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    console.log(JSON.stringify({ ok: true, backupFile: backupOutFile, sizeBytes: bytes.length, sha256 }, null, 2));
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
} else if (mode === "--restore-check") {
  const backupFile = path.resolve(positional[0] ?? "");
  assert.ok(backupFile && existsSync(backupFile), `Backup file missing: ${backupFile}`);
  const baseConnStr = resolveBaseConnStr();

  const tempDbName = `paperclip_restore_check_${Date.now()}`;
  const adminUrl = new URL(baseConnStr);
  adminUrl.pathname = "/postgres";
  const restoreUrl = new URL(baseConnStr);
  restoreUrl.pathname = `/${tempDbName}`;

  const adminSql = postgres(adminUrl.toString(), { max: 1, connect_timeout: 10 });
  try {
    await adminSql.unsafe(`CREATE DATABASE "${tempDbName}"`);
    await backupLib.runDatabaseRestore({
      connectionString: restoreUrl.toString(),
      backupFile,
      connectTimeoutSeconds: 10,
    });
    const sql = postgres(restoreUrl.toString(), { max: 1, connect_timeout: 10 });
    try {
      const companies = await sql`SELECT count(*)::int AS cnt FROM companies`;
      const projects = await sql`SELECT count(*)::int AS cnt FROM projects`;
      const issues = await sql`SELECT count(*)::int AS cnt FROM issues`;
      const heartbeatRuns = await sql`SELECT count(*)::int AS cnt FROM heartbeat_runs`;
      console.log(
        JSON.stringify(
          {
            ok: true,
            backupFile,
            verifiedDatabase: tempDbName,
            restoredCounts: {
              companies: companies[0].cnt,
              projects: projects[0].cnt,
              issues: issues[0].cnt,
              heartbeatRuns: heartbeatRuns[0].cnt,
            },
          },
          null,
          2
        )
      );
    } finally {
      await sql.end();
    }
  } finally {
    try {
      await adminSql.unsafe(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${tempDbName}' AND pid <> pg_backend_pid()`
      );
      await adminSql.unsafe(`DROP DATABASE IF EXISTS "${tempDbName}"`);
    } finally {
      await adminSql.end();
    }
  }
} else if (mode === "--restore-persistent") {
  const backupFile = path.resolve(positional[0] ?? opts.backup ?? "");
  assert.ok(backupFile && existsSync(backupFile), `Backup file missing: ${backupFile}`);
  const targetDb = assertSafeTargetDbName(opts["target-db"]);
  const baseConnStr = resolveBaseConnStr();

  const adminUrl = new URL(baseConnStr);
  adminUrl.pathname = "/postgres";
  const restoreUrl = new URL(baseConnStr);
  restoreUrl.pathname = `/${targetDb}`;

  const adminSql = postgres(adminUrl.toString(), { max: 1, connect_timeout: 10 });
  let createdHere = false;
  try {
    const existing = await adminSql`SELECT 1 FROM pg_database WHERE datname = ${targetDb}`;
    assert.equal(existing.length, 0, `Target database "${targetDb}" already exists. Refusing to overwrite existing data.`);

    await adminSql.unsafe(`CREATE DATABASE "${targetDb}"`);
    createdHere = true;

    const sql = postgres(restoreUrl.toString(), { max: 1, connect_timeout: 10 });
    try {
      const [before] = await sql`SELECT to_regclass('public.issues') AS issues`;
      assert.equal(before.issues, null, `Target database "${targetDb}" is not empty`);
      await backupLib.runDatabaseRestore({
        connectionString: restoreUrl.toString(),
        backupFile,
        connectTimeoutSeconds: 15,
      });
      const companies = await sql`SELECT count(*)::int AS cnt FROM companies`;
      const projects = await sql`SELECT count(*)::int AS cnt FROM projects`;
      const issues = await sql`SELECT count(*)::int AS cnt FROM issues`;
      const heartbeatRuns = await sql`SELECT count(*)::int AS cnt FROM heartbeat_runs`;
      console.log(
        JSON.stringify(
          {
            ok: true,
            persistent: true,
            backupFile,
            targetDatabase: targetDb,
            targetDatabaseUrl: restoreUrl.toString(),
            restoredCounts: {
              companies: companies[0].cnt,
              projects: projects[0].cnt,
              issues: issues[0].cnt,
              heartbeatRuns: heartbeatRuns[0].cnt,
            },
          },
          null,
          2
        )
      );
    } catch (err) {
      try {
        await sql.end();
      } catch {}
      throw err;
    }
    await sql.end();
  } catch (err) {
    if (createdHere) {
      try {
        await adminSql.unsafe(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${targetDb}' AND pid <> pg_backend_pid()`
        );
        await adminSql.unsafe(`DROP DATABASE IF EXISTS "${targetDb}"`);
      } catch {}
    }
    throw err;
  } finally {
    await adminSql.end();
  }
} else if (mode === "--verify-association") {
  const targetDb = assertSafeTargetDbName(opts["target-db"]);
  const bundleFile = path.resolve(String(opts.bundle ?? ""));
  assert.ok(bundleFile && existsSync(bundleFile), `Bundle file missing: ${bundleFile}`);
  const bundle = JSON.parse(readFileSync(bundleFile, "utf8"));
  const baseConnStr = resolveBaseConnStr();
  const targetUrl = new URL(baseConnStr);
  targetUrl.pathname = `/${targetDb}`;

  const sql = postgres(targetUrl.toString(), { max: 1, connect_timeout: 10 });
  try {
    const summary = await evaluateAssociation(sql, bundle, targetDb);
    console.log(JSON.stringify(summary, null, 2));
    if (!summary.ok) {
      process.exit(1);
    }
  } finally {
    await sql.end();
  }
} else if (mode === "--verify-paired-backup") {
  const backupFile = path.resolve(positional[0] ?? opts.backup ?? "");
  assert.ok(backupFile && existsSync(backupFile), `Backup file missing: ${backupFile}`);
  const bundleFile = path.resolve(String(opts.bundle ?? ""));
  assert.ok(bundleFile && existsSync(bundleFile), `Bundle file missing: ${bundleFile}`);
  const sqliteFile = opts.sqlite ? path.resolve(String(opts.sqlite)) : null;
  if (sqliteFile) {
    assert.ok(existsSync(sqliteFile), `SQLite backup missing: ${sqliteFile}`);
  }
  const bundle = JSON.parse(readFileSync(bundleFile, "utf8"));
  if (bundle.manifest?.restorable !== true || bundle.manifest?.exportScope !== "full_backup") {
    console.error("Refusing non-restorable or unverified bundle in --verify-paired-backup");
    process.exit(1);
  }
  const baseConnStr = resolveBaseConnStr();
  const tempDbName = `paperclip_pair_verify_${Date.now()}`;
  const adminUrl = new URL(baseConnStr);
  adminUrl.pathname = "/postgres";
  const restoreUrl = new URL(baseConnStr);
  restoreUrl.pathname = `/${tempDbName}`;

  const adminSql = postgres(adminUrl.toString(), { max: 1, connect_timeout: 10 });
  try {
    await adminSql.unsafe(`CREATE DATABASE "${tempDbName}"`);
    await backupLib.runDatabaseRestore({
      connectionString: restoreUrl.toString(),
      backupFile,
      connectTimeoutSeconds: 15,
    });
    const sql = postgres(restoreUrl.toString(), { max: 1, connect_timeout: 10 });
    try {
      const assoc = await evaluateAssociation(sql, bundle, tempDbName);
      const sqliteMismatches = [];
      if (sqliteFile) {
        const sdb = new DatabaseSync(sqliteFile, { readOnly: true });
        try {
          const evCnt = sdb.prepare("SELECT count(*) AS cnt FROM trace_events").get().cnt;
          if (evCnt !== (bundle.manifest?.eventCount ?? 0)) {
            sqliteMismatches.push(`SQLite trace_events count (${evCnt}) != bundle eventCount (${bundle.manifest?.eventCount ?? 0})`);
          }
          const managedIds = new Set();
          for (const tbl of [
            "task_role_bindings",
            "external_sessions",
            "external_runs",
            "artifact_versions",
            "trace_events",
            "task_workhub_meta",
          ]) {
            for (const row of sdb.prepare(`SELECT DISTINCT issue_id FROM ${tbl}`).all()) {
              if (row?.issue_id) managedIds.add(row.issue_id);
            }
          }
          const snapRows = sdb
            .prepare("SELECT * FROM task_snapshots ORDER BY issue_id ASC")
            .all()
            .filter((r) => managedIds.has(r.issue_id));
          const snapMap = new Map(snapRows.map((r) => [r.issue_id, r]));
          if (snapRows.length !== bundle.taskMappings.length) {
            sqliteMismatches.push(
              `SQLite task_snapshots count (${snapRows.length}) != bundle taskMappings count (${bundle.taskMappings.length})`
            );
          } else {
            for (const tm of bundle.taskMappings) {
              const sRow = snapMap.get(tm.issue_id);
              if (
                !sRow ||
                canonicalStringify(normalizeTaskSnapshotBusinessFacts(sRow)) !==
                  canonicalStringify(normalizeTaskSnapshotBusinessFacts(tm))
              ) {
                sqliteMismatches.push(`SQLite task_snapshots business facts differ for issue ${tm.issue_id}`);
              }
            }
          }
        } finally {
          sdb.close();
        }
      }
      const overallOk = assoc.ok && sqliteMismatches.length === 0;
      const summary = {
        ...assoc,
        ok: overallOk,
        pairedVerification: true,
        sqliteChecked: Boolean(sqliteFile),
        sqliteMismatches,
      };
      console.log(JSON.stringify(summary, null, 2));
      if (!overallOk) {
        process.exit(1);
      }
    } finally {
      await sql.end();
    }
  } finally {
    try {
      await adminSql.unsafe(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${tempDbName}' AND pid <> pg_backend_pid()`
      );
      await adminSql.unsafe(`DROP DATABASE IF EXISTS "${tempDbName}"`);
    } finally {
      await adminSql.end();
    }
  }
} else {
  console.error(
    "Usage: node backup-paperclip-pg.mjs --backup <out.sql.gz> [--pg-port <port> | --pg-url <url>]\n" +
      "       node backup-paperclip-pg.mjs --restore-check <in.sql.gz> [--pg-port <port> | --pg-url <url>]\n" +
      "       node backup-paperclip-pg.mjs --restore-persistent <in.sql.gz> --target-db <db> [--pg-port <port> | --pg-url <url>]\n" +
      "       node backup-paperclip-pg.mjs --verify-association --target-db <db> --bundle <workhub-bundle.json> [--pg-port <port> | --pg-url <url>]\n" +
      "       node backup-paperclip-pg.mjs --verify-paired-backup <in.sql.gz> --bundle <workhub-bundle.json> [--sqlite <snap.sqlite>] [--pg-port <port> | --pg-url <url>]"
  );
  process.exit(2);
}
