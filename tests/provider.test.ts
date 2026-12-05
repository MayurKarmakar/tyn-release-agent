import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { createModelClient } from "../src/llm/provider";

let close: (() => void) | undefined;
afterEach(() => close?.());

// Pins what goes on the wire: the key as a Bearer token (what OpenRouter and DeepSeek expect) at <base URL>/v1/messages.
it("sends the key as a Bearer token to <base URL>/v1/messages", async () => {
  const seen: { url?: string; headers?: IncomingHttpHeaders } = {};
  const server = createServer((req, res) => {
    seen.url = req.url;
    seen.headers = req.headers;
    req.resume();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", model: "x", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  close = () => server.close();
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

  const client = createModelClient({ baseUrl, apiKey: "secret-key", model: "m" }, 0);
  await client.send({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [], timeoutMs: 5000 });

  expect(seen.url).toBe("/api/v1/messages");
  expect(seen.headers?.authorization).toBe("Bearer secret-key");
});
