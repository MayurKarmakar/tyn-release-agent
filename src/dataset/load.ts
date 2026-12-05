// Used only by the importer: the agent reads evidence from Jira, never from this file.
import { readFile } from "node:fs/promises";
import { z } from "zod";

export const RECORD_KINDS = ["manifest", "requirement", "evidence", "work"] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

const SourceRecord = z.object({
  source_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, "source_id must be label-safe"),
  kind: z.enum(RECORD_KINDS),
  summary: z.string().min(1),
  release: z.string().regex(/^\S+$/, "release must not contain spaces"),
  recorded_status: z.string().min(1),
  description: z.string(),
  comments: z.array(z.string().min(1)),
  links: z.array(z.string()),
});

const Dataset = z.object({
  dataset_label: z.string().regex(/^\S+$/, "dataset_label must be a valid Jira label (no spaces)"),
  target: z.object({
    release: z.string(),
    commit: z.string(),
    prompt: z.string(),
    environment: z.string(),
    service: z.string(),
  }),
  records: z.array(SourceRecord).min(1),
  note: z.string().optional(),
});

export type SourceRecord = z.infer<typeof SourceRecord>;
export type Dataset = z.infer<typeof Dataset>;

export interface DatasetStats {
  records: number;
  comments: number;
  links: number;
  byKind: Record<RecordKind, number>;
}

// The dataset is read from inputs/dataset.json unless DATASET_PATH points elsewhere.
export const datasetPath = (): string => process.env.DATASET_PATH?.trim() || "inputs/dataset.json";

export async function loadDataset(path = datasetPath()): Promise<Dataset> {
  const raw = JSON.parse(await readFile(path, "utf8"));
  const dataset = Dataset.parse(raw);

  const ids = new Set<string>();
  for (const r of dataset.records) {
    if (ids.has(r.source_id)) throw new Error(`Duplicate source_id in dataset: ${r.source_id}`);
    ids.add(r.source_id);
  }
  for (const r of dataset.records) {
    for (const target of r.links) {
      if (!ids.has(target)) throw new Error(`${r.source_id} links to unknown source_id ${target}`);
    }
  }
  return dataset;
}

export function datasetStats(dataset: Dataset): DatasetStats {
  const byKind = Object.fromEntries(RECORD_KINDS.map((k) => [k, 0])) as Record<RecordKind, number>;
  let comments = 0;
  let links = 0;
  for (const r of dataset.records) {
    byKind[r.kind] += 1;
    comments += r.comments.length;
    links += r.links.length;
  }
  return { records: dataset.records.length, comments, links, byKind };
}
