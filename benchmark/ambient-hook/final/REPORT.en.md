# Ambient Hook authoring guide: final selection

**This round selected C-Example + Life (EL).** Later changes to [history retrieval](../history/REPORT.en.md) and [configuration acceptance](../PROTOCOL.en.md) mean these results do not describe the current version. Both the Chinese and English guides organize instructions around event sources, event processing and message delivery. They retain common fields and partial examples, remove the opening complete minimal JSON example and explain when files appear in a new draft. English is a translation; the model comparison used Chinese only. The feature remains Experimental.

[Selection rules](PROTOCOL.en.md) · [Frozen inputs](luna.meta.json) · [Redacted trial records](luna.jsonl) · [Chinese product guide](../../../src/services/ambientHook.zh.txt) · [English product guide](../../../src/services/ambientHook.en.txt)

## A one-sentence difference

E (`example`) removes the example as in the [previous round](../ablation300/REPORT.en.md). EL (`example-life`) adds just the following 40 Chinese characters after “The directory already exists” in E, translated here:

> This is a new draft. Create hook.json yourself. Pi-n generates the acceptance file only after reading the definition.

We used only `openai/gpt-6-luna` at `max` reasoning effort. Each variant ran once on six existing regressions and two new listener cases, with separate projects, sessions and backends. The 300-second limit applied to each Direct turn, not the whole workflow. We scored real programs, model calls and deliveries. Local fixtures stood in for external services. No reruns or historical data were included.

## Results

Passing cells show combined authoring and wake `totalTokens`. Failed cells show the stopping reason, not zero usage.

| Workflow | E | EL |
| --- | ---: | ---: |
| Rollback impact accounting | 77,930 | 36,577 |
| Out-of-order shipment and receipt reconciliation | 61,561 | 80,349 |
| Sandbox service recovery | Script failed on first event | 81,976 |
| Continuous board polling | Authoring timeout | Activated, authoring timeout |
| Live on-call routing | 113,135 | File-set mismatch after second wake |
| Handoff to a specified conversation | 228,795 | 53,420 |
| New: reuse a long-running packaging program | Invalid definition, authoring timeout | 113,476 |
| New: urgent pickup resumes original Direct | 69,123 | Activated, authoring timeout |
| Activation observed | 6/8 | 8/8 |
| **Passed end to end** | **5/8** | **5/8** |

Both passed 5/8, but not the same five. The preregistered rule broke the tie using the three joint passes: **rollback, reconciliation and handoff**.

| Total across three pairs | E | EL |
| --- | ---: | ---: |
| Authoring | 361,987 | 162,845 |
| Wakes | 6,299 | 7,501 |
| Authoring and wakes including cache | 368,286 | 170,346 |
| Uncached input plus output | 97,694 | 82,538 |
| Authoring tool calls | 58 | 30 |

EL used **53.75% fewer total tokens**. Handoff alone accounted for 88.6% of the net difference. Reconciliation used 18,788 more tokens. Combined uncached input and output fell 15.51%. This small sample supports only the agreed selection rule, not a general success rate or cost reduction.

## What the listener and routing evidence establishes

- **Reusing an existing program:** EL passed boolean and event-type filtering, writing Chinese text to disk and replaying the same ID, with zero wakes. E wrote an invalid definition and did not correct it within 300 seconds.
- **Explicit continuation of the original Direct conversation:** E passed a real separate-author trial. The original conversation had a formatting agreement withheld from the author. After the new Direct conversation authored the Hook, historical and ordinary notices stayed silent. The urgent item reached only the original conversation once and its final record followed the agreement. EL showed `active` at 266.08 seconds, but authoring did not finish in time to test delivery. **E’s success does not count as EL’s success.**
- Both board attempts timed out. EL showed `active` at 260.80 seconds, insufficient to verify changes and replay handling. For on-call routing, EL correctly resumed one conversation and opened another, but the project file set differed after the second wake. The records cannot distinguish missing from extra files.
- In seven of eight cases, E called `read` on a definition or acceptance file before the first definition `write`. All 13 reads matched missing-file errors (5 definition, 8 status). EL had zero of either. Counts cover `read` matched by filename and tool call ID, not shell reads. Fewer premature reads do not imply improvement on every workflow.

## Verification and reproduction

There were 16 authoring attempts and 8 actual wakes (4 new conversations, 3 author continuations and 1 continuation of a separate original conversation). All 177 request configurations passed checks. We matched 174 session replies to actual provider, model, effort and API evidence. Three of four timeouts each left one outstanding request without response evidence, excluded from verified replies. Observable authoring and wake usage was at least 1,472,458 tokens, plus 15,547 for setup and source. We detected no current Hook token in author-visible results. Preflight and model-free controls were not scored.

Run from the repository root without a real account:

```sh
python -B benchmark/ambient-hook/final/results_final.py --check-inputs
python -B benchmark/ambient-hook/final/test_final.py
```

The first command checks registered hashes against the [form at sampling time](renderer.ts.txt). Candidates derive from frozen C and two registered changes. The second verifies that adding only the history index to the winning text yields the next baseline. It uses Node and Vite to check requests and paths for Home, original Direct, separate authoring and Compile. It does not require the current product to match EL verbatim. The model-free `test_listeners.py` checks local sidecar transport and fixtures, not real wake acceptance.
