import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        args[key] = true;
      } else {
        args[key] = next;
        i += 1;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function readSecretFromEnvOrFile({ flagName, fileFlagName, envName, fileEnvName, args }) {
  if (typeof args[flagName] === "string") {
    console.error(
      `Refusing plaintext --${flagName} CLI argument to avoid process-list credential leakage. Use ${envName} env var or --${fileFlagName} <path>.`
    );
    process.exit(2);
  }
  const filePath = args[fileFlagName] ?? process.env[fileEnvName];
  if (typeof filePath === "string" && filePath.trim()) {
    return readFileSync(filePath.trim(), "utf8").trim();
  }
  const envVal = process.env[envName];
  return typeof envVal === "string" && envVal.trim() ? envVal.trim() : null;
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0];
const baseUrl = (args.url ?? process.env.WORKHUB_URL ?? "http://127.0.0.1:3210").replace(/\/+$/, "");

async function requestJson(method, route, headers, body) {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    console.error(`HTTP ${res.status}:`, JSON.stringify(json));
    process.exit(1);
  }
  return json;
}

function getExternalSessionAuth() {
  const sessionId = args["session-id"] ?? process.env.WORKHUB_SESSION_ID;
  const token = readSecretFromEnvOrFile({
    flagName: "token",
    fileFlagName: "token-file",
    envName: "WORKHUB_TOKEN",
    fileEnvName: "WORKHUB_TOKEN_FILE",
    args,
  });
  if (!sessionId || !token) {
    console.error("Missing --session-id / WORKHUB_SESSION_ID or WORKHUB_TOKEN / --token-file");
    process.exit(2);
  }
  return { sessionId, token };
}

function getOwnerSessionToken() {
  const tok = readSecretFromEnvOrFile({
    flagName: "owner-session",
    fileFlagName: "owner-session-file",
    envName: "WORKHUB_OWNER_SESSION",
    fileEnvName: "WORKHUB_OWNER_SESSION_FILE",
    args,
  });
  if (!tok) {
    console.error("Missing WORKHUB_OWNER_SESSION or --owner-session-file");
    process.exit(2);
  }
  return tok;
}

if (cmd === "login") {
  const username = args.username ?? process.env.WORKHUB_OWNER_USERNAME;
  const password = readSecretFromEnvOrFile({
    flagName: "password",
    fileFlagName: "password-file",
    envName: "WORKHUB_OWNER_PASSWORD",
    fileEnvName: "WORKHUB_OWNER_PASSWORD_FILE",
    args,
  });
  if (!username || !password) {
    console.error("Usage: workhub login --username <user> (with WORKHUB_OWNER_PASSWORD or --password-file <path>)");
    process.exit(2);
  }
  const out = await requestJson("POST", "/v1/owner/login", {}, { username, password });
  console.log(JSON.stringify(out, null, 2));
} else if (cmd === "status") {
  const ownerToken = getOwnerSessionToken();
  const out = await requestJson("GET", "/v1/status", { authorization: `Bearer ${ownerToken}` });
  console.log(JSON.stringify(out, null, 2));
} else if (cmd === "report") {
  const { sessionId, token } = getExternalSessionAuth();
  const runId = args["run-id"] ?? process.env.WORKHUB_RUN_ID ?? `run_${randomUUID().slice(0, 8)}`;
  const seq = Number(args.seq ?? 1);
  const statusAlias = { completed: "completed_reported" };
  const rawStatus = statusAlias[String(args.status ?? "running")] ?? String(args.status ?? "running");
  const summary = typeof args.summary === "string" ? args.summary : undefined;
  const eventId = args["event-id"] ?? `evt_cli_${randomUUID()}`;
  const occurredAt = args["occurred-at"] ?? new Date().toISOString();

  let body;
  if (rawStatus === "waiting_review") {
    const artifactVersionId = args["artifact-version"];
    if (!artifactVersionId) {
      console.error("--status waiting_review requires --artifact-version <id>");
      process.exit(2);
    }
    body = {
      eventId,
      runId,
      producerSeq: seq,
      occurredAt,
      eventType: "external.review.requested",
      payload: {
        artifactVersionId,
        ...(summary ? { summary } : {}),
      },
    };
  } else if (rawStatus === "started") {
    body = {
      eventId,
      runId,
      producerSeq: seq,
      occurredAt,
      eventType: "external.run.started",
      payload: { runState: "running" },
    };
  } else {
    body = {
      eventId,
      runId,
      producerSeq: seq,
      occurredAt,
      eventType: "external.run.status_reported",
      payload: {
        runState: rawStatus,
        ...(summary ? { progressSummary: summary } : {}),
      },
    };
  }

  const sm = {};
  const tv = args["tool-version"] ?? process.env.WORKHUB_TOOL_VERSION;
  const mi = args["model-id"] ?? process.env.WORKHUB_MODEL_ID;
  const mv = args["model-version"] ?? process.env.WORKHUB_MODEL_VERSION;
  if (typeof tv === "string" && tv.trim()) sm.toolVersion = tv.trim();
  if (typeof mi === "string" && mi.trim()) sm.modelId = mi.trim();
  if (typeof mv === "string" && mv.trim()) sm.modelVersion = mv.trim();
  const sourceMetadataField = Object.keys(sm).length > 0 ? { sourceMetadata: sm } : {};

  const out = await requestJson(
    "POST",
    `/v1/sessions/${encodeURIComponent(sessionId)}/events`,
    { authorization: `Bearer ${token}` },
    { ...body, ...sourceMetadataField }
  );
  console.log(JSON.stringify(out, null, 2));
} else if (cmd === "publish-artifact") {
  const { sessionId, token } = getExternalSessionAuth();
  const runId = args["run-id"] ?? process.env.WORKHUB_RUN_ID;
  const seq = Number(args.seq ?? 1);
  const label = args.label;
  if (!runId || !label) {
    console.error(
      "Usage: workhub publish-artifact --session-id <id> --run-id <id> --seq <n> --label <text> [--file <path>] (with WORKHUB_TOKEN or --token-file)"
    );
    process.exit(2);
  }
  let computedSha = args.sha256;
  let mediaType = args["media-type"];
  if (typeof args.file === "string" && args.file.trim()) {
    const filePath = path.resolve(args.file.trim());
    const buf = readFileSync(filePath);
    computedSha = computedSha ?? createHash("sha256").update(buf).digest("hex");
    if (!mediaType) {
      if (filePath.endsWith(".md")) mediaType = "text/markdown";
      else if (filePath.endsWith(".json")) mediaType = "application/json";
      else if (filePath.endsWith(".txt")) mediaType = "text/plain";
    }
  }
  const smArt = {};
  const tvArt = args["tool-version"] ?? process.env.WORKHUB_TOOL_VERSION;
  const miArt = args["model-id"] ?? process.env.WORKHUB_MODEL_ID;
  const mvArt = args["model-version"] ?? process.env.WORKHUB_MODEL_VERSION;
  if (typeof tvArt === "string" && tvArt.trim()) smArt.toolVersion = tvArt.trim();
  if (typeof miArt === "string" && miArt.trim()) smArt.modelId = miArt.trim();
  if (typeof mvArt === "string" && mvArt.trim()) smArt.modelVersion = mvArt.trim();

  const out = await requestJson(
    "POST",
    `/v1/sessions/${encodeURIComponent(sessionId)}/events`,
    { authorization: `Bearer ${token}` },
    {
      eventId: args["event-id"] ?? `evt_art_${randomUUID()}`,
      runId,
      producerSeq: seq,
      occurredAt: args["occurred-at"] ?? new Date().toISOString(),
      eventType: "external.artifact.published",
      ...(Object.keys(smArt).length > 0 ? { sourceMetadata: smArt } : {}),
      artifactMetadata: {
        ...(args["artifact-version"] ? { artifactVersionId: args["artifact-version"] } : {}),
        label,
        ...(computedSha ? { sha256: computedSha } : {}),
        ...(mediaType ? { mediaType } : {}),
      },
      payload: args["artifact-version"] ? { artifactVersionId: args["artifact-version"] } : {},
    }
  );
  console.log(JSON.stringify(out, null, 2));
} else if (cmd === "ai-review") {
  const { sessionId, token } = getExternalSessionAuth();
  const runId = args["run-id"] ?? process.env.WORKHUB_RUN_ID ?? `rev_${randomUUID().slice(0, 8)}`;
  const artifactVersionId = args["artifact-version"];
  const recommendation = args.recommendation ?? "go";
  const summary = args.summary;
  if (!artifactVersionId || !summary) {
    console.error(
      "Usage: workhub ai-review --session-id <id> --artifact-version <id> --recommendation go|conditional_go|no_go --summary <text>"
    );
    process.exit(2);
  }
  const smRev = {};
  const tvRev = args["tool-version"] ?? process.env.WORKHUB_TOOL_VERSION;
  const miRev = args["model-id"] ?? process.env.WORKHUB_MODEL_ID;
  const mvRev = args["model-version"] ?? process.env.WORKHUB_MODEL_VERSION;
  if (typeof tvRev === "string" && tvRev.trim()) smRev.toolVersion = tvRev.trim();
  if (typeof miRev === "string" && miRev.trim()) smRev.modelId = miRev.trim();
  if (typeof mvRev === "string" && mvRev.trim()) smRev.modelVersion = mvRev.trim();

  const out = await requestJson(
    "POST",
    `/v1/sessions/${encodeURIComponent(sessionId)}/events`,
    { authorization: `Bearer ${token}` },
    {
      eventId: args["event-id"] ?? `evt_airev_${randomUUID()}`,
      runId,
      ...(args.seq !== undefined ? { producerSeq: Number(args.seq) } : {}),
      occurredAt: args["occurred-at"] ?? new Date().toISOString(),
      eventType: "ai.review.recorded",
      ...(Object.keys(smRev).length > 0 ? { sourceMetadata: smRev } : {}),
      payload: { artifactVersionId, recommendation, summary },
    }
  );
  console.log(JSON.stringify(out, null, 2));
} else if (cmd === "progress" || cmd === "handoff") {
  const issueId = args.task ?? args["issue-id"];
  const ownerSession = getOwnerSessionToken();
  const summary = args.summary;
  if (!issueId || !summary) {
    console.error(`Usage: workhub ${cmd} --task <issueId> --summary <text> (with WORKHUB_OWNER_SESSION or --owner-session-file)`);
    process.exit(2);
  }
  const eventType = cmd === "handoff" ? "human.task.handoff_recorded" : "human.task.progress_recorded";
  const payload =
    cmd === "handoff"
      ? { fromParticipant: args.from ?? "human_owner", toParticipant: args.to ?? "next-participant", summary }
      : { summary, ...(args["status-note"] ? { statusNote: args["status-note"] } : {}) };
  const out = await requestJson(
    "POST",
    `/v1/issues/${encodeURIComponent(issueId)}/human-events`,
    { authorization: `Bearer ${ownerSession}` },
    {
      eventId: args["event-id"] ?? `evt_hum_${randomUUID()}`,
      occurredAt: new Date().toISOString(),
      eventType,
      payload,
    }
  );
  console.log(JSON.stringify(out, null, 2));
} else if (cmd === "backup") {
  const ownerSession = getOwnerSessionToken();
  const outPath = args.out ? path.resolve(String(args.out)) : null;
  const bundle = await requestJson("GET", "/v1/traces/export", { authorization: `Bearer ${ownerSession}` });
  if (outPath) {
    writeFileSync(outPath, JSON.stringify(bundle, null, 2));
    console.log(JSON.stringify({ saved: outPath, events: bundle.manifest.eventCount, sha256: bundle.manifest.traceJsonlSha256 }, null, 2));
  } else {
    console.log(JSON.stringify(bundle, null, 2));
  }
} else if (cmd === "restore") {
  const ownerSession = getOwnerSessionToken();
  const filePath = args.file;
  if (!filePath) {
    console.error("Usage: workhub restore --file <bundle.json> [--validate-only] (with WORKHUB_OWNER_SESSION or --owner-session-file)");
    process.exit(2);
  }
  const bundle = JSON.parse(readFileSync(path.resolve(String(filePath)), "utf8"));
  const route = args["validate-only"] ? "/v1/traces/restore/validate" : "/v1/traces/restore/apply";
  const out = await requestJson("POST", route, { authorization: `Bearer ${ownerSession}` }, bundle);
  console.log(JSON.stringify(out, null, 2));
} else {
  console.log(
    "AI WorkHub CLI v0.1\nCommands: login | status | report | publish-artifact | ai-review | progress | handoff | backup | restore"
  );
}
