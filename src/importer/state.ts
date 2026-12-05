// Local cache of source id -> Jira key and per-stage progress. The importer also reconciles with
// Jira at start-up, so losing this file cannot cause duplicates.
import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";

export interface IssueState {
  key: string;
  comments?: true;
  links?: true;
  status?: true;
}

export interface ImportState {
  version: 1;
  baseUrl: string;
  projectKey: string;
  scopeLabel: string;
  issues: Record<string, IssueState>;
}

export interface StateContext {
  baseUrl: string;
  projectKey: string;
  scopeLabel: string;
}

export async function loadState(path: string, ctx: StateContext): Promise<ImportState> {
  if (!existsSync(path)) return { version: 1, ...ctx, issues: {} };
  const state = JSON.parse(await readFile(path, "utf8")) as ImportState;
  if (
    state.version !== 1 ||
    state.baseUrl !== ctx.baseUrl ||
    state.projectKey !== ctx.projectKey ||
    state.scopeLabel !== ctx.scopeLabel
  ) {
    throw new Error(
      `State file ${path} belongs to a different import (${state.baseUrl} / ${state.projectKey} / ${state.scopeLabel}). ` +
        `Use --state-file to choose another file, or delete it to start from Jira's current contents.`,
    );
  }
  return state;
}

// Write to a temp file and rename, so a crash never leaves a truncated file.
export async function saveState(path: string, state: ImportState): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  await rename(tmp, path);
}

/** Serialises saves so concurrent callers never race on the temp file. */
export function createStateSaver(path: string, state: ImportState): () => Promise<void> {
  let chain: Promise<void> = Promise.resolve();
  return () => {
    const next = chain.then(() => saveState(path, state));
    chain = next.catch(() => {});
    return next;
  };
}
