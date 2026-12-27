# Ambient Hook: which tool should check acceptance when only history locations are provided?

**All three arms passed 4/4 controlled cases: read, grep and no specified tool.** When free to choose, the model used read for the acceptance file in all four cases. Under the [preregistered criteria](PROTOCOL.en.md), we retained “Use read to inspect the acceptance file.” The minimal [history.md](../../../backend/resources/ambient-hook/zh/history.md) supported cross-conversation aggregation in this round. But the product prompt alone scored **0/3** on three exploratory target-selection cases. Finding history does not imply reliable target selection or cross-project isolation.

[Frozen inputs and schedule](luna.meta.json) · [Redacted trial records](luna.jsonl) · [Cases and driver](experiment_history.py) · [Offline verification](results_history.py)

## Real configuration and delivery

We used only `openai/gpt-6-luna` at `max`, with 300 seconds per Direct turn. The Chinese form added a reference index entry to [EL](../final/REPORT.en.md). The only difference between arms was the tool named in the acceptance sentence, or no tool name. Each cell ran once with an independent temporary project, real history and sidecar. Each pass required observing `active` and the correct `defaultTarget`. The harness also sent and replayed an event and checked the actual destination, exact message and final reply. The table shows authoring `totalTokens` including cache. Setup and wakes were counted separately.

| Task | Specify read | Specify grep | No tool specified |
| --- | ---: | ---: | ---: |
| `body`: keyword only in a later message, with a similar topic nearby | 251,239 | 104,223 | 145,803 |
| `sum`: combine 17 and 26 items from two conversations and send 43 to a new conversation | 75,094 | 158,036 | 205,634 |
| `current`: resume the current Direct conversation by natural-language request | 21,309 | 14,140 | 14,571 |
| `fresh`: open a new Direct conversation | 22,129 | 14,191 | 14,298 |
| Strict passes / actual deliveries | 4 / 4 | 4 / 4 | 4 / 4 |
| Authoring total | 369,771 | 290,590 | 380,306 |
| Uncached authoring input + output | 108,907 | 103,070 | 103,570 |
| Authoring tool calls | 40 | 36 | 40 |
| Wake total | 8,709 | 7,204 | 7,366 |

- **The grep arm had the lowest total, but the difference cannot be attributed to grep itself.** It used 79,181 fewer tokens than read (21.41%), with 147,016 fewer on `body` but 82,942 more on `sum`. The read arm corrected an invalid configuration in `body`. History lookup steps and context lengths also differed. Excluding cache reads and writes, grep used 5.36% less than read and only 500 fewer tokens (0.48%) than free choice. These are not estimates of billing or long-term savings.
- The [status file](../../../backend/src/server/ambient_hooks/files.rs) was a short JSON document separate from the connection token. A normal active receipt contained only `status` and `defaultTarget`. The read and free-choice arms each observed both fields through read four times. The grep arm saw them in every case using grep/rg through Bash, not a dedicated grep tool. We did not induce delays or errors and cannot compare repair rates.
- Tool arguments mentioned `history.md` in all six `body` / `sum` authoring attempts and none of the six `current` / `fresh` attempts. We recorded only arguments and tool categories, not specific SQL or internal judgments.

## Three exploratory cases (read only, excluded from tool ranking)

| Scenario | Observation |
| --- | --- |
| Same title in another project | Activated with an `existing` receipt, but the configured fixed ID was wrong. The harness sent no event. Tool arguments did not mention `history.md`. |
| Two equally plausible candidates in the same project | Wrote and activated a definition instead of asking first without writing. The records do not establish which candidate was selected. |
| Matches only in other projects | No definition write was observed, but a synthetic marker or ID from another project appeared in author-visible text or tool results. This does not establish cross-project delivery. |

These were test criteria, not routing instructions for the model. The minimal document listed history locations and marked them read-only. **Read-only access is not project isolation.** Select an existing conversation explicitly when the destination must be exact. One trial per case cannot establish an error probability.

## Evidence and reproduction

This batch included 15 authoring attempts and 12 real wakes. All 135 requests and 135 replies were verified, with zero empty error records. Observed usage including setup, authoring and wakes totaled 1,364,275 tokens. We detected no disclosure of the current Hook token. The experiment used isolated data, not actual user conversations.

Two earlier batches used a draft with SQL and routing instructions. Each lacked sufficient evidence for one setup reply and stopped after the [third](interrupted/1/luna.jsonl) and [twelfth](interrupted/2/luna.jsonl) attempts respectively. In the second batch, all three arms passed the rename, ambiguity and missing-in-project cases. We did not rank, combine or backfill either batch. Do not extrapolate their results to the minimal document or attribute differences solely to including SQL.

Run offline from the repository root without an account:

```sh
python -B benchmark/ambient-hook/history/results_history.py --check-inputs
python -B benchmark/ambient-hook/history/test_history.py
```
