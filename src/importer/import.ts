// Stages: preflight, reconcile with Jira, create issues, comments, links, statuses. Re-running resumes
// and never duplicates anything.
import pLimit from "p-limit";
import type { JiraConfig } from "../config";
import type { Dataset } from "../dataset/load";
import { textToAdf, adfToText } from "../jira/adf";
import { JiraError, jqlString, type JiraClient, type JiraIssueType } from "../jira/client";
import { log } from "../log";
import { mapDataset, parseCommentHeader, sourceLabel, statusCategoryFor, type MappedIssue } from "./map";
import { runPreflight } from "./preflight";
import { createStateSaver, loadState, type ImportState } from "./state";

export interface ImportOptions {
  stateFile: string;
  concurrency: number;
  skipStatus?: boolean;
}

export interface ImportSummary {
  issuesInScope: number;
  adopted: number;
  created: number;
  commentsAdded: number;
  linksCreated: number;
  transitions: number;
  statusUnresolved: string[];
  errors: string[];
  jiraRequests: number;
  durationMs: number;
}

const SRC_PREFIX = "src-";

export function scopeJql(projectKey: string, scopeLabel: string): string {
  return `project = ${jqlString(projectKey)} AND labels = ${jqlString(scopeLabel)} ORDER BY key ASC`;
}

export async function runImport(
  client: JiraClient,
  cfg: JiraConfig,
  dataset: Dataset,
  opts: ImportOptions,
): Promise<ImportSummary> {
  const started = Date.now();
  const scopeLabel = dataset.dataset_label;
  const mapped = mapDataset(dataset);
  const bySource = new Map(mapped.map((m) => [m.sourceId, m]));
  const summary: ImportSummary = {
    issuesInScope: 0,
    adopted: 0,
    created: 0,
    commentsAdded: 0,
    linksCreated: 0,
    transitions: 0,
    statusUnresolved: [],
    errors: [],
    jiraRequests: 0,
    durationMs: 0,
  };

  const pre = await runPreflight(client, cfg);
  if (!pre.ok || !pre.issueType) {
    throw new Error(`Jira preflight failed:\n${pre.problems.map((p) => `  - ${p}`).join("\n")}`);
  }
  log.info(`Jira OK: ${pre.account} → project ${cfg.projectKey} (${pre.projectName}), issue type ${pre.issueType.name}`);

  const state = await loadState(opts.stateFile, {
    baseUrl: cfg.baseUrl,
    projectKey: cfg.projectKey,
    scopeLabel,
  });
  const persist = createStateSaver(opts.stateFile, state);

  const fresh = new Set<string>(); // source ids created in this run
  await reconcile(client, cfg, scopeLabel, bySource, state, summary);
  await persist();

  const missing = mapped.filter((m) => !state.issues[m.sourceId]);
  if (missing.length) log.info(`Creating ${missing.length} issues in batches of 50`);
  for (let i = 0; i < missing.length; i += 50) {
    const batch = missing.slice(i, i + 50);
    await createBatch(client, cfg.projectKey, pre.issueType, batch, state, fresh, summary);
    await persist();
    log.info(`  issues: ${Object.keys(state.issues).length}/${mapped.length}`);
  }

  const limit = pLimit(Math.max(1, opts.concurrency));
  let sinceSave = 0;
  const persistSometimes = async () => {
    if (++sinceSave >= 20) {
      sinceSave = 0;
      await persist();
    }
  };

  try {
    // Comments are added one at a time per issue to keep source order.
    const needComments = mapped.filter((m) => state.issues[m.sourceId] && !state.issues[m.sourceId]!.comments);
    if (needComments.length) log.info(`Adding comments for ${needComments.length} issues`);
    let doneComments = 0;
    await Promise.all(
      needComments.map((m) =>
        limit(async () => {
          const entry = state.issues[m.sourceId]!;
          try {
            // Not `x += await f()`: that reads x before the await and loses concurrent updates.
            const added = await importComments(client, entry.key, m, fresh.has(m.sourceId));
            summary.commentsAdded += added;
            entry.comments = true;
          } catch (err) {
            summary.errors.push(`comments ${m.sourceId} (${entry.key}): ${(err as Error).message}`);
          }
          if (++doneComments % 50 === 0) log.info(`  comments: ${doneComments}/${needComments.length} issues`);
          await persistSometimes();
        }),
      ),
    );
    await persist();

    const needLinks = mapped.filter((m) => state.issues[m.sourceId] && !state.issues[m.sourceId]!.links);
    if (needLinks.length) log.info(`Checking links for ${needLinks.length} issues`);
    await Promise.all(
      needLinks.map((m) =>
        limit(async () => {
          const entry = state.issues[m.sourceId]!;
          try {
            const created = await importLinks(client, cfg.linkType, entry.key, m, state, fresh.has(m.sourceId));
            summary.linksCreated += created;
            entry.links = true;
          } catch (err) {
            summary.errors.push(`links ${m.sourceId} (${entry.key}): ${(err as Error).message}`);
          }
          await persistSometimes();
        }),
      ),
    );
    await persist();

    if (!opts.skipStatus) {
      const needStatus = mapped.filter((m) => state.issues[m.sourceId] && !state.issues[m.sourceId]!.status);
      if (needStatus.length) log.info(`Setting recorded status for ${needStatus.length} issues`);
      await Promise.all(
        needStatus.map((m) =>
          limit(async () => {
            const entry = state.issues[m.sourceId]!;
            try {
              const outcome = await importStatus(client, entry.key, m, fresh.has(m.sourceId));
              if (outcome === "transitioned") summary.transitions++;
              if (outcome === "unresolved") {
                summary.statusUnresolved.push(`${m.sourceId} (${entry.key}) → "${m.recordedStatus}"`);
              } else {
                entry.status = true;
              }
            } catch (err) {
              summary.errors.push(`status ${m.sourceId} (${entry.key}): ${(err as Error).message}`);
            }
            await persistSometimes();
          }),
        ),
      );
      await persist();
    }
  } finally {
    await persist();
  }

  summary.issuesInScope = Object.keys(state.issues).length;
  summary.jiraRequests = client.requestCount;
  summary.durationMs = Date.now() - started;
  return summary;
}

async function reconcile(
  client: JiraClient,
  cfg: JiraConfig,
  scopeLabel: string,
  bySource: Map<string, MappedIssue>,
  state: ImportState,
  summary: ImportSummary,
): Promise<void> {
  const existing = await client.searchAll(scopeJql(cfg.projectKey, scopeLabel), ["labels"]);
  const keysBySource = new Map<string, string[]>();
  for (const issue of existing) {
    const src = (issue.fields.labels ?? []).find((l) => l.startsWith(SRC_PREFIX))?.slice(SRC_PREFIX.length);
    if (!src || !bySource.has(src)) {
      log.warn(`Issue ${issue.key} carries the scope label but no known source label; it is ignored`);
      continue;
    }
    keysBySource.set(src, [...(keysBySource.get(src) ?? []), issue.key]);
  }

  const duplicates = [...keysBySource].filter(([, keys]) => keys.length > 1);
  if (duplicates.length) {
    const list = duplicates.map(([src, keys]) => `${src}: ${keys.join(", ")}`).join("\n  ");
    throw new Error(
      `Jira holds more than one issue for some source records. Delete the extra issues, then re-run:\n  ${list}`,
    );
  }

  for (const [src, keys] of keysBySource) {
    const key = keys[0]!;
    const entry = state.issues[src];
    if (!entry) {
      state.issues[src] = { key };
      summary.adopted++;
    } else if (entry.key !== key) {
      log.warn(`State said ${src} is ${entry.key}, Jira says ${key}; using Jira's value and re-checking it`);
      state.issues[src] = { key };
    }
  }

  // Search can lag behind writes: confirm missing entries directly.
  for (const [src, entry] of Object.entries(state.issues)) {
    if (keysBySource.has(src)) continue;
    try {
      const issue = await client.getIssue(entry.key, ["labels"]);
      if (!(issue.fields.labels ?? []).includes(sourceLabel(src))) {
        log.warn(`${entry.key} no longer carries ${sourceLabel(src)}; it will be recreated`);
        delete state.issues[src];
      }
    } catch (err) {
      if (err instanceof JiraError && err.status === 404) {
        log.warn(`${entry.key} (for ${src}) was deleted in Jira; it will be recreated`);
        delete state.issues[src];
      } else {
        throw err;
      }
    }
  }
  if (summary.adopted) log.info(`Adopted ${summary.adopted} existing issues from Jira`);
}

async function createBatch(
  client: JiraClient,
  projectKey: string,
  issueType: JiraIssueType,
  batch: MappedIssue[],
  state: ImportState,
  fresh: Set<string>,
  summary: ImportSummary,
): Promise<void> {
  const result = await client.bulkCreateIssues(
    batch.map((m) => ({
      fields: {
        project: { key: projectKey },
        issuetype: { id: issueType.id },
        summary: m.summary,
        description: textToAdf(m.descriptionText),
        labels: m.labels,
      },
    })),
  );

  const failed = new Set(result.errors.map((e) => e.failedElementNumber));
  for (const e of result.errors) {
    const m = batch[e.failedElementNumber];
    const detail = [
      ...(e.elementErrors?.errorMessages ?? []),
      ...Object.entries(e.elementErrors?.errors ?? {}).map(([k, v]) => `${k}: ${v}`),
    ].join("; ");
    summary.errors.push(`create ${m?.sourceId ?? `#${e.failedElementNumber}`}: ${detail || `HTTP ${e.status}`}`);
  }

  const succeeded = batch.filter((_, i) => !failed.has(i));
  if (succeeded.length === result.issues.length) {
    succeeded.forEach((m, i) => record(m.sourceId, result.issues[i]!.key));
    return;
  }
  // Counts disagree: map each created key by reading its source label instead of trusting order.
  log.warn("Bulk create returned an unexpected number of issues; mapping keys by label");
  for (const created of result.issues) {
    const issue = await client.getIssue(created.key, ["labels"]);
    const src = (issue.fields.labels ?? []).find((l) => l.startsWith(SRC_PREFIX))?.slice(SRC_PREFIX.length);
    if (src) record(src, created.key);
  }

  function record(sourceId: string, key: string) {
    state.issues[sourceId] = { key };
    fresh.add(sourceId);
    summary.created++;
  }
}

async function importComments(client: JiraClient, key: string, m: MappedIssue, isFresh: boolean): Promise<number> {
  const present = new Set<number>();
  if (!isFresh) {
    for (const c of await client.listComments(key)) {
      const header = parseCommentHeader(adfToText(c.body));
      if (header && header.sourceId === m.sourceId) present.add(header.index);
    }
  }
  const missing = m.comments.map((_, i) => i + 1).filter((i) => !present.has(i));
  if (missing.length && present.size && Math.min(...missing) < Math.max(...present)) {
    log.warn(`${m.sourceId} (${key}): comments ${missing.join(",")} are missing before existing ones; order will differ`);
  }
  for (const index of missing) {
    await client.addComment(key, textToAdf(m.comments[index - 1]!));
  }
  return missing.length;
}

async function importLinks(
  client: JiraClient,
  linkType: string,
  key: string,
  m: MappedIssue,
  state: ImportState,
  isFresh: boolean,
): Promise<number> {
  if (m.links.length === 0) return 0;
  const linked = new Set<string>();
  if (!isFresh) {
    const issue = await client.getIssue(key, ["issuelinks"]);
    for (const l of issue.fields.issuelinks ?? []) {
      if (l.type.name.toLowerCase() !== linkType.toLowerCase()) continue;
      const other = l.inwardIssue?.key ?? l.outwardIssue?.key;
      if (other) linked.add(other);
    }
  }
  let created = 0;
  for (const target of m.links) {
    const targetKey = state.issues[target]?.key;
    if (!targetKey) throw new Error(`link target ${target} has no Jira issue yet`);
    if (linked.has(targetKey)) continue;
    // Source record = outward side ("relates to"); direction is also kept in the description.
    await client.createIssueLink(linkType, targetKey, key);
    linked.add(targetKey);
    created++;
  }
  return created;
}

async function importStatus(
  client: JiraClient,
  key: string,
  m: MappedIssue,
  isFresh: boolean,
): Promise<"unchanged" | "transitioned" | "unresolved"> {
  const wantCategory = statusCategoryFor(m.recordedStatus);
  if (!wantCategory) return "unresolved";
  const wantName = m.recordedStatus.toLowerCase();

  if (isFresh && wantCategory === "new") return "unchanged"; // new issues start in a To Do category
  if (!isFresh) {
    const issue = await client.getIssue(key, ["status"]);
    const status = issue.fields.status;
    if (status && (status.name.toLowerCase() === wantName || status.statusCategory?.key === wantCategory)) {
      return "unchanged";
    }
  }
  const transitions = await client.getTransitions(key);
  const pick =
    transitions.find((t) => t.to.name.toLowerCase() === wantName) ??
    transitions.find((t) => t.to.statusCategory?.key === wantCategory);
  if (!pick) return "unresolved";
  await client.transitionIssue(key, pick.id);
  return "transitioned";
}
