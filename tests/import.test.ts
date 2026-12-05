import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { JiraConfig } from "../src/config";
import { loadDataset, type Dataset } from "../src/dataset/load";
import { runImport } from "../src/importer/import";
import { runVerify } from "../src/importer/verify";
import { JiraClient } from "../src/jira/client";
import { FakeJira } from "./fakeJira";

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
const client = () => new JiraClient(cfg, { fetchImpl: jira.fetch as typeof fetch, sleep: async () => {} });

beforeAll(async () => {
  dataset = await loadDataset();
});
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tyn-import-"));
  jira = new FakeJira("TYNRA");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("import + verify against a fake Jira", () => {
  it("imports everything and verifies cleanly", async () => {
    const summary = await runImport(client(), cfg, dataset, { stateFile: join(dir, "state.json"), concurrency: 5 });
    expect(summary.errors).toEqual([]);
    expect(summary.created).toBe(400);
    expect(summary.commentsAdded).toBe(2059);
    expect(summary.linksCreated).toBe(76);
    expect(summary.statusUnresolved).toEqual([]);

    const report = await runVerify(client(), cfg, dataset, { concurrency: 8 });
    const failed = report.checks.filter((c) => !c.ok);
    expect(failed).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it("resumes after failures without duplicating anything", async () => {
    const stateFile = join(dir, "state.json");
    jira.failComments = { remaining: 3, status: 500 };
    const first = await runImport(client(), cfg, dataset, { stateFile, concurrency: 5 });
    expect(first.errors.length).toBe(3);

    const second = await runImport(client(), cfg, dataset, { stateFile, concurrency: 5 });
    expect(second.errors).toEqual([]);
    expect(second.created).toBe(0);
    expect(first.commentsAdded + second.commentsAdded).toBe(2059);

    const report = await runVerify(client(), cfg, dataset, { concurrency: 8 });
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
  });

  it("adopts existing issues when the state file is lost", async () => {
    await runImport(client(), cfg, dataset, { stateFile: join(dir, "a.json"), concurrency: 5 });
    const again = await runImport(client(), cfg, dataset, { stateFile: join(dir, "b.json"), concurrency: 5 });
    expect(again.created).toBe(0);
    expect(again.adopted).toBe(400);
    expect(again.commentsAdded).toBe(0);
    expect(again.linksCreated).toBe(0);
    expect(jira.issues.size).toBe(400);
    expect(jira.links.length).toBe(76);
  });

  it("fails preflight with a clear message for an unknown project", async () => {
    await expect(
      runImport(client(), { ...cfg, projectKey: "NOPE" }, dataset, { stateFile: join(dir, "s.json"), concurrency: 2 }),
    ).rejects.toThrow(/Project NOPE not found/);
    expect(jira.issues.size).toBe(0);
  });
});
