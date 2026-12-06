import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hashPassword } from "../src/auth.mjs";
import { openWorkHubDb, withImmediateTransaction } from "../src/db.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const args = {};
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i].startsWith("--")) {
    const k = argv[i].slice(2);
    const v = argv[i + 1];
    if (!v || v.startsWith("--")) args[k] = true;
    else {
      args[k] = v;
      i += 1;
    }
  }
}

if (typeof args.password === "string") {
  console.error("Refusing plaintext --password CLI arg. Use WORKHUB_OWNER_PASSWORD or --password-file <path>.");
  process.exit(2);
}

const username = String(args.username ?? process.env.WORKHUB_OWNER_USERNAME ?? "owner").trim();
const displayName = String(args["display-name"] ?? process.env.WORKHUB_OWNER_DISPLAY_NAME ?? username).trim();
const ownerId = String(args["owner-id"] ?? process.env.WORKHUB_OWNER_ID ?? `owner_${username}`).trim();
const dbPath = path.resolve(String(args.db ?? process.env.WORKHUB_DB_PATH ?? path.resolve(__dirname, "../data/workhub.sqlite")));
const pwFile = args["password-file"] ?? process.env.WORKHUB_OWNER_PASSWORD_FILE;
const password = pwFile ? readFileSync(path.resolve(String(pwFile)), "utf8").trim() : process.env.WORKHUB_OWNER_PASSWORD;

if (!username || !password) {
  console.error("Usage: node scripts/init-owner.mjs --username <user> (with WORKHUB_OWNER_PASSWORD or --password-file <path>)");
  process.exit(2);
}

const db = openWorkHubDb(dbPath);
try {
  const pwHash = hashPassword(password);
  const now = new Date().toISOString();
  withImmediateTransaction(db, () => {
    db.prepare(
      `INSERT INTO owner_accounts (owner_id, username, display_name, password_hash, paperclip_user_ref, created_at)
       VALUES (?, ?, ?, ?, 'local-board', ?)
       ON CONFLICT(owner_id) DO UPDATE SET
         username = excluded.username,
         display_name = excluded.display_name,
         password_hash = excluded.password_hash,
         disabled_at = NULL`
    ).run(ownerId, username, displayName, pwHash, now);
  });
  console.log(JSON.stringify({ initialized: true, ownerId, username, displayName, dbPath }, null, 2));
} finally {
  db.close();
}
