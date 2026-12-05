# TYN Release Evidence Agent

A tool-using AI agent that decides whether the requirements of a software release are satisfied by evidence recorded in Jira, and writes an evidence-backed release-readiness report.

## Requirements

- Node.js 22 or later (developed on 24) and pnpm 11
- A Jira Cloud site with a dedicated project (the free plan is enough)
- A model API key for an endpoint that speaks the Anthropic Messages format: DeepSeek (default), Anthropic or OpenRouter

## Setup

```bash
pnpm install
cp .env.example .env   # then fill in the values
```

| Variable | Meaning |
|---|---|
| `JIRA_BASE_URL` | Site URL, e.g. `https://your-site.atlassian.net` |
| `JIRA_EMAIL` | Atlassian account email |
| `JIRA_API_TOKEN` | API token from <https://id.atlassian.com/manage-profile/security/api-tokens> |
| `JIRA_PROJECT_KEY` | Key of the dedicated project, e.g. `TYNRA` |
| `JIRA_ISSUE_TYPE` | Issue type for imported records (default `Task`) |
| `JIRA_LINK_TYPE` | Issue link type for record links (default `Relates`) |
| `LLM_API_KEY` | Model API key (sent as a Bearer token) |
| `LLM_MODEL` | `deepseek-flash` (default; the model every run was made with), `deepseek-v4-pro`, `claude-haiku-5-5`, `claude-sonnet-5-5`, or an OpenRouter ID such as `anthropic/claude-haiku-5.5` |
| `DATASET_PATH` | Optional; path to `dataset.json` (default `inputs/dataset.json`) |
| `LLM_BASE_URL` | Optional; defaults to `https://api.deepseek.com/anthropic`. Anthropic: `https://api.anthropic.com`. OpenRouter: `https://openrouter.ai/api` |

Put the supplied `dataset.json` at `inputs/dataset.json` (or set `DATASET_PATH`).

Create the Jira project as a **team-managed Kanban** project: it has the `Task` issue type and the To Do / In Progress / Done statuses the importer uses.

## Import the dataset into Jira

```bash
pnpm jira:check                 # read-only: credentials, project, issue type, link type
pnpm jira:import --dry-run      # show the mapping; no Jira calls
pnpm jira:import                # import (safe to re-run: it resumes and never duplicates)
pnpm jira:verify                # compare Jira with the dataset, record by record
```

What the importer writes, for each of the 400 records in `inputs/dataset.json`:

- **Issue:** summary `[<source_id>] <summary>`; labels `tyn-release-assessment-v2` (the dataset scope), `rr-<kind>`, `src-<source_id>`, `release-<release>`.
- **Description:** a metadata header (source id, kind, release, recorded status, outgoing links), then the original description verbatim.
- **Comments:** one Jira comment per source comment, in source order. Each starts with `Source comment i/N of <source_id>`, followed by the original text, which keeps the scenario actor, role and event timestamp. Jira's own comment author and created time belong to the importer account, not the fictional actors.
- **Links:** one `Relates` link per source link. The direction is kept in the description header.
- **Status:** each issue is moved to its recorded status (To Do / In Progress / Done) where the workflow allows.

Text is written as Atlassian Document Format with one plain paragraph per line, so characters such as `{`, `[`, `*` and `|` are stored exactly. `jira:verify` checks every summary, label set, description and comment for an exact match.

Progress is kept in `.import-state.json` (git-ignored). If the file is lost, the importer adopts the issues it finds in Jira by their `src-` label instead of creating new ones.

## Run the assessment

```bash
pnpm llm:check                                              # one tiny request: key, model and balance
pnpm assess --scope tyn-release-assessment-v2 --release R2.4
pnpm assess --scope tyn-release-assessment-v2 --release R2.4 --requirements REQ-08,REQ-12 --out runs/subset   # a subset, for development (--out keeps it from overwriting outputs/)
```

Inputs: the Jira project (`JIRA_PROJECT_KEY` or `--project`), the dataset scope label and the target release.

1. **Discovery:** the model finds the release manifest and submits the target, the rules and the requirements. The list is checked against the manifest's links in Jira.
2. **One loop per requirement** (3 in parallel, fresh context each): the model investigates with the tools and calls `record_decision`. Cited refs must be ones a tool returned in that loop; PASS and FAIL need a supporting comment; INSUFFICIENT_EVIDENCE needs an outstanding item.
3. **Verdict in code:** any mandatory FAIL gives BLOCKED, otherwise any INSUFFICIENT_EVIDENCE gives NEEDS_REVIEW, otherwise READY.

Limits: per requirement 12 turns, 30 tool calls and 6 minutes; per run 30 minutes and 2,000,000 tokens (`--max-tokens`; input, output and cache together). The token limit is checked before each model request, so it can be exceeded by the requests already in flight (at most one per parallel loop).

Failures are reported, never dropped:
- A loop that ends without a valid decision is reported as INSUFFICIENT_EVIDENCE with `assessment_status: "agent_error"` and the reason.
- A failure that every loop would hit (Jira rejecting the credentials, the model provider rejecting the key, the balance or the model name, or the token limit) stops the remaining loops. They are reported as agent errors and the report says the run stopped early.
- If the run cannot start at all (for example Jira is unreachable), the status is `failed` and the report says so. If it crashes, the trace written so far is kept.

Exit code 0 means every requirement was decided (`completed`). Anything else, including a config error, exits with 1.

A PASS or FAIL is checked before it is accepted: each result it cites must state the target's release, commit, service and environment (and prompt, when the criterion concerns the prompt) and must not have been superseded, and at least one cited result must match on all of these. The model sees the same comparison through `check_evidence_scope`.

Output, written to `outputs/` (or `--out`):

| File | Content |
|---|---|
| `report.md` | The readable result: verdict and rule, target, summary table, and per requirement the decision, explanation, supporting evidence (titled "Evidence examined" for INSUFFICIENT_EVIDENCE) and rejected evidence (Jira links, recorded actor, role and time, quoted text), outstanding items and ignored instructions. Agent errors, partial runs and a failed discovery are flagged at the top. |
| `report.json` | The same result, machine-readable. |
| `trace.jsonl` | One event per model response and tool call, including validator rejections. |
| `trace.md` | The trace grouped by requirement: every tool call with its input and the first 300 characters of its result. |
| `metrics.json` | Wall time per phase and loop, turns, tool calls, tokens including cache reads, and an estimated cost. |

The cost is an estimate at list rates (see `src/telemetry/metrics.ts`): DeepSeek's peak rates, so an upper bound there. It assumes `input_tokens` excludes cache reads. Unknown models get no estimate.

## Reproduce a run

```bash
pnpm install && cp .env.example .env     # fill in Jira and the model key
pnpm jira:import && pnpm jira:verify     # once per Jira site
LLM_MODEL=deepseek-flash pnpm assess --scope tyn-release-assessment-v2 --release R2.4
```

`assess` makes paid model calls (about USD 0.06 on `deepseek-flash`). The model is not deterministic, so a rerun can differ in wording and in a decision. Of the five full runs on `deepseek-flash` kept in `runs/` and `outputs/`, four scored 12/12 against the expected decisions and one scored 11/12; that run, and the first, used the prompt from before one general clarification, and the three runs since all scored 12/12 (see [DESIGN.md](DESIGN.md)).

The report's Jira links point to the Jira site the dataset was imported into, which needs access to that site. The quoted comment text in the report keeps it readable without them. Design choices, known limits and how AI assistance was used are in [DESIGN.md](DESIGN.md); the development runs are in [runs/](runs/).

## Inspect the agent's Jira tools

The agent investigates through three read-only tools, limited to the issues carrying the dataset label, plus a deterministic scope check. Each one can be run by hand to see exactly what the model receives:

```bash
pnpm cli tool search_issues '{"kind":"requirement","limit":25}'
pnpm cli tool get_issue '{"id":"REQ-08"}'                # metadata, description, links (with direction)
pnpm cli tool get_comments '{"id":"REC-5957"}'           # parsed comments with refs like REC-5957#c64
pnpm cli tool get_comments '{"id":"REC-5957","collapse_duplicates":false,"offset":20}'
pnpm cli tool search_issues '{"text":"STREAM-731"}' --data   # --data prints the structured result
pnpm cli tool check_evidence_scope '{"ref":"REC-5957#c64"}' --data \
  --target '{"release":"R2.4","commit":"b7a91f2","prompt":"p7","environment":"production","service":"atlas-assistant"}'   # a result's stated scope against the target
```

## Development

```bash
pnpm typecheck
pnpm test        # unit tests plus a full import/verify/resume cycle against an in-memory fake Jira
pnpm answer-key outputs/report.json   # self-check of a finished report against the expected decisions
```
