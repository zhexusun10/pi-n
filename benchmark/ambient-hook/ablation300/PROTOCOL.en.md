# Single-factor ablations of C: Luna Max, 300 seconds per Direct turn

> English translation. The [original protocol](PROTOCOL.md) is the frozen experiment input.
Use only `openai/gpt-6-luna` / `max`. Verify each setup, authoring, source, new conversation and continuation turn. Keep the previous sidecar binary, six business checks and natural-language renderer fixed. Apply changes only inside this experiment. Raise the Direct wait limit from 240 to 300 seconds, including setup, authoring, source and wake turns. Keep the limits for activation, event delivery, internal source receipt and listening at 12/30/25/25 seconds. Do not change product script deadlines. Report authoring turns that finish after 240 seconds and how many pass, without treating them as a randomized deadline comparison.

## Conditions and order

Run one new shared [C](../flow/flow.zh.txt) control, then the six groups below in order. Start each from original C; never accumulate changes. Repeat all [six previous business cases](../lifecycle/PROTOCOL.en.md): sandbox recovery, on-call routing, handoff logging, out-of-order reconciliation, board updates and rollback impact. Shuffle scenarios with seed 3071 and use that order in all groups. Keep the business-data seed derived from 8921 and the task name. Run two batches per group with three cases in parallel per batch, isolating projects and sidecars. One trial per case and variant gives 42 formal authoring attempts. Fixed order can introduce service-load or time effects, and the shared baseline means the six comparisons are not independent. Exclude earlier 240-second data.

| Group | Only change from C | Observation |
| --- | --- | --- |
| index | Keep the reference directory path but omit the names and functions of the three documents. | Reference-related calls and delivery |
| stop | Instruct the agent to stop using tools and report briefly as soon as acceptance requirements are met. | Tool calls after reading active status and whether authoring ends |
| example | Remove the complete minimal JSON example at the start. Keep field explanations and other examples. | Direct messages, script choice and activation |
| roles | Remove the opening sentence assigning responsibilities to programs and agents. Keep the request and protocol. | Local-only tasks, conditional wakes and extra wakes |
| inline | Keep the index and inline the common `events.md` text without the draft-specific path appendix. | Event and listener reference use, log and board delivery, and context cost |
| life | Add only the 40-character new-draft lifecycle note from [C+ in the previous round](../lifecycle/experiment.py). | Premature reads of definitions, acceptance files and connection files; match missing-file errors by call ID |

See [factors.py](factors.py) for exact changes. They apply only to the guide, not the request. Do not score preflight. Retain only de-identified counts, stages and error categories. An active status observed through `read` means the tool result contained it, not that the model confirmed the correct target. Exclude shell reads from this measure. Use the first filesystem observation of the receipt to aid interpretation. Activation is not business completion.

## Acceptance

Reuse the [lifecycle black-box checks](../lifecycle/scenarios.py) and credential checks. Compare each variant separately with this round’s C by number of task types passed. If tied with at least three joint passes, choose the lower combined authoring and wake `totalTokens` on those pairs. Otherwise retain C. Count setup and source separately. Treat visible usage on failures as a lower bound. Do not compare absolute costs across different sets of joint passes or automatically combine winning changes in the product.

The [registration manifest](luna.meta.json) fixes inputs, order, model and deadlines in advance. Check provider, model and effort for each request. Verify every reply against session and API evidence. Keep wait timeouts as failures and never count outstanding requests as verified replies. On infrastructure failure or missing evidence, stop and quarantine the entire group. Do not rerun individual cases. After service recovery, restart the whole group at most once from the same snapshot, keeping interrupted data. Exclude the group from ranking if another anomaly occurs. An invalid C prevents any control-based decision. Never overwrite or splice archives.

Run `trials.py --register` only in a new directory. Use `trials.py --live <group>` with a real account and a separate `AMBIENT_BENCH_BINARY`, one group at a time in the specified order. Run `score.py` offline. Adding `--check-inputs` also requires the current working tree to match the manifest.
