import { randomUUID } from "node:crypto";
import { withImmediateTransaction } from "./db.mjs";
import { generateSessionToken, hashToken, sanitizeExternalUrl } from "./auth.mjs";
import { buildTaskContextSnapshot } from "./paperclip-client.mjs";
import {
  buildAuthoritativeTaskSnapshotRow,
  compareAuthoritativeIssueToTaskMapping,
  fetchAuthoritativeIssues,
  normalizeTaskSnapshotBusinessFacts,
} from "./authoritative-sync.mjs";
import {
  canonicalStringify,
  sha256Hex,
  validateCanonicalTrace,
  validateExternalIngest,
  validateHumanIngest,
} from "./trace-validator.mjs";

const TERMINAL_RUN_STATES = new Set(["completed_reported", "failed", "cancelled"]);
export const DEFAULT_MAX_PRODUCER_SEQ_JUMP = 1000;
export const MAX_GAP_RANGES = 128;

// Authoritative WorkHub business tables (explicitly excludes rebuildable `task_snapshots` UI cache)
const REAL_BUSINESS_TABLES = [
  "task_role_bindings",
  "external_sessions",
  "external_runs",
  "artifact_versions",
  "trace_events",
  "task_workhub_meta",
];

function getBundleManagedIssueIds(bundle, parsedEvents = []) {
  const ids = new Set();
  for (const b of Array.isArray(bundle?.roleBindings) ? bundle.roleBindings : []) {
    if (b?.issue_id) ids.add(b.issue_id);
  }
  for (const s of Array.isArray(bundle?.sessions) ? bundle.sessions : []) {
    if (s?.issueId) ids.add(s.issueId);
  }
  for (const r of Array.isArray(bundle?.runs) ? bundle.runs : []) {
    if (r?.issue_id) ids.add(r.issue_id);
  }
  for (const a of Array.isArray(bundle?.artifactVersions) ? bundle.artifactVersions : []) {
    if (a?.issue_id) ids.add(a.issue_id);
  }
  for (const tm of Array.isArray(bundle?.taskMeta) ? bundle.taskMeta : []) {
    if (tm?.issue_id) ids.add(tm.issue_id);
  }
  for (const evt of parsedEvents) {
    if (evt?.issueId) ids.add(evt.issueId);
  }
  return ids;
}

export function eventCompositeKey(companyId, eventId) {
  return `${companyId}\0${eventId}`;
}

export { normalizeTaskSnapshotBusinessFacts };

function parseLatestHandoff(canonicalJson) {
  if (!canonicalJson) return null;
  try {
    const evt = JSON.parse(canonicalJson);
    const p = evt?.payload ?? {};
    return {
      fromParticipant: p.fromParticipant ?? evt?.actor?.principalId ?? null,
      toParticipant: p.toParticipant ?? p.toActorId ?? null,
      summary: p.summary ?? p.reason ?? null,
      nextAction: p.nextAction ?? null,
      occurredAt: evt.occurredAt ?? evt.recordedAt ?? null,
    };
  } catch {
    return null;
  }
}

function buildCanonicalHumanDecisionEvent({
  art,
  ownerActorId,
  eventId,
  kind,
  decision,
  comment,
  occurredAt,
  nowIso,
  serverSeq,
}) {
  const eventScope = kind === "review" ? "review" : "approval";
  const eventType = kind === "review" ? "human.review.recorded" : "human.approval.recorded";
  const snap = art._taskContext ?? { goal: art.label, acceptanceCriteria: [art.label], role: "human_owner", snapshotAt: nowIso };
  const taskContext = { ...snap, role: "human_owner" };
  return {
    schemaVersion: "0.2.1",
    eventId,
    serverSeq,
    eventScope,
    eventType,
    occurredAt,
    recordedAt: nowIso,
    companyId: art.company_id,
    projectId: art.project_id,
    issueId: art.issue_id,
    executionMode: "human_manual",
    taskContext,
    source: {
      toolId: "paperclip-board",
      agentId: ownerActorId,
      sessionRef: `owner://${ownerActorId}`,
      sourceKind: "human_board",
      toolVersion: "0.3.1",
      toolVersionBasis: "server_observed",
      modelId: "none",
      modelVersion: "none",
      modelVersionBasis: "unknown",
    },
    actor: {
      principalId: ownerActorId,
      principalType: "human",
      assignedRole: "human_owner",
    },
    artifactVersion: {
      artifactVersionId: art.artifact_version_id,
      label: art.label,
      ...(art.sha256 ? { sha256: art.sha256 } : {}),
      digestBasis: art.digest_basis,
      ...(art.media_type ? { mediaType: art.media_type } : {}),
    },
    payload: {
      artifactVersionId: art.artifact_version_id,
      decision,
      ...(typeof comment === "string" && comment.length > 0 ? { comment } : {}),
    },
  };
}

function computeEffectiveRunState(runRow, nowMs, staleTtlMs) {
  if (runRow.is_terminal === 1) {
    return runRow.run_state;
  }
  const lastMs = Date.parse(runRow.last_reported_at);
  if (!Number.isFinite(lastMs)) {
    return "unknown";
  }
  if (nowMs - lastMs > staleTtlMs) {
    return "stale";
  }
  return runRow.run_state;
}

export function parseGapRanges(jsonStr) {
  if (!jsonStr) return [];
  const raw = JSON.parse(jsonStr);
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => Array.isArray(item) && item.length === 2 && Number.isInteger(item[0]) && Number.isInteger(item[1]))
    .map(([a, b]) => [a, b]);
}

export function addGapRange(ranges, fromSeq, toSeq, maxRanges = MAX_GAP_RANGES) {
  if (fromSeq > toSeq) {
    return { ok: true, ranges };
  }
  const next = ranges.map(([a, b]) => [a, b]);
  next.push([fromSeq, toSeq]);
  next.sort((x, y) => x[0] - y[0]);

  const merged = [];
  for (const [a, b] of next) {
    if (merged.length === 0 || merged[merged.length - 1][1] + 1 < a) {
      merged.push([a, b]);
    } else {
      merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], b);
    }
  }
  if (merged.length > maxRanges) {
    return { ok: false, status: 400, error: "sequence_gap_limit_exceeded" };
  }
  return { ok: true, ranges: merged };
}

export function fillGapSeq(ranges, seq) {
  const out = [];
  for (const [a, b] of ranges) {
    if (seq < a || seq > b) {
      out.push([a, b]);
    } else if (a === b) {
      // Single-element range removed
    } else if (seq === a) {
      out.push([a + 1, b]);
    } else if (seq === b) {
      out.push([a, b - 1]);
    } else {
      out.push([a, seq - 1], [seq + 1, b]);
    }
  }
  return out;
}

/**
 * Unified deterministic idempotency hash shared across live ingest and bundle restore.
 * Never includes server-assigned serverSeq or recordedAt.
 */
export function computeExternalIdempotencyHash({
  principalId,
  sessionId,
  runId,
  eventType,
  producerSeq,
  occurredAt,
  artifactMeta,
  payload,
}) {
  if (eventType === "external.artifact.published") {
    return sha256Hex(
      canonicalStringify({
        kind: "external",
        principalId,
        sessionId,
        runId,
        eventType,
        producerSeq: producerSeq ?? null,
        occurredAt,
        artifact: {
          label: artifactMeta?.label ?? null,
          sha256: artifactMeta?.sha256 ?? null,
          mediaType: artifactMeta?.mediaType ?? null,
        },
      })
    );
  }
  return sha256Hex(
    canonicalStringify({
      kind: "external",
      principalId,
      sessionId,
      runId,
      eventType,
      producerSeq: producerSeq ?? null,
      occurredAt,
      payload,
    })
  );
}

export function computeHumanTaskIdempotencyHash({
  principalId,
  issueId,
  eventType,
  occurredAt,
  externalSessionId,
  payload,
}) {
  return sha256Hex(
    canonicalStringify({
      kind: "human_task",
      principalId,
      issueId,
      eventType,
      occurredAt,
      externalSessionId: externalSessionId ?? null,
      payload,
    })
  );
}

export function computeHumanDecisionIdempotencyHash({
  principalId,
  issueId,
  eventType,
  occurredAt,
  artifactVersionId,
  decision,
  comment,
}) {
  return sha256Hex(
    canonicalStringify({
      kind: "human_decision",
      principalId,
      issueId,
      eventType,
      occurredAt,
      artifactVersionId,
      decision,
      comment: comment ?? null,
    })
  );
}

export function computeCanonicalEventIdempotencyHash(evt) {
  if (evt.executionMode === "external") {
    return computeExternalIdempotencyHash({
      principalId: evt.actor?.principalId,
      sessionId: evt.externalSessionId,
      runId: evt.runId,
      eventType: evt.eventType,
      producerSeq: evt.producerSeq ?? null,
      occurredAt: evt.occurredAt,
      artifactMeta: evt.artifactVersion,
      payload: evt.payload,
    });
  }
  if (evt.eventType === "human.review.recorded" || evt.eventType === "human.approval.recorded") {
    return computeHumanDecisionIdempotencyHash({
      principalId: evt.actor?.principalId,
      issueId: evt.issueId,
      eventType: evt.eventType,
      occurredAt: evt.occurredAt,
      artifactVersionId: evt.payload?.artifactVersionId,
      decision: evt.payload?.decision,
      comment: evt.payload?.comment ?? null,
    });
  }
  if (evt.executionMode === "human_manual") {
    return computeHumanTaskIdempotencyHash({
      principalId: evt.actor?.principalId,
      issueId: evt.issueId,
      eventType: evt.eventType,
      occurredAt: evt.occurredAt,
      externalSessionId: evt.externalSessionId ?? null,
      payload: evt.payload,
    });
  }
  return sha256Hex(
    canonicalStringify({
      kind: evt.executionMode,
      principalId: evt.actor?.principalId,
      issueId: evt.issueId,
      eventType: evt.eventType,
      occurredAt: evt.occurredAt,
      payload: evt.payload,
    })
  );
}

/**
 * Deterministic replay engine for M2-1 consistency verification:
 * Reconstructs expected run projections, artifact states, and event application flags
 * strictly from canonical Trace events in originalServerSeq order.
 */
function replayCanonicalEventsForBundle({ parsedEvents, sessionsById, maxProducerSeqJump }) {
  const ordered = [...parsedEvents].sort((a, b) => a.serverSeq - b.serverSeq);
  const runs = new Map();
  const artifacts = new Map();
  const eventEffects = new Map();
  const errors = [];

  for (const evt of ordered) {
    const t = evt.eventType;
    if (evt.executionMode === "external") {
      const sess = sessionsById.get(evt.externalSessionId);
      if (!sess) {
        errors.push(`Event ${evt.eventId} references unknown session ${evt.externalSessionId}`);
        continue;
      }
      if (sess.companyId !== evt.companyId || sess.issueId !== evt.issueId || sess.projectId !== evt.projectId) {
        errors.push(`Event ${evt.eventId} company/project/issue does not match session ${evt.externalSessionId}`);
        continue;
      }
      if (sess.principalId !== evt.actor?.principalId || sess.role !== evt.actor?.assignedRole) {
        errors.push(`Event ${evt.eventId} actor/role mismatch with session ${evt.externalSessionId}`);
        continue;
      }
      if (sess.role === "executor" && t === "ai.review.recorded") {
        errors.push(`Event ${evt.eventId} illegal executor ai.review.recorded`);
        continue;
      }
      if (sess.role === "ai_reviewer" && t === "external.review.requested") {
        errors.push(`Event ${evt.eventId} illegal ai_reviewer external.review.requested`);
        continue;
      }
    }

    if (t === "external.run.started") {
      if (runs.has(evt.runId)) {
        errors.push(`Duplicate external.run.started for run ${evt.runId}`);
        continue;
      }
      if (!Number.isInteger(evt.producerSeq) || evt.producerSeq < 1) {
        errors.push(`Run ${evt.runId} start has invalid producerSeq ${evt.producerSeq}`);
        continue;
      }
      if (evt.producerSeq > maxProducerSeqJump) {
        errors.push(`Run ${evt.runId} start producerSeq ${evt.producerSeq} exceeds maxProducerSeqJump`);
        continue;
      }
      let gaps = [];
      if (evt.producerSeq > 1) {
        const res = addGapRange(gaps, 1, evt.producerSeq - 1);
        if (!res.ok) {
          errors.push(`Run ${evt.runId} exceeded gap limit`);
          continue;
        }
        gaps = res.ranges;
      }
      runs.set(evt.runId, {
        run_id: evt.runId,
        session_id: evt.externalSessionId,
        company_id: evt.companyId,
        project_id: evt.projectId,
        issue_id: evt.issueId,
        principal_id: evt.actor.principalId,
        role: evt.actor.assignedRole,
        run_state: "running",
        highest_producer_seq: evt.producerSeq,
        sequence_gaps_json: JSON.stringify(gaps),
        is_terminal: 0,
        last_occurred_at: evt.occurredAt,
      });
      eventEffects.set(eventCompositeKey(evt.companyId, evt.eventId), {
        runProjectionApplied: true,
        domainEffectApplied: true,
        projectionApplied: true,
      });
      continue;
    }

    if (
      t === "external.run.heartbeat" ||
      t === "external.run.status_reported" ||
      t === "external.artifact.published" ||
      t === "external.review.requested"
    ) {
      const run = runs.get(evt.runId);
      if (!run) {
        errors.push(`Event ${evt.eventId} references missing run ${evt.runId}`);
        continue;
      }
      if (run.session_id !== evt.externalSessionId) {
        errors.push(`Event ${evt.eventId} session ${evt.externalSessionId} mismatches run session ${run.session_id}`);
        continue;
      }
      if (!Number.isInteger(evt.producerSeq) || evt.producerSeq < 1) {
        errors.push(`Event ${evt.eventId} has invalid producerSeq ${evt.producerSeq}`);
        continue;
      }
      if (run.is_terminal === 1 && evt.producerSeq > run.highest_producer_seq) {
        errors.push(`Event ${evt.eventId} advances run ${evt.runId} after terminal state`);
        continue;
      }

      let runProjectionApplied = false;
      let domainEffectApplied = false;

      if (evt.producerSeq < run.highest_producer_seq) {
        const gaps = fillGapSeq(parseGapRanges(run.sequence_gaps_json), evt.producerSeq);
        run.sequence_gaps_json = JSON.stringify(gaps);
      } else {
        if (evt.producerSeq - run.highest_producer_seq > maxProducerSeqJump) {
          errors.push(`Event ${evt.eventId} sequence jump exceeds maxProducerSeqJump`);
          continue;
        }
        runProjectionApplied = true;
        const gapRes = addGapRange(
          parseGapRanges(run.sequence_gaps_json),
          run.highest_producer_seq + 1,
          evt.producerSeq - 1
        );
        if (!gapRes.ok) {
          errors.push(`Event ${evt.eventId} exceeded gap range limit`);
          continue;
        }
        run.sequence_gaps_json = JSON.stringify(gapRes.ranges);
        run.highest_producer_seq = evt.producerSeq;
        run.last_occurred_at = evt.occurredAt;
        if (t === "external.run.heartbeat" || t === "external.run.status_reported") {
          run.run_state = evt.payload.runState;
          if (TERMINAL_RUN_STATES.has(run.run_state)) {
            run.is_terminal = 1;
          }
          domainEffectApplied = true;
        }
      }

      if (t === "external.artifact.published") {
        const av = evt.artifactVersion;
        if (!av || artifacts.has(av.artifactVersionId)) {
          errors.push(`Invalid or duplicate artifactVersion ${av?.artifactVersionId} in event ${evt.eventId}`);
          continue;
        }
        artifacts.set(av.artifactVersionId, {
          artifact_version_id: av.artifactVersionId,
          company_id: evt.companyId,
          project_id: evt.projectId,
          issue_id: evt.issueId,
          session_id: evt.externalSessionId,
          run_id: evt.runId,
          label: av.label,
          sha256: av.sha256 ?? null,
          digest_basis: av.digestBasis,
          media_type: av.mediaType ?? null,
          published_by: evt.actor.principalId,
          published_at: evt.recordedAt,
          ai_review_state: "not_reviewed",
          latest_ai_recommendation: null,
          human_review_state: "not_requested",
          latest_human_decision: null,
          approval_state: "pending",
          latest_approval_decision: null,
        });
        domainEffectApplied = true;
      } else if (t === "external.review.requested") {
        const art = artifacts.get(evt.payload.artifactVersionId);
        if (!art) {
          errors.push(`Event ${evt.eventId} references unknown artifact ${evt.payload.artifactVersionId}`);
          continue;
        }
        if (art.company_id !== evt.companyId || art.issue_id !== evt.issueId) {
          errors.push(`Event ${evt.eventId} cross-issue artifact reference`);
          continue;
        }
        if (
          evt.artifactVersion &&
          (evt.artifactVersion.artifactVersionId !== art.artifact_version_id ||
            evt.artifactVersion.label !== art.label ||
            (evt.artifactVersion.sha256 ?? null) !== art.sha256 ||
            evt.artifactVersion.digestBasis !== art.digest_basis ||
            (evt.artifactVersion.mediaType ?? null) !== art.media_type)
        ) {
          errors.push(`Event ${evt.eventId} embedded artifactVersion diverges from published identity`);
          continue;
        }
        if (art.human_review_state === "not_requested") {
          art.human_review_state = "requested";
          domainEffectApplied = true;
        }
      }

      const projectionApplied = evt.eventScope === "run" ? runProjectionApplied : domainEffectApplied;
      eventEffects.set(eventCompositeKey(evt.companyId, evt.eventId), {
        runProjectionApplied,
        domainEffectApplied,
        projectionApplied,
      });
      continue;
    }

    if (t === "ai.review.recorded") {
      const art = artifacts.get(evt.payload.artifactVersionId);
      if (!art) {
        errors.push(`AI review ${evt.eventId} references unknown artifact ${evt.payload.artifactVersionId}`);
        continue;
      }
      if (art.company_id !== evt.companyId || art.issue_id !== evt.issueId) {
        errors.push(`AI review ${evt.eventId} cross-issue artifact reference`);
        continue;
      }
      if (
        evt.artifactVersion &&
        (evt.artifactVersion.artifactVersionId !== art.artifact_version_id ||
          evt.artifactVersion.label !== art.label ||
          (evt.artifactVersion.sha256 ?? null) !== art.sha256 ||
          evt.artifactVersion.digestBasis !== art.digest_basis ||
          (evt.artifactVersion.mediaType ?? null) !== art.media_type)
      ) {
        errors.push(`AI review ${evt.eventId} embedded artifactVersion diverges from published identity`);
        continue;
      }
      art.ai_review_state = "reviewed";
      art.latest_ai_recommendation = evt.payload.recommendation;
      eventEffects.set(eventCompositeKey(evt.companyId, evt.eventId), {
        runProjectionApplied: false,
        domainEffectApplied: true,
        projectionApplied: evt.eventScope === "run" ? false : true,
      });
      continue;
    }

    if (t === "human.review.recorded") {
      const art = artifacts.get(evt.payload.artifactVersionId);
      if (!art) {
        errors.push(`Human review ${evt.eventId} references unknown artifact ${evt.payload.artifactVersionId}`);
        continue;
      }
      if (art.company_id !== evt.companyId || art.issue_id !== evt.issueId) {
        errors.push(`Human review ${evt.eventId} cross-issue artifact reference`);
        continue;
      }
      if (
        evt.artifactVersion &&
        (evt.artifactVersion.artifactVersionId !== art.artifact_version_id ||
          evt.artifactVersion.label !== art.label ||
          (evt.artifactVersion.sha256 ?? null) !== art.sha256 ||
          evt.artifactVersion.digestBasis !== art.digest_basis ||
          (evt.artifactVersion.mediaType ?? null) !== art.media_type)
      ) {
        errors.push(`Human review ${evt.eventId} embedded artifactVersion diverges from published identity`);
        continue;
      }
      art.human_review_state = evt.payload.decision;
      art.latest_human_decision = evt.payload.decision;
      eventEffects.set(eventCompositeKey(evt.companyId, evt.eventId), {
        runProjectionApplied: false,
        domainEffectApplied: true,
        projectionApplied: evt.eventScope === "run" ? false : true,
      });
      continue;
    }

    if (t === "human.approval.recorded") {
      const art = artifacts.get(evt.payload.artifactVersionId);
      if (!art) {
        errors.push(`Human approval ${evt.eventId} references unknown artifact ${evt.payload.artifactVersionId}`);
        continue;
      }
      if (art.company_id !== evt.companyId || art.issue_id !== evt.issueId) {
        errors.push(`Human approval ${evt.eventId} cross-issue artifact reference`);
        continue;
      }
      if (
        evt.artifactVersion &&
        (evt.artifactVersion.artifactVersionId !== art.artifact_version_id ||
          evt.artifactVersion.label !== art.label ||
          (evt.artifactVersion.sha256 ?? null) !== art.sha256 ||
          evt.artifactVersion.digestBasis !== art.digest_basis ||
          (evt.artifactVersion.mediaType ?? null) !== art.media_type)
      ) {
        errors.push(`Human approval ${evt.eventId} embedded artifactVersion diverges from published identity`);
        continue;
      }
      art.approval_state = evt.payload.decision;
      art.latest_approval_decision = evt.payload.decision;
      eventEffects.set(eventCompositeKey(evt.companyId, evt.eventId), {
        runProjectionApplied: false,
        domainEffectApplied: true,
        projectionApplied: evt.eventScope === "run" ? false : true,
      });
      continue;
    }

    eventEffects.set(eventCompositeKey(evt.companyId, evt.eventId), {
      runProjectionApplied: false,
      domainEffectApplied: true,
      projectionApplied: evt.eventScope === "run" ? false : true,
    });
  }

  return { runs, artifacts, eventEffects, errors };
}

export class WorkHubService {
  constructor({ db, paperclip, staleTtlMs = 60_000, maxProducerSeqJump = DEFAULT_MAX_PRODUCER_SEQ_JUMP }) {
    this.db = db;
    this.paperclip = paperclip;
    this.staleTtlMs = staleTtlMs;
    this.maxProducerSeqJump = maxProducerSeqJump;
  }

  getNextServerSeq() {
    const row = this.db
      .prepare(
        "SELECT COALESCE(MAX(CASE WHEN COALESCE(original_server_seq, 0) > server_seq THEN original_server_seq ELSE server_seq END), 0) + 1 AS next_seq FROM trace_events"
      )
      .get();
    return Number(row.next_seq);
  }

  recordAuditConflict({ companyId, eventId, sessionId, conflictKind, detail, nowIso }) {
    withImmediateTransaction(this.db, () => {
      this.db
        .prepare(
          "INSERT INTO audit_conflicts (company_id, event_id, session_id, conflict_kind, detail, recorded_at) VALUES (?, ?, ?, ?, ?, ?)"
        )
        .run(companyId, eventId, sessionId ?? null, conflictKind, detail, nowIso);
    });
  }

  countRealBusinessRows() {
    return REAL_BUSINESS_TABLES.reduce(
      (acc, tbl) => acc + Number(this.db.prepare(`SELECT count(*) AS cnt FROM ${tbl}`).get().cnt),
      0
    );
  }

  getManagedBusinessIssueIds({ companyId } = {}) {
    const whereClause = companyId ? "WHERE company_id = ?" : "";
    const params = companyId ? [companyId] : [];
    const ids = new Set();
    for (const tbl of REAL_BUSINESS_TABLES) {
      const rows = this.db.prepare(`SELECT DISTINCT issue_id FROM ${tbl} ${whereClause}`).all(...params);
      for (const r of rows) {
        if (r?.issue_id) ids.add(r.issue_id);
      }
    }
    return ids;
  }

  async resolveIssueSnapshot(issueId, role, nowIso, { persistCache = "upsert" } = {}) {
    const res = await this.paperclip.getIssue(issueId);
    if (res.ok && res.json && res.json.id) {
      const issue = res.json;
      const taskContext = buildTaskContextSnapshot(issue, role, nowIso);
      const shouldPersist =
        persistCache === "upsert" ||
        (persistCache === "if_managed" && this.getManagedBusinessIssueIds().has(issue.id));
      if (shouldPersist) {
        withImmediateTransaction(this.db, () => {
          this.db
            .prepare(
              `INSERT INTO task_snapshots (issue_id, company_id, project_id, identifier, title, status, assignee_user_id, task_context_json, fetched_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(issue_id) DO UPDATE SET
                 company_id = excluded.company_id,
                 project_id = excluded.project_id,
                 identifier = excluded.identifier,
                 title = excluded.title,
                 status = excluded.status,
                 assignee_user_id = excluded.assignee_user_id,
                 task_context_json = excluded.task_context_json,
                 fetched_at = excluded.fetched_at`
            )
            .run(
              issue.id,
              issue.companyId,
              issue.projectId ?? "unassigned",
              issue.identifier ?? null,
              issue.title ?? "Untitled",
              issue.status ?? "todo",
              issue.assigneeUserId ?? null,
              JSON.stringify(taskContext),
              nowIso
            );
        });
      }
      return { ok: true, live: true, issue, taskContext };
    }
    if (!res.unreachable) {
      return { ok: false, status: res.status === 404 ? 404 : 502, error: "paperclip_issue_not_found" };
    }
    const cached = this.db.prepare("SELECT * FROM task_snapshots WHERE issue_id = ?").get(issueId);
    if (cached) {
      return {
        ok: true,
        live: false,
        issue: {
          id: cached.issue_id,
          companyId: cached.company_id,
          projectId: cached.project_id,
          identifier: cached.identifier,
          title: cached.title,
          status: cached.status,
          assigneeUserId: cached.assignee_user_id,
        },
        taskContext: JSON.parse(cached.task_context_json),
      };
    }
    return { ok: false, status: 503, error: "paperclip_unreachable" };
  }

  async registerSession({ body, ownerActorId, nowIso }) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { ok: false, status: 400, error: "invalid_request_body" };
    }
    const {
      issueId,
      principalId,
      role,
      toolId,
      toolType,
      agentId,
      threadId,
      deviceId,
      externalUrl,
      workdir,
      deliverableLocation,
      displayName,
    } = body;
    if (typeof issueId !== "string" || !issueId.trim()) {
      return { ok: false, status: 400, error: "issueId_required" };
    }
    if (typeof principalId !== "string" || !principalId.trim()) {
      return { ok: false, status: 400, error: "principalId_required" };
    }
    if (role !== "executor" && role !== "ai_reviewer") {
      return { ok: false, status: 400, error: "invalid_role" };
    }
    if (typeof toolId !== "string" || !toolId.trim() || typeof agentId !== "string" || !agentId.trim()) {
      return { ok: false, status: 400, error: "toolId_and_agentId_required" };
    }

    const urlCheck = sanitizeExternalUrl(externalUrl);
    if (!urlCheck.ok) {
      return { ok: false, status: 400, error: urlCheck.error };
    }

    const issueRes = await this.paperclip.getIssue(issueId.trim());
    if (!issueRes.ok || !issueRes.json?.id) {
      return {
        ok: false,
        status: issueRes.unreachable ? 503 : 404,
        error: issueRes.unreachable ? "paperclip_unreachable" : "paperclip_issue_not_found",
      };
    }

    const issue = issueRes.json;
    const companyId = issue.companyId;
    const projectId = issue.projectId ?? "unassigned";
    const taskContext = buildTaskContextSnapshot(issue, role, nowIso);
    const sessionId = `sess_${randomUUID()}`;
    const bindingId = `bind_${randomUUID()}`;
    const token = generateSessionToken();
    const tokenHash = hashToken(token);
    const sessionRef = `workhub://session/${sessionId}`;
    const cleanToolType = typeof toolType === "string" && toolType.trim() ? toolType.trim().slice(0, 120) : toolId.trim();
    const cleanThreadId = typeof threadId === "string" && threadId.trim() ? threadId.trim().slice(0, 200) : null;
    const cleanDeviceId = typeof deviceId === "string" && deviceId.trim() ? deviceId.trim().slice(0, 120) : null;
    const cleanDeliverable =
      typeof deliverableLocation === "string" && deliverableLocation.trim()
        ? deliverableLocation.trim().slice(0, 500)
        : null;
    const cleanWorkdir = typeof workdir === "string" && workdir.trim() ? workdir.trim().slice(0, 500) : null;
    const cleanDisplayName =
      typeof displayName === "string" && displayName.trim() ? displayName.trim().slice(0, 120) : principalId.trim();

    withImmediateTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO task_snapshots (issue_id, company_id, project_id, identifier, title, status, assignee_user_id, task_context_json, fetched_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(issue_id) DO UPDATE SET
             company_id = excluded.company_id,
             project_id = excluded.project_id,
             identifier = excluded.identifier,
             title = excluded.title,
             status = excluded.status,
             assignee_user_id = excluded.assignee_user_id,
             task_context_json = excluded.task_context_json,
             fetched_at = excluded.fetched_at`
        )
        .run(
          issue.id,
          companyId,
          projectId,
          issue.identifier ?? null,
          issue.title ?? "Untitled",
          issue.status ?? "todo",
          issue.assigneeUserId ?? null,
          JSON.stringify(taskContext),
          nowIso
        );

      this.db
        .prepare(
          `INSERT INTO task_role_bindings (id, company_id, project_id, issue_id, principal_id, role, display_name, tool_type, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          bindingId,
          companyId,
          projectId,
          issue.id,
          principalId.trim(),
          role,
          cleanDisplayName,
          cleanToolType,
          ownerActorId,
          nowIso
        );

      this.db
        .prepare(
          `INSERT INTO external_sessions (
             session_id, company_id, project_id, issue_id, principal_id, role, tool_id, tool_type, agent_id,
             thread_id, device_id, session_ref, sanitized_url, workdir, deliverable_location, status_source,
             token_hash, auth_state, created_by, created_at, task_context_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual_registration', ?, 'active', ?, ?, ?)`
        )
        .run(
          sessionId,
          companyId,
          projectId,
          issue.id,
          principalId.trim(),
          role,
          toolId.trim(),
          cleanToolType,
          agentId.trim(),
          cleanThreadId,
          cleanDeviceId,
          sessionRef,
          urlCheck.value,
          cleanWorkdir,
          cleanDeliverable,
          tokenHash,
          ownerActorId,
          nowIso,
          JSON.stringify(taskContext)
        );
    });

    return {
      ok: true,
      status: 201,
      data: {
        session: {
          sessionId,
          companyId,
          projectId,
          issueId: issue.id,
          issueIdentifier: issue.identifier ?? null,
          principalId: principalId.trim(),
          role,
          toolId: toolId.trim(),
          toolType: cleanToolType,
          agentId: agentId.trim(),
          threadId: cleanThreadId,
          deviceId: cleanDeviceId,
          sessionRef,
          sanitizedUrl: urlCheck.value,
          workdir: cleanWorkdir,
          deliverableLocation: cleanDeliverable,
          statusSource: "manual_registration",
          authState: "active",
          createdBy: ownerActorId,
          createdAt: nowIso,
          revokedAt: null,
        },
        token,
      },
    };
  }

  revokeSession({ sessionId, nowIso }) {
    const existing = this.db
      .prepare("SELECT session_id, revoked_at FROM external_sessions WHERE session_id = ?")
      .get(sessionId);
    if (!existing) {
      return { ok: false, status: 404, error: "session_not_found" };
    }
    const revokedAt = existing.revoked_at ?? nowIso;
    withImmediateTransaction(this.db, () => {
      this.db
        .prepare(
          "UPDATE external_sessions SET revoked_at = COALESCE(revoked_at, ?), auth_state = 'revoked', token_hash = NULL WHERE session_id = ?"
        )
        .run(revokedAt, sessionId);
    });
    return { ok: true, status: 200, data: { sessionId, revokedAt, authState: "revoked" } };
  }

  reauthorizeSession({ sessionId, ownerActorId, nowIso }) {
    const existing = this.db.prepare("SELECT * FROM external_sessions WHERE session_id = ?").get(sessionId);
    if (!existing) {
      return { ok: false, status: 404, error: "session_not_found" };
    }
    if (existing.auth_state === "revoked" || existing.revoked_at) {
      return { ok: false, status: 409, error: "session_revoked_cannot_reauthorize" };
    }

    const token = generateSessionToken();
    const tokenHash = hashToken(token);
    withImmediateTransaction(this.db, () => {
      this.db
        .prepare("UPDATE external_sessions SET token_hash = ?, auth_state = 'active' WHERE session_id = ?")
        .run(tokenHash, sessionId);
    });

    return {
      ok: true,
      status: 200,
      data: {
        session: {
          sessionId: existing.session_id,
          companyId: existing.company_id,
          projectId: existing.project_id,
          issueId: existing.issue_id,
          principalId: existing.principal_id,
          role: existing.role,
          toolId: existing.tool_id,
          agentId: existing.agent_id,
          authState: "active",
          reauthorizedBy: ownerActorId,
          reauthorizedAt: nowIso,
        },
        token,
      },
    };
  }

  authenticateExternalToken(bearerToken) {
    if (!bearerToken) return null;
    const hash = hashToken(bearerToken);
    return this.db.prepare("SELECT * FROM external_sessions WHERE token_hash = ?").get(hash) ?? null;
  }

  ingestExternalEvent({ sessionIdParam, bearerToken, body, nowIso }) {
    const session = this.authenticateExternalToken(bearerToken);
    if (!session) {
      // Check if the target session exists and is awaiting re-authorization or revoked
      const target = this.db
        .prepare("SELECT auth_state, revoked_at FROM external_sessions WHERE session_id = ?")
        .get(sessionIdParam);
      if (target && target.auth_state === "needs_reauthorization") {
        return { ok: false, status: 401, error: "session_needs_reauthorization" };
      }
      if (target && (target.auth_state === "revoked" || target.revoked_at)) {
        return { ok: false, status: 401, error: "session_revoked" };
      }
      return { ok: false, status: 401, error: "invalid_session_token" };
    }
    if (session.auth_state === "revoked" || session.revoked_at) {
      return { ok: false, status: 401, error: "session_revoked" };
    }
    if (session.auth_state === "needs_reauthorization") {
      return { ok: false, status: 401, error: "session_needs_reauthorization" };
    }
    if (session.session_id !== sessionIdParam) {
      return { ok: false, status: 403, error: "session_scope_mismatch" };
    }

    const validation = validateExternalIngest(body);
    if (!validation.ok) {
      return {
        ok: false,
        status: 400,
        error: "schema_validation_failed",
        details: validation.errors.map((e) => `${e.instancePath || "/"} ${e.message}`),
      };
    }

    if (session.role === "executor" && body.eventType === "ai.review.recorded") {
      return { ok: false, status: 403, error: "executor_cannot_submit_ai_review" };
    }
    if (session.role === "ai_reviewer" && body.eventType === "external.review.requested") {
      return { ok: false, status: 403, error: "ai_reviewer_cannot_request_human_review" };
    }

    const idempotencyHash = computeExternalIdempotencyHash({
      principalId: session.principal_id,
      sessionId: session.session_id,
      runId: body.runId,
      eventType: body.eventType,
      producerSeq: body.producerSeq ?? null,
      occurredAt: body.occurredAt,
      artifactMeta: body.artifactMetadata,
      payload: body.payload,
    });

    const taskContext = JSON.parse(session.task_context_json);
    let pendingAuditConflict = null;

    const txResult = withImmediateTransaction(this.db, () => {
      // ================================================================
      // PHASE A: ALL READ-ONLY VALIDATIONS FIRST (ZERO DB WRITES YET)
      // ================================================================
      const existingEvent = this.db
        .prepare("SELECT * FROM trace_events WHERE company_id = ? AND event_id = ?")
        .get(session.company_id, body.eventId);

      if (existingEvent) {
        const storedCanon = JSON.parse(existingEvent.canonical_json);
        const requestedArtId = body.artifactMetadata?.artifactVersionId ?? body.payload?.artifactVersionId;
        const explicitArtMismatch =
          body.eventType === "external.artifact.published" &&
          requestedArtId &&
          storedCanon.artifactVersion?.artifactVersionId !== requestedArtId;

        if (existingEvent.idempotency_hash === idempotencyHash && !explicitArtMismatch) {
          return {
            ok: true,
            status: 200,
            data: {
              idempotent: true,
              runProjectionApplied: Boolean(existingEvent.run_projection_applied),
              domainEffectApplied: Boolean(existingEvent.domain_effect_applied),
              projectionApplied: Boolean(existingEvent.projection_applied),
              event: storedCanon,
            },
          };
        }
        pendingAuditConflict = {
          companyId: session.company_id,
          eventId: body.eventId,
          sessionId: session.session_id,
          conflictKind: "event_id_conflict",
          detail: "Different canonical payload for same eventId",
        };
        return { ok: false, status: 409, error: "event_id_conflict" };
      }

      if (body.producerSeq !== undefined) {
        const seqConflict = this.db
          .prepare(
            "SELECT event_id FROM trace_events WHERE external_session_id = ? AND run_id = ? AND producer_seq = ?"
          )
          .get(session.session_id, body.runId, body.producerSeq);
        if (seqConflict) {
          pendingAuditConflict = {
            companyId: session.company_id,
            eventId: body.eventId,
            sessionId: session.session_id,
            conflictKind: "sequence_conflict",
            detail: `Duplicate producerSeq ${body.producerSeq} for run ${body.runId}`,
          };
          return { ok: false, status: 409, error: "sequence_conflict" };
        }
      }

      const existingRun = this.db.prepare("SELECT * FROM external_runs WHERE run_id = ?").get(body.runId);
      let runAction = null;
      let runProjectionApplied = 0;
      let domainEffectApplied = 0;

      if (body.eventType === "external.run.started") {
        if (existingRun) {
          return { ok: false, status: 409, error: "run_already_exists" };
        }
        if (body.producerSeq > this.maxProducerSeqJump) {
          return { ok: false, status: 400, error: "sequence_jump_too_large" };
        }
        let nextGaps = [];
        if (body.producerSeq > 1) {
          const gapRes = addGapRange([], 1, body.producerSeq - 1);
          if (!gapRes.ok) return gapRes;
          nextGaps = gapRes.ranges;
        }
        runProjectionApplied = 1;
        domainEffectApplied = 1;
        runAction = { kind: "insert", nextGaps };
      } else if (body.eventType !== "ai.review.recorded") {
        if (!existingRun) {
          return { ok: false, status: 404, error: "run_not_found" };
        }
        if (existingRun.session_id !== session.session_id) {
          return { ok: false, status: 403, error: "run_session_mismatch" };
        }
        if (existingRun.is_terminal === 1 && body.producerSeq > existingRun.highest_producer_seq) {
          return { ok: false, status: 409, error: "run_already_terminal" };
        }

        const currentGaps = parseGapRanges(existingRun.sequence_gaps_json);
        if (body.producerSeq < existingRun.highest_producer_seq) {
          const nextGaps = fillGapSeq(currentGaps, body.producerSeq);
          runProjectionApplied = 0;
          runAction = { kind: "fill_gap", nextGaps };
        } else {
          const jump = body.producerSeq - existingRun.highest_producer_seq;
          if (jump > this.maxProducerSeqJump) {
            return { ok: false, status: 400, error: "sequence_jump_too_large" };
          }
          const gapRes = addGapRange(
            currentGaps,
            existingRun.highest_producer_seq + 1,
            body.producerSeq - 1
          );
          if (!gapRes.ok) {
            return gapRes;
          }
          let nextRunState = existingRun.run_state;
          let nextTerminal = existingRun.is_terminal;
          if (body.eventType === "external.run.heartbeat" || body.eventType === "external.run.status_reported") {
            nextRunState = body.payload.runState;
            if (TERMINAL_RUN_STATES.has(nextRunState)) {
              nextTerminal = 1;
            }
            domainEffectApplied = 1;
          }
          runProjectionApplied = 1;
          runAction = {
            kind: "advance",
            nextGaps: gapRes.ranges,
            nextRunState,
            nextTerminal,
          };
        }
      } else if (existingRun && existingRun.session_id !== session.session_id) {
        return { ok: false, status: 403, error: "run_session_mismatch" };
      }

      // Artifact & Review pre-write checks (M3-1: validated BEFORE any write!)
      let artifactEnvelope = undefined;
      let normalizedPayload = structuredClone(body.payload);
      let artifactAction = null;

      if (body.eventType === "external.artifact.published") {
        if (!existingRun) {
          return { ok: false, status: 404, error: "run_not_found" };
        }
        const artId = body.artifactMetadata.artifactVersionId ?? `art_${randomUUID()}`;
        if (body.payload.artifactVersionId && body.payload.artifactVersionId !== artId) {
          return { ok: false, status: 400, error: "artifact_version_id_mismatch" };
        }
        const existingArt = this.db
          .prepare("SELECT artifact_version_id FROM artifact_versions WHERE artifact_version_id = ?")
          .get(artId);
        if (existingArt) {
          return { ok: false, status: 409, error: "artifact_version_already_exists" };
        }
        const digestBasis = body.artifactMetadata.sha256 ? "agent_reported" : "not_provided";
        normalizedPayload = { artifactVersionId: artId };
        artifactEnvelope = {
          artifactVersionId: artId,
          label: body.artifactMetadata.label,
          ...(body.artifactMetadata.sha256 ? { sha256: body.artifactMetadata.sha256 } : {}),
          digestBasis,
          ...(body.artifactMetadata.mediaType ? { mediaType: body.artifactMetadata.mediaType } : {}),
        };
        domainEffectApplied = 1;
        artifactAction = { kind: "insert", artId, digestBasis };
      } else if (body.eventType === "external.review.requested" || body.eventType === "ai.review.recorded") {
        const targetId = body.payload.artifactVersionId;
        const art = this.db.prepare("SELECT * FROM artifact_versions WHERE artifact_version_id = ?").get(targetId);
        if (!art) {
          return { ok: false, status: 404, error: "artifact_version_not_found" };
        }
        if (art.company_id !== session.company_id || art.issue_id !== session.issue_id) {
          return { ok: false, status: 403, error: "artifact_cross_issue_forbidden" };
        }
        if (body.eventType === "external.review.requested") {
          domainEffectApplied = art.human_review_state === "not_requested" ? 1 : 0;
          artifactAction = { kind: "request_review", targetId };
        } else {
          runProjectionApplied = 0;
          domainEffectApplied = 1;
          artifactAction = { kind: "ai_review", targetId, recommendation: body.payload.recommendation };
        }
        artifactEnvelope = {
          artifactVersionId: art.artifact_version_id,
          label: art.label,
          ...(art.sha256 ? { sha256: art.sha256 } : {}),
          digestBasis: art.digest_basis,
          ...(art.media_type ? { mediaType: art.media_type } : {}),
        };
      }

      const serverSeq = this.getNextServerSeq();
      const eventScope = body.eventType === "ai.review.recorded" ? "review" : "run";
      const principalType = session.role === "ai_reviewer" ? "ai_reviewer" : "external_agent";
      const projectionApplied = eventScope === "run" ? runProjectionApplied : domainEffectApplied;

      const canonicalEvent = {
        schemaVersion: "0.2.1",
        eventId: body.eventId,
        serverSeq,
        ...(body.producerSeq !== undefined ? { producerSeq: body.producerSeq } : {}),
        eventScope,
        eventType: body.eventType,
        occurredAt: body.occurredAt,
        recordedAt: nowIso,
        companyId: session.company_id,
        projectId: session.project_id,
        issueId: session.issue_id,
        externalSessionId: session.session_id,
        runId: body.runId,
        executionMode: "external",
        taskContext,
        source: {
          toolId: session.tool_id,
          agentId: session.agent_id,
          sessionRef: session.session_ref,
          sourceKind: "external",
          toolVersion:
            typeof body.sourceMetadata?.toolVersion === "string" && body.sourceMetadata.toolVersion.trim()
              ? body.sourceMetadata.toolVersion.trim()
              : "unknown",
          toolVersionBasis:
            typeof body.sourceMetadata?.toolVersion === "string" && body.sourceMetadata.toolVersion.trim()
              ? "agent_reported"
              : "unknown",
          modelId:
            typeof body.sourceMetadata?.modelId === "string" && body.sourceMetadata.modelId.trim()
              ? body.sourceMetadata.modelId.trim()
              : "unknown",
          modelVersion:
            typeof body.sourceMetadata?.modelVersion === "string" && body.sourceMetadata.modelVersion.trim()
              ? body.sourceMetadata.modelVersion.trim()
              : "unknown",
          modelVersionBasis:
            typeof body.sourceMetadata?.modelVersion === "string" && body.sourceMetadata.modelVersion.trim()
              ? "agent_reported"
              : "unknown",
        },
        actor: {
          principalId: session.principal_id,
          principalType,
          assignedRole: session.role,
        },
        ...(artifactEnvelope ? { artifactVersion: artifactEnvelope } : {}),
        payload: normalizedPayload,
      };

      const canonicalCheck = validateCanonicalTrace(canonicalEvent);
      if (!canonicalCheck.ok) {
        return {
          ok: false,
          status: 400,
          error: "canonical_trace_validation_failed",
          details: canonicalCheck.errors.map((e) => `${e.instancePath || "/"} ${e.message}`),
        };
      }

      // ================================================================
      // PHASE B: ATOMIC WRITES (ONLY REACHED AFTER ALL CHECKS PASSED)
      // ================================================================
      if (runAction?.kind === "insert") {
        this.db
          .prepare(
            `INSERT INTO external_runs (
               run_id, session_id, company_id, project_id, issue_id, principal_id, role,
               run_state, highest_producer_seq, sequence_gaps_json, is_terminal,
               last_reported_at, last_occurred_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, 0, ?, ?, ?, ?)`
          )
          .run(
            body.runId,
            session.session_id,
            session.company_id,
            session.project_id,
            session.issue_id,
            session.principal_id,
            session.role,
            body.producerSeq,
            JSON.stringify(runAction.nextGaps),
            nowIso,
            body.occurredAt,
            nowIso,
            nowIso
          );
      } else if (runAction?.kind === "fill_gap") {
        this.db
          .prepare("UPDATE external_runs SET sequence_gaps_json = ?, updated_at = ? WHERE run_id = ?")
          .run(JSON.stringify(runAction.nextGaps), nowIso, body.runId);
      } else if (runAction?.kind === "advance") {
        this.db
          .prepare(
            `UPDATE external_runs
             SET run_state = ?, highest_producer_seq = ?, sequence_gaps_json = ?, is_terminal = ?,
                 last_reported_at = ?, last_occurred_at = ?, updated_at = ?
             WHERE run_id = ?`
          )
          .run(
            runAction.nextRunState,
            body.producerSeq,
            JSON.stringify(runAction.nextGaps),
            runAction.nextTerminal,
            nowIso,
            body.occurredAt,
            nowIso,
            body.runId
          );
      }

      if (artifactAction?.kind === "insert") {
        this.db
          .prepare(
            `INSERT INTO artifact_versions (
               artifact_version_id, company_id, project_id, issue_id, session_id, run_id,
               label, sha256, digest_basis, media_type, published_by, published_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            artifactAction.artId,
            session.company_id,
            session.project_id,
            session.issue_id,
            session.session_id,
            body.runId,
            body.artifactMetadata.label,
            body.artifactMetadata.sha256 ?? null,
            artifactAction.digestBasis,
            body.artifactMetadata.mediaType ?? null,
            session.principal_id,
            nowIso
          );
      } else if (artifactAction?.kind === "request_review") {
        this.db
          .prepare(
            `UPDATE artifact_versions
             SET human_review_state = CASE WHEN human_review_state = 'not_requested' THEN 'requested' ELSE human_review_state END
             WHERE artifact_version_id = ?`
          )
          .run(artifactAction.targetId);
      } else if (artifactAction?.kind === "ai_review") {
        this.db
          .prepare("UPDATE artifact_versions SET ai_review_state = 'reviewed', latest_ai_recommendation = ? WHERE artifact_version_id = ?")
          .run(artifactAction.recommendation, artifactAction.targetId);
      }

      this.db
        .prepare(
          `INSERT INTO trace_events (
             server_seq, original_server_seq, company_id, issue_id, event_id, idempotency_hash,
             event_scope, event_type, external_session_id, run_id, producer_seq, occurred_at,
             recorded_at, projection_applied, run_projection_applied, domain_effect_applied, canonical_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          serverSeq,
          serverSeq,
          session.company_id,
          session.issue_id,
          body.eventId,
          idempotencyHash,
          eventScope,
          body.eventType,
          session.session_id,
          body.runId,
          body.producerSeq ?? null,
          body.occurredAt,
          nowIso,
          projectionApplied,
          runProjectionApplied,
          domainEffectApplied,
          JSON.stringify(canonicalEvent)
        );

      this.db
        .prepare("UPDATE external_sessions SET status_source = 'agent_reported' WHERE session_id = ?")
        .run(session.session_id);

      return {
        ok: true,
        status: 200,
        data: {
          idempotent: false,
          runProjectionApplied: Boolean(runProjectionApplied),
          domainEffectApplied: Boolean(domainEffectApplied),
          projectionApplied: Boolean(projectionApplied),
          event: canonicalEvent,
        },
      };
    });

    if (pendingAuditConflict) {
      this.recordAuditConflict({ ...pendingAuditConflict, nowIso });
    }
    return txResult;
  }

  async recordHumanTaskEvent({ issueId, ownerActorId, body, nowIso }) {
    const validation = validateHumanIngest(body);
    if (!validation.ok) {
      return {
        ok: false,
        status: 400,
        error: "schema_validation_failed",
        details: validation.errors.map((e) => `${e.instancePath || "/"} ${e.message}`),
      };
    }

    const snap = await this.resolveIssueSnapshot(issueId, "human_owner", nowIso);
    if (!snap.ok) {
      return { ok: false, status: snap.status, error: snap.error };
    }

    const companyId = snap.issue.companyId;
    const projectId = snap.issue.projectId ?? "unassigned";
    const idempotencyHash = computeHumanTaskIdempotencyHash({
      principalId: ownerActorId,
      issueId,
      eventType: body.eventType,
      occurredAt: body.occurredAt,
      externalSessionId: body.externalSessionId ?? null,
      payload: body.payload,
    });

    let pendingConflict = null;
    const txResult = withImmediateTransaction(this.db, () => {
      const existing = this.db
        .prepare("SELECT * FROM trace_events WHERE company_id = ? AND event_id = ?")
        .get(companyId, body.eventId);
      if (existing) {
        if (existing.idempotency_hash === idempotencyHash) {
          return {
            ok: true,
            status: 200,
            data: { idempotent: true, event: JSON.parse(existing.canonical_json) },
          };
        }
        pendingConflict = {
          companyId,
          eventId: body.eventId,
          sessionId: null,
          conflictKind: "event_id_conflict",
          detail: "Different human task event payload for same eventId",
        };
        return { ok: false, status: 409, error: "event_id_conflict" };
      }

      const serverSeq = this.getNextServerSeq();
      const eventScope = body.eventType === "human.feedback.recorded" ? "feedback" : "task";

      const canonicalEvent = {
        schemaVersion: "0.2.1",
        eventId: body.eventId,
        serverSeq,
        eventScope,
        eventType: body.eventType,
        occurredAt: body.occurredAt,
        recordedAt: nowIso,
        companyId,
        projectId,
        issueId,
        ...(body.externalSessionId ? { externalSessionId: body.externalSessionId } : {}),
        executionMode: "human_manual",
        taskContext: snap.taskContext,
        source: {
          toolId: "paperclip-board",
          agentId: ownerActorId,
          sessionRef: `owner://${ownerActorId}`,
          sourceKind: "human_board",
          toolVersion: "0.3.1",
          toolVersionBasis: "server_observed",
          modelId: "none",
          modelVersion: "none",
          modelVersionBasis: "unknown",
        },
        actor: {
          principalId: ownerActorId,
          principalType: "human",
          assignedRole: "human_owner",
        },
        payload: body.payload,
      };

      const check = validateCanonicalTrace(canonicalEvent);
      if (!check.ok) {
        return {
          ok: false,
          status: 400,
          error: "canonical_trace_validation_failed",
          details: check.errors.map((e) => `${e.instancePath || "/"} ${e.message}`),
        };
      }

      if (body.eventType === "human.task.participant_linked") {
        this.db
          .prepare(
            `INSERT INTO task_role_bindings (id, company_id, project_id, issue_id, principal_id, role, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            `bind_${randomUUID()}`,
            companyId,
            projectId,
            issueId,
            body.payload.participantId,
            body.payload.role,
            ownerActorId,
            nowIso
          );
      }

      this.db
        .prepare(
          `INSERT INTO trace_events (
             server_seq, original_server_seq, company_id, issue_id, event_id, idempotency_hash,
             event_scope, event_type, external_session_id, run_id, producer_seq, occurred_at,
             recorded_at, projection_applied, run_projection_applied, domain_effect_applied, canonical_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, 1, 0, 1, ?)`
        )
        .run(
          serverSeq,
          serverSeq,
          companyId,
          issueId,
          body.eventId,
          idempotencyHash,
          eventScope,
          body.eventType,
          body.externalSessionId ?? null,
          body.occurredAt,
          nowIso,
          JSON.stringify(canonicalEvent)
        );

      return { ok: true, status: 201, data: { idempotent: false, event: canonicalEvent } };
    });

    if (pendingConflict) {
      this.recordAuditConflict({ ...pendingConflict, nowIso });
    }
    return txResult;
  }

  recordHumanDecision({ kind, versionId, ownerActorId, body, nowIso }) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { ok: false, status: 400, error: "invalid_request_body" };
    }
    const { eventId, occurredAt, decision, comment, explicitConfirmation } = body;
    if (typeof eventId !== "string" || !eventId.trim()) {
      return { ok: false, status: 400, error: "eventId_required" };
    }
    if (typeof occurredAt !== "string" || !occurredAt.trim()) {
      return { ok: false, status: 400, error: "occurredAt_required" };
    }
    if (kind === "review" && decision !== "accepted" && decision !== "changes_requested") {
      return { ok: false, status: 400, error: "invalid_review_decision" };
    }
    if (kind === "approval") {
      if (explicitConfirmation !== true) {
        return { ok: false, status: 400, error: "explicit_confirmation_required" };
      }
      if (decision !== "approved" && decision !== "rejected") {
        return { ok: false, status: 400, error: "invalid_approval_decision" };
      }
    }

    let pendingConflict = null;
    const txResult = withImmediateTransaction(this.db, () => {
      const art = this.db.prepare("SELECT * FROM artifact_versions WHERE artifact_version_id = ?").get(versionId);
      if (!art) {
        return { ok: false, status: 404, error: "artifact_version_not_found" };
      }

      const eventScope = kind === "review" ? "review" : "approval";
      const eventType = kind === "review" ? "human.review.recorded" : "human.approval.recorded";
      const idempotencyHash = computeHumanDecisionIdempotencyHash({
        principalId: ownerActorId,
        issueId: art.issue_id,
        eventType,
        occurredAt,
        artifactVersionId: versionId,
        decision,
        comment: comment ?? null,
      });

      const existing = this.db
        .prepare("SELECT * FROM trace_events WHERE company_id = ? AND event_id = ?")
        .get(art.company_id, eventId);
      if (existing) {
        if (existing.idempotency_hash === idempotencyHash) {
          return { ok: true, status: 200, data: { idempotent: true, event: JSON.parse(existing.canonical_json) } };
        }
        pendingConflict = {
          companyId: art.company_id,
          eventId,
          sessionId: null,
          conflictKind: "event_id_conflict",
          detail: "Different human decision payload for same eventId",
        };
        return { ok: false, status: 409, error: "event_id_conflict" };
      }

      const snapRow = this.db.prepare("SELECT task_context_json FROM task_snapshots WHERE issue_id = ?").get(art.issue_id);
      const artWithCtx = { ...art, _taskContext: snapRow ? JSON.parse(snapRow.task_context_json) : null };
      const serverSeq = this.getNextServerSeq();
      const canonicalEvent = buildCanonicalHumanDecisionEvent({
        art: artWithCtx,
        ownerActorId,
        eventId,
        kind,
        decision,
        comment,
        occurredAt,
        nowIso,
        serverSeq,
      });

      const check = validateCanonicalTrace(canonicalEvent);
      if (!check.ok) {
        return {
          ok: false,
          status: 400,
          error: "schema_validation_failed",
          details: check.errors.map((e) => `${e.instancePath || "/"} ${e.message}`),
        };
      }

      if (kind === "review") {
        this.db
          .prepare("UPDATE artifact_versions SET human_review_state = ?, latest_human_decision = ? WHERE artifact_version_id = ?")
          .run(decision, decision, versionId);
      } else {
        this.db
          .prepare("UPDATE artifact_versions SET approval_state = ?, latest_approval_decision = ? WHERE artifact_version_id = ?")
          .run(decision, decision, versionId);
      }

      this.db
        .prepare(
          `INSERT INTO trace_events (
             server_seq, original_server_seq, company_id, issue_id, event_id, idempotency_hash,
             event_scope, event_type, external_session_id, run_id, producer_seq, occurred_at,
             recorded_at, projection_applied, run_projection_applied, domain_effect_applied, canonical_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, 1, 0, 1, ?)`
        )
        .run(
          serverSeq,
          serverSeq,
          art.company_id,
          art.issue_id,
          eventId,
          idempotencyHash,
          eventScope,
          eventType,
          occurredAt,
          nowIso,
          JSON.stringify(canonicalEvent)
        );

      return { ok: true, status: 201, data: { idempotent: false, event: canonicalEvent } };
    });

    if (pendingConflict) {
      this.recordAuditConflict({ ...pendingConflict, nowIso });
    }
    return txResult;
  }

  // RC-02: Explicit combined Human Review Accepted + Human Approval Approved in a single atomic transaction.
  recordHumanReviewAndApprove({ versionId, ownerActorId, body, nowIso }) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { ok: false, status: 400, error: "invalid_request_body" };
    }
    const { reviewEventId, approvalEventId, occurredAt, reviewComment, approvalComment, comment, explicitConfirmation } = body;
    if (explicitConfirmation !== true) {
      return { ok: false, status: 400, error: "explicit_confirmation_required" };
    }
    if (typeof reviewEventId !== "string" || !reviewEventId.trim() || typeof approvalEventId !== "string" || !approvalEventId.trim()) {
      return { ok: false, status: 400, error: "reviewEventId_and_approvalEventId_required" };
    }
    if (reviewEventId === approvalEventId) {
      return { ok: false, status: 400, error: "distinct_event_ids_required" };
    }
    if (typeof occurredAt !== "string" || !occurredAt.trim()) {
      return { ok: false, status: 400, error: "occurredAt_required" };
    }
    const revComment = typeof reviewComment === "string" ? reviewComment : comment;
    const appComment = typeof approvalComment === "string" ? approvalComment : comment;

    let pendingConflict = null;
    const txResult = withImmediateTransaction(this.db, () => {
      const art = this.db.prepare("SELECT * FROM artifact_versions WHERE artifact_version_id = ?").get(versionId);
      if (!art) {
        return { ok: false, status: 404, error: "artifact_version_not_found" };
      }

      const revHash = computeHumanDecisionIdempotencyHash({
        principalId: ownerActorId,
        issueId: art.issue_id,
        eventType: "human.review.recorded",
        occurredAt,
        artifactVersionId: versionId,
        decision: "accepted",
        comment: revComment ?? null,
      });
      const appHash = computeHumanDecisionIdempotencyHash({
        principalId: ownerActorId,
        issueId: art.issue_id,
        eventType: "human.approval.recorded",
        occurredAt,
        artifactVersionId: versionId,
        decision: "approved",
        comment: appComment ?? null,
      });

      const existingRev = this.db.prepare("SELECT * FROM trace_events WHERE company_id = ? AND event_id = ?").get(art.company_id, reviewEventId);
      const existingApp = this.db.prepare("SELECT * FROM trace_events WHERE company_id = ? AND event_id = ?").get(art.company_id, approvalEventId);

      if (existingRev && existingRev.idempotency_hash !== revHash) {
        pendingConflict = { companyId: art.company_id, eventId: reviewEventId, sessionId: null, conflictKind: "event_id_conflict", detail: "Different review payload for same reviewEventId" };
        return { ok: false, status: 409, error: "event_id_conflict" };
      }
      if (existingApp && existingApp.idempotency_hash !== appHash) {
        pendingConflict = { companyId: art.company_id, eventId: approvalEventId, sessionId: null, conflictKind: "event_id_conflict", detail: "Different approval payload for same approvalEventId" };
        return { ok: false, status: 409, error: "event_id_conflict" };
      }
      if (existingRev && existingApp) {
        return {
          ok: true,
          status: 200,
          data: {
            idempotent: true,
            reviewEvent: JSON.parse(existingRev.canonical_json),
            approvalEvent: JSON.parse(existingApp.canonical_json),
          },
        };
      }
      if (existingRev || existingApp) {
        return { ok: false, status: 409, error: "partial_combined_event_id_conflict" };
      }

      const snapRow = this.db.prepare("SELECT task_context_json FROM task_snapshots WHERE issue_id = ?").get(art.issue_id);
      const artWithCtx = { ...art, _taskContext: snapRow ? JSON.parse(snapRow.task_context_json) : null };
      const baseSeq = this.getNextServerSeq();
      const reviewEvent = buildCanonicalHumanDecisionEvent({
        art: artWithCtx,
        ownerActorId,
        eventId: reviewEventId,
        kind: "review",
        decision: "accepted",
        comment: revComment,
        occurredAt,
        nowIso,
        serverSeq: baseSeq,
      });
      const approvalEvent = buildCanonicalHumanDecisionEvent({
        art: artWithCtx,
        ownerActorId,
        eventId: approvalEventId,
        kind: "approval",
        decision: "approved",
        comment: appComment,
        occurredAt,
        nowIso,
        serverSeq: baseSeq + 1,
      });

      const revCheck = validateCanonicalTrace(reviewEvent);
      if (!revCheck.ok) {
        return { ok: false, status: 400, error: "schema_validation_failed", details: revCheck.errors.map((e) => `${e.instancePath || "/"} ${e.message}`) };
      }
      const appCheck = validateCanonicalTrace(approvalEvent);
      if (!appCheck.ok) {
        return { ok: false, status: 400, error: "schema_validation_failed", details: appCheck.errors.map((e) => `${e.instancePath || "/"} ${e.message}`) };
      }

      this.db
        .prepare("UPDATE artifact_versions SET human_review_state = 'accepted', latest_human_decision = 'accepted', approval_state = 'approved', latest_approval_decision = 'approved' WHERE artifact_version_id = ?")
        .run(versionId);

      const insertStmt = this.db.prepare(
        `INSERT INTO trace_events (
           server_seq, original_server_seq, company_id, issue_id, event_id, idempotency_hash,
           event_scope, event_type, external_session_id, run_id, producer_seq, occurred_at,
           recorded_at, projection_applied, run_projection_applied, domain_effect_applied, canonical_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, 1, 0, 1, ?)`
      );
      insertStmt.run(baseSeq, baseSeq, art.company_id, art.issue_id, reviewEventId, revHash, "review", "human.review.recorded", occurredAt, nowIso, JSON.stringify(reviewEvent));
      insertStmt.run(baseSeq + 1, baseSeq + 1, art.company_id, art.issue_id, approvalEventId, appHash, "approval", "human.approval.recorded", occurredAt, nowIso, JSON.stringify(approvalEvent));

      return { ok: true, status: 201, data: { idempotent: false, reviewEvent, approvalEvent } };
    });

    if (pendingConflict) {
      this.recordAuditConflict({ ...pendingConflict, nowIso });
    }
    return txResult;
  }

  async getIssueExternalRuns({ issueId, nowMs, nowIso }) {
    const snap = await this.resolveIssueSnapshot(issueId, "human_owner", nowIso, { persistCache: "none" });
    const taskMeta = this.db.prepare("SELECT * FROM task_workhub_meta WHERE issue_id = ?").get(issueId) ?? null;
    const sessions = this.db
      .prepare("SELECT * FROM external_sessions WHERE issue_id = ? ORDER BY created_at ASC")
      .all(issueId)
      .map((s) => ({
        sessionId: s.session_id,
        companyId: s.company_id,
        projectId: s.project_id,
        issueId: s.issue_id,
        principalId: s.principal_id,
        role: s.role,
        toolId: s.tool_id,
        toolType: s.tool_type ?? s.tool_id,
        agentId: s.agent_id,
        threadId: s.thread_id ?? null,
        deviceId: s.device_id ?? null,
        sessionRef: s.session_ref,
        sanitizedUrl: s.sanitized_url,
        workdir: s.workdir,
        deliverableLocation: s.deliverable_location ?? null,
        statusSource: s.status_source ?? "manual_registration",
        authState: s.auth_state,
        createdBy: s.created_by,
        createdAt: s.created_at,
        revokedAt: s.revoked_at,
      }));

    const runs = this.db
      .prepare("SELECT * FROM external_runs WHERE issue_id = ? ORDER BY created_at ASC")
      .all(issueId)
      .map((r) => ({
        runId: r.run_id,
        sessionId: r.session_id,
        principalId: r.principal_id,
        role: r.role,
        storedRunState: r.run_state,
        effectiveRunState: computeEffectiveRunState(r, nowMs, this.staleTtlMs),
        isTerminal: Boolean(r.is_terminal),
        highestProducerSeq: r.highest_producer_seq,
        sequenceGaps: parseGapRanges(r.sequence_gaps_json),
        lastReportedAt: r.last_reported_at,
        lastOccurredAt: r.last_occurred_at,
      }));

    const artifactVersions = this.db
      .prepare("SELECT * FROM artifact_versions WHERE issue_id = ? ORDER BY published_at ASC")
      .all(issueId)
      .map((a) => ({
        artifactVersionId: a.artifact_version_id,
        runId: a.run_id,
        sessionId: a.session_id,
        label: a.label,
        sha256: a.sha256,
        digestBasis: a.digest_basis,
        mediaType: a.media_type,
        publishedBy: a.published_by,
        publishedAt: a.published_at,
        aiReviewState: a.ai_review_state,
        latestAiRecommendation: a.latest_ai_recommendation,
        humanReviewState: a.human_review_state,
        latestHumanDecision: a.latest_human_decision,
        approvalState: a.approval_state,
        latestApprovalDecision: a.latest_approval_decision,
      }));

    const events = this.db
      .prepare(
        `SELECT server_seq, original_server_seq, projection_applied, run_projection_applied, domain_effect_applied, canonical_json
         FROM trace_events WHERE issue_id = ? ORDER BY server_seq ASC`
      )
      .all(issueId)
      .map((row) => {
        const parsed = JSON.parse(row.canonical_json);
        return {
          ...parsed,
          localServerSeq: row.server_seq,
          originalServerSeq: row.original_server_seq ?? parsed.serverSeq,
          projectionApplied: Boolean(row.projection_applied),
          runProjectionApplied: Boolean(row.run_projection_applied),
          domainEffectApplied: Boolean(row.domain_effect_applied),
        };
      });

    const conflicts = this.db
      .prepare(
        `SELECT c.* FROM audit_conflicts c
         LEFT JOIN external_sessions s ON s.session_id = c.session_id
         WHERE s.issue_id = ? OR c.session_id IS NULL
         ORDER BY c.id ASC`
      )
      .all(issueId);

    const roleBindings = this.db
      .prepare("SELECT * FROM task_role_bindings WHERE issue_id = ? ORDER BY created_at ASC")
      .all(issueId);

    const latestHandoffRow = this.db
      .prepare(
        "SELECT canonical_json FROM trace_events WHERE issue_id = ? AND event_type = 'human.task.handoff_recorded' ORDER BY server_seq DESC LIMIT 1"
      )
      .get(issueId);
    const latestHandoff = parseLatestHandoff(latestHandoffRow?.canonical_json);
    const latestRun = runs[runs.length - 1] ?? null;
    const activeSess = sessions.find((s) => s.authState === "active") ?? sessions[0] ?? null;
    const paperclipAssignee = snap.ok ? (snap.issue.assigneeUserId ?? null) : null;
    const currentRunner = latestRun
      ? `${latestRun.principalId} (${latestRun.role})`
      : activeSess
        ? `${activeSess.toolId}/${activeSess.principalId} (${activeSess.role})`
        : null;
    const nextResponsible = latestHandoff?.toParticipant ?? currentRunner ?? paperclipAssignee ?? "Unassigned";

    return {
      ok: true,
      status: 200,
      data: {
        issueId,
        paperclipStatus: snap.ok ? (snap.live ? "reachable" : "unreachable_cached") : "unreachable",
        paperclipIssue: snap.ok
          ? {
              id: snap.issue.id,
              companyId: snap.issue.companyId,
              projectId: snap.issue.projectId ?? null,
              identifier: snap.issue.identifier ?? null,
              title: snap.issue.title,
              taskState: snap.issue.status,
              assigneeUserId: snap.issue.assigneeUserId ?? null,
            }
          : null,
        paperclipAssignee,
        currentRunner,
        latestHandoff,
        nextResponsible,
        staleTtlSeconds: Math.round(this.staleTtlMs / 1000),
        taskMeta: taskMeta
          ? {
              category: taskMeta.category,
              stageLabel: taskMeta.stage_label,
              nextAction: taskMeta.next_action,
              updatedBy: taskMeta.updated_by,
              updatedAt: taskMeta.updated_at,
            }
          : null,
        roleBindings,
        sessions,
        runs,
        artifactVersions,
        events,
        conflicts,
      },
    };
  }

  async linkParticipant({ issueId, ownerActorId, body, nowIso }) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { ok: false, status: 400, error: "invalid_request_body" };
    }
    const { principalId, role, displayName, toolType, note } = body;
    const allowedRoles = ["planner", "executor", "reviewer", "ai_reviewer", "observer", "human_owner"];
    if (typeof principalId !== "string" || !principalId.trim()) {
      return { ok: false, status: 400, error: "principalId_required" };
    }
    if (!allowedRoles.includes(role)) {
      return { ok: false, status: 400, error: "invalid_participant_role" };
    }
    const snap = await this.resolveIssueSnapshot(issueId, "human_owner", nowIso);
    if (!snap.ok) {
      return { ok: false, status: snap.status, error: snap.error };
    }
    const bindingId = `bind_${randomUUID()}`;
    withImmediateTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO task_role_bindings (id, company_id, project_id, issue_id, principal_id, role, display_name, tool_type, note, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          bindingId,
          snap.issue.companyId,
          snap.issue.projectId ?? "unassigned",
          snap.issue.id,
          principalId.trim(),
          role,
          typeof displayName === "string" && displayName.trim() ? displayName.trim().slice(0, 120) : principalId.trim(),
          typeof toolType === "string" && toolType.trim() ? toolType.trim().slice(0, 120) : null,
          typeof note === "string" && note.trim() ? note.trim().slice(0, 400) : null,
          ownerActorId,
          nowIso
        );
    });
    const row = this.db.prepare("SELECT * FROM task_role_bindings WHERE id = ?").get(bindingId);
    return { ok: true, status: 201, data: { participant: row } };
  }

  revokeParticipant({ bindingId, nowIso }) {
    const existing = this.db.prepare("SELECT * FROM task_role_bindings WHERE id = ?").get(bindingId);
    if (!existing) {
      return { ok: false, status: 404, error: "participant_not_found" };
    }
    withImmediateTransaction(this.db, () => {
      this.db
        .prepare("UPDATE task_role_bindings SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?")
        .run(nowIso, bindingId);
    });
    return { ok: true, status: 200, data: { bindingId, revokedAt: existing.revoked_at ?? nowIso } };
  }

  async updateTaskMeta({ issueId, ownerActorId, body, nowIso }) {
    const snap = await this.resolveIssueSnapshot(issueId, "human_owner", nowIso);
    if (!snap.ok) {
      return { ok: false, status: snap.status, error: snap.error };
    }
    const existing = this.db.prepare("SELECT * FROM task_workhub_meta WHERE issue_id = ?").get(issueId);
    const category =
      typeof body?.category === "string" && body.category.trim()
        ? body.category.trim().slice(0, 60)
        : existing?.category ?? "general";
    const stageLabel =
      body?.stageLabel !== undefined
        ? (typeof body.stageLabel === "string" && body.stageLabel.trim() ? body.stageLabel.trim().slice(0, 120) : null)
        : existing?.stage_label ?? null;
    const nextAction =
      body?.nextAction !== undefined
        ? (typeof body.nextAction === "string" && body.nextAction.trim() ? body.nextAction.trim().slice(0, 500) : null)
        : existing?.next_action ?? null;

    withImmediateTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO task_workhub_meta (issue_id, company_id, category, stage_label, next_action, updated_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(issue_id) DO UPDATE SET
             company_id = excluded.company_id,
             category = excluded.category,
             stage_label = excluded.stage_label,
             next_action = excluded.next_action,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at`
        )
        .run(snap.issue.id, snap.issue.companyId, category, stageLabel, nextAction, ownerActorId, nowIso);
    });
    return {
      ok: true,
      status: 200,
      data: {
        issueId: snap.issue.id,
        companyId: snap.issue.companyId,
        category,
        stageLabel,
        nextAction,
        updatedBy: ownerActorId,
        updatedAt: nowIso,
      },
    };
  }

  getAgentsInventory({ nowMs }) {
    const sessions = this.db
      .prepare(
        `SELECT s.*, t.identifier, t.title AS issue_title, t.status AS task_state
         FROM external_sessions s
         LEFT JOIN task_snapshots t ON t.issue_id = s.issue_id
         ORDER BY s.created_at DESC`
      )
      .all();
    const runs = this.db.prepare("SELECT * FROM external_runs ORDER BY updated_at DESC").all();
    const latestRunBySess = new Map();
    for (const r of runs) {
      if (!latestRunBySess.has(r.session_id)) {
        latestRunBySess.set(r.session_id, r);
      }
    }
    const items = sessions.map((s) => {
      const r = latestRunBySess.get(s.session_id) ?? null;
      return {
        sessionId: s.session_id,
        companyId: s.company_id,
        projectId: s.project_id,
        issueId: s.issue_id,
        issueIdentifier: s.identifier ?? null,
        issueTitle: s.issue_title ?? null,
        taskState: s.task_state ?? null,
        principalId: s.principal_id,
        role: s.role,
        toolId: s.tool_id,
        toolType: s.tool_type ?? s.tool_id,
        agentId: s.agent_id,
        threadId: s.thread_id ?? null,
        deviceId: s.device_id ?? null,
        sessionRef: s.session_ref,
        sanitizedUrl: s.sanitized_url,
        workdir: s.workdir,
        deliverableLocation: s.deliverable_location ?? null,
        statusSource: s.status_source ?? "manual_registration",
        authState: s.auth_state,
        createdAt: s.created_at,
        revokedAt: s.revoked_at,
        latestRun: r
          ? {
              runId: r.run_id,
              storedRunState: r.run_state,
              effectiveRunState: computeEffectiveRunState(r, nowMs, this.staleTtlMs),
              isTerminal: Boolean(r.is_terminal),
              highestProducerSeq: r.highest_producer_seq,
              lastReportedAt: r.last_reported_at,
            }
          : null,
      };
    });
    return { agents: items };
  }

  getTimeline({ issueId, limit = 100 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const rows = issueId
      ? this.db
          .prepare(
            `SELECT e.server_seq, e.original_server_seq, e.projection_applied, e.run_projection_applied, e.domain_effect_applied, e.canonical_json,
                    t.identifier, t.title AS issue_title
             FROM trace_events e
             LEFT JOIN task_snapshots t ON t.issue_id = e.issue_id
             WHERE e.issue_id = ?
             ORDER BY e.server_seq DESC LIMIT ?`
          )
          .all(issueId, safeLimit)
      : this.db
          .prepare(
            `SELECT e.server_seq, e.original_server_seq, e.projection_applied, e.run_projection_applied, e.domain_effect_applied, e.canonical_json,
                    t.identifier, t.title AS issue_title
             FROM trace_events e
             LEFT JOIN task_snapshots t ON t.issue_id = e.issue_id
             ORDER BY e.server_seq DESC LIMIT ?`
          )
          .all(safeLimit);

    return {
      events: rows.map((row) => {
        const evt = JSON.parse(row.canonical_json);
        return {
          ...evt,
          localServerSeq: row.server_seq,
          originalServerSeq: row.original_server_seq ?? evt.serverSeq,
          issueIdentifier: row.identifier ?? null,
          issueTitle: row.issue_title ?? null,
          projectionApplied: Boolean(row.projection_applied),
          runProjectionApplied: Boolean(row.run_projection_applied),
          domainEffectApplied: Boolean(row.domain_effect_applied),
        };
      }),
    };
  }

  async getWorkbench({ nowMs, nowIso }) {
    const companiesRes = await this.paperclip.listCompanies();
    const paperclipReachable = Boolean(companiesRes.ok);
    const companies = paperclipReachable && Array.isArray(companiesRes.json) ? companiesRes.json : [];
    const projects = [];
    const rawIssues = [];

    if (paperclipReachable) {
      for (const c of companies) {
        const [projRes, issRes] = await Promise.all([
          this.paperclip.listCompanyProjects(c.id),
          this.paperclip.listCompanyIssues(c.id),
        ]);
        if (projRes.ok && Array.isArray(projRes.json)) {
          for (const p of projRes.json) {
            projects.push({ ...p, companyName: c.name });
          }
        }
        if (issRes.ok && Array.isArray(issRes.json)) {
          for (const iss of issRes.json) {
            rawIssues.push({ ...iss, companyName: c.name });
          }
        }
      }
    } else {
      const cached = this.db.prepare("SELECT * FROM task_snapshots ORDER BY fetched_at DESC").all();
      for (const t of cached) {
        rawIssues.push({
          id: t.issue_id,
          companyId: t.company_id,
          projectId: t.project_id,
          identifier: t.identifier,
          title: t.title,
          status: t.status,
          assigneeUserId: t.assignee_user_id,
        });
      }
    }

    const projectNameById = new Map(projects.map((p) => [p.id, p.name]));
    const metaRows = this.db.prepare("SELECT * FROM task_workhub_meta").all();
    const metaByIssue = new Map(metaRows.map((m) => [m.issue_id, m]));
    const bindings = this.db
      .prepare("SELECT * FROM task_role_bindings WHERE revoked_at IS NULL ORDER BY created_at ASC")
      .all();
    const sessions = this.db.prepare("SELECT * FROM external_sessions ORDER BY created_at DESC").all();
    const runs = this.db.prepare("SELECT * FROM external_runs ORDER BY updated_at DESC").all();
    const artifacts = this.db.prepare("SELECT * FROM artifact_versions ORDER BY published_at DESC").all();
    const humanEvents = this.db
      .prepare(
        "SELECT issue_id, event_type, occurred_at, canonical_json FROM trace_events WHERE event_scope IN ('task', 'feedback') ORDER BY server_seq DESC"
      )
      .all();

    const handoffRows = this.db
      .prepare(
        "SELECT issue_id, canonical_json FROM trace_events WHERE event_type = 'human.task.handoff_recorded' ORDER BY server_seq DESC"
      )
      .all();
    const latestHandoffByIssue = new Map();
    for (const row of handoffRows) {
      if (!latestHandoffByIssue.has(row.issue_id)) {
        const parsedH = parseLatestHandoff(row.canonical_json);
        if (parsedH) latestHandoffByIssue.set(row.issue_id, parsedH);
      }
    }

    const tasks = rawIssues.map((iss) => {
      const meta = metaByIssue.get(iss.id);
      const issBindings = bindings.filter((b) => b.issue_id === iss.id);
      const issSessions = sessions.filter((s) => s.issue_id === iss.id);
      const issRuns = runs
        .filter((r) => r.issue_id === iss.id)
        .map((r) => ({
          runId: r.run_id,
          principalId: r.principal_id,
          role: r.role,
          storedRunState: r.run_state,
          effectiveRunState: computeEffectiveRunState(r, nowMs, this.staleTtlMs),
          lastReportedAt: r.last_reported_at,
        }));
      const issArts = artifacts.filter((a) => a.issue_id === iss.id);
      const latestHumanRow = humanEvents.find((e) => e.issue_id === iss.id);
      let latestHumanSummary = null;
      if (latestHumanRow) {
        try {
          const parsed = JSON.parse(latestHumanRow.canonical_json);
          latestHumanSummary = parsed.payload?.summary ?? parsed.payload?.reason ?? parsed.eventType;
        } catch {}
      }
      const activeRun = issRuns[0] ?? null;
      const activeSess = issSessions.find((s) => s.auth_state === "active") ?? issSessions[0] ?? null;
      const pendingApprovalsCount = issArts.filter(
        (a) => a.approval_state === "pending" && a.human_review_state !== "changes_requested"
      ).length;
      const pendingReviewsCount = issArts.filter(
        (a) => a.human_review_state === "requested" && a.approval_state !== "rejected"
      ).length;
      const latestHandoff = latestHandoffByIssue.get(iss.id) ?? null;
      const paperclipAssignee = iss.assigneeUserId ?? null;
      const currentRunner = activeRun
        ? `${activeRun.principalId} (${activeRun.role})`
        : activeSess
          ? `${activeSess.tool_id}/${activeSess.principal_id} (${activeSess.role})`
          : null;
      const nextResponsible = latestHandoff?.toParticipant ?? currentRunner ?? paperclipAssignee ?? "Unassigned";

      return {
        id: iss.id,
        companyId: iss.companyId,
        companyName: iss.companyName ?? null,
        projectId: iss.projectId ?? null,
        projectName: projectNameById.get(iss.projectId) ?? "Unassigned",
        identifier: iss.identifier ?? null,
        title: iss.title,
        paperclipStatus: iss.status,
        assigneeUserId: paperclipAssignee,
        paperclipAssignee,
        currentRunner,
        latestHandoff,
        nextResponsible,
        category: meta?.category ?? "general",
        stageLabel:
          meta?.stage_label ??
          (pendingApprovalsCount > 0
            ? "awaiting_human_approval"
            : pendingReviewsCount > 0
              ? "awaiting_human_review"
              : activeRun?.effectiveRunState ?? iss.status),
        nextAction:
          meta?.next_action ??
          (pendingApprovalsCount > 0 || pendingReviewsCount > 0
            ? "Complete Inbox human review / approval"
            : latestHandoff?.nextAction ?? null),
        currentWorker: currentRunner ?? paperclipAssignee ?? "Unassigned",
        latestAgentRun: activeRun,
        latestHumanSummary,
        pendingReviewsCount,
        pendingApprovalsCount,
        participants: issBindings.map((b) => ({
          id: b.id,
          principalId: b.principal_id,
          role: b.role,
          displayName: b.display_name ?? b.principal_id,
          toolType: b.tool_type ?? null,
          note: b.note ?? null,
        })),
        sessionsCount: issSessions.length,
        artifactsCount: issArts.length,
      };
    });

    const inboxData = this.getInbox({ nowMs });
    return {
      paperclipReachable,
      companies,
      projects,
      tasks,
      unreadInboxCount: inboxData.unreadCount,
    };
  }

  async getAuthenticatedStatus({ nowMs }) {
    const health = await this.paperclip.getHealth();
    const sessions = this.db.prepare("SELECT count(*) AS cnt FROM external_sessions WHERE auth_state = 'active'").get().cnt;
    const runs = this.db
      .prepare(
        `SELECT r.*, s.tool_id, s.agent_id
         FROM external_runs r
         JOIN external_sessions s ON s.session_id = r.session_id
         ORDER BY r.updated_at DESC`
      )
      .all()
      .map((r) => ({
        runId: r.run_id,
        sessionId: r.session_id,
        issueId: r.issue_id,
        toolId: r.tool_id,
        agentId: r.agent_id,
        role: r.role,
        effectiveRunState: computeEffectiveRunState(r, nowMs, this.staleTtlMs),
        lastReportedAt: r.last_reported_at,
      }));
    const pendingApprovals = this.db
      .prepare("SELECT count(*) AS cnt FROM artifact_versions WHERE approval_state = 'pending'")
      .get().cnt;
    return {
      managedMode: "disabled",
      paperclipReachable: Boolean(health.ok),
      paperclipDeploymentMode: health.json?.deploymentMode ?? null,
      activeSessions: sessions,
      pendingApprovals,
      runs,
    };
  }

  getInbox({ nowMs = Date.now() } = {}) {
    const readRows = this.db.prepare("SELECT item_key, read_at FROM inbox_read_state").all();
    const readMap = new Map(readRows.map((r) => [r.item_key, r.read_at]));

    const items = this.db
      .prepare(
        `SELECT a.*, s.tool_id, s.agent_id, s.status_source, t.identifier, t.title AS issue_title, t.status AS task_state
         FROM artifact_versions a
         JOIN external_sessions s ON s.session_id = a.session_id
         LEFT JOIN task_snapshots t ON t.issue_id = a.issue_id
         WHERE (a.human_review_state = 'requested' AND a.approval_state != 'rejected')
            OR (a.approval_state = 'pending' AND a.human_review_state != 'changes_requested')
         ORDER BY a.published_at DESC`
      )
      .all()
      .map((a) => {
        const needsHumanReview = a.human_review_state === "requested" && a.approval_state !== "rejected";
        const needsHumanApproval = a.approval_state === "pending" && a.human_review_state !== "changes_requested";
        const pendingActions = [];
        if (needsHumanReview && needsHumanApproval) {
          pendingActions.push("review_and_approve", "accept_review", "request_changes", "approve", "reject");
        } else if (needsHumanReview) {
          pendingActions.push("accept_review", "request_changes");
        } else if (needsHumanApproval) {
          pendingActions.push("approve", "reject");
        }
        const itemKey = `artifact:${a.artifact_version_id}`;
        return {
          ...a,
          needsHumanReview,
          needsHumanApproval,
          pendingActions,
          itemKey,
          readAt: readMap.get(itemKey) ?? null,
        };
      });

    const notifications = [];
    for (const a of items) {
      let kind = "waiting_decision";
      let summary = `${a.label} awaiting human approval`;
      if (a.needsHumanReview && a.needsHumanApproval) {
        kind = "waiting_review_and_approval";
        summary = `${a.label} awaiting human review & approval`;
      } else if (a.needsHumanReview) {
        kind = "waiting_review";
        summary =
          a.approval_state === "approved"
            ? `${a.label} awaiting human review (already approved)`
            : `${a.label} awaiting human review`;
      }
      notifications.push({
        itemKey: a.itemKey,
        kind,
        issueId: a.issue_id,
        identifier: a.identifier ?? null,
        issueTitle: a.issue_title ?? null,
        artifactVersionId: a.artifact_version_id,
        artifactLabel: a.label,
        aiReviewState: a.ai_review_state,
        latestAiRecommendation: a.latest_ai_recommendation,
        humanReviewState: a.human_review_state,
        approvalState: a.approval_state,
        needsHumanReview: a.needsHumanReview,
        needsHumanApproval: a.needsHumanApproval,
        pendingActions: a.pendingActions,
        toolId: a.tool_id,
        statusSource: a.status_source ?? "manual_registration",
        occurredAt: a.published_at,
        summary,
        readAt: a.readAt,
      });
    }

    const runs = this.db
      .prepare(
        `SELECT r.*, s.tool_id, s.status_source, t.identifier, t.title AS issue_title
         FROM external_runs r
         JOIN external_sessions s ON s.session_id = r.session_id
         LEFT JOIN task_snapshots t ON t.issue_id = r.issue_id
         ORDER BY r.updated_at DESC`
      )
      .all();
    for (const r of runs) {
      const eff = computeEffectiveRunState(r, nowMs, this.staleTtlMs);
      if (eff === "completed_reported" || eff === "blocked" || eff === "failed" || eff === "stale") {
        const kind =
          eff === "completed_reported" ? "run_completed" : eff === "stale" ? "stale_run" : "blocked_or_error";
        const itemKey = `run:${r.run_id}:${eff}`;
        notifications.push({
          itemKey,
          kind,
          issueId: r.issue_id,
          identifier: r.identifier ?? null,
          issueTitle: r.issue_title ?? null,
          runId: r.run_id,
          principalId: r.principal_id,
          toolId: r.tool_id,
          statusSource: r.status_source ?? "manual_registration",
          effectiveRunState: eff,
          occurredAt: r.last_reported_at,
          summary: `Run ${r.run_id} (${r.tool_id}) is ${eff}`,
          readAt: readMap.get(itemKey) ?? null,
        });
      }
    }

    notifications.sort((a, b) => String(b.occurredAt).localeCompare(String(a.occurredAt)));
    const unreadCount = notifications.filter((n) => !n.readAt).length;
    return { items, notifications, unreadCount };
  }

  markInboxRead(itemKey, nowIso) {
    withImmediateTransaction(this.db, () => {
      this.db
        .prepare("INSERT INTO inbox_read_state (item_key, read_at) VALUES (?, ?) ON CONFLICT(item_key) DO NOTHING")
        .run(itemKey, nowIso);
    });
    return { ok: true, status: 200, data: { itemKey, readAt: nowIso } };
  }

  markAllInboxRead(nowMs, nowIso) {
    const inbox = this.getInbox({ nowMs });
    withImmediateTransaction(this.db, () => {
      const stmt = this.db.prepare(
        "INSERT INTO inbox_read_state (item_key, read_at) VALUES (?, ?) ON CONFLICT(item_key) DO NOTHING"
      );
      for (const n of inbox.notifications) {
        stmt.run(n.itemKey, nowIso);
      }
    });
    return { ok: true, status: 200, data: { markedCount: inbox.notifications.length } };
  }

  async exportTraceBundle({ companyId, nowIso, allowUnverifiedReadonly = false }) {
    const whereClause = companyId ? "WHERE company_id = ?" : "";
    const params = companyId ? [companyId] : [];

    const eventsRows = this.db
      .prepare(
        `SELECT server_seq, original_server_seq, projection_applied, run_projection_applied, domain_effect_applied, canonical_json
         FROM trace_events ${whereClause} ORDER BY server_seq ASC`
      )
      .all(...params);

    const validatedLines = [];
    const eventMeta = [];
    const parsedEvents = [];
    for (const row of eventsRows) {
      const evt = JSON.parse(row.canonical_json);
      const check = validateCanonicalTrace(evt);
      if (!check.ok) {
        throw new Error(`Export validation failed for event ${evt.eventId}: ${JSON.stringify(check.errors)}`);
      }
      parsedEvents.push(evt);
      validatedLines.push(JSON.stringify(evt));
      eventMeta.push({
        companyId: evt.companyId,
        eventId: evt.eventId,
        originalServerSeq: row.original_server_seq ?? evt.serverSeq,
        projectionApplied: Boolean(row.projection_applied),
        runProjectionApplied: Boolean(row.run_projection_applied),
        domainEffectApplied: Boolean(row.domain_effect_applied),
      });
    }

    const traceJsonl = validatedLines.length > 0 ? `${validatedLines.join("\n")}\n` : "";

    const sessions = this.db
      .prepare(
        `SELECT session_id, company_id, project_id, issue_id, principal_id, role, tool_id, tool_type, agent_id,
                thread_id, device_id, session_ref, sanitized_url, workdir, deliverable_location, status_source,
                auth_state, created_by, created_at, revoked_at, task_context_json
         FROM external_sessions ${whereClause} ORDER BY created_at ASC`
      )
      .all(...params)
      .map((s) => ({
        sessionId: s.session_id,
        companyId: s.company_id,
        projectId: s.project_id,
        issueId: s.issue_id,
        principalId: s.principal_id,
        role: s.role,
        toolId: s.tool_id,
        toolType: s.tool_type ?? s.tool_id,
        agentId: s.agent_id,
        threadId: s.thread_id ?? null,
        deviceId: s.device_id ?? null,
        sessionRef: s.session_ref,
        sanitizedUrl: s.sanitized_url,
        workdir: s.workdir,
        deliverableLocation: s.deliverable_location ?? null,
        statusSource: s.status_source ?? "manual_registration",
        authState: s.auth_state,
        createdBy: s.created_by,
        createdAt: s.created_at,
        revokedAt: s.revoked_at,
        taskContext: JSON.parse(s.task_context_json),
      }));

    const runs = this.db.prepare(`SELECT * FROM external_runs ${whereClause} ORDER BY created_at ASC`).all(...params);
    const artifactVersions = this.db
      .prepare(`SELECT * FROM artifact_versions ${whereClause} ORDER BY published_at ASC`)
      .all(...params);
    const cachedTaskMappings = this.db
      .prepare(`SELECT * FROM task_snapshots ${whereClause} ORDER BY issue_id ASC`)
      .all(...params);
    const roleBindings = this.db
      .prepare(`SELECT * FROM task_role_bindings ${whereClause} ORDER BY created_at ASC`)
      .all(...params);
    const taskMeta = this.db
      .prepare(`SELECT * FROM task_workhub_meta ${whereClause} ORDER BY issue_id ASC`)
      .all(...params);

    const expectedCompanyByIssue = new Map();
    const recordIssueCompany = (issueId, cid, srcLabel) => {
      if (!issueId) return;
      const existing = expectedCompanyByIssue.get(issueId);
      if (existing && cid && existing !== cid) {
        expectedCompanyByIssue.set(issueId, `__conflict__:${srcLabel}:${existing}!=${cid}`);
      } else if (!existing && cid) {
        expectedCompanyByIssue.set(issueId, cid);
      }
    };
    for (const b of roleBindings) recordIssueCompany(b.issue_id, b.company_id, "task_role_bindings");
    for (const s of sessions) recordIssueCompany(s.issueId, s.companyId, "external_sessions");
    for (const r of runs) recordIssueCompany(r.issue_id, r.company_id, "external_runs");
    for (const a of artifactVersions) recordIssueCompany(a.issue_id, a.company_id, "artifact_versions");
    for (const tm of taskMeta) recordIssueCompany(tm.issue_id, tm.company_id, "task_workhub_meta");
    for (const evt of parsedEvents) recordIssueCompany(evt.issueId, evt.companyId, "trace_events");

    const referencedIssueIds = [...expectedCompanyByIssue.keys()].sort();
    const referencedIssueSet = new Set(referencedIssueIds);
    const managedCachedMappings = cachedTaskMappings.filter((t) => referencedIssueSet.has(t.issue_id));
    const authRes = await fetchAuthoritativeIssues(this.paperclip, referencedIssueIds);

    if (!companyId && !authRes.ok) {
      if (allowUnverifiedReadonly && authRes.error === "paperclip_unreachable") {
        const unverifiedManifest = {
          schemaVersion: "0.2.1",
          bundleVersion: "v0.1",
          exportScope: "unverified_readonly",
          restorable: false,
          scopeNote:
            "Standalone read-only trace export captured while Paperclip was unreachable; NOT authoritative and NOT restorable in V0.1.",
          authoritativeVerification: {
            verified: false,
            verifiedAt: nowIso,
            reason: authRes.error,
            details: authRes.details ?? [],
          },
          integrityNote:
            "SHA-256 hashes verify structural integrity only and are not cryptographic origin signatures; restore requires authenticated Owner authorization.",
          eventCount: validatedLines.length,
          traceJsonlSha256: sha256Hex(traceJsonl),
          eventMetaSha256: sha256Hex(canonicalStringify(eventMeta)),
          taskMappingsCount: managedCachedMappings.length,
          taskMappingsSha256: sha256Hex(canonicalStringify(managedCachedMappings)),
          roleBindingsCount: roleBindings.length,
          roleBindingsSha256: sha256Hex(canonicalStringify(roleBindings)),
          sessionsCount: sessions.length,
          sessionsSha256: sha256Hex(canonicalStringify(sessions)),
          runsCount: runs.length,
          runsSha256: sha256Hex(canonicalStringify(runs)),
          artifactVersionsCount: artifactVersions.length,
          artifactVersionsSha256: sha256Hex(canonicalStringify(artifactVersions)),
          taskMetaCount: taskMeta.length,
          taskMetaSha256: sha256Hex(canonicalStringify(taskMeta)),
        };
        return {
          ok: true,
          status: 200,
          data: {
            format: "aiworkhub.trace-bundle.v0.2.1-v0.1",
            exportedAt: nowIso,
            companyId: null,
            manifest: unverifiedManifest,
            taskMappings: managedCachedMappings,
            roleBindings,
            sessions,
            runs,
            artifactVersions,
            taskMeta,
            eventMeta,
            traceJsonl,
          },
        };
      }
      return {
        ok: false,
        status: authRes.status,
        error: authRes.error === "paperclip_unreachable" ? "paperclip_unreachable_for_backup" : authRes.error,
        details: authRes.details ?? ["Paperclip authoritative state must be reachable for formal full backup."],
      };
    }

    let taskMappings = managedCachedMappings;
    let authoritativeVerification = {
      verified: Boolean(authRes.ok),
      verifiedAt: nowIso,
      verifiedIssuesCount: 0,
    };

    if (authRes.ok) {
      const mismatchDetails = [];
      const cachedRoleByIssue = new Map();
      for (const row of cachedTaskMappings) {
        let role = "human_owner";
        try {
          const parsedCtx = JSON.parse(row.task_context_json);
          if (typeof parsedCtx?.role === "string" && parsedCtx.role.trim()) {
            role = parsedCtx.role.trim();
          }
        } catch {}
        cachedRoleByIssue.set(row.issue_id, role);
      }

      const freshMappings = [];
      for (const issueId of referencedIssueIds) {
        const expectedCompany = expectedCompanyByIssue.get(issueId);
        const liveIssue = authRes.issuesById.get(issueId);
        if (!liveIssue) {
          mismatchDetails.push(`Issue ${issueId} missing from Paperclip authoritative response`);
          continue;
        }
        if (String(expectedCompany).startsWith("__conflict__:")) {
          mismatchDetails.push(`WorkHub tables contain conflicting company_id values for issue ${issueId}: ${expectedCompany}`);
          continue;
        }
        if (expectedCompany && liveIssue.companyId !== expectedCompany) {
          mismatchDetails.push(
            `Issue ${issueId} authoritative companyId (${liveIssue.companyId}) mismatches WorkHub records (${expectedCompany})`
          );
          continue;
        }
        if (!companyId || liveIssue.companyId === companyId) {
          freshMappings.push(buildAuthoritativeTaskSnapshotRow(liveIssue, nowIso, cachedRoleByIssue.get(issueId) ?? "human_owner"));
        }
      }

      if (mismatchDetails.length > 0 && !companyId) {
        return {
          ok: false,
          status: 409,
          error: "authoritative_company_mismatch",
          details: mismatchDetails,
        };
      }

      if (mismatchDetails.length === 0) {
        taskMappings = freshMappings;
        // Refresh ONLY task_snapshots cache in SQLite so paired hot SQLite backup matches live Paperclip state.
        // Historical trace_events, external_sessions, external_runs, artifact_versions, and role_bindings are NEVER rewritten.
        if (taskMappings.length > 0) {
          withImmediateTransaction(this.db, () => {
            const upsertStmt = this.db.prepare(
              `INSERT INTO task_snapshots (issue_id, company_id, project_id, identifier, title, status, assignee_user_id, task_context_json, fetched_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(issue_id) DO UPDATE SET
                 company_id = excluded.company_id,
                 project_id = excluded.project_id,
                 identifier = excluded.identifier,
                 title = excluded.title,
                 status = excluded.status,
                 assignee_user_id = excluded.assignee_user_id,
                 task_context_json = excluded.task_context_json,
                 fetched_at = excluded.fetched_at`
            );
            for (const row of taskMappings) {
              upsertStmt.run(
                row.issue_id,
                row.company_id,
                row.project_id,
                row.identifier,
                row.title,
                row.status,
                row.assignee_user_id,
                row.task_context_json,
                row.fetched_at
              );
            }
          });
        }
        authoritativeVerification = {
          verified: true,
          verifiedAt: nowIso,
          verifiedIssuesCount: taskMappings.length,
          authoritativeTaskFactsSha256: sha256Hex(
            canonicalStringify(taskMappings.map((row) => normalizeTaskSnapshotBusinessFacts(row)))
          ),
        };
      } else {
        authoritativeVerification = {
          verified: false,
          verifiedAt: nowIso,
          reason: "authoritative_company_mismatch",
          details: mismatchDetails,
        };
      }
    } else if (companyId) {
      authoritativeVerification = {
        verified: false,
        verifiedAt: nowIso,
        reason: authRes.error,
        details: authRes.details ?? [],
      };
    }

    const manifest = {
      schemaVersion: "0.2.1",
      bundleVersion: "v0.1",
      exportScope: companyId ? "company_filtered_readonly" : "full_backup",
      restorable: !companyId,
      scopeNote: companyId
        ? "Company-filtered export is for inspection/analysis only and is not restorable in V0.1."
        : "Full unfiltered backup verified against authoritative Paperclip task state; eligible for empty-target restore or strict idempotent retry.",
      authoritativeVerification,
      integrityNote:
        "SHA-256 hashes verify structural integrity only and are not cryptographic origin signatures; restore requires authenticated Owner authorization.",
      eventCount: validatedLines.length,
      traceJsonlSha256: sha256Hex(traceJsonl),
      eventMetaSha256: sha256Hex(canonicalStringify(eventMeta)),
      taskMappingsCount: taskMappings.length,
      taskMappingsSha256: sha256Hex(canonicalStringify(taskMappings)),
      roleBindingsCount: roleBindings.length,
      roleBindingsSha256: sha256Hex(canonicalStringify(roleBindings)),
      sessionsCount: sessions.length,
      sessionsSha256: sha256Hex(canonicalStringify(sessions)),
      runsCount: runs.length,
      runsSha256: sha256Hex(canonicalStringify(runs)),
      artifactVersionsCount: artifactVersions.length,
      artifactVersionsSha256: sha256Hex(canonicalStringify(artifactVersions)),
      taskMetaCount: taskMeta.length,
      taskMetaSha256: sha256Hex(canonicalStringify(taskMeta)),
    };

    return {
      ok: true,
      status: 200,
      data: {
        format: "aiworkhub.trace-bundle.v0.2.1-v0.1",
        exportedAt: nowIso,
        companyId: companyId ?? null,
        manifest,
        taskMappings,
        roleBindings,
        sessions,
        runs,
        artifactVersions,
        taskMeta,
        eventMeta,
        traceJsonl,
      },
    };
  }

  compareTargetDbToBundle(bundle, parsedEvents, metaByKey, precomputed) {
    const diffs = [];

    const managedDbIssueIds = precomputed?.managedDbIssueIds ?? this.getManagedBusinessIssueIds();
    const bundleManagedIssueIds = precomputed?.bundleManagedIssueIds ?? getBundleManagedIssueIds(bundle, parsedEvents);
    const managedBundleTasks =
      precomputed?.managedBundleTasks ??
      bundle.taskMappings.filter((t) => bundleManagedIssueIds.has(t.issue_id));

    const dbTasks = this.db
      .prepare("SELECT * FROM task_snapshots")
      .all()
      .filter((r) => managedDbIssueIds.has(r.issue_id));
    if (managedDbIssueIds.size !== managedBundleTasks.length || dbTasks.length !== managedBundleTasks.length) {
      diffs.push(
        `managed task_snapshots count differs: target=${dbTasks.length} (managed=${managedDbIssueIds.size}) vs bundle=${managedBundleTasks.length}`
      );
    } else {
      const dbMap = new Map(dbTasks.map((r) => [r.issue_id, r]));
      for (const t of managedBundleTasks) {
        const cur = dbMap.get(t.issue_id);
        const normCur = normalizeTaskSnapshotBusinessFacts(cur);
        const normBundle = normalizeTaskSnapshotBusinessFacts(t);
        if (!normCur || !normBundle || canonicalStringify(normCur) !== canonicalStringify(normBundle)) {
          diffs.push(`task_snapshots row ${t.issue_id} differs from target DB`);
          break;
        }
      }
    }

    const dbRoles = this.db.prepare("SELECT * FROM task_role_bindings").all();
    if (dbRoles.length !== bundle.roleBindings.length) {
      diffs.push(`task_role_bindings count differs: target=${dbRoles.length} vs bundle=${bundle.roleBindings.length}`);
    } else {
      const dbMap = new Map(dbRoles.map((r) => [r.id, r]));
      for (const b of bundle.roleBindings) {
        const cur = dbMap.get(b.id);
        const normCur = cur
          ? {
              ...cur,
              display_name: cur.display_name ?? null,
              tool_type: cur.tool_type ?? null,
              note: cur.note ?? null,
              revoked_at: cur.revoked_at ?? null,
            }
          : null;
        const normB = {
          ...b,
          display_name: b.display_name ?? null,
          tool_type: b.tool_type ?? null,
          note: b.note ?? null,
          revoked_at: b.revoked_at ?? null,
        };
        if (!normCur || canonicalStringify(normCur) !== canonicalStringify(normB)) {
          diffs.push(`task_role_bindings row ${b.id} differs from target DB`);
          break;
        }
      }
    }

    const dbSessions = this.db.prepare("SELECT * FROM external_sessions").all();
    if (dbSessions.length !== bundle.sessions.length) {
      diffs.push(`external_sessions count differs: target=${dbSessions.length} vs bundle=${bundle.sessions.length}`);
    } else {
      const dbMap = new Map(dbSessions.map((r) => [r.session_id, r]));
      for (const s of bundle.sessions) {
        const cur = dbMap.get(s.sessionId);
        if (!cur) {
          diffs.push(`external_sessions row ${s.sessionId} missing in target DB`);
          break;
        }
        const expectedRestoredAuthState = s.revokedAt ? "revoked" : "needs_reauthorization";
        const authMatches = cur.auth_state === s.authState || cur.auth_state === expectedRestoredAuthState;
        const revMatches = (cur.revoked_at ?? null) === (s.revokedAt ?? null);
        const normCur = {
          sessionId: cur.session_id,
          companyId: cur.company_id,
          projectId: cur.project_id,
          issueId: cur.issue_id,
          principalId: cur.principal_id,
          role: cur.role,
          toolId: cur.tool_id,
          toolType: cur.tool_type ?? cur.tool_id,
          agentId: cur.agent_id,
          threadId: cur.thread_id ?? null,
          deviceId: cur.device_id ?? null,
          sessionRef: cur.session_ref,
          sanitizedUrl: cur.sanitized_url ?? null,
          workdir: cur.workdir ?? null,
          deliverableLocation: cur.deliverable_location ?? null,
          statusSource: cur.status_source ?? "manual_registration",
          createdBy: cur.created_by,
          createdAt: cur.created_at,
          revokedAt: cur.revoked_at ?? null,
          taskContext: JSON.parse(cur.task_context_json),
        };
        const normBundle = {
          sessionId: s.sessionId,
          companyId: s.companyId,
          projectId: s.projectId,
          issueId: s.issueId,
          principalId: s.principalId,
          role: s.role,
          toolId: s.toolId,
          toolType: s.toolType ?? s.toolId,
          agentId: s.agentId,
          threadId: s.threadId ?? null,
          deviceId: s.deviceId ?? null,
          sessionRef: s.sessionRef,
          sanitizedUrl: s.sanitizedUrl ?? null,
          workdir: s.workdir ?? null,
          deliverableLocation: s.deliverableLocation ?? null,
          statusSource: s.statusSource ?? "manual_registration",
          createdBy: s.createdBy,
          createdAt: s.createdAt,
          revokedAt: s.revokedAt ?? null,
          taskContext: s.taskContext,
        };
        if (!authMatches || !revMatches || canonicalStringify(normCur) !== canonicalStringify(normBundle)) {
          diffs.push(`external_sessions row ${s.sessionId} differs from target DB`);
          break;
        }
      }
    }

    const dbRuns = this.db.prepare("SELECT * FROM external_runs").all();
    if (dbRuns.length !== bundle.runs.length) {
      diffs.push(`external_runs count differs: target=${dbRuns.length} vs bundle=${bundle.runs.length}`);
    } else {
      const dbMap = new Map(dbRuns.map((r) => [r.run_id, r]));
      for (const r of bundle.runs) {
        const cur = dbMap.get(r.run_id);
        if (!cur || canonicalStringify(cur) !== canonicalStringify(r)) {
          diffs.push(`external_runs row ${r.run_id} differs from target DB`);
          break;
        }
      }
    }

    const dbArtifacts = this.db.prepare("SELECT * FROM artifact_versions").all();
    if (dbArtifacts.length !== bundle.artifactVersions.length) {
      diffs.push(`artifact_versions count differs: target=${dbArtifacts.length} vs bundle=${bundle.artifactVersions.length}`);
    } else {
      const dbMap = new Map(dbArtifacts.map((a) => [a.artifact_version_id, a]));
      for (const a of bundle.artifactVersions) {
        const cur = dbMap.get(a.artifact_version_id);
        if (!cur || canonicalStringify(cur) !== canonicalStringify(a)) {
          diffs.push(`artifact_versions row ${a.artifact_version_id} differs from target DB`);
          break;
        }
      }
    }

    const dbEvents = this.db.prepare("SELECT * FROM trace_events").all();
    if (dbEvents.length !== parsedEvents.length) {
      diffs.push(`trace_events count differs: target=${dbEvents.length} vs bundle=${parsedEvents.length}`);
    } else {
      const dbMap = new Map(dbEvents.map((e) => [eventCompositeKey(e.company_id, e.event_id), e]));
      for (const evt of parsedEvents) {
        const key = eventCompositeKey(evt.companyId, evt.eventId);
        const cur = dbMap.get(key);
        const meta = metaByKey.get(key);
        const expectedHash = computeCanonicalEventIdempotencyHash(evt);
        if (
          !cur ||
          cur.idempotency_hash !== expectedHash ||
          cur.server_seq !== evt.serverSeq ||
          (cur.original_server_seq ?? cur.server_seq) !== meta.originalServerSeq ||
          Boolean(cur.projection_applied) !== Boolean(meta.projectionApplied) ||
          Boolean(cur.run_projection_applied) !== Boolean(meta.runProjectionApplied) ||
          Boolean(cur.domain_effect_applied) !== Boolean(meta.domainEffectApplied) ||
          canonicalStringify(JSON.parse(cur.canonical_json)) !== canonicalStringify(evt)
        ) {
          diffs.push(`trace_events row (${evt.companyId}, ${evt.eventId}) differs from target DB`);
          break;
        }
      }
    }

    const bundleTaskMeta = Array.isArray(bundle.taskMeta) ? bundle.taskMeta : [];
    const dbTaskMeta = this.db.prepare("SELECT * FROM task_workhub_meta").all();
    if (dbTaskMeta.length !== bundleTaskMeta.length) {
      diffs.push(`task_workhub_meta count differs: target=${dbTaskMeta.length} vs bundle=${bundleTaskMeta.length}`);
    } else if (bundleTaskMeta.length > 0) {
      const dbMap = new Map(dbTaskMeta.map((r) => [r.issue_id, r]));
      for (const tm of bundleTaskMeta) {
        const cur = dbMap.get(tm.issue_id);
        if (!cur || canonicalStringify(cur) !== canonicalStringify(tm)) {
          diffs.push(`task_workhub_meta row ${tm.issue_id} differs from target DB`);
          break;
        }
      }
    }

    return diffs;
  }

  async validateRestoreBundle(bundle) {
    const supportedFormats = new Set(["aiworkhub.trace-bundle.v0.2.1-v0.1", "aiworkhub.trace-bundle.v0.2.1-r1"]);
    if (!bundle || typeof bundle !== "object" || !supportedFormats.has(bundle.format)) {
      return { ok: false, status: 400, error: "invalid_bundle_format" };
    }
    if (typeof bundle.traceJsonl !== "string" || !bundle.manifest || typeof bundle.manifest !== "object") {
      return { ok: false, status: 400, error: "missing_manifest_or_jsonl" };
    }
    for (const arrKey of ["taskMappings", "roleBindings", "sessions", "runs", "artifactVersions", "eventMeta"]) {
      if (!Array.isArray(bundle[arrKey])) {
        return { ok: false, status: 400, error: `missing_or_invalid_${arrKey}` };
      }
    }

    const m = bundle.manifest;
    const expectedBundleVer = bundle.format === "aiworkhub.trace-bundle.v0.2.1-v0.1" ? "v0.1" : "r1";
    if (m.schemaVersion !== "0.2.1" || m.bundleVersion !== expectedBundleVer) {
      return { ok: false, status: 400, error: "unsupported_manifest_version" };
    }

    if (m.exportScope === "unverified_readonly") {
      return {
        ok: false,
        status: 400,
        error: "unverified_bundle_restore_not_supported",
        details: [
          "Standalone unverified trace exports captured while Paperclip was unreachable cannot be used for V0.1 restore.",
        ],
      };
    }

    // P1-03: Converged V0.1 support rejects company-filtered / non-restorable bundles before any DB touch
    if (
      (bundle.companyId !== null && bundle.companyId !== undefined) ||
      m.restorable === false ||
      (m.exportScope !== undefined && m.exportScope !== "full_backup")
    ) {
      return {
        ok: false,
        status: 400,
        error: "scoped_bundle_restore_not_supported",
        details: [
          "Company-filtered exports are inspection/analysis artifacts only; V0.1 only supports restoring full unfiltered backups.",
        ],
      };
    }

    const sectionChecks = [
      ["traceJsonlSha256", sha256Hex(bundle.traceJsonl)],
      ["eventMetaSha256", sha256Hex(canonicalStringify(bundle.eventMeta))],
      ["taskMappingsSha256", sha256Hex(canonicalStringify(bundle.taskMappings))],
      ["roleBindingsSha256", sha256Hex(canonicalStringify(bundle.roleBindings))],
      ["sessionsSha256", sha256Hex(canonicalStringify(bundle.sessions))],
      ["runsSha256", sha256Hex(canonicalStringify(bundle.runs))],
      ["artifactVersionsSha256", sha256Hex(canonicalStringify(bundle.artifactVersions))],
    ];
    for (const [key, actual] of sectionChecks) {
      if (m[key] !== actual) {
        return { ok: false, status: 400, error: "manifest_checksum_mismatch", section: key };
      }
    }
    if (
      bundle.taskMappings.length !== m.taskMappingsCount ||
      bundle.roleBindings.length !== m.roleBindingsCount ||
      bundle.sessions.length !== m.sessionsCount ||
      bundle.runs.length !== m.runsCount ||
      bundle.artifactVersions.length !== m.artifactVersionsCount
    ) {
      return { ok: false, status: 400, error: "manifest_section_count_mismatch" };
    }

    const bundleTaskMeta = Array.isArray(bundle.taskMeta) ? bundle.taskMeta : [];
    if (bundle.taskMeta !== undefined || m.taskMetaSha256 !== undefined) {
      if (!Array.isArray(bundle.taskMeta)) {
        return { ok: false, status: 400, error: "missing_or_invalid_taskMeta" };
      }
      if (bundle.taskMeta.length !== m.taskMetaCount) {
        return { ok: false, status: 400, error: "manifest_section_count_mismatch" };
      }
      if (m.taskMetaSha256 !== sha256Hex(canonicalStringify(bundle.taskMeta))) {
        return { ok: false, status: 400, error: "manifest_checksum_mismatch", section: "taskMetaSha256" };
      }
    }

    const rawLines = bundle.traceJsonl
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (rawLines.length !== m.eventCount || bundle.eventMeta.length !== m.eventCount) {
      return { ok: false, status: 400, error: "manifest_event_count_mismatch" };
    }

    const parsedEvents = [];
    const schemaErrors = [];
    for (let i = 0; i < rawLines.length; i += 1) {
      let evt;
      try {
        evt = JSON.parse(rawLines[i]);
      } catch {
        schemaErrors.push({ line: i + 1, error: "invalid_json" });
        continue;
      }
      const check = validateCanonicalTrace(evt);
      if (!check.ok) {
        schemaErrors.push({ line: i + 1, eventId: evt?.eventId, errors: check.errors });
        continue;
      }
      parsedEvents.push(evt);
    }
    if (schemaErrors.length > 0) {
      return { ok: false, status: 400, error: "trace_schema_validation_failed", schemaErrors };
    }

    // P1-02: Primary & business key uniqueness + structural field checks
    const duplicateKeyErrors = [];
    const taskByIssue = new Map();
    for (const t of bundle.taskMappings) {
      if (!t || typeof t.issue_id !== "string" || !t.company_id || !t.project_id) {
        return { ok: false, status: 400, error: "invalid_task_mapping_record" };
      }
      if (taskByIssue.has(t.issue_id)) {
        duplicateKeyErrors.push(`Duplicate taskMappings issue_id: ${t.issue_id}`);
      } else {
        taskByIssue.set(t.issue_id, t);
      }
    }

    const roleBindingIds = new Set();
    for (const b of bundle.roleBindings) {
      if (!b || typeof b.id !== "string" || !b.company_id || !b.project_id || !b.issue_id || !b.principal_id) {
        return { ok: false, status: 400, error: "invalid_role_binding_record" };
      }
      if (!["planner", "executor", "reviewer", "ai_reviewer", "observer", "human_owner"].includes(b.role)) {
        return { ok: false, status: 400, error: `invalid_role_binding_role:${b.id}` };
      }
      if (roleBindingIds.has(b.id)) {
        duplicateKeyErrors.push(`Duplicate roleBindings id: ${b.id}`);
      } else {
        roleBindingIds.add(b.id);
      }
    }

    const sessionsById = new Map();
    for (const s of bundle.sessions) {
      if (!s || !s.sessionId || !s.companyId || !s.projectId || !s.issueId || !s.principalId) {
        return { ok: false, status: 400, error: "invalid_session_record" };
      }
      if (s.role !== "executor" && s.role !== "ai_reviewer") {
        return { ok: false, status: 400, error: `invalid_session_role:${s.sessionId}` };
      }
      if ("tokenHash" in s || "token_hash" in s || "token" in s) {
        return { ok: false, status: 400, error: "bundle_must_not_contain_credentials" };
      }
      if (sessionsById.has(s.sessionId)) {
        duplicateKeyErrors.push(`Duplicate sessionId: ${s.sessionId}`);
      } else {
        sessionsById.set(s.sessionId, s);
      }
    }

    const runsById = new Map();
    for (const r of bundle.runs) {
      if (!r || !r.run_id || !r.session_id || !r.company_id || !r.project_id || !r.issue_id || !r.principal_id) {
        return { ok: false, status: 400, error: "invalid_run_record" };
      }
      if (runsById.has(r.run_id)) {
        duplicateKeyErrors.push(`Duplicate run_id: ${r.run_id}`);
      } else {
        runsById.set(r.run_id, r);
      }
    }

    const artifactsById = new Map();
    for (const a of bundle.artifactVersions) {
      if (
        !a ||
        !a.artifact_version_id ||
        !a.company_id ||
        !a.project_id ||
        !a.issue_id ||
        !a.session_id ||
        !a.run_id ||
        !a.label ||
        !a.published_by ||
        !a.published_at
      ) {
        return { ok: false, status: 400, error: "invalid_artifact_record" };
      }
      if (!["server_computed", "agent_reported", "not_provided"].includes(a.digest_basis)) {
        return { ok: false, status: 400, error: `invalid_artifact_digest_basis:${a.artifact_version_id}` };
      }
      if (artifactsById.has(a.artifact_version_id)) {
        duplicateKeyErrors.push(`Duplicate artifact_version_id: ${a.artifact_version_id}`);
      } else {
        artifactsById.set(a.artifact_version_id, a);
      }
    }

    const seenCompanyEvent = new Set();
    const seenServerSeq = new Set();
    const seenProducerTuple = new Set();
    const eventBySeq = new Map();
    for (const evt of parsedEvents) {
      const ceKey = eventCompositeKey(evt.companyId, evt.eventId);
      if (seenCompanyEvent.has(ceKey)) {
        duplicateKeyErrors.push(`Duplicate Trace (companyId, eventId): (${evt.companyId}, ${evt.eventId})`);
      } else {
        seenCompanyEvent.add(ceKey);
      }
      if (!Number.isInteger(evt.serverSeq) || evt.serverSeq < 1) {
        return { ok: false, status: 400, error: `invalid_server_seq:${evt.eventId}` };
      }
      if (seenServerSeq.has(evt.serverSeq)) {
        duplicateKeyErrors.push(`Duplicate Trace serverSeq: ${evt.serverSeq}`);
      } else {
        seenServerSeq.add(evt.serverSeq);
        eventBySeq.set(evt.serverSeq, evt);
      }
      if (evt.producerSeq !== undefined && evt.producerSeq !== null) {
        const ptKey = `${evt.externalSessionId ?? ""}\0${evt.runId ?? ""}\0${evt.producerSeq}`;
        if (seenProducerTuple.has(ptKey)) {
          duplicateKeyErrors.push(
            `Duplicate Trace producer tuple: (${evt.externalSessionId}, ${evt.runId}, ${evt.producerSeq})`
          );
        } else {
          seenProducerTuple.add(ptKey);
        }
      }
    }

    const metaByKey = new Map();
    const seenMetaSeq = new Set();
    for (const meta of bundle.eventMeta) {
      if (
        !meta ||
        typeof meta.eventId !== "string" ||
        !Number.isInteger(meta.originalServerSeq) ||
        typeof meta.projectionApplied !== "boolean" ||
        typeof meta.runProjectionApplied !== "boolean" ||
        typeof meta.domainEffectApplied !== "boolean"
      ) {
        return { ok: false, status: 400, error: `invalid_event_meta:${meta?.eventId ?? "unknown"}` };
      }
      if (seenMetaSeq.has(meta.originalServerSeq)) {
        duplicateKeyErrors.push(`Duplicate eventMeta originalServerSeq: ${meta.originalServerSeq}`);
        continue;
      }
      seenMetaSeq.add(meta.originalServerSeq);

      const resolvedCompanyId =
        typeof meta.companyId === "string" && meta.companyId
          ? meta.companyId
          : eventBySeq.get(meta.originalServerSeq)?.companyId ?? null;
      if (!resolvedCompanyId) {
        duplicateKeyErrors.push(`EventMeta ${meta.eventId} (seq=${meta.originalServerSeq}) lacks matching Trace companyId`);
        continue;
      }
      const ceKey = eventCompositeKey(resolvedCompanyId, meta.eventId);
      if (metaByKey.has(ceKey)) {
        duplicateKeyErrors.push(`Duplicate eventMeta (companyId, eventId): (${resolvedCompanyId}, ${meta.eventId})`);
      } else {
        metaByKey.set(ceKey, { ...meta, companyId: resolvedCompanyId });
      }
    }

    const seenTaskMeta = new Set();
    for (const tm of bundleTaskMeta) {
      if (!tm || typeof tm.issue_id !== "string" || !tm.company_id) {
        return { ok: false, status: 400, error: "invalid_task_meta_record" };
      }
      if (seenTaskMeta.has(tm.issue_id)) {
        duplicateKeyErrors.push(`Duplicate taskMeta issue_id: ${tm.issue_id}`);
      } else {
        seenTaskMeta.add(tm.issue_id);
      }
    }

    if (duplicateKeyErrors.length > 0) {
      return { ok: false, status: 400, error: "duplicate_bundle_key", details: duplicateKeyErrors };
    }

    // R2-01 / P1-02: Cross-entity referential integrity preserving historical projectId on legal issue transfer within same company
    const referentialErrors = [];
    for (const b of bundle.roleBindings) {
      const task = taskByIssue.get(b.issue_id);
      if (!task) {
        referentialErrors.push(`RoleBinding ${b.id} references unknown issue ${b.issue_id}`);
      } else if (b.company_id !== task.company_id || typeof b.project_id !== "string" || !b.project_id.trim()) {
        referentialErrors.push(`RoleBinding ${b.id} company/project mismatch with task ${b.issue_id}`);
      }
    }
    for (const s of bundle.sessions) {
      const task = taskByIssue.get(s.issueId);
      if (!task) {
        referentialErrors.push(`Session ${s.sessionId} references unknown issue ${s.issueId}`);
      } else if (s.companyId !== task.company_id || typeof s.projectId !== "string" || !s.projectId.trim()) {
        referentialErrors.push(`Session ${s.sessionId} company/project mismatch with task ${s.issueId}`);
      }
    }
    for (const r of bundle.runs) {
      const task = taskByIssue.get(r.issue_id);
      const sess = sessionsById.get(r.session_id);
      if (!task) {
        referentialErrors.push(`Run ${r.run_id} references unknown issue ${r.issue_id}`);
      } else if (r.company_id !== task.company_id || typeof r.project_id !== "string" || !r.project_id.trim()) {
        referentialErrors.push(`Run ${r.run_id} company/project mismatch with task ${r.issue_id}`);
      }
      if (!sess) {
        referentialErrors.push(`Run ${r.run_id} references unknown session ${r.session_id}`);
      } else if (
        r.company_id !== sess.companyId ||
        r.project_id !== sess.projectId ||
        r.issue_id !== sess.issueId ||
        r.principal_id !== sess.principalId ||
        r.role !== sess.role
      ) {
        referentialErrors.push(`Run ${r.run_id} identity/issue mismatch with session ${r.session_id}`);
      }
    }
    for (const a of bundle.artifactVersions) {
      const task = taskByIssue.get(a.issue_id);
      const sess = sessionsById.get(a.session_id);
      const run = runsById.get(a.run_id);
      if (!task) {
        referentialErrors.push(`Artifact ${a.artifact_version_id} references unknown issue ${a.issue_id}`);
      } else if (a.company_id !== task.company_id || typeof a.project_id !== "string" || !a.project_id.trim()) {
        referentialErrors.push(`Artifact ${a.artifact_version_id} company/project mismatch with task ${a.issue_id}`);
      }
      if (!sess) {
        referentialErrors.push(`Artifact ${a.artifact_version_id} references unknown session ${a.session_id}`);
      } else if (a.company_id !== sess.companyId || a.project_id !== sess.projectId || a.issue_id !== sess.issueId) {
        referentialErrors.push(`Artifact ${a.artifact_version_id} scope mismatch with session ${a.session_id}`);
      }
      if (!run) {
        referentialErrors.push(`Artifact ${a.artifact_version_id} references unknown run ${a.run_id}`);
      } else if (run.session_id !== a.session_id) {
        referentialErrors.push(`Artifact ${a.artifact_version_id} session ${a.session_id} mismatches run session ${run.session_id}`);
      }
    }
    for (const evt of parsedEvents) {
      const task = taskByIssue.get(evt.issueId);
      if (!task) {
        referentialErrors.push(`Event ${evt.eventId} references unknown issue ${evt.issueId}`);
      } else if (evt.companyId !== task.company_id || typeof evt.projectId !== "string" || !evt.projectId.trim()) {
        referentialErrors.push(`Event ${evt.eventId} company/project mismatch with task ${evt.issueId}`);
      }
      const meta = metaByKey.get(eventCompositeKey(evt.companyId, evt.eventId));
      if (!meta || meta.originalServerSeq !== evt.serverSeq) {
        referentialErrors.push(`EventMeta for (${evt.companyId}, ${evt.eventId}) missing or originalServerSeq mismatches serverSeq`);
      }
    }
    for (const tm of bundleTaskMeta) {
      const task = taskByIssue.get(tm.issue_id);
      if (!task) {
        referentialErrors.push(`TaskMeta references unknown issue ${tm.issue_id}`);
      } else if (tm.company_id !== task.company_id) {
        referentialErrors.push(`TaskMeta ${tm.issue_id} company mismatch with task`);
      }
    }
    if (referentialErrors.length > 0) {
      return { ok: false, status: 409, error: "snapshot_trace_mismatch", details: referentialErrors };
    }

    // P1-02: Deterministic full Trace replay vs snapshot equivalence check
    const replayed = replayCanonicalEventsForBundle({
      parsedEvents,
      sessionsById,
      maxProducerSeqJump: this.maxProducerSeqJump,
    });
    if (replayed.errors.length > 0) {
      return { ok: false, status: 400, error: "trace_replay_validation_failed", details: replayed.errors };
    }

    const consistencyErrors = [];
    if (bundle.runs.length !== replayed.runs.size) {
      consistencyErrors.push(`Run count mismatch: snapshot=${bundle.runs.length} vs replayed=${replayed.runs.size}`);
    }
    for (const r of bundle.runs) {
      const exp = replayed.runs.get(r.run_id);
      if (!exp) {
        consistencyErrors.push(`Snapshot run ${r.run_id} has no matching Trace history`);
        continue;
      }
      if (
        r.session_id !== exp.session_id ||
        r.company_id !== exp.company_id ||
        r.project_id !== exp.project_id ||
        r.issue_id !== exp.issue_id ||
        r.principal_id !== exp.principal_id ||
        r.role !== exp.role ||
        r.run_state !== exp.run_state ||
        r.highest_producer_seq !== exp.highest_producer_seq ||
        r.is_terminal !== exp.is_terminal ||
        r.last_occurred_at !== exp.last_occurred_at ||
        canonicalStringify(parseGapRanges(r.sequence_gaps_json)) !== canonicalStringify(parseGapRanges(exp.sequence_gaps_json))
      ) {
        consistencyErrors.push(`Snapshot run ${r.run_id} diverges from Trace replay`);
      }
    }

    if (bundle.artifactVersions.length !== replayed.artifacts.size) {
      consistencyErrors.push(
        `Artifact count mismatch: snapshot=${bundle.artifactVersions.length} vs replayed=${replayed.artifacts.size}`
      );
    }
    for (const a of bundle.artifactVersions) {
      const exp = replayed.artifacts.get(a.artifact_version_id);
      if (!exp) {
        consistencyErrors.push(`Snapshot artifact ${a.artifact_version_id} has no matching Trace publish event`);
        continue;
      }
      if (
        a.company_id !== exp.company_id ||
        a.project_id !== exp.project_id ||
        a.issue_id !== exp.issue_id ||
        a.session_id !== exp.session_id ||
        a.run_id !== exp.run_id ||
        a.label !== exp.label ||
        (a.sha256 ?? null) !== exp.sha256 ||
        a.digest_basis !== exp.digest_basis ||
        (a.media_type ?? null) !== exp.media_type ||
        a.published_by !== exp.published_by ||
        a.published_at !== exp.published_at ||
        a.ai_review_state !== exp.ai_review_state ||
        (a.latest_ai_recommendation ?? null) !== exp.latest_ai_recommendation ||
        a.human_review_state !== exp.human_review_state ||
        (a.latest_human_decision ?? null) !== exp.latest_human_decision ||
        a.approval_state !== exp.approval_state ||
        (a.latest_approval_decision ?? null) !== exp.latest_approval_decision
      ) {
        consistencyErrors.push(`Snapshot artifact ${a.artifact_version_id} identity or state diverges from Trace replay`);
      }
    }

    for (const evt of parsedEvents) {
      const ceKey = eventCompositeKey(evt.companyId, evt.eventId);
      const meta = metaByKey.get(ceKey);
      const expEff = replayed.eventEffects.get(ceKey);
      if (
        Boolean(meta.runProjectionApplied) !== Boolean(expEff.runProjectionApplied) ||
        Boolean(meta.domainEffectApplied) !== Boolean(expEff.domainEffectApplied) ||
        Boolean(meta.projectionApplied) !== Boolean(expEff.projectionApplied)
      ) {
        consistencyErrors.push(`EventMeta flags for (${evt.companyId}, ${evt.eventId}) diverge from Trace replay`);
      }
    }

    if (consistencyErrors.length > 0) {
      return {
        ok: false,
        status: 409,
        error: "snapshot_trace_mismatch",
        details: consistencyErrors,
      };
    }

    // P1-03 / RC3.1: Count ONLY real WorkHub business tables (pure UI cache `task_snapshots` never blocks empty restore)
    const businessCount = this.countRealBusinessRows();
    const managedDbIssueIds = this.getManagedBusinessIssueIds();
    const bundleManagedIssueIds = getBundleManagedIssueIds(bundle, parsedEvents);
    const managedBundleTasks = bundle.taskMappings.filter((t) => bundleManagedIssueIds.has(t.issue_id));

    const conflicts = [];
    for (const evt of parsedEvents) {
      const existing = this.db
        .prepare("SELECT idempotency_hash FROM trace_events WHERE company_id = ? AND event_id = ?")
        .get(evt.companyId, evt.eventId);
      if (existing && existing.idempotency_hash !== computeCanonicalEventIdempotencyHash(evt)) {
        conflicts.push({ eventId: evt.eventId, companyId: evt.companyId, reason: "canonical_payload_mismatch" });
      }
    }

    // Phase 2 (RC3 WP1 + RC3.1): Authoritative Paperclip state verification scoped strictly to managed business issues
    const allIssueIds = [...new Set([...managedBundleTasks.map((t) => t.issue_id), ...managedDbIssueIds])];
    const authRes = await fetchAuthoritativeIssues(this.paperclip, allIssueIds);
    if (!authRes.ok && authRes.error === "paperclip_unreachable") {
      return {
        ok: false,
        status: 503,
        error: "paperclip_unreachable_for_restore_verification",
        details: authRes.details ?? ["Cannot verify authoritative Paperclip task state while Paperclip is unreachable."],
      };
    }

    if (businessCount === 0) {
      if (!authRes.ok) {
        return {
          ok: false,
          status: authRes.status,
          error: authRes.error,
          details: authRes.details ?? [],
        };
      }
      const authDiffs = [];
      for (const t of managedBundleTasks) {
        const liveIssue = authRes.issuesById.get(t.issue_id);
        const cmp = compareAuthoritativeIssueToTaskMapping(liveIssue, t);
        if (!cmp.match) {
          authDiffs.push(`Authoritative Paperclip issue ${t.issue_id} differs from bundle: ${cmp.diffs.join("; ")}`);
        }
      }
      if (authDiffs.length > 0) {
        return {
          ok: false,
          status: 409,
          error: "authoritative_state_mismatch",
          details: authDiffs,
        };
      }
      return {
        ok: true,
        status: 200,
        data: {
          valid: true,
          restoreMode: "empty_target_full_restore",
          schemaErrors: [],
          conflicts: [],
          idempotentSkips: 0,
          toInsert: parsedEvents.length,
          totalLines: rawLines.length,
          parsedEvents,
          metaByKey,
          managedBundleTasks,
        },
      };
    }

    const targetDiffs = this.compareTargetDbToBundle(bundle, parsedEvents, metaByKey, {
      managedDbIssueIds,
      bundleManagedIssueIds,
      managedBundleTasks,
    });
    if (!authRes.ok) {
      targetDiffs.push(
        `Authoritative Paperclip verification failed (${authRes.error}): ${(authRes.details ?? []).join("; ")}`
      );
    } else {
      for (const t of managedBundleTasks) {
        const liveIssue = authRes.issuesById.get(t.issue_id);
        const cmp = compareAuthoritativeIssueToTaskMapping(liveIssue, t);
        if (!cmp.match) {
          targetDiffs.push(`Authoritative Paperclip issue ${t.issue_id} differs from bundle: ${cmp.diffs.join("; ")}`);
        }
      }
    }

    if (conflicts.length === 0 && targetDiffs.length === 0) {
      return {
        ok: true,
        status: 200,
        data: {
          valid: true,
          restoreMode: "idempotent_retry",
          schemaErrors: [],
          conflicts: [],
          idempotentSkips: parsedEvents.length,
          toInsert: 0,
          totalLines: rawLines.length,
          parsedEvents,
          metaByKey,
          managedBundleTasks,
        },
      };
    }

    return {
      ok: false,
      status: 409,
      error: "incremental_or_non_empty_restore_not_supported",
      conflicts,
      details:
        targetDiffs.length > 0
          ? targetDiffs
          : ["Target business database is non-empty and does not match this bundle exactly."],
    };
  }

  async applyRestoreBundle(bundle) {
    const check = await this.validateRestoreBundle(bundle);
    if (!check.ok) return check;
    if (check.data.restoreMode === "idempotent_retry") {
      return {
        ok: true,
        status: 200,
        data: {
          restored: true,
          restoreMode: "idempotent_retry",
          insertedEvents: 0,
          idempotentSkips: check.data.idempotentSkips,
        },
      };
    }

    return withImmediateTransaction(this.db, () => {
      if (this.countRealBusinessRows() > 0) {
        return {
          ok: false,
          status: 409,
          error: "target_db_changed_during_restore",
          details: ["Target business database became non-empty before restore transaction began."],
        };
      }
      // Safely clear rebuildable display cache only; never deletes real business records, trace, audit_conflicts, or credentials.
      this.db.prepare("DELETE FROM task_snapshots").run();
      for (const t of check.data.managedBundleTasks) {
        this.db
          .prepare(
            `INSERT INTO task_snapshots (issue_id, company_id, project_id, identifier, title, status, assignee_user_id, task_context_json, fetched_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            t.issue_id,
            t.company_id,
            t.project_id,
            t.identifier,
            t.title,
            t.status,
            t.assignee_user_id,
            t.task_context_json,
            t.fetched_at
          );
      }

      for (const b of bundle.roleBindings) {
        this.db
          .prepare(
            `INSERT INTO task_role_bindings (id, company_id, project_id, issue_id, principal_id, role, display_name, tool_type, note, created_by, created_at, revoked_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            b.id,
            b.company_id,
            b.project_id,
            b.issue_id,
            b.principal_id,
            b.role,
            b.display_name ?? null,
            b.tool_type ?? null,
            b.note ?? null,
            b.created_by,
            b.created_at,
            b.revoked_at ?? null
          );
      }

      for (const tm of Array.isArray(bundle.taskMeta) ? bundle.taskMeta : []) {
        this.db
          .prepare(
            `INSERT INTO task_workhub_meta (issue_id, company_id, category, stage_label, next_action, updated_by, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            tm.issue_id,
            tm.company_id,
            tm.category ?? "general",
            tm.stage_label ?? null,
            tm.next_action ?? null,
            tm.updated_by,
            tm.updated_at
          );
      }

      for (const s of bundle.sessions) {
        // M2-4: Restored external sessions never receive a fake token hash; they are marked revoked or needs_reauthorization
        const restoredAuthState = s.revokedAt ? "revoked" : "needs_reauthorization";
        this.db
          .prepare(
            `INSERT INTO external_sessions (
               session_id, company_id, project_id, issue_id, principal_id, role, tool_id, tool_type, agent_id,
               thread_id, device_id, session_ref, sanitized_url, workdir, deliverable_location, status_source,
               token_hash, auth_state, created_by, created_at, revoked_at, task_context_json
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`
          )
          .run(
            s.sessionId,
            s.companyId,
            s.projectId,
            s.issueId,
            s.principalId,
            s.role,
            s.toolId,
            s.toolType ?? s.toolId,
            s.agentId,
            s.threadId ?? null,
            s.deviceId ?? null,
            s.sessionRef,
            s.sanitizedUrl ?? null,
            s.workdir ?? null,
            s.deliverableLocation ?? null,
            s.statusSource ?? "manual_registration",
            restoredAuthState,
            s.createdBy,
            s.createdAt,
            s.revokedAt ?? null,
            JSON.stringify(s.taskContext)
          );
      }

      for (const r of bundle.runs) {
        this.db
          .prepare(
            `INSERT INTO external_runs (
               run_id, session_id, company_id, project_id, issue_id, principal_id, role,
               run_state, highest_producer_seq, sequence_gaps_json, is_terminal,
               last_reported_at, last_occurred_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            r.run_id,
            r.session_id,
            r.company_id,
            r.project_id,
            r.issue_id,
            r.principal_id,
            r.role,
            r.run_state,
            r.highest_producer_seq,
            r.sequence_gaps_json,
            r.is_terminal,
            r.last_reported_at,
            r.last_occurred_at,
            r.created_at,
            r.updated_at
          );
      }

      for (const a of bundle.artifactVersions) {
        this.db
          .prepare(
            `INSERT INTO artifact_versions (
               artifact_version_id, company_id, project_id, issue_id, session_id, run_id,
               label, sha256, digest_basis, media_type, published_by, published_at,
               ai_review_state, latest_ai_recommendation, human_review_state, latest_human_decision,
               approval_state, latest_approval_decision
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            a.artifact_version_id,
            a.company_id,
            a.project_id,
            a.issue_id,
            a.session_id,
            a.run_id,
            a.label,
            a.sha256 ?? null,
            a.digest_basis,
            a.media_type ?? null,
            a.published_by,
            a.published_at,
            a.ai_review_state,
            a.latest_ai_recommendation ?? null,
            a.human_review_state,
            a.latest_human_decision ?? null,
            a.approval_state,
            a.latest_approval_decision ?? null
          );
      }

      let insertedEvents = 0;
      const ordered = [...check.data.parsedEvents].sort((a, b) => a.serverSeq - b.serverSeq);
      for (const evt of ordered) {
        const meta = check.data.metaByKey.get(eventCompositeKey(evt.companyId, evt.eventId));
        const idempotencyHash = computeCanonicalEventIdempotencyHash(evt);
        const runApplied = meta.runProjectionApplied ? 1 : 0;
        const domainApplied = meta.domainEffectApplied ? 1 : 0;
        const projApplied = meta.projectionApplied ? 1 : 0;

        this.db
          .prepare(
            `INSERT INTO trace_events (
               server_seq, original_server_seq, company_id, issue_id, event_id, idempotency_hash,
               event_scope, event_type, external_session_id, run_id, producer_seq, occurred_at,
               recorded_at, projection_applied, run_projection_applied, domain_effect_applied, canonical_json
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            evt.serverSeq,
            meta.originalServerSeq,
            evt.companyId,
            evt.issueId,
            evt.eventId,
            idempotencyHash,
            evt.eventScope,
            evt.eventType,
            evt.externalSessionId ?? null,
            evt.runId ?? null,
            evt.producerSeq ?? null,
            evt.occurredAt,
            evt.recordedAt,
            projApplied,
            runApplied,
            domainApplied,
            JSON.stringify(evt)
          );
        insertedEvents += 1;
      }

      return {
        ok: true,
        status: 200,
        data: {
          restored: true,
          restoreMode: "empty_target_full_restore",
          insertedEvents,
          idempotentSkips: 0,
        },
      };
    });
  }
}
