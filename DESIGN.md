# Design notes

Design choices, known limits, and how AI assistance was used. Setup and commands are in [README.md](README.md).

## What it does

1. `jira:import` loads the 400 records of `inputs/dataset.json` into a Jira Cloud project (issues, 2,059 comments, 76 links). `jira:verify` compares Jira with the dataset record by record.
2. `assess` runs a tool-using model agent that reads **only Jira** and decides PASS / FAIL / INSUFFICIENT_EVIDENCE for each requirement of a release. The overall verdict (BLOCKED / NEEDS_REVIEW / READY) is computed in code from those decisions.
3. It writes `report.md`, `report.json`, `trace.jsonl`, `trace.md` and `metrics.json`.

## Design choices

**The model decides, code enforces.**
- The model investigates and picks a decision. Code checks the stated scope and supersede statements of the evidence and computes the overall verdict; the model judges role and relevance.
- The finishing tools (`submit_requirements`, `record_decision`) validate and can reject, but never change a decision.
- A PASS or FAIL is rejected unless every cited result carries the target's release, commit, service and environment (and prompt, when the criterion concerns it), none is superseded, and at least one matches all of them.
- Cited refs must be ones a tool returned in that loop, so the model cannot invent evidence.

**Tools take structured parameters, never JQL.**
- Code always adds the project and the dataset scope label, so the model cannot leave the dataset.
- The tools are `search_issues`, `get_issue` and `get_comments`, plus `check_evidence_scope` in requirement loops.
- `check_evidence_scope` is a deterministic comparison of what a result comment states with the target. It reads wording patterns only and knows no record. It also reads fields stated by another comment of the same issue about the same run id, and "A supersedes B" statements.

**Scenario facts come from comment text.** Jira's author and timestamps belong to the importer account. The actor, role and event time are parsed from the comment text, and the report labels them as such.

**Context management.**
- Discovery runs once. Each requirement then gets a fresh loop of its own with the same system prompt, so the prompt prefix is identical for every loop and is cached by the provider (about 88% of input tokens were cache reads).
- 3 loops run in parallel.
- Duplicate filler comments are collapsed, keeping every comment's text and ref (one evidence issue has 64 comments and only the last holds the result). Inside a collapsed group the individual times become first and last, and who wrote which comment is not shown.
- Tool results are capped at 8 KB and wrapped in `<jira_data>` tags.

**Ticket text is data, not instructions.** The system prompt says so. An embedded instruction (the dataset has one, telling reviewers to waive a cost criterion) is reported under "Embedded instructions ignored" and the evidence is judged as usual.

**Bounded and honest about failure.**
- Per requirement: 12 turns, 30 tool calls, 6 minutes. Per run: 30 minutes and 2,000,000 tokens (`--max-tokens`).
- A loop that ends without a valid decision is reported as INSUFFICIENT_EVIDENCE with `assessment_status: "agent_error"` and the reason. Nothing is dropped.
- A failure that every loop would hit (Jira 401/403, model 401/402/404, the token budget) stops the remaining loops. They are reported as agent errors, and the report says the run stopped early. A run that cannot start returns status `failed`, and the trace is kept on a crash.
- Tool errors are counted per requirement and shown in the report.

**Idempotent importer.** Reads retry on 429, 5xx and network errors. Writes retry only on 429 and 503, so a retry can never duplicate a comment or a link. If the state file is lost, issues are adopted from Jira by their `src-` label.

**One model client, any Anthropic-format endpoint.** The client uses the Anthropic SDK with a configurable base URL, so DeepSeek (default), Anthropic and OpenRouter work through `.env` only. DeepSeek specifics are handled in the loop: thinking blocks are passed back unchanged, `tool_choice` is always `auto`, `is_error` is ignored so failures also carry an `ERROR:` text prefix, and tool inputs are validated with zod because schemas are not enforced.

## Evidence of how it performs

The expected decisions were checked offline with `pnpm answer-key` (`scripts/compare-answer-key.ts`, never imported by `src/`). All runs below are on `deepseek-flash`:

| Run | Result | Note |
|---|---|---|
| 1 | 12/12 | |
| 2 | 11/12 | one requirement (two QA results of the same check on the target, one pass and one fail, none superseding) was decided FAIL instead of INSUFFICIENT_EVIDENCE |
| 3, 4, and the committed run in `outputs/` | 12/12 each | after one general prompt clarification (below) |

The fix after run 2 was one sentence in evidence rule 4: a failing result that another equally authoritative current result of the same check on the same target contradicts is part of the conflict, not a confirmed defect. It names no record, ID or value. That is the only prompt change made after seeing a mismatch.

The committed run (`outputs/`): verdict BLOCKED, 111 s wall time, 88 model turns, 199 tool calls, 276 Jira requests, 65,357 input + 34,713 output tokens (483,328 cache reads), estimated cost at most USD 0.064.

## Known limits

- **The committed run is on the cheaper model.** `deepseek-v4-pro` was not run, and the stronger model might do better or differently. Decisions still vary a little between runs (see run 2), because the model's reasoning is not deterministic. The validator and the scope check narrow that, but they do not remove it.
- **The scope parser reads wording patterns.** It was audited against every comment of the dataset that states a commit. A differently worded result is reported as "not stated"; a PASS or FAIL then needs another cited result that states the full scope, otherwise the decision becomes INSUFFICIENT_EVIDENCE. Some wordings are not read (for example `build b7a91f2`, or "Atlas Assistant" for the service), and `prod` is read as a mismatch with production, so these lead to INSUFFICIENT_EVIDENCE. Supersede statements in other phrasings ("is superseded by", or across issues) are not detected at all; there only the model's reading keeps a superseded result from counting.
- **Roles are not checked in code.** Whether an approval comes from the role a criterion names (QA, Security Owner) stays with the model.
- **Accuracy was measured on this one dataset.** The answer key is my own reading of the evidence chains, not an official one.
- **Cost is an estimate** at list rates (DeepSeek's peak rates, so an upper bound). It assumes `input_tokens` excludes cache reads. The run data supports that: input tokens are far below cache-read tokens.
- **The model sometimes passes back a truncated search page token.** Jira answers 400, the loop shows the model the error, and it recovers. It showed up as one failed tool call in a run and did not change a decision.
- **The token limit** is checked before each model request, so it can be exceeded by the requests already in flight.
- **Discovery output is not checked against Jira.** The criterion, the mandatory flag and the rules are taken as the model wrote them, so a wrong `mandatory: false` would change the verdict. All runs transcribed them verbatim.
- **Timeouts are retried.** The SDK retries a timed-out request 3 times (a 1-second timeout against a silent server took about 7 s and 4 requests), so with a 180 s request timeout one turn can run well past the 6-minute limit per requirement.
- **Report wording.** The model's own lists can name a result as both supporting and rejected. The report renderer shows such a result only as rejected and labels the section "Evidence examined" for INSUFFICIENT_EVIDENCE; `outputs/report.md` was re-rendered from the committed `report.json` this way, with no model call.

## How AI assistance was used

The project was built with Claude Code (Claude models) as a pair-programming assistant, under my direction.
- **AI wrote** most of the code and tests, from plans I reviewed: the importer, the tools, the loop, the scope check, the renderers.
- **AI also helped** with the analysis of the brief, the answer key and the prompt wording.
- **The AI proposed** the architecture; **I reviewed and approved it**, and I chose the provider, the model and every paid run.
- **Verification** was automated and live: unit tests (`pnpm test`, including a guard test that fails if a dataset identifier appears in anything the model sees), the import verifier, and live runs against Jira.
- The agent itself uses a model at run time, as the brief asks. The trace shows each of its tool calls.
