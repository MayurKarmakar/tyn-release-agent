// Imported comment: `Source comment i/N of SRC`, then `Recorded event <ts> | actor <a> | role <r>`, then the text.
// The recorded actor, role and time are the evidence; Jira's author and dates belong to the importer.
import { parseCommentHeader } from "../jira/recordFormat";

export interface ParsedComment {
  /** `<source_id>#c<index>`, e.g. `ABC-123#c4`. */
  ref: string;
  sourceId: string;
  index: number;
  total: number;
  jiraCommentId: string;
  recordedAt: string | null;
  actor: string | null;
  role: string | null;
  text: string;
}

const EVENT_RE = /^Recorded event (\S+) \| actor (.+?) \| role (.+)$/;

/** `fallback` gives a comment without the import header a ref from its position in Jira. */
export function parseComment(
  body: string,
  jiraCommentId: string,
  fallback: { sourceId: string; position: number; total: number },
): ParsedComment {
  const header = parseCommentHeader(body);
  const lines = body.split("\n");
  const rest = header ? lines.slice(1) : lines;
  const event = EVENT_RE.exec(rest[0] ?? "");
  const sourceId = header?.sourceId ?? fallback.sourceId;
  const index = header?.index ?? fallback.position;
  return {
    ref: `${sourceId}#c${index}`,
    sourceId,
    index,
    total: header?.total ?? fallback.total,
    jiraCommentId,
    recordedAt: event ? event[1]! : null,
    actor: event ? event[2]! : null,
    role: event ? event[3]! : null,
    text: (event ? rest.slice(1) : rest).join("\n").trim(),
  };
}

export function recordedTime(c: ParsedComment): number {
  if (!c.recordedAt) return Number.POSITIVE_INFINITY;
  const t = Date.parse(c.recordedAt);
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}
