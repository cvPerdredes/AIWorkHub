import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";

function ensureColumn(db, tableName, columnName, columnDef) {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
  if (!cols.some((c) => c.name === columnName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef}`);
  }
}

export function openWorkHubDb(dbPath) {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS owner_accounts (
      owner_id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      paperclip_user_ref TEXT,
      created_at TEXT NOT NULL,
      disabled_at TEXT
    );

    CREATE TABLE IF NOT EXISTS owner_sessions (
      owner_session_id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL REFERENCES owner_accounts(owner_id),
      session_token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT
    );

    CREATE TABLE IF NOT EXISTS task_role_bindings (
      id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      issue_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('planner', 'executor', 'reviewer', 'ai_reviewer', 'observer', 'human_owner')),
      display_name TEXT,
      tool_type TEXT,
      note TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      revoked_at TEXT
    );

    CREATE TABLE IF NOT EXISTS external_sessions (
      session_id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      issue_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('executor', 'ai_reviewer')),
      tool_id TEXT NOT NULL,
      tool_type TEXT,
      agent_id TEXT NOT NULL,
      thread_id TEXT,
      device_id TEXT,
      session_ref TEXT NOT NULL,
      sanitized_url TEXT,
      workdir TEXT,
      deliverable_location TEXT,
      status_source TEXT NOT NULL DEFAULT 'manual_registration',
      token_hash TEXT UNIQUE,
      auth_state TEXT NOT NULL DEFAULT 'active' CHECK (auth_state IN ('active', 'revoked', 'needs_reauthorization')),
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      revoked_at TEXT,
      task_context_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS external_runs (
      run_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES external_sessions(session_id),
      company_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      issue_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      role TEXT NOT NULL,
      run_state TEXT NOT NULL,
      highest_producer_seq INTEGER NOT NULL DEFAULT 0,
      sequence_gaps_json TEXT NOT NULL DEFAULT '[]',
      is_terminal INTEGER NOT NULL DEFAULT 0,
      last_reported_at TEXT NOT NULL,
      last_occurred_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS artifact_versions (
      artifact_version_id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      issue_id TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES external_sessions(session_id),
      run_id TEXT NOT NULL REFERENCES external_runs(run_id),
      label TEXT NOT NULL,
      sha256 TEXT,
      digest_basis TEXT NOT NULL CHECK (digest_basis IN ('server_computed', 'agent_reported', 'not_provided')),
      media_type TEXT,
      published_by TEXT NOT NULL,
      published_at TEXT NOT NULL,
      ai_review_state TEXT NOT NULL DEFAULT 'not_reviewed',
      latest_ai_recommendation TEXT,
      human_review_state TEXT NOT NULL DEFAULT 'not_requested',
      latest_human_decision TEXT,
      approval_state TEXT NOT NULL DEFAULT 'pending',
      latest_approval_decision TEXT
    );

    CREATE TABLE IF NOT EXISTS trace_events (
      server_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      original_server_seq INTEGER,
      company_id TEXT NOT NULL,
      issue_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      idempotency_hash TEXT NOT NULL,
      event_scope TEXT NOT NULL,
      event_type TEXT NOT NULL,
      external_session_id TEXT,
      run_id TEXT,
      producer_seq INTEGER,
      occurred_at TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      projection_applied INTEGER NOT NULL DEFAULT 1,
      run_projection_applied INTEGER NOT NULL DEFAULT 1,
      domain_effect_applied INTEGER NOT NULL DEFAULT 1,
      canonical_json TEXT NOT NULL,
      UNIQUE(company_id, event_id)
    );

    CREATE INDEX IF NOT EXISTS idx_trace_issue_id ON trace_events(issue_id, server_seq);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_trace_producer_seq
      ON trace_events(external_session_id, run_id, producer_seq)
      WHERE producer_seq IS NOT NULL;

    CREATE TABLE IF NOT EXISTS task_snapshots (
      issue_id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      identifier TEXT,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      assignee_user_id TEXT,
      task_context_json TEXT NOT NULL,
      fetched_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_conflicts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      session_id TEXT,
      conflict_kind TEXT NOT NULL,
      detail TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS task_workhub_meta (
      issue_id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'general',
      stage_label TEXT,
      next_action TEXT,
      updated_by TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS inbox_read_state (
      item_key TEXT PRIMARY KEY,
      read_at TEXT NOT NULL
    );
  `);

  ensureColumn(db, "task_role_bindings", "display_name", "TEXT");
  ensureColumn(db, "task_role_bindings", "tool_type", "TEXT");
  ensureColumn(db, "task_role_bindings", "note", "TEXT");
  ensureColumn(db, "external_sessions", "tool_type", "TEXT");
  ensureColumn(db, "external_sessions", "thread_id", "TEXT");
  ensureColumn(db, "external_sessions", "device_id", "TEXT");
  ensureColumn(db, "external_sessions", "deliverable_location", "TEXT");
  ensureColumn(db, "external_sessions", "status_source", "TEXT NOT NULL DEFAULT 'manual_registration'");
  ensureColumn(db, "external_sessions", "auth_state", "TEXT NOT NULL DEFAULT 'active'");
  ensureColumn(db, "trace_events", "original_server_seq", "INTEGER");
  ensureColumn(db, "trace_events", "run_projection_applied", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn(db, "trace_events", "domain_effect_applied", "INTEGER NOT NULL DEFAULT 1");

  return db;
}

export function withImmediateTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    if (result && typeof result === "object" && result.ok === false) {
      db.exec("ROLLBACK");
      return result;
    }
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback failure if transaction was already closed
    }
    throw err;
  }
}

export function backupWorkHubSqlite(db, destPath) {
  mkdirSync(path.dirname(destPath), { recursive: true });
  const escaped = destPath.replaceAll("'", "''");
  db.exec(`VACUUM INTO '${escaped}'`);
}
