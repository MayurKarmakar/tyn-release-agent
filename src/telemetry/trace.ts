/** Investigation trace: model responses, tool calls, nudges and errors, written as JSONL. */

export type TraceEvent =
  | { type: "run_start"; target: Record<string, unknown>; model: string; config: Record<string, unknown> }
  | { type: "loop_start"; loop: string; tools: string[] }
  | {
      type: "model_response";
      loop: string;
      turn: number;
      stop_reason: string | null;
      latency_ms: number;
      usage: TokenUsage;
      text: string[];
      thinking_chars: number;
      tool_calls: { id: string; name: string; input: unknown }[];
    }
  | { type: "model_error"; loop: string; turn: number; kind: string; message: string; latency_ms: number }
  | {
      type: "tool_result";
      loop: string;
      turn: number;
      id: string;
      name: string;
      is_error: boolean;
      chars: number;
      latency_ms: number;
      summary: string;
    }
  | { type: "nudge"; loop: string; turn: number; reason: string }
  | { type: "loop_end"; loop: string; status: string; turns: number; tool_calls: number; usage: TokenUsage; duration_ms: number; error?: string }
  | { type: "run_end"; status: string; verdict: string | null; duration_ms: number; usage: TokenUsage };

export type Stamped = TraceEvent & { ts: string; seq: number };

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

export const emptyUsage = (): TokenUsage => ({
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
});

export function addUsage(into: TokenUsage, u: Partial<Record<keyof TokenUsage, number | null>>): TokenUsage {
  into.input_tokens += u.input_tokens ?? 0;
  into.output_tokens += u.output_tokens ?? 0;
  into.cache_read_input_tokens += u.cache_read_input_tokens ?? 0;
  into.cache_creation_input_tokens += u.cache_creation_input_tokens ?? 0;
  return into;
}

export const totalTokens = (u: TokenUsage): number => u.input_tokens + u.output_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens;

export class Trace {
  readonly events: Stamped[] = [];
  private seq = 0;

  constructor(private readonly onEvent?: (e: Stamped) => void) {}

  emit(event: TraceEvent): void {
    const stamped = { ts: new Date().toISOString(), seq: ++this.seq, ...event } as Stamped;
    this.events.push(stamped);
    this.onEvent?.(stamped);
  }

  toJsonl(): string {
    return this.events.map((e) => JSON.stringify(e)).join("\n") + "\n";
  }
}
