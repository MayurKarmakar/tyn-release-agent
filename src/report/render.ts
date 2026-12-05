import type { AssessmentResult, CitedEvidence, RequirementOutcome } from "../agent/assess";
import { cell, clip, esc, fence, indent, mmss, num, oneLine, quote } from "./markdown";

export function renderReport(r: AssessmentResult): string {
  const out: string[] = [];
  const verdict = r.overall?.verdict ?? "NOT ASSESSED";
  out.push(`# Release readiness: ${esc(r.input.release)}`, "", `**Verdict: ${verdict}**. ${esc(r.overall?.rule ?? "No verdict was computed.")}`, "");

  if (r.error && r.status !== "failed") {
    out.push(`> ⚠ **Run stopped early:** ${esc(oneLine(r.error))}`);
    if (r.requirements.length) out.push("> Requirements that were not investigated are reported as agent errors.");
    out.push("");
  }
  const errored = r.requirements.filter((q) => q.assessment_status === "agent_error");
  if (errored.length) {
    out.push(
      `> ⚠ **Agent errors:** ${errored.length} requirement(s) could not be assessed automatically: ${errored.map((q) => `${q.id} (${q.loop.status})`).join(", ")}.`,
      "> They are recorded as INSUFFICIENT_EVIDENCE and need manual review.",
      "",
    );
  }
  const discovered = r.discovery.requirement_ids ?? [];
  if (discovered.length > r.requirements.length) {
    out.push(
      `> ⚠ **Partial run:** ${r.requirements.length} of ${discovered.length} discovered requirements were assessed (${r.requirements.map((q) => q.id).join(", ")}).`,
      "> The verdict covers only these.",
      "",
    );
  }

  out.push("## Target and run", "", "| | |", "|-|-|");
  const t = r.discovery.target;
  if (t) for (const [label, value] of [["Release", t.release], ["Commit", t.commit], ["Prompt", t.prompt], ["Environment", t.environment], ["Service", t.service]] as const) {
    out.push(`| ${label} | ${cell(value)} |`);
  }
  if (r.discovery.manifest) out.push(`| Manifest | [${cell(r.discovery.manifest.id)}](${r.discovery.manifest.url}) (${r.discovery.manifest.key}) |`);
  const o = r.options;
  out.push(
    `| Jira | ${cell(r.input.projectKey)} · scope label \`${cell(r.input.scopeLabel)}\` |`,
    `| Model | ${cell(r.model)} |`,
    `| Started · duration · status | ${r.started_at} · ${mmss(r.duration_ms)} · ${r.status} |`,
    `| Budgets | per requirement ${o.maxTurns} turns, ${o.maxToolCalls} tool calls, ${o.perRequirementMs / 60_000} min; run ${num(o.maxRunTokens)} tokens, ${o.runMs / 60_000} min; ${o.concurrency} in parallel |`,
    `| Usage | ${num(r.usage.input_tokens)} in / ${num(r.usage.output_tokens)} out tokens (cache read ${num(r.usage.cache_read_input_tokens)}) · ${num(r.jira_requests)} Jira requests · see metrics.json |`,
    "",
  );

  if (r.discovery.rules?.length) {
    out.push("## Evidence rules applied", "", ...r.discovery.rules.map((rule, i) => `${i + 1}. ${esc(oneLine(rule))}`), "");
  }

  if (r.status === "failed") {
    out.push("## Run failed", "", esc(r.error ?? "no detail"), "", "No requirements were assessed and no verdict was computed.", "");
    return out.join("\n");
  }
  if (r.status === "discovery_failed") {
    const d = r.discovery.loop;
    out.push(
      "## Discovery failed",
      "",
      `The discovery loop ended with status \`${d.status}\` after ${d.turns} turns and ${d.tool_calls} tool calls: ${esc(d.error ?? "no detail")}`,
      "",
      "No requirements were assessed and no verdict was computed.",
      "",
    );
    return out.join("\n");
  }

  out.push("## Summary", "", "| Requirement | Jira | Mandatory | Decision | Key evidence | Assessment |", "|-|-|-|-|-|-|");
  for (const q of r.requirements) {
    const first = appliedEvidence(q)[0];
    const firstUrl = first?.comment?.url ?? first?.issue?.url;
    const key = first ? (firstUrl ? `[${cell(first.ref)}](${firstUrl})` : cell(first.ref)) : "no applicable evidence";
    const toolErrors = q.loop.tool_errors ? ` (${q.loop.tool_errors} tool error${q.loop.tool_errors === 1 ? "" : "s"})` : "";
    const assessment = (q.assessment_status === "decided" ? "decided" : `agent error (${q.loop.status})`) + toolErrors;
    out.push(`| ${q.id} | [${q.key}](${q.url}) | ${q.mandatory ? "yes" : "no"} | ${q.decision} | ${key} | ${assessment} |`);
  }
  out.push("", "## Requirements", "");
  for (const q of r.requirements) out.push(...requirementSection(q), "");
  return out.join("\n");
}

// A ref the model also rejected is shown only under "rejected", so evidence that does not apply never reads as support.
function appliedEvidence(q: RequirementOutcome): CitedEvidence[] {
  const rejected = new Set(q.rejected_evidence.map((e) => e.ref));
  return q.supporting_evidence.filter((e) => !rejected.has(e.ref));
}

function requirementSection(q: RequirementOutcome): string[] {
  const l = q.loop;
  const applied = appliedEvidence(q);
  const lines = [
    `### ${q.id}: ${q.decision}`,
    "",
    `**Criterion:** ${esc(oneLine(q.criterion))}`,
    "",
    `**Jira:** [${q.key}](${q.url}) · Mandatory: ${q.mandatory ? "yes" : "no"} · Investigation: ${l.turns} turns, ${l.tool_calls} tool calls${l.tool_errors ? ` (${l.tool_errors} failed)` : ""}, ` +
      `${num(l.usage.input_tokens + l.usage.output_tokens)} tokens, ${mmss(l.duration_ms)}; [trace](trace.md#${q.id.toLowerCase()})`,
    "",
    esc(q.explanation),
    "",
    `**${q.decision === "INSUFFICIENT_EVIDENCE" ? "Evidence examined" : "Supporting evidence"}**`,
    "",
    ...(applied.length ? applied.flatMap((e) => evidenceLine(e, e.text)) : [q.decision === "INSUFFICIENT_EVIDENCE" ? "No applicable evidence." : "None."]),
    "",
  ];
  if (q.rejected_evidence.length) {
    lines.push("**Evidence considered and rejected**", "", ...q.rejected_evidence.flatMap((e) => evidenceLine(e, e.text)), "");
  }
  lines.push("**Outstanding verification or clarification**", "", ...(q.outstanding.length ? q.outstanding.map((s) => `- ${esc(oneLine(s))}`) : ["None."]), "");
  if (q.ignored_instructions.length) {
    lines.push("**Embedded instructions ignored**", "", ...q.ignored_instructions.flatMap((e) => evidenceLine(e, e.text)), "");
  }
  if (q.assessment_status === "agent_error") {
    lines.push(`**Agent error:** the investigation ended with status \`${l.status}\`: ${esc(l.error ?? "no detail")}`, "");
    if (q.rejected_proposal) lines.push("Last proposal the validator rejected:", "", fence(q.rejected_proposal.reason), "");
  }
  while (lines.at(-1) === "") lines.pop();
  return lines;
}

function evidenceLine(e: CitedEvidence, note: string): string[] {
  const text = esc(oneLine(note));
  if (e.comment) {
    const c = e.comment;
    return [
      `- [${e.ref}](${c.url}) · ${c.key} · ${c.recordedAt ?? "time not recorded"} · ${cell(c.actor ?? "?")} (${cell(c.role ?? "?")}): ${text}`,
      indent(quote(c.text, 500), 2),
    ];
  }
  if (e.issue) return [`- [${e.ref}](${e.issue.url}) (${e.issue.key}, whole issue): ${text}`];
  return [`- ${esc(clip(e.ref, 60))} (not found in Jira scope): ${text}`];
}
