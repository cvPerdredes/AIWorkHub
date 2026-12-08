import { buildTaskContextSnapshot } from "./paperclip-client.mjs";
import { canonicalStringify } from "./trace-validator.mjs";

/**
 * Normalize either a Paperclip REST API issue object (camelCase) or a PostgreSQL
 * `issues` row (snake_case) into one canonical issue representation.
 */
export function normalizePaperclipIssueRecord(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = raw.id ?? raw.issue_id ?? null;
  const companyId = raw.companyId ?? raw.company_id ?? null;
  const rawProjectId = raw.projectId !== undefined ? raw.projectId : raw.project_id;
  const projectId = rawProjectId && rawProjectId !== "unassigned" ? String(rawProjectId) : null;
  const rawAssignee = raw.assigneeUserId !== undefined ? raw.assigneeUserId : raw.assignee_user_id;
  return {
    id,
    companyId,
    projectId,
    identifier: raw.identifier ?? null,
    title: typeof raw.title === "string" ? raw.title : "Untitled",
    description: typeof raw.description === "string" ? raw.description : "",
    status: typeof raw.status === "string" && raw.status ? raw.status : "todo",
    assigneeUserId: rawAssignee ?? null,
  };
}

/**
 * Build a `task_snapshots` / `taskMappings` row directly from an authoritative Paperclip issue.
 */
export function buildAuthoritativeTaskSnapshotRow(rawIssue, nowIso, role = "human_owner") {
  const issue = normalizePaperclipIssueRecord(rawIssue);
  if (!issue || !issue.id || !issue.companyId) {
    throw new Error("Cannot build authoritative task snapshot without id and companyId");
  }
  const taskContext = buildTaskContextSnapshot(issue, role, nowIso);
  return {
    issue_id: issue.id,
    company_id: issue.companyId,
    project_id: issue.projectId ?? "unassigned",
    identifier: issue.identifier ?? null,
    title: issue.title ?? "Untitled",
    status: issue.status ?? "todo",
    assignee_user_id: issue.assigneeUserId ?? null,
    task_context_json: JSON.stringify(taskContext),
    fetched_at: nowIso,
  };
}

/**
 * Normalize task snapshot business facts while stripping cache-only timestamps (`fetched_at`, `snapshotAt`, `role`).
 */
export function normalizeTaskSnapshotBusinessFacts(row) {
  if (!row || typeof row !== "object") return null;
  let ctx = {};
  if (typeof row.task_context_json === "string") {
    try {
      ctx = JSON.parse(row.task_context_json);
    } catch {
      ctx = {};
    }
  } else if (row.task_context_json && typeof row.task_context_json === "object") {
    ctx = row.task_context_json;
  }
  return {
    issue_id: row.issue_id,
    company_id: row.company_id,
    project_id: row.project_id ?? "unassigned",
    identifier: row.identifier ?? null,
    title: row.title ?? "",
    status: row.status ?? "todo",
    assignee_user_id: row.assignee_user_id ?? null,
    taskContextBusiness: {
      goal: typeof ctx.goal === "string" ? ctx.goal : "",
      acceptanceCriteria: Array.isArray(ctx.acceptanceCriteria) ? ctx.acceptanceCriteria : [],
    },
  };
}

/**
 * Compare an authoritative Paperclip issue (API or PostgreSQL) against a `taskMappings` / `task_snapshots` row.
 */
export function compareAuthoritativeIssueToTaskMapping(rawIssue, mappingRow) {
  const mappingFacts = normalizeTaskSnapshotBusinessFacts(mappingRow);
  if (!rawIssue || typeof rawIssue !== "object") {
    return {
      match: false,
      diffs: ["Authoritative Paperclip issue record is missing"],
      authoritativeFacts: null,
      mappingFacts,
    };
  }
  const authRow = buildAuthoritativeTaskSnapshotRow(rawIssue, "");
  const authoritativeFacts = normalizeTaskSnapshotBusinessFacts(authRow);
  if (!mappingFacts) {
    return {
      match: false,
      diffs: ["Target/bundle taskMapping record is missing or invalid"],
      authoritativeFacts,
      mappingFacts: null,
    };
  }
  const diffs = [];
  if (authoritativeFacts.issue_id !== mappingFacts.issue_id) {
    diffs.push(`issue_id mismatch: paperclip=${authoritativeFacts.issue_id} vs bundle=${mappingFacts.issue_id}`);
  }
  if (authoritativeFacts.company_id !== mappingFacts.company_id) {
    diffs.push(`company_id mismatch: paperclip=${authoritativeFacts.company_id} vs bundle=${mappingFacts.company_id}`);
  }
  if (authoritativeFacts.project_id !== mappingFacts.project_id) {
    diffs.push(`project_id mismatch: paperclip=${authoritativeFacts.project_id} vs bundle=${mappingFacts.project_id}`);
  }
  if (authoritativeFacts.identifier !== mappingFacts.identifier) {
    diffs.push(`identifier mismatch: paperclip=${authoritativeFacts.identifier} vs bundle=${mappingFacts.identifier}`);
  }
  if (authoritativeFacts.title !== mappingFacts.title) {
    diffs.push(`title mismatch: paperclip=${authoritativeFacts.title} vs bundle=${mappingFacts.title}`);
  }
  if (authoritativeFacts.status !== mappingFacts.status) {
    diffs.push(`status mismatch: paperclip=${authoritativeFacts.status} vs bundle=${mappingFacts.status}`);
  }
  if (authoritativeFacts.assignee_user_id !== mappingFacts.assignee_user_id) {
    diffs.push(
      `assignee_user_id mismatch: paperclip=${authoritativeFacts.assignee_user_id} vs bundle=${mappingFacts.assignee_user_id}`
    );
  }
  if (
    canonicalStringify(authoritativeFacts.taskContextBusiness) !== canonicalStringify(mappingFacts.taskContextBusiness)
  ) {
    diffs.push(`taskContextBusiness differs for issue ${authoritativeFacts.issue_id}`);
  }
  return {
    match: diffs.length === 0,
    diffs,
    authoritativeFacts,
    mappingFacts,
  };
}

/**
 * Fetch current authoritative task state directly from Paperclip REST API.
 * Fails closed when Paperclip is unreachable or any mapped issue cannot be verified.
 */
export async function fetchAuthoritativeIssues(paperclip, issueIds) {
  const uniqueIds = [...new Set((issueIds ?? []).filter((id) => typeof id === "string" && id.trim().length > 0))];
  if (uniqueIds.length === 0) {
    const health = await paperclip.getHealth();
    if (!health.ok || health.json?.status !== "ok") {
      return {
        ok: false,
        status: health.unreachable ? 503 : 502,
        error: "paperclip_unreachable",
        details: [health.error ? `Paperclip health check failed: ${health.error}` : "Paperclip health check failed"],
      };
    }
    return { ok: true, issuesById: new Map(), paperclipVersion: health.json?.version ?? null };
  }

  const issuesById = new Map();
  const missingIssueIds = [];
  for (const issueId of uniqueIds) {
    const res = await paperclip.getIssue(issueId);
    if (res.unreachable) {
      return {
        ok: false,
        status: 503,
        error: "paperclip_unreachable",
        details: [res.error ? `Paperclip unreachable while fetching issue ${issueId}: ${res.error}` : `Paperclip unreachable while fetching issue ${issueId}`],
      };
    }
    if (res.status === 404) {
      missingIssueIds.push(issueId);
      continue;
    }
    if (!res.ok || !res.json?.id) {
      return {
        ok: false,
        status: 502,
        error: "paperclip_authoritative_read_failed",
        details: [`Unexpected Paperclip response status ${res.status} while reading issue ${issueId}`],
      };
    }
    issuesById.set(issueId, normalizePaperclipIssueRecord(res.json));
  }

  if (missingIssueIds.length > 0) {
    return {
      ok: false,
      status: 409,
      error: "authoritative_issue_missing",
      missingIssueIds,
      details: missingIssueIds.map((id) => `Issue ${id} does not exist in Paperclip authoritative store`),
    };
  }

  return { ok: true, issuesById };
}
