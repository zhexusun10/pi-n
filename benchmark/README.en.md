# Piⁿ benchmarks

[Chinese edition](README.md)

Run all commands from the repository root. To check existing results without calling a model, start with [offline reproduction](#offline-reproduction).

| Goal | Start here | Checks without model calls |
| --- | --- | --- |
| Compare full sessions with GPT-6.3 Astra | [Four tasks](astra-low-sessions/README.md) · [pytest feature replay and blind review](astra-low-sessions/history/README.md) | [Offline checks](astra-low-sessions/README.md#offline-reproduction) |
| Compare Compile Planner prompts | [Astra single-rule rewrites](planner/astra-rephrase.json) · [CARRY selection](planner/carry/REPORT.en.md) · [Neon blind comparisons in both orders](planner/neon-pairs.json) | [Method and reproduction](#compile-planner) |
| Verify Ambient Hooks from authoring to delivery | [Choose fixtures, calibrate and sample](ambient-hook/PROTOCOL.en.md) · [Five variants on 20 cases](ambient-hook/flex/REPORT.en.md) | [Reproduce historical rounds](#ambient-hook) |
| Compare repository instructions on the same repair | [Cleanup and restart protocol](cleanup-ablation/protocol.md) | Calibrate historical revisions with [probe.py](cleanup-ablation/probe.py) |
| Run Piⁿ in a Harbor task environment | [PiNAgent](harbor_agent.py) | Check the adapter contract with [test_adapter.py](test_adapter.py) |

**Some protocols are experiment inputs.** The manifests record hashes of the original protocols in the Ambient Hook subdirectories and the Planner CARRY study. Read their English translations (`*.en.md`) for reference. The cleanup experiment extracts the task verbatim from `cleanup-ablation/protocol.md`. Update explanatory text here, not in frozen protocols.

## Offline reproduction

### Compile Planner

The [experimental baseline](planner/baseline.md) uses **rewrite C**. Rule 7 explains how the parts work together and which behavior takes precedence in a conflict. **You may add or rewrite rules, but must retain every existing requirement.** Earlier variants that removed rules are for reproduction only.

1. Freeze cases, scoring criteria, candidates and qualification thresholds before sampling. Change one factor per variant and use identical inputs. Evaluate plans only, with execution, Auto Approve and Planner review off.
2. Score each whole graph once, each task twice and each behavioral question twice. For terminal questions, show only the text of tasks with no successors. Require both a correct answer and a verbatim supporting quote. Weight graphs equally. Whole-graph pass rate, individual-task pass rate and the supported-answer rate for terminal tasks each contribute one third of the qualifying score.
3. Reuse the original graphs of the top two variants. Hide versions and scores. Compare each pair twice in fresh sessions, reversing the order. Count a consistent win only when both votes favor the same variant. Report two ties separately from split decisions. Check ties and reversals against the individual scores, and validate unseen cases separately.

| Blind comparison in both orders | Consistent wins | Two ties | Win and tie | Opposite winners |
| --- | --- | ---: | ---: | ---: |
| [Astra original cases](planner/astra-rephrase.json) | Rewrite C 3, original baseline 0 | 12 | 5 | 0 |
| Astra unseen cases | Rewrite C 2, original baseline 0 | 6 | 0 | 0 |
| [Neon first round](planner/neon-pairs.json) | CARRY 6, ONLY_C 4 | 6 | 1 | 3 |

Astra 6.3 Medium both planned and judged. The [original baseline](planner/astra-base.md) and rewrite C both scored 92.08%, rewrite G scored 91.50%, and the rewrite of rule 3 scored 90.00%. Rewrite C did not meet the preregistered criteria of a strict lead and at least 5 wins in 8 unseen cases. After the experiment, we chose C as the new baseline based on both sets of blind comparisons.

In Neon, CARRY adds rule G to ONLY_C, asking the Planner to resolve difficult decisions for downstream agents. Of 18 cases tied on individual task scores, 9 had consistent winners side by side. Of the other two cases, one reversed and one was inconclusive. The earlier [integration rule experiment](planner/carry/REPORT.en.md) illustrates how to test C with concrete conflicts.

Reproduce the results offline:

```sh
python -B benchmark/planner/rephrase.py
python -B benchmark/planner/pairwise.py
python -B benchmark/planner/carry/results.py
```

### Ambient Hook

The latest [three-way comparison on 21 cases](ambient-hook/adaptive_round/REPORT.en.md) tested two instructions: state across runs and delivery intent. Run `python -B benchmark/ambient-hook/adaptive_round/results.py --check-inputs` to check 63 deliveries and 28 blind votes.

New experiments use the [21-case suite](ambient-hook/PROTOCOL.en.md). The baseline adds conditions for acting, notifying and finishing to variant B. Run `python -B benchmark/ambient-hook/adaptive/run_suite.py` to calibrate offline. Check the [previous round of 60 deliveries and blind votes](ambient-hook/astra_low/REPORT.en.md) with `python -B benchmark/ambient-hook/astra_low/analyze.py --check-inputs`. Both rounds use the [translation snapshot](ambient-hook/frozen) from sampling time.

The following commands require only the Python standard library. In order, they reproduce [environment adaptation and blind review](ambient-hook/flex/REPORT.en.md), [history retrieval and target selection](ambient-hook/history/REPORT.en.md), [draft lifecycle selection](ambient-hook/final/REPORT.en.md) and [six single-factor ablations](ambient-hook/ablation300/REPORT.en.md). The first three also verify frozen inputs. Each batch describes the product at sampling time. Do not pool rankings across batches. See the [experiment guide](ambient-hook/PROTOCOL.en.md) to test the current version.

```sh
python -B benchmark/ambient-hook/flex/results_flex.py --check-inputs
python -B benchmark/ambient-hook/history/results_history.py --check-inputs
python -B benchmark/ambient-hook/final/results_final.py --check-inputs
python -B benchmark/ambient-hook/ablation300/score.py
```

## Cleanup ablation: comparing repository instructions

The experiment exports `ded95974` from Git and grades it with regression tests from `7c1be94d`. It does not test the current working tree. You need both commits, macOS, `/usr/bin/sandbox-exec`, `/opt/homebrew/bin/git`, offline Cargo dependencies, `rg` and the Pi CLI configured for ZICC.

**Both steps below call paid models.** [run.py](cleanup-ablation/run.py) first calibrates the original and fixed revisions (expected: 20/80 and 80/80), then runs nine trials across three groups. [grade.py](cleanup-ablation/grade.py) verifies the registration in the same directory, runs hidden tests, conducts a blind review and produces `scorecard.json`. Keep this directory outside the repository because it contains raw sessions and patches.

```sh
out=$(mktemp -d "$HOME/pi-n-cleanup.XXXXXXXX") &&
  python3 -B benchmark/cleanup-ablation/run.py "$out" &&
  python3 -B benchmark/cleanup-ablation/grade.py "$out"
```

## Harbor: task environment adapter

Import `benchmark.harbor_agent:PiNAgent` in a separate Harbor environment and specify `--model provider/model`. The [import contract test](test_harbor_agent.py) uses Python 3.12 and Harbor 0.23. The adapter uploads [run.py](run.py) for execution in the task environment. It is not a local batch runner.

- The [Dockerfile](Dockerfile) builds a base image from a full, remotely fetchable `PI_N_COMMIT`. It does not include the task. Keep task dependencies in the task image. The Linux host must allow `bubblewrap` to use user namespaces.
- By default the adapter checks the working tree at `/installed-agent/pi-n`, the Pi baseline and the release binary’s commit ID. Live trials call models. Pass credentials through Harbor; never put `.env` in an image.
- See `result.json` in the task logs for the execution path and `runMetrics.totalUsage`. The `observedTraceUsage` field counts only recorded replies and cannot replace official usage. Redact `trace/` before sharing because it may contain verbatim conversations.
