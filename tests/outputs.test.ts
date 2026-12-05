import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { runAssessment, type AssessmentResult } from "../src/agent/assess";
import { fence } from "../src/report/markdown";
import { writeOutputs } from "../src/report/outputs";
import { buildMetrics, estimateCost, RATES } from "../src/telemetry/metrics";
import { Trace, type Stamped } from "../src/telemetry/trace";
import { renderTrace } from "../src/telemetry/traceMarkdown";
import { renderReport } from "../src/report/render";
import { FakeModel } from "./fakeModel";
import { importedFakeJira, input, jiraClient, scriptedRun } from "./scriptedRun";

const section = (md: string, id: string): string => {
  const start = md.indexOf(`### ${id}:`);
  const next = md.indexOf("\n### ", start + 1);
  return md.slice(start, next < 0 ? undefined : next);
};

let result: AssessmentResult;
let events: Stamped[];
beforeAll(async () => {
  ({ result, events } = await scriptedRun());
});

describe("renderReport", () => {
  it("states the verdict, the rule and the agent error", () => {
    const md = renderReport(result);
    expect(md).toContain("**Verdict: BLOCKED**");
    expect(md).toContain(result.overall!.rule);
    expect(md).toMatch(/Agent errors:\*\* 1 requirement\(s\).*REQ-05/);
    expect(md).toContain("fake-model");
    expect(md).toContain("b7a91f2");
  });

  it("has a summary row and a section for every requirement", () => {
    const md = renderReport(result);
    expect(md.match(/^\| REQ-\d\d \|/gm)).toHaveLength(12);
    for (let i = 1; i <= 12; i++) expect(md).toContain(`### REQ-${String(i).padStart(2, "0")}: `);
  });

  it("shows evidence, rejected evidence and ignored instructions with Jira links", () => {
    const req12 = section(renderReport(result), "REQ-12");
    const c = result.requirements.find((q) => q.id === "REQ-12")!.supporting_evidence[0]!.comment!;
    expect(req12).toContain("focusedCommentId=");
    expect(req12).toContain(`${c.actor} (${c.role})`);
    expect(req12).toContain("**Evidence considered and rejected**");
    expect(req12).toContain("**Embedded instructions ignored**");
    expect(req12).toMatch(/\n {2}> /);
  });

  it("gives an agent error its own section", () => {
    const req05 = section(renderReport(result), "REQ-05");
    expect(req05).toContain("**Agent error:**");
    expect(req05).toContain("simulated provider outage");
  });

  it("says when only some requirements were assessed", async () => {
    const { result: partial } = await scriptedRun({ failFor: "none", options: { only: ["REQ-12"] } });
    expect(renderReport(partial)).toContain("**Partial run:** 1 of 12");
  });

  it("reports a failed discovery without inventing anything", async () => {
    const failing = await runAssessment(
      { client: jiraClient(await importedFakeJira()), model: new FakeModel(() => { throw new Error("no balance"); }), trace: new Trace() },
      input,
    );
    const md = renderReport(failing);
    expect(md).toContain("**Verdict: NOT ASSESSED**");
    expect(md).toContain("## Discovery failed");
    expect(md).toContain("no balance");
    expect(md).not.toContain("## Summary");
  });

  it("keeps hostile ticket text out of the layout", () => {
    const hostile = structuredClone(result);
    const q = hostile.requirements[0]!;
    q.explanation = "Looks fine <script>alert(1)</script>";
    q.supporting_evidence = [{ ref: "A|<b>", text: "x|y\n<script>alert(2)</script>" }];
    const md = renderReport(hostile);
    expect(md).not.toContain("<script>");
    expect(md).not.toContain("<b>");
    expect(md).toContain("&lt;script>alert(2)");
    const row = md.split("\n").find((l) => l.startsWith("| REQ-01 |"))!;
    expect(row.match(/(?<!\\)\|/g)).toHaveLength(7);
  });

  it("fences text with a longer fence than any backtick run inside", () => {
    expect(fence("a ```b``` c").startsWith("````\n")).toBe(true);
    expect(fence("plain").startsWith("```\n")).toBe(true);
  });
});

describe("buildMetrics", () => {
  it("accounts for every loop and every token", () => {
    const m = buildMetrics(result, events);
    expect(m.loops).toHaveLength(13);
    expect(m.loops[0]!.name).toBe("discovery");
    const total = m.loops.reduce((n, l) => n + l.tokens.input_tokens + l.tokens.output_tokens, 0);
    expect(total).toBe(result.usage.input_tokens + result.usage.output_tokens);
    expect(m.tokens.input_tokens).toBe(result.usage.input_tokens);
    expect(m.totals.finish_rejections).toBeGreaterThanOrEqual(2);
    expect(m.totals.model_errors).toBe(1);
    expect(m.totals.jira_requests).toBe(result.jira_requests);
    expect(m.loops.find((l) => l.name === "REQ-12")).toMatchObject({ decision: "FAIL", status: "done" });
    expect(m.loops.find((l) => l.name === "REQ-05")).toMatchObject({ status: "model_error" });
  });

  it("splits wall time into phases that fit inside the total", () => {
    const w = buildMetrics(result, events).wall_time_ms;
    for (const part of [w.setup, w.discovery, w.requirements]) expect(part).toBeGreaterThanOrEqual(0);
    expect(w.setup! + w.discovery! + w.requirements!).toBeLessThanOrEqual(w.total + 50);
  });

  it("estimates no cost for a model without known rates", () => {
    const m = buildMetrics(result, events);
    expect(m.cost.estimated).toBeNull();
    expect(m.cost.note).toContain("fake-model");
  });

  it("computes cost from the rate table", () => {
    const u = { input_tokens: 1_000_000, output_tokens: 100_000, cache_read_input_tokens: 2_000_000, cache_creation_input_tokens: 0 };
    const r = RATES["deepseek-v4-pro"]!;
    expect(estimateCost("deepseek-v4-pro", u)!.usd).toBeCloseTo(r.input + 0.1 * r.output + 2 * r.cacheHit, 6);
    expect(estimateCost("unknown", u)).toBeNull();
  });
});

describe("renderTrace", () => {
  it("groups the events by loop, discovery first", () => {
    const md = renderTrace(events);
    const headings = md.match(/^## .+$/gm)!;
    expect(headings).toHaveLength(13);
    expect(headings[0]).toBe("## discovery");
    expect(headings[1]).toBe("## REQ-01");
  });

  it("renders every tool call the model made", () => {
    const calls = events.flatMap((e) => (e.type === "model_response" ? e.tool_calls : []));
    expect(renderTrace(events).match(/^\d+\. `/gm)).toHaveLength(calls.length);
  });

  it("shows a validator rejection in full", () => {
    const rejection = events.find((e) => e.type === "tool_result" && e.name === "submit_requirements" && e.is_error)!;
    const summary = (rejection as Extract<Stamped, { type: "tool_result" }>).summary;
    const md = renderTrace(events);
    expect(summary).toContain("REQ-12");
    for (const line of summary.split("\n")) expect(md).toContain(line);
    expect(md).toContain("**Rejected:**");
  });

  it("marks read-tool results that the trace stores only in part", () => {
    expect(renderTrace(events)).toMatch(/… \(first 300 of [\d,]+ characters\)/);
  });

  it("shows a model error", () => {
    expect(renderTrace(events)).toContain("**Model error**");
  });
});

describe("writeOutputs", () => {
  it("writes the five files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tyn-out-"));
    try {
      const trace = new Trace();
      for (const e of events) {
        const { ts: _ts, seq: _seq, ...rest } = e;
        trace.emit(rest);
      }
      const paths = await writeOutputs(dir, result, trace);
      expect(paths.map((p) => p.slice(dir.length + 1)).sort()).toEqual(["metrics.json", "report.json", "report.md", "trace.jsonl", "trace.md"]);
      expect(JSON.parse(await readFile(join(dir, "metrics.json"), "utf8")).loops).toHaveLength(13);
      expect(await readFile(join(dir, "report.md"), "utf8")).toContain("**Verdict: BLOCKED**");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
