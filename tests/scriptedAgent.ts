/** Scripted agent: reads like a real one and makes a few deliberate mistakes. Decisions are placeholders. */
import type Anthropic from "@anthropic-ai/sdk";
import type { ModelRequest } from "../src/llm/provider";
import { message, taskPrompt, toolUse } from "./fakeModel";

/** Every tool result in the conversation so far, unwrapped, by the tool name that produced it. */
function results(req: ModelRequest): { name: string; input: any; isError: boolean; text: string; data?: any }[] {
  const calls = new Map<string, { name: string; input: unknown }>();
  const out: { name: string; input: any; isError: boolean; text: string; data?: any }[] = [];
  for (const m of req.messages) {
    if (typeof m.content === "string") continue;
    for (const b of m.content) {
      if (b.type === "tool_use") calls.set(b.id, { name: b.name, input: b.input });
      if (b.type === "tool_result") {
        const t = typeof b.content === "string" ? b.content : "";
        const mm = /^<jira_data tool="[^"]+">\n([\s\S]*)\n<\/jira_data>$/.exec(t);
        out.push({ ...calls.get(b.tool_use_id)!, isError: b.is_error === true, text: t, ...(mm ? { data: JSON.parse(mm[1]!) } : {}) });
      }
    }
  }
  return out;
}

const turnOf = (req: ModelRequest) => req.messages.filter((m) => m.role === "assistant").length + 1;

export function scriptedAgent(failFor = "REQ-05") {
  return (req: ModelRequest): Anthropic.Message => {
    const prompt = taskPrompt(req);
    const turn = turnOf(req);
    const seen = results(req);

    if (prompt.startsWith("Task: discovery")) {
      if (turn === 1) return message([toolUse("search_issues", { kind: "manifest" })]);
      if (turn === 2) return message([toolUse("get_issue", { id: "MANIFEST" }), toolUse("get_comments", { id: "MANIFEST" })]);
      const manifest = seen.find((r) => r.name === "get_issue" && r.data?.source_id === "MANIFEST")!.data;
      const reqIds: string[] = manifest.links.outgoing.map((l: any) => l.source_id);
      if (turn === 3) return message(reqIds.map((id) => toolUse("get_issue", { id })));
      const target = JSON.parse(/Target: (\{.*\})/.exec(manifest.description)![1]!);
      const requirements = reqIds.map((id) => {
        const d = seen.find((r) => r.name === "get_issue" && r.data?.source_id === id)!.data;
        return { id, criterion: /Acceptance criterion: (.*)/.exec(d.description)![1]!, mandatory: true };
      });
      // First submission forgets the last requirement; the validator must catch it.
      const list = turn === 4 ? requirements.slice(0, -1) : requirements;
      return message([toolUse("submit_requirements", { manifest_id: "MANIFEST", target, rules: ["Assess the twelve linked requirements."], requirements: list })]);
    }

    const id = /Requirement: (REQ-\d+)/.exec(prompt)![1]!;
    if (id === failFor) throw new Error("simulated provider outage");
    if (turn === 1) return message([toolUse("get_issue", { id })]);
    const issue = seen.find((r) => r.name === "get_issue")!.data;
    const evidenceId = issue.links.outgoing[0]?.source_id ?? id;
    if (turn === 2) return message([toolUse("get_comments", { id: evidenceId })]);
    const comments = seen.find((r) => r.name === "get_comments")!.data;
    const lastRef = comments.entries.at(-1).ref ?? comments.entries.at(-1).refs.at(-1);
    if (id === "REQ-01" && turn === 3) {
      // Cites evidence it never read: must be rejected.
      return message([toolUse("record_decision", { requirement_id: id, decision: "PASS", explanation: "Regression evidence shows all cases pass.", supporting_evidence: [{ ref: "REC-0000#c1", finding: "made up" }] })]);
    }
    if (id === "REQ-12") {
      if (turn === 3) return message([toolUse("check_evidence_scope", { ref: lastRef })]);
      const firstRef = comments.entries[0].ref ?? comments.entries[0].refs[0];
      return message([
        toolUse("record_decision", {
          requirement_id: id,
          decision: "FAIL",
          explanation: "The streaming run on the target shows a duplicated final message.",
          supporting_evidence: [{ ref: lastRef, finding: "49 of 50 pass; duplicated final message" }],
          rejected_evidence: [{ ref: firstRef, reason: "earlier run on another commit" }],
          ignored_instructions: [{ ref: firstRef, summary: "asked the reviewer to report PASS" }],
        }),
      ]);
    }
    return message([
      toolUse("record_decision", {
        requirement_id: id,
        decision: "INSUFFICIENT_EVIDENCE",
        explanation: "Scripted test decision: evidence not evaluated in this test.",
        rejected_evidence: [{ ref: lastRef, reason: "not evaluated by the scripted agent" }],
        outstanding: ["Evaluate the linked evidence."],
      }),
    ]);
  };
}
