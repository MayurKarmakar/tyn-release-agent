// Agent code must never read the dataset; only src/dataset and src/importer may.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const AGENT_DIRS = ["src/tools", "src/agent", "src/llm", "src/report", "src/telemetry"];
const FORBIDDEN = [/from\s+["'][^"']*\/(dataset|importer)\//, /inputs\//, /dataset\.json/, /scripts\//];

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files = await Promise.all(
    entries.map((e) => (e.isDirectory() ? sourceFiles(join(dir, e.name)) : Promise.resolve(e.name.endsWith(".ts") ? [join(dir, e.name)] : []))),
  );
  return files.flat();
}

describe("agent code never touches the dataset", () => {
  it("has no imports of src/dataset or src/importer and no references to inputs/", async () => {
    const files = (await Promise.all(AGENT_DIRS.map(sourceFiles))).flat();
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const text = await readFile(f, "utf8");
      for (const re of FORBIDDEN) expect(text, `${f} matches ${re}`).not.toMatch(re);
    }
  });
});

describe("model-visible text carries no dataset identifiers", () => {
  it("has none of the dataset's record or run ids in the prompts or tool definitions", async () => {
    const { loadDataset } = await import("../src/dataset/load");
    const { SYSTEM_PROMPT, discoveryPrompt, requirementPrompt } = await import("../src/agent/prompts");
    const { toolDefinitions } = await import("../src/tools/definitions");
    const { submitRequirementsTool, recordDecisionTool } = await import("../src/agent/validator");

    const ID = /\b[A-Z][A-Z0-9]*-\d+\b/g;
    const dataset = await loadDataset();
    const ids = new Set<string>();
    for (const r of dataset.records) {
      ids.add(r.source_id);
      for (const t of [r.description, ...r.comments]) for (const m of t.matchAll(ID)) ids.add(m[0]);
    }

    const stub = {} as never;
    const requirement = { id: "ID", key: "KEY", criterion: "criterion", mandatory: true };
    const visible = [
      SYSTEM_PROMPT,
      discoveryPrompt({ projectKey: "PROJ", scopeLabel: "scope", release: "R9.9", maxTurns: 5, maxToolCalls: 5 }),
      requirementPrompt({ target: { release: "R9.9" }, manifestRef: "M", rules: ["rule"], requirement, maxTurns: 5, maxToolCalls: 5 }),
      JSON.stringify(toolDefinitions()),
      JSON.stringify(submitRequirementsTool(stub, "R9.9").definition),
      JSON.stringify(recordDecisionTool(stub, requirement).definition),
    ].join("\n");

    const leaked = [...visible.matchAll(ID)].map((m) => m[0]).filter((t) => ids.has(t));
    const wordIds = [...ids].filter((i) => !/\d/.test(i) && new RegExp(`\\b${i}\\b`).test(visible));
    expect([...new Set([...leaked, ...wordIds])]).toEqual([]);
  });
});
