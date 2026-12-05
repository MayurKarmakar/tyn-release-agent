import type { Dataset, RecordKind, SourceRecord } from "../dataset/load";
import { commentHeader, descriptionText, kindLabel, releaseLabel, sourceLabel } from "../jira/recordFormat";

export {
  IMPORT_NOTE,
  commentHeader,
  kindLabel,
  parseCommentHeader,
  releaseLabel,
  sourceLabel,
} from "../jira/recordFormat";

export const SUMMARY_MAX = 255;

export interface MappedIssue {
  sourceId: string;
  kind: RecordKind;
  release: string;
  recordedStatus: string;
  summary: string;
  labels: string[];
  descriptionText: string;
  comments: string[];
  links: string[];
}

export function labelsFor(record: SourceRecord, scopeLabel: string): string[] {
  return [scopeLabel, kindLabel(record.kind), sourceLabel(record.source_id), releaseLabel(record.release)];
}

export function descriptionFor(record: SourceRecord): string {
  return descriptionText(
    {
      sourceId: record.source_id,
      kind: record.kind,
      release: record.release,
      recordedStatus: record.recorded_status,
      outgoingLinks: record.links,
    },
    record.description,
  );
}

export function mapRecord(record: SourceRecord, scopeLabel: string): MappedIssue {
  const summary = `[${record.source_id}] ${record.summary}`;
  if (summary.length > SUMMARY_MAX) {
    throw new Error(`Summary for ${record.source_id} exceeds ${SUMMARY_MAX} characters`);
  }
  const total = record.comments.length;
  return {
    sourceId: record.source_id,
    kind: record.kind,
    release: record.release,
    recordedStatus: record.recorded_status,
    summary,
    labels: labelsFor(record, scopeLabel),
    descriptionText: descriptionFor(record),
    comments: record.comments.map((c, i) => `${commentHeader(record.source_id, i + 1, total)}\n${c}`),
    links: [...record.links],
  };
}

export function mapDataset(dataset: Dataset): MappedIssue[] {
  return dataset.records.map((r) => mapRecord(r, dataset.dataset_label));
}

export function statusCategoryFor(recordedStatus: string): "new" | "indeterminate" | "done" | undefined {
  switch (recordedStatus.trim().toLowerCase()) {
    case "to do":
    case "open":
    case "backlog":
      return "new";
    case "in progress":
    case "in review":
      return "indeterminate";
    case "done":
    case "closed":
    case "resolved":
      return "done";
    default:
      return undefined;
  }
}
