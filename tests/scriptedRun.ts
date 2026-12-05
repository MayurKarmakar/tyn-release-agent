/** Shared setup: the dataset imported once into the fake Jira, and a scripted full run against it. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAssessment, type AssessmentResult, type AssessOptions } from "../src/agent/assess";
import type { JiraConfig } from "../src/config";
import { loadDataset } from "../src/dataset/load";
import { runImport } from "../src/importer/import";
import { JiraClient } from "../src/jira/client";
import { Trace, type Stamped } from "../src/telemetry/trace";
import { FakeJira } from "./fakeJira";
import { FakeModel } from "./fakeModel";
import { scriptedAgent } from "./scriptedAgent";

export const cfg: JiraConfig = {
  baseUrl: "https://fake.atlassian.net",
  email: "me@example.com",
  apiToken: "token",
  projectKey: "TYNRA",
  issueType: "Task",
  linkType: "Relates",
};
export const input = { projectKey: "TYNRA", scopeLabel: "tyn-release-assessment-v2", release: "R2.4", baseUrl: cfg.baseUrl };

export const jiraClient = (jira: FakeJira) => new JiraClient(cfg, { fetchImpl: jira.fetch as typeof fetch, sleep: async () => {} });

let imported: Promise<FakeJira> | undefined;
export function importedFakeJira(): Promise<FakeJira> {
  imported ??= (async () => {
    const dir = await mkdtemp(join(tmpdir(), "tyn-assess-"));
    try {
      const jira = new FakeJira("TYNRA");
      await runImport(jiraClient(jira), cfg, await loadDataset(), { stateFile: join(dir, "s.json"), concurrency: 8 });
      return jira;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  })();
  return imported;
}

export async function scriptedRun(opts: { failFor?: string; options?: Partial<AssessOptions> } = {}): Promise<{ result: AssessmentResult; events: Stamped[]; model: FakeModel }> {
  const jira = await importedFakeJira();
  const trace = new Trace();
  const model = new FakeModel(scriptedAgent(opts.failFor));
  const result = await runAssessment({ client: jiraClient(jira), model, trace }, input, { concurrency: 3, ...opts.options });
  return { result, events: trace.events, model };
}
