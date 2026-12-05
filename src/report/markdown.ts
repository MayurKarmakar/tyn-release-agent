// Ticket and model text is untrusted: every helper keeps it from breaking the layout or injecting HTML.
export const esc = (s: string): string => s.replace(/</g, "&lt;");

export function clip(s: string, max: number): string {
  const t = s.trim();
  return t.length > max ? `${t.slice(0, max).trimEnd()}…` : t;
}

export const oneLine = (s: string): string => s.replace(/\s*\n\s*/g, " ");

export const cell = (s: string): string => oneLine(esc(s)).replace(/\|/g, "\\|");

export const quote = (s: string, max: number): string =>
  esc(clip(s, max))
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");

/** The fence is longer than any backtick run inside, so the text cannot close it early. */
export function fence(s: string, lang = ""): string {
  const longest = Math.max(0, ...[...s.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return `${ticks}${lang}\n${s}\n${ticks}`;
}

export const indent = (s: string, spaces: number): string => s.split("\n").map((l) => " ".repeat(spaces) + l).join("\n");

export function mmss(ms: number): string {
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export const num = (n: number): string => n.toLocaleString("en-US");
