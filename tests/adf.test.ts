import { describe, expect, it } from "vitest";
import { adfToText, textToAdf } from "../src/jira/adf";

describe("textToAdf / adfToText", () => {
  const samples = [
    "single line",
    "Recorded event 2026-11-08T14:00:00+05:30 | actor Priya Nair | role QA Lead\nPerformance run PERF-827: p95 1.40 s.",
    'Target: {"release": "R2.4", "commit": "b7a91f2"}\n[not a link] *not bold* _not italic_ {code}',
    "line one\n\nline three after a blank line",
    "trailing newline\n",
    "  leading and trailing spaces  ",
  ];

  it.each(samples)("round-trips %j exactly", (text) => {
    expect(adfToText(textToAdf(text))).toBe(text);
  });

  it("writes one plain paragraph per line with no marks", () => {
    const doc = textToAdf("a\nb");
    expect(doc).toEqual({
      type: "doc",
      version: 1,
      content: [
        { type: "paragraph", content: [{ type: "text", text: "a" }] },
        { type: "paragraph", content: [{ type: "text", text: "b" }] },
      ],
    });
  });

  it("reads hard breaks, mentions and nested blocks", () => {
    const doc = {
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "hi " },
            { type: "mention", attrs: { text: "@Asha" } },
            { type: "hardBreak" },
            { type: "text", text: "next" },
          ],
        },
        { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "item" }] }] }] },
      ],
    };
    expect(adfToText(doc)).toBe("hi @Asha\nnext\nitem");
  });

  it("handles empty values", () => {
    expect(adfToText(null)).toBe("");
    expect(adfToText(undefined)).toBe("");
    expect(adfToText("plain")).toBe("plain");
  });
});
