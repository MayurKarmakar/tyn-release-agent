/** In-memory Jira: the REST v3 subset used by the importer, verifier and tools. */
import { adfToText, type AdfDoc } from "../src/jira/adf";

interface FakeIssue {
  id: string;
  key: string;
  summary: string;
  labels: string[];
  description: unknown;
  status: string;
  comments: { id: string; body: AdfDoc; created: string }[];
}

interface FakeLink {
  id: string;
  type: string;
  inward: string;
  outward: string;
}

const STATUSES: Record<string, string> = { "To Do": "new", "In Progress": "indeterminate", Done: "done" };

export class FakeJira {
  issues = new Map<string, FakeIssue>();
  links: FakeLink[] = [];
  calls = 0;
  private seq = 0;
  private commentSeq = 0;
  /** Fail the next N POST comment calls with this HTTP status. */
  failComments: { remaining: number; status: number } = { remaining: 0, status: 500 };
  /** Fail the next N GET requests (those whose path matches, if given) with this HTTP status. */
  failReads: { remaining: number; status: number; match?: RegExp } = { remaining: 0, status: 503 };

  constructor(readonly projectKey = "TYNRA") {}

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    this.calls++;
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = url.pathname;
    const json = (status: number, payload?: unknown) =>
      new Response(payload === undefined ? null : JSON.stringify(payload), { status });

    if (method === "GET" && this.failReads.remaining > 0 && (this.failReads.match?.test(path) ?? true)) {
      this.failReads.remaining--;
      return json(this.failReads.status, { errorMessages: ["injected failure"] });
    }

    if (method === "GET" && path === "/rest/api/3/myself") return json(200, { accountId: "a1", displayName: "Importer" });
    if (method === "GET" && path === `/rest/api/3/project/${this.projectKey}`) {
      return json(200, {
        id: "10000",
        key: this.projectKey,
        name: "Release review",
        style: "next-gen",
        issueTypes: [
          { id: "1", name: "Task", subtask: false },
          { id: "2", name: "Subtask", subtask: true },
        ],
      });
    }
    if (method === "GET" && path.startsWith("/rest/api/3/project/")) return json(404, { errorMessages: ["No project"] });
    if (method === "GET" && path === "/rest/api/3/issueLinkType") {
      return json(200, { issueLinkTypes: [{ id: "10", name: "Relates", inward: "relates to", outward: "relates to" }] });
    }

    if (method === "POST" && path === "/rest/api/3/issue/bulk") {
      const issues = (body.issueUpdates as { fields: Record<string, any> }[]).map((u) => {
        const n = ++this.seq;
        const issue: FakeIssue = {
          id: String(10000 + n),
          key: `${this.projectKey}-${n}`,
          summary: u.fields.summary,
          labels: u.fields.labels,
          description: u.fields.description,
          status: "To Do",
          comments: [],
        };
        this.issues.set(issue.key, issue);
        return { id: issue.id, key: issue.key };
      });
      return json(201, { issues, errors: [] });
    }

    if (method === "GET" && path === "/rest/api/3/search/jql") {
      const jql = url.searchParams.get("jql") ?? "";
      const fields = (url.searchParams.get("fields") ?? "").split(",");
      const max = Number(url.searchParams.get("maxResults") ?? 50);
      const start = Number(url.searchParams.get("nextPageToken") ?? 0);
      const all = [...this.issues.values()].filter((i) => matchesJql(i, jql));
      const page = all.slice(start, start + max);
      const next = start + max < all.length ? String(start + max) : undefined;
      return json(200, {
        issues: page.map((i) => this.view(i, fields)),
        ...(next ? { nextPageToken: next, isLast: false } : { isLast: true }),
      });
    }

    const commentMatch = /^\/rest\/api\/3\/issue\/([^/]+)\/comment$/.exec(path);
    if (commentMatch) {
      const issue = this.issues.get(decodeURIComponent(commentMatch[1]!));
      if (!issue) return json(404, { errorMessages: ["Issue does not exist"] });
      if (method === "POST") {
        if (this.failComments.remaining > 0) {
          this.failComments.remaining--;
          return json(this.failComments.status, { errorMessages: ["injected failure"] });
        }
        const c = { id: String(++this.commentSeq), body: body.body, created: new Date().toISOString() };
        issue.comments.push(c);
        return json(201, c);
      }
      const startAt = Number(url.searchParams.get("startAt") ?? 0);
      const max = Math.min(Number(url.searchParams.get("maxResults") ?? 50), 50); // Jira may cap page size
      return json(200, {
        startAt,
        maxResults: max,
        total: issue.comments.length,
        comments: issue.comments.slice(startAt, startAt + max),
      });
    }

    if (method === "POST" && path === "/rest/api/3/issueLink") {
      this.links.push({ id: String(500 + this.links.length), type: body.type.name, inward: body.inwardIssue.key, outward: body.outwardIssue.key });
      return json(201);
    }

    const transMatch = /^\/rest\/api\/3\/issue\/([^/]+)\/transitions$/.exec(path);
    if (transMatch) {
      const issue = this.issues.get(decodeURIComponent(transMatch[1]!));
      if (!issue) return json(404, { errorMessages: ["Issue does not exist"] });
      const transitions = Object.entries(STATUSES).map(([name, cat], i) => ({
        id: String(11 + i),
        name,
        to: { name, statusCategory: { key: cat } },
      }));
      if (method === "GET") return json(200, { transitions });
      const t = transitions.find((x) => x.id === body.transition.id);
      if (!t) return json(400, { errorMessages: ["bad transition"] });
      issue.status = t.to.name;
      return json(204);
    }

    const issueMatch = /^\/rest\/api\/3\/issue\/([^/]+)$/.exec(path);
    if (method === "GET" && issueMatch) {
      const issue = this.issues.get(decodeURIComponent(issueMatch[1]!));
      if (!issue) return json(404, { errorMessages: ["Issue does not exist"] });
      return json(200, this.view(issue, (url.searchParams.get("fields") ?? "").split(",")));
    }

    return json(404, { errorMessages: [`fake: no route for ${method} ${path}`] });
  };

  private view(issue: FakeIssue, fields: string[]) {
    const f: Record<string, unknown> = {};
    if (fields.includes("summary")) f.summary = issue.summary;
    if (fields.includes("labels")) f.labels = issue.labels;
    if (fields.includes("description")) f.description = issue.description;
    if (fields.includes("status")) f.status = { name: issue.status, statusCategory: { key: STATUSES[issue.status] } };
    if (fields.includes("issuelinks")) {
      f.issuelinks = this.links
        .filter((l) => l.inward === issue.key || l.outward === issue.key)
        .map((l) =>
          l.outward === issue.key
            ? { id: l.id, type: { name: l.type }, inwardIssue: { key: l.inward } }
            : { id: l.id, type: { name: l.type }, outwardIssue: { key: l.outward } },
        );
    }
    return { id: issue.id, key: issue.key, fields: f };
  }
}

// Supports the JQL the code generates: labels =, labels in (...), text ~ "phrase".
function matchesJql(issue: FakeIssue, jql: string): boolean {
  for (const m of jql.matchAll(/labels = "([^"]+)"/g)) if (!issue.labels.includes(m[1]!)) return false;
  for (const m of jql.matchAll(/labels in \(([^)]*)\)/g)) {
    const wanted = [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!);
    if (!wanted.some((l) => issue.labels.includes(l))) return false;
  }
  const text = /text ~ "((?:[^"\\]|\\.)*)"/.exec(jql);
  if (text) {
    const phrase = text[1]!.replace(/\\"/g, '"').replace(/^"|"$/g, "").toLowerCase();
    const haystack = [issue.summary, adfToText(issue.description), ...issue.comments.map((c) => adfToText(c.body))]
      .join("\n")
      .toLowerCase();
    if (!haystack.includes(phrase)) return false;
  }
  return true;
}
