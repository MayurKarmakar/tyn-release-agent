import { Command, InvalidArgumentError } from "commander";
import { z } from "zod";
import { DEFAULT_ASSESS_OPTIONS, runAssessment, type AssessmentResult } from "./agent/assess";
import { ConfigError, loadJiraConfig, loadLlmConfig } from "./config";
import { datasetPath, datasetStats, loadDataset } from "./dataset/load";
import { runImport } from "./importer/import";
import { mapDataset } from "./importer/map";
import { runPreflight } from "./importer/preflight";
import { runVerify } from "./importer/verify";
import { JiraClient } from "./jira/client";
import { createModelClient, describeModelError } from "./llm/provider";
import { log } from "./log";
import { writeOutputs, writeTrace } from "./report/outputs";
import { estimateCost } from "./telemetry/metrics";
import { Trace, type Stamped } from "./telemetry/trace";
import { createToolContext } from "./tools/context";
import { runTool, toolSchemas } from "./tools/definitions";

const TargetSchema = z.object({ release: z.string(), commit: z.string(), prompt: z.string(), environment: z.string(), service: z.string() }).strict();

const DEFAULT_DATASET = datasetPath();
const DEFAULT_STATE = ".import-state.json";
const DEFAULT_SCOPE = "tyn-release-assessment-v2";

function intIn(min: number, max: number) {
  return (value: string): number => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) throw new InvalidArgumentError(`must be an integer from ${min} to ${max}`);
    return n;
  };
}

function positiveInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 20) throw new InvalidArgumentError("must be an integer from 1 to 20");
  return n;
}

const program = new Command()
  .name("tyn-release-agent")
  .description("Jira release-evidence importer and release-readiness agent")
  .showHelpAfterError();

program
  .command("check-jira")
  .description("Check Jira credentials, project, issue type and link type (read-only)")
  .option("-p, --project <key>", "Jira project key (default: JIRA_PROJECT_KEY)")
  .action(async (o: { project?: string }) => {
    const cfg = loadJiraConfig({ projectKey: o.project });
    const res = await runPreflight(new JiraClient(cfg), cfg);
    console.log(`Site:        ${cfg.baseUrl}`);
    console.log(`Account:     ${res.account ?? "-"}`);
    console.log(`Project:     ${cfg.projectKey}${res.projectName ? ` (${res.projectName}, ${res.projectStyle ?? "?"}-managed)` : ""}`);
    console.log(`Issue type:  ${res.issueType ? `${res.issueType.name} (id ${res.issueType.id})` : "-"}`);
    console.log(`Link type:   ${res.linkType ? `${res.linkType.name} (${res.linkType.outward} / ${res.linkType.inward})` : "-"}`);
    if (!res.ok) {
      console.log(`\nProblems:\n${res.problems.map((p) => `  - ${p}`).join("\n")}`);
      process.exitCode = 1;
    } else {
      console.log("\nJira is ready for import.");
    }
  });

program
  .command("import")
  .description("Import the dataset into Jira (idempotent; re-run to resume)")
  .option("-d, --dataset <path>", "dataset JSON file", DEFAULT_DATASET)
  .option("-p, --project <key>", "Jira project key (default: JIRA_PROJECT_KEY)")
  .option("-s, --state-file <path>", "local import state file", DEFAULT_STATE)
  .option("-c, --concurrency <n>", "issues processed in parallel", positiveInt, 5)
  .option("--skip-status", "do not transition issues to their recorded status")
  .option("--dry-run", "show the mapping and planned work without calling Jira")
  .action(
    async (o: {
      dataset: string;
      project?: string;
      stateFile: string;
      concurrency: number;
      skipStatus?: boolean;
      dryRun?: boolean;
    }) => {
      const dataset = await loadDataset(o.dataset);
      if (o.dryRun) return dryRun(dataset);
      const cfg = loadJiraConfig({ projectKey: o.project });
      const client = new JiraClient(cfg);
      const s = await runImport(client, cfg, dataset, {
        stateFile: o.stateFile,
        concurrency: o.concurrency,
        skipStatus: o.skipStatus,
      });
      console.log("\nImport summary");
      console.log(`  issues in scope:   ${s.issuesInScope} (created ${s.created}, adopted ${s.adopted})`);
      console.log(`  comments added:    ${s.commentsAdded}`);
      console.log(`  links created:     ${s.linksCreated}`);
      console.log(`  transitions:       ${s.transitions}`);
      console.log(`  Jira requests:     ${s.jiraRequests}`);
      console.log(`  duration:          ${(s.durationMs / 1000).toFixed(1)} s`);
      if (s.statusUnresolved.length) {
        console.log(`\n  Status not set (no matching workflow transition) for ${s.statusUnresolved.length} issues, e.g.:`);
        for (const u of s.statusUnresolved.slice(0, 5)) console.log(`    - ${u}`);
        console.log("  The recorded status is still in each description. Add the status to the workflow and re-run to set it.");
      }
      if (s.errors.length) {
        console.log(`\n  ${s.errors.length} errors (re-run the same command to resume):`);
        for (const e of s.errors.slice(0, 20)) console.log(`    - ${e}`);
        process.exitCode = 1;
      } else {
        console.log("\nDone. Run `pnpm jira:verify` to check the result.");
      }
    },
  );

program
  .command("verify-import")
  .description("Compare the Jira project with the dataset (read-only)")
  .option("-d, --dataset <path>", "dataset JSON file", DEFAULT_DATASET)
  .option("-p, --project <key>", "Jira project key (default: JIRA_PROJECT_KEY)")
  .option("-c, --concurrency <n>", "parallel Jira reads", positiveInt, 8)
  .option("--json", "print the report as JSON")
  .action(async (o: { dataset: string; project?: string; concurrency: number; json?: boolean }) => {
    const dataset = await loadDataset(o.dataset);
    const cfg = loadJiraConfig({ projectKey: o.project });
    const report = await runVerify(new JiraClient(cfg), cfg, dataset, { concurrency: o.concurrency });
    if (o.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log("\nImport verification");
      for (const c of report.checks) {
        console.log(`  ${c.ok ? "PASS" : "FAIL"}  ${c.name}: expected ${c.expected}, got ${c.actual}`);
        for (const d of c.details) console.log(`          ${d}`);
      }
      if (report.warnings.length) {
        console.log(`\n  ${report.warnings.length} warnings:`);
        for (const w of report.warnings.slice(0, 20)) console.log(`    - ${w}`);
      }
      console.log(`\n  ${report.ok ? "All checks passed" : "Some checks failed"} (${report.jiraRequests} Jira requests, ${(report.durationMs / 1000).toFixed(1)} s)`);
    }
    if (!report.ok) process.exitCode = 1;
  });

program
  .command("tool")
  .description("Run one agent tool against Jira and print what the model would receive (read-only)")
  .argument("<name>", `tool name: ${Object.keys(toolSchemas).join(", ")}`)
  .argument("[input]", "tool input as JSON", "{}")
  .option("-p, --project <key>", "Jira project key (default: JIRA_PROJECT_KEY)")
  .option("--scope <label>", "dataset scope label", DEFAULT_SCOPE)
  .option("--target <json>", 'target for check_evidence_scope, e.g. {"release":"R1.0","commit":"abc1234","prompt":"p1","environment":"production","service":"api"}')
  .option("--data", "print the structured result, pretty-printed, instead of the model text")
  .action(async (name: string, input: string, o: { project?: string; scope: string; target?: string; data?: boolean }) => {
    let parsedInput: unknown;
    try {
      parsedInput = JSON.parse(input);
    } catch {
      throw new InvalidArgumentError(`input is not valid JSON: ${input}`);
    }
    const cfg = loadJiraConfig({ projectKey: o.project });
    const ctx = await createToolContext(new JiraClient(cfg), {
      projectKey: cfg.projectKey,
      scopeLabel: o.scope,
      baseUrl: cfg.baseUrl,
    });
    if (o.target) ctx.target = TargetSchema.parse(JSON.parse(o.target));
    log.info(`Scope index: ${ctx.index.size} issues in ${cfg.projectKey} with label ${o.scope}`);
    const out = await runTool(ctx, name, parsedInput);
    console.log(o.data && !out.isError ? JSON.stringify(out.data, null, 2) : out.content);
    log.info(`${out.content.length} characters${out.truncated ? " (truncated)" : ""}, ${ctx.client.requestCount} Jira requests`);
    if (out.isError) process.exitCode = 1;
  });

program
  .command("assess")
  .description("Assess the release: discover requirements, investigate each in Jira with the model, report")
  .requiredOption("--scope <label>", "dataset scope label, e.g. tyn-release-assessment-v2")
  .requiredOption("--release <release>", "target release, e.g. R2.4")
  .option("-p, --project <key>", "Jira project key (default: JIRA_PROJECT_KEY)")
  .option("-o, --out <dir>", "output directory", "outputs")
  .option("-c, --concurrency <n>", "requirement loops in parallel", intIn(1, 6), DEFAULT_ASSESS_OPTIONS.concurrency)
  .option("--max-turns <n>", "model turns per requirement", intIn(2, 40), DEFAULT_ASSESS_OPTIONS.maxTurns)
  .option("--max-tool-calls <n>", "tool calls per requirement", intIn(1, 100), DEFAULT_ASSESS_OPTIONS.maxToolCalls)
  .option("--max-tokens <n>", "token budget for the whole run (input, output and cache)", intIn(10_000, 20_000_000), DEFAULT_ASSESS_OPTIONS.maxRunTokens)
  .option("--requirements <ids>", "only assess these requirement ids, comma-separated")
  .action(
    async (o: {
      scope: string;
      release: string;
      project?: string;
      out: string;
      concurrency: number;
      maxTurns: number;
      maxToolCalls: number;
      maxTokens: number;
      requirements?: string;
    }) => {
      const jira = loadJiraConfig({ projectKey: o.project });
      const llm = loadLlmConfig();
      const model = createModelClient(llm);
      const trace = new Trace(progress);
      log.info(`Assessing ${o.release} in ${jira.projectKey} (scope ${o.scope}) with ${llm.model}`);
      const result = await runAssessment(
        { client: new JiraClient(jira), model, trace },
        { projectKey: jira.projectKey, scopeLabel: o.scope, release: o.release, baseUrl: jira.baseUrl },
        {
          concurrency: o.concurrency,
          maxTurns: o.maxTurns,
          maxToolCalls: o.maxToolCalls,
          maxRunTokens: o.maxTokens,
          only: o.requirements?.split(",").map((s) => s.trim()).filter(Boolean),
        },
      ).catch(async (err: unknown) => {
        await writeTrace(o.out, trace);
        throw err;
      });
      const written = await writeOutputs(o.out, result, trace);
      printResult(result);
      console.log(`\nWrote:\n${written.map((p) => `  ${p}`).join("\n")}`);
      if (result.status !== "completed") process.exitCode = 1;
    },
  );

program
  .command("llm-check")
  .description("Send one tiny request to check the model key, model name and balance")
  .action(async () => {
    const llm = loadLlmConfig();
    const model = createModelClient(llm, 0);
    console.log(`Model: ${llm.model} at ${llm.baseUrl}`);
    const t0 = Date.now();
    try {
      const res = await model.send({
        system: "Reply with the single word OK.",
        messages: [{ role: "user", content: "Health check." }],
        tools: [],
        timeoutMs: 60_000,
      });
      const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ").trim();
      console.log(`Reply:    ${text || "(no text)"}  [stop_reason ${res.stop_reason}]`);
      console.log(`Usage:    ${res.usage.input_tokens} in / ${res.usage.output_tokens} out tokens, ${Date.now() - t0} ms`);
      console.log("\nThe model is reachable.");
    } catch (err) {
      console.log(`Failed:   ${describeModelError(err).message}`);
      process.exitCode = 1;
    }
  });

function dryRun(dataset: Awaited<ReturnType<typeof loadDataset>>): void {
  const stats = datasetStats(dataset);
  const mapped = mapDataset(dataset);
  const nonTodo = mapped.filter((m) => m.recordedStatus.toLowerCase() !== "to do").length;
  console.log(`Dataset: ${dataset.dataset_label}`);
  console.log(`Target:  ${JSON.stringify(dataset.target)}`);
  console.log(`Records: ${stats.records} (${Object.entries(stats.byKind).map(([k, v]) => `${k} ${v}`).join(", ")})`);
  console.log(`Comments: ${stats.comments}, links: ${stats.links}`);
  console.log(
    `Planned Jira writes: ${Math.ceil(stats.records / 50)} bulk creates, ${stats.comments} comments, ` +
      `${stats.links} links, up to ${nonTodo} status transitions`,
  );
  for (const id of ["MANIFEST", "REQ-08"]) {
    const m = mapped.find((x) => x.sourceId === id);
    if (!m) continue;
    console.log(`\n--- ${id} ---`);
    console.log(`Summary: ${m.summary}`);
    console.log(`Labels:  ${m.labels.join(", ")}`);
    console.log(`Description:\n${indent(m.descriptionText)}`);
    console.log(`First comment:\n${indent(m.comments[0] ?? "(none)")}`);
  }
}

function progress(e: Stamped): void {
  if (e.type === "loop_start") log.info(`[${e.loop}] started`);
  else if (e.type === "model_response") {
    const calls = e.tool_calls.map((c) => `${c.name}(${JSON.stringify(c.input)})`).join(", ");
    log.info(`[${e.loop}] turn ${e.turn}: ${calls || `stop ${e.stop_reason}`} (${e.latency_ms} ms)`);
  } else if (e.type === "nudge") log.warn(`[${e.loop}] nudged: ${e.reason}`);
  else if (e.type === "model_error") log.error(`[${e.loop}] model error: ${e.message}`);
  else if (e.type === "tool_result" && e.is_error) log.warn(`[${e.loop}] ${e.name} -> ${e.summary.split("\n")[0]}`);
  else if (e.type === "loop_end") log.info(`[${e.loop}] ${e.status} after ${e.turns} turns, ${e.tool_calls} tool calls${e.error ? `: ${e.error}` : ""}`);
}

function printResult(r: AssessmentResult): void {
  console.log(`\nRelease ${r.input.release}: ${r.overall?.verdict ?? "NOT ASSESSED"}  (${r.status})`);
  if (r.overall) console.log(`  ${r.overall.rule}`);
  if (r.error) console.log(`  ${r.status === "failed" ? "Run failed" : "Run stopped early"}: ${r.error}`);
  if (r.status === "discovery_failed") console.log(`  Discovery failed: ${r.discovery.loop.error ?? r.discovery.loop.status}`);
  for (const q of r.requirements) {
    const flag = q.assessment_status === "agent_error" ? "  [agent error]" : "";
    const failed = q.loop.tool_errors ? `, ${q.loop.tool_errors} failed` : "";
    console.log(`  ${q.id.padEnd(8)} ${q.decision.padEnd(22)} ${q.loop.turns} turns, ${q.loop.tool_calls} calls${failed}${flag}`);
  }
  const u = r.usage;
  const cost = estimateCost(r.model, u);
  console.log(
    `\n  ${(r.duration_ms / 1000).toFixed(1)} s, ${r.jira_requests} Jira requests, tokens: ${u.input_tokens} in / ${u.output_tokens} out` +
      ` (cache read ${u.cache_read_input_tokens}), ${cost ? `cost ≤ $${cost.usd.toFixed(4)}` : "cost n/a"}`,
  );
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((l) => `    ${l}`)
    .join("\n");
}

program.parseAsync().catch((err: unknown) => {
  if (err instanceof ConfigError) {
    log.error(err.message);
  } else {
    log.error(err instanceof Error ? err.message : String(err));
    if (process.env.DEBUG && err instanceof Error && err.stack) log.error(err.stack);
  }
  process.exitCode = 1;
});
