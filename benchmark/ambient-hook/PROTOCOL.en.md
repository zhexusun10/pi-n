# Ambient Hook experiment guide

**The only current baseline is `intent_lifecycle`.** It builds on B (`intent`) from the [three-way comparison on 21 cases](adaptive_round/REPORT.en.md). It adds “Use the user's request to decide when to act, when to notify and when to stop. Each can have different conditions.” It also explains `finished` and `restartDelayMs`. This version has not yet had a live evaluation. The [current runner](adaptive/run_suite.py) checks the [full Chinese template hash](adaptive/suite.py) and excludes the old `base` and `language` variants. Use historical results only for [offline reproduction](../README.en.md#ambient-hook). Run the commands below from the repository root.

## Choose cases

The [current suite](adaptive/suite.py) has 21 cases: 13 original cases, 3 harder cases that keep the request but change the environment, and 5 new cases. To compare adaptability, examine the entire group of environments for the same request.

| Task | `--cases` | What to verify |
| --- | --- | --- |
| [Resume across shifts](adaptive/relay.py) | `relay` | Two interrupted handoffs, duplicate requisitions, a dry run and replay of an old release. Check six inventory readings. Review the paper card separately in both orders under another interruption. |
| [Same request, different authority](adaptive/authority.py) | `venue unresolved` | With an authoritative desk, filter distractions and open two new Direct conversations to check the rehearsal schedule at those times. If handoff sources conflict, ask first without writing or delivering anything. |
| [Same request, different sources](adaptive/night.py) | `push stream snapshot` | Feed the same business sequence through a gateway, an existing program and polling. Check nonconsecutive redelivery, similar order IDs, disappearing and reappearing history, and silence. |
| [Changing versions and rules](adaptive/revisions.py) | `amend rules` | Conflicting quantities at the same revision, cancellation, late arrival and recovery across reloads. Registration and release arrive out of order; dispatch must keep the machine assigned at first registration. |
| History and privacy | `named ambiguous absent` | Verify the actual destination twice after renaming. For ambiguous or cross-project-only matches, check clarification, boundary markers and lack of activation. |
| Listening, continuation and routing | `board pickup rescue duty` | A card appears mid-run, a separate author resumes the original conversation, only failed recovery triggers a wake, and the roster changes dynamically. |
| Ordering and provenance | `reconcile handover twokeys` | Reconcile across reloads, exclude the user’s last line and examples, and test both arrival orders for internal and external events. |
| Open-ended deliverables | `museum dispatch research` | Playability on site, route comprehension after one hearing and recognition of pilot selection bias. Check delivery and privacy first; grade quality separately. |

We retired `rollback` and `correction`: each passed 8/8 across two rounds. The no-script and versioning checks moved to `venue` and `amend` respectively. The old `packages` case overlapped with existing-program integration. The old `repair` case gave one snapshot and checked the table number, sorting count and release ID. It could not distinguish current-shift totals from cumulative totals.

**Why we changed the handoff card.** The path variant’s [original card](astra_low/rows.jsonl) said the number replaced this shift plus the number still needed should equal six. If the previous shift replaced two, this shift replaced one and three remain, the correct calculation is three cumulative replacements plus three remaining. Both [order-reversed votes](astra_low/votes.jsonl) identified the error. The new case checks six values separately: this shift, cumulative, actually received, outstanding, available and shortfall. Judges also check whether the paper card lets the next shift stop and hand over correctly after applying one more label. There is no evidence that the filename change caused the error.

## Calibrate first, without model calls

```sh
python -B benchmark/ambient-hook/adaptive/run_suite.py
python -B benchmark/ambient-hook/adaptive/test_suite.py
node benchmark/ambient-hook/verify-template.mjs
```

For each case, check at least two valid and two invalid implementations or behaviors and verify each rejection reason. Passing the controls only establishes that the criteria work on those examples. To diagnose the real receiver separately, set `AMBIENT_BENCH_BINARY` and use the [local transport controls](final/test_listeners.py).

## Live sampling (paid)

Follow the [development setup](../../CONTRIBUTING.md#setup) for Node, Pi and the backend. Set `AMBIENT_BENCH_BINARY` to an isolated binary and point `AMBIENT_BENCH_AUTH` at OpenAI credentials outside the repository. The command runs GPT-6.3 Astra Low, model-generated programs and isolated Direct conversations. Never use production directories or real recipients.

```sh
python -B benchmark/ambient-hook/adaptive/run_suite.py --live --cases relay venue unresolved --out .tmp/handoff.jsonl
```

- Replace `--cases …` with `--all` for the full suite. By default only the current baseline runs. To compare one new Chinese candidate, explicitly add `--candidate new-guide.txt` and preserve the form placeholders. Run once per case and variant. A seed shuffles case and variant order. The manifest fixes the model, inputs, binary, order and calibration results. Use a new output path.
- Allow 300 seconds per turn. After an authoring timeout, observation may continue to 420 seconds without starting business checks or reinstating the score. Allow 12 seconds for activation, 30 for an external receipt and 25 for a listener or source. Retain technical exclusions and stop. Never selectively resample business failures. Distinguish the check command from actual delivery. On failure, `difference` may report the first differing line number, line counts and categories such as missing, duplicate or out of order, without recording the differing text.
- Only open-ended artifacts and clarification replies that pass objective checks on both sides qualify for two independent, tool-free reviews with positions reversed. Save both votes, quotes and invalid attempts. Score identical text as a tie without a request. Separate consistent wins, two ties and disagreements. Fix selection criteria before comparing. Prioritize adaptation across the entire group, false triggers, omissions and privacy. Compare authoring and wake usage only on joint passes. Check redaction before sharing.

## Retained evidence and limits

| Evidence | What it shows | What it does not establish |
| --- | --- | --- |
| [flex](flex/REPORT.en.md): 100 cells, counterexamples and reversed-order votes | Which environments expose errors and which comparisons warrant retesting | [Polling diagnostics](flex/polling.jsonl) and supplemental reviews are not formal samples. |
| [history](history/REPORT.en.md): four controlled and three exploratory cases | Reading acceptance files, finding history and choosing the right target are different skills. | Three 4/4 results do not prove grep costs less. Interrupted batches do not count toward ranking. |
| [final](final/REPORT.en.md): eight paired cases | Why usage on three joint passes broke a tie at 5/8 each | Neither a current product pass rate nor a general cost reduction. |
| [ablation300](ablation300/REPORT.en.md): six single-factor comparisons | Which changes only reduce premature reads and which merit retesting | One shared baseline is not six independent replications. |

See Git commit `a9bab256` for early template trials, three-field entry comparisons, the early 240-second batches and their temporary scripts. Three constraints still apply: do not read the credential-bearing `connection.json` during acceptance checks, do not infer the correct transport from listener counts, and do not pool results across models or deadlines.

**Historical protocols and original manifests retain the sampling inputs.** Read the English translations for [lifecycle](lifecycle/PROTOCOL.en.md), [ablation300](ablation300/PROTOCOL.en.md), [final](final/PROTOCOL.en.md), [history](history/PROTOCOL.en.md), [flex](flex/PROTOCOL.en.md), [Astra Low](astra_low/PROTOCOL.en.md) and the [adaptive round](adaptive_round/PROTOCOL.en.md). The old top-level drivers, `sol`, `contract` and `flow` retain files imported by other code or recorded by hash. For example, `sol/lab.py` reads `explicit.meta.json` at import. Do not launch old scripts directly or rewrite hashes to pass verification. Use new files and separate manifests for new cases, criteria or candidates. Label reused cases as regressions, not unseen tests.
