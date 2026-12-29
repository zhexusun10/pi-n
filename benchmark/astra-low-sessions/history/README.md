# Historical replay of pytest’s plugin loading feature

The fourth task comes from [pytest-dev/pytest #13253](https://github.com/pytest-dev/pytest/pull/13253), merged March 1, 2025, to address [issue #8969](https://github.com/pytest-dev/pytest/issues/8969). A team wanted to disable automatic loading of third-party plugins through project settings and keep the ability to request plugins explicitly.

We went into all four tasks without assuming which harness would come out ahead. On this task, all nine sessions used the same checkout, the same prompt and the same upstream checks.

## Inputs

We wrote [one specification](prompt.txt) from the requested behavior. All three harnesses received it unchanged. They had to support `--disable-plugin-autoload` on the command line and through `addopts`, preserve `-p` and `PYTEST_PLUGINS`, handle assertion rewriting and keep normal startup intact. The prompt also asks for tests and documentation.

Every model got a new local Git repository containing the full [pre-merge source tree](https://github.com/pytest-dev/pytest/tree/ca351458d85d0276ee4aa3079c8305feafe42b76), the first parent of the squash commit. Each repository contained a single local commit, with no remote or later history. The build normally supplies a version module. The preparation script writes the same `8.4.0.dev0` stub in each copy.

We loaded the [merged revision](https://github.com/pytest-dev/pytest/commit/5bd393cf0151d5278ad18b508ce06b15bc95a499) separately. The model never received the patch, test modifications or PR number. The task used a prepared Python 3.11.2 environment and local tests. A pilot used a relative Python import path. Some test subprocesses changed directories and lost access to the checkout. We excluded the whole pilot, corrected the test command to use the absolute path from the project root, and started all nine scored sessions from scratch.

## Independent grading

The grader creates another copy of the parent, applies the model’s changes under `src/` and installs the upstream versions of `testing/test_assertion.py` and `testing/test_config.py`. Every candidate faces the same tests, including cases for both plain and rewritten assertions. A passing run matches the merged reference's 372 passes, one expected failure and zero unexpected failures. A candidate's test and documentation edits remain available in the exported work for review. The pass column measures runtime behavior. The blind review below also covers the submitted tests and documentation.

| Control | Passed | Failed | Expected failure |
| --- | ---: | ---: | ---: |
| Original source and tests | 349 | 0 | 1 |
| Original source with the two upstream test files from the merge | 363 | 9 | 1 |
| Merged source and tests | 372 | 0 | 1 |

[Focused control logs](controls-focused.txt) · [Full control logs](controls-full.txt) · [Upstream license](LICENSE.pytest)

## Blind review

**Time** measures elapsed seconds from launching each harness to process exit. It includes startup, model calls, tool execution and tests the agent ran. The timer stops before independent acceptance checks and blind review. Each task’s mean covers three runs per harness. The three harnesses ran concurrently in each pytest round.

| Harness | Blind mean /100 | Mean (s) | Input | Cache reads | Output | Total tokens | Calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| pi-n Direct | 93.33 | 86.40 | 27,635 | 159,331 | 5,949 | 192,915 | 29 |
| Pi · Code Mode only | 91.20 | 95.96 | 25,810 | 149,487 | 5,846 | 181,143 | 28 |
| Codex CLI | 93.13 | 88.46 | 30,629 | 490,894 | 6,363 | 527,886 | 31 |

Blind scores and times are means over three runs. Tokens and model calls are sums over the same three sessions. Input follows Pi’s `usage.input` field. Cache reads are separate and included in the total.

| Harness | Run | ID | Blind score /100 | Time (s) | Input | Cache reads | Output | Total tokens | Calls |
| --- | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| pi-n Direct | 1 | H | 93.6 | 88.386 | 8,379 | 38,437 | 1,776 | 48,592 | 8 |
| pi-n Direct | 2 | E | 94.8 | 82.163 | 9,724 | 59,532 | 2,254 | 71,510 | 10 |
| pi-n Direct | 3 | D | 91.6 | 88.639 | 9,532 | 61,362 | 1,919 | 72,813 | 11 |
| Pi · Code Mode only | 1 | I | 95.6 | 113.318 | 9,067 | 56,900 | 2,274 | 68,241 | 10 |
| Pi · Code Mode only | 2 | C | 89.6 | 96.076 | 8,051 | 43,347 | 1,812 | 53,210 | 9 |
| Pi · Code Mode only | 3 | G | 88.4 | 78.481 | 8,692 | 49,240 | 1,760 | 59,692 | 9 |
| Codex CLI | 1 | F | 93.0 | 70.551 | 8,483 | 132,918 | 1,805 | 143,206 | 9 |
| Codex CLI | 2 | B | 91.4 | 86.186 | 10,744 | 177,675 | 2,207 | 190,626 | 11 |
| Codex CLI | 3 | A | 95.0 | 108.644 | 11,402 | 180,301 | 2,351 | 194,054 | 11 |

On the pytest replay, **Direct averaged 86.40 seconds** per run, compared with 95.96 for Pi and 88.46 for Codex CLI. Direct’s three runs ranged from 82.16 to 88.64 seconds. Codex CLI’s ranged from 70.55 to 108.64 seconds.

The same review model evaluated all nine patches in five independent contexts. We reshuffled the IDs for each pass and hid the harness, run number and token usage. We locked the scores before revealing the mapping. Code review contributed 80 points for behavior, design, tests and documentation. Upstream acceptance and ten additional integration checks contributed 20.

We reviewed behavior and compatibility (20 points), design (20), regression tests (25) and user documentation (15). The five reviews used separate contexts of the same model. Each received the task, the pre-merge source and the nine anonymized patches, including tests and documentation. Reviewers had no access to the merged solution. Across the five passes, Direct led Codex CLI on the group mean three times, tied once and trailed once.

All nine received the same 20 functional points. Ten came from matching the merged reference on both upstream test modules. The other ten came from a local pair of plugins tested under ten combinations of command-line options, INI, TOML and environment variables. The reference passed ten and the parent passed three. All nine candidates passed ten. Every patch’s own tests passed with its implementation and caught both the missing flag on the old source and a mutation that accepted the flag but ignored it.

A separate check after scoring used a plugin entry point with a different name from its Python module. All nine loaded the requested plugin. Six also retained assertion details, including every Direct patch, two Codex CLI patches and one Pi patch. The merged reference produced a plain assertion error in this case. Patch I used a temporary distribution with an entry point alias and verified the actual assertion values in a subprocess. The extra check did not change the scores.

[Per-patch scores, times and tokens](scores-and-tokens.csv) · [Locked score sheets](blind/locked/) · [Assignment key and patch hashes](blind/key.json) · [Checks](blind/checks/)

### Reading a single result

Patch I illustrates how to follow a result from code to score to usage. The anonymous assignment key maps it to cell 52, the first Pi run. Its five scores were 96, 94, 96, 96 and 96. Their arithmetic mean is 95.6. The same cell recorded ten completed responses, 68,241 total tokens and 113.318 seconds. Those tokens came from 9,067 input tokens, 56,900 cache reads and 2,274 output tokens.

Patch H came from the first Direct run. It scored 93.6 and used 48,592 tokens across eight responses in 88.386 seconds. Looking at both rows lets readers compare two implementations that passed identical runtime tests while differing in test coverage, documentation and the number of model calls. The blind score covers the patch. The usage fields cover the coding session that produced it.

### Recompute scores and usage offline

From the parent benchmark directory run `python3 -B history/blind/compare.py`. It verifies the locked score sheets, reverses each anonymous assignment, checks patch hashes and joins the nine patches to the session counts by cell ID. The calculation uses the original scores and runs no model.

After preparing the fixture below, use these commands to repeat the integration tests and additional diagnostics.

```sh
out=$(mktemp -d)
python3 -B history/blind/compare.py --patch-dir "$out/patches"
python3 -B history/blind/judge_checks.py "$fixture" "$out/patches" "$out" probe base reference
for mode in probe self old; do
  python3 -B history/blind/judge_checks.py "$fixture" "$out/patches" "$out" "$mode" A B C D E F G H I
done
python3 -B history/blind/mutation_check.py "$fixture" "$out/patches" "$out"
python3 -B history/blind/alias_matrix.py "$fixture" "$out/patches" "$out"
```

## Reproduce

Run the following from the parent benchmark directory. Preparation downloads the two pinned source archives from GitHub and verifies their SHA-256 hashes. Python packages are pinned in [requirements.txt](requirements.txt). With locally cached archives and wheels, pass `--archives DIR --wheels DIR` to `prepare.py`. The archives must be named `before.tgz` and `after.tgz`.

```sh
fixture=$(mktemp -d)
python3 -B history/prepare.py "$fixture"
python3 -B history/controls.py "$fixture" --full
python3 -B history/grade.py "$fixture" history/pytest-work.jsonl --jobs 3
```

### Rerun all four tasks

First run the [small-task commands](../README.md#fresh-measurements) in the same shell. They set `tools` and `logs` and write **51 fresh rows** to `$logs/small.jsonl`. Use the fixture prepared above. The following commands consume model quota. Store the results outside the checkout.

```sh
real=$(mktemp -d)
sh history/batch.sh --history "$fixture" --private "$real" \
  --pi "$tools/node_modules/.bin/pi" --codex "$tools/node_modules/.bin/codex"
python3 -B history/grade.py "$fixture" "$real" --jobs 3
python3 -B history/collect.py "$real" "$real/export" --previous "$logs/small.jsonl"
python3 -B analyze.py "$real/export/raw.jsonl"
```

The collector checks the 51 small-task rows and adds the nine new pytest results. It rejects a combined 60-row file. The published `raw.jsonl` is for offline verification.

### Rerun only pytest

Use the same [tool installation](../README.md#fresh-measurements) and prepared fixture. Stop before the small-task commands if you only want to measure pytest. Run the following block independently to export only the nine new sessions.

```sh
real=$(mktemp -d)
sh history/batch.sh --history "$fixture" --private "$real" \
  --pi "$tools/node_modules/.bin/pi" --codex "$tools/node_modules/.bin/codex"
python3 -B history/grade.py "$fixture" "$real" --jobs 3
python3 -B history/collect.py "$real" "$real/export"
```

The [individual response records](pytest-raw.jsonl) contain usage fields and verdicts. The [work file](pytest-work.jsonl) stores candidate patches for independent replay.
