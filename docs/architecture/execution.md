# Execution, transcript and session contracts

These are three independent Piⁿ v1 contracts. They are not three versions of Pi, nor a second engine implementation.

| Contract | Owner | Authority |
| --- | --- | --- |
| Execution Contract | [Rust commands and decisions](../../backend/src/execution_contract.rs), [host admission](../../engine/execution-host.ts) | Inputs, admissible control operations, job outcomes, file observation requests |
| Transcript Format | [Record vocabulary and accounting](../../backend/src/transcript.rs) | What is published, displayed and charged, including the JSONL inside HTTP pages |
| Session Metadata | [Header and receipt policy](../../backend/src/session_metadata.rs) | Ownership, inheritance and private evidence attached to a native session |

## Review and admission

Run `npm run api:generate` to produce candidate [bindings](../../engine/contracts/execution.generated.ts). Review the descriptors and behavior, including both sides of the SDK fixture. Explicitly approve the three fingerprints in [execution-contract.lock](../../execution-contract.lock). The generator does not approve them. The browser API descriptor includes the transcript declaration because page contents and streamed Planner records cross that boundary. Review [api-contract.lock](../../api-contract.lock) separately if the public binding changed. Run `npm run api:check` before release.

The Rust host supplies the exact joint identity in `PI_N_EXECUTION_CONTRACT` before starting a managed worker. Preparation, Home promotion and source binding must agree. A role name alone is not mailbox authorization. Binding is a compatibility check, not authentication, permission or a replacement for live owner checks. Standalone CLI, native RPC, ACP and A2A are not Rust mailbox clients.

Only one current contract is accepted. Product version, the three format majors, the exact build fingerprints, database schema and upstream SDK release are different concepts. An unsupported database or session must fail admission without repair, migration, fallback or destruction. A change to stored semantics requires an explicit format decision; a fingerprint alone cannot prove runtime behavior.

## Execution Contract v1

Rust owns the Run, attempt, workspace, session and process registration. Planner attempts are not session IDs. A resident process can serve multiple attempts; a queued operation reserves the exact registration. The host chooses process lifetime, start/continue policy, tool selection and evidence sampling. The adapter alone maps these to Pi flags, session services, the RPC pipe and SDK callbacks.

- `ExecutionInput` selects ordinary text, an identified feedback opening or a continuation. The private mailbox encodes text, queue, send, withdraw, feedback, continue, refresh and promote. Ordinary text is opaque, including reserved prefixes and slash commands explicitly marked literal. Reject extra, missing, duplicate, malformed and unsupported control fields. Promotion separately validates its application binding.
- Continuation is single-use, requires a retained Node or Planner session and carries no new user message or images. The adapter triggers a hidden, empty custom turn and acknowledges the actual start. Feedback is a one-shot Node opening bound to the execution. Neither operation is inferred from content.
- Pi owns queue order and dispatch. The Rust delivery reducer owns transitions. An RPC response establishes disposition, not consumption. Only an identified user start can prove consumption. Planner requires matching event and session IDs. Execution receipts never acquire Planner identity.
- Tool execution, result processing and committed verdict are distinct. Do not reinterpret a verdict from stdout, exit codes or an edited body. The job terminal table includes rejection after successful execution and stop during review. Require the registered job ID, tool call ID and tool name before settling. A notification is not a terminal. Cold recovery uses the same admissibility table; a contradictory record cannot provide a successful body.
- A file observation is begin, finish or discard. The extension UI confirm channel is just an awaitable transport. Rust observes the workspace, owns snapshots and attaches evidence. A deferred call can be closed only by its job owner. An observed addition is not proof that a particular write created it.

## Transcript Format v1

The storage owner pins the format in the singleton SQLite `transcript_format` row for its execution blocks and associated Planner logs. There is no header line per page or per chunk. This preserves original UTF-8 byte cursors, including partial records, CRLF, image rows and ranges. JSONL is interleaved with diagnostic lines; the final response suffix is prose, not a source of receipts. Summary, cards and hydrated ranges are views of the same bytes. Code Mode output offsets within rendered text are UTF-16 offsets, not log byte cursors.

[Pi ingress](../../backend/src/engine/pi_adapter.rs) runs after process and control decisions, before the display buffer. Only selected record types can cross this boundary. The wire spelling of selected tags is intentionally shared with the SDK; the *meaning* and projections are owned by Piⁿ. A new upstream type does not become a stored record. Process, workspace and branch records have their own writers. Never turn a control reply, an extension store write, a raw cursor supplied by a tool or an unknown event into an authoritative transcript fact.

Both Planner and Execution fold the same accounting facts. Assistant usage belongs to the final message, never a delta. A tool subtotal belongs to its message or an explicit charge entry. Inherited rows are history, not another charge. Cache refreshes use their own session and entry ledger. Context size is a snapshot, not cumulative usage. Body replacements and hydration cannot change a committed tool verdict.

## Session Metadata v1

The native Pi JSONL remains the only writable conversation tree. Its native header version is separately pinned by the read-only adapter. `piNFormat` is the Piⁿ metadata version; `piNRunId` binds managed Run histories. A parent requires `piNInheritedEntries`, an exact nonnegative safe integer. Validate the opened header, expected owner, workspace and selected branch before writing. Do not open a writable manager to inspect a file.

`piNPlannerSteerId` and `piNFeedbackId` identify different kinds of committed user turn. Keep them out of provider input. The latter is private, including on a fork. Recovery pins the original execution, session, writer and append cursor before launch. Only the first new user record with the matching structured feedback identity is a receipt. Equal text, embedded markup and inherited rows prove nothing. Missing or ambiguous evidence after activity must not trigger a resend.

`piNToolIds` binds display aliases without changing provider dispatch IDs. Hidden job entries use the original call ID, live display events the alias. A fork remaps only identities, never arbitrary user content. The terminal entry and the acknowledgement of its notification are deliberately separate.

## Focused verification

- `cargo test --manifest-path backend/Cargo.toml --features fixture --lib -- engine::tool_outcome_contract:: engine::pi_adapter:: unsupported_transcript_format feedback_delivery_`
- `node scripts/node-ts.mjs --test --test-name-pattern="execution v1|feedback delivery identity" scripts/pi-compat.test.ts scripts/continuation-context.test.ts`
- `node --test --test-name-pattern="execution binding mismatch|prepared queue identities|manual continuation preserves" scripts/prepared-host.test.mjs scripts/pi-process-contract.test.mjs`
