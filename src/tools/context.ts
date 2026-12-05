import { JiraClient, jqlString } from "../jira/client";
import { parseLabels, stripSummaryPrefix } from "../jira/recordFormat";
import type { Target } from "./evidenceScope";

export interface Scope {
  projectKey: string;
  scopeLabel: string;
  baseUrl: string;
}

export interface IndexedIssue {
  key: string;
  sourceId: string;
  kind: string;
  release: string;
  summary: string;
  jiraStatus: string;
}

/** Every tool query starts with this clause; the model never writes JQL. */
export function scopeClause(scope: Scope): string {
  return `project = ${jqlString(scope.projectKey)} AND labels = ${jqlString(scope.scopeLabel)}`;
}

export function toIndexed(issue: {
  key: string;
  fields: { summary?: string; labels?: string[]; status?: { name: string } };
}): IndexedIssue | null {
  const { sourceId, kind, release } = parseLabels(issue.fields.labels ?? []);
  if (!sourceId) return null;
  return {
    key: issue.key,
    sourceId,
    kind: kind ?? "",
    release: release ?? "",
    summary: stripSummaryPrefix(issue.fields.summary ?? ""),
    jiraStatus: issue.fields.status?.name ?? "",
  };
}

/** Issues in scope, loaded once per run. Ids not in it are refused. */
export class ScopeIndex {
  private bySource = new Map<string, IndexedIssue>();
  private byKey = new Map<string, IndexedIssue>();

  constructor(issues: IndexedIssue[]) {
    for (const i of issues) {
      this.bySource.set(i.sourceId.toUpperCase(), i);
      this.byKey.set(i.key.toUpperCase(), i);
    }
  }

  static async load(client: JiraClient, scope: Scope): Promise<ScopeIndex> {
    const issues = await client.searchAll(`${scopeClause(scope)} ORDER BY key ASC`, ["summary", "labels", "status"]);
    return new ScopeIndex(issues.map(toIndexed).filter((i): i is IndexedIssue => i !== null));
  }

  get size(): number {
    return this.byKey.size;
  }

  resolve(id: string): IndexedIssue | undefined {
    const k = id.trim().toUpperCase();
    return this.bySource.get(k) ?? this.byKey.get(k);
  }

  byJiraKey(key: string): IndexedIssue | undefined {
    return this.byKey.get(key.toUpperCase());
  }
}

export interface SeenComment {
  ref: string;
  key: string;
  sourceId: string;
  jiraCommentId: string;
  recordedAt: string | null;
  actor: string | null;
  role: string | null;
  text: string;
}

/** Refs shown to the agent in one loop; a decision may cite only these. */
export class SeenRefs {
  readonly issues = new Set<string>();
  readonly comments = new Map<string, SeenComment>();

  addIssue(sourceId: string): void {
    this.issues.add(sourceId);
  }

  addComment(c: SeenComment): void {
    this.comments.set(c.ref, c);
  }

  has(ref: string): boolean {
    return this.comments.has(ref) || this.issues.has(ref);
  }

  comment(ref: string): SeenComment | undefined {
    return this.comments.get(ref);
  }
}

/** `abc-123#C4` -> `ABC-123#c4`; Jira keys map to source ids. Null when out of scope. */
export function canonicalRef(ref: string, index: ScopeIndex): string | null {
  const m = /^\s*([A-Za-z0-9._-]+)\s*(?:#\s*c?(\d+))?\s*$/.exec(ref);
  if (!m) return null;
  const issue = index.resolve(m[1]!);
  if (!issue) return null;
  return m[2] ? `${issue.sourceId}#c${Number(m[2])}` : issue.sourceId;
}

/** Shared by every loop of a run: the first fatal failure stops the rest. */
export interface RunHealth {
  fatal?: string;
}

export interface ToolContext {
  client: JiraClient;
  scope: Scope;
  index: ScopeIndex;
  seen: SeenRefs;
  health: RunHealth;
  /** Set while assessing a requirement; `check_evidence_scope` needs it. */
  target?: Target;
}

export async function createToolContext(client: JiraClient, scope: Scope): Promise<ToolContext> {
  return { client, scope, index: await ScopeIndex.load(client, scope), seen: new SeenRefs(), health: {} };
}

export function browseUrl(scope: Scope, key: string, commentId?: string): string {
  const base = `${scope.baseUrl.replace(/\/+$/, "")}/browse/${key}`;
  return commentId ? `${base}?focusedCommentId=${commentId}` : base;
}
