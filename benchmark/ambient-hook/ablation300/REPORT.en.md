# Luna Max: six single-factor comparisons against C, 300 seconds per turn

**Retest the variant without the initial minimal JSON example first. Do not replace the product guide yet.** Both that variant and the one with inline `events.md` passed 5/6, adding on-call routing and conversation handoff to the cases passed by the new C control. Authoring and all wakes across those five cases used 374,944 and 708,493 tokens respectively. With one attempt per condition and case, this selects a direction for retesting. It does not establish an overall win rate or the causal effect of one sentence.

[Preregistered protocol](PROTOCOL.en.md) · [Single changes](factors.py) · [Original C](../flow/flow.zh.txt) · [Cases and criteria](../lifecycle/scenarios.py) · [Input hashes and schedule](luna.meta.json)

## Results by factor

All groups used `openai/gpt-6-luna` / `max`. Each of the six variants changed one part of C. We ran them sequentially against the same 300-second baseline, giving 7 × 6 = 42 formal authoring attempts, not 72 independent samples. We did not combine changes across groups or include earlier 240-second data in the ranking.

All groups passed recovery, rollback and reconciliation. None passed the board case. The next two delivery columns distinguish the remaining cases. **Token totals cover only the three cases every group passed**, including `totalTokens` for all wakes but excluding setup and source turns. The selection rule prioritizes delivery, then cost on joint passes.

| Variant (redacted records) | Delivered | On-call | Handoff | Three-case total | vs. C | Selection |
| --- | ---: | --- | --- | ---: | ---: | --- |
| [Original C](C.jsonl) | 3/6 | Fail | Fail | 259,453 | — | — |
| [index: list only the reference directory](index.jsonl) | 4/6 | Pass | Fail | 233,985 | −9.82% | index, broader coverage |
| [stop: stop using tools after acceptance](stop.jsonl) | 3/6 | Fail | Fail | 434,610 | +67.51% | C |
| [example: remove the initial complete JSON example](example.jsonl) | 5/6 | Pass | Pass | 221,561 | −14.60% | example, broader coverage |
| [roles: remove the division of responsibilities](roles.jsonl) | 3/6 | Fail | Fail | 261,846 | +0.92% | C |
| [inline: embed the common event reference](inline.jsonl) | 5/6 | Pass | Pass | 464,185 | +78.91% | inline, broader coverage |
| [life: add only the new-draft note](life.jsonl) | 3/6 | Fail | Fail | 345,535 | +33.18% | C |

Totals include cached tokens and do not represent bills. Uncached input plus output across the three cases was 126,461 for C, 83,833 for example and 87,103 for life. The uncached portion fell for life even though the total rose. The groups shared a single baseline and ran at different times. These six differences are not six independent replications.

## Direct observations

1. **Reference index.** Removing the index left the directory path. The model still found all three pages in all six cases. Reference-related calls identified by tool arguments rose from 17 to 21, and authoring tool calls from 76 to 90. One more case passed, but listing fewer documents did not lead to fewer lookups.
2. **Stopping condition.** C and stop each observed `active` through `read` five times, with zero subsequent tool calls. Neither group showed post-acceptance calls for the instruction to reduce. Recovery used 296,811 tokens for authoring and wakes with stop vs. 142,913 with C, accounting for most of the difference. This does not establish that the instruction is harmful.
3. **Minimal example.** We removed only the opening 62 characters, keeping the explanations of `on`, `prompt` and `handler` and other partial examples. Rollback still used `on + prompt` without a program. On the three joint passes, example used 172,445 authoring and 49,116 wake tokens vs. C’s 197,115 and 62,338. Retest on unseen tasks rather than removing all examples.
4. **Responsibilities.** Removing the opening sentence did not improve coverage or produce any observed extra wakes. Both versions still had explicit user instructions not to wake in several scenarios, so effects on ambiguous requests remain unknown.
5. **Inline interface.** Embedding `events.md` without the draft appendix reduced reference-related calls from 17 to 12 and calls involving `events.md` from 6 to 4. Repeated lookups remained. Handoff passed; the board did not. Recovery accounted for most of the added cost across the three cases. The extra text alone cannot explain the full increase.
6. **Draft lifecycle.** Across six cases C prematurely called `read` on definitions 3 times and acceptance files 7 times. All 10 matched missing-file errors by call ID. Both counts fell to zero with life, repeating the previous direction. Missing acceptance files still occurred after writing, and deliveries did not improve. The `read` count excludes shell access and does not imply all file issues disappeared.

## Deadlines and failure boundaries

- The observed Direct wait limit was 300 seconds per turn. Four authoring turns finished between 240 and 300 seconds and passed end to end: index reconciliation 282.46 s, stop recovery 252.43 s, roles reconciliation 285.92 s and inline recovery 266.13 s. This was not a separate randomized 240 vs. 300 second comparison and cannot establish a long-term increase in success.
- All seven board attempts timed out at 300 seconds without observed activation. C and index first produced invalid definitions. For roles, the definition appeared only in a same-named directory under Windows `/tmp`, not in the draft directory. The other four groups showed no definition before stopping. No evidence establishes that polling worked. Simply extending the deadline is not recommended.
- The four on-call failures occurred after both real continuation and new-conversation submissions. The five handoff failures occurred after the first source turn. The frozen score category `unexpected-or-missing-file` alone cannot establish misrouting or identify a script error.
- Across the batch, 35 attempts activated and 26 passed end to end. We metered 28 wakes (14 continuations and 14 new conversations). All 487 request configurations matched. We verified 480 replies against the request, session and API-reported reasoning effort. Each of seven timeouts left one outstanding request, excluded from verified replies. Observed authoring and wake usage was at least 3,939,971 tokens, plus 34,455 for setup and sources. We did not replace failed cases or observe disclosure of the current Hook token.

## Reproduction and scope

```sh
python -B benchmark/ambient-hook/ablation300/score.py
python -B benchmark/ambient-hook/ablation300/test_ablation.py
```

At sampling time, `score.py --check-inputs` passed. The UI later changed explicit “Continue this Direct” selection to open a separate Direct author. This experiment used the natural-language form without an explicit target. Continuation cases still required returning to the actual author. **These results do not evaluate the new UI with a separate author.**

The [renderer at sampling time](ambientHook.at-sampling.ts.txt) retains its original registered hash. Offline scoring works in the current checkout. For strict verification of historical source hashes, use a separate checkout of `a9bab256`. Keep that revision’s `backend/resources/ambient-hook/zh/events.md` (the inline input), restore the linked renderer to `src/services/ambientHook.ts` and restore [S2 from that round](../contract/s2.zh.txt) to `src/services/ambientHook.zh.txt`. Do not rewrite the sampling manifest. See the [final report](../final/REPORT.en.md) for subsequent product decisions.
