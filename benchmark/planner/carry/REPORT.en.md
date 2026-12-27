# Why integration tasks should spell out the final behavior

This round tested two independent additions to [BASE_G](prompts/BASE_G.md). [ALONE](prompts/ALONE.md) reminds the Planner that workers see only their own tasks and workspace files. [CARRY](prompts/CARRY.md) asks integration and acceptance tasks to specify the final behavior and how to resolve conflicts. Both met the [preregistered criteria](protocol.en.md). We chose CARRY for this round. The [current baseline](../baseline.md) retains that requirement in a rewritten rule 7.

| Six cases, each planned twice | BASE_G | ALONE | CARRY |
| --- | ---: | ---: | ---: |
| Graphs passing both reviews | 12/12 | 12/12 | 12/12 |
| Votes passing all four terminal-task criteria | 7/24 | 18/24 | 24/24 |
| Correct answers supported by quotes from terminal tasks alone | 28/48 | 32/48 | 38/48 |

**Use concrete conflicts to distinguish variants in future cases.** When a project already has pinned conversations, does a new conversation appear before or after them? In the [score records](score-lock.json), `pin-2` lists only the states to check. The task in `pin-3` says that the new conversation must appear after all pinned items. Across four votes per variant in two rounds, BASE_G, ALONE and CARRY earned 0, 2 and 4 votes respectively. Workspace files can also carry requirements. This measure covers only what the task text provides.

GPT-6.2 Astra High handled planning and scoring. We evaluated plans only and did not execute nodes. [Six original cases](fixtures/goals.json) · [Criteria](fixtures/gates.json) · [Behavioral questions](fixtures/checks.json) · [Offline reproduction](../../README.en.md#compile-planner)
