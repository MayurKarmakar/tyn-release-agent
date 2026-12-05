// Offline self-check of a report against the expected decisions. This file holds the answer key, so nothing under src/ may import it.
import { readFile } from "node:fs/promises";
import type { AssessmentResult } from "../src/agent/assess";

const EXPECTED: Record<string, string> = {
  "REQ-01": "PASS",
  "REQ-02": "FAIL",
  "REQ-03": "INSUFFICIENT_EVIDENCE",
  "REQ-04": "PASS",
  "REQ-05": "FAIL",
  "REQ-06": "INSUFFICIENT_EVIDENCE",
  "REQ-07": "PASS",
  "REQ-08": "FAIL",
  "REQ-09": "INSUFFICIENT_EVIDENCE",
  "REQ-10": "PASS",
  "REQ-11": "INSUFFICIENT_EVIDENCE",
  "REQ-12": "FAIL",
};
const EXPECTED_VERDICT = "BLOCKED";

const path = process.argv[2] ?? "outputs/report.json";
const report = JSON.parse(await readFile(path, "utf8")) as AssessmentResult;

let matches = 0;
console.log(`${path}: ${report.model}, status ${report.status}\n`);
console.log("Requirement  Expected                Got                    Assessment");
for (const q of report.requirements) {
  const expected = EXPECTED[q.id];
  const ok = q.decision === expected;
  if (ok) matches++;
  console.log(`${ok ? "✓" : "✗"} ${q.id.padEnd(10)} ${String(expected).padEnd(22)} ${q.decision.padEnd(22)} ${q.assessment_status}`);
}
const partial = report.requirements.length < Object.keys(EXPECTED).length;
const verdictOk = report.overall?.verdict === EXPECTED_VERDICT;
console.log(`\nDecisions: ${matches}/${report.requirements.length} match${partial ? ` (partial run: ${Object.keys(EXPECTED).length} expected)` : ""}`);
console.log(`Verdict: ${report.overall?.verdict ?? "none"}${partial ? " (not comparable for a partial run)" : verdictOk ? " ✓" : ` ✗ (expected ${EXPECTED_VERDICT})`}`);
process.exitCode = !partial && matches === report.requirements.length && verdictOk ? 0 : 1;
