---
name: workhub-report
description: Report external AI task lifecycle updates (started, progress, blocked, artifact published, waiting review, AI review, completed) to AI WorkHub via the External Session Bridge CLI without handling Owner credentials.
---

# AI WorkHub Active Reporting Skill (`workhub-report`)

Use this skill when an external AI tool (such as **Antigravity** or **Codex-Astra**) has been assigned an **External Session** (`WORKHUB_SESSION_ID`) and a scoped **External Agent Token** (`wh_ext_...` stored in a file or environment variable) on a Paperclip/WorkHub task.

## Security & Role Rules

1. **Never pass secrets as CLI arguments**: Always pass the token via `--token-file <path>` or `WORKHUB_TOKEN` / `WORKHUB_TOKEN_FILE`. Passing `--token <secret>` exits immediately with code `2`.
2. **Never request or store Human Owner credentials**: `wh_own_...` credentials and Paperclip native writes belong strictly to the Human Owner.
3. **Always increment `--seq` monotonically per `--run-id`**: Keep a strictly increasing integer sequence (`1, 2, 3, ...`) for all events within a single `runId`.
4. **Respect role boundaries**:
   - `executor` sessions report `started`, `running`/`waiting`/`blocked`/`completed`, `publish-artifact`, and `waiting_review`.
   - `ai_reviewer` sessions report `ai-review` (`go | conditional_go | no_go`) and cannot submit human approvals.

## Reporting Lifecycle Steps (Windows `workhub.cmd`)

Assume `WORKHUB_URL=http://127.0.0.1:3210` (or pass `--url http://127.0.0.1:3210`), `<sessionId>`, `<runId>`, and `<tokenFile>`:

### 1. Start Execution (`seq=1`)
```powershell
D:\Workspace\AIWorkHub\workhub\bin\workhub.cmd report `
  --session-id <sessionId> --token-file <tokenFile> `
  --run-id <runId> --seq 1 --status started
```

### 2. Report Progress / Waiting / Blocked
```powershell
D:\Workspace\AIWorkHub\workhub\bin\workhub.cmd report `
  --session-id <sessionId> --token-file <tokenFile> `
  --run-id <runId> --seq 2 --status blocked `
  --summary "Need Owner clarification on design threshold"
```

### 3. Publish Deliverable Artifact (`--file` computes SHA-256 locally)
```powershell
D:\Workspace\AIWorkHub\workhub\bin\workhub.cmd publish-artifact `
  --session-id <sessionId> --token-file <tokenFile> `
  --run-id <runId> --seq 3 `
  --artifact-version art-v1 --label "Synthesis Deliverable v1" `
  --file .\deliverable.md
```

### 4. Request Human Review (`waiting_review`)
```powershell
D:\Workspace\AIWorkHub\workhub\bin\workhub.cmd report `
  --session-id <sessionId> --token-file <tokenFile> `
  --run-id <runId> --seq 4 --status waiting_review `
  --artifact-version art-v1 --summary "Ready for Owner inspection"
```

### 5. Complete Execution (`completed` -> canonical `completed_reported`)
```powershell
D:\Workspace\AIWorkHub\workhub\bin\workhub.cmd report `
  --session-id <sessionId> --token-file <tokenFile> `
  --run-id <runId> --seq 5 --status completed `
  --summary "Draft deliverable complete and waiting in Inbox"
```

### 6. Independent AI Reviewer Opinion (`ai_reviewer` session only)
```powershell
D:\Workspace\AIWorkHub\workhub\bin\workhub.cmd ai-review `
  --session-id <reviewerSessionId> --token-file <reviewerTokenFile> `
  --run-id rev-run-1 --seq 1 `
  --artifact-version art-v1 --recommendation go `
  --summary "Verified checks and invariants pass"
```
