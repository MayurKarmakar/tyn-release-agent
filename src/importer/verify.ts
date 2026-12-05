import pLimit from "p-limit";
import type { JiraConfig } from "../config";
import { datasetStats, type Dataset } from "../dataset/load";
import { adfToText } from "../jira/adf";
import type { JiraClient, JiraIssue } from "../jira/client";
import { log } from "../log";
import { scopeJql } from "./import";
import { kindLabel, mapDataset, statusCategoryFor } from "./map";

export interface CheckResult {
  name: string;
  ok: boolean;
  expected: string;
  actual: string;
  details: string[];
}

export interface VerifyReport {
  ok: boolean;
  checks: CheckResult[];
  warnings: string[];
  jiraRequests: number;
  durationMs: number;
}

const MAX_DETAILS = 15;

export async function runVerify(
  client: JiraClient,
  cfg: JiraConfig,
  dataset: Dataset,
  opts: { concurrency: number },
): Promise<VerifyReport> {
  const started = Date.now();
  const scopeLabel = dataset.dataset_label;
  const mapped = mapDataset(dataset);
  const stats = datasetStats(dataset);
  const warnings: string[] = [];
  const checks: CheckResult[] = [];

  log.info(`Reading issues in scope "${scopeLabel}" from project ${cfg.projectKey}`);
  const issues = await client.searchAll(scopeJql(cfg.projectKey, scopeLabel), [
    "summary",
    "labels",
    "description",
    "status",
    "issuelinks",
  ]);

  const bySource = new Map<string, JiraIssue[]>();
  const unknown: string[] = [];
  for (const issue of issues) {
    const src = (issue.fields.labels ?? []).find((l) => l.startsWith("src-"))?.slice(4);
    if (!src) {
      unknown.push(issue.key);
      continue;
    }
    bySource.set(src, [...(bySource.get(src) ?? []), issue]);
  }
  const missing = mapped.filter((m) => !bySource.has(m.sourceId)).map((m) => m.sourceId);
  const duplicates = [...bySource].filter(([, list]) => list.length > 1).map(([s, l]) => `${s}: ${l.map((i) => i.key).join(", ")}`);
  const extra = [...bySource.keys()].filter((s) => !mapped.some((m) => m.sourceId === s));

  checks.push(check("Issues in scope", issues.length === stats.records && unknown.length === 0, stats.records, issues.length, [
    ...unknown.map((k) => `${k} has the scope label but no src- label`),
  ]));
  checks.push(check("Every source record has exactly one issue", !missing.length && !duplicates.length && !extra.length, "0 missing / 0 duplicate / 0 unknown", `${missing.length} / ${duplicates.length} / ${extra.length}`, [
    ...missing.map((s) => `missing ${s}`),
    ...duplicates.map((d) => `duplicate ${d}`),
    ...extra.map((s) => `unknown source ${s}`),
  ]));

  const keyOf = new Map<string, string>();
  for (const [src, list] of bySource) keyOf.set(src, list[0]!.key);
  const present = mapped.filter((m) => bySource.has(m.sourceId));

  const summaryDiffs: string[] = [];
  const labelDiffs: string[] = [];
  const descDiffs: string[] = [];
  for (const m of present) {
    const issue = bySource.get(m.sourceId)![0]!;
    if (issue.fields.summary !== m.summary) summaryDiffs.push(`${m.sourceId} (${issue.key})`);
    const labels = new Set(issue.fields.labels ?? []);
    const absent = m.labels.filter((l) => !labels.has(l));
    if (absent.length) labelDiffs.push(`${m.sourceId} (${issue.key}) missing ${absent.join(", ")}`);
    const extraLabels = [...labels].filter((l) => !m.labels.includes(l));
    if (extraLabels.length) warnings.push(`${m.sourceId} (${issue.key}) has extra labels: ${extraLabels.join(", ")}`);
    if (adfToText(issue.fields.description) !== m.descriptionText) {
      descDiffs.push(`${m.sourceId} (${issue.key}) ${firstDifference(m.descriptionText, adfToText(issue.fields.description))}`);
    }
    const want = statusCategoryFor(m.recordedStatus);
    const status = issue.fields.status;
    if (want && status && status.name.toLowerCase() !== m.recordedStatus.toLowerCase() && status.statusCategory?.key !== want) {
      warnings.push(`${m.sourceId} (${issue.key}) status "${status.name}", recorded "${m.recordedStatus}"`);
    }
  }
  checks.push(check("Summaries match", !summaryDiffs.length, present.length, present.length - summaryDiffs.length, summaryDiffs));
  checks.push(check("Labels present (scope, kind, source, release)", !labelDiffs.length, present.length, present.length - labelDiffs.length, labelDiffs));
  checks.push(check("Descriptions match exactly", !descDiffs.length, present.length, present.length - descDiffs.length, descDiffs));

  const requirementCount = issues.filter((i) => (i.fields.labels ?? []).includes(kindLabel("requirement"))).length;
  checks.push(check(`Requirements labelled ${kindLabel("requirement")}`, requirementCount === stats.byKind.requirement, stats.byKind.requirement, requirementCount, []));

  log.info(`Reading comments of ${present.length} issues`);
  const limit = pLimit(Math.max(1, opts.concurrency));
  let commentTotal = 0;
  const commentDiffs: string[] = [];
  let done = 0;
  await Promise.all(
    present.map((m) =>
      limit(async () => {
        const key = keyOf.get(m.sourceId)!;
        try {
          const comments = await client.listComments(key);
          commentTotal += comments.length;
          const texts = comments.map((c) => adfToText(c.body));
          if (texts.length !== m.comments.length) {
            commentDiffs.push(`${m.sourceId} (${key}) has ${texts.length} comments, expected ${m.comments.length}`);
          } else {
            const bad = texts.findIndex((t, i) => t !== m.comments[i]);
            if (bad >= 0) {
              commentDiffs.push(`${m.sourceId} (${key}) comment ${bad + 1}: ${firstDifference(m.comments[bad]!, texts[bad]!)}`);
            }
          }
        } catch (err) {
          commentDiffs.push(`${m.sourceId} (${key}) could not read comments: ${(err as Error).message}`);
        }
        if (++done % 100 === 0) log.info(`  comments read for ${done}/${present.length} issues`);
      }),
    ),
  );
  checks.push(check("Comment count", commentTotal === stats.comments, stats.comments, commentTotal, []));
  checks.push(check("Comment text and order match exactly", !commentDiffs.length, present.length, present.length - commentDiffs.length, commentDiffs));

  const keyToSource = new Map([...keyOf].map(([s, k]) => [k, s]));
  const actualPairs = new Set<string>();
  const linkIds = new Set<string>();
  for (const issue of issues) {
    for (const l of issue.fields.issuelinks ?? []) {
      if (l.type.name.toLowerCase() !== cfg.linkType.toLowerCase()) continue;
      const other = l.inwardIssue?.key ?? l.outwardIssue?.key;
      if (!other || !keyToSource.has(other)) continue;
      linkIds.add(l.id);
      actualPairs.add(pairKey(issue.key, other));
    }
  }
  const expectedPairs = new Set<string>();
  const missingLinks: string[] = [];
  for (const m of present) {
    for (const target of m.links) {
      const a = keyOf.get(m.sourceId);
      const b = keyOf.get(target);
      if (!a || !b) continue;
      expectedPairs.add(pairKey(a, b));
      if (!actualPairs.has(pairKey(a, b))) missingLinks.push(`${m.sourceId} → ${target}`);
    }
  }
  const extraLinks = [...actualPairs].filter((p) => !expectedPairs.has(p));
  checks.push(check(`Links (${cfg.linkType})`, !missingLinks.length && linkIds.size === stats.links, stats.links, linkIds.size, missingLinks.map((l) => `missing ${l}`)));
  if (extraLinks.length) warnings.push(`${extraLinks.length} extra links between scoped issues: ${extraLinks.slice(0, 5).join("; ")}`);

  return {
    ok: checks.every((c) => c.ok),
    checks,
    warnings,
    jiraRequests: client.requestCount,
    durationMs: Date.now() - started,
  };
}

function check(name: string, ok: boolean, expected: unknown, actual: unknown, details: string[]): CheckResult {
  return {
    name,
    ok,
    expected: String(expected),
    actual: String(actual),
    details: details.length > MAX_DETAILS ? [...details.slice(0, MAX_DETAILS), `… and ${details.length - MAX_DETAILS} more`] : details,
  };
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

function firstDifference(expected: string, actual: string): string {
  let i = 0;
  while (i < expected.length && expected[i] === actual[i]) i++;
  const show = (s: string) => JSON.stringify(s.slice(Math.max(0, i - 15), i + 25));
  return `differs at char ${i}: expected ${show(expected)}, got ${show(actual)}`;
}
