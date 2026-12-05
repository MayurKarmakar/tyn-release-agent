// Text conventions the importer writes and the agent tools read back. No dataset imports: agent code uses it.
export const IMPORT_NOTE =
  "Import note: Jira author and created/updated times reflect the import. " +
  "Scenario actors, roles and event times are in the comment text.";

export const DESCRIPTION_SEPARATOR = "---";

export const sourceLabel = (sourceId: string) => `src-${sourceId}`;
export const kindLabel = (kind: string) => `rr-${kind}`;
export const releaseLabel = (release: string) => `release-${release}`;

export function parseLabels(labels: readonly string[]): { sourceId?: string; kind?: string; release?: string } {
  const pick = (prefix: string) => labels.find((l) => l.startsWith(prefix))?.slice(prefix.length);
  return { sourceId: pick("src-"), kind: pick("rr-"), release: pick("release-") };
}

export function commentHeader(sourceId: string, index: number, total: number): string {
  return `Source comment ${index}/${total} of ${sourceId}`;
}

const COMMENT_HEADER_RE = /^Source comment (\d+)\/(\d+) of (\S+)$/;

/** Null for comments the importer did not write. */
export function parseCommentHeader(body: string): { index: number; total: number; sourceId: string } | null {
  const firstLine = body.split("\n", 1)[0] ?? "";
  const m = COMMENT_HEADER_RE.exec(firstLine);
  if (!m) return null;
  return { index: Number(m[1]), total: Number(m[2]), sourceId: m[3]! };
}

export interface DescriptionHeader {
  sourceId: string;
  kind: string;
  release: string;
  recordedStatus: string;
  outgoingLinks: string[];
}

export function descriptionText(h: DescriptionHeader, body: string): string {
  return [
    `Source ID: ${h.sourceId}`,
    `Kind: ${h.kind}`,
    `Release: ${h.release}`,
    `Recorded status: ${h.recordedStatus}`,
    `Source links (outgoing): ${h.outgoingLinks.length ? h.outgoingLinks.join(", ") : "none"}`,
    IMPORT_NOTE,
    DESCRIPTION_SEPARATOR,
    body,
  ].join("\n");
}

export function parseDescription(text: string): { header: DescriptionHeader | null; body: string } {
  const lines = text.split("\n");
  const sep = lines.indexOf(DESCRIPTION_SEPARATOR);
  if (sep < 0) return { header: null, body: text };
  const fields = new Map<string, string>();
  for (const line of lines.slice(0, sep)) {
    const i = line.indexOf(": ");
    if (i > 0) fields.set(line.slice(0, i), line.slice(i + 2));
  }
  const sourceId = fields.get("Source ID");
  if (!sourceId) return { header: null, body: text };
  const links = fields.get("Source links (outgoing)") ?? "none";
  return {
    header: {
      sourceId,
      kind: fields.get("Kind") ?? "",
      release: fields.get("Release") ?? "",
      recordedStatus: fields.get("Recorded status") ?? "",
      outgoingLinks: links === "none" ? [] : links.split(",").map((s) => s.trim()).filter(Boolean),
    },
    body: lines.slice(sep + 1).join("\n"),
  };
}

export function stripSummaryPrefix(summary: string): string {
  return summary.replace(/^\[[^\]]+\]\s*/, "");
}
