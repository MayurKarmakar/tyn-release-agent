import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { JiraConfig } from "../src/config";
import { loadDataset, type Dataset } from "../src/dataset/load";
import { runImport } from "../src/importer/import";
import { mapDataset } from "../src/importer/map";
import { JiraClient } from "../src/jira/client";
import { descriptionText, parseDescription } from "../src/jira/recordFormat";
import { parseComment } from "../src/tools/commentParser";
import { createToolContext, SeenRefs, type ToolContext } from "../src/tools/context";
import { runTool, TOOL_RESULT_CAP, toolDefinitions } from "../src/tools/definitions";
import { collapse, type Entry } from "../src/tools/handlers";
import { FakeJira } from "./fakeJira";

const SCOPE = "tyn-release-assessment-v2";

describe("parseComment", () => {
  const body =
    "Source comment 64/64 of REC-5957\nRecorded event 2026-11-08T14:00:00+05:30 | actor Priya Nair | role QA Lead\nStreaming run STREAM-731: 49 of 50 cases pass.";

  it("reads ref, recorded facts and text from an imported comment", () => {
    const c = parseComment(body, "11902", { sourceId: "X", position: 1, total: 1 });
    expect(c).toMatchObject({
      ref: "REC-5957#c64",
      index: 64,
      total: 64,
      recordedAt: "2026-11-08T14:00:00+05:30",
      actor: "Priya Nair",
      role: "QA Lead",
      text: "Streaming run STREAM-731: 49 of 50 cases pass.",
      jiraCommentId: "11902",
    });
  });

  it("falls back to the Jira position and raw text for a comment the importer did not write", () => {
    const c = parseComment("Looks good to me", "7", { sourceId: "REQ-01", position: 3, total: 4 });
    expect(c).toMatchObject({ ref: "REQ-01#c3", actor: null, role: null, text: "Looks good to me" });
  });
});

describe("parseDescription", () => {
  it("round-trips the importer's header and keeps the body exact", () => {
    const header = { sourceId: "REQ-08", kind: "requirement", release: "R2.4", recordedStatus: "Done", outgoingLinks: ["REC-4076", "REC-1"] };
    const body = "line one\n---\nline with a separator above";
    expect(parseDescription(descriptionText(header, body))).toEqual({ header, body });
  });

  it("returns no header for text without one", () => {
    expect(parseDescription("plain text")).toEqual({ header: null, body: "plain text" });
  });
});

describe("collapse", () => {
  const mk = (i: number, text: string, actor = "Mia Chen", role = "Coordinator") =>
    parseComment(`Source comment ${i}/9 of R-1\nRecorded event 2026-11-07T10:0${i}:00+05:30 | actor ${actor} | role ${role}\n${text}`, String(i), {
      sourceId: "R-1",
      position: i,
      total: 9,
    });

  it("shows identical text once with every ref", () => {
    const e = collapse([mk(1, "Status updated."), mk(2, "Result A"), mk(3, "Status updated.", "Sam Patel", "Developer")]);
    expect(e).toHaveLength(2);
    expect(e[0]).toMatchObject({ repeated: 2, refs: ["R-1#c1", "R-1#c3"], actors: ["Mia Chen (Coordinator)", "Sam Patel (Developer)"] });
  });

  it("groups 3+ numbered variants by one actor losslessly", () => {
    const notes = [1, 2, 3, 4].map((i) => mk(i, `Investigation note ${i}: checking buffering.`));
    const e = collapse([...notes, mk(5, "Run X: 49 of 50 cases pass.", "Priya Nair", "QA Lead")]);
    expect(e).toHaveLength(2);
    const p = e[0] as Extract<Entry, { pattern: string }>;
    expect(p.pattern).toBe("Investigation note #: checking buffering.");
    const rebuilt = p.values.map((v) => {
      const nums = v.split(",");
      return p.pattern.replace(/#/g, () => nums.shift()!);
    });
    expect(rebuilt).toEqual(notes.map((n) => n.text));
  });

  it("keeps two results that differ only in numbers separate", () => {
    const e = collapse([mk(1, "Run A: 146 of 146 pass."), mk(2, "Run A: 143 of 146 pass.")]);
    expect(e).toHaveLength(2);
    expect(e.every((x) => "ref" in x)).toBe(true);
  });

  it("never groups an evidence comment anywhere in the dataset", async () => {
    const ds = await loadDataset();
    for (const m of mapDataset(ds)) {
      const parsed = m.comments.map((b, i) => parseComment(b, String(i), { sourceId: m.sourceId, position: i + 1, total: m.comments.length }));
      for (const e of collapse(parsed)) {
        if ("ref" in e) continue;
        const text = "pattern" in e ? e.pattern : e.text;
        expect(text, `${m.sourceId}: grouped text looks like evidence`).not.toMatch(/commit|release R\d|approv|pass|fail/i);
      }
    }
  });
});

describe("agent tools against a fake Jira holding the full import", () => {
  const cfg: JiraConfig = {
    baseUrl: "https://fake.atlassian.net",
    email: "me@example.com",
    apiToken: "token",
    projectKey: "TYNRA",
    issueType: "Task",
    linkType: "Relates",
  };
  let dataset: Dataset;
  let dir: string;
  let jira: FakeJira;
  let ctx: ToolContext;
  const data = async (tool: string, input: unknown): Promise<any> => {
    const out = await runTool(ctx, tool, input);
    expect(out.isError, out.content).toBe(false);
    return out.data;
  };

  beforeAll(async () => {
    dataset = await loadDataset();
    dir = await mkdtemp(join(tmpdir(), "tyn-tools-"));
    jira = new FakeJira("TYNRA");
    const client = new JiraClient(cfg, { fetchImpl: jira.fetch as typeof fetch, sleep: async () => {} });
    await runImport(client, cfg, dataset, { stateFile: join(dir, "state.json"), concurrency: 8 });
    ctx = await createToolContext(client, { projectKey: "TYNRA", scopeLabel: SCOPE, baseUrl: cfg.baseUrl });
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("indexes the whole scope", () => {
    expect(ctx.index.size).toBe(400);
  });

  it("finds the manifest and the 12 requirements", async () => {
    const manifest = await data("search_issues", { kind: "manifest" });
    expect(manifest.issues.map((i: any) => i.source_id)).toEqual(["MANIFEST"]);
    const reqs = await data("search_issues", { kind: "requirement", limit: 25 });
    expect(reqs.issues.map((i: any) => i.source_id).sort()).toEqual(Array.from({ length: 12 }, (_, i) => `REQ-${String(i + 1).padStart(2, "0")}`));
    expect(reqs.issues[0]).toMatchObject({ kind: "requirement", release: "R2.4", recorded_status: "Done" });
  });

  it("pages search results with next_page_token", async () => {
    const first = await data("search_issues", { kind: "requirement", limit: 5 });
    expect(first.returned).toBe(5);
    expect(first.next_page_token).toBeTruthy();
    const second = await data("search_issues", { kind: "requirement", limit: 5, page_token: first.next_page_token });
    expect(second.issues[0].source_id).not.toBe(first.issues[0].source_id);
  });

  it("finds evidence by an exact phrase in comments", async () => {
    const r = await data("search_issues", { text: "STREAM-731" });
    expect(r.issues.map((i: any) => i.source_id)).toEqual(["REC-5957"]);
  });

  it("follows REQ-08 -> REC-4076 -> REC-9635 with link directions from the description", async () => {
    const req = await data("get_issue", { id: "REQ-08" });
    expect(req.links.outgoing.map((l: any) => l.source_id)).toEqual(["REC-4076"]);
    expect(req.links.incoming.map((l: any) => l.source_id)).toEqual(["MANIFEST"]);
    expect(req.description).toContain("Acceptance criterion:");
    expect(req.description).not.toContain("Source ID:");

    const hop1 = await data("get_issue", { id: "rec-4076" }); // ids are case-insensitive
    expect(hop1.links.outgoing.map((l: any) => l.source_id)).toEqual(["REC-9635"]);
    expect(hop1.links.incoming.map((l: any) => l.source_id)).toEqual(["REQ-08"]);

    const hop2 = await data("get_issue", { id: hop1.links.outgoing[0].key }); // by Jira key
    expect(hop2.source_id).toBe("REC-9635");
    expect(hop2.links.outgoing).toEqual([]);

    const comments = await data("get_comments", { id: "REC-9635" });
    const qa = comments.entries.find((e: any) => e.ref === "REC-9635#c4");
    expect(qa).toMatchObject({ actor: "Priya Nair", role: "QA Lead" });
    expect(qa.text).toContain("HND-DEF-4 status: open");
  });

  it("reaches comment 64 of REC-5957 past Jira's comment pages, in one call when grouped", async () => {
    const grouped = await data("get_comments", { id: "REC-5957" });
    expect(grouped.total_comments).toBe(64);
    expect(grouped.next_offset).toBeNull();
    expect(grouped.entries.at(-1)).toMatchObject({ ref: "REC-5957#c64", role: "QA Lead" });
    expect(grouped.entries.at(-1).text).toContain("49 of 50 cases pass");
  });

  it("pages every comment when grouping is off", async () => {
    const refs: string[] = [];
    let offset: number | null = 0;
    let calls = 0;
    while (offset !== null) {
      const page: any = await data("get_comments", { id: "REC-5957", collapse_duplicates: false, offset });
      refs.push(...page.entries.map((e: any) => e.ref));
      offset = page.next_offset;
      calls++;
    }
    expect(calls).toBe(4);
    expect(refs).toEqual(Array.from({ length: 64 }, (_, i) => `REC-5957#c${i + 1}`));
  });

  it("orders by recorded time on request and filters by text", async () => {
    const byTime = await data("get_comments", { id: "REQ-08", order: "recorded_time", collapse_duplicates: false });
    const times = byTime.entries.map((e: any) => Date.parse(e.recorded_at));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    const qa = await data("get_comments", { id: "REC-5957", contains: "qa lead" });
    expect(qa.entries.map((e: any) => e.ref)).toEqual(["REC-5957#c64"]);
  });

  it("records what the agent was shown", async () => {
    ctx.seen = new SeenRefs();
    await data("get_comments", { id: "REC-5957" });
    expect(ctx.seen.has("REC-5957#c64")).toBe(true);
    expect(ctx.seen.has("REC-5957#c30")).toBe(true); // inside the grouped pattern
    expect(ctx.seen.has("REC-9635#c4")).toBe(false);
  });

  it("refuses ids outside the scope and invalid input, as ERROR text", async () => {
    const outside = await runTool(ctx, "get_issue", { id: "NOPE-1" });
    expect(outside.isError).toBe(true);
    expect(outside.content).toMatch(/^ERROR: "NOPE-1" is not an issue in scope/);
    const bad = await runTool(ctx, "get_comments", { id: "REQ-01", limit: 500 });
    expect(bad.content).toMatch(/^ERROR: invalid input for get_comments: limit/);
    const extra = await runTool(ctx, "get_issue", { id: "REQ-01", jql: "project = X" });
    expect(extra.isError).toBe(true);
    const unknown = await runTool(ctx, "delete_issue", {});
    expect(unknown.content).toMatch(/^ERROR: unknown tool/);
  });

  it("wraps results in delimiters and stays under the size cap", async () => {
    const out = await runTool(ctx, "get_comments", { id: "REC-5957", collapse_duplicates: false, limit: 50 });
    expect(out.content.startsWith('<jira_data tool="get_comments">')).toBe(true);
    expect(out.content.length).toBeLessThan(TOOL_RESULT_CAP + 100);
    expect(out.truncated).toBe(false);
  });
});

describe("toolDefinitions", () => {
  it("emits Anthropic tool schemas with only truly required fields", () => {
    const defs = toolDefinitions();
    expect(defs.map((d) => d.name)).toEqual(["search_issues", "get_issue", "get_comments", "check_evidence_scope"]);
    for (const d of defs) {
      expect(d.input_schema.type).toBe("object");
      expect(d.input_schema).not.toHaveProperty("$schema");
      expect(d.description?.length).toBeGreaterThan(50);
    }
    const comments = defs.find((d) => d.name === "get_comments")!;
    expect(comments.input_schema.required).toEqual(["id"]);
    expect(comments.input_schema.additionalProperties).toBe(false);
  });
});
