import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AssessmentResult } from "../agent/assess";
import { buildMetrics } from "../telemetry/metrics";
import type { Trace } from "../telemetry/trace";
import { renderTrace } from "../telemetry/traceMarkdown";
import { renderReport } from "./render";

async function writeFiles(dir: string, files: [string, string][]): Promise<string[]> {
  await mkdir(dir, { recursive: true });
  const paths = files.map(([name]) => join(dir, name));
  await Promise.all(files.map(([, content], i) => writeFile(paths[i]!, content.endsWith("\n") ? content : `${content}\n`)));
  return paths;
}

/** Also used alone when the run crashed, so the trace up to the crash survives. */
export const writeTrace = (dir: string, trace: Trace): Promise<string[]> =>
  writeFiles(dir, [
    ["trace.jsonl", trace.toJsonl()],
    ["trace.md", renderTrace(trace.events)],
  ]);

export async function writeOutputs(dir: string, result: AssessmentResult, trace: Trace): Promise<string[]> {
  return writeFiles(dir, [
    ["report.md", renderReport(result)],
    ["report.json", JSON.stringify(result, null, 2)],
    ["trace.jsonl", trace.toJsonl()],
    ["trace.md", renderTrace(trace.events)],
    ["metrics.json", JSON.stringify(buildMetrics(result, trace.events), null, 2)],
  ]);
}
