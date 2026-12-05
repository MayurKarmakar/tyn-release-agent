import { beforeAll, describe, expect, it } from "vitest";
import { datasetStats, loadDataset, type Dataset } from "../src/dataset/load";
import { adfToText, textToAdf } from "../src/jira/adf";
import { commentHeader, mapDataset, parseCommentHeader, statusCategoryFor, SUMMARY_MAX } from "../src/importer/map";

let dataset: Dataset;
beforeAll(async () => {
  dataset = await loadDataset();
});

describe("dataset", () => {
  it("has the expected shape", () => {
    const s = datasetStats(dataset);
    expect(dataset.dataset_label).toBe("tyn-release-assessment-v2");
    expect(s.records).toBe(400);
    expect(s.comments).toBe(2059);
    expect(s.links).toBe(76);
    expect(s.byKind).toEqual({ manifest: 1, requirement: 12, evidence: 202, work: 185 });
  });
});

describe("mapDataset", () => {
  it("labels every issue with the scope, kind, source and release", () => {
    for (const m of mapDataset(dataset)) {
      expect(m.labels).toEqual([
        "tyn-release-assessment-v2",
        `rr-${m.kind}`,
        `src-${m.sourceId}`,
        `release-${m.release}`,
      ]);
      for (const l of m.labels) expect(l).not.toMatch(/\s/);
    }
  });

  it("labels the 12 requirements rr-requirement", () => {
    const reqs = mapDataset(dataset).filter((m) => m.labels.includes("rr-requirement"));
    expect(reqs.map((r) => r.sourceId).sort()).toEqual(
      Array.from({ length: 12 }, (_, i) => `REQ-${String(i + 1).padStart(2, "0")}`),
    );
  });

  it("keeps summaries within Jira's limit and prefixed with the source id", () => {
    for (const m of mapDataset(dataset)) {
      expect(m.summary.startsWith(`[${m.sourceId}] `)).toBe(true);
      expect(m.summary.length).toBeLessThanOrEqual(SUMMARY_MAX);
    }
  });

  it("preserves descriptions verbatim under a metadata header, including link direction", () => {
    const req08 = mapDataset(dataset).find((m) => m.sourceId === "REQ-08")!;
    const original = dataset.records.find((r) => r.source_id === "REQ-08")!;
    expect(req08.descriptionText).toContain("Source ID: REQ-08\nKind: requirement\nRelease: R2.4\nRecorded status: Done");
    expect(req08.descriptionText).toContain("Source links (outgoing): REC-4076");
    expect(req08.descriptionText.endsWith(`---\n${original.description}`)).toBe(true);
  });

  it("keeps every comment verbatim after a parseable header, in source order", () => {
    for (const m of mapDataset(dataset)) {
      const original = dataset.records.find((r) => r.source_id === m.sourceId)!;
      m.comments.forEach((c, i) => {
        expect(parseCommentHeader(c)).toEqual({ index: i + 1, total: original.comments.length, sourceId: m.sourceId });
        expect(c).toBe(`${commentHeader(m.sourceId, i + 1, original.comments.length)}\n${original.comments[i]}`);
      });
    }
  });

  it("round-trips every description and comment through ADF exactly", () => {
    for (const m of mapDataset(dataset)) {
      expect(adfToText(textToAdf(m.descriptionText))).toBe(m.descriptionText);
      for (const c of m.comments) expect(adfToText(textToAdf(c))).toBe(c);
    }
  });

  it("knows a status category for every recorded status", () => {
    for (const m of mapDataset(dataset)) expect(statusCategoryFor(m.recordedStatus)).toBeDefined();
  });
});

describe("parseCommentHeader", () => {
  it("ignores comments the importer did not write", () => {
    expect(parseCommentHeader("Looks good to me")).toBeNull();
    expect(parseCommentHeader("Source comment x/5 of REC-1")).toBeNull();
  });
});
