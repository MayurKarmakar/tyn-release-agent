// Inputs are validated here because DeepSeek does not enforce tool schemas. Results are wrapped in
// <jira_data> (ticket text is data, not instructions); failures are returned as `ERROR: ...` text.
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { JiraError } from "../jira/client";
import type { ToolContext } from "./context";
import { checkEvidenceScope, getComments, getIssue, searchIssues, ToolError } from "./handlers";

export const TOOL_RESULT_CAP = 8000;

const id = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .describe("Source id of an issue (e.g. ABC-123) or its Jira key (e.g. KEY-12).");

export const toolSchemas = {
  search_issues: z
    .object({
      kind: z
        .enum(["manifest", "requirement", "evidence", "work"])
        .optional()
        .describe("Record kind, from the issue's rr-<kind> label."),
      release: z.string().trim().min(1).max(20).optional().describe("Release, e.g. R9.9."),
      source_ids: z.array(id).min(1).max(25).optional().describe("Fetch these issues by source id."),
      text: z
        .string()
        .trim()
        .min(2)
        .max(100)
        .optional()
        .describe("Exact phrase to find in summary, description or comments, e.g. a run id such as RUN-0000."),
      limit: z.number().int().min(1).max(25).default(10),
      page_token: z.string().max(500).optional().describe("next_page_token from a previous call."),
    })
    .strict(),
  get_issue: z.object({ id }).strict(),
  get_comments: z
    .object({
      id,
      offset: z.number().int().min(0).default(0).describe("Entry offset; use next_offset from the previous page."),
      limit: z.number().int().min(1).max(50).default(20),
      contains: z.string().trim().min(2).max(100).optional().describe("Only comments whose text, actor or role contain this (case-insensitive)."),
      order: z
        .enum(["source", "recorded_time"])
        .default("source")
        .describe("source: the record's comment order (refs #c1..#cN). recorded_time: by the recorded event time."),
      collapse_duplicates: z
        .boolean()
        .default(true)
        .describe(
          "Group repeated text: identical comments shown once with all refs, and 3+ comments by one actor that differ only in numbers shown as one pattern with each ref's numbers. Set false to see every comment separately.",
        ),
    })
    .strict(),
  check_evidence_scope: z
    .object({ ref: z.string().trim().min(3).max(60).describe("A comment ref returned by get_comments, such as ABC-123#c4.") })
    .strict(),
} as const;

export type ToolName = keyof typeof toolSchemas;

const descriptions: Record<ToolName, string> = {
  search_issues:
    "Search the Jira issues in the release dataset scope by kind, release, source ids and/or an exact text phrase. " +
    "Returns key, source id, kind, release, recorded status, Jira status and summary per issue (at most 25 per page). " +
    "Use it to find the manifest and requirements, and evidence that mentions a run id, defect id or supersede reference.",
  get_issue:
    "Read one issue: metadata, its description, its comment count, and its links with the linked issues' source id, kind, " +
    "release, status and summary. Outgoing links are what this record points to; incoming links are records that point to it. " +
    "Follow links to reach evidence, including evidence two or more hops away.",
  get_comments:
    "Read an issue's comments, where test results, approvals and defects are recorded. Each comment gives a citable ref " +
    "(e.g. ABC-123#c4), the recorded event time, actor and role, and the text. Comments are paged: keep calling with " +
    "next_offset until it is null, because the deciding result can be the last comment. Repeated filler is grouped " +
    "(identical text once; numbered variants as one pattern), so a long thread costs little.",
  check_evidence_scope:
    "Check a result comment against the target before relying on it. Returns the release, commit, service, environment and " +
    "prompt the result states (also those stated in other comments of the same issue about the same run), each compared with " +
    "the target; whether the result applies; and supersede statements found on the same issue. The prompt matters only when " +
    "the criterion concerns the prompt or answer quality. Supersede statements on other issues are not detected: search for them.",
};

export function zodTool(name: string, description: string, schema: z.ZodType): Anthropic.Tool {
  const { $schema: _drop, ...json } = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  return { name, description, input_schema: { ...json, type: "object" } };
}

export function toolDefinitions(names: readonly ToolName[] = Object.keys(toolSchemas) as ToolName[]): Anthropic.Tool[] {
  return names.map((name) => zodTool(name, descriptions[name], toolSchemas[name]));
}

export interface ToolOutcome {
  content: string;
  isError: boolean;
  /** Set by an accepted finishing call. */
  done?: boolean;
  data?: unknown;
  truncated?: boolean;
}

/** Never throws. */
export async function runTool(ctx: ToolContext, name: string, rawInput: unknown): Promise<ToolOutcome> {
  if (!(name in toolSchemas)) {
    return fail(`unknown tool "${name}". Available tools: ${Object.keys(toolSchemas).join(", ")}.`);
  }
  const tool = name as ToolName;
  const parsed = toolSchemas[tool].safeParse(rawInput ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(input)"}: ${i.message}`).join("; ");
    return fail(`invalid input for ${tool}: ${issues}`);
  }
  try {
    const data = await dispatch(ctx, tool, parsed.data);
    const json = JSON.stringify(data);
    const truncated = json.length > TOOL_RESULT_CAP;
    const body = truncated
      ? `${json.slice(0, TOOL_RESULT_CAP)}\n[TRUNCATED: result exceeded ${TOOL_RESULT_CAP} characters; request a smaller page or narrower filters]`
      : json;
    return { content: `<jira_data tool="${tool}">\n${body}\n</jira_data>`, isError: false, data, truncated };
  } catch (err) {
    return toolFailure(ctx, tool, err);
  }
}

/** A failure the model can see and adapt to. Jira rejecting the credentials is fatal for the whole run. */
export function toolFailure(ctx: ToolContext, tool: string, err: unknown): ToolOutcome {
  if (err instanceof ToolError) return fail(err.message);
  if (err instanceof JiraError) {
    if (err.status === 401 || err.status === 403) ctx.health.fatal ??= `Jira rejected the credentials (HTTP ${err.status})`;
    return fail(`Jira request failed (HTTP ${err.status || "network"}): ${err.message}`);
  }
  return fail(`${tool} failed: ${err instanceof Error ? err.message : String(err)}`);
}

function dispatch(ctx: ToolContext, tool: ToolName, input: unknown): Promise<unknown> {
  switch (tool) {
    case "search_issues":
      return searchIssues(ctx, input as z.output<(typeof toolSchemas)["search_issues"]>);
    case "get_issue":
      return getIssue(ctx, input as z.output<(typeof toolSchemas)["get_issue"]>);
    case "get_comments":
      return getComments(ctx, input as z.output<(typeof toolSchemas)["get_comments"]>);
    case "check_evidence_scope":
      return checkEvidenceScope(ctx, input as z.output<(typeof toolSchemas)["check_evidence_scope"]>);
  }
}

export function fail(message: string): ToolOutcome {
  return { content: `ERROR: ${message}`, isError: true };
}
