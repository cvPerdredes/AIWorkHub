import http from "node:http";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { backupWorkHubSqlite, openWorkHubDb, withImmediateTransaction } from "./db.mjs";
import {
  generateOwnerSessionToken,
  hashPassword,
  hashToken,
  isLoopbackHost,
  verifyPassword,
} from "./auth.mjs";
import { PaperclipClient } from "./paperclip-client.mjs";
import { WorkHubService } from "./service.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_BODY_BYTES = 16 * 1024; // 16 KiB limit for Trace payload / ingest
const DEFAULT_OWNER_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const CSP_HEADER =
  "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

export function createWorkHubServer(options = {}) {
  const host = options.host ?? process.env.WORKHUB_HOST ?? "127.0.0.1";
  const allowNonLoopback =
    (options.allowNonLoopback ?? process.env.WORKHUB_ALLOW_NON_LOOPBACK === "1") === true;
  if (!isLoopbackHost(host) && !allowNonLoopback) {
    throw new Error(
      `Refusing to bind WorkHub Extension Service to non-loopback host "${host}" without explicit WORKHUB_ALLOW_NON_LOOPBACK=1`
    );
  }

  const port = Number(options.port ?? process.env.WORKHUB_PORT ?? 3210);
  const dbPath =
    options.dbPath ??
    process.env.WORKHUB_DB_PATH ??
    path.resolve(__dirname, "../data/workhub.sqlite");
  const logPath =
    options.logPath ??
    process.env.WORKHUB_LOG_PATH ??
    path.resolve(__dirname, "../data/logs/workhub-server.log");
  const paperclipUrl = options.paperclipUrl ?? process.env.PAPERCLIP_URL ?? "http://127.0.0.1:3100";
  const staleTtlMs = Number(options.staleTtlMs ?? process.env.WORKHUB_STALE_TTL_MS ?? 60_000);
  const ownerSessionTtlMs = Number(
    options.ownerSessionTtlMs ?? process.env.WORKHUB_OWNER_SESSION_TTL_MS ?? DEFAULT_OWNER_SESSION_TTL_MS
  );
  const maxProducerSeqJump = Number(options.maxProducerSeqJump ?? 1000);
  const allowTestClock = (options.allowTestClock ?? process.env.WORKHUB_TEST_CLOCK === "1") === true;

  mkdirSync(path.dirname(logPath), { recursive: true });
  const db = openWorkHubDb(dbPath);

  // Explicit Owner bootstrap (never fails open without a configured Owner account)
  const envUsername = process.env.WORKHUB_OWNER_USERNAME?.trim();
  const envPassword = process.env.WORKHUB_OWNER_PASSWORD;
  const bootstrapOwner =
    options.bootstrapOwner ??
    (envUsername && envPassword
      ? {
          ownerId: process.env.WORKHUB_OWNER_ID?.trim() || `owner_${envUsername}`,
          username: envUsername,
          displayName: process.env.WORKHUB_OWNER_DISPLAY_NAME?.trim() || envUsername,
          password: envPassword,
          paperclipUserRef: process.env.WORKHUB_PAPERCLIP_USER_REF?.trim() || null,
        }
      : null);

  if (bootstrapOwner) {
    const pwHash = hashPassword(bootstrapOwner.password);
    const now = new Date().toISOString();
    withImmediateTransaction(db, () => {
      db.prepare(
        `INSERT INTO owner_accounts (owner_id, username, display_name, password_hash, paperclip_user_ref, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_id) DO UPDATE SET
           username = excluded.username,
           display_name = excluded.display_name,
           password_hash = excluded.password_hash,
           paperclip_user_ref = excluded.paperclip_user_ref,
           disabled_at = NULL`
      ).run(
        bootstrapOwner.ownerId,
        bootstrapOwner.username,
        bootstrapOwner.displayName ?? bootstrapOwner.username,
        pwHash,
        bootstrapOwner.paperclipUserRef ?? null,
        now
      );
    });
  } else {
    const activeOwners = db
      .prepare("SELECT count(*) AS cnt FROM owner_accounts WHERE disabled_at IS NULL")
      .get().cnt;
    if (activeOwners === 0) {
      db.close();
      throw new Error(
        "No active Owner account configured. Provide bootstrapOwner or WORKHUB_OWNER_USERNAME + WORKHUB_OWNER_PASSWORD."
      );
    }
  }

  const paperclip = new PaperclipClient(paperclipUrl);
  const service = new WorkHubService({ db, paperclip, staleTtlMs, maxProducerSeqJump });

  const webIndexPath = path.resolve(__dirname, "../web/index.html");
  const webAppJsPath = path.resolve(__dirname, "../web/app.js");
  const webCssPath = path.resolve(__dirname, "../web/styles.css");

  function writeSafeLog(entry) {
    // Never log request body, Authorization header, cookies, passwords, or tokens
    const safeLine = JSON.stringify({
      ts: new Date().toISOString(),
      method: entry.method,
      path: entry.path,
      status: entry.status,
      outcome: entry.outcome,
      ...(entry.principalId ? { principalId: entry.principalId } : {}),
      ...(entry.eventId ? { eventId: entry.eventId } : {}),
      ...(entry.eventType ? { eventType: entry.eventType } : {}),
    });
    appendFileSync(logPath, `${safeLine}\n`, "utf8");
  }

  function resolveClock(req) {
    if (allowTestClock) {
      const override = req.headers["x-workhub-test-now"];
      if (typeof override === "string" && override.trim()) {
        const ms = Date.parse(override.trim());
        if (Number.isFinite(ms)) {
          return { nowMs: ms, nowIso: new Date(ms).toISOString() };
        }
      }
    }
    const nowMs = Date.now();
    return { nowMs, nowIso: new Date(nowMs).toISOString() };
  }

  function sendJson(res, status, payload, extraHeaders = {}) {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    });
    res.end(JSON.stringify(payload));
  }

  function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
    return new Promise((resolve, reject) => {
      let total = 0;
      const chunks = [];
      req.on("data", (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          reject(Object.assign(new Error("payload_too_large"), { status: 413 }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (chunks.length === 0) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          reject(Object.assign(new Error("invalid_json"), { status: 400 }));
        }
      });
      req.on("error", reject);
    });
  }

  function extractBearer(req) {
    const auth = req.headers.authorization;
    if (typeof auth === "string" && auth.startsWith("Bearer ")) {
      return auth.slice("Bearer ".length).trim();
    }
    return null;
  }

  function authenticateOwner(req, nowMs) {
    // Explicit same-origin Bearer / x-workhub-owner-session only; cookies are NEVER issued or accepted
    let rawToken = null;
    const bearer = extractBearer(req);
    if (bearer !== null) {
      if (!bearer.startsWith("wh_own_")) {
        return { ok: false, status: 403, error: "external_token_forbidden_on_owner_route" };
      }
      rawToken = bearer;
    } else {
      const headerToken = req.headers["x-workhub-owner-session"];
      if (typeof headerToken === "string" && headerToken.trim()) {
        const trimmed = headerToken.trim();
        if (trimmed.startsWith("wh_ext_")) {
          return { ok: false, status: 403, error: "external_token_forbidden_on_owner_route" };
        }
        rawToken = trimmed;
      }
    }
    if (!rawToken) {
      return { ok: false, status: 401, error: "owner_authentication_required" };
    }
    const tokenHash = hashToken(rawToken);
    const row = db
      .prepare(
        `SELECT s.owner_session_id, s.owner_id, s.expires_at, s.revoked_at,
                a.username, a.display_name, a.paperclip_user_ref, a.disabled_at
         FROM owner_sessions s
         JOIN owner_accounts a ON a.owner_id = s.owner_id
         WHERE s.session_token_hash = ?`
      )
      .get(tokenHash);

    if (!row) {
      return { ok: false, status: 401, error: "invalid_owner_session" };
    }
    if (row.revoked_at) {
      return { ok: false, status: 401, error: "owner_session_revoked" };
    }
    if (row.disabled_at) {
      return { ok: false, status: 403, error: "owner_account_disabled" };
    }
    if (Date.parse(row.expires_at) <= nowMs) {
      return { ok: false, status: 401, error: "owner_session_expired" };
    }
    return {
      ok: true,
      ownerId: row.owner_id,
      username: row.username,
      displayName: row.display_name,
      paperclipUserRef: row.paperclip_user_ref,
      ownerSessionId: row.owner_session_id,
    };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${host}:${port}`);
    const pathname = url.pathname;
    const method = req.method ?? "GET";
    const { nowMs, nowIso } = resolveClock(req);

    try {
      if (method === "GET" && pathname === "/") {
        const html = readFileSync(webIndexPath, "utf8");
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": CSP_HEADER,
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        });
        res.end(html);
        writeSafeLog({ method, path: pathname, status: 200, outcome: "ui_served" });
        return;
      }

      if (method === "GET" && pathname === "/app.js") {
        const js = readFileSync(webAppJsPath, "utf8");
        res.writeHead(200, {
          "content-type": "application/javascript; charset=utf-8",
          "content-security-policy": CSP_HEADER,
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        });
        res.end(js);
        return;
      }

      if (method === "GET" && pathname === "/styles.css") {
        const css = readFileSync(webCssPath, "utf8");
        res.writeHead(200, {
          "content-type": "text/css; charset=utf-8",
          "content-security-policy": CSP_HEADER,
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        });
        res.end(css);
        return;
      }

      if (method === "GET" && pathname === "/favicon.ico") {
        res.writeHead(204, { "cache-control": "no-store" });
        res.end();
        return;
      }

      // Minimal public health probe only (no business data, no Paperclip internals)
      if (method === "GET" && pathname === "/v1/health") {
        sendJson(res, 200, {
          status: "ok",
          service: "workhub-extension",
          version: "0.1.1",
          dbReady: true,
          managedMode: "disabled",
        });
        writeSafeLog({ method, path: pathname, status: 200, outcome: "health_ok" });
        return;
      }

      // Explicit Owner Login (fail-closed, verifies password hash)
      if (method === "POST" && pathname === "/v1/owner/login") {
        const bearer = extractBearer(req);
        if (bearer) {
          sendJson(res, 403, { error: "external_token_forbidden_on_owner_route" });
          writeSafeLog({ method, path: pathname, status: 403, outcome: "external_token_rejected_on_login" });
          return;
        }
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const username = typeof body?.username === "string" ? body.username.trim() : "";
        const password = typeof body?.password === "string" ? body.password : "";
        if (!username || !password) {
          sendJson(res, 400, { error: "username_and_password_required" });
          writeSafeLog({ method, path: pathname, status: 400, outcome: "missing_credentials" });
          return;
        }
        const account = db
          .prepare("SELECT * FROM owner_accounts WHERE username = ?")
          .get(username);
        if (!account || account.disabled_at || !verifyPassword(password, account.password_hash)) {
          sendJson(res, 401, { error: "invalid_owner_credentials" });
          writeSafeLog({ method, path: pathname, status: 401, outcome: "invalid_owner_credentials" });
          return;
        }
        const sessionToken = generateOwnerSessionToken();
        const sessionTokenHash = hashToken(sessionToken);
        const ownerSessionId = `ownsess_${randomUUID()}`;
        const expiresAt = new Date(nowMs + ownerSessionTtlMs).toISOString();

        withImmediateTransaction(db, () => {
          db.prepare(
            `INSERT INTO owner_sessions (owner_session_id, owner_id, session_token_hash, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?)`
          ).run(ownerSessionId, account.owner_id, sessionTokenHash, nowIso, expiresAt);
        });

        sendJson(res, 200, {
          authenticated: true,
          sessionId: ownerSessionId,
          sessionToken,
          expiresAt,
          owner: {
            ownerId: account.owner_id,
            username: account.username,
            displayName: account.display_name,
            paperclipUserRef: account.paperclip_user_ref,
          },
        });
        writeSafeLog({
          method,
          path: pathname,
          status: 200,
          outcome: "owner_logged_in",
          principalId: account.owner_id,
        });
        return;
      }

      // External Agent / AI Reviewer report endpoint (Session-scoped Bearer token)
      const extEventsMatch = pathname.match(/^\/v1\/sessions\/([^/]+)\/events$/);
      if (method === "POST" && extEventsMatch) {
        const sessionIdParam = decodeURIComponent(extEventsMatch[1]);
        const bearerToken = extractBearer(req);
        if (bearerToken && bearerToken.startsWith("wh_own_")) {
          sendJson(res, 403, { error: "owner_token_forbidden_on_external_route" });
          writeSafeLog({
            method,
            path: pathname,
            status: 403,
            outcome: "owner_token_forbidden_on_external_route",
          });
          return;
        }
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const result = service.ingestExternalEvent({ sessionIdParam, bearerToken, body, nowIso });
        if (result.ok) {
          sendJson(res, result.status, result.data);
          writeSafeLog({
            method,
            path: pathname,
            status: result.status,
            outcome: result.data.idempotent ? "idempotent_replay" : "event_recorded",
            principalId: result.data.event?.actor?.principalId,
            eventId: result.data.event?.eventId,
            eventType: result.data.event?.eventType,
          });
        } else {
          sendJson(res, result.status, {
            error: result.error,
            ...(result.details ? { details: result.details } : {}),
          });
          writeSafeLog({
            method,
            path: pathname,
            status: result.status,
            outcome: result.error,
            eventId: typeof body?.eventId === "string" ? body.eventId : undefined,
            eventType: typeof body?.eventType === "string" ? body.eventType : undefined,
          });
        }
        return;
      }

      // All business data & Owner control routes below REQUIRE valid Owner Session
      const ownerAuth = authenticateOwner(req, nowMs);
      if (!ownerAuth.ok) {
        sendJson(res, ownerAuth.status, { error: ownerAuth.error });
        writeSafeLog({ method, path: pathname, status: ownerAuth.status, outcome: ownerAuth.error });
        return;
      }

      if (method === "GET" && pathname === "/v1/owner/me") {
        sendJson(res, 200, {
          authenticated: true,
          sessionId: ownerAuth.ownerSessionId,
          owner: {
            ownerId: ownerAuth.ownerId,
            username: ownerAuth.username,
            displayName: ownerAuth.displayName,
            paperclipUserRef: ownerAuth.paperclipUserRef,
          },
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/owner/logout") {
        withImmediateTransaction(db, () => {
          db.prepare("UPDATE owner_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE owner_session_id = ?").run(
            nowIso,
            ownerAuth.ownerSessionId
          );
        });
        sendJson(res, 200, { loggedOut: true, sessionId: ownerAuth.ownerSessionId });
        writeSafeLog({
          method,
          path: pathname,
          status: 200,
          outcome: "owner_logged_out",
          principalId: ownerAuth.ownerId,
        });
        return;
      }

      const revokeOwnerSessMatch = pathname.match(/^\/v1\/owner\/sessions\/([^/]+)\/revoke$/);
      if (method === "POST" && revokeOwnerSessMatch) {
        const targetSessId = decodeURIComponent(revokeOwnerSessMatch[1]);
        const row = db
          .prepare("SELECT owner_session_id, owner_id FROM owner_sessions WHERE owner_session_id = ?")
          .get(targetSessId);
        if (!row) {
          sendJson(res, 404, { error: "owner_session_not_found" });
          return;
        }
        withImmediateTransaction(db, () => {
          db.prepare("UPDATE owner_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE owner_session_id = ?").run(
            nowIso,
            targetSessId
          );
        });
        sendJson(res, 200, { revoked: true, sessionId: targetSessId });
        writeSafeLog({
          method,
          path: pathname,
          status: 200,
          outcome: "owner_session_revoked",
          principalId: ownerAuth.ownerId,
        });
        return;
      }

      if (method === "GET" && pathname === "/v1/status") {
        const statusPayload = await service.getAuthenticatedStatus({ nowMs });
        sendJson(res, 200, { ...statusPayload, ownerId: ownerAuth.ownerId });
        return;
      }

      if (method === "GET" && pathname === "/v1/issues") {
        const companiesRes = await paperclip.listCompanies();
        if (!companiesRes.ok) {
          const cached = db.prepare("SELECT * FROM task_snapshots ORDER BY fetched_at DESC").all();
          sendJson(res, 200, { paperclipReachable: false, issues: cached });
          return;
        }
        const allIssues = [];
        for (const c of Array.isArray(companiesRes.json) ? companiesRes.json : []) {
          const issRes = await paperclip.listCompanyIssues(c.id);
          if (issRes.ok && Array.isArray(issRes.json)) {
            for (const iss of issRes.json) {
              allIssues.push({ ...iss, companyName: c.name });
            }
          }
        }
        sendJson(res, 200, { paperclipReachable: true, issues: allIssues });
        return;
      }

      if (method === "POST" && pathname === "/v1/sessions") {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const result = await service.registerSession({ body, ownerActorId: ownerAuth.ownerId, nowIso });
        sendJson(res, result.status, result.ok ? result.data : { error: result.error });
        writeSafeLog({
          method,
          path: pathname,
          status: result.status,
          outcome: result.ok ? "session_registered" : result.error,
          principalId: ownerAuth.ownerId,
        });
        return;
      }

      const revokeMatch = pathname.match(/^\/v1\/sessions\/([^/]+)\/revoke$/);
      if (method === "POST" && revokeMatch) {
        const sessionId = decodeURIComponent(revokeMatch[1]);
        const result = service.revokeSession({ sessionId, nowIso });
        sendJson(res, result.status, result.ok ? result.data : { error: result.error });
        writeSafeLog({
          method,
          path: pathname,
          status: result.status,
          outcome: result.ok ? "session_revoked" : result.error,
          principalId: ownerAuth.ownerId,
        });
        return;
      }

      const reauthMatch = pathname.match(/^\/v1\/sessions\/([^/]+)\/reauthorize$/);
      if (method === "POST" && reauthMatch) {
        const sessionId = decodeURIComponent(reauthMatch[1]);
        const result = service.reauthorizeSession({ sessionId, ownerActorId: ownerAuth.ownerId, nowIso });
        sendJson(res, result.status, result.ok ? result.data : { error: result.error });
        writeSafeLog({
          method,
          path: pathname,
          status: result.status,
          outcome: result.ok ? "session_reauthorized" : result.error,
          principalId: ownerAuth.ownerId,
        });
        return;
      }

      const issueRunsMatch = pathname.match(/^\/v1\/issues\/([^/]+)\/external-runs$/);
      if (method === "GET" && issueRunsMatch) {
        const issueId = decodeURIComponent(issueRunsMatch[1]);
        const result = await service.getIssueExternalRuns({ issueId, nowMs, nowIso });
        sendJson(res, result.status, result.data);
        writeSafeLog({
          method,
          path: pathname,
          status: result.status,
          outcome: "issue_runs_fetched",
          principalId: ownerAuth.ownerId,
        });
        return;
      }

      const humanEvtMatch = pathname.match(/^\/v1\/issues\/([^/]+)\/human-events$/);
      if (method === "POST" && humanEvtMatch) {
        const issueId = decodeURIComponent(humanEvtMatch[1]);
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const result = await service.recordHumanTaskEvent({
          issueId,
          ownerActorId: ownerAuth.ownerId,
          body,
          nowIso,
        });
        sendJson(res, result.status, result.ok ? result.data : { error: result.error, details: result.details });
        writeSafeLog({
          method,
          path: pathname,
          status: result.status,
          outcome: result.ok ? "human_event_recorded" : result.error,
          principalId: ownerAuth.ownerId,
          eventId: typeof body?.eventId === "string" ? body.eventId : undefined,
          eventType: typeof body?.eventType === "string" ? body.eventType : undefined,
        });
        return;
      }

      const reviewMatch = pathname.match(/^\/v1\/artifact-versions\/([^/]+)\/reviews$/);
      if (method === "POST" && reviewMatch) {
        const versionId = decodeURIComponent(reviewMatch[1]);
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const result = service.recordHumanDecision({
          kind: "review",
          versionId,
          ownerActorId: ownerAuth.ownerId,
          body,
          nowIso,
        });
        sendJson(res, result.status, result.ok ? result.data : { error: result.error, details: result.details });
        writeSafeLog({
          method,
          path: pathname,
          status: result.status,
          outcome: result.ok ? "human_review_recorded" : result.error,
          principalId: ownerAuth.ownerId,
        });
        return;
      }

      const approvalMatch = pathname.match(/^\/v1\/artifact-versions\/([^/]+)\/approvals$/);
      if (method === "POST" && approvalMatch) {
        const versionId = decodeURIComponent(approvalMatch[1]);
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const result = service.recordHumanDecision({
          kind: "approval",
          versionId,
          ownerActorId: ownerAuth.ownerId,
          body,
          nowIso,
        });
        sendJson(res, result.status, result.ok ? result.data : { error: result.error, details: result.details });
        writeSafeLog({
          method,
          path: pathname,
          status: result.status,
          outcome: result.ok ? "human_approval_recorded" : result.error,
          principalId: ownerAuth.ownerId,
        });
        return;
      }

      const reviewAndApproveMatch = pathname.match(/^\/v1\/artifact-versions\/([^/]+)\/review-and-approve$/);
      if (method === "POST" && reviewAndApproveMatch) {
        const versionId = decodeURIComponent(reviewAndApproveMatch[1]);
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const result = service.recordHumanReviewAndApprove({
          versionId,
          ownerActorId: ownerAuth.ownerId,
          body,
          nowIso,
        });
        sendJson(res, result.status, result.ok ? result.data : { error: result.error, details: result.details });
        writeSafeLog({
          method,
          path: pathname,
          status: result.status,
          outcome: result.ok ? "human_review_and_approve_recorded" : result.error,
          principalId: ownerAuth.ownerId,
        });
        return;
      }

      if (method === "GET" && pathname === "/v1/workbench") {
        const wb = await service.getWorkbench({ nowMs, nowIso });
        sendJson(res, 200, { ...wb, ownerId: ownerAuth.ownerId });
        return;
      }

      if (method === "GET" && pathname === "/v1/agents") {
        sendJson(res, 200, service.getAgentsInventory({ nowMs }));
        return;
      }

      if (method === "GET" && pathname === "/v1/timeline") {
        const issueId = url.searchParams.get("issueId") || undefined;
        const limit = url.searchParams.get("limit") || undefined;
        sendJson(res, 200, service.getTimeline({ issueId, limit }));
        return;
      }

      if (method === "POST" && pathname === "/v1/workspaces") {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const name = typeof body?.name === "string" ? body.name.trim() : "";
        if (!name) {
          sendJson(res, 400, { error: "workspace_name_required" });
          return;
        }
        const pcRes = await paperclip.createCompany({ name, budgetMonthlyCents: 0 });
        sendJson(res, pcRes.ok ? 201 : pcRes.unreachable ? 503 : pcRes.status, pcRes.ok ? pcRes.json : { error: pcRes.json?.error ?? "paperclip_error" });
        writeSafeLog({ method, path: pathname, status: pcRes.status || 503, outcome: pcRes.ok ? "workspace_created" : "workspace_create_failed", principalId: ownerAuth.ownerId });
        return;
      }

      if (method === "POST" && pathname === "/v1/projects") {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const companyId = typeof body?.companyId === "string" ? body.companyId.trim() : "";
        const name = typeof body?.name === "string" ? body.name.trim() : "";
        const status = typeof body?.status === "string" && body.status.trim() ? body.status.trim() : "in_progress";
        if (!companyId || !name) {
          sendJson(res, 400, { error: "companyId_and_name_required" });
          return;
        }
        const pcRes = await paperclip.createProject(companyId, { name, status });
        sendJson(res, pcRes.ok ? 201 : pcRes.unreachable ? 503 : pcRes.status, pcRes.ok ? pcRes.json : { error: pcRes.json?.error ?? "paperclip_error" });
        writeSafeLog({ method, path: pathname, status: pcRes.status || 503, outcome: pcRes.ok ? "project_created" : "project_create_failed", principalId: ownerAuth.ownerId });
        return;
      }

      if (method === "POST" && pathname === "/v1/issues") {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const companyId = typeof body?.companyId === "string" ? body.companyId.trim() : "";
        const title = typeof body?.title === "string" ? body.title.trim() : "";
        if (!companyId || !title) {
          sendJson(res, 400, { error: "companyId_and_title_required" });
          return;
        }
        const status = typeof body?.status === "string" && body.status.trim() ? body.status.trim() : "todo";
        const assigneeUserId =
          typeof body?.assigneeUserId === "string" && body.assigneeUserId.trim()
            ? body.assigneeUserId.trim()
            : status === "in_progress"
              ? ownerAuth.paperclipUserRef || "local-board"
              : undefined;
        const pcPayload = {
          title,
          status,
          priority: typeof body?.priority === "string" && body.priority.trim() ? body.priority.trim() : "medium",
          ...(typeof body?.projectId === "string" && body.projectId.trim() ? { projectId: body.projectId.trim() } : {}),
          ...(typeof body?.description === "string" && body.description.trim() ? { description: body.description.trim() } : {}),
          ...(assigneeUserId ? { assigneeUserId } : {}),
        };
        const pcRes = await paperclip.createIssue(companyId, pcPayload);
        if (!pcRes.ok) {
          sendJson(res, pcRes.unreachable ? 503 : pcRes.status, { error: pcRes.json?.error ?? "paperclip_error" });
          return;
        }
        if (body?.category || body?.stageLabel || body?.nextAction) {
          await service.updateTaskMeta({
            issueId: pcRes.json.id,
            ownerActorId: ownerAuth.ownerId,
            body,
            nowIso,
          });
        } else {
          await service.resolveIssueSnapshot(pcRes.json.id, "human_owner", nowIso, { persistCache: "if_managed" });
        }
        sendJson(res, 201, pcRes.json);
        writeSafeLog({ method, path: pathname, status: 201, outcome: "issue_created", principalId: ownerAuth.ownerId });
        return;
      }

      const patchIssueMatch = pathname.match(/^\/v1\/issues\/([^/]+)$/);
      if (method === "PATCH" && patchIssueMatch) {
        const issueId = decodeURIComponent(patchIssueMatch[1]);
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const pcPatch = {};
        if (typeof body?.title === "string" && body.title.trim()) pcPatch.title = body.title.trim();
        if (typeof body?.status === "string" && body.status.trim()) {
          pcPatch.status = body.status.trim();
          if (pcPatch.status === "in_progress" && body?.assigneeUserId === undefined) {
            pcPatch.assigneeUserId = ownerAuth.paperclipUserRef || "local-board";
          }
        }
        if (body?.projectId === null) {
          pcPatch.projectId = null;
        } else if (typeof body?.projectId === "string" && body.projectId.trim()) {
          pcPatch.projectId = body.projectId.trim();
        }
        if (typeof body?.priority === "string" && body.priority.trim()) pcPatch.priority = body.priority.trim();
        if (body?.assigneeUserId !== undefined) pcPatch.assigneeUserId = body.assigneeUserId;

        let pcIssue = null;
        if (Object.keys(pcPatch).length > 0) {
          const pcRes = await paperclip.patchIssue(issueId, pcPatch);
          if (!pcRes.ok) {
            sendJson(res, pcRes.unreachable ? 503 : pcRes.status, { error: pcRes.json?.error ?? "paperclip_error" });
            return;
          }
          pcIssue = pcRes.json;
        }
        let taskMeta = null;
        if (body?.category !== undefined || body?.stageLabel !== undefined || body?.nextAction !== undefined) {
          const metaRes = await service.updateTaskMeta({ issueId, ownerActorId: ownerAuth.ownerId, body, nowIso });
          if (!metaRes.ok) {
            sendJson(res, metaRes.status, { error: metaRes.error });
            return;
          }
          taskMeta = metaRes.data;
        } else {
          await service.resolveIssueSnapshot(issueId, "human_owner", nowIso, { persistCache: "if_managed" });
        }
        sendJson(res, 200, { issue: pcIssue, taskMeta });
        writeSafeLog({ method, path: pathname, status: 200, outcome: "issue_updated", principalId: ownerAuth.ownerId });
        return;
      }

      const partMatch = pathname.match(/^\/v1\/issues\/([^/]+)\/participants$/);
      if (method === "POST" && partMatch) {
        const issueId = decodeURIComponent(partMatch[1]);
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const result = await service.linkParticipant({ issueId, ownerActorId: ownerAuth.ownerId, body, nowIso });
        sendJson(res, result.status, result.ok ? result.data : { error: result.error });
        writeSafeLog({ method, path: pathname, status: result.status, outcome: result.ok ? "participant_linked" : result.error, principalId: ownerAuth.ownerId });
        return;
      }

      const revPartMatch = pathname.match(/^\/v1\/participants\/([^/]+)\/revoke$/);
      if (method === "POST" && revPartMatch) {
        const bindingId = decodeURIComponent(revPartMatch[1]);
        const result = service.revokeParticipant({ bindingId, nowIso });
        sendJson(res, result.status, result.ok ? result.data : { error: result.error });
        return;
      }

      if (method === "GET" && pathname === "/v1/inbox") {
        sendJson(res, 200, service.getInbox({ nowMs }));
        return;
      }

      if (method === "POST" && pathname === "/v1/inbox/read-all") {
        const result = service.markAllInboxRead(nowMs, nowIso);
        sendJson(res, result.status, result.data);
        return;
      }

      const readInboxMatch = pathname.match(/^\/v1\/inbox\/(.+)\/read$/);
      if (method === "POST" && readInboxMatch) {
        const itemKey = decodeURIComponent(readInboxMatch[1]);
        const result = service.markInboxRead(itemKey, nowIso);
        sendJson(res, result.status, result.data);
        return;
      }

      if (method === "GET" && pathname === "/v1/traces/export") {
        const companyId = url.searchParams.get("companyId") || undefined;
        const allowUnverifiedReadonly =
          url.searchParams.get("readonly") === "1" || url.searchParams.get("unverified") === "1";
        const result = await service.exportTraceBundle({ companyId, nowIso, allowUnverifiedReadonly });
        if (!result.ok) {
          sendJson(res, result.status, {
            error: result.error,
            ...(result.details ? { details: result.details } : {}),
          });
          writeSafeLog({
            method,
            path: pathname,
            status: result.status,
            outcome: result.error,
            principalId: ownerAuth.ownerId,
          });
          return;
        }
        const bundle = result.data;
        const extra =
          url.searchParams.get("download") === "1"
            ? {
                "content-disposition": `attachment; filename="workhub-backup-${nowIso.slice(0, 19).replace(/[:T]/g, "-")}.json"`,
              }
            : {};
        sendJson(res, 200, bundle, extra);
        writeSafeLog({
          method,
          path: pathname,
          status: 200,
          outcome: "trace_exported",
          principalId: ownerAuth.ownerId,
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/traces/restore/validate") {
        const body = await readJsonBody(req, 2 * 1024 * 1024);
        const result = await service.validateRestoreBundle(body);
        if (result.ok) {
          const { parsedEvents: _omit, metaByKey: _omitMeta, ...summary } = result.data;
          sendJson(res, 200, summary);
        } else {
          sendJson(res, result.status, {
            valid: false,
            error: result.error,
            ...(result.section ? { section: result.section } : {}),
            ...(result.conflicts ? { conflicts: result.conflicts } : {}),
            ...(result.details ? { details: result.details } : {}),
            ...(result.schemaErrors ? { schemaErrors: result.schemaErrors } : {}),
          });
        }
        return;
      }

      if (method === "POST" && pathname === "/v1/traces/restore/apply") {
        const body = await readJsonBody(req, 2 * 1024 * 1024);
        const result = await service.applyRestoreBundle(body);
        sendJson(res, result.status, result.ok ? result.data : { error: result.error, conflicts: result.conflicts, details: result.details });
        return;
      }

      if (method === "POST" && pathname === "/v1/admin/backup") {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const backupPath =
          typeof body.backupPath === "string" && body.backupPath.trim()
            ? body.backupPath.trim()
            : path.join(path.dirname(dbPath), `workhub-backup-${Date.now()}.sqlite`);
        backupWorkHubSqlite(db, backupPath);
        sendJson(res, 200, { ok: true, backupPath });
        writeSafeLog({
          method,
          path: pathname,
          status: 200,
          outcome: "sqlite_backup_created",
          principalId: ownerAuth.ownerId,
        });
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      const status = typeof err?.status === "number" ? err.status : 500;
      const error = status === 500 ? "internal_error" : err.message;
      sendJson(res, status, { error });
      writeSafeLog({ method, path: pathname, status, outcome: error });
    }
  });

  return {
    server,
    db,
    service,
    async start() {
      await new Promise((resolve) => server.listen(port, host, resolve));
      return { host, port, url: `http://${host}:${port}` };
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      db.close();
    },
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
) {
  let instanceId = process.env.WORKHUB_INSTANCE_ID || "default";
  const idx = process.argv.indexOf("--instance-id");
  if (idx !== -1 && process.argv[idx + 1]) {
    instanceId = process.argv[idx + 1];
  }
  const tokIdx = process.argv.indexOf("--launch-token");
  const launchToken = tokIdx !== -1 && process.argv[tokIdx + 1] ? process.argv[tokIdx + 1] : process.env.WORKHUB_LAUNCH_TOKEN || "";
  const srv = createWorkHubServer();
  const info = await srv.start();
  console.log(
    `WorkHub Extension Service [${instanceId}] listening on ${info.url} (managedMode=disabled, auth=owner_required${
      launchToken ? `, launchToken=${launchToken}` : ""
    })`
  );
}
