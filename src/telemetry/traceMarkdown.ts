import { FINISHING_TOOLS } from "../agent/validator";
import { clip, esc, fence, indent, mmss, num } from "../report/markdown";
import type { Stamped, TokenUsage } from "./trace";

type Of<T extends Stamped["type"]> = Extract<Stamped, { type: T }>;
type LoopEvent = Exclude<Stamped, Of<"run_start"> | Of<"run_end">>;

const code = (s: string): string => `\`${s.replace(/`/g, "'")}\``;
const tokens = (u: TokenUsage): string => `${num(u.input_tokens)}/${num(u.output_tokens)} tokens (cache read ${num(u.cache_read_input_tokens)})`;
const isFinishing = (name: string) => (FINISHING_TOOLS as readonly string[]).includes(name);

/** The raw trace interleaves the parallel loops; this groups the events by loop, discovery first. */
export function renderTrace(events: Stamped[]): string {
  const start = events.find((e): e is Of<"run_start"> => e.type === "run_start");
  const end = events.find((e): e is Of<"run_end"> => e.type === "run_end");
  const byLoop = new Map<string, LoopEvent[]>();
  for (const e of events) {
    if (e.type === "run_start" || e.type === "run_end") continue;
    byLoop.set(e.loop, [...(byLoop.get(e.loop) ?? []), e]);
  }
  const names = [...byLoop.keys()].sort((a, b) => (a === "discovery" ? -1 : b === "discovery" ? 1 : a.localeCompare(b)));
  const ends = events.filter((e): e is Of<"loop_end"> => e.type === "loop_end");
  const sum = (f: (e: Of<"loop_end">) => number) => ends.reduce((n, e) => n + f(e), 0);

  const out = ["# Investigation trace", ""];
  out.push(
    [
      `Model ${start?.model ?? "?"}`,
      `release ${String(start?.target.release ?? "?")}`,
      `started ${start?.ts ?? "?"}`,
      `status ${end?.status ?? "incomplete"}`,
      `verdict ${end?.verdict ?? "none"}`,
      ...(end ? [mmss(end.duration_ms)] : []),
    ].join(" · "),
    "",
    `Totals: ${sum((e) => e.turns)} model turns, ${sum((e) => e.tool_calls)} tool calls${end ? `, ${tokens(end.usage)}` : ""}`,
    "",
    ...(names.length ? [`Contents: ${names.map((n) => `[${n}](#${n.toLowerCase()})`).join(" · ")}`, ""] : []),
  );
  for (const name of names) out.push(...loopSection(name, byLoop.get(name)!), "");
  return out.join("\n");
}

function loopSection(name: string, events: LoopEvent[]): string[] {
  const loopEnd = events.find((e): e is Of<"loop_end"> => e.type === "loop_end");
  const out = [`## ${name}`, ""];
  if (loopEnd) out.push(`${loopEnd.status} · ${loopEnd.turns} turns · ${loopEnd.tool_calls} tool calls · ${tokens(loopEnd.usage)} · ${mmss(loopEnd.duration_ms)}`, "");

  const results = new Map(events.filter((e): e is Of<"tool_result"> => e.type === "tool_result").map((e) => [e.id, e]));
  const turns = [...new Set(events.flatMap((e) => (e.type === "model_response" || e.type === "model_error" ? [e.turn] : [])))].sort((a, b) => a - b);

  for (const turn of turns) {
    for (const e of events) {
      if (e.type === "model_response" && e.turn === turn) {
        out.push(`### Turn ${turn} · ${(e.latency_ms / 1000).toFixed(1)} s · ${tokens(e.usage)} · stop ${e.stop_reason}`, "");
        const text = e.text.join("\n").trim();
        if (text) out.push(esc(clip(text, 800)), "");
        if (e.thinking_chars > 0) out.push(`_Thinking: ${num(e.thinking_chars)} characters (not stored)_`, "");
        e.tool_calls.forEach((call, i) => out.push(...toolCall(i + 1, call, results.get(call.id))));
        out.push("");
      } else if (e.type === "model_error" && e.turn === turn) {
        out.push(`### Turn ${turn}`, "", `**Model error** (${e.kind}): ${esc(e.message)}`, "");
      } else if (e.type === "nudge" && e.turn === turn) {
        out.push(`**Nudge:** ${esc(e.reason)}`, "");
      }
    }
  }
  if (loopEnd) out.push(`**End:** ${loopEnd.status}${loopEnd.error ? `: ${esc(loopEnd.error)}` : ""}`);
  while (out.at(-1) === "") out.pop();
  return out;
}

function toolCall(n: number, call: { name: string; input: unknown }, result: Of<"tool_result"> | undefined): string[] {
  const head = `${n}. ${code(call.name)} ${code(clip(JSON.stringify(call.input), 300))}`;
  if (!result) return [`${head} → no result`];
  const lines = [`${head} → ${num(result.chars)} characters, ${result.latency_ms} ms${result.is_error ? ", **ERROR**" : ""}`];
  if (isFinishing(call.name)) {
    lines.push(indent(fence(JSON.stringify(call.input, null, 2), "json"), 3));
    lines.push(`   **${result.is_error ? "Rejected:" : "Accepted:"}**`, indent(fence(result.summary), 3));
  } else {
    const cut = result.chars > result.summary.length ? `\n… (first ${result.summary.length} of ${num(result.chars)} characters)` : "";
    lines.push(indent(fence(result.summary + cut), 3));
  }
  return lines;
}
