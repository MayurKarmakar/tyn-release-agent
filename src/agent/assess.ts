import pLimit from "p-limit";
import type { JiraClient } from "../jira/client";
import type { ModelClient } from "../llm/provider";
import { overallVerdict, type VerdictResult } from "../report/aggregate";
import { emptyUsage, type TokenUsage, type Trace } from "../telemetry/trace";
import { createToolContext, SeenRefs, type SeenComment, type ToolContext } from "../tools/context";
import { runTool, toolDefinitions, type ToolName } from "../tools/definitions";
import { DEFAULT_LOOP_BUDGET, runLoop, type LoopResult, type LoopTool } from "./loop";
import { discoveryPrompt, requirementPrompt, SYSTEM_PROMPT } from "./prompts";
import {
  recordDecisionTool,
  submitRequirementsTool,
  type Decision,
  type DiscoveredRequirement,
  type Discovery,
  type RecordedDecision,
} from "./validator";

export interface AssessInput {
  projectKey: string;
  scopeLabel: string;
  release: string;
  baseUrl: string;
}

export interface AssessOptions {
  concurrency: number;
  maxTurns: number;
  maxToolCalls: number;
  discoveryMaxTurns: number;
  discoveryMaxToolCalls: number;
  perRequirementMs: number;
  runMs: number;
  /** Input, output and cache tokens together, over the whole run. */
  maxRunTokens: number;
  /** Assess only these requirement ids; discovery still runs in full. */
  only?: string[];
}

export const DEFAULT_ASSESS_OPTIONS: AssessOptions = {
  concurrency: 3,
  maxTurns: DEFAULT_LOOP_BUDGET.maxTurns,
  maxToolCalls: DEFAULT_LOOP_BUDGET.maxToolCalls,
  discoveryMaxTurns: 15,
  discoveryMaxToolCalls: 40,
  perRequirementMs: 6 * 60_000,
  runMs: 30 * 60_000,
  maxRunTokens: 2_000_000,
};

export interface CitedEvidence {
  ref: string;
  text: string;
  comment?: SeenComment & { url: string };
  issue?: { key: string; url: string };
}

export interface LoopSummary {
  status: LoopResult["status"];
  turns: number;
  tool_calls: number;
  tool_errors: number;
  usage: TokenUsage;
  duration_ms: number;
  error?: string;
}

export interface RequirementOutcome {
  id: string;
  key: string;
  url: string;
  criterion: string;
  mandatory: boolean;
  decision: Decision;
  /** agent_error: the loop ended without a valid decision; the decision is then INSUFFICIENT_EVIDENCE. */
  assessment_status: "decided" | "agent_error";
  explanation: string;
  supporting_evidence: CitedEvidence[];
  rejected_evidence: CitedEvidence[];
  outstanding: string[];
  ignored_instructions: CitedEvidence[];
  rejected_proposal?: { input: unknown; reason: string };
  loop: LoopSummary;
}

export interface AssessmentResult {
  input: AssessInput;
  model: string;
  started_at: string;
  duration_ms: number;
  /** failed: the run could not start or the request was invalid, so nothing was assessed. */
  status: "completed" | "completed_with_errors" | "discovery_failed" | "failed";
  /** The failure that stopped the run, when there was one. */
  error?: string;
  options: AssessOptions;
  discovery: {
    loop: LoopSummary;
    manifest?: { id: string; key: string; url: string };
    target?: Discovery["target"];
    rules?: string[];
    /** Every discovered requirement, before the `only` filter. */
    requirement_ids?: string[];
  };
  overall: VerdictResult | null;
  requirements: RequirementOutcome[];
  usage: TokenUsage;
  jira_requests: number;
}

export async function runAssessment(
  deps: { client: JiraClient; model: ModelClient; trace: Trace },
  input: AssessInput,
  options: Partial<AssessOptions> = {},
): Promise<AssessmentResult> {
  const o = { ...DEFAULT_ASSESS_OPTIONS, ...options };
  const started = Date.now();
  const runDeadline = started + o.runMs;
  const usage = emptyUsage();
  deps.trace.emit({
    type: "run_start",
    target: { project: input.projectKey, scope: input.scopeLabel, release: input.release },
    model: deps.model.model,
    config: { ...o },
  });

  const browse = (key: string) => `${input.baseUrl.replace(/\/+$/, "")}/browse/${key}`;
  const finish = (r: Omit<AssessmentResult, "input" | "options" | "model" | "started_at" | "duration_ms" | "usage" | "jira_requests">): AssessmentResult => {
    const result: AssessmentResult = {
      input,
      options: o,
      model: deps.model.model,
      started_at: new Date(started).toISOString(),
      duration_ms: Date.now() - started,
      usage,
      jira_requests: deps.client.requestCount,
      ...r,
    };
    deps.trace.emit({ type: "run_end", status: result.status, verdict: result.overall?.verdict ?? null, duration_ms: result.duration_ms, usage });
    return result;
  };

  let base: ToolContext;
  try {
    base = await createToolContext(deps.client, { projectKey: input.projectKey, scopeLabel: input.scopeLabel, baseUrl: input.baseUrl });
  } catch (err) {
    const error = `Could not read the Jira project: ${err instanceof Error ? err.message : String(err)}`;
    return finish({ status: "failed", error, discovery: { loop: notStarted(error) }, overall: null, requirements: [] });
  }
  const run = { health: base.health, usage, maxTokens: o.maxRunTokens };

  const dctx: ToolContext = { ...base, seen: new SeenRefs() };
  const dloop = await runLoop({
    name: "discovery",
    model: deps.model,
    system: SYSTEM_PROMPT,
    prompt: discoveryPrompt({ ...input, maxTurns: o.discoveryMaxTurns, maxToolCalls: o.discoveryMaxToolCalls }),
    tools: [...readTools(dctx), submitRequirementsTool(dctx, input.release)],
    budget: { ...DEFAULT_LOOP_BUDGET, maxTurns: o.discoveryMaxTurns, maxToolCalls: o.discoveryMaxToolCalls, deadline: Math.min(runDeadline, Date.now() + 10 * 60_000) },
    trace: deps.trace,
    run,
  });
  if (dloop.status !== "done") {
    return finish({ status: "discovery_failed", ...(base.health.fatal ? { error: base.health.fatal } : {}), discovery: { loop: summary(dloop) }, overall: null, requirements: [] });
  }
  const discovery = dloop.finished!.data as Discovery;
  const discoverySummary = {
    loop: summary(dloop),
    manifest: { ...discovery.manifest, url: browse(discovery.manifest.key) },
    target: discovery.target,
    rules: discovery.rules,
    requirement_ids: discovery.requirements.map((r) => r.id),
  };
  const unknown = (o.only ?? []).filter((id) => !discovery.requirements.some((r) => r.id.toUpperCase() === id.toUpperCase()));
  if (unknown.length) {
    const error = `Unknown requirement id(s): ${unknown.join(", ")}. Discovered: ${discovery.requirements.map((r) => r.id).join(", ")}`;
    return finish({ status: "failed", error, discovery: discoverySummary, overall: null, requirements: [] });
  }
  const selected = o.only?.length
    ? discovery.requirements.filter((r) => o.only!.some((id) => id.toUpperCase() === r.id.toUpperCase()))
    : discovery.requirements;

  // Each requirement gets a fresh context and its own SeenRefs.
  const limit = pLimit(o.concurrency);
  const outcomes = await Promise.all(
    selected.map((req) =>
      limit(async (): Promise<RequirementOutcome> => {
        const ctx: ToolContext = { ...base, seen: new SeenRefs(), target: discovery.target };
        const loopStart = Date.now();
        const loop = await runLoop({
          name: req.id,
          model: deps.model,
          system: SYSTEM_PROMPT,
          prompt: requirementPrompt({
            target: discovery.target,
            manifestRef: discovery.manifest.id,
            rules: discovery.rules,
            requirement: req,
            maxTurns: o.maxTurns,
            maxToolCalls: o.maxToolCalls,
          }),
          tools: [...readTools(ctx, true), recordDecisionTool(ctx, req)],
          budget: { ...DEFAULT_LOOP_BUDGET, maxTurns: o.maxTurns, maxToolCalls: o.maxToolCalls, deadline: Math.min(runDeadline, loopStart + o.perRequirementMs) },
          trace: deps.trace,
          run,
        });
        return toOutcome(req, loop, ctx, browse);
      }),
    ),
  );

  const overall = overallVerdict(outcomes.map((r) => ({ id: r.id, decision: r.decision, mandatory: r.mandatory })));
  return finish({
    status: outcomes.some((r) => r.assessment_status === "agent_error") ? "completed_with_errors" : "completed",
    ...(base.health.fatal ? { error: base.health.fatal } : {}),
    discovery: discoverySummary,
    overall,
    requirements: outcomes,
  });
}

const READ_TOOLS: ToolName[] = ["search_issues", "get_issue", "get_comments"];

/** The scope check needs the target, which only requirement loops have. */
function readTools(ctx: ToolContext, withScopeCheck = false): LoopTool[] {
  const defs = toolDefinitions(withScopeCheck ? [...READ_TOOLS, "check_evidence_scope"] : READ_TOOLS);
  return defs.map((definition) => ({ definition, run: (input: unknown) => runTool(ctx, definition.name, input) }));
}

const notStarted = (error: string): LoopSummary => ({ status: "aborted", turns: 0, tool_calls: 0, tool_errors: 0, usage: emptyUsage(), duration_ms: 0, error });

function summary(l: LoopResult): LoopSummary {
  return { status: l.status, turns: l.turns, tool_calls: l.toolCalls, tool_errors: l.toolErrors, usage: l.usage, duration_ms: l.durationMs, ...(l.error ? { error: l.error } : {}) };
}

function toOutcome(req: DiscoveredRequirement, loop: LoopResult, ctx: ToolContext, browse: (key: string) => string): RequirementOutcome {
  const base = { id: req.id, key: req.key, url: browse(req.key), criterion: req.criterion, mandatory: req.mandatory, loop: summary(loop) };
  if (loop.status === "done") {
    const d = loop.finished!.data as RecordedDecision;
    const cite = (ref: string, text: string): CitedEvidence => {
      const c = ctx.seen.comment(ref);
      if (c) return { ref, text, comment: { ...c, url: `${browse(c.key)}?focusedCommentId=${c.jiraCommentId}` } };
      const issue = ctx.index.resolve(ref);
      return issue ? { ref, text, issue: { key: issue.key, url: browse(issue.key) } } : { ref, text };
    };
    return {
      ...base,
      decision: d.decision,
      assessment_status: "decided",
      explanation: d.explanation,
      supporting_evidence: d.supporting_evidence.map((e) => cite(e.ref, e.finding)),
      rejected_evidence: d.rejected_evidence.map((e) => cite(e.ref, e.reason)),
      outstanding: d.outstanding,
      ignored_instructions: d.ignored_instructions.map((e) => cite(e.ref, e.summary)),
    };
  }
  return {
    ...base,
    decision: "INSUFFICIENT_EVIDENCE",
    assessment_status: "agent_error",
    explanation: `The automated assessment did not complete (${loop.status}): ${loop.error ?? "no decision recorded"}. No decision was made from evidence.`,
    supporting_evidence: [],
    rejected_evidence: [],
    outstanding: [`Assess ${req.id} manually or re-run the agent: the investigation ended with ${loop.status}.`],
    ignored_instructions: [],
    ...(loop.lastRejection ? { rejected_proposal: loop.lastRejection } : {}),
  };
}
