import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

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

async function postJson(route, headers, body) {
  const res = await fetch(`${baseUrl}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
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
  console.log(JSON.stringify(json, null, 2));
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
  await postJson("/v1/owner/login", {}, { username, password });
} else if (cmd === "report") {
  const sessionId = args["session-id"] ?? process.env.WORKHUB_SESSION_ID;
  const token = readSecretFromEnvOrFile({
    flagName: "token",
    fileFlagName: "token-file",
    envName: "WORKHUB_TOKEN",
    fileEnvName: "WORKHUB_TOKEN_FILE",
    args,
  });
  const runId = args["run-id"] ?? process.env.WORKHUB_RUN_ID ?? `run_${randomUUID().slice(0, 8)}`;
  const seq = Number(args.seq ?? 1);
  const rawStatus = String(args.status ?? "running");
  const summary = typeof args.summary === "string" ? args.summary : undefined;
  const eventId = args["event-id"] ?? `evt_cli_${randomUUID()}`;
  const occurredAt = args["occurred-at"] ?? new Date().toISOString();

  if (!sessionId || !token) {
    console.error("Missing --session-id / WORKHUB_SESSION_ID or WORKHUB_TOKEN / --token-file");
    process.exit(2);
  }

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

  await postJson(`/v1/sessions/${encodeURIComponent(sessionId)}/events`, { authorization: `Bearer ${token}` }, body);
} else if (cmd === "publish-artifact") {
  const sessionId = args["session-id"] ?? process.env.WORKHUB_SESSION_ID;
  const token = readSecretFromEnvOrFile({
    flagName: "token",
    fileFlagName: "token-file",
    envName: "WORKHUB_TOKEN",
    fileEnvName: "WORKHUB_TOKEN_FILE",
    args,
  });
  const runId = args["run-id"] ?? process.env.WORKHUB_RUN_ID;
  const seq = Number(args.seq ?? 1);
  const label = args.label;
  if (!sessionId || !token || !runId || !label) {
    console.error("Usage: workhub publish-artifact --session-id <id> --run-id <id> --seq <n> --label <text> (with WORKHUB_TOKEN or --token-file)");
    process.exit(2);
  }
  await postJson(
    `/v1/sessions/${encodeURIComponent(sessionId)}/events`,
    { authorization: `Bearer ${token}` },
    {
      eventId: args["event-id"] ?? `evt_art_${randomUUID()}`,
      runId,
      producerSeq: seq,
      occurredAt: new Date().toISOString(),
      eventType: "external.artifact.published",
      artifactMetadata: {
        ...(args["artifact-version"] ? { artifactVersionId: args["artifact-version"] } : {}),
        label,
        ...(args.sha256 ? { sha256: args.sha256 } : {}),
      },
      payload: args["artifact-version"] ? { artifactVersionId: args["artifact-version"] } : {},
    }
  );
} else if (cmd === "progress") {
  const issueId = args.task ?? args["issue-id"];
  const ownerSession = readSecretFromEnvOrFile({
    flagName: "owner-session",
    fileFlagName: "owner-session-file",
    envName: "WORKHUB_OWNER_SESSION",
    fileEnvName: "WORKHUB_OWNER_SESSION_FILE",
    args,
  });
  const summary = args.summary;
  if (!issueId || !ownerSession || !summary) {
    console.error("Usage: workhub progress --task <issueId> --summary <text> (with WORKHUB_OWNER_SESSION or --owner-session-file)");
    process.exit(2);
  }
  await postJson(
    `/v1/issues/${encodeURIComponent(issueId)}/human-events`,
    { "x-workhub-owner-session": ownerSession },
    {
      eventId: args["event-id"] ?? `evt_hum_${randomUUID()}`,
      occurredAt: new Date().toISOString(),
      eventType: "human.task.progress_recorded",
      payload: { summary, ...(args["status-note"] ? { statusNote: args["status-note"] } : {}) },
    }
  );
} else {
  console.log("AI WorkHub CLI Prototype\nCommands: login | report | publish-artifact | progress");
}
