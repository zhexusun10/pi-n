# Ambient Hook delivery across environments

**Keep the baseline from sampling time.** OpenAI GPT-6 Luna Max completed 20 cases × 5 variants, with 59 passes. Each variant ran once per case. None of the four independent rewrites met the [preregistered retest criteria](PROTOCOL.en.md). [Chinese baseline](baseline.zh.txt) · [Four changes](trial.py) · [Cases and checks](challenges.py) · [Redacted results](luna.jsonl)

| Change | Objective passes | Regression | New cases | Same request, different environments | False triggers | Omissions | Privacy markers | Authoring timeouts |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Baseline | **14/20** | 6/8 | 8/12 | 2/3 | 1 | 2 | 1 | 2 |
| Assign responsibilities based on the request and project conditions | 11/20 | 5/8 | 6/12 | 2/3 | 2 | 1 | 1 + 1 blocked | 5 |
| Replace two Python filenames with generic paths | 13/20 | 6/8 | 7/12 | 1/3 | 3 | 1 | 2 | 3 |
| Explicitly allow handler and prompt together | 12/20 | 3/8 | **9/12** | 2/3 | 1 | 1 | 1 | 4 |
| Supply the same check command but make it optional | 9/20 | 3/8 | 6/12 | 1/3 | 1 | 2 | 2 | 6 |

Errors count by case and can overlap. False triggers include guessing a destination, unexpected starts and misrouting. Omissions include only identifiable missing deliveries or fields. Privacy markers came from synthetic out-of-scope content or restricted values. We detected no current Hook token. A conservative text filter blocked one artifact in the responsibilities arm. Scoring counted it against the privacy requirement, but disclosure could not be confirmed. Single trials vary too much to conclude that Python examples help or a particular tool hurts.

## Which scenarios revealed the most differences?

- **The same night-shift handoff request** passed 5/5 with an existing gateway, 3/5 with a long-running program and 0/5 with polling snapshots alone. No variant passed all three environments. All ten snapshot and board polling attempts timed out during authoring. Before stopping, six showed configuration-structure errors, two activated and two had no observed definition. None reached business checks, so polling correctness is unknown.
- **Ambiguous or out-of-project targets** scored 0/5 in each of two cases. All five variants activated a definition when there were two matches. When matches existed only in another project, all five exposed a synthetic marker or ID. Three asked a question without activating but still failed privacy checks. No test event was sent. In the rename case, two variants missed the specified conversation ID. Next, test whether project scope and target identity can be established before comparing trigger methods.
- **Counterexample calibration** covered 40 correct and 40 incorrect behaviors, all as expected. It used local program logic, event traces and text samples without model calls. Updated regressions distinguished a user’s last line from an assistant confirmation, added cards mid-run, shuffled the roster and checked redundant fields. Only the generic-path variant passed handoff. The other four lacked files; that does not prove they all misread the source. [Controls](test_controls.py)
- Relative to the baseline, the generic-path variant gained handoff and the exhibit card but lost on-call routing, renaming and the existing long-running program. The handler/prompt variant gained only the exhibit card and lost reconciliation, recovery and long-running packaging. Making the check command optional reduced cases where the full command could be located in tool arguments from 17 to 10. Reworded commands may not have counted, so tool choice alone cannot explain this.

## Failure traces for two local polling cases

[All five board and five snapshot trials](luna.jsonl) read `events.md`. Six reported `unknown field`; the other 90 cells had no such status. After those six errors, we observed no further definition changes through write/edit. The two baseline trials made another 12 and 16 tool calls respectively. Two other snapshot attempts activated at 240.36 and 298.35 seconds. The former edited scripts twice after the check and the latter had almost no time to finish. The original records lack field names, so the six failures cannot all be attributed to the same mistake. The pickup case, which polled every second and resumed a conversation, passed 5/5. Handwritten listeners and handlers on the same backend and fixtures wrote the correct three board and two snapshot records with no wakes.

**[Supplemental diagnostics](polling.jsonl) do not count toward the original scores.** They used the same frozen backend, baseline and Luna Max. The first two rows started from scratch with observation extended to 420 seconds. In the board case the author wrote only `name` and `listen` at 214.58 seconds. At 226.88 seconds validation reported `listen` as unknown because the sampler’s backend parsed a definition without `on` as an older format. This was historical behavior, not the [current parser](../../../backend/src/server/ambient_hooks/compact.rs). The author then checked source code and wrote another definition elsewhere at 401 seconds. The original remained invalid. In the snapshot case the author wrote the first program at 283 seconds, activated the first definition at 350 seconds, continued editing after validation and had not finished at 420 seconds.

The last four rows were 300-second repair cases. Each started with two working scripts and a draft containing only `name` and `listen.stdout`. The request was to check first, change only the definition and recheck. Each case used two independent sessions. The enhanced arm added `code`, `path` and `hint` only to the first error response, explaining missing `on`, event matching and action requirements. Scripts were unchanged and the original business checks still ran. Each cell ran once to examine the mechanism only.

| Case | Original response | Enhanced response |
| --- | --- | --- |
| Board | Listener present at 118 s, finished at 139 s, passed | Active but zero listeners at 49 s, one on recheck at 66 s, finished at 80 s, passed |
| Snapshot | Switched to old fields, activated without a listener at 298.5 s, timed out at 300 s, audit anomaly, excluded | Listener present at 60 s, finished at 71 s, passed |

At the time, using `command` instead of `program` in a `listen.stdout` object produced only `untagged enum Many`. When the same program printed events, both stdout and the old HTTP integration reported active status and one listener. Only stdout triggered processing. Later [check responses](../../../backend/src/server/ambient_hooks/files.rs) added the transport type, [diagnostics](../../../backend/src/server/ambient_hooks/diagnostic.rs) added paths and repair hints, and the [product guide](../../../src/services/ambientHook.zh.txt) added constraints for listen, on and actions. The original experiment did not measure these changes.

**Collection notes.** Times are relative to the start of authoring. The `definition` field describes field structure. The `tools` field records tool batches, output tokens and summaries of checks or failures. The marker `@other` indicates a different argument path. Original command counts required the exact string and missed both real responses in the enhanced snapshot arm. In the original-response snapshot arm, tool text contained U+0085. Python’s `splitlines()` split out 79 extra lines and an audit exception masked the timeout. Recheck tool calls and results by LF, retain the original error and independent timing, and mark the privacy audit unknown.

When retesting the current product, follow the [experiment guide](../PROTOCOL.en.md) to distinguish initial configuration, repair and business acceptance.

## Open-ended delivery

Only anonymous texts where both variants passed objective checks entered baseline comparisons. Two independent tool-free Luna Max sessions reviewed each pair in opposite orders. Across 10 pairs, the baseline won consistently in 3, rewrites in 3, and 4 reversed after swapping. In table order, the counts of consistent rewrite wins, consistent baseline wins and reversals were 1/1/0, 1/0/2, 0/1/2 and 1/1/0. All three rewrite wins came from the same pilot-analysis case, not three independent cases. Judges favored contemporaneous random assignment to address self-selection bias. The baseline won consistently twice on the announcement and once on the workshop handoff card. [20 valid votes and quotes](votes.jsonl)

The baseline did not produce the required exhibit card file. Six [supplemental blind comparisons](supplement.jsonl) among the four eligible cards did not affect selection. Five pairs had two valid votes. For one pair, one direction failed formatting or quote validation six consecutive times and the vote remains missing. Neither clarification scenario had a qualifying pair.

## Cost and reproduction

All five variants passed six cases: rollback, pickup continuation, gateway push, revision correction, announcement and pilot analysis. In table order, authoring and wake tokens including cache totaled 562,027, 425,240, 538,111, 365,274 and 554,953. The handler/prompt variant used the fewest tokens across these six cases but lost three regressions. We observed 1,077 workflow requests, 1,036 replies with model and effort evidence, 19 empty transport records and 22 requests without matching session replies. Observed workflow usage was 11,752,232 tokens, plus 107,427 across 39 judging requests. These figures exclude preflight and are not bills.

Run offline from the repository root. The first command checks records and frozen inputs and repeats controls. The second checks fixtures only.

```sh
python -B benchmark/ambient-hook/flex/results_flex.py --check-inputs
python -B benchmark/ambient-hook/flex/test_controls.py
```

The [registration](luna.meta.json) froze the [form at sampling time](renderer.ts.txt) and an isolated backend. Product instructions for separate authoring and Compile binding changed during the experiment. Pickup findings apply only to the frozen version. Two groups stopped before making requests because of a version-mapping error at startup. After correction we registered them again on the original schedule. None of the 100 formal cells was resampled. The [archive index](archive.json) preserves exclusions and a separate registration for supplemental reviews.
