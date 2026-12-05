import { log } from "../log";
import type { AdfDoc } from "./adf";

// Writes retry only on 429/503 (not processed by Jira), so a retry never duplicates a comment or link.

export interface JiraAuth {
  baseUrl: string;
  email: string;
  apiToken: string;
}

export interface JiraClientOptions {
  maxAttempts?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export class JiraError extends Error {
  override name = "JiraError";
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly method: string,
    readonly path: string,
    readonly responseBody: unknown,
  ) {
    super(message);
  }
}

export interface JiraIssueType {
  id: string;
  name: string;
  subtask?: boolean;
}

export interface JiraProject {
  id: string;
  key: string;
  name: string;
  style?: string;
  projectTypeKey?: string;
  issueTypes?: JiraIssueType[];
}

export interface JiraLinkType {
  id: string;
  name: string;
  inward: string;
  outward: string;
}

export interface JiraIssueLink {
  id: string;
  type: { name: string };
  inwardIssue?: { key: string };
  outwardIssue?: { key: string };
}

export interface JiraIssue {
  id: string;
  key: string;
  fields: {
    summary?: string;
    labels?: string[];
    description?: unknown;
    status?: { name: string; statusCategory?: { key: string } };
    issuelinks?: JiraIssueLink[];
    [field: string]: unknown;
  };
}

export interface JiraComment {
  id: string;
  body: unknown;
  created?: string;
}

export interface JiraTransition {
  id: string;
  name: string;
  to: { name: string; statusCategory?: { key: string } };
}

export interface BulkCreateResult {
  issues: { id: string; key: string }[];
  errors: {
    status?: number;
    failedElementNumber: number;
    elementErrors?: { errorMessages?: string[]; errors?: Record<string, string> };
  }[];
}

type Query = Record<string, string | number | boolean | undefined>;

const RETRYABLE_READ = new Set([429, 500, 502, 503, 504]);
const RETRYABLE_WRITE = new Set([429, 503]);

export class JiraClient {
  readonly baseUrl: string;
  private readonly authHeader: string;
  private readonly maxAttempts: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  requestCount = 0;

  constructor(auth: JiraAuth, options: JiraClientOptions = {}) {
    this.baseUrl = auth.baseUrl.replace(/\/+$/, "");
    this.authHeader = "Basic " + Buffer.from(`${auth.email}:${auth.apiToken}`).toString("base64");
    this.maxAttempts = options.maxAttempts ?? 6;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async request<T>(method: string, path: string, opts: { query?: Query; body?: unknown } = {}): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const isRead = method === "GET";
    const retryable = isRead ? RETRYABLE_READ : RETRYABLE_WRITE;

    for (let attempt = 1; ; attempt++) {
      let response: Response;
      try {
        this.requestCount++;
        response = await this.fetchImpl(url, {
          method,
          headers: {
            Authorization: this.authHeader,
            Accept: "application/json",
            ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (isRead && attempt < this.maxAttempts) {
          const wait = backoffMs(attempt);
          log.warn(`Jira ${method} ${path}: network error (${reason}); retry ${attempt} in ${wait} ms`);
          await this.sleep(wait);
          continue;
        }
        throw new JiraError(`Jira ${method} ${path} failed: ${reason}`, undefined, method, path, undefined);
      }

      if (response.ok) {
        if (response.status === 204) return undefined as T;
        const text = await response.text();
        return (text ? JSON.parse(text) : undefined) as T;
      }

      const bodyText = await response.text().catch(() => "");
      if (retryable.has(response.status) && attempt < this.maxAttempts) {
        const wait = retryAfterMs(response.headers.get("retry-after")) ?? backoffMs(attempt);
        log.warn(`Jira ${method} ${path}: HTTP ${response.status}; retry ${attempt} in ${wait} ms`);
        await this.sleep(wait);
        continue;
      }
      let parsed: unknown = bodyText;
      try {
        parsed = bodyText ? JSON.parse(bodyText) : undefined;
      } catch {
        /* keep raw text */
      }
      throw new JiraError(
        `Jira ${method} ${path} returned HTTP ${response.status}: ${summarizeError(parsed)}`,
        response.status,
        method,
        path,
        parsed,
      );
    }
  }

  myself(): Promise<{ accountId: string; displayName?: string; emailAddress?: string }> {
    return this.request("GET", "/rest/api/3/myself");
  }

  getProject(key: string): Promise<JiraProject> {
    return this.request("GET", `/rest/api/3/project/${encodeURIComponent(key)}`);
  }

  async getIssueLinkTypes(): Promise<JiraLinkType[]> {
    const res = await this.request<{ issueLinkTypes: JiraLinkType[] }>("GET", "/rest/api/3/issueLinkType");
    return res.issueLinkTypes;
  }

  /** Max 50 per call. Partial failures are returned, not thrown. */
  async bulkCreateIssues(issueUpdates: { fields: Record<string, unknown> }[]): Promise<BulkCreateResult> {
    if (issueUpdates.length > 50) throw new Error("bulkCreateIssues accepts at most 50 issues per call");
    try {
      const res = await this.request<Partial<BulkCreateResult>>("POST", "/rest/api/3/issue/bulk", {
        body: { issueUpdates },
      });
      return { issues: res?.issues ?? [], errors: res?.errors ?? [] };
    } catch (err) {
      // When every element fails Jira answers 400 with the same shape.
      if (err instanceof JiraError && err.status === 400 && isBulkResult(err.responseBody)) {
        return { issues: err.responseBody.issues ?? [], errors: err.responseBody.errors ?? [] };
      }
      throw err;
    }
  }

  addComment(issueKey: string, body: AdfDoc): Promise<{ id: string }> {
    return this.request("POST", `/rest/api/3/issue/${encodeURIComponent(issueKey)}/comment`, { body: { body } });
  }

  async listComments(issueKey: string, pageSize = 100): Promise<JiraComment[]> {
    const all: JiraComment[] = [];
    for (let startAt = 0; ; ) {
      const page = await this.request<{ comments: JiraComment[]; total: number; startAt: number }>(
        "GET",
        `/rest/api/3/issue/${encodeURIComponent(issueKey)}/comment`,
        { query: { startAt, maxResults: pageSize, orderBy: "created" } },
      );
      all.push(...page.comments);
      startAt += page.comments.length;
      if (page.comments.length === 0 || startAt >= page.total) break;
    }
    return all;
  }

  async countComments(issueKey: string): Promise<number> {
    const page = await this.request<{ total: number }>(
      "GET",
      `/rest/api/3/issue/${encodeURIComponent(issueKey)}/comment`,
      { query: { startAt: 0, maxResults: 1 } },
    );
    return page.total;
  }

  createIssueLink(typeName: string, inwardKey: string, outwardKey: string): Promise<void> {
    return this.request("POST", "/rest/api/3/issueLink", {
      body: { type: { name: typeName }, inwardIssue: { key: inwardKey }, outwardIssue: { key: outwardKey } },
    });
  }

  getIssue(issueKey: string, fields: string[]): Promise<JiraIssue> {
    return this.request("GET", `/rest/api/3/issue/${encodeURIComponent(issueKey)}`, {
      query: { fields: fields.join(",") },
    });
  }

  async getTransitions(issueKey: string): Promise<JiraTransition[]> {
    const res = await this.request<{ transitions: JiraTransition[] }>(
      "GET",
      `/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`,
    );
    return res.transitions;
  }

  transitionIssue(issueKey: string, transitionId: string): Promise<void> {
    return this.request("POST", `/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`, {
      body: { transition: { id: transitionId } },
    });
  }

  async searchPage(
    jql: string,
    fields: string[],
    maxResults: number,
    pageToken?: string,
  ): Promise<{ issues: JiraIssue[]; nextPageToken?: string }> {
    const page = await this.request<{ issues: JiraIssue[]; nextPageToken?: string; isLast?: boolean }>(
      "GET",
      "/rest/api/3/search/jql",
      { query: { jql, fields: fields.join(","), maxResults, nextPageToken: pageToken } },
    );
    return { issues: page.issues, nextPageToken: page.isLast === true ? undefined : page.nextPageToken };
  }

  async searchAll(jql: string, fields: string[], pageSize = 100): Promise<JiraIssue[]> {
    const all: JiraIssue[] = [];
    let nextPageToken: string | undefined;
    do {
      const page = await this.searchPage(jql, fields, pageSize, nextPageToken);
      all.push(...page.issues);
      nextPageToken = page.nextPageToken;
    } while (nextPageToken);
    return all;
  }
}

export function jqlString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function isBulkResult(body: unknown): body is Partial<BulkCreateResult> {
  return typeof body === "object" && body !== null && ("errors" in body || "issues" in body);
}

function backoffMs(attempt: number): number {
  const base = Math.min(30_000, 1000 * 2 ** (attempt - 1));
  return Math.round(base / 2 + Math.random() * (base / 2));
}

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(120_000, Math.ceil(seconds * 1000));
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.max(0, Math.min(120_000, date - Date.now()));
  return undefined;
}

function summarizeError(body: unknown): string {
  if (typeof body === "string") return body.slice(0, 300) || "(empty body)";
  if (body && typeof body === "object") {
    const b = body as { errorMessages?: string[]; errors?: Record<string, string>; message?: string };
    const parts = [
      ...(b.errorMessages ?? []),
      ...Object.entries(b.errors ?? {}).map(([k, v]) => `${k}: ${v}`),
      ...(b.message ? [b.message] : []),
    ];
    if (parts.length) return parts.join("; ").slice(0, 500);
    return JSON.stringify(body).slice(0, 300);
  }
  return "(no body)";
}
