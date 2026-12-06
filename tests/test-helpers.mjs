import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalStringify } from "../src/trace-validator.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const WORKHUB_ROOT = path.resolve(__dirname, "..");
export const WORKHUB_CMD = path.join(WORKHUB_ROOT, "bin", "workhub.cmd");
export const PAPERCLIP_URL = process.env.PAPERCLIP_URL ?? "http://127.0.0.1:3100";

export function createTestWorkspace(prefix = "workhub-suite-") {
  const root = process.env.WORKHUB_TEST_ROOT
    ? path.resolve(process.env.WORKHUB_TEST_ROOT, `${prefix}${randomUUID().slice(0, 8)}`)
    : mkdtempSync(path.join(tmpdir(), prefix));
  mkdirSync(root, { recursive: true });
  return root;
}

export async function reqJson(baseUrl, method, route, { headers = {}, body } = {}) {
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

export async function ensureSyntheticPaperclipSeed(paperclipUrl = PAPERCLIP_URL) {
  if (process.env.WORKHUB_FIXTURE) {
    return JSON.parse(readFileSync(process.env.WORKHUB_FIXTURE, "utf8"));
  }
  const compRes = await reqJson(paperclipUrl, "POST", "/api/companies", {
    body: { name: `WorkHub Synthetic ${randomUUID().slice(0, 8)}`, budgetMonthlyCents: 0 },
  });
  assert.equal(compRes.status, 201, `Failed creating synthetic company: ${JSON.stringify(compRes.json)}`);
  const company = compRes.json;

  const projRes = await reqJson(paperclipUrl, "POST", `/api/companies/${company.id}/projects`, {
    body: { name: "Synthetic Primary Project", status: "in_progress" },
  });
  assert.equal(projRes.status, 201, `Failed creating synthetic project: ${JSON.stringify(projRes.json)}`);
  const project = projRes.json;

  const issRes = await reqJson(paperclipUrl, "POST", `/api/companies/${company.id}/issues`, {
    body: {
      projectId: project.id,
      title: "Synthetic Task: WorkHub Verification",
      status: "in_progress",
      assigneeUserId: "local-board",
      priority: "medium",
    },
  });
  assert.equal(issRes.status, 201, `Failed creating synthetic issue: ${JSON.stringify(issRes.json)}`);
  const issue = issRes.json;

  return {
    companyId: company.id,
    companyName: company.name,
    projectId: project.id,
    projectName: project.name,
    issueId: issue.id,
    issueIdentifier: issue.identifier,
    issueTitle: issue.title,
    issueStatus: issue.status,
    assigneeUserId: issue.assigneeUserId ?? null,
  };
}

export const BUSINESS_TABLES = [
  "task_snapshots",
  "task_role_bindings",
  "external_sessions",
  "external_runs",
  "artifact_versions",
  "trace_events",
];

export function snapshotDbTables(db) {
  const hash = createHash("sha256");
  hash.update(
    canonicalStringify(BUSINESS_TABLES.map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()))
  );
  return hash.digest("hex");
}
