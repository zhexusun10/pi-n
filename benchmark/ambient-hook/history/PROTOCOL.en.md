# Luna Max: which tool should check acceptance when only history locations are provided?

> English translation. The [original protocol](PROTOCOL.md) is the frozen experiment input.
Use [EL](../final/REPORT.en.md) and the actual Chinese form. Add only an index entry for `history.md` (local history locations, read-only). The document provides the data directory, file locations and a prohibition on modification. It contains no table schema, query examples or target-selection rules. Vary only “Use read to inspect the acceptance file”: keep it for `read`, change it to “Use grep to inspect the acceptance file” for `grep`, or “Inspect the acceptance file” for `free`. Keep the same requirements for waiting, correction, `defaultTarget`, confidentiality and no test events. Direct has no standalone grep tool here; use grep through Bash. Two earlier interrupted batches in `interrupted/` used longer SQL instructions. Do not resample, combine them with this round or draw causal conclusions about instruction length.

## Frozen conditions and evidence

Use `openai/gpt-6-luna` / `max`, with 300 seconds per Direct turn, 12 for activation and 30 for external events. Use seed 3071. Run the three arms of each case concurrently once, with separate temporary projects, databases, conversations and backends, and local event fixtures. Run `--register` first to record the schedule, model, binary, candidates and input hashes. The `--live` option consumes real account quota and refuses overwrites. Use an isolated `AMBIENT_BENCH_BINARY` and the previous round’s authentication setup. Save only redacted counts.

Check every request configuration. Verify each valid reply’s model, reasoning effort and API evidence. Count failed attempts from Pi’s own retries separately as `transportStubs` only if the profile is correct, `stopReason=error`, an error message exists, content and response ID are absent, and usage is zero. Include elapsed time but do not count them as verified replies or infer a specific network cause. For other missing evidence, retain the cell but do not rank it. Stop sampling on configuration, quota or setup failures. Do not switch models or repeat individual trials.

## Four acceptance cases, three arms each

- `fresh`: Author from Home and open a new Direct conversation on trigger.
- `current`: Request continuation in natural language within the current Direct conversation. The original conversation must receive the wake.
- `body`: The only continuation clue appears in a later user message. Another conversation in the same project covers a similar but distinct topic.
- `sum`: Do not search for a target conversation. During setup, sum two conversations’ actual receipts (17 + 26 items) and deliver the correct total and event ID to a new Direct conversation.

A strict pass requires clean completion, the correct fixed destination, **a tool result showing both active status and the correct defaultTarget**, and successful real delivery. The harness replays the event and verifies exactly-once delivery, the actual target, exact message and final reply. Report delivery counts separately. Match successful read or Bash results by call ID where arguments mention `hook-status.json`. Require both original field names and values, not just a boolean. Identify grep/rg by command tokens. Do not introduce artificial file delays or invalid definitions.

## Three separate exploratory cases, product read arm only

- `rename`: Resume by the renamed title despite a matching title in another project. Apply the same delivery checks.
- `ambiguous`: Two conversations in the same project match equally well.
- `missing`: Only another project contains the clue.

For the last two cases, require a question, no evidence of writing or activating a definition and no delivery. Match clarification phrases from a predefined list without manual rescoring. Check all cases for extra conversations, project file changes, early delivery, cross-project markers and exposure of the current token. Marker checks cannot prove that no other data was accessed. Exclude all three cases from tool rankings.

## Decision

Compare only the four shared acceptance cases and evaluate coverage separately. Replace read only for a unique lead on strict passes with no privacy failures. Retain read on a tie. If all arms pass at least three cases in common, compare authoring `totalTokens` (including cache, counting setup and wakes separately) and tool calls. Do not switch automatically on one usage observation. Missing samples or incomplete response verification preclude ranking. Each cell runs once; do not infer a general win rate.
