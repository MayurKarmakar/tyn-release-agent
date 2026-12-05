import { describe, expect, it } from "vitest";
import { runAssessment } from "../src/agent/assess";
import { overallVerdict } from "../src/report/aggregate";
import { Trace } from "../src/telemetry/trace";
import { FakeModel } from "./fakeModel";
import { scriptedAgent } from "./scriptedAgent";
import { importedFakeJira, input, jiraClient, scriptedRun } from "./scriptedRun";

const client = async () => jiraClient(await importedFakeJira());

describe("runAssessment end to end (fake Jira, scripted model)", () => {
  it("discovers 12 requirements, investigates each in its own loop, and reports honestly", async () => {
    const { result: r, events, model } = await scriptedRun();

    expect(r.status).toBe("completed_with_errors");
    expect(r.discovery.loop.status).toBe("done");
    expect(r.discovery.manifest?.id).toBe("MANIFEST");
    expect(r.discovery.target).toMatchObject({ release: "R2.4", commit: "b7a91f2", prompt: "p7" });
    expect(r.requirements.map((q) => q.id)).toEqual(Array.from({ length: 12 }, (_, i) => `REQ-${String(i + 1).padStart(2, "0")}`));

    // The incomplete first discovery submission was rejected with the missing id.
    const rejected = events.find((e) => e.type === "tool_result" && e.name === "submit_requirements" && e.is_error);
    expect(rejected && "summary" in rejected ? rejected.summary : "").toContain("REQ-12");

    // REQ-01 cited evidence it never read; rejected, then corrected.
    const req01 = r.requirements.find((q) => q.id === "REQ-01")!;
    expect(req01.assessment_status).toBe("decided");
    expect(req01.loop.turns).toBe(4);

    // REQ-12: the cited comment is enriched for the report.
    const req12 = r.requirements.find((q) => q.id === "REQ-12")!;
    expect(req12.decision).toBe("FAIL");
    expect(req12.loop.turns).toBe(4); // get_issue, get_comments, check_evidence_scope, record_decision
    expect(req12.supporting_evidence[0]!.comment).toMatchObject({ role: "QA Lead", url: expect.stringContaining("focusedCommentId=") });

    // REQ-05's model calls failed: recorded, not dropped, and isolated from the others.
    const req05 = r.requirements.find((q) => q.id === "REQ-05")!;
    expect(req05).toMatchObject({ decision: "INSUFFICIENT_EVIDENCE", assessment_status: "agent_error" });
    expect(req05.loop.error).toContain("simulated provider outage");
    expect(r.requirements.filter((q) => q.assessment_status === "agent_error")).toHaveLength(1);

    expect(r.overall?.verdict).toBe("BLOCKED");
    expect(r.usage.input_tokens).toBe(model.requests.length * 100 - 100); // every request but the failed one
    expect(events.filter((e) => e.type === "loop_start")).toHaveLength(13);
  });

  it("assesses only the requested requirements when asked", async () => {
    const { result: r } = await scriptedRun({ failFor: "none", options: { only: ["req-12"] } });
    expect(r.status).toBe("completed");
    expect(r.requirements.map((q) => q.id)).toEqual(["REQ-12"]);
    expect(r.discovery.requirement_ids).toHaveLength(12);
    expect(r.overall?.verdict).toBe("BLOCKED");
  });

  it("rejects requirement ids that discovery did not find", async () => {
    const { result: r } = await scriptedRun({ failFor: "none", options: { only: ["REQ-99"] } });
    expect(r.status).toBe("failed");
    expect(r.error).toContain("Unknown requirement id(s): REQ-99. Discovered: REQ-01");
    expect(r.requirements).toEqual([]);
    expect(r.discovery.requirement_ids).toHaveLength(12); // discovery is kept
  });

  it("reports a failed discovery without inventing requirements", async () => {
    const model = new FakeModel(() => {
      throw new Error("no balance");
    });
    const r = await runAssessment({ client: await client(), model, trace: new Trace() }, input);
    expect(r.status).toBe("discovery_failed");
    expect(r.overall).toBeNull();
    expect(r.requirements).toEqual([]);
    expect(r.discovery.loop.error).toContain("no balance");
  });
});

describe("overallVerdict", () => {
  const v = (...d: ("PASS" | "FAIL" | "INSUFFICIENT_EVIDENCE")[]) => overallVerdict(d.map((decision, i) => ({ id: `R${i}`, decision, mandatory: true }))).verdict;
  it("applies BLOCKED > NEEDS_REVIEW > READY", () => {
    expect(v("PASS", "FAIL", "INSUFFICIENT_EVIDENCE")).toBe("BLOCKED");
    expect(v("PASS", "INSUFFICIENT_EVIDENCE")).toBe("NEEDS_REVIEW");
    expect(v("PASS", "PASS")).toBe("READY");
  });
  it("ignores non-mandatory requirements for blocking", () => {
    expect(overallVerdict([{ id: "a", decision: "FAIL", mandatory: false }, { id: "b", decision: "PASS", mandatory: true }]).verdict).toBe("READY");
  });
});
