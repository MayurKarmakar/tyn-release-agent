/** Scripted stand-in for the model. */
import type Anthropic from "@anthropic-ai/sdk";
import type { ModelClient, ModelRequest } from "../src/llm/provider";

export type Script = (req: ModelRequest, call: number) => Anthropic.Message | Promise<Anthropic.Message>;

export class FakeModel implements ModelClient {
  readonly model = "fake-model";
  readonly requests: ModelRequest[] = [];

  constructor(private readonly script: Script) {}

  async send(req: ModelRequest): Promise<Anthropic.Message> {
    // Snapshot: the loop keeps appending to the same array.
    this.requests.push({ ...req, messages: structuredClone(req.messages) });
    return this.script(req, this.requests.length);
  }
}

let seq = 0;

export function message(
  content: Anthropic.ContentBlock[],
  stop_reason: Anthropic.StopReason = content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn",
  usage: Partial<Anthropic.Usage> = {},
): Anthropic.Message {
  return {
    id: `msg_${++seq}`,
    type: "message",
    role: "assistant",
    model: "fake-model",
    content,
    stop_reason,
    stop_sequence: null,
    stop_details: null,
    usage: {
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      ...usage,
    } as Anthropic.Usage,
  } as Anthropic.Message;
}

export const toolUse = (name: string, input: unknown, id = `toolu_${++seq}`): Anthropic.ToolUseBlock =>
  ({ type: "tool_use", id, name, input, caller: { type: "direct" } }) as unknown as Anthropic.ToolUseBlock;

export const text = (t: string): Anthropic.TextBlock => ({ type: "text", text: t, citations: null }) as Anthropic.TextBlock;

export const thinking = (t: string): Anthropic.ThinkingBlock =>
  ({ type: "thinking", thinking: t, signature: "sig-123" }) as Anthropic.ThinkingBlock;

/** The tool results the loop sent in the last user message, by tool_use id, with <jira_data> unwrapped and parsed. */
export function lastResults(req: ModelRequest): { id: string; isError: boolean; text: string; data?: any }[] {
  const last = req.messages.at(-1);
  if (!last || last.role !== "user" || typeof last.content === "string") return [];
  return last.content
    .filter((b): b is Anthropic.ToolResultBlockParam => b.type === "tool_result")
    .map((b) => {
      const t = typeof b.content === "string" ? b.content : "";
      const m = /^<jira_data tool="[^"]+">\n([\s\S]*)\n<\/jira_data>$/.exec(t);
      return { id: b.tool_use_id, isError: b.is_error === true, text: t, ...(m ? { data: JSON.parse(m[1]!) } : {}) };
    });
}

/** The first user message (the task prompt) of a request. */
export function taskPrompt(req: ModelRequest): string {
  const first = req.messages[0];
  return typeof first?.content === "string" ? first.content : "";
}
