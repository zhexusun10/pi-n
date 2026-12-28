# Execution, transcript and session contracts

These three Piⁿ contracts are under active development. Each currently uses format number 1. Review changes independently and keep the participants in each build in sync. The numbers identify the current formats and carry no compatibility guarantee for future builds.

| Contract | Owner | Authority |
| --- | --- | --- |
| Execution Contract | [Rust commands and decisions](../../backend/src/execution_contract.rs), [host admission](../../engine/execution-host.ts) | Inputs, admissible control operations, job outcomes, file observation requests |
| Transcript Format | [Record vocabulary and accounting](../../backend/src/transcript.rs) | What is published, displayed and charged, including the JSONL inside HTTP pages |
| Session Metadata | [Header and receipt policy](../../backend/src/session_metadata.rs) | Ownership, inheritance and private evidence attached to a native session |

## Review and admission

Run `npm run api:generate` to produce candidate [bindings](../../engine/contracts/execution.generated.ts). Review the descriptors and behavior, including both sides of the SDK fixture. Explicitly approve the three fingerprints in [execution-contract.lock](../../execution-contract.lock). The generator does not approve them. The browser API descriptor includes the transcript declaration because page contents and streamed Planner records cross that boundary. Review [api-contract.lock](../../api-contract.lock) separately if the public binding changed. Run `npm run api:check` before release.

The Rust host supplies the exact joint identity in `PI_N_EXECUTION_CONTRACT` before starting a managed worker. Preparation, Home promotion and source binding must agree. A role name alone is not mailbox authorization. Binding is a compatibility check, not authentication, permission or a replacement for live owner checks. Standalone CLI, native RPC, ACP and A2A are not Rust mailbox clients.

Only one current contract is accepted. Product version, the three format majors, the exact build fingerprints, database schema and upstream SDK release are different concepts. An unsupported database or session must fail admission without repair, migration, fallback or destruction. A change to stored semantics requires an explicit format decision; a fingerprint alone cannot prove runtime behavior.

## Execution contract

Rust owns the Run, attempt, workspace, session and process registration. A resident process can serve multiple attempts. A queued operation reserves the exact registration. The [request binding](../../backend/src/engine/request.rs) carries the Run, execution, agent kind and Planner resources independently of the worker environment. The host passes the Planner attempt separately from the session. Only the [launch adapter](../../backend/src/engine/launch/command.rs) translates the request into Pi arguments and worker environment variables.

- `ExecutionInput` distinguishes ordinary text, contextual Planner input, automatic review, identified feedback and continuation. Ordinary text is opaque, including reserved prefixes and slash commands explicitly marked literal. Reject extra, missing, duplicate, malformed and unsupported control fields. Promotion separately validates its application binding.
- Rust decides whether a turn consumes the Run's one-time rework guidance. `plannerRework` carries user text, literal-slash intent, and a separate note. Its request ID is null for an opening or the queue UUID for a live submission. Only the user's text participates in command recognition. `plannerReview` is an entirely host-authored opening. Neither kind can be selected by quoting the prompt.
- Extensions use Pi's native command and context hooks. Their hidden prompts stay with the extension. A command or input hook can delegate to another prompt in the same session. Only the first prompt Pi actually starts in that call chain can claim the Planner guidance. A delivery preference alone does not prove queuing. Already submitted prompts can finish preflight after the command returns, including during settlement. Later callbacks cannot claim the guidance. No queue identity transfers. A native command can finish with `handled`. The bundled Goal integration additionally waits for actual model admission.
- Continuation is single-use, requires a retained Node or Planner session and carries no new user message or images. The adapter triggers a hidden, empty custom turn and acknowledges the actual start. Feedback is a one-shot Node opening bound to the execution. Neither operation is inferred from content.
- Pi owns queue order and dispatch. The Rust delivery reducer owns transitions. Successful prompt replies require an ID and a disposition of `queued`, `started` or `handled`. Only an identified user start can prove consumption. Planner requires matching event and session IDs. Execution receipts never acquire Planner identity.
- Tool execution, result processing and committed verdict are distinct. A tool completion requires a call ID and a boolean verdict. Never infer a verdict from stdout, exit codes or an edited body. For each job the first valid terminal in log order matching the registered job ID, tool call ID and tool name wins. This also applies when several terminals precede the launch receipt. A later notification only acknowledges delivery.
- A file observation is begin, finish or discard. The extension UI confirm channel is just an awaitable transport. Rust observes the workspace, owns snapshots and attaches evidence. A deferred call can be closed only by its job owner. An observed addition is not proof that a particular write created it.

### Home first input

The browser opening ticket never authorizes a worker RPC. Rust verifies the ticket and exact input against the selected host's single inbox, then sends the following private mailbox controls on that host:

1. Before Run admission, send `reserveInput { reservationId, opening }` with a fresh UUID. Use `opening: true` only for the suspended Pi call. An ordinary claim cannot overtake input preparation, even if Pi still reports idle. Neither kind starts inference.
2. On rejected admission, send `rollbackInput { reservationId }`. A suspended call stays available without rerunning its handler. For plain input the earliest waiting callback becomes eligible to prepare. A rolled-back ID cannot be reused.
3. Only after durable admission, send `promoteInput { reservationId, binding }`. The claim becomes irreversible before applying the binding. Promotion does not open the input gate: send the first ordinary prompt, or for a suspended call use the same `residentOpening { accept: true, turnId }` envelope as a parked host. Do not submit its display text or images. The original Pi start releases waiting callers to native delivery. Saved-session `promote` cannot promote a Home.

Keep the parked host's output forwarding enabled while awaiting each control. Only a correlated successful prompt reply with disposition `handled` confirms it. On a lost reserve or rollback reply, repeat only that control with the same ID and arguments on the same host. Do not reuse the host for other work without confirmation. Never retry an uncertain promotion or infer input delivery from its acknowledgement; retire the host and report the failure to the admitted Run.

### Resident Direct processes

The [resident pool](../../backend/src/engine/lingering.rs) has a soft capacity target, not an idle deadline. A settlement hint can veto reclamation but cannot authorize it. Pressure and `release_resident_processes` with `scope: "agents"` use the same eligibility check. Outside the pool lock, hold the session setup gate and the exact parked worker. Check for pending input, interactive UI and other process-tree members. Ask the same Pi host to `checkEviction` and require a correlated `handled` reply. Recheck local evidence and parking identity before removal. Missing or ambiguous evidence keeps the worker. This probe never starts inference.

[Idle reads](../../backend/src/engine/idle.rs) route probe and Home catalog responses by ID on the existing stdout observer, even while output is parked. A catalog waiter holds neither the Home nor its lock. Verify the original binding and open phase again before publishing its reply. Late replies cannot satisfy a new query or enter the turn transcript.

When a source agent exits or must rotate, surviving descendants move to the Run's service pool with their output pipes still draining. That handoff cannot preserve a listener inside a process that actually exits. Full release, explicit deletion and backend shutdown can terminate the entire boundary.

## Transcript format

The storage owner records the format in the singleton SQLite `transcript_format` row for its execution blocks and associated Planner logs. There is no header line per page or per chunk. This preserves original UTF-8 byte cursors, including partial records, CRLF, image rows and ranges. JSONL is interleaved with diagnostic lines. The final response marker ends the execution's structured records. Readers still count and display the suffix bytes, but they cannot supply receipts, usage, tools or file diffs. Summary, cards and hydrated ranges are views of the same bytes. Code Mode output offsets within rendered text use UTF-16 units.

[Pi ingress](../../backend/src/engine/pi_adapter.rs) validates prompt and tool evidence before RPC waiters and workspace observers act. After control handling it translates live SDK events for the display buffer. The [transcript projection](../../backend/src/transcript/projection.rs) selects fields for each streaming update, content block, usage entry and tool result. The browser uses the generated update tags and preview limits. Keep user text and tool arguments opaque. New provider metadata, cumulative message snapshots and partial argument fragments stay out of the display log.

The [fork writer](../../backend/src/session_branch/conversation.rs) checks tool call IDs and boolean verdicts on the selected prefix before creating a destination. A missing verdict after the checkpoint cannot invalidate that earlier prefix. It writes native entries before projecting a separate display copy and resolves aliases and background receipts against the native identities.

Both paths use the [Code Mode summary](../../backend/src/transcript/calls.rs) for direct calls, model slots and failures. The browser reads `piNCalls` from the transcript. A fork also keeps bounded nested receipts because it lacks the live child events. A display summary supplied by an extension cannot replace the one produced by the host.

Both Planner and Execution fold the same accounting facts. Assistant usage belongs to the final message, never a delta. A tool subtotal belongs to its message or an explicit charge entry. Inherited rows are history, not another charge. Cache refreshes use their own session and entry ledger. Context size is a snapshot, not cumulative usage. Body replacements and hydration cannot change a committed tool verdict.

## Session metadata

The host binds `piNPlannerContext` to the native user entry at delivery. A `rework` entry stores its note separately. For each model request the adapter expands an actual Goal first, then adds the saved note to a copy and removes the private metadata. The session, queue label, transcript and history editor retain the user's words. A `review` entry stays in model history and is excluded from display and edit selection, including after a fork. Without context metadata, a user entry is ordinary text regardless of language, punctuation or line breaks. The note itself has no protocol meaning.

The native Pi JSONL remains the only writable conversation tree. Its native header version is separately pinned by the read-only adapter. `piNFormat` is the Piⁿ metadata version; `piNRunId` binds managed Run histories. A parent requires `piNInheritedEntries`, an exact nonnegative safe integer. Validate the opened header, expected owner, workspace and selected branch before writing. Do not open a writable manager to inspect a file.

`piNPlannerSteerId` and `piNFeedbackId` identify different kinds of committed user turn. Keep them out of provider input. The latter is private, including on a fork. Recovery pins the original execution, session, writer and append cursor before launch. Only the first new user record with the matching structured feedback identity is a receipt. Equal text, embedded markup and inherited rows prove nothing. Missing or ambiguous evidence after activity must not trigger a resend.

`piNToolIds` binds display aliases without changing provider dispatch IDs. Hidden job entries use the original call ID, live display events the alias. A fork remaps only identities, never arbitrary user content. The terminal entry and the acknowledgement of its notification are deliberately separate.

## Focused verification

- `cargo test --manifest-path backend/Cargo.toml --features fixture --lib -- engine::tool_outcome_contract:: engine::pi_adapter:: engine::tool_output:: fork_projects_native_tool_metadata typed_launch_binding job_history_matches terminal_prose_is_not runtime_pipeline_log_bounds unsupported_transcript_format feedback_delivery_`
- `node scripts/node-ts.mjs --test --test-name-pattern="execution v1|feedback delivery identity" scripts/pi-compat.test.ts scripts/continuation-context.test.ts`
- `node --test --test-name-pattern="execution binding mismatch|prepared queue identities|manual continuation preserves" scripts/prepared-host.test.mjs scripts/pi-process-contract.test.mjs`
