export class PaperclipClient {
  constructor(baseUrl = process.env.PAPERCLIP_URL ?? "http://127.0.0.1:3100") {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  async fetchJson(route, opts = {}) {
    const controller = new AbortController();
    const timeoutMs = Number(opts.timeoutMs ?? 10_000);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}${route}`, {
        method: opts.method ?? "GET",
        headers: opts.body !== undefined ? { "content-type": "application/json" } : undefined,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: controller.signal,
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = { raw: text };
      }
      return { ok: res.ok, status: res.status, json };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        unreachable: true,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async getHealth() {
    return this.fetchJson("/api/health");
  }

  async getIssue(issueId) {
    return this.fetchJson(`/api/issues/${encodeURIComponent(issueId)}`);
  }

  async listCompanyIssues(companyId) {
    return this.fetchJson(`/api/companies/${encodeURIComponent(companyId)}/issues`);
  }

  async listCompanyProjects(companyId) {
    return this.fetchJson(`/api/companies/${encodeURIComponent(companyId)}/projects`);
  }

  async listCompanies() {
    return this.fetchJson("/api/companies");
  }

  // Owner-only workspace/project/task orchestration proxies (NEVER reachable via external agent tokens)
  async createCompany(body) {
    return this.fetchJson("/api/companies", { method: "POST", body });
  }

  async createProject(companyId, body) {
    return this.fetchJson(`/api/companies/${encodeURIComponent(companyId)}/projects`, { method: "POST", body });
  }

  async createIssue(companyId, body) {
    return this.fetchJson(`/api/companies/${encodeURIComponent(companyId)}/issues`, { method: "POST", body });
  }

  async patchIssue(issueId, body) {
    return this.fetchJson(`/api/issues/${encodeURIComponent(issueId)}`, { method: "PATCH", body });
  }
}

export function buildTaskContextSnapshot(issue, role, snapshotAt) {
  const title = typeof issue.title === "string" ? issue.title : "Untitled Issue";
  const description = typeof issue.description === "string" ? issue.description.trim() : "";
  const goal = description ? `${title}\n${description}`.slice(0, 4000) : title.slice(0, 4000);
  const criteriaLines = description
    ? description
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .slice(0, 50)
        .map((line) => line.slice(0, 1000))
    : [title.slice(0, 1000)];
  return {
    goal,
    acceptanceCriteria: criteriaLines.length > 0 ? criteriaLines : [title.slice(0, 1000)],
    role,
    snapshotAt,
  };
}
