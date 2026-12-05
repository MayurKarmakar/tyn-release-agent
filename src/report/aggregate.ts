import type { Decision } from "../agent/validator";

export type Verdict = "BLOCKED" | "NEEDS_REVIEW" | "READY";

export interface VerdictResult {
  verdict: Verdict;
  rule: string;
  counts: Record<Decision, number>;
}

/** Any mandatory FAIL blocks; otherwise any mandatory INSUFFICIENT_EVIDENCE needs review; all PASS is ready. */
export function overallVerdict(requirements: { id: string; decision: Decision; mandatory: boolean }[]): VerdictResult {
  if (requirements.length === 0) throw new Error("cannot compute a verdict without requirements");
  const counts: Record<Decision, number> = { PASS: 0, FAIL: 0, INSUFFICIENT_EVIDENCE: 0 };
  for (const r of requirements) counts[r.decision]++;
  const mandatory = requirements.filter((r) => r.mandatory);
  const failed = mandatory.filter((r) => r.decision === "FAIL").map((r) => r.id);
  const insufficient = mandatory.filter((r) => r.decision === "INSUFFICIENT_EVIDENCE").map((r) => r.id);
  if (failed.length) {
    return { verdict: "BLOCKED", rule: `Mandatory requirement(s) failed: ${failed.join(", ")}. Any mandatory FAIL blocks the release.`, counts };
  }
  if (insufficient.length) {
    return {
      verdict: "NEEDS_REVIEW",
      rule: `No mandatory requirement failed, but ${insufficient.join(", ")} lack sufficient evidence. Any INSUFFICIENT_EVIDENCE without a FAIL means NEEDS_REVIEW.`,
      counts,
    };
  }
  return { verdict: "READY", rule: "Every mandatory requirement passed.", counts };
}
