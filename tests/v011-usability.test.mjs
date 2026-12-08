import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import { createWorkHubServer } from "../src/server.mjs";
import { createTestWorkspace, PAPERCLIP_URL, WORKHUB_CMD, WORKHUB_ROOT } from "./test-helpers.mjs";

const execFileAsync = promisify(execFile);
const PAPERCLIP_SOURCE_DIR =
  process.env.PAPERCLIP_SOURCE_DIR ?? "D:/Workspace/AIWorkHub/phase0/evidence/paperclip-source-v2026.1202.0";
const coreRequire = createRequire(path.join(PAPERCLIP_SOURCE_DIR, "package.json"));
const { chromium } = coreRequire("@playwright/test");

const TEST_DIR = createTestWorkspace("v011-usability-");
const DOCS_OUT_DIR = process.env.WORKHUB_E2E_OUTPUT_DIR
  ? path.resolve(process.env.WORKHUB_E2E_OUTPUT_DIR)
  : path.join(WORKHUB_ROOT, "docs");
const SCREENSHOTS_DIR = path.join(DOCS_OUT_DIR, "screenshots");
const EVIDENCE_DIR = path.join(DOCS_OUT_DIR, "evidence");
mkdirSync(SCREENSHOTS_DIR, { recursive: true });
mkdirSync(EVIDENCE_DIR, { recursive: true });

const DB_PATH = path.join(TEST_DIR, "v011.sqlite");
const LOG_PATH = path.join(TEST_DIR, "v011.log");
const REPORT_OUT = path.join(EVIDENCE_DIR, "v011-usability-report.json");

const OWNER = {
  ownerId: "owner_v011_test",
  username: "v011owner",
  displayName: "V0.1.1 测试管理员",
  password: "v011-synthetic-owner-pass-2026",
  paperclipUserRef: "local-board",
};

const srv = createWorkHubServer({
  port: 3257,
  host: "127.0.0.1",
  dbPath: DB_PATH,
  logPath: LOG_PATH,
  paperclipUrl: PAPERCLIP_URL,
  bootstrapOwner: OWNER,
});
await srv.start();
const BASE_URL = "http://127.0.0.1:3257";

let browser;
const httpErrors = [];
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1340, height: 920 } });
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE_URL });
  const page = await ctx.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  let browserOwnerToken = null;
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(m.text());
  });
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  page.on("response", async (r) => {
    if (r.status() >= 400 && !r.url().endsWith("/v1/owner/me")) {
      let bodyText = "";
      try {
        bodyText = await r.text();
      } catch {}
      httpErrors.push(`${r.status()} ${r.url()} -> ${bodyText}`);
    }
    if (r.url() === `${BASE_URL}/v1/owner/login`) {
      try {
        const j = await r.json();
        if (j?.sessionToken) browserOwnerToken = j.sessionToken;
      } catch {}
    }
  });

  // 1. Default Simplified Chinese + zero unsolicited localStorage write
  await page.goto(BASE_URL);
  await page.locator("#login-username").waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.lang), "zh-CN");
  assert.equal(await page.locator('[data-i18n="login.title"]').innerText(), "Owner 管理员登录");
  assert.equal(await page.evaluate(() => window.localStorage.length), 0);
  assert.equal(await page.evaluate(() => window.sessionStorage.length), 0);
  assert.equal(await page.evaluate(() => document.cookie), "");

  // 2. Bilingual toggle persistence (saves ONLY workhub_ui_lang, zero credentials)
  await page.locator('[data-testid="lang-toggle"]').click();
  assert.equal(await page.evaluate(() => document.documentElement.lang), "en");
  assert.equal(await page.locator('[data-i18n="login.title"]').innerText(), "Human Owner Sign-In");
  const storageEn = await page.evaluate(() => ({ ...window.localStorage }));
  assert.deepEqual(storageEn, { workhub_ui_lang: "en" });

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("#login-username").waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.lang), "en");

  await page.locator('[data-testid="lang-toggle"]').click();
  assert.equal(await page.evaluate(() => document.documentElement.lang), "zh-CN");
  assert.equal(await page.locator('[data-i18n="login.title"]').innerText(), "Owner 管理员登录");
  assert.deepEqual(await page.evaluate(() => ({ ...window.localStorage })), { workhub_ui_lang: "zh" });

  // 3. Sign in & create Workspace / Project / Task using workflow template
  await page.locator("#login-username").fill(OWNER.username);
  await page.locator("#login-password").fill(OWNER.password);
  await page.locator("#login-submit").click();
  await page.locator("#workspace-grid").waitFor({ state: "visible" });
  assert.ok(browserOwnerToken?.startsWith("wh_own_"));

  await page.locator('[data-testid="nav-projects"]').click();
  const wsName = `个人科研工作区 ${Date.now()}`;
  await page.locator("#ws-name").fill(wsName);
  await page.locator("#ws-submit").click();
  await page.locator("#proj-feedback").getByText(`工作区已创建: ${wsName}`).waitFor();

  await page.locator("#proj-company").selectOption({ label: wsName });
  await page.locator("#proj-name").fill("V0.1.1 易用性验证项目");
  await page.locator("#proj-submit").click();
  await page.locator("#proj-feedback").getByText("项目已创建: V0.1.1 易用性验证项目").waitFor();

  await page.locator("#task-company").selectOption({ label: wsName });
  const projOptVal = await page.locator("#task-project option").evaluateAll(
    (opts, targetLabel) => (opts.find((o) => o.textContent.trim() === targetLabel) ?? {}).value ?? "",
    `${wsName} / V0.1.1 易用性验证项目`
  );
  assert.ok(projOptVal);
  await page.locator("#task-project").selectOption(projOptVal);

  // Pick workflow template dev_review -> verifies auto-fill + hint
  await page.locator('[data-testid="task-template-select"]').selectOption("dev_review");
  assert.equal(await page.locator("#task-category").inputValue(), "development");
  assert.equal(await page.locator('[data-testid="task-stage-input"]').inputValue(), "规划");
  assert.ok((await page.locator("#task-next-action").inputValue()).length > 0);
  await page.locator("#task-template-hint").getByText("推荐角色").waitFor();

  const taskTitle = "完成多工具协同闭环并生成中文交付报告";
  await page.locator("#task-title").fill(taskTitle);
  const [createIssueResp] = await Promise.all([
    page.waitForResponse((r) => r.url() === `${BASE_URL}/v1/issues` && r.request().method() === "POST"),
    page.locator("#task-submit").click(),
  ]);
  const createdTask = await createIssueResp.json();
  const createdTaskId = createdTask.id;
  await page.locator("#task-feedback").getByText(taskTitle).waitFor();

  // 4. Multi-tool presets: ChatGPT (Web) participant + Codex CLI session + Gemini (Web) session + Astra ai_reviewer
  await page.locator("#part-task-id").selectOption(createdTaskId);
  await page.locator('[data-testid="part-tool-preset"]').selectOption("chatgpt-web");
  assert.equal(await page.locator("#part-tool").inputValue(), "ChatGPT (Web)");
  assert.equal(await page.locator("#part-principal").inputValue(), "chatgpt-web");
  assert.equal(await page.locator("#part-role").inputValue(), "planner");
  await page.locator("#part-submit").click();
  await page.locator("#part-feedback").getByText("已绑定参与者 chatgpt-web (planner)").waitFor();

  // Codex local CLI session
  await page.locator("#sess-task-id").selectOption(createdTaskId);
  await page.locator('[data-testid="sess-tool-preset"]').selectOption("codex");
  assert.equal(await page.locator("#sess-tool").inputValue(), "codex");
  await page.locator("#sess-tier-hint").getByText("CLI 主动汇报").waitFor();
  await page.locator("#sess-workdir").fill(TEST_DIR);
  await page.locator("#sess-deliverable").fill("artifacts/v011-deliverable.md");
  await page.locator("#sess-submit").click();
  await page.locator("#sess-token-output pre.token-box").waitFor();
  const codexTokBox = await page.locator("#sess-token-output pre.token-box").innerText();
  const codexSessId = codexTokBox.match(/WORKHUB_SESSION_ID=(\S+)/)[1];
  const codexToken = codexTokBox.match(/WORKHUB_TOKEN=(\S+)/)[1];
  const codexTokFile = path.join(TEST_DIR, "codex-exec.token");
  writeFileSync(codexTokFile, codexToken, "utf8");

  // One-click copy reporting prompt right after creation -> MUST contain no plaintext token
  await page.locator('[data-testid="sess-copy-prompt-btn"]').click();
  const copiedPrompt = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(copiedPrompt.includes(BASE_URL));
  assert.ok(copiedPrompt.includes(codexSessId));
  assert.ok(copiedPrompt.includes("SKILL.md"));
  assert.ok(copiedPrompt.includes('--token-file "D:\\Workspace\\AIWorkHub\\prod-v0.1\\credentials\\'));
  assert.equal(copiedPrompt.includes(codexToken), false);
  assert.equal(/\bwh_(ext|own)_/.test(copiedPrompt), false);

  // Gemini (Web) session with external https URL
  await page.locator("#sess-task-id").selectOption(createdTaskId);
  await page.locator('[data-testid="sess-tool-preset"]').selectOption("gemini-web");
  assert.equal(await page.locator("#sess-tool").inputValue(), "gemini-web");
  await page.locator("#sess-tier-hint").getByText("网页链接 / 人工同步").waitFor();
  await page.locator("#sess-url").fill("https://gemini.google.com/app/v011-demo");
  await page.locator("#sess-submit").click();
  await page.locator("#sess-token-output pre.token-box").waitFor();
  assert.equal(await page.locator('[data-testid="sess-copy-prompt-btn"]').count(), 0);

  // Bind Codex AI Reviewer session so Inbox gets complete multi-party state
  await page.locator("#sess-task-id").selectOption(createdTaskId);
  await page.locator("#sess-tool").fill("codex");
  await page.locator("#sess-role").selectOption("ai_reviewer");
  await page.locator("#sess-principal").fill("codex-astra");
  await page.locator("#sess-agent").fill("astra-reviewer");
  await page.locator("#sess-url").fill("");
  await page.locator("#sess-submit").click();
  await page.locator("#sess-token-output pre.token-box").waitFor();
  const revTokBox = await page.locator("#sess-token-output pre.token-box").innerText();
  const revSessId = revTokBox.match(/WORKHUB_SESSION_ID=(\S+)/)[1];
  const revToken = revTokBox.match(/WORKHUB_TOKEN=(\S+)/)[1];
  const revTokFile = path.join(TEST_DIR, "astra-rev.token");
  writeFileSync(revTokFile, revToken, "utf8");

  await page.screenshot({ path: path.join(SCREENSHOTS_DIR, "v011-zh-projects-tasks.png"), fullPage: true });

  // Active CLI reporting (Codex executor + Codex AI reviewer)
  const delivFile = path.join(TEST_DIR, "v011-deliverable.md");
  writeFileSync(delivFile, "# V0.1.1 易用性升级验证交付物\n", "utf8");
  await execFileAsync("cmd.exe", [
    "/c",
    WORKHUB_CMD,
    "report",
    "--url",
    BASE_URL,
    "--session-id",
    codexSessId,
    "--token-file",
    codexTokFile,
    "--run-id",
    "run-codex-v011",
    "--seq",
    "1",
    "--status",
    "started",
  ]);
  await execFileAsync("cmd.exe", [
    "/c",
    WORKHUB_CMD,
    "publish-artifact",
    "--url",
    BASE_URL,
    "--session-id",
    codexSessId,
    "--token-file",
    codexTokFile,
    "--run-id",
    "run-codex-v011",
    "--seq",
    "2",
    "--artifact-version",
    "art-v011-1",
    "--label",
    "V0.1.1 中文界面验收报告初稿",
    "--file",
    delivFile,
  ]);
  await execFileAsync("cmd.exe", [
    "/c",
    WORKHUB_CMD,
    "report",
    "--url",
    BASE_URL,
    "--session-id",
    codexSessId,
    "--token-file",
    codexTokFile,
    "--run-id",
    "run-codex-v011",
    "--seq",
    "3",
    "--status",
    "waiting_review",
    "--artifact-version",
    "art-v011-1",
    "--summary",
    "已完成中文界面及快捷交互初稿，等待评审",
  ]);
  await execFileAsync("cmd.exe", [
    "/c",
    WORKHUB_CMD,
    "ai-review",
    "--url",
    BASE_URL,
    "--session-id",
    revSessId,
    "--token-file",
    revTokFile,
    "--run-id",
    "run-rev-v011",
    "--seq",
    "1",
    "--artifact-version",
    "art-v011-1",
    "--recommendation",
    "go",
    "--summary",
    "V0.1.1 五项易用性升级自测通过",
  ]);

  // 5. Inspect Agents & Tools (tier badges, safe external link, copy buttons)
  await page.locator('[data-testid="nav-agents"]').click();
  await page.locator("#agents-table-wrap").getByText("CLI 主动汇报").first().waitFor();
  await page.locator("#agents-table-wrap").getByText("网页链接 / 人工同步").first().waitFor();
  await page.locator("#agents-table-wrap").getByText("工具主动汇报").first().waitFor();
  const webLinkHref = await page.locator('#agents-table-wrap a[target="_blank"]').first().getAttribute("href");
  assert.equal(webLinkHref, "https://gemini.google.com/app/v011-demo");
  await page.screenshot({ path: path.join(SCREENSHOTS_DIR, "v011-zh-agents-tools.png"), fullPage: true });

  // 6. Inspect Inbox & Approvals (Chinese action labels)
  await page.locator('[data-testid="nav-inbox"]').click();
  await page.locator("#inbox-refresh-btn").click();
  await page.locator("#full-inbox-wrap").getByText("审查通过并批准").first().waitFor();
  await page.screenshot({ path: path.join(SCREENSHOTS_DIR, "v011-zh-inbox-approval.png"), fullPage: true });

  // 7. Back on Dashboard: verify stage stepper, copy task context (token-free), and quick backfill + stage update
  await page.locator('[data-testid="nav-dashboard"]').click();
  await page.locator('[data-testid="stage-stepper"]').waitFor();
  await page.locator('[data-testid="stage-stepper"] .stage-step.current').getByText("规划").waitFor();

  await page.locator('[data-testid="copy-task-context-btn"]').click();
  const copiedContext = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(copiedContext.includes(taskTitle));
  assert.ok(copiedContext.includes("规划"));
  assert.ok(copiedContext.includes("ChatGPT (Web)"));
  assert.ok(copiedContext.includes("Gemini (Web)"));
  assert.equal(/\bwh_(ext|own)_/.test(copiedContext), false);

  await page.locator('[data-testid="prog-participant-select"]').selectOption("chatgpt-web");
  assert.equal(await page.locator("#prog-note").inputValue(), "chatgpt-web");
  await page.locator("#prog-summary").fill("已将 ChatGPT 网页端方案评审结论回填并交接实现");
  await page.locator('[data-testid="prog-stage-input"]').fill("实现");
  await page.locator('[data-testid="prog-next-action-input"]').fill("等待 Owner 批准首版交付物");
  await page.locator("#handoff-submit").click();

  await page.locator("#prog-feedback").getByText("已记录任务交接").waitFor();
  await page.locator('[data-testid="stage-stepper"] .stage-step.current').getByText("实现").waitFor();
  await page.locator("#issues-list").getByText("交接 -> chatgpt-web").first().waitFor();
  await page.screenshot({ path: path.join(SCREENSHOTS_DIR, "v011-zh-dashboard.png"), fullPage: true });

  // 8. Inspect Timeline & Backup in Chinese
  await page.locator('[data-testid="nav-timeline"]').click();
  await page.locator("#timeline-table-wrap").getByText("human.task.handoff_recorded").first().waitFor();
  await page.screenshot({ path: path.join(SCREENSHOTS_DIR, "v011-zh-timeline-backup.png"), fullPage: true });

  // Final security & health assertions
  const finalStorage = await page.evaluate(() => ({
    localStorageKeys: Object.keys(window.localStorage),
    workhubUiLang: window.localStorage.getItem("workhub_ui_lang"),
    sessionStorageLen: window.sessionStorage.length,
    docCookie: document.cookie,
  }));
  assert.deepEqual(finalStorage.localStorageKeys, ["workhub_ui_lang"]);
  assert.equal(finalStorage.sessionStorageLen, 0);
  assert.equal(finalStorage.docCookie, "");
  assert.equal(httpErrors.length, 0, `HTTP errors: ${JSON.stringify(httpErrors)}`);
  assert.equal(consoleErrors.length, 0, `Console errors: ${JSON.stringify(consoleErrors)}`);
  assert.equal(pageErrors.length, 0, `Page errors: ${JSON.stringify(pageErrors)}`);

  const hb = await (await fetch(`${PAPERCLIP_URL}/api/companies/${createdTask.companyId}/heartbeat-runs`)).json();
  assert.equal(hb.length, 0);

  const report = {
    verifiedAt: new Date().toISOString(),
    version: "0.1.1",
    browser: browser.version(),
    paperclipHeartbeatRuns: hb.length,
    createdTaskId,
    codexSessId,
    revSessId,
    defaultLang: "zh-CN",
    storageAfterTest: finalStorage,
    promptSecretsLeaked: /\bwh_(ext|own)_/.test(copiedPrompt) || /\bwh_(ext|own)_/.test(copiedContext),
    consoleErrorsCount: consoleErrors.length,
    pageErrorsCount: pageErrors.length,
    httpErrorsCount: httpErrors.length,
    screenshots: [
      path.join(SCREENSHOTS_DIR, "v011-zh-dashboard.png"),
      path.join(SCREENSHOTS_DIR, "v011-zh-projects-tasks.png"),
      path.join(SCREENSHOTS_DIR, "v011-zh-agents-tools.png"),
      path.join(SCREENSHOTS_DIR, "v011-zh-inbox-approval.png"),
      path.join(SCREENSHOTS_DIR, "v011-zh-timeline-backup.png"),
    ],
    pass: true,
  };
  writeFileSync(REPORT_OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (err) {
  console.error("V0.1.1 USABILITY TEST FAILED:", httpErrors);
  throw err;
} finally {
  if (browser) await browser.close();
  await srv.close();
}
