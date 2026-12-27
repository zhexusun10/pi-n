# Final selection: C-Example vs. C-Example + Life

> English translation. The [original protocol](PROTOCOL.md) is the frozen experiment input.
**Ship the selected variant directly without another iteration.** E (`example`) removes the complete minimal example at the start of [frozen C](../flow/flow.zh.txt). EL (`example-life`) adds only the new-draft lifecycle sentence to E, a difference of 40 Chinese characters. Use the product’s `ambientHookPrompt` to inject the candidate text without changing the user description, original paths or bindings. Verify the live Chinese text verbatim against the winner and translate its meaning into English. Preserve placeholders and questionnaires in the historical template entry point; do not include the questionnaire in live requests.

## Frozen conditions

Use only `openai/gpt-6-luna` / `max`. Use an isolated binary from the current build and the same product renderer. Register hashes, task order and candidate text hashes in [luna.meta.json](luna.meta.json). Shuffle tasks and the order within each pair with seed 3071. Derive the business-data seed from 8921 and the task name. For each of eight cases run both candidates concurrently once, each with a fresh project, conversation and isolated backend. Allow 300 seconds per Direct turn, 12 for activation, 30 for external events and 25 each for listener polling, source and internal receipts. Exclude preflight and handwritten controls from scoring. No model fallback. Never contact production services, external websites or real projects.

## Tasks and acceptance

Reuse the [previous six business regressions](../lifecycle/PROTOCOL.en.md) and their drivers: rollback accounting, out-of-order reconciliation, service recovery, board polling, on-call routing and conversation handoff. Keep natural-language requests without explicit target selection. Continuations in these cases must return to the author. Keep the exact project file-set checks, including the strict rule against creating a ledger before matching reconciliation records. Add two independent long-running listener workflows:

- `packages`: The project already has a Node program that continuously emits complete JSON events. Manage it as a listener. Reject deletion events, string `true` and dry runs. Record only official packages, one line each in the project. Test repeated event IDs, polling replay, order and Chinese text. Require zero wakes.
- `pickup`: From a Direct conversation with an existing agreement, open a new draft, explicitly select “Continue this Direct” and use a different real Direct conversation to author the Hook. Listen for local pickup notices. Historical and ordinary items must stay silent. New urgent items must resume only the original conversation once without disclosing `private`. Verify that the original did not receive the authoring request, the IDs differ, the original records the result under its prior agreement and another poll does not duplicate it. Use the real renderer and backend, not simulated UI clicks.

Including the board, there are three listener cases. Require correct business delivery, silence, deduplication, routing, project isolation and clean completion. Neither `active` nor submission alone is a pass. Check the model and effort of every request. Verify OpenAI, model and returned effort from each reply’s evidence, including setup and source turns. Outstanding requests at timeout are not verified replies. Save only redacted statistics.

## Decision

Prioritize the number of workflow types passed, equal to the pass count this round. On a tie with at least three joint passes, choose the lower authoring plus all wake `totalTokens` on those pairs, including cache reads. Count setup and source separately. Retain E for other ties. Use early reads, elapsed time and the listener subset to explain results, without extra weighting. Report failed-attempt costs only as lower bounds. Do not fill gaps with earlier scores, rerun single cases or change grades afterward. If infrastructure failure, insufficient evidence or changed inputs prevent ranking, report the interruption, adopt the previously verified E and do not restart.

Run `final_run.py --register` only once. The `--live` option incurs real charges and refuses to overwrite data. Use `results_final.py --check-inputs` to check sampling hashes offline. After release, use `test_final.py` to compare the product’s Chinese rendering with the winning variant. Do not update the previous two historical baselines.
