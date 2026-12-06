import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";

const PAPERCLIP_ROOT = "D:\\Workspace\\AIWorkHub\\phase0\\evidence\\paperclip-source-v2026.1202.0";
const require = createRequire(path.join(PAPERCLIP_ROOT, "packages", "db", "package.json"));
const { default: EmbeddedPostgres } = require("embedded-postgres");
const postgres = require("postgres");
const { runDatabaseRestore } = await import(
  new URL(
    `file:///${path.join(PAPERCLIP_ROOT, "packages", "db", "dist", "backup-lib.js").replaceAll("\\", "/")}`
  ).href
).catch(async () => {
  // Fallback to tsx/ts source if dist is absent
  return await import(
    new URL(
      `file:///${path.join(PAPERCLIP_ROOT, "packages", "db", "src", "backup-lib.ts").replaceAll("\\", "/")}`
    ).href
  );
});

const backupFile = process.argv[2];
assert.ok(backupFile && existsSync(backupFile), `Backup file missing: ${backupFile}`);

const restoreDbDir = "D:\\Workspace\\AIWorkHub\\phase0.5b\\data\\paperclip-restore-db";
rmSync(restoreDbDir, { recursive: true, force: true });
mkdirSync(restoreDbDir, { recursive: true });

const RESTORE_PORT = 54331;
const pg = new EmbeddedPostgres({
  databaseDir: restoreDbDir,
  port: RESTORE_PORT,
  user: "paperclip",
  password: "paperclip",
  persistent: true,
});

let started = false;
try {
  await pg.initialise();
  await pg.start();
  started = true;
  await pg.createDatabase("paperclip_restore");

  const connStr = `postgres://paperclip:paperclip@127.0.0.1:${RESTORE_PORT}/paperclip_restore`;
  await runDatabaseRestore({
    connectionString: connStr,
    backupFile,
    connectTimeoutSeconds: 10,
  });

  const sql = postgres(connStr, { max: 1, connect_timeout: 10 });
  try {
    const companies = await sql`SELECT id, name FROM companies`;
    const projects = await sql`SELECT id, name, company_id, status FROM projects`;
    const issues = await sql`SELECT id, identifier, title, status, assignee_user_id, project_id, company_id FROM issues`;
    const heartbeatRuns = await sql`SELECT count(*)::int AS cnt FROM heartbeat_runs`;

    const before = JSON.parse(
      await readFile("D:\\Workspace\\AIWorkHub\\phase0.5b\\evidence\\fixtures\\b1-crud-before-restart.json", "utf8")
    );

    const matchedCompany = companies.find((c) => c.id === before.companyId);
    const matchedProject = projects.find((p) => p.id === before.projectId);
    const matchedIssue = issues.find((i) => i.id === before.issueId);

    assert.ok(matchedCompany, "Restored DB missing synthetic company");
    assert.equal(matchedCompany.name, before.companyName);
    assert.ok(matchedProject, "Restored DB missing synthetic project");
    assert.equal(matchedProject.name, before.projectName);
    assert.ok(matchedIssue, "Restored DB missing synthetic issue");
    assert.equal(matchedIssue.identifier, before.issueIdentifier);
    assert.equal(matchedIssue.title, before.issueTitle);
    assert.equal(matchedIssue.status, before.issueStatus);
    assert.equal(matchedIssue.assignee_user_id, before.assigneeUserId);
    assert.equal(heartbeatRuns[0].cnt, 0);

    const backupBytes = await readFile(backupFile);
    const backupSha256 = createHash("sha256").update(backupBytes).digest("hex");

    const report = {
      verifiedAt: new Date().toISOString(),
      backupFile,
      backupSizeBytes: backupBytes.length,
      backupSha256,
      restoreTarget: `127.0.0.1:${RESTORE_PORT}/paperclip_restore`,
      restoredCounts: {
        companies: companies.length,
        projects: projects.length,
        issues: issues.length,
        heartbeatRuns: heartbeatRuns[0].cnt,
      },
      verifiedRecord: {
        company: matchedCompany,
        project: matchedProject,
        issue: matchedIssue,
      },
      productizationGap: "Backup uses official CLI `paperclipai db:backup`, whereas restore currently requires calling `@paperclipai/db` `runDatabaseRestore()` helper (no `paperclipai db:restore` CLI command in v2026.1202.0).",
    };
    await writeFile(
      "D:\\Workspace\\AIWorkHub\\phase0.5b\\evidence\\fixtures\\b1-backup-restore.json",
      JSON.stringify(report, null, 2)
    );
    console.log("PASS B1 isolated restore:", JSON.stringify(report.restoredCounts));
  } finally {
    await sql.end();
  }
} finally {
  if (started) {
    await pg.stop();
  }
}
