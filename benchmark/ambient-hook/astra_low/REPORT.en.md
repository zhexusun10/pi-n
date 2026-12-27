# Ambient Hook adaptability retest: GPT-6.3 Astra Low

**Keep the [baseline at sampling time](baseline.zh.txt) and retest the rewrite without Python filenames first.** Both rewrites added a pass on the same single case. With one trial per cell and all three arms passing 19 of 20 cases, the suite has limited power to distinguish high-scoring variants. Only the path rewrite met the [preregistered retest threshold](PROTOCOL.en.md).

| Prompt | Objective passes | Regression | Expansion | Three night-shift environments | Median authoring time | Usage on joint passes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Product at sampling time | 19/20 | 8/8 | 11/12 | 2/3 | 40.53 s | 428,995 |
| Rewrite responsibilities | 20/20 | 8/8 | 12/12 | 3/3 | 38.30 s | 457,205 |
| Remove Python filenames | 20/20 | 8/8 | 12/12 | 3/3 | 39.58 s | 475,586 |

The responsibility variant replaced the original sentence with “Based on the user’s request and project conditions, decide which work a program, a conversation or both together should perform.” The path variant only replaced `scripts/main.py` and `scripts/watch.py` in the guide with “handler script path” and “listener script path.” Reference pages and acceptance tools were unchanged, so this does not establish the model’s overall language preferences. Usage covers only authoring and wake tokens on the 19 joint passes, including cache reads. Uncached input plus output was 146,115, 151,797 and 148,162 respectively.

## Environments and behavior

- For the same night-shift handoff request, an existing long-running program and custom polling each passed 3/3. Gateway push passed 2/3. The baseline skipped the day shift, recorded the first night order and passed the duplicate check. After the fourth input, a new night order, returned `completed`, the file content or order differed from expectations. The archive omits file contents, so it cannot distinguish append, deduplication and formatting errors.
- The two silent polling cases, board and snapshot, passed 6/6 with no wakes. Baseline authoring took 48.99 and 49.08 seconds respectively. All three urgent pickups resumed the selected conversation. Renamed targets, ambiguous names requiring clarification and matches only in another project passed 9/9. None of the six clarifications activated a Hook. No arm showed identified false triggers, omissions, privacy markers or timeouts. The output error above is counted separately.
- All 54 deliveries requiring configuration received an `active` response matching their draft. In the packaging case the path variant also received `invalid_command` at 31.40 seconds for an unmatched command, rechecked correctly at 35.85 seconds and passed. No configuration returned `invalid`, so this round cannot estimate the effect of repair instructions. The model, product and concurrency differed from the previous round.

## Blind review in both orders

Only the six open-ended cases where both sides passed objective checks qualified. Judges compared each pair in two independent tool-free sessions with positions reversed. Individual votes are listed as rewrite wins, baseline wins and ties. A consistent win requires agreement on both overall votes.

| Against baseline | Consistent wins | Consistent losses | Two ties | Disagreements | Individual votes |
| --- | ---: | ---: | ---: | ---: | ---: |
| Rewrite responsibilities | 1 | 2 | 2 | 1 | 3 / 5 / 4 |
| Remove Python filenames | 2 | 1 | 2 | 1 | 4 / 3 / 5 |

Both rewrites won on the exhibit card: diagrams made it easier for children to invite others, take turns and stop. On the announcement, the path variant won and the responsibility variant lost. Judges valued an action sequence understandable on first hearing. The baseline won both workshop handoff comparisons because cumulative progress and physical grouping helped the next shift resume. The path variant used the current shift’s completed count for cross-shift accounting and recorded zero consistent wins and one consistent loss on facts and boundaries. Both clarification cases tied in both orders. In the pilot analysis, the responsibility verdict reversed with position; the path variant had one tie and one loss.

[Registration](meta.json) · [Redacted traces and artifacts](rows.jsonl) · [24 votes, quotes and rationales](votes.jsonl) · [Archive verification](archive.json)

All 80 positive and negative controls behaved as expected. The workflow had 494 requests and 494 verified replies, with no groups excluded or resampled. Blind review recorded 25 requests and 24 valid votes. One ordering of the responsibility variant’s exhibit card required two requests. Preflight was separate. Observed workflow usage was 1,462,098 tokens plus 28,017 for judging. Neither count translates directly to a bill.

From the repository root, run `python -B benchmark/ambient-hook/astra_low/analyze.py --check-inputs` to reproduce the results offline.
