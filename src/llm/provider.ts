import Anthropic from "@anthropic-ai/sdk";
import type { LlmConfig } from "../config";

const MAX_TOKENS = 16000;

export interface ModelRequest {
  system: string;
  messages: Anthropic.MessageParam[];
  tools: Anthropic.Tool[];
  timeoutMs: number;
}

export interface ModelClient {
  readonly model: string;
  send(req: ModelRequest): Promise<Anthropic.Message>;
}

/** Any endpoint that speaks the Anthropic Messages format (DeepSeek, Anthropic, OpenRouter). */
export function createModelClient(cfg: LlmConfig, maxRetries = 3): ModelClient {
  // The SDK sends the key as a Bearer token, which all three accept. authToken: null stops it picking one up from the shell.
  const sdk = new Anthropic({ apiKey: cfg.apiKey, authToken: null, baseURL: cfg.baseUrl, maxRetries });
  return {
    model: cfg.model,
    send: (req) =>
      sdk.messages.create(
        {
          model: cfg.model,
          max_tokens: MAX_TOKENS,
          system: req.system,
          tools: req.tools,
          // DeepSeek rejects forced tool choice in thinking mode.
          tool_choice: { type: "auto" },
          messages: req.messages,
        },
        { timeout: req.timeoutMs },
      ),
  };
}

const KIND_BY_STATUS: Record<number, string> = {
  400: "bad_request",
  401: "authentication",
  402: "insufficient_balance",
  404: "not_found",
  429: "rate_limit",
};

export function describeModelError(err: unknown): { kind: string; message: string } {
  if (err instanceof Anthropic.APIConnectionTimeoutError) return { kind: "timeout", message: "model request timed out" };
  if (err instanceof Anthropic.APIError) {
    const kind = KIND_BY_STATUS[err.status ?? 0] ?? "api_error";
    return { kind, message: `${kind} (HTTP ${err.status ?? "-"}): ${err.message}` };
  }
  return { kind: "unknown", message: err instanceof Error ? err.message : String(err) };
}
