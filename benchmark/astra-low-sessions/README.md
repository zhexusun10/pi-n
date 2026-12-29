# Four coding tasks with GPT-6.3 Astra at low reasoning

We went into all four tasks without assuming which harness would come out ahead. We wanted to know how much context and how many model calls it takes to finish the same engineering work. The first three tasks use a small project we wrote. We added a historical pytest feature to see how the comparison changed in a larger codebase.

Each harness started from the same files, received the same prompt and faced the same acceptance checks. We ran each task three times per harness with GPT-6.3 Astra at low reasoning. We counted every completed response from the initial prompt to the final answer, following [the request for whole-session measurements](https://github.com/QuesmaOrg/awesome-ai-tokenomics/pull/121#pullrequestreview-6530842651). We then assessed the nine pytest patches without showing reviewers their source or token counts.

[Original prompts](tasks.json) · [Fourth prompt](history/prompt.txt) · [Per-response counters](raw.jsonl) · [All sessions](sessions.csv) · [Blind scores and usage](history/scores-and-tokens.csv)

**Time** measures elapsed seconds from launching each harness to process exit. It includes startup, model calls, tool execution and tests the agent ran. The timer stops before independent acceptance checks and blind review. Each task’s mean covers three runs per harness. The three harnesses ran concurrently in each pytest round.

## Task 4 · Replaying a real pytest feature

A team wanted pytest to stop loading every installed third-party plugin, while keeping the plugins it explicitly chose. We replayed [pytest #13253](https://github.com/pytest-dev/pytest/pull/13253) from the [commit immediately before the merge](https://github.com/pytest-dev/pytest/tree/ca351458d85d0276ee4aa3079c8305feafe42b76). The task was to add `--disable-plugin-autoload` to the CLI and project `addopts`, preserve `-p`, `PYTEST_PLUGINS` and assertion rewriting, and include regression tests and documentation.

We withheld the original patch and its test changes. For each submission we applied only the runtime edits to a clean checkout, then ran both upstream test files from the merge. The old implementation failed nine cases. **All nine patches matched the merged reference with 372 passes and one expected failure.** The [acceptance runner](history/grade.py) uses the same tests for each patch. The [full patches](history/pytest-work.jsonl) include the candidates’ own tests and documentation.

| Harness | Blind mean /100 | Mean (s) | Input | Cache reads | Output | Total tokens | Calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| pi-n Direct | 93.33 | 86.40 | 27,635 | 159,331 | 5,949 | 192,915 | 29 |
| Pi · Code Mode only | 91.20 | 95.96 | 25,810 | 149,487 | 5,846 | 181,143 | 28 |
| Codex CLI | 93.13 | 88.46 | 30,629 | 490,894 | 6,363 | 527,886 | 31 |

Blind scores and times are means over three runs. Tokens and model calls are sums over the same three sessions. Input follows Pi’s `usage.input` field. Cache reads are separate and included in the total. The blind review covers the pytest task only.

Direct and Codex CLI scored within 0.20 points of each other. Direct used 9.8% fewer input tokens and 63.5% fewer total tokens than Codex CLI. Pi used the fewest total tokens and produced the highest-scoring individual patch, **I (95.6/100)**. The three Direct scores span 91.6–94.8. The Codex CLI scores span 91.4–95.0. The difference between their group means is smaller than the variation within either group.

On the pytest replay, **Direct averaged 86.40 seconds** per run, compared with 95.96 for Pi and 88.46 for Codex CLI. Direct’s three runs ranged from 82.16 to 88.64 seconds. Codex CLI’s ranged from 70.55 to 108.64 seconds.

### Each patch and its own session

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

The same review model evaluated all nine patches in five independent contexts. We reshuffled the IDs for each pass and hid the harness, run number and token usage. We locked the scores before revealing the mapping. Code review contributed 80 points for behavior, design, tests and documentation. Upstream acceptance and ten additional integration checks contributed 20. A score is the mean of the five static reviews plus the two test components. [Review protocol and individual scores](history/README.md#blind-review) · [Verify the join](history/blind/compare.py)

### What the harness changes

With Web Search enabled, Direct started the pytest task at a median of **1,744 input tokens**. Pi with Code Mode only started at 1,951. Direct used 27,635 input tokens over the three complete sessions and Pi used 25,810.

The bundled `pi-trim` extension removes Pi’s documentation index and repeated tool descriptions while keeping schemas, rules and project instructions. Both [Pi 1.12.0](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/codemode/src/source.ts#L22-L30) and [Codex CLI 0.180.0](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/tools/code_mode/execute_spec.rs#L5-L14) accept any nonempty string through the `plain_source` branch of their Lark grammar.

In Code Mode, [nested calls are JavaScript expressions on the global `tools` object](https://github.com/openai/codex/blob/b78f3a1653d39a37b975a8a8c1a0b9e7a6ff1b4e/codex-rs/code-mode-protocol/src/description.rs#L28-L39). The grammar treats the entire script as source text. It checks neither the nested tool names nor their arguments, and it doesn't exclude Markdown fences.

We keep Pi’s option validation, sandbox and tool permissions. In Code Mode only, pi-n uses [Freeform Text](https://github.com/zhexusun10/pi-n/blob/8eefbb86c4f42ba92c8d9e0d2a2f7dfe37823e46/engine/codemode-responses.ts#L31-L49). In a [separate controlled test](https://github.com/zhexusun10/pi-n/blob/8eefbb86c4f42ba92c8d9e0d2a2f7dfe37823e46/README.md#L136-L152), Astra wrote the same script and the tool declaration fell from 230 input tokens in Pi to 139 in pi-n.

We saw agents call `api()` to look up tools whose full declarations were already in the prompt. We [changed the hint](https://github.com/zhexusun10/pi-n/blob/8eefbb86c4f42ba92c8d9e0d2a2f7dfe37823e46/engine/codemode-background.ts#L65-L73) from `Before first use` to `To discover tools` so the model can call known tools directly. Across all four tasks, Direct ran 52 scripts and Pi ran 51. Neither set contained a direct `api()` lookup. Web Search remained available in Direct and was never invoked.

In daily work, [Web Search](https://github.com/zhexusun10/pi-n/blob/8eefbb86c4f42ba92c8d9e0d2a2f7dfe37823e46/README.md#bundled-plugins) lets Pi check current docs and API changes. Stock Pi leaves the Bash timeout unset. We give foreground Bash a 120-second default. When you steer during a test run, pi-n can move a Bash command or an entire Code Mode script to the background and deliver the result automatically. The agent loop can resume after a dropped stream, an output limit or a provider cooldown. The benchmark used one prompt per session, so the steering mechanism was idle.

## Results for four tasks

| Harness | Passed | Mean (s) | Sum (s) | Input | Cache reads | Output | Total tokens | Model calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| pi-n Direct | 12/12 | 38.74 | 464.936 | 54,093 | 213,447 | 9,795 | 277,335 | 64 |
| Pi 1.12.0 · Code Mode only | 12/12 | 39.14 | 469.678 | 53,371 | 207,037 | 9,624 | 270,032 | 63 |
| Codex CLI 0.180.0 | 12/12 | 40.91 | 490.950 | 67,855 | 953,610 | 10,359 | 1,031,824 | 70 |

The 12 sessions per harness added up to **464.936 seconds for Direct**, 469.678 for Pi and 490.950 for Codex CLI. The sums count each session separately, including overlapping runs.

Direct used 4,469 fewer total tokens than Pi on the first three tasks and 11,772 more on pytest. Across all four, Direct used 7,303 more total tokens than Pi (2.7%) and made one additional model call. Direct used 20.3% fewer input tokens and 73.1% fewer total tokens than Codex CLI.

**Total tokens** sum input, cache reads, cache writes and output over every completed model response. Cache writes were zero throughout. The raw data preserves the original counters for each client.

### Small project

| Harness | Passed | Mean (s) | Sum (s) | Input | Cache reads | Output | Total tokens | Model calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| pi-n Direct | 9/9 | 22.86 | 205.748 | 26,458 | 54,116 | 3,846 | 84,420 | 35 |
| Pi 1.12.0 · Code Mode only | 9/9 | 20.20 | 181.803 | 27,561 | 57,550 | 3,778 | 88,889 | 35 |
| Codex CLI 0.180.0 | 9/9 | 25.06 | 225.569 | 37,226 | 462,716 | 3,996 | 503,938 | 39 |

The first three tasks use one Node.js project we wrote for this experiment. The read task requires the precise JSON output of the weekly report and an unchanged tree. The fix must preserve an explicit zero, support missing and null durations, and include a new assertion that fails against the old implementation. The feature adds an exact team filter to both the CLI and the library. The [external checks](verify.mjs) also cover spaces, case, unknown teams and missing arguments.

With Code Mode active in both Pi arms, Direct and Pi each made 35 calls across the nine small sessions. Direct used 26,458 input tokens against Pi’s 27,561. The read and repair tasks favored Direct on total tokens. Pi finished the filter task with 35,784 tokens and Direct used 37,180.

### Each task separately

Each row reports the mean time and combined token and call counts for three sessions. All passed their checks.

| Task | Harness | Mean (s) | Input | Cache reads | Output | Total tokens | Calls |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1. Read report | pi-n Direct | 11.45 | 6,993 | 10,874 | 304 | 18,171 | 9 |
| 1. Read report | Pi · Code Mode only | 12.76 | 7,444 | 14,059 | 301 | 21,804 | 10 |
| 1. Read report | Codex CLI | 16.90 | 10,347 | 139,923 | 453 | 150,723 | 12 |
| 2. Fix billing | pi-n Direct | 24.55 | 9,032 | 18,906 | 1,131 | 29,069 | 12 |
| 2. Fix billing | Pi · Code Mode only | 19.31 | 9,557 | 20,617 | 1,127 | 31,301 | 12 |
| 2. Fix billing | Codex CLI | 25.90 | 13,120 | 181,721 | 1,168 | 196,009 | 15 |
| 3. Add filter | pi-n Direct | 32.58 | 10,433 | 24,336 | 2,411 | 37,180 | 14 |
| 3. Add filter | Pi · Code Mode only | 28.53 | 10,560 | 22,874 | 2,350 | 35,784 | 13 |
| 3. Add filter | Codex CLI | 32.39 | 13,759 | 141,072 | 2,375 | 157,206 | 12 |
| 4. pytest feature | pi-n Direct | 86.40 | 27,635 | 159,331 | 5,949 | 192,915 | 29 |
| 4. pytest feature | Pi · Code Mode only | 95.96 | 25,810 | 149,487 | 5,846 | 181,143 | 28 |
| 4. pytest feature | Codex CLI | 88.46 | 30,629 | 490,894 | 6,363 | 527,886 | 31 |

## Which tools were active?

**All three harnesses used Code Mode only for the 36 main sessions.** The [Codex CLI 0.180.0 model catalog](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/models-manager/models.json#L4-L21) sets `tool_mode` to `code_mode_only` for GPT-6.3 Astra. This [model setting takes precedence over feature flags](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/tools/mod.rs#L82-L92). Direct selects the same mode automatically, so we enabled it explicitly in Pi to give Astra the same way to call tools in all three harnesses.

- **Pi 1.12.0, Code Mode only** ran in a fresh home with only the ChatGPT login and two [stock settings](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/docs/settings.md#L45-L63). Setting `defaultTools` to `["+codemode"]` activates Pi's own script tool while keeping read, bash, edit and write. Setting `codemode.mode` to `"only"` routes the model’s tool calls through scripts. The exporter checks the active tool names, the script listing and the assistant’s top-level tool calls. We used the published package in an isolated installation with no third-party extensions.
- **pi-n Direct** ran the [8eefbb86 engine](https://github.com/zhexusun10/pi-n/tree/8eefbb86c4f42ba92c8d9e0d2a2f7dfe37823e46) over its native RPC interface. Its [Direct role](https://github.com/zhexusun10/pi-n/blob/8eefbb86c4f42ba92c8d9e0d2a2f7dfe37823e46/engine/global-extensions.ts#L322-L338) used the [default extensions](https://github.com/zhexusun10/pi-n/blob/8eefbb86c4f42ba92c8d9e0d2a2f7dfe37823e46/engine/contracts/bundled-extensions.json) with Pi 1.12.0. The OpenAI provider selects [Code Mode only](https://github.com/zhexusun10/pi-n/blob/8eefbb86c4f42ba92c8d9e0d2a2f7dfe37823e46/engine/codemode-discovery.ts#L82-L110) by default. **Web Search remained enabled** in addition to the tools available in stock Pi.
- **Codex CLI 0.180.0** ran from the official npm release, using local `exec --json`, an isolated Codex home, no user configuration and the workspace-write sandbox. The 12 Codex sessions contain 58 top-level tool calls, all to `exec`. The [per-session records](raw.jsonl) include the ordered `top_level_tools` list of types and names. We counted 70 model responses across those sessions. A completed model response counts once, including the final answer when there is no tool call.

We used ChatGPT sign-in with `gpt-6.3-astra` and `low` reasoning. The host ran macOS 27.3 on arm64, Node.js 25.4.0, Python 3.11.2 and Git 2.55.0. Each invocation received one prompt, a fresh Git repository and a separate home. Provider prompt caching stayed active. The original small-task comparison used clean Pi defaults. We retained the Direct and Codex sessions and reran only Pi with Code Mode only. The historical task ran all three harnesses afresh in three rounds. Within a round the three harnesses ran concurrently.

## Default Pi and the Direct settings

We keep the original four-tool Pi results as a separate reference for the three small tasks. Pi started with 1,167 input tokens on the read-only question and used 21,876 input tokens over all nine sessions. It made 43 model calls and used 91,796 total tokens. The same project with stock Code Mode only used 27,561 input tokens over 35 calls and 88,889 total tokens.

To see how the two extra tools affect the opening request, we varied their settings in Direct on the read task. Each row covers three trials with the same prompt.

| Direct setup | Mean (s) | Median first input | Session input | Cache reads | Output | Total | Calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Both enabled | 11.45 | 1,601 | 6,993 | 10,874 | 304 | 18,171 | 9 |
| Search only | 11.67 | 995 | 8,041 | 3,777 | 454 | 12,272 | 9 |
| Code Mode only, search disabled | 10.88 | 1,375 | 6,078 | 9,135 | 281 | 15,494 | 9 |
| Both disabled | 9.54 | 847 | 6,281 | 1,128 | 287 | 7,696 | 7 |

With search enabled, Code Mode added 606 tokens to the median opening request. With Code Mode enabled, search added 226. The two differences share a baseline. The result over a session also depends on the number of calls and what the model reads. With search on and Code Mode off across all three small tasks, Direct used 23,855 input tokens, 86,597 total tokens and 45 calls. Enabling Code Mode added 2,603 input tokens while saving 10 calls.

## Accounting and audit trail

The [runner](run.py#L127-L132) records each process duration with a monotonic clock, rounded to one millisecond. The [session CSV](sessions.csv) and [blind review CSV](history/scores-and-tokens.csv) pair each duration with its own session ID. We used the same accepted sessions for both time and tokens. The [exporter](export.py) counts each completed assistant response with usage once. It checks model, reasoning effort, distinct response IDs and token arithmetic. For Direct it checks the RPC session totals as well. Pi’s [provider adapter](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/ai/src/api/openai-responses-shared.ts#L676-L691) reports cache reads and writes separately. For Codex we subtract both fields from each response's inclusive input count when building the input column. We reconcile the per-response [token usage records](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/tests/suite/token_usage_rollout.rs#L86-L113) with the running thread total and CLI turn counters. Reasoning is already part of output.

The data contains 36 primary sessions, nine clean four-tool Pi sessions and 15 additional settings checks. We [archived a matched block](interrupted.jsonl) from the original three-task run after a WebSocket interruption with missing usage and repeated the entire block. The historical replay uses a corrected absolute Python source path in all nine scored runs. [Preparation and controls](history/README.md) describe how we isolated the merged tests and verified the task.

## Get the tested checkout

The engine ran at [`8eefbb86`](https://github.com/zhexusun10/pi-n/tree/8eefbb86c4f42ba92c8d9e0d2a2f7dfe37823e46). [`1bca3044`](https://github.com/zhexusun10/pi-n/tree/1bca30446b8dee64bf93713fdde605263c19eccb) added the benchmark. The checkout below has the same engine, dependencies and Pi submodule plus the corrected collector, fresh-run instructions and Codex tool records, including the measured session durations.

```sh
git clone --no-checkout https://github.com/zhexusun10/pi-n.git pi-n-astra
cd pi-n-astra
git switch --detach e997a85a517952101bb8583992301348df3d29ea
cd benchmark/astra-low-sessions
```

## Offline reproduction

Run these commands from `benchmark/astra-low-sessions`. The first three use Python alone to check the counters, blind scores and collector behavior. The last two use Node.js and Git to test the verifier and replay saved small-task work. Follow the [historical instructions](history/README.md) to replay the fourth task with its pinned source and dependencies.

```sh
python3 -B analyze.py --check sessions.csv
python3 -B history/blind/compare.py
python3 -B -m unittest test_collect.py test_codex_tools.py test_timing.py
node selftest.mjs
python3 -B replay.py --archive interrupted.jsonl
```

## Fresh measurements

Start in the benchmark directory from [the tested checkout](#get-the-tested-checkout). Use Node.js 22.19 or later and Python 3.11 or later. Use a disposable environment with fresh ChatGPT logins. The commands execute model-generated code and use model quota. Keep private events outside the checkout.

```sh
cd ../..
git submodule update --init --recursive
npm ci --ignore-scripts
npm run pi:setup
tools=$(mktemp -d)
logs=$(mktemp -d)
extra=$(mktemp -d)
npm install --prefix "$tools" --ignore-scripts --no-audit --no-fund \
  @openai/codex@0.180.0 @earendil-works/pi-coding-agent@1.12.0
cd benchmark/astra-low-sessions
```

### Run the small tasks

Keep the same shell for the remaining commands.

```sh
sh pi-only.sh --private "$extra" --pi "$tools/node_modules/.bin/pi"
```

To reconstruct all small-task arms, run the original comparison and diagnostics too. The default login files are `~/.pi-n/pi-agent/auth.json` and `~/.codex/auth.json`. Supply `--pi-auth` and `--codex-auth` to change the paths.

```sh
sh batch.sh --private "$logs" --pi "$tools/node_modules/.bin/pi" \
  --codex "$tools/node_modules/.bin/codex"
sh diagnostics.sh --private "$logs" --pi "$tools/node_modules/.bin/pi" \
  --codex "$tools/node_modules/.bin/codex"
python3 -B export.py "$logs" "$logs/small.jsonl" --pi-only "$extra" --work "$logs/work.jsonl"
python3 -B analyze.py "$logs/small.jsonl"
```

Then follow [the pytest instructions](history/README.md#reproduce) in this shell. Pass `--previous "$logs/small.jsonl"` for the full comparison, or omit it to export just the new pytest results. The exporter supports whole-block replacements after a WebSocket interruption. Rerun the affected three cells with `run.py --first N --last M` in a new directory. Supply this directory to `export.py` with `--replacement` and specify the original records file with `--archive`.
