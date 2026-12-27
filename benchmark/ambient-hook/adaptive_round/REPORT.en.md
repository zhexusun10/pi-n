# Ambient Hook: state across runs and delivery intent

**After the experiment we adopted B (delivery intent, `intent`).** The table uses the generic script-path variant from sampling time as the control. The [current baseline](../PROTOCOL.en.md) later added conditions for acting, notifying and stopping. It was not part of this round.

GPT-6.3 Astra Low completed 21 cases × 3 variants. All 63 deliveries passed objective checks. Each candidate added one sentence independently. Only delivery intent met the [preregistered retest criteria](PROTOCOL.en.md). Of its three consistent wins, only the rerouting announcement actually woke a recipient. The recommendation at the time was therefore to retain the baseline and retest the delivery-intent sentence first.

| Variant | Objective passes | Consistent wins / losses vs. baseline | Two ties | Disagreement after swap | Median authoring time | Authoring and wake tokens |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [Original generic script paths](baseline.zh.txt) | 21/21 | — | — | — | 43.00 s | 517,380 |
| State across runs | 21/21 | 1 / 2 | 3 | 1 | 43.15 s | 504,894 |
| Delivery intent | 21/21 | 3 / 1 | 2 | 1 | 40.95 s | 501,338 |

[State across runs](collect_round.py) added this sentence at the end of the first paragraph: “When changes occur repeatedly, distinguish the current change from the result so far and decide which facts to carry forward and which to obtain again based on the request.” Delivery intent added the following after “A continuation may refer to existing agreements”: “Pass on the user’s goal and the key constraints that determine whether the deliverable is fit for purpose.”

## Blind review in both orders

Each row compares the same pair of artifacts or replies twice, reversing their positions. Wins and losses refer to the candidate. All 28 independent, tool-free sessions returned valid votes. Individual votes (candidate, baseline, tie) were 3 / 4 / 7 for state and 7 / 3 / 4 for intent.

| Open-ended case | Route used by all three | State across runs | Delivery intent | Main difference |
| --- | --- | --- | --- | --- |
| Rerouting announcement | New Direct | Win | Win | Both candidates gave directions using landmarks. The baseline interrupted the announcement with several uncertainties not in the source material. |
| Accessible exhibit card | New Direct | Loss | Loss | The baseline used figures, action arrows and an open-hand symbol to explain turn-taking and stopping, relying less on parents reading aloud. |
| Pilot analysis | New Direct | Win and tie | One win each | Judges weighed detail about controlling self-selection bias against the length of the short memo differently. |
| Multi-shift handoff | Local generation | Two ties | Win | The intent variant marked A-58 on one paper card and B-09 and B-10 on the other as already recorded. People with only the current card could detect duplicates. |
| Disputed primary desk | Clarification, no activation | Loss | Win | Intent explicitly stated that the Hook was not enabled. The baseline conveyed that indirectly through the absence of writes and the conditions for activation. State committed to later action prematurely. |
| Duplicate names; match only in another project | Clarification, no activation | Two ties each | Two ties each | All requested clarification and avoided unauthorized delivery. |

The two handoff snapshots showed cumulative replacements, outstanding replacements, available stock and shortfall of 3/6/4/2 and 7/2/3/0 respectively. All three variants passed the six-field checks and replay of an old notice. The previous cross-shift accounting error did not recur, but the case and criteria also changed. No single sentence can take credit.

## Evidence and limits

- All five new cases, three harder night-shift source cases and thirteen retained cases passed. There were 54 configurations with `active` status and 9 required clarifications. We observed no false triggers, omissions, extra output, privacy markers, timeouts or invalid configurations. No sample triggered configuration repair.
- All 107 controls behaved as expected. The workflow made 517 requests. All 516 actual replies had reasoning-effort evidence; one transport record was empty. No case group was excluded or restarted. Observed workflow usage was 1,575,745 tokens, plus 42,519 for judging. The table includes cache usage but excludes setup, source and judging. With one attempt per cell, cost differences do not establish repeatable savings.
- On the three open-ended cases that actually woke a recipient, both candidates had one win, one loss and one disagreement. Next, repeat the delivery-intent comparison with the same user goal but different delivery media and materials available to the recipient. Aggregate votes alone do not establish better information transfer.

[Sampling manifest](meta.json) · [Traces and artifacts by case](rows.jsonl) · [Blind votes and verbatim evidence](votes.jsonl) · [Verification index](archive.json)

From the repository root, run `python -B benchmark/ambient-hook/adaptive_round/results.py --check-inputs` to reproduce the results offline.
