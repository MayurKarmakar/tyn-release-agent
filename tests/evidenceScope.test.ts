import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { validateDecision, type DiscoveredRequirement } from "../src/agent/validator";
import type { JiraConfig } from "../src/config";
import { loadDataset, type Dataset } from "../src/dataset/load";
import { runImport } from "../src/importer/import";
import { JiraClient } from "../src/jira/client";
import type { ParsedComment } from "../src/tools/commentParser";
import { createToolContext, SeenRefs, type ToolContext } from "../src/tools/context";
import { runTool } from "../src/tools/definitions";
import { checkScope, parseScope, type Target } from "../src/tools/evidenceScope";
import { FakeJira } from "./fakeJira";

const target: Target = { release: "R9.9", commit: "abc1234", prompt: "p2", environment: "production", service: "svc-x" };

const comment = (index: number, text: string): ParsedComment => ({
  ref: `ISSUE#c${index}`,
  sourceId: "ISSUE",
  index,
  total: 9,
  jiraCommentId: String(index),
  recordedAt: null,
  actor: "Ann",
  role: "QA Lead",
  text,
});

describe("parseScope", () => {
  it("reads a semicolon list with a run id", () => {
    expect(parseScope("Run RUN-1: release R1.0; commit abcdef1; service svc-a; environment production; prompt p3. 5 of 5 pass.")).toEqual({
      runId: "RUN-1",
      supersedes: [],
      fields: { release: "R1.0", commit: "abcdef1", service: "svc-a", environment: "production", prompt: "p3" },
    });
  });

  it("reads a comma list with the environment after 'for'", () => {
    const s = parseScope("Approved release R1.0, commit abcdef1, service svc-a for production from an engineering standpoint.");
    expect(s.fields).toEqual({ release: "R1.0", commit: "abcdef1", service: "svc-a", environment: "production" });
    expect(s.runId).toBeNull();
  });

  it("reads an approval scope", () => {
    expect(parseScope("Approved: release R1.0, commit abcdef1, service svc-a. Approval scope: staging.").fields).toMatchObject({
      service: "svc-a",
      environment: "staging",
    });
  });

  it("reads a prompt bundle", () => {
    expect(parseScope("Eval EVAL-9 harness configured with prompt bundle p6 (frozen on 2026-11-01).")).toMatchObject({ runId: "EVAL-9", fields: { prompt: "p6" } });
  });

  it("reads a supersede statement and takes the superseding run as the run", () => {
    const s = parseScope("RUN-2 explicitly supersedes RUN-1. Retest on release R1.0; commit abcdef1; service svc-a; environment production: 7 of 7 pass.");
    expect(s).toMatchObject({ runId: "RUN-2", supersedes: ["RUN-1"], fields: { release: "R1.0", environment: "production" } });
  });

  it("reads nothing from a claim or from prose that merely uses the words", () => {
    expect(parseScope("Tested on my machine; the service is down for now and the release is late.").fields).toEqual({});
  });
});

describe("checkScope", () => {
  const stated = "release R9.9; commit abc1234; service svc-x; environment production";

  it("takes fields stated in another comment about the same run", () => {
    const c1 = comment(1, "Eval EVAL-9 harness configured with prompt bundle p1.");
    const c2 = comment(2, `EVAL-9 completed: ${stated}. Accuracy 95 percent.`);
    const check = checkScope(target, c2, [c1, c2]);
    expect(check.applies).toBe("yes");
    expect(check.prompt).toBe("mismatch");
    expect(check.fields.prompt).toMatchObject({ stated: "p1", target: "p2", from: "ISSUE#c1" });
    expect(check.related).toEqual(["ISSUE#c1"]);
  });

  it("does not take fields from a different run", () => {
    const c1 = comment(1, "RUN-5: release R9.9; commit abc1234; service svc-x; environment staging.");
    const c2 = comment(2, `RUN-6: ${stated}.`);
    const check = checkScope(target, c2, [c1, c2]);
    expect(check.fields.environment.status).toBe("match");
    expect(check.related).toEqual([]);
  });

  it("finds the comment that supersedes a run, and not the other way round", () => {
    const c1 = comment(1, `RUN-3: ${stated}. 9 of 10 pass.`);
    const c2 = comment(2, `RUN-4 supersedes RUN-3. Retest on ${stated}: 10 of 10 pass.`);
    expect(checkScope(target, c1, [c1, c2]).superseded_by).toEqual([{ ref: "ISSUE#c2", run_id: "RUN-4" }]);
    const second = checkScope(target, c2, [c1, c2]);
    expect(second.supersedes).toEqual(["RUN-3"]);
    expect(second.superseded_by).toEqual([]);
  });

  it("decides whether the result applies from the four core fields", () => {
    expect(checkScope(target, comment(1, `RUN-1: ${stated}.`), []).applies).toBe("yes");
    expect(checkScope(target, comment(1, "RUN-1: release R9.9; commit 1111111; service svc-x; environment production."), []).applies).toBe("no");
    expect(checkScope(target, comment(1, "Tested on my machine, it works."), []).applies).toBe("unknown");
  });

  it("matches a long commit against a short one, but not a different commit", () => {
    expect(checkScope(target, comment(1, "RUN-1: release R9.9; commit abc1234567890; service svc-x; environment production."), []).fields.commit.status).toBe("match");
    expect(checkScope(target, comment(1, "RUN-1: release R9.9; commit abc1299; service svc-x; environment production."), []).fields.commit.status).toBe("mismatch");
  });
});

describe("the parser on the dataset's own wording", () => {
  it("reads release, commit, service and environment from every comment that states a commit", async () => {
    const dataset = await loadDataset();
    const failures: string[] = [];
    let checked = 0;
    for (const r of dataset.records) {
      for (const [i, c] of r.comments.entries()) {
        const body = c.split("\n").slice(1).join("\n");
        if (!/\bcommit\s+[0-9a-f]{7}/i.test(body)) continue;
        checked++;
        const fields = parseScope(body).fields;
        const missing = (["release", "commit", "service", "environment"] as const).filter((f) => !fields[f]);
        if (missing.length) failures.push(`${r.source_id}#c${i + 1} lacks ${missing.join(", ")}: ${body.slice(0, 100)}`);
      }
    }
    expect(checked).toBeGreaterThan(100);
    expect(failures).toEqual([]);
  });
});

describe("check_evidence_scope and the decision validator on a synthetic Jira", () => {
  const cfg: JiraConfig = {
    baseUrl: "https://fake.atlassian.net",
    email: "me@example.com",
    apiToken: "token",
    projectKey: "MINI",
    issueType: "Task",
    linkType: "Relates",
  };
  const stated = "release R9.9; commit abc1234; service svc-x; environment production";
  const record = (source_id: string, kind: "requirement" | "evidence", comments: string[] = []): Dataset["records"][number] => ({
    source_id,
    kind,
    summary: source_id,
    release: "R9.9",
    recorded_status: "Done",
    description: `Synthetic record ${source_id}`,
    comments: comments.map((t, i) => `Recorded event 2026-11-0${i + 1}T09:00:00+05:30 | actor Ann | role QA Lead\n${t}`),
    links: [],
  });
  const dataset: Dataset = {
    dataset_label: "mini-scope",
    target,
    records: [
      record("REQ-A", "requirement"),
      record("REQ-P", "requirement"),
      record("GOOD", "evidence", [`Run RUN-1: ${stated}; prompt p2. 10 of 10 cases pass.`]),
      record("WRONGENV", "evidence", ["Run RUN-2: release R9.9; commit abc1234; service svc-x; environment staging; prompt p2. 10 of 10 pass."]),
      record("SUPER", "evidence", [`Run RUN-3: ${stated}. 9 of 10 pass.`, `RUN-4 supersedes RUN-3. Retest on ${stated}: 10 of 10 pass.`]),
      record("PROMPT", "evidence", ["Eval EVAL-9 harness configured with prompt bundle p1.", `EVAL-9 completed: ${stated}. Accuracy 95 percent.`]),
      record("CLAIM", "evidence", ["Tested on my machine, works well."]),
    ],
  };
  const plain: DiscoveredRequirement = { id: "REQ-A", key: "MINI-1", criterion: "All cases must pass.", mandatory: true };
  const aboutPrompt: DiscoveredRequirement = { id: "REQ-P", key: "MINI-2", criterion: "Quality must match the deployed prompt p2.", mandatory: true };

  let dir: string;
  let ctx: ToolContext;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "tyn-scope-"));
    const jira = new FakeJira("MINI");
    const client = new JiraClient(cfg, { fetchImpl: jira.fetch as typeof fetch, sleep: async () => {} });
    await runImport(client, cfg, dataset, { stateFile: join(dir, "s.json"), concurrency: 4 });
    ctx = { ...(await createToolContext(client, { projectKey: "MINI", scopeLabel: "mini-scope", baseUrl: cfg.baseUrl })), target };
    for (const id of ["GOOD", "WRONGENV", "SUPER", "PROMPT", "CLAIM"]) await runTool(ctx, "get_comments", { id, collapse_duplicates: false });
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const decide = (req: DiscoveredRequirement, decision: string, refs: string[], extra: object = {}) =>
    validateDecision(ctx, req, {
      requirement_id: req.id,
      decision,
      explanation: "The cited results show it, as explained here.",
      supporting_evidence: refs.map((ref) => ({ ref, finding: "what it shows" })),
      ...extra,
    });

  describe("the tool", () => {
    it("checks a result comment against the target", async () => {
      const out = await runTool(ctx, "check_evidence_scope", { ref: "WRONGENV#c1" });
      expect(out.isError).toBe(false);
      expect(out.data).toMatchObject({ applies: "no", run_id: "RUN-2", fields: { environment: { status: "mismatch", stated: "staging" } } });
    });

    it("answers a bad ref with an error the model can act on", async () => {
      expect((await runTool(ctx, "check_evidence_scope", { ref: "GOOD" })).content).toContain("is an issue, not a comment");
      expect((await runTool(ctx, "check_evidence_scope", { ref: "NOPE#c1" })).content).toContain("not a ref to an issue in scope");
      expect((await runTool(ctx, "check_evidence_scope", { ref: "GOOD#c9" })).content).toContain("does not exist");
      expect((await runTool({ ...ctx, target: undefined }, "check_evidence_scope", { ref: "GOOD#c1" })).content).toContain("only available while assessing");
    });

    it("makes the checked comment and the related ones citable", async () => {
      const fresh = { ...ctx, seen: new SeenRefs() };
      await runTool(fresh, "check_evidence_scope", { ref: "PROMPT#c2" });
      expect(fresh.seen.has("PROMPT#c2")).toBe(true);
      expect(fresh.seen.has("PROMPT#c1")).toBe(true);
    });
  });

  describe("the validator", () => {
    it("accepts a PASS or FAIL resting on a matching result", async () => {
      expect((await decide(plain, "PASS", ["GOOD#c1"])).isError).toBe(false);
      expect((await decide(plain, "FAIL", ["GOOD#c1"])).isError).toBe(false);
    });

    it("rejects support from another environment, naming the field", async () => {
      for (const decision of ["PASS", "FAIL"]) {
        const out = await decide(plain, decision, ["WRONGENV#c1"]);
        expect(out.isError).toBe(true);
        expect(out.content).toContain("states environment staging, but the target's is production");
      }
    });

    it("rejects a superseded result and accepts the one that supersedes it", async () => {
      const old = await decide(plain, "PASS", ["SUPER#c1"]);
      expect(old.content).toContain("superseded by RUN-4 (SUPER#c2)");
      expect((await decide(plain, "PASS", ["SUPER#c2"])).isError).toBe(false);
    });

    it("rejects support that states no scope", async () => {
      const out = await decide(plain, "PASS", ["CLAIM#c1"]);
      expect(out.isError).toBe(true);
      expect(out.content).toContain("None of the cited comments does");
    });

    it("rejects a good result cited next to a mismatched one", async () => {
      expect((await decide(plain, "PASS", ["GOOD#c1", "WRONGENV#c1"])).isError).toBe(true);
    });

    it("checks the prompt only when the criterion concerns it", async () => {
      const prompted = await decide(aboutPrompt, "PASS", ["PROMPT#c2"]);
      expect(prompted.content).toContain("states prompt p1 (in PROMPT#c1), but the target's is p2");
      expect((await decide(plain, "PASS", ["PROMPT#c2"])).isError).toBe(false);
      expect((await decide(aboutPrompt, "PASS", ["GOOD#c1"])).isError).toBe(false);
    });

    it("leaves INSUFFICIENT_EVIDENCE alone", async () => {
      const out = await decide(plain, "INSUFFICIENT_EVIDENCE", [], {
        rejected_evidence: [{ ref: "WRONGENV#c1", reason: "staging, not production" }],
        outstanding: ["A production run."],
      });
      expect(out.isError).toBe(false);
    });

    it("rejects a PASS when there is no target to check against", async () => {
      const out = await validateDecision({ ...ctx, target: undefined }, plain, {
        requirement_id: "REQ-A",
        decision: "PASS",
        explanation: "The cited results show it, as explained here.",
        supporting_evidence: [{ ref: "GOOD#c1", finding: "x" }],
      });
      expect(out.content).toContain("only available while assessing");
    });
  });
});
