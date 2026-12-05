import { describe, expect, it } from "vitest";
import { JiraClient, JiraError, jqlString } from "../src/jira/client";

const auth = { baseUrl: "https://example.atlassian.net/", email: "me@example.com", apiToken: "SECRET-TOKEN" };
const noSleep = async () => {};

function scripted(responses: (() => Response)[]) {
  const calls: { url: string; method: string }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? "GET" });
    const next = responses.shift();
    if (!next) throw new Error("no scripted response left");
    return next();
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const ok = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200 });
const status = (code: number, headers: Record<string, string> = {}) => () =>
  new Response(JSON.stringify({ errorMessages: [`status ${code}`] }), { status: code, headers });

describe("JiraClient retries", () => {
  it("retries reads on 503 and 429, honouring Retry-After", async () => {
    const waits: number[] = [];
    const { calls, fetchImpl } = scripted([status(503), status(429, { "retry-after": "2" }), ok({ accountId: "x" })]);
    const client = new JiraClient(auth, { fetchImpl, sleep: async (ms) => void waits.push(ms) });
    await expect(client.myself()).resolves.toEqual({ accountId: "x" });
    expect(calls).toHaveLength(3);
    expect(waits[1]).toBe(2000);
  });

  it("does not retry a write that may have been processed (500)", async () => {
    const { calls, fetchImpl } = scripted([status(500), ok({})]);
    const client = new JiraClient(auth, { fetchImpl, sleep: noSleep });
    await expect(client.addComment("T-1", { type: "doc", version: 1, content: [] })).rejects.toBeInstanceOf(JiraError);
    expect(calls).toHaveLength(1);
  });

  it("retries a write rejected with 429", async () => {
    const { calls, fetchImpl } = scripted([status(429), ok({ id: "1" })]);
    const client = new JiraClient(auth, { fetchImpl, sleep: noSleep });
    await expect(client.addComment("T-1", { type: "doc", version: 1, content: [] })).resolves.toEqual({ id: "1" });
    expect(calls).toHaveLength(2);
  });

  it("gives up after maxAttempts and never puts credentials in the error", async () => {
    const { fetchImpl } = scripted([status(503), status(503), status(503)]);
    const client = new JiraClient(auth, { fetchImpl, sleep: noSleep, maxAttempts: 3 });
    const err = (await client.myself().then(
      () => undefined,
      (e: unknown) => e,
    )) as JiraError;
    expect(err).toBeInstanceOf(JiraError);
    expect(err.status).toBe(503);
    expect(err.message).not.toContain("SECRET-TOKEN");
    expect(err.message).not.toContain(Buffer.from("me@example.com:SECRET-TOKEN").toString("base64"));
  });
});

describe("JiraClient pagination", () => {
  it("follows comment pages until total is reached", async () => {
    const page = (startAt: number, n: number) =>
      ok({ startAt, total: 5, comments: Array.from({ length: n }, (_, i) => ({ id: String(startAt + i), body: null })) });
    const { calls, fetchImpl } = scripted([page(0, 2), page(2, 2), page(4, 1)]);
    const client = new JiraClient(auth, { fetchImpl, sleep: noSleep });
    const comments = await client.listComments("T-1", 2);
    expect(comments.map((c) => c.id)).toEqual(["0", "1", "2", "3", "4"]);
    expect(calls).toHaveLength(3);
  });

  it("follows search nextPageToken", async () => {
    const { calls, fetchImpl } = scripted([
      ok({ issues: [{ id: "1", key: "T-1", fields: {} }], nextPageToken: "abc", isLast: false }),
      ok({ issues: [{ id: "2", key: "T-2", fields: {} }], isLast: true }),
    ]);
    const client = new JiraClient(auth, { fetchImpl, sleep: noSleep });
    const issues = await client.searchAll('project = "T"', ["labels"]);
    expect(issues.map((i) => i.key)).toEqual(["T-1", "T-2"]);
    expect(new URL(calls[1]!.url).searchParams.get("nextPageToken")).toBe("abc");
  });
});

describe("jqlString", () => {
  it("quotes and escapes values", () => {
    expect(jqlString('a"b\\c')).toBe('"a\\"b\\\\c"');
  });
});
