import type { AssessmentResult } from "../agent/assess";
import { FINISHING_TOOLS } from "../agent/validator";
import { addUsage, emptyUsage, type Stamped, type TokenUsage } from "./trace";

interface Rates {
  input: number;
  cacheHit: number;
  output: number;
}

const HAIKU: Rates = { input: 0.1, cacheHit: 0.01, output: 0.5 };
const SONNET: Rates = { input: 2, cacheHit: 0.1, output: 10 };

// USD per 1M tokens, checked 5 Dec 2026. DeepSeek: peak (highest) rates. Anthropic and OpenRouter: list prices for prompts up to
// 100K tokens (Haiku costs more above that). OpenRouter's DeepSeek price depends on the provider, so it gets no estimate.
export const RATES: Record<string, Rates> = {
  "deepseek-v4-pro": { input: 1.32, cacheHit: 0.044, output: 3.96 },
  "deepseek-flash": { input: 0.3, cacheHit: 0.006, output: 1.2 },
  "claude-haiku-5-5": HAIKU,
  "claude-sonnet-5-5": SONNET,
  "anthropic/claude-haiku-5.5": HAIKU,
  "anthropic/claude-sonnet-5.5": SONNET,
};

const round = (n: number, digits: number): number => Math.round(n * 10 ** digits) / 10 ** digits;

/** Assumes `input_tokens` excludes cache reads, as in the Anthropic usage format. */
export function estimateCost(model: string, u: TokenUsage): { usd: number; rates: Rates } | null {
  const rates = RATES[model];
  if (!rates) return null;
  const usd = (u.input_tokens * rates.input + u.cache_creation_input_tokens * rates.input + u.cache_read_input_tokens * rates.cacheHit + u.output_tokens * rates.output) / 1e6;
  return { usd: round(usd, 6), rates };
}

export interface LoopMetrics {
  name: string;
  status: string;
  decision?: string;
  duration_ms: number;
  turns: number;
  tool_calls: number;
  tool_errors: number;
  finish_rejections: number;
  tokens: TokenUsage;
  estimated_cost_usd: number | null;
}

export interface Metrics {
  run: { started_at: string; status: string; model: string; release: string; verdict: string | null; max_run_tokens: number };
  wall_time_ms: { total: number; setup: number | null; discovery: number | null; requirements: number | null; sum_of_requirement_loops: number };
  totals: {
    model_turns: number;
    tool_calls: number;
    tool_errors: number;
    finish_rejections: number;
    nudges: number;
    model_errors: number;
    jira_requests: number;
    tool_result_chars: number;
  };
  tokens: TokenUsage & { cache_hit_ratio: number };
  model_latency_ms: { total: number; mean: number; max: number };
  cost: { currency: "USD"; estimated: number | null; rates: Rates | null; note: string };
  loops: LoopMetrics[];
}

type Of<T extends Stamped["type"]> = Extract<Stamped, { type: T }>;
const ofType = <T extends Stamped["type"]>(events: Stamped[], type: T) => events.filter((e): e is Of<T> => e.type === type);
const time = (e: Stamped | undefined): number | null => (e ? Date.parse(e.ts) : null);
const isFinishing = (name: string) => (FINISHING_TOOLS as readonly string[]).includes(name);

export function buildMetrics(r: AssessmentResult, events: Stamped[]): Metrics {
  const toolResults = ofType(events, "tool_result");
  const loopEnds = ofType(events, "loop_end");
  const decisions = new Map(r.requirements.map((q) => [q.id, q.decision]));

  const loops: LoopMetrics[] = loopEnds
    .map((end) => {
      const mine = toolResults.filter((t) => t.loop === end.loop && t.is_error);
      return {
        name: end.loop,
        status: end.status,
        ...(decisions.has(end.loop) ? { decision: decisions.get(end.loop) } : {}),
        duration_ms: end.duration_ms,
        turns: end.turns,
        tool_calls: end.tool_calls,
        tool_errors: mine.filter((t) => !isFinishing(t.name)).length,
        finish_rejections: mine.filter((t) => isFinishing(t.name)).length,
        tokens: end.usage,
        estimated_cost_usd: estimateCost(r.model, end.usage)?.usd ?? null,
      };
    })
    .sort((a, b) => (a.name === "discovery" ? -1 : b.name === "discovery" ? 1 : a.name.localeCompare(b.name)));

  const sum = (f: (l: LoopMetrics) => number) => loops.reduce((n, l) => n + f(l), 0);
  const discovery = loopEnds.find((e) => e.loop === "discovery");
  const runStart = time(events.find((e) => e.type === "run_start"));
  const firstLoop = time(events.find((e) => e.type === "loop_start"));
  const runEnd = time(events.find((e) => e.type === "run_end"));
  const discoveryEnd = time(discovery);
  const latencies = ofType(events, "model_response").map((e) => e.latency_ms);
  const latencyTotal = latencies.reduce((n, x) => n + x, 0);

  const tokens = addUsage(emptyUsage(), r.usage);
  const cacheDenominator = tokens.input_tokens + tokens.cache_read_input_tokens;
  const cost = estimateCost(r.model, r.usage);

  return {
    run: { started_at: r.started_at, status: r.status, model: r.model, release: r.input.release, verdict: r.overall?.verdict ?? null, max_run_tokens: r.options.maxRunTokens },
    wall_time_ms: {
      total: r.duration_ms,
      setup: runStart !== null && firstLoop !== null ? firstLoop - runStart : null,
      discovery: discovery?.duration_ms ?? null,
      requirements: r.requirements.length && runEnd !== null && discoveryEnd !== null ? runEnd - discoveryEnd : null,
      sum_of_requirement_loops: sum((l) => (l.name === "discovery" ? 0 : l.duration_ms)),
    },
    totals: {
      model_turns: sum((l) => l.turns),
      tool_calls: sum((l) => l.tool_calls),
      tool_errors: sum((l) => l.tool_errors),
      finish_rejections: sum((l) => l.finish_rejections),
      nudges: ofType(events, "nudge").length,
      model_errors: ofType(events, "model_error").length,
      jira_requests: r.jira_requests,
      tool_result_chars: toolResults.reduce((n, t) => n + t.chars, 0),
    },
    tokens: { ...tokens, cache_hit_ratio: cacheDenominator ? round(tokens.cache_read_input_tokens / cacheDenominator, 3) : 0 },
    model_latency_ms: { total: latencyTotal, mean: latencies.length ? Math.round(latencyTotal / latencies.length) : 0, max: Math.max(0, ...latencies) },
    cost: {
      currency: "USD",
      estimated: cost?.usd ?? null,
      rates: cost?.rates ?? null,
      note: cost
        ? "Estimate at list rates per 1M tokens, checked 5 Dec 2026 (DeepSeek: the peak rates, so an upper bound; off-peak usage is billed at half). " +
          "Assumes input_tokens excludes cache reads."
        : `No rates known for model "${r.model}", so no cost estimate.`,
    },
    loops,
  };
}
