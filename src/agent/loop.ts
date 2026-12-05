import type Anthropic from "@anthropic-ai/sdk";
import { describeModelError, type ModelClient } from "../llm/provider";
import { addUsage, emptyUsage, totalTokens, type TokenUsage, type Trace } from "../telemetry/trace";
import type { RunHealth } from "../tools/context";
import { fail, type ToolOutcome } from "../tools/definitions";

export interface LoopTool {
  definition: Anthropic.Tool;
  run(input: unknown): Promise<ToolOutcome>;
  /** An accepted call (outcome.done) ends the loop. Not counted against the tool budget. */
  finishing?: boolean;
}

export interface LoopBudget {
  maxTurns: number;
  maxToolCalls: number;
  deadline: number;
  maxNudges: number;
  maxRejections: number;
  requestTimeoutMs: number;
}

export const DEFAULT_LOOP_BUDGET: Omit<LoopBudget, "deadline"> = {
  maxTurns: 12,
  maxToolCalls: 30,
  maxNudges: 2,
  maxRejections: 3,
  requestTimeoutMs: 180_000,
};

export type LoopStatus =
  | "done"
  | "turn_budget_exhausted"
  | "time_budget_exhausted"
  | "token_budget_exhausted"
  | "model_error"
  | "no_finish"
  | "finish_rejected"
  /** Another loop hit a failure that makes every loop pointless. */
  | "aborted";

/** What the loops of one run share: the first fatal failure, and the token budget. */
export interface RunShared {
  health: RunHealth;
  usage: TokenUsage;
  maxTokens: number;
}

/** A model failure that every other request would hit too. */
const FATAL_MODEL_ERRORS = new Set(["authentication", "insufficient_balance", "not_found"]);

export interface LoopResult {
  status: LoopStatus;
  finished?: { tool: string; data: unknown };
  lastRejection?: { input: unknown; reason: string };
  error?: string;
  turns: number;
  toolCalls: number;
  /** Calls to the non-finishing tools that returned an error. */
  toolErrors: number;
  usage: TokenUsage;
  durationMs: number;
}

export interface LoopOptions {
  name: string;
  model: ModelClient;
  system: string;
  prompt: string;
  tools: LoopTool[];
  budget: LoopBudget;
  trace: Trace;
  run?: RunShared;
  now?: () => number;
}

const MIN_TURN_MS = 5_000;

export async function runLoop(o: LoopOptions): Promise<LoopResult> {
  const now = o.now ?? Date.now;
  const started = now();
  const byName = new Map(o.tools.map((t) => [t.definition.name, t]));
  const definitions = o.tools.map((t) => t.definition);
  const finishName = o.tools.filter((t) => t.finishing).map((t) => t.definition.name).join(" or ");
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: o.prompt }];
  const usage = emptyUsage();
  let turns = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let nudges = 0;
  let rejections = 0;
  let lastRejection: LoopResult["lastRejection"];

  const end = (status: LoopStatus, extra: Partial<LoopResult> = {}): LoopResult => {
    const result: LoopResult = { status, turns, toolCalls, toolErrors, usage, durationMs: now() - started, lastRejection, ...extra };
    o.trace.emit({ type: "loop_end", loop: o.name, status, turns, tool_calls: toolCalls, usage, duration_ms: result.durationMs, error: result.error });
    return result;
  };

  o.trace.emit({ type: "loop_start", loop: o.name, tools: definitions.map((d) => d.name) });

  for (;;) {
    if (o.run?.health.fatal) return end("aborted", { error: `stopped: ${o.run.health.fatal}` });
    if (o.run && totalTokens(o.run.usage) >= o.run.maxTokens) {
      const reason = `the run's token budget of ${o.run.maxTokens.toLocaleString("en-US")} tokens is used up`;
      o.run.health.fatal ??= reason;
      return end("token_budget_exhausted", { error: reason });
    }
    if (turns >= o.budget.maxTurns) return end("turn_budget_exhausted", { error: `reached the limit of ${o.budget.maxTurns} model turns` });
    const remaining = o.budget.deadline - now();
    if (remaining < MIN_TURN_MS) return end("time_budget_exhausted", { error: "reached the time limit" });
    turns++;

    const t0 = now();
    let response: Anthropic.Message;
    try {
      response = await o.model.send({ system: o.system, messages, tools: definitions, timeoutMs: Math.min(o.budget.requestTimeoutMs, remaining) });
    } catch (err) {
      const { kind, message } = describeModelError(err);
      o.trace.emit({ type: "model_error", loop: o.name, turn: turns, kind, message, latency_ms: now() - t0 });
      if (o.run && FATAL_MODEL_ERRORS.has(kind)) o.run.health.fatal ??= message;
      return end(kind === "timeout" ? "time_budget_exhausted" : "model_error", { error: `model request failed: ${message}` });
    }

    addUsage(usage, response.usage);
    if (o.run) addUsage(o.run.usage, response.usage);
    const toolUses = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
    o.trace.emit({
      type: "model_response",
      loop: o.name,
      turn: turns,
      stop_reason: response.stop_reason,
      latency_ms: now() - t0,
      usage: addUsage(emptyUsage(), response.usage),
      text: response.content.flatMap((b) => (b.type === "text" ? [b.text] : [])),
      thinking_chars: response.content.reduce((n, b) => n + (b.type === "thinking" ? b.thinking.length : 0), 0),
      tool_calls: toolUses.map((b) => ({ id: b.id, name: b.name, input: b.input })),
    });

    // DeepSeek requires thinking blocks to be sent back unchanged.
    messages.push({ role: "assistant", content: response.content });

    if (toolUses.length === 0) {
      if (nudges >= o.budget.maxNudges) return end("no_finish", { error: `the model stopped ${nudges + 1} times without calling ${finishName}` });
      nudges++;
      const reason = `You ended your turn without calling ${finishName}. Continue with the tools if needed, then call ${finishName}.`;
      o.trace.emit({ type: "nudge", loop: o.name, turn: turns, reason });
      messages.push({ role: "user", content: reason });
      continue;
    }

    const outcomes = await Promise.all(
      toolUses.map(async (call) => {
        const tool = byName.get(call.name);
        const t1 = now();
        let outcome: ToolOutcome;
        if (!tool) outcome = fail(`unknown tool "${call.name}"`);
        else if (!tool.finishing && toolCalls >= o.budget.maxToolCalls) {
          outcome = fail(`tool call budget (${o.budget.maxToolCalls}) exhausted. Call ${finishName} now.`);
        } else {
          if (!tool.finishing) toolCalls++;
          outcome = await tool.run(call.input);
        }
        o.trace.emit({
          type: "tool_result",
          loop: o.name,
          turn: turns,
          id: call.id,
          name: call.name,
          is_error: outcome.isError,
          chars: outcome.content.length,
          latency_ms: now() - t1,
          // Finishing tools keep their full text: a validator rejection can be long and belongs in the trace.
          summary: tool?.finishing ? outcome.content : outcome.content.slice(0, 300),
        });
        return { call, tool, outcome };
      }),
    );

    toolErrors += outcomes.filter((x) => !x.tool?.finishing && x.outcome.isError).length;
    const accepted = outcomes.find((x) => x.tool?.finishing && x.outcome.done);
    if (accepted) return end("done", { finished: { tool: accepted.call.name, data: accepted.outcome.data } });

    for (const x of outcomes) {
      if (x.tool?.finishing && x.outcome.isError) {
        rejections++;
        lastRejection = { input: x.call.input, reason: x.outcome.content };
      }
    }
    if (rejections > o.budget.maxRejections) return end("finish_rejected", { error: `${finishName} was rejected ${rejections} times` });

    // DeepSeek ignores is_error; the ERROR: prefix in the content carries it.
    const content: (Anthropic.ToolResultBlockParam | Anthropic.TextBlockParam)[] = outcomes.map((x) => ({
      type: "tool_result",
      tool_use_id: x.call.id,
      content: x.outcome.content,
    }));
    if (o.budget.maxTurns - turns <= 2 || o.budget.maxToolCalls - toolCalls <= 3 || o.budget.deadline - now() < 60_000) {
      content.push({ type: "text", text: `Budget almost used up: call ${finishName} now with the evidence you have.` });
    }
    messages.push({ role: "user", content });
  }
}
