import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { DEFAULT_LOOP_BUDGET, runLoop, type LoopTool, type RunShared } from "../src/agent/loop";
import { SYSTEM_PROMPT } from "../src/agent/prompts";
import { describeModelError } from "../src/llm/provider";
import { emptyUsage, totalTokens, Trace } from "../src/telemetry/trace";
import { fail } from "../src/tools/definitions";
import { FakeModel, lastResults, message, text, thinking, toolUse, type Script } from "./fakeModel";

const echo: LoopTool = {
  definition: { name: "echo", description: "Echo the input.", input_schema: { type: "object" } },
  run: async (input) => ({ content: `echo ${JSON.stringify(input)}`, isError: false }),
};

/** Accepts {ok: true}; rejects anything else. */
const finish: LoopTool = {
  finishing: true,
  definition: { name: "finish", description: "Finish.", input_schema: { type: "object" } },
  run: async (input) =>
    (input as { ok?: boolean }).ok ? { content: "accepted", isError: false, done: true, data: input } : fail("finish rejected: ok must be true"),
};

const run = (script: Script, budget: Partial<typeof DEFAULT_LOOP_BUDGET> = {}, now?: () => number) => {
  const model = new FakeModel(script);
  const trace = new Trace();
  const result = runLoop({
    name: "t",
    model,
    system: "sys",
    prompt: "task",
    tools: [echo, finish],
    budget: { ...DEFAULT_LOOP_BUDGET, ...budget, deadline: (now ?? Date.now)() + 600_000 },
    trace,
    now,
  });
  return { model, trace, result };
};

describe("runLoop", () => {
  it("runs parallel tool calls, returns all results in one message, passes thinking back, and finishes", async () => {
    const { model, trace, result } = run((req, call) => {
      if (call === 1) return message([thinking("plan"), toolUse("echo", { a: 1 }, "t1"), toolUse("echo", { b: 2 }, "t2")]);
      return message([toolUse("finish", { ok: true })]);
    });
    const r = await result;
    expect(r.status).toBe("done");
    expect(r.finished).toEqual({ tool: "finish", data: { ok: true } });
    expect(r.toolCalls).toBe(2); // the finishing call does not count
    expect(r.usage.input_tokens).toBe(200);

    const second = model.requests[1]!;
    expect(second.messages[1]).toMatchObject({ role: "assistant" });
    expect((second.messages[1]!.content as Anthropic.ContentBlock[])[0]).toEqual(thinking("plan")); // unchanged
    expect(lastResults(second).map((x) => x.id)).toEqual(["t1", "t2"]);
    expect(trace.events.map((e) => e.type)).toEqual(["loop_start", "model_response", "tool_result", "tool_result", "model_response", "tool_result", "loop_end"]);
  });

  it("nudges a model that stops without finishing, then gives up", async () => {
    const { model, result } = run(() => message([text("I think it passes.")]), { maxNudges: 2 });
    const r = await result;
    expect(r.status).toBe("no_finish");
    expect(model.requests).toHaveLength(3);
    expect(model.requests[1]!.messages.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("without calling finish") });
  });

  it("lets the model correct a rejected finishing call", async () => {
    const { model, result } = run((req, call) =>
      call === 1 ? message([toolUse("finish", { ok: false }, "f1")]) : message([toolUse("finish", { ok: true })]),
    );
    const r = await result;
    expect(r.status).toBe("done");
    const res = lastResults(model.requests[1]!)[0]!;
    expect(res.id).toBe("f1");
    expect(res.text).toMatch(/^ERROR: finish rejected/);
  });

  it("ends with finish_rejected and keeps the last proposal after too many rejections", async () => {
    const { result } = run(() => message([toolUse("finish", { ok: false, decision: "PASS" })]), { maxRejections: 2 });
    const r = await result;
    expect(r.status).toBe("finish_rejected");
    expect(r.lastRejection?.input).toEqual({ ok: false, decision: "PASS" });
    expect(r.turns).toBe(3);
  });

  it("refuses tool calls past the budget and warns the model to finish", async () => {
    const { model, result } = run(
      (req, call) => (call < 3 ? message([toolUse("echo", { n: 1 }), toolUse("echo", { n: 2 })]) : message([toolUse("finish", { ok: true })])),
      { maxToolCalls: 3 },
    );
    const r = await result;
    expect(r.status).toBe("done");
    expect(r.toolCalls).toBe(3);
    const second = lastResults(model.requests[2]!);
    expect(second[1]!.text).toMatch(/^ERROR: tool call budget \(3\) exhausted/);
    const lastContent = model.requests[2]!.messages.at(-1)!.content as Anthropic.ContentBlockParam[];
    expect(lastContent.at(-1)).toMatchObject({ type: "text", text: expect.stringContaining("Budget almost used up") });
  });

  it("stops at the turn budget", async () => {
    const { result } = run(() => message([toolUse("echo", {})]), { maxTurns: 4 });
    const r = await result;
    expect(r.status).toBe("turn_budget_exhausted");
    expect(r.turns).toBe(4);
  });

  it("stops at the time budget", async () => {
    let t = 0;
    const clock = () => t;
    const { result } = run(
      () => {
        t += 400_000;
        return message([toolUse("echo", {})]);
      },
      {},
      clock,
    );
    const r = await result;
    expect(r.status).toBe("time_budget_exhausted");
    expect(r.turns).toBe(2);
  });

  it("reports a model failure honestly", async () => {
    const { trace, result } = run(() => {
      throw new Anthropic.APIError(402, { error: { message: "Insufficient Balance" } }, "402 Insufficient Balance", new Headers());
    });
    const r = await result;
    expect(r.status).toBe("model_error");
    expect(r.error).toContain("insufficient_balance (HTTP 402)");
    expect(trace.events.some((e) => e.type === "model_error")).toBe(true);
  });

  it("answers an unknown tool with an ERROR result and continues", async () => {
    const { model, result } = run((req, call) =>
      call === 1 ? message([toolUse("delete_everything", {}, "x1")]) : message([toolUse("finish", { ok: true })]),
    );
    expect((await result).status).toBe("done");
    expect(lastResults(model.requests[1]!)[0]!.text).toMatch(/^ERROR: unknown tool/);
  });
});

describe("runLoop shared run state", () => {
  const shared = (over: Partial<RunShared> = {}): RunShared => ({ health: {}, usage: emptyUsage(), maxTokens: 1_000_000, ...over });
  const go = (script: Script, run: RunShared) => {
    const model = new FakeModel(script);
    const result = runLoop({
      name: "t",
      model,
      system: "sys",
      prompt: "task",
      tools: [echo, finish],
      budget: { ...DEFAULT_LOOP_BUDGET, deadline: Date.now() + 600_000 },
      trace: new Trace(),
      run,
    });
    return { model, result };
  };

  it("counts failed calls to non-finishing tools", async () => {
    const { result } = go((req, call) => (call === 1 ? message([toolUse("echo", {}), toolUse("nope", {})]) : message([toolUse("finish", { ok: true })])), shared());
    const r = await result;
    expect(r.status).toBe("done");
    expect(r.toolErrors).toBe(1);
  });

  it("does not start when another loop has already hit a fatal failure", async () => {
    const { model, result } = go(() => message([toolUse("finish", { ok: true })]), shared({ health: { fatal: "boom" } }));
    expect(await result).toMatchObject({ status: "aborted", turns: 0, error: "stopped: boom" });
    expect(model.requests).toHaveLength(0);
  });

  it("adds each response to the run's tokens and stops at the budget, telling the other loops", async () => {
    const run = shared({ maxTokens: 150 });
    const { result } = go(() => message([toolUse("echo", {})]), run);
    const r = await result;
    expect(r.status).toBe("token_budget_exhausted");
    expect(r.turns).toBe(2); // 120 tokens per response: under 150 after one, over after two
    expect(totalTokens(run.usage)).toBe(240);
    expect(run.health.fatal).toContain("token budget");
  });

  it("marks the run fatal on an authentication failure, but not on a rate limit", async () => {
    const auth = shared();
    await go(() => { throw new Anthropic.AuthenticationError(401, undefined, "invalid key", new Headers()); }, auth).result;
    expect(auth.health.fatal).toContain("authentication");
    const limited = shared();
    await go(() => { throw new Anthropic.RateLimitError(429, undefined, "slow down", new Headers()); }, limited).result;
    expect(limited.health.fatal).toBeUndefined();
  });
});

describe("describeModelError", () => {
  it("names the failure kind", () => {
    expect(describeModelError(new Anthropic.AuthenticationError(401, undefined, "invalid key", new Headers())).kind).toBe("authentication");
    expect(describeModelError(new Error("boom"))).toEqual({ kind: "unknown", message: "boom" });
  });
});

describe("system prompt", () => {
  it("holds only general policy: no record ids or dataset specifics, nothing run-dependent", () => {
    expect(SYSTEM_PROMPT).not.toMatch(/REQ-\d|REC-\d|MANIFEST|STREAM|HND|EVAL-|R2\.\d|b7a91f2|\bp[67]\b|Asha|Priya|SCRUM|tyn-release/);
    expect(SYSTEM_PROMPT).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });
});
