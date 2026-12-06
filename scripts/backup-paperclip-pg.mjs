import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PAPERCLIP_ROOT = process.env.PAPERCLIP_SOURCE_DIR ?? "D:\\Workspace\\AIWorkHub\\phase0\\evidence\\paperclip-source-v2026.1202.0";
const require = createRequire(path.join(PAPERCLIP_ROOT, "packages", "db", "package.json"));
const postgres = require("postgres");

const backupLib = await import(
  new URL(`file:///${path.join(PAPERCLIP_ROOT, "packages", "db", "dist", "backup-lib.js").replaceAll("\\", "/")}`).href
).catch(async () =>
  import(new URL(`file:///${path.join(PAPERCLIP_ROOT, "packages", "db", "src", "backup-lib.ts").replaceAll("\\", "/")}`).href)
);

const mode = process.argv[2];
const targetArg = process.argv[3];
const pgPort = Number(process.env.PAPERCLIP_PG_PORT ?? 54329);
const baseConnStr = process.env.PAPERCLIP_DATABASE_URL ?? `postgres://paperclip:paperclip@127.0.0.1:${pgPort}/paperclip`;

if (mode === "--backup") {
  const backupOutFile = path.resolve(targetArg ?? path.resolve(__dirname, "../backups/paperclip-db.sql.gz"));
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
  const backupFile = path.resolve(targetArg ?? "");
  assert.ok(backupFile && existsSync(backupFile), `Backup file missing: ${backupFile}`);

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
} else {
  console.error("Usage: node backup-paperclip-pg.mjs --backup <out.sql.gz> | --restore-check <in.sql.gz>");
  process.exit(2);
}
