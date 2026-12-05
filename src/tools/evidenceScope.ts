// Reads the scope a result comment states and compares it with the target. Wording patterns only; no record knowledge.
import type { ParsedComment } from "./commentParser";

export interface Target {
  release: string;
  commit: string;
  prompt: string;
  environment: string;
  service: string;
}

export type ScopeField = keyof Target;
export const CORE_FIELDS = ["release", "commit", "service", "environment"] as const;
const FIELDS = [...CORE_FIELDS, "prompt"] as const;

export interface StatedScope {
  runId: string | null;
  supersedes: string[];
  fields: Partial<Record<ScopeField, string>>;
}

const RUN_ID = "[A-Z][A-Z0-9]*-\\d+";
const SUPERSEDES = new RegExp(`\\b(${RUN_ID})\\s+(?:explicitly\\s+)?[Ss]upersedes\\s+(${RUN_ID})`, "g");
// Each value must end at punctuation or the end of the text, so prose such as "service is down" is not read as a scope.
const FIELD_PATTERNS: Record<ScopeField, RegExp[]> = {
  release: [/\brelease\s+(R\d+(?:\.\d+)*)\b/i],
  commit: [/\bcommit\s+([0-9a-f]{7,40})\b/i],
  service: [/\bservice\s+([a-z0-9][a-z0-9-]*)(?=\s*[;,.:]|\s+for\b|\s*$)/i],
  environment: [
    /\benvironment\s+([a-z]+)(?=\s*[;,.:]|\s*$)/i,
    /\bapproval scope:\s*([a-z]+)\b/i,
    /\bfor\s+(production|staging|development|test)\b/i,
  ],
  prompt: [/\bprompt(?:\s+(?:bundle|version))?\s+(p\d+)\b/i],
};

export function parseScope(text: string): StatedScope {
  const supersedes: string[] = [];
  let runId: string | null = new RegExp(`\\b${RUN_ID}\\b`).exec(text)?.[0] ?? null;
  for (const m of text.matchAll(SUPERSEDES)) {
    runId = m[1]!;
    supersedes.push(m[2]!);
  }
  const fields: StatedScope["fields"] = {};
  for (const field of FIELDS) {
    for (const re of FIELD_PATTERNS[field]) {
      const value = re.exec(text)?.[1];
      if (value) {
        fields[field] = value;
        break;
      }
    }
  }
  return { runId, supersedes, fields };
}

export type FieldStatus = "match" | "mismatch" | "not_stated";

export interface FieldCheck {
  stated: string | null;
  target: string;
  status: FieldStatus;
  /** Ref of the other comment that stated it, when it was not the checked comment. */
  from?: string;
}

export interface ScopeCheck {
  ref: string;
  run_id: string | null;
  recorded_at: string | null;
  actor: string | null;
  role: string | null;
  fields: Record<ScopeField, FieldCheck>;
  /** From the release, commit, service and environment only. */
  applies: "yes" | "no" | "unknown";
  /** Separate, because it matters only for criteria about the prompt or answer quality. */
  prompt: FieldStatus;
  supersedes: string[];
  superseded_by: { ref: string; run_id: string }[];
  /** Other comments on the same issue about the same run that contributed fields. */
  related: string[];
}

const same = (field: ScopeField, a: string, b: string): boolean => {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (field !== "commit") return x === y;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 7 && long.startsWith(short);
};

const eq = (a: string | null, b: string | null): boolean => a !== null && b !== null && a.toUpperCase() === b.toUpperCase();

export function checkScope(target: Target, comment: ParsedComment, sameIssue: ParsedComment[]): ScopeCheck {
  const own = parseScope(comment.text);
  const others = sameIssue.filter((c) => c.ref !== comment.ref).map((c) => ({ c, s: parseScope(c.text) }));
  const related = others.filter(({ s }) => own.runId !== null && eq(s.runId, own.runId));

  const fields = Object.fromEntries(
    FIELDS.map((field): [ScopeField, FieldCheck] => {
      const stated = [
        ...(own.fields[field] ? [{ value: own.fields[field]!, from: undefined as string | undefined }] : []),
        ...related.flatMap(({ c, s }) => (s.fields[field] ? [{ value: s.fields[field]!, from: c.ref }] : [])),
      ];
      const wrong = stated.find((v) => !same(field, v.value, target[field]));
      const shown = wrong ?? stated[0];
      const status: FieldStatus = wrong ? "mismatch" : shown ? "match" : "not_stated";
      return [field, { stated: shown?.value ?? null, target: target[field], status, ...(shown?.from ? { from: shown.from } : {}) }];
    }),
  ) as Record<ScopeField, FieldCheck>;

  const core = CORE_FIELDS.map((f) => fields[f].status);
  return {
    ref: comment.ref,
    run_id: own.runId,
    recorded_at: comment.recordedAt,
    actor: comment.actor,
    role: comment.role,
    fields,
    applies: core.includes("mismatch") ? "no" : core.every((s) => s === "match") ? "yes" : "unknown",
    prompt: fields.prompt.status,
    supersedes: own.supersedes,
    superseded_by: others.flatMap(({ c, s }) => (own.runId && s.supersedes.some((id) => eq(id, own.runId)) ? [{ ref: c.ref, run_id: s.runId! }] : [])),
    related: related.map(({ c }) => c.ref),
  };
}
