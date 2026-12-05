import { adfToText } from "../jira/adf";
import { jqlString, type JiraIssue } from "../jira/client";
import { kindLabel, parseDescription, releaseLabel, sourceLabel } from "../jira/recordFormat";
import { parseComment, recordedTime, type ParsedComment } from "./commentParser";
import { browseUrl, canonicalRef, scopeClause, toIndexed, type IndexedIssue, type SeenComment, type ToolContext } from "./context";
import { checkScope } from "./evidenceScope";

/** A failure the model can recover from (bad id, out of scope). */
export class ToolError extends Error {
  override name = "ToolError";
}

export interface SearchIssuesInput {
  kind?: "manifest" | "requirement" | "evidence" | "work";
  release?: string;
  source_ids?: string[];
  text?: string;
  limit: number;
  page_token?: string;
}

export interface IssueSummary {
  key: string;
  source_id: string;
  kind: string;
  release: string;
  recorded_status: string;
  jira_status: string;
  summary: string;
}

export async function searchIssues(ctx: ToolContext, input: SearchIssuesInput) {
  const clauses = [scopeClause(ctx.scope)];
  if (input.kind) clauses.push(`labels = ${jqlString(kindLabel(input.kind))}`);
  if (input.release) clauses.push(`labels = ${jqlString(releaseLabel(input.release))}`);
  if (input.source_ids?.length) {
    clauses.push(`labels in (${input.source_ids.map((s) => jqlString(sourceLabel(s.trim()))).join(", ")})`);
  }
  // Quoted phrase, so run ids like RUN-0000 are matched whole.
  if (input.text) clauses.push(`text ~ ${jqlString(`"${input.text.replace(/"/g, "")}"`)}`);
  const jql = `${clauses.join(" AND ")} ORDER BY key ASC`;

  const page = await ctx.client.searchPage(jql, ["summary", "labels", "status", "description"], input.limit, input.page_token);
  const issues: IssueSummary[] = [];
  for (const raw of page.issues) {
    const idx = toIndexed(raw);
    if (!idx) continue;
    const { header } = parseDescription(adfToText(raw.fields.description));
    ctx.seen.addIssue(idx.sourceId);
    issues.push({
      key: idx.key,
      source_id: idx.sourceId,
      kind: idx.kind,
      release: idx.release,
      recorded_status: header?.recordedStatus ?? "",
      jira_status: idx.jiraStatus,
      summary: idx.summary,
    });
  }
  return { returned: issues.length, issues, next_page_token: page.nextPageToken ?? null };
}

export interface LinkedIssue {
  key: string;
  source_id: string;
  kind: string;
  release: string;
  jira_status: string;
  summary: string;
}

export async function getIssue(ctx: ToolContext, input: { id: string }) {
  const target = resolveInScope(ctx, input.id);
  const [issue, commentCount] = await Promise.all([
    ctx.client.getIssue(target.key, ["summary", "labels", "status", "description", "issuelinks"]),
    ctx.client.countComments(target.key),
  ]);
  const { header, body } = parseDescription(adfToText(issue.fields.description));

  // Direction comes from the description header: Jira's Relates link has none.
  const outgoingIds = header?.outgoingLinks ?? [];
  const outgoing = outgoingIds.flatMap((id) => {
    const linked = ctx.index.resolve(id);
    return linked ? [linkedView(linked)] : [];
  });
  const incoming: LinkedIssue[] = [];
  for (const otherKey of linkedKeys(issue)) {
    const linked = ctx.index.byJiraKey(otherKey);
    if (!linked) continue;
    if (outgoingIds.some((id) => id.toUpperCase() === linked.sourceId.toUpperCase())) continue;
    if (incoming.some((i) => i.key === linked.key)) continue;
    incoming.push(linkedView(linked));
  }

  ctx.seen.addIssue(target.sourceId);
  for (const l of [...outgoing, ...incoming]) ctx.seen.addIssue(l.source_id);
  return {
    key: issue.key,
    source_id: target.sourceId,
    kind: header?.kind ?? target.kind,
    release: header?.release ?? target.release,
    recorded_status: header?.recordedStatus ?? "",
    jira_status: issue.fields.status?.name ?? target.jiraStatus,
    summary: target.summary,
    url: browseUrl(ctx.scope, issue.key),
    comment_count: commentCount,
    links: { outgoing, incoming },
    description: body,
  };
}

function linkedKeys(issue: JiraIssue): string[] {
  return (issue.fields.issuelinks ?? [])
    .map((l) => l.inwardIssue?.key ?? l.outwardIssue?.key)
    .filter((k): k is string => typeof k === "string");
}

function linkedView(i: IndexedIssue): LinkedIssue {
  return { key: i.key, source_id: i.sourceId, kind: i.kind, release: i.release, jira_status: i.jiraStatus, summary: i.summary };
}

function resolveInScope(ctx: ToolContext, id: string): IndexedIssue {
  const found = ctx.index.resolve(id);
  if (!found) {
    throw new ToolError(
      `"${id}" is not an issue in scope (project ${ctx.scope.projectKey}, label ${ctx.scope.scopeLabel}). ` +
        "Use a source id or Jira key returned by search_issues or get_issue.",
    );
  }
  return found;
}

export interface GetCommentsInput {
  id: string;
  offset: number;
  limit: number;
  contains?: string;
  order: "source" | "recorded_time";
  collapse_duplicates: boolean;
}

export interface CommentEntry {
  ref: string;
  recorded_at: string | null;
  actor: string | null;
  role: string | null;
  text: string;
  jira_comment_id: string;
}

export interface RepeatedEntry {
  repeated: number;
  text: string;
  refs: string[];
  actors: string[];
  first_recorded_at: string | null;
  last_recorded_at: string | null;
}

/** `values[i]` holds the numbers of `refs[i]`, so the original texts can be rebuilt. */
export interface PatternEntry {
  pattern: string;
  count: number;
  refs: string[];
  values: string[];
  actor: string | null;
  role: string | null;
  first_recorded_at: string | null;
  last_recorded_at: string | null;
}

export type Entry = CommentEntry | RepeatedEntry | PatternEntry;

/** Keeps a page under the 8 KB tool result cap. */
export const COMMENTS_PAGE_BUDGET = 7000;

async function issueComments(ctx: ToolContext, issue: IndexedIssue): Promise<ParsedComment[]> {
  const raw = await ctx.client.listComments(issue.key);
  return raw.map((c, i) => parseComment(adfToText(c.body), c.id, { sourceId: issue.sourceId, position: i + 1, total: raw.length }));
}

const seenComment = (key: string, c: ParsedComment): SeenComment => ({
  ref: c.ref,
  key,
  sourceId: c.sourceId,
  jiraCommentId: c.jiraCommentId,
  recordedAt: c.recordedAt,
  actor: c.actor,
  role: c.role,
  text: c.text,
});

export async function getComments(ctx: ToolContext, input: GetCommentsInput) {
  const target = resolveInScope(ctx, input.id);
  const all = await issueComments(ctx, target);
  let parsed = all;

  if (input.contains) {
    const needle = input.contains.toLowerCase();
    parsed = parsed.filter((c) => `${c.text}\n${c.actor ?? ""}\n${c.role ?? ""}`.toLowerCase().includes(needle));
  }
  if (input.order === "recorded_time") {
    parsed = [...parsed].sort((a, b) => recordedTime(a) - recordedTime(b) || a.index - b.index);
  }
  const entries: Entry[] = input.collapse_duplicates ? collapse(parsed) : parsed.map(entryOf);

  const page: Entry[] = [];
  let size = 0;
  for (const e of entries.slice(input.offset, input.offset + input.limit)) {
    const n = JSON.stringify(e).length;
    if (page.length > 0 && size + n > COMMENTS_PAGE_BUDGET) break;
    page.push(e);
    size += n;
  }
  const byRef = new Map(parsed.map((c) => [c.ref, c]));
  for (const e of page) {
    for (const ref of "refs" in e ? e.refs : [e.ref]) {
      const c = byRef.get(ref);
      if (c) ctx.seen.addComment(seenComment(target.key, c));
    }
  }
  const nextOffset = input.offset + page.length;

  ctx.seen.addIssue(target.sourceId);
  return {
    key: target.key,
    source_id: target.sourceId,
    total_comments: all.length,
    ...(input.contains ? { matching_comments: parsed.length } : {}),
    total_entries: entries.length,
    offset: input.offset,
    returned: page.length,
    next_offset: nextOffset < entries.length ? nextOffset : null,
    order: input.order,
    entries: page,
  };
}

function entryOf(c: ParsedComment): CommentEntry {
  return { ref: c.ref, recorded_at: c.recordedAt, actor: c.actor, role: c.role, text: c.text, jira_comment_id: c.jiraCommentId };
}

export const PATTERN_MIN = 3;

const NUMBER_RE = /\d+(?:\.\d+)?/g;

/**
 * Identical text is shown once with all its refs. 3+ comments by one actor and role that differ only
 * in numbers become one pattern. Two variants (e.g. 146/146 vs 143/146) stay separate.
 */
export function collapse(comments: ParsedComment[]): Entry[] {
  const exact = groupBy(comments, (c) => c.text);
  const patterns = groupBy(comments, (c) => `${c.actor}\u0000${c.role}\u0000${c.text.replace(NUMBER_RE, "#")}`);

  const out: Entry[] = [];
  const emitted = new Set<string>();
  for (const c of comments) {
    const same = exact.get(c.text)!;
    if (same.length > 1) {
      const key = `x\u0000${c.text}`;
      if (emitted.has(key)) continue;
      emitted.add(key);
      out.push({
        repeated: same.length,
        text: c.text,
        refs: same.map((x) => x.ref),
        actors: [...new Set(same.map((x) => `${x.actor ?? "?"} (${x.role ?? "?"})`))],
        ...timeRange(same),
      });
      continue;
    }
    const pkey = `${c.actor}\u0000${c.role}\u0000${c.text.replace(NUMBER_RE, "#")}`;
    const variants = patterns.get(pkey)!.filter((x) => exact.get(x.text)!.length === 1);
    if (variants.length >= PATTERN_MIN && c.text.match(NUMBER_RE)) {
      if (emitted.has(`p\u0000${pkey}`)) continue;
      emitted.add(`p\u0000${pkey}`);
      out.push({
        pattern: c.text.replace(NUMBER_RE, "#"),
        count: variants.length,
        refs: variants.map((x) => x.ref),
        values: variants.map((x) => (x.text.match(NUMBER_RE) ?? []).join(",")),
        actor: c.actor,
        role: c.role,
        ...timeRange(variants),
      });
      continue;
    }
    out.push(entryOf(c));
  }
  return out;
}

function groupBy(comments: ParsedComment[], key: (c: ParsedComment) => string): Map<string, ParsedComment[]> {
  const m = new Map<string, ParsedComment[]>();
  for (const c of comments) {
    const k = key(c);
    const g = m.get(k);
    if (g) g.push(c);
    else m.set(k, [c]);
  }
  return m;
}

function timeRange(group: ParsedComment[]): { first_recorded_at: string | null; last_recorded_at: string | null } {
  const times = [...group]
    .sort((a, b) => recordedTime(a) - recordedTime(b))
    .map((x) => x.recordedAt)
    .filter((t): t is string => t !== null);
  return { first_recorded_at: times[0] ?? null, last_recorded_at: times.at(-1) ?? null };
}

/** The check of one comment against the target, with the issue's other comments for related statements. */
export async function scopeCheckOf(ctx: ToolContext, ref: string) {
  if (!ctx.target) throw new ToolError("check_evidence_scope is only available while assessing a requirement.");
  const canon = canonicalRef(ref, ctx.index);
  if (!canon) throw new ToolError(`"${ref}" is not a ref to an issue in scope.`);
  const [sourceId, number] = canon.split("#c");
  if (!number) throw new ToolError(`"${ref}" is an issue, not a comment. Use a comment ref returned by get_comments.`);
  const issue = resolveInScope(ctx, sourceId!);
  const comments = await issueComments(ctx, issue);
  const comment = comments.find((c) => c.ref === canon);
  if (!comment) throw new ToolError(`${canon} does not exist: ${issue.key} has ${comments.length} comments.`);
  const check = checkScope(ctx.target, comment, comments);
  return { check, comment, key: issue.key, related: comments.filter((c) => check.related.includes(c.ref)) };
}

export async function checkEvidenceScope(ctx: ToolContext, input: { ref: string }) {
  const { check, comment, key, related } = await scopeCheckOf(ctx, input.ref);
  // Shown to the model, so they may be cited.
  for (const c of [comment, ...related]) ctx.seen.addComment(seenComment(key, c));
  return { key, ...check, text: comment.text, target: ctx.target };
}
