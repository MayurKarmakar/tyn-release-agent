import Anthropic from "@anthropic-ai/sdk";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runAssessment, type AssessOptions } from "../src/agent/assess";
import { writeOutputs } from "../src/report/outputs";
import { renderReport } from "../src/report/render";
import { buildMetrics } from "../src/telemetry/metrics";
import { Trace, totalTokens } from "../src/telemetry/trace";
import { FakeModel, taskPrompt, type Script } from "./fakeModel";
import { importedFakeJira, input, jiraClient } from "./scriptedRun";
import { scriptedAgent } from "./scriptedAgent";

async function run(script: Script, options: Partial<AssessOptions> = {}) {
  const jira = await importedFakeJira();
  const trace = new Trace();
  const result = await runAssessment({ client: jiraClient(jira), model: new FakeModel(script), trace }, input, { concurrency: 3, ...options });
  return { result, trace, jira };
}

const isRequirementTask = (req: Parameters<Script>[0]) => taskPrompt(req).startsWith("Task: assess");
const outcomeStatuses = (r: Awaited<ReturnType<typeof run>>["result"]) => Object.fromEntries(r.requirements.map((q) => [q.id, q.loop.status]));

afterEach(async () => {
  (await importedFakeJira()).failReads = { remaining: 0, status: 503 };
});

describe("Jira failures", () => {
  it("rides out transient 503s: same decisions as a clean run", async () => {
    const clean = await run(scriptedAgent("none"));
    const jira = await importedFakeJira();
    jira.failReads = { remaining: 3, status: 503, match: /\/comment$/ };
    const flaky = await run(scriptedAgent("none"));
    expect(flaky.result.status).toBe("completed");
    expect(flaky.result.requirements.map((q) => [q.id, q.decision])).toEqual(clean.result.requirements.map((q) => [q.id, q.decision]));
    expect(flaky.result.jira_requests).toBe(clean.result.jira_requests + 3);
  });

  it("stops every loop when Jira rejects the credentials mid-run, and still reports all requirements", async () => {
    const jira = await importedFakeJira();
    const inner = scriptedAgent("none");
    const { result, trace } = await run((req) => {
      if (isRequirementTask(req)) jira.failReads = { remaining: Infinity, status: 401 };
      return inner(req);
    });

    expect(result.status).toBe("completed_with_errors");
    expect(result.error).toContain("HTTP 401");
    expect(result.requirements).toHaveLength(12);
    expect(result.requirements.every((q) => q.assessment_status === "agent_error")).toBe(true);
    expect(Object.values(outcomeStatuses(result)).every((s) => s === "aborted")).toBe(true);

    const dir = await mkdtemp(join(tmpdir(), "tyn-robust-"));
    try {
      await writeOutputs(dir, result, trace);
      const md = await readFile(join(dir, "report.md"), "utf8");
      expect(md).toContain("**Run stopped early:**");
      expect(md).toContain("HTTP 401");
      expect(JSON.parse(await readFile(join(dir, "metrics.json"), "utf8")).loops).toHaveLength(13);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports a run that cannot read Jira at all, and writes every output", async () => {
    const jira = await importedFakeJira();
    jira.failReads = { remaining: Infinity, status: 503 };
    const { result, trace } = await run(scriptedAgent("none"));

    expect(result.status).toBe("failed");
    expect(result.error).toContain("Could not read the Jira project");
    expect(result.requirements).toEqual([]);
    expect(result.overall).toBeNull();
    const md = renderReport(result);
    expect(md).toContain("## Run failed");
    expect(md).toContain("**Verdict: NOT ASSESSED**");

    const m = buildMetrics(result, trace.events);
    expect(m.loops).toEqual([]);
    expect(m.wall_time_ms.requirements).toBeNull();
    const dir = await mkdtemp(join(tmpdir(), "tyn-robust-"));
    try {
      expect(await writeOutputs(dir, result, trace)).toHaveLength(5);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("model failures", () => {
  const apiError = (status: number, message: string) => new Anthropic.APIError(status, { error: { message } }, `${status} ${message}`, new Headers());

  it("stops the remaining loops when the balance runs out", async () => {
    const inner = scriptedAgent("none");
    const { result } = await run((req) => {
      if (isRequirementTask(req) && taskPrompt(req).includes("Requirement: REQ-02")) throw apiError(402, "Insufficient Balance");
      return inner(req);
    });

    expect(result.status).toBe("completed_with_errors");
    expect(result.error).toContain("insufficient_balance");
    expect(result.requirements).toHaveLength(12);
    const statuses = outcomeStatuses(result);
    expect(statuses["REQ-02"]).toBe("model_error");
    for (let i = 4; i <= 12; i++) {
      const q = result.requirements.find((r) => r.id === `REQ-${String(i).padStart(2, "0")}`)!;
      expect(q.loop).toMatchObject({ status: "aborted", turns: 0 });
      expect(q.assessment_status).toBe("agent_error");
    }
  });

  it("reports a model that does not exist as a failed discovery", async () => {
    const { result } = await run(() => {
      throw apiError(404, "model not found");
    });
    expect(result.status).toBe("discovery_failed");
    expect(result.error).toContain("not_found");
    expect(result.overall).toBeNull();
  });
});

describe("token budget", () => {
  it("stops the run at the budget, with every requirement still reported", async () => {
    const { result, trace } = await run(scriptedAgent("none"), { maxRunTokens: 1000 });

    expect(result.status).toBe("completed_with_errors");
    expect(result.error).toContain("token budget");
    expect(result.requirements).toHaveLength(12);
    expect(Object.values(outcomeStatuses(result))).toContain("token_budget_exhausted");
    expect(result.requirements.filter((q) => q.assessment_status === "agent_error").length).toBeGreaterThan(0);
    // Only requests already in flight can overshoot: at most one per parallel loop.
    expect(totalTokens(result.usage)).toBeLessThanOrEqual(1000 + 3 * 120);
    expect(totalTokens(result.usage)).toBe(trace.events.flatMap((e) => (e.type === "loop_end" ? [totalTokens(e.usage)] : [])).reduce((a, b) => a + b, 0));
  });
});

describe("tool errors are visible", () => {
  it("shows the count in the report", async () => {
    const { result } = await run(scriptedAgent("none"), { only: ["REQ-12"] });
    const flagged = structuredClone(result);
    flagged.requirements[0]!.loop.tool_errors = 2;
    const md = renderReport(flagged);
    expect(md).toContain("decided (2 tool errors)");
    expect(md).toContain("(2 failed)");
    expect(renderReport(result)).not.toContain("tool error");
  });
});
