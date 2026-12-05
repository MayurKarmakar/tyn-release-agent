// One plain-text ADF paragraph per line keeps text exact. API v2 wiki markup would rewrite `{ [ * |`.
export interface AdfNode {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: AdfNode[];
  marks?: unknown[];
}

export interface AdfDoc {
  type: "doc";
  version: 1;
  content: AdfNode[];
}

export function textToAdf(text: string): AdfDoc {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  return {
    type: "doc",
    version: 1,
    content: lines.map((line) =>
      line.length > 0
        ? { type: "paragraph", content: [{ type: "text", text: line }] }
        : { type: "paragraph", content: [] },
    ),
  };
}

function inlineText(node: AdfNode): string {
  switch (node.type) {
    case "text":
      return node.text ?? "";
    case "hardBreak":
      return "\n";
    case "mention":
    case "emoji":
      return String(node.attrs?.text ?? "");
    case "inlineCard":
      return String(node.attrs?.url ?? "");
    default:
      return (node.content ?? []).map(inlineText).join("");
  }
}

const INLINE_CONTAINERS = new Set(["paragraph", "heading", "codeBlock"]);

function blockText(node: AdfNode): string {
  if (INLINE_CONTAINERS.has(node.type)) return (node.content ?? []).map(inlineText).join("");
  if (node.type === "rule") return "---";
  if (node.content) return node.content.map(blockText).join("\n");
  return inlineText(node);
}

export function adfToText(doc: unknown): string {
  if (doc == null) return "";
  if (typeof doc === "string") return doc;
  const node = doc as AdfNode;
  if (node.type !== "doc") return blockText(node);
  return (node.content ?? []).map(blockText).join("\n");
}
