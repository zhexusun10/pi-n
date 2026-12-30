# Runtime architecture

Piⁿ runs locally. The desktop shell and HTTP backend are separate processes.
They share locks, codecs and PTY primitives through `crates/host`, adapting
terminal events to Tauri and HTTP respectively. Neither application imports
the other's private source.

A **Run** has a durable history and, while live, a **service** that owns
its state. Within a Run, `planningId` identifies a Planner attempt and
`executionId` identifies an execution. A Pi session or process can span
attempts. Neither a session ID nor a PID alone identifies the current writer.

For wire fields and change procedures, see the [local API](api.md),
[execution, transcript and session contracts](execution.md) and
[Pi extension commands](extension-commands.md). Short Rust paths start at
`backend/src/`. Short browser paths start at `src/services/`.

[Controls](#control-targets) · [Lost replies](#receipts-and-lost-replies) ·
[Snapshots](#snapshot-protocol) · [Input and history](#conversation-input-and-history) ·
[Pi tools](#pi-tool-execution) · [Storage](#database-admission) ·
[Scheduling](#dependency-dispatch-and-publication) ·
[Locks](#concurrency-and-deletion) · [Checks](#focused-checks)

## Ownership and data flow

```text
Workbench action → typed request → command registry → live Run owner
                                                        ↓
                                              SQLite event commit
                                                        ↓
History reader → replay ───────────────────────→ Run projection
                                                        ↓
RunSnapshotStore ← validated full or delta ← snapshot read ← poll or SSE hint
```

A command can return the updated projection directly. A runtime SSE hint
only asks the client to read again; it does not acknowledge a write.
Constructing a Runtime or reading history only replays recorded work.
A query and a rejected command leave the journal and its cursor intact.
The owner calls `recover_on_startup` explicitly after taking over the
selected Run. A successful `load_run` also requests recovery. Neither path
signals a stored PID or infers a user stop from a missing terminal event.

For a cold worker the workbench can preview recovery from a private copy.
The preview keeps the durable cursor. A valid `resume` or `resume_node`
rechecks the Run, observed version, writer, delivery evidence and target.
The interruption events, resume intent and command receipt commit together.
A failed insert leaves the previous execution and cursor intact. Resolving
a publication or installation still requires explicit takeover.

| Boundary | Responsibility |
| --- | --- |
| `server/commands.rs`, `server/commands/contract.rs` | Resolve each callable command and operation once for dispatch, receipt compaction, inventory and generated bindings. A result may prove the registered projection, not choose another. |
| `model/` | Reduce committed events using graph and data contracts. The model reuses types from `compiler/ir.rs`; compilation does not depend on replay. |
| `scheduler.rs`, `scheduler/` | Decide readiness, ranking and publication demand from a projection and supplied facts. No Git, clock, session or store access. |
| `runtime/` | Coordinate admission, source binding, execution, recovery, projection caches and deletion. Check current physical resources before acting. |
| `store/` | Commit events and execution log blocks, maintain indexes and checkpoints, and read consistent histories. |
| `engine/`, `workspace/`, `graph_merge/` | Bind workers, prepare checkouts and publish files. Execution and publication do not select the next scheduled work. |

The model, runtime, store and engine do not depend on the HTTP server.
Browser services do not depend on views, feature controllers or React hooks.
`src/app/` assembles subscriptions; feature actions receive typed operations.
Browser code shares only dependency-free records and projections from
`engine/contracts/` with the Pi host.

### Replay and admission

The reducer applies a transition from [the lifecycle](../../backend/src/model/lifecycle.rs)
to update the phase, entry, pause and Stop state together. The durable
`RunEntry` determines both the public route and execution authority.
An empty Run cannot dispatch. Only `DirectOpened` creates a Direct entry.
A Compile entry needs approval even when its only node is named `task`.
Background review keeps the active graph's authority until a review
decision changes it.

[The event catalog](../../backend/src/model/events.rs) assigns each event
a lifecycle family and one name for both JSON and the SQLite index.
[Journal indexes](../../backend/src/model/indexes.rs) hold derived input
positions, review history, turn summaries and metric ownership. Feedback
claims and published results have separate state. The V1 checkpoint keeps
its existing field names and reconstructs indexes from the retained journal.

[Strategy selection](../../backend/src/scheduler.rs) checks execution
eligibility before choosing a scheduler. Direct owns one source task
and reads its instruction from the opening and committed edits. The
workbench and checkpoint serializers project the `task` card and single
batch. A Direct Runtime has no compiled plan or populated DAG. Only the
Compile strategy builds dependency indexes, ranks workers, reconciles
feedback and requests publication. Both strategies share the writer,
session binding and atomic input admission.

[Direct admission](../../backend/src/server/direct.rs) reserves the Home
identity or a single standalone destination. The first transaction stores
the complete opening, images, attachment ownership, applicable Hook outbox,
selection and operation receipt. After commit, the Runtime takes the original
launch binding and hands off to the shared driver under the Run lock.
An explicit rollback can release a reservation. An uncertain commit isolates
it until the original receipt and journal can establish ownership.

Direct saves only the project and the Node Agent model selection in
`DirectConfig`. Neither an old browser's graph preferences nor new saved
settings affect Direct admission. When a user explicitly branches into
Compile, the destination acquires its own current graph settings and
Planner model. The selected source project and worker profile stay with
the branch. Each worker receives an `ExecutionConfig` limited to launch
inputs. A graph job carries its workspace decision separately. The Direct
worker has no isolation decision, feedback flag or Planner selection.

A second transaction binds the logical input and records `Started` only
after the scheduler rechecks pause, Stop and capacity.
A Stop between these commits preserves the input without starting Pi.
Only the original writer's delivery evidence proves input consumption.
A Direct fork imports the verified prefix through `DirectOpened` with
origin `imported` and settles silently before any new input.

`model/review/history.rs` indexes claims, attempts, answers, failures and
edits by event position. Checkpoint restore rebuilds those positions and
per-turn history. Late worker events do not take over a newer pause or review.

Replay describes what was recorded. Running locally requires additional checks:

- `environment_contract.rs` describes configuration and execution evidence.
  `runtime::validate_run_settings` checks model selection and host suitability.
  At use, adapters verify bindings, leases and the recorded snapshot against
  its own launch. A newly discovered launch belongs with newly captured bytes.
- `attachment_mentions.rs` recognizes quoted and bare references.
  `attachment_inputs.rs` checks the actual root, Run, path components and file
  before access. Parsing a mention grants no file access.
- `model/failure.rs` treats a missing failure cause as unknown. The Pi
  adapter can classify some authentication or transport diagnostics. Provider
  prose alone does not establish user cancellation, a workspace conflict or
  session failure. Detect a blank-session fallback from the CLI warning
  for the bound ID. Failed resume cleanup touches only new, complete,
  empty session files.

### Mode data and graph edits

`Snapshot` carries the common journal, executions, conversation and accounting
facts. [RunData](../../backend/src/model/mode.rs) holds a single payload for
the current entry. Direct owns the source profile. Compile owns the draft,
immutable compiled topology, review, feedback, Merger attempts and publication
evidence. The V1 decoder selects the configuration schema by `RunEntry` and
validates the task projection before accepting a Direct checkpoint.

[NodePhase, NodeTurn and RecoveryState](../../backend/src/model/node_state.rs)
separate writer progress, intent and recovery. The V1 adapter checks the
persisted combinations when reconstructing a turn. [Actor](../../backend/src/model/actor.rs)
records ownership independently of card text. A publication Merger and a
task called `merger` can coexist in the same Run.

The Planner RPC and the file tool both call the
[Rust graph editor](../../backend/src/compiler/edit.rs). The file adapter
passes one observed graph, protection set and edit batch to `--edit-graph`.
It prepares the report before replacing the file atomically. The Runtime
projects the accepted graph under the same edit gate. The RPC persists the
same candidate before acknowledging the edit. The browser uses the
projection cursor to reject stale previews and keeps the previous graph
while it waits for an accepted candidate.

### Workbench ownership

[The conversation workbench](../../src/features/conversation/useConversationWorkbench.ts)
owns the selected session, Home mode, opening claims and provisional route.
A durable observation takes precedence over that hint. Conversation actions
control Stop and node recovery. The Planner owns planning attempts, graph
revision and approval. A Direct resume rechecks the current action even
when the journal cursor has stayed the same since the last render.

### Run commands

1. `server/controls/command.rs` binds the service and optional HTTP receipt.
   Check readiness before waiting and again under the Run lock. Verify the
   owner and the version relevant to the action. Creation needs an empty service.
2. Stage related events together, including execution IDs captured for Stop.
   When `RunCommand` supplies an HTTP receipt, `store/append.rs` commits
   the event batch, any selection change and compact success receipt
   together. A fork's receipt belongs to the child Run.
3. Update the live projection after commit. Reserve the driver while still
   holding the projection lock so a reload cannot mistake queued work for
   an interruption. Signal the captured workers, not whichever workers are
   current when the signal goes out.

SQLite cannot commit a process action, Pi queue change or Git installation.
For HTTP controls that must act externally first, the server records
intent before the effect. A saved decision, attempted signal, observed exit and
settled turn are different facts. Recovery uses evidence from the relevant owner:
[receipts](#receipts-and-lost-replies), [queue records](#queue-actions-and-stop)
or the [publication journal](#dependency-dispatch-and-publication).

## Activity is not a permission

`Snapshot::activity_facts` drives observation. `capabilities.rs` projects
actions and denial reasons. `model/decisions.rs` defines which intervening
events replace a decision. The server checks eligibility separately,
including live services and physical workspace overlap.

`snapshot_view/workbench.rs` projects the workbench's public display and
input policy from the same observation. A graph label can differ from the
Run phase; a pending-work cue is not a writer. Planner-only statuses such
as `awaiting_integration` stay private. The browser applies the projection
to the selected attempt and overlays local sends, drafts and animations.
It does not reconstruct scheduling readiness or authorize a command from
a label. Sidebar summaries use the same `turn_live` decision as snapshots.

| Observation | Consequence |
| --- | --- |
| Planner active on a completed, paused or unapproved graph | Keep watching the Run without changing the graph phase for display. |
| Task or Merger still writing in `followup` or `completed` | Keep watching and block removal. |
| Paused, dirty node without a writer | Polling can be idle while a pending invalidation still protects the topology. |
| Published result launching or running | Its workspace ownership blocks a Planner revision. |

### Control targets

Capture the Run and target before repository checks, uploads or image
conversion. `server/controls/transition.rs` checks the observed decision
under the Run lock. Invalid fields are request errors; a valid but replaced
target conflicts without changing the Run. Unrelated progress need not
invalidate a targeted action.

| Action | What the request identifies |
| --- | --- |
| Save an existing graph, approve or reject | `runId` and `draftSequence` from the observed `approvalSequence`. For a new `save_graph`, omit both. An edit or Stop can replace a proposal; a rename does not. |
| Resume, resume a node, resolve, resume after intervention or retry publication | `runId`, the observed event cursor as `recoverySequence` and the node where applicable. |
| Edit a conversation or unstarted task | `runId` and the original `branchSequence`. An objective edit cannot turn into a history cut when the task starts. |
| Pause | `runId`. Pause targets topology workers, not the Planner or independent Mergers. |
| Stop | The [specific target](#queue-actions-and-stop) observed by the caller. A graph-wide Stop has no attempt selector. |

Explicit Continue targets the observed failed or interrupted work.
Automatic resume after an intervention releases the observed pause without
retrying ordinary failures. A later pause can block resume without undoing
the message or edit. Retry only the resume. In Direct, use the live
`workbench.directRecovery` action and its recovery sequence. A cold
projection cannot certify that a process is still alive.

For manual insertion the editor sends `preview_manual_node` with the
displayed `runId`, `eventCursor` and proposed node. Rust compiles the
candidate and computes which completed results would be invalidated,
including potential reruns from a future feedback verdict. The preview
writes nothing. Editing or leaving the form discards its pending preview.

`add_manual_node` computes the same scope under the Run lock and verifies
the exact confirmation set by node, revision, head and latest non-superseded
completed `executionId` in dispatch order. Shared repairs can reuse both
the revision and an empty head.

### Turn outcome and review

`model/outcome.rs` derives `turnOutcome` from ordered evidence, both live
and after restart. Browser, Compile adapters and Ambient Hooks use that
decision. A late cancellation during teardown cannot rewrite a terminal
result. Pi-only Direct has no Run; `engine/headless/result.mjs` maps Pi's
disposition instead.

Only `turnOutcome.notification` authorizes a completion notice. Deduplicate
by Run and notification sequence. If a source is present, fetch that reply:
a publication can own the sequence while an earlier agent owns the text.
Without a source, `src/services/runCompletion.ts` does not search for one.

Post-task review follows delivery. `model/review.rs` selects the latest
eligible graph execution in dispatch order, not finish order. It requires
a completed, delivered graph and the review setting. A new publication
can change the delivery generation even when the execution ID stays the same.

The driver reserves the Planner slot under the Run lock, runs preflight
outside it, then rechecks delivery, scheduling and cancellation.
`runtime/review.rs` commits `SharedWorkspaceReviewRequested` and
`PlannerReviewStarted` together for automatic review. Failed admission
while the delivery is current records the request without pausing the Run.
An interrupted review can continue only for its own delivery; Run Resume
and restart do not repeat the model call.

A plain reply can finish review. Review alone neither vetoes delivery nor
creates a second notification or Hook result. A committed revision needing
more work follows normal approval and scheduling. A standalone follow-up
has its own outcome. ACP and A2A Compile wait for execution, write-back
and review before returning, even when the workbench can already report
delivery. `server/run_lifecycle/compile.rs` waits for both live owners
to release the Run, then reads the same turn outcome as the workbench.
Cancellation changes the final answer but does not skip cleanup of active
work. Only changed phases or node statuses produce progress. The adapter
encodes and writes frames outside the Run lock.

`engine/headless` handles worker lifetime, settlement, provider identities
and native stdio. Only ACP translates provider IDs into short client aliases.
Capacity and write ownership are different resources: idle ACP workers may
be evicted, but an open ACP conversation keeps its writer through the last
transcript update on close. A2A listeners sharing an agent directory exclude
overlapping tasks by real workspace, not by model, token or listener. A
Compile process binds one workspace, conversation, trust policy and set of
client MCP servers. Only a fresh Planner receives the private MCP bootstrap
on stdin. The native Runtime owns the OS lock on its data directory.

ACP projects assistant and tool events for replay. A2A consumes the
underlying events directly, emitting progress separately from the final
answer. The listener commits a receipt before executing work and waits for
the terminal database write before closing the store.
Storage failure stops admission and wakes waiters with an error. Restart
checks the recovery index against each interrupted task before marking it
failed, rolling back the recovery transaction on disagreement.

## Desktop shell

The shell registers the process owner and its updater shutdown guard before
returning from setup. PATH and Git discovery, process launch and the readiness
handshake run on a worker. `backend_url` waits off the window thread. Only an
explicit Retry sends `restart: true`; it joins an active attempt, returns a
healthy child's URL, or replaces a failed launch or a confirmed exited child.
The command rejects with `{kind, message}`. The supervisor distinguishes
`closed`, `not_ready` and `readiness_timeout` before attaching stderr.
Diagnostics never select retries. A failed liveness query is not proof of
exit. Shutdown closes admission and waits for any in-flight child to be
released. A restart never retries a write.
The Git manager keeps an in-flight download across replacement, revalidates
previously discovered executables and leaves a failed download to explicit
user retry. The workbench scopes status checks to the current connection.

The main WebView sends images to the shell as a binary packet: one dialog
flag byte, a little-endian u16 UTF-8 filename length, name, then up to 32 MiB
of image bytes. The shell validates the type and destination. For the same
immutable Blob it can also accept an opaque reference to its own previous
write. The last 16 grants expire after ten minutes; no arbitrary source path
is accepted. Only an explicit miss before a save/open permits a byte upload.
Automatic downloads and previews stage in the target directory and publish
without replacing a competing file. Only explicit Save As may overwrite.

Each desktop PTY has a private ordered Tauri Channel. A native writer batches
up to 64 KiB or 3 ms of bytes; at eight unacknowledged batches it stalls that
reader, not other terminals. The WebView acknowledges every four processed
batches, including waiting for session registration and xterm attachment on
startup. Custom-protocol and postMessage deliveries use the same byte checks.
Exit travels on the same channel after the final bytes. A failed channel
send retires its PTY. Page reload retires the old generation before
scheduling process-tree cleanup. The HTTP
terminal uses its own base64 cursor stream, not the desktop channel.

See [Windows native acceptance](../../scripts/native-acceptance/README.en.md)
for the isolated launch, IPC latency and process-resource measurements.

## Browser transport

`server::protocol::typescript` combines command contracts, wire types and
the input grammar. Rust's `SnapshotProjection` generates the TypeScript
`Snapshot` type, imported as `WireSnapshot` in `src/types.ts`. Persisted
events and checkpoints have separate schemas. `apiPayloads.ts` binds
payload names; `apiTypes.ts` checks coverage and derives arguments, results
and eligible adapters. Runtime checks still validate bytes, identity,
ordering and evidence.

Use `pi-n --api-inventory` and select rows with `callable: true`. A command
with sub-operations can have a defaults row that cannot be called. Change
the registration or owning type, then follow the [API review procedure](api.md#changing-the-contract).
`npm run api:generate` produces candidates without updating the locks.

### Connection and dispatch

- `src/services/apiBase.ts` owns one connection generation, independent of
  the port. Browser URLs are relative. Desktop callers share the `backend_url`
  lookup before starting HTTP deadlines. Cancelling a wait does not cancel
  another caller's IPC. After connection replacement, resolve again at
  dispatch. Port rotation permits one retry for a safe read, not a write.
- `apiClient.ts` prepares JSON and Planner requests through `apiOperation`.
  Each `/api/` POST uses the exact media type. The server rejects a mismatch
  with 415 before receipt lookup. Report it without retrying. This checks
  compatibility, not authorization.
  Only current responses can supply `X-Pi-N-Instance` or event capability.
  POST responses forbid HTTP storage. Leave the fetch cache mode at its
  default so desktop browsers can reuse CORS preflight permission for five
  minutes; every actual request still passes the full admission checks.
  Callers needing an epoch share a read-only `operation_epoch` probe.
  A new epoch retires old reads even at the same URL.
- `src/services/backend/metadata.ts` handles independent JSON commands
  with no Run view or snapshot mutation. `backend/request.ts` handles Run
  projections, writes and their recovery reads. Binary and streaming
  operations use the dispatcher with their own decoders. Views receive
  typed operations, not raw HTTP or IPC. `desktopPlatform.ts` supplies
  platform facts and `apiErrors.ts` supplies error identities.

### Receipts and lost replies

The HTTP request ID correlates one attempt. The command policy selects
a connection token or a business request ID for writes. Retention is a
separate policy. For token-based recovery, query `operation_status` with
the **original** token. Lookup does not dispatch work.

| Evidence | What it establishes |
| --- | --- |
| `pending` | No terminal result yet. A Planner receipt has neither ID before admission and both `pendingRunId` and `pendingPlanningId` afterward. |
| `completed` | Inspect the status in the full `response` or compact `outcome`. Completion can be an error. A confirmed success stays confirmed if a read-back fails. |
| `not_dispatched` | Run lookup was busy before dispatch. Only this state permits a retry with the same unexpired token, epoch, port, command and body. |
| `interrupted` | A previous epoch recorded Planner admission but no terminal result. Use its exact IDs for reconciliation; stop polling that process. |
| `unknown`, missing or expired | No proof of success or refusal. Reconcile before any new user action. |

Tokens from an earlier epoch are lookup-only. A truncated 409 can mean
token conflict: recovery requires a response marked as the original
dispatch and a matching 409, not an earlier success under that token.

A compact success can refresh only the registered projection and named
owner. Settings refresh global defaults and, if named, the original Run.
A full queue reply can retain messages while refreshing the Run; a
snapshot cannot reconstruct those messages from a compact receipt.

Each `RunRegistry` shares one `ReceiptOwner` with its children. Full replies
and request fingerprints live in memory. `server/api_transport/journal.rs`
records compact evidence for journaled operations, including Planner
admission before `run_started` and redacted terminal outcomes. The journal
retains up to 4,096 entries per directory for 15 minutes from each write.
Memory eviction need not erase this evidence. Live reservations and
deletion take precedence. Deleting a Run retires its receipts; clearing
history purges the journal but permits the cleanup's own acknowledgement.

An event transaction's committed success survives a later handler error.
An external intent without completion evidence remains uncertain. Terminal
input and resize are process-local. Queue withdrawals use their own
[durable request IDs](#queue-actions-and-stop).

## Snapshot protocol

`src/services/runSnapshotStore.ts` orders observations using three
different values:

| Value | Meaning |
| --- | --- |
| `eventCursor` | Order of durable Run events. It can exceed the last visible event and must agree with `capabilities.version`. |
| Wire version | Opaque key for a projection and delta base within one Run and backend lifetime. Cold history has a separate namespace. |
| Local observation order | Orders connection changes, physical reads and store commits, including races at the same event cursor. |

`observationOrder.ts` records when the read supplying a projection was
dispatched. Startup and recovered creation use that point, not the failed
request or response arrival time. Navigation and deletion are independent
checks. A preview overlays the durable base and detaching restores it.
Previews, sidebar summaries, Home and raw traces do not grant control
permissions or provide delta bases.

### Reads and updates

For a metadata write or startup, an optional `observation` on the Run
supplies its version and activity. Only the winning publication can install
the cursor. `Runtime::capture_snapshot` takes an immutable copy and its
projection cache slot under the same lock. The writer can serialize it
after handoff. A read at that version shares the same projection, and a
late reply cannot fill the next version's slot. A writer advancing before
serialization finishes can skip that delta base without waiting. Strip
the observation before applying any delta. New hints and reads superseded
by the write still require reconciliation.

A named metadata `snapshot` can request `withVersion: true`. A versioned
reply uses the `snapshot_if_changed` envelope. A busy owner may return
plain metadata for that read. Only a winning read can install its version. A busy poll
backs off per Run without acknowledging a push or advancing the watchdog.

`runtime/snapshot_cache.rs` tracks the full projection, base, output cursor
and file evidence version. A durable change invalidates the output cursor
and advances file evidence. Metadata alone invalidates the cursor without
changing file evidence. Streaming bytes may advance without a metadata wakeup.

- For a matching base, `executionUpdates` coalesces byte counts, PID and
  metrics on running attempts. Check both collection index and execution
  ID. Reject duplicate or regressing updates.
- Business changes and late output on settled attempts require reconsidering
  the projection. At the same event cursor, first output from a failed
  attempt can revoke a blocked node's recovery hint, not grant permission.
- A later Planner summary can change earlier display fields. A general
  delta needs the same owner, version and event prefix. `snapshotDelta.ts`
  validates the reconstructed `WireSnapshot` as it would a full reply,
  including appended events, graph and node data. If the base or patch
  fails validation, request a full read.

### Streams and view lifetime

`runtimeEvents.ts` shares one GET EventSource while the document is visible
and has data subscribers. Producers merge hints by Run and output identity,
keeping the highest byte count and any terminal flag. Queue overflow closes
affected streams. On open and reconnect, `conversation_revisions` reconciles
sidebar watermarks. Startup uses `list_plannings` with `activeOnly: true`
for published attempts; the selected Run still needs confirmation.

The page budgets one HTTP/1.1 connection each for runtime events, terminal
output and TUI paints, at most two for concurrent Planner streams, leaving
room for short requests. A detached Planner closes its reader only after
validated admission and follows its original operation receipt, never
resubmitting the goal. A full admission budget rejects before dispatch.

Retiring a connection closes the stream and invalidates queued callbacks,
polls and notification reads, even on port reuse. Hiding a view stops
observation, not the backend. The Planner POST stream has separate
[admission and recovery rules](#live-input-and-retries).

An accepted write, a newer store observation and permission to change the
visible view can belong to different requests. For example, if a poll wins
before the write reply arrives, acknowledge the command without replacing
the newer view.

- `runNavigation.ts` owns one cancellable metadata read.
  `src/features/conversation/application/foreground.ts` retires the visit and
  busy count before abort callbacks can start new work.
  `src/features/conversation/application/runPublication.ts` exposes
  `current()` to recheck the matching view after a wait.
  Only creation can select a different Run through a write receipt.
- `backend/history.ts` shares in-flight reads within one Run, connection and write
  revision. Snapshot writes retire prior reads at dispatch and settlement,
  including stream cancellation and before terminal callbacks. `backend/catalog.ts`
  keys files and skills by repository and connection. A late result can
  satisfy its caller without filling a replacement cache.
- `conversationReader.ts` and `scrollLifecycle.ts` associate measurements,
  gestures, follow intent and scheduled scroll work with one visit. Returning
  to the same Run is a new visit. User input or disposal can revoke queued
  callbacks.
- `workspaceBranch.ts` separates local observation from upstream refresh.
  `workspaceGit.ts` shares fetches by checkout, branch and upstream. An
  earlier response can supply counts only for the same local commit.
- `integrationSettings.ts` keeps ACP and A2A writes alive across modal
  closes. Reopening joins pending writes; only ACP polls live stats.
  `providerUsage.ts` shares a pending read and timer per provider grant.
  Usage windows expire even during backoff; replacing the grant ends the
  old session.

## Conversation input and history

### Live input and retries

`src/features/planner/application/launch.ts` distinguishes an opening,
revision, continuation and saved replacement. `server/planning_turn/request.rs`
checks the target before admission. The synchronous form starts a new
conversation. Only the driver can request automatic review. Continuing a
failed review keeps its review policy.

`plan_goal_stream` emits `run_started` with `runId` and `planningId` before
routing or output. Revisions and continuations get new attempts. If this
frame is lost, recover the attempt from the original operation's paired
IDs. A Run ID by itself cannot identify a live queue. A later Run read
can already show another attempt. A reopened view checks its own running
summary independently.

`planningTransport.ts` uses a 45-second deadline for response headers and
the same idle budget for stream packets. Transport loss can lead to receipt
reads. Cancellation or a failed consumer closes the reader without another
POST. `planningStream.ts` checks the identities in stream frames, JSON
replays and compact outcomes. The local prompt belongs to the completed
operation, even if a refreshed snapshot shows a newer attempt.

[Opening admission](../../src/features/conversation/application/openingAdmission.ts)
settles the original Workbench binding from checked stream or receipt evidence,
even when the view has detached. Selection and submission are exclusive:
only a ready binding can be claimed. A definite refusal before admission
can return that binding for explicit retry. `PLANNING_NOT_ADMITTED` is such
evidence; a generic 5xx is not. An unknown outcome keeps only a release
capability. An accepted write retires it even without a usable Run projection.

Only a Home send claims its workspace draft. A refusal can restore submitted
text and attachments into empty slots. Uncertain delivery gets a notice,
not a ready-to-resend copy. An extension opening does not submit the user's
draft. It follows the promoted Run or returns to Home before the provisional
conversation is removed, without replacing a newer draft.

For live messages, `src/features/conversation/application/submission.ts`
captures the viewed target, request identity, draft and recovery cursor
before preparing commands or attachments. A late acknowledgement clears
only that submission. An opening from a parked extension stays tied to its
original instance and ticket; it cannot become a steer into a newer turn.

- Planner Steer, Queue and interrupt require the viewed Run, Planner attempt
  and canonical `requestId`. A refused send does not become a revision.
  Direct has no Planner queue.
- Direct, node and Merger sends address the viewed Run, node and execution.
  Only an unbound intervention can meet a newly running task. A Merger
  continuation identifies the previous attempt and opens a new one.
  `MergerStarted` and `MergerContinued` commit together before launch.
  The opening is history, not a second live queue item.
- Run attachments use the same composer destination for upload and deletion.
  `node` names a literal task; `mergerId` identifies a Merger execution.
  The selectors are mutually exclusive. A task named `merger` or `merge:join`
  never borrows the corresponding Merger's identity.
- `server/controls.rs` serializes competing submissions by Run, input family
  and request UUID, including across abort. The original submission owns
  the normalized text, ordered images, target, action, effective queue,
  literal slash intent and prepared-call identity. An exact retry reads
  that evidence before checking liveness. Any conflict returns 409.
  An idle Direct intervention captures the displayed event cursor before
  attachment preparation and rechecks the branch after any unlocked IPC.
  Ordinary appends can advance the cursor. Replacing the branch invalidates
  old observations even when an edit restores identical text.
- Bind the RPC registration under the Run lock. Wait for registration or
  abort outside it, then recheck the writer before preparing images or
  committing. Persist the submission before enqueueing. A refused abort
  on the current writer records rejection. Abort and SQLite commit are
  not crash-atomic.
- Live commands also bind an instance and command ID. A failed catalog
  read does not permit sending a recognized command as text or switching
  to an idle worker. [Idle command routing](extension-commands.md#commands-between-turns)
  depends on the conversation's own session, not overall Run activity.

### Delivery evidence

Within a Run, `DeliveryKey` combines the target kind, attempt ID and request
ID. A Planner request ID is reserved across revisions; execution receipts
are scoped to an execution. Only a durable submission creates a record.

`engine/mailbox.rs` interprets Pi evidence. `model/delivery.rs` applies
the same transitions to replies, timeouts, closed pipes, queue actions
and replay. Execution output and its evidence commit together.

| Observation | Effect |
| --- | --- |
| Missing reply | Record uncertainty once. A later acknowledgement can settle it. |
| Pi disposition `queued`, `started` or `handled` | Record queuing, acceptance or local handling. Acceptance alone does not prove consumption. |
| Identified user `message_start` | Proves consumption, even after a transport failure. Planner event and session IDs must agree. |
| Confirmed withdrawal | Excludes consumption of that occurrence. Identical text in either lane is a different occurrence. |

`DeliveryLog` folds admitted submissions and accepted evidence in event
order for replay, search and publication. A raw trace can contain rejected
evidence. Pending input may remain relevant to the prompt; failed, handled
and withdrawn messages supply no instructions. Card visibility is a
separate decision.

### Queue actions and Stop

**Live recall.** `server/composer.rs` serializes queue actions per Run
without holding the Run lock across Pi RPC. `store/withdrawals.rs` reserves
the request, owner, selection and admission boundary before dispatch.
Only a proven enqueue failure releases an unsent reservation. Cancellation
must not look like successful removal.

Save Pi's confirmation, recheck the delivery records and commit withdrawal
statuses, execution sequence references and `QueueWithdrawalRecorded`
together. The per-request status proves withdrawal, not the sequence
reference alone. Identified messages recover original text and images by
ID. Only anonymous messages use Pi's returned body. Temporary anonymous
proof expires after 15 minutes without freeing the deduplication key.

`recover_withdrawal` can return an existing receipt, finish a saved proof
or block a late request for the same scope. It sends no Pi command.
Missing proof leaves the result uncertain. A retry must match the action,
owner, request ID and selection.

**Stop.** `server/controls/stop.rs` resolves the target under the Run lock:

- Planner Stop checks the published `planningId`, even before the durable
  summary catches up. Only the Planner lifecycle can commit its terminal
  event. Detaching the view is not cancellation; an attached Stop keeps
  the stream until acknowledgement.
- Node and Merger Stop check the node, execution and writer kind. A task
  named `merger` is not a Merger. Targeted Merger Stop checks the original
  reservation; cancellation cannot relabel an independent failure.
- For an admitted Direct Run, the workbench sends the observed
  `workbench.directStop` unchanged. Absence means no Stop target. The backend
  projects either `executionId` or the pre-dispatch pair `directStartIndex`
  and `directStartSequence`, and rechecks the target under the Run lock.
  After an edit, a retiring writer counts toward the dispatch index but
  cannot receive the replacement turn's Stop or supply its draft queue.
  A click can cross the matching `Started`, not a pause, resume, requeue
  or replacement. A startup click waits for its own admission receipt.
  The first slot uses (0, 0) until the Run is known. A cross-mode selector
  is rejected without pausing, appending an event or signaling a writer.

**Recovering stopped input.** Pause and Stop do not recall messages.
`recover_stopped` returns uncached `pending` while the execution drains.
Recovery requires all of the following:

1. Metadata and `Snapshot::stop_boundary` share the event evidence in
   `model/delivery/stop.rs`: the current attempt, an explicit stop after
   launch and a matching failure with a recorded user interruption and
   the same final byte count. Only the draining state can return `pending`.
2. `queued_at_stop` finds an unambiguous submission before the first stop,
   with a queued disposition by the terminal event.
3. `store/logs.rs` verifies the contiguous sealed log on one SQLite snapshot.
   A tagged user start or end rules out recovery, even outside the preview.
   A failed or incomplete read is not an empty log.
4. After the unlocked log read, the server rechecks the boundary and
   commits remaining withdrawals. A competing claim cannot produce a
   second draft.

`ComposerDrafts` retries within the originating Run and attempt with the
same action ID, including after a truncated successful response. A Stop
receipt must match both the node and execution, not a live withdrawal on
that node. The draft owner checks the claim and appends messages in the
same synchronous turn without replacing new typing. Deletion or a backend
connection change cancels recovery. The receipt protects retries, not a
browser draft after the page closes. Recovery is a separate read after Stop:
compare its receipt against the latest durable Run, including the cursor
of an evicted snapshot. A newer revision may revoke draft ownership before
a replacement execution even exists. Switching views alone does not revoke it.

### Branch projections

`model/planner_history.rs` derives branch decisions from admitted events
for search and publication. `snapshot_view.rs` exposes three projections,
not additional persisted records:

| Field | What it describes |
| --- | --- |
| `deliveryFacts` | Submission and receipt references, active display grants, withdrawn execution inputs and revision-scoped `stoppedQueues`. Only a matching `recoveredBy` request can install a late draft. A recovery candidate does not grant a queue action. |
| `plannerHistory` | Retired attempts, inactive inputs, retained byte ranges and replacement bindings. |
| `executionHistory` | Retired executions, active edits, excluded input and retained log windows. Editability is a hint; the server rechecks the writer. |

For the active branch, an uncut log permits all bytes. A bounded log permits only the
prefix before the smallest recorded end. **Zero means a verified empty
prefix; a cut without an end means unavailable.** Neither bounded nor
unavailable Planner history supplies a completion notification. Malformed
cuts fail validation rather than opening unrestricted reads.

An empty retained sequence set is authoritative. A delta can change
decisions without replacing the event array. `executionIndex.ts` requires
the same verified history and delivery facts to share an index.
`conversationBranch.ts` combines it with graph membership, pending input
and execution order. Invalidation can preserve pending input; removing
a node retires its conversation even if the name returns.

Only a matching request transfers local attachments to a transcript row.
An off-page row may disable a queue action, but only a visible row replaces
a fallback card. Markdown orders users by Pi delivery within a log and by
Run sequence across logs and unread input. That sequence is not a global
clock. Raw traces and accounting retain superseded attempts.

### Managed sessions and node history edits

`src/features/conversation/application/editSession.ts` records the Run,
branch, message and selector when the editor opens. Save captures the recovery
cursor separately.
A competing edit can invalidate the selector even if it restores the same
text. Retaining images and explicitly removing them are different requests.

`session_branch/files.rs` resolves a unique private JSONL in the checked
owner directory. Readers validate the format, Run and workspace on the
opened file. A redirected, ambiguous or malformed session is not evidence
that no session was created.

The [session reader](../../backend/src/session_branch/entry.rs) classifies
each JSONL entry once for edits, forks and recovery. Only user and feedback
messages and receipted native inputs start conversation turns; a Planner
review or plugin metadata does not. The [topology](../../backend/src/session_branch/topology.rs)
links each entry to the previous input along its own parent path. Edits
and forks use that link to identify the opening, including in an inherited
prefix. The [delivery check](../../backend/src/session_branch/receipt.rs)
additionally requires the authorized channel, exact turn ID and active
ancestry at the recorded writer boundary. A visible turn is not a receipt.
The reader indexes the full file, including startup metadata and the
prefix before the cursor. A parent must already exist in that file.
Only the first input after the cursor can acknowledge this turn. A later
steer cannot become another opening. A missing receipt never authorizes
an empty Continue.

| Writer | Durable input binding | Recovery |
| --- | --- | --- |
| Direct / node | NodeInputBound or its immutable retry | Check the bound user or prepared receipt on the original writer. |
| Feedback | Same turn plus the post-fork byte boundary | Accept only the feedback channel. |
| Planner | PlanningSummary.dispatch committed before Pi dispatch | Continue carries the same UUID, channel and body offset across attempts. A reserved edit uses its replacement UUID and still checks the sealed cut, text and images. |
| Merger | MergerInputBound before each prompt | The opening uses the execution UUID. Each validation repair gets a new UUID, checked before validation, another repair or a user follow-up. |

A new Planner review checks the committed graph's dispatch. Later failed
attempts can leave receipts in the same session without changing that graph.
Each such receipt must match its own recorded byte boundary, turn ID and
channel. Continuing a dispatched review instead requires its own review
receipt, never a user prompt.
A Direct transfer additionally pins the completed reply named by the
branch lineage. That reply must remain inside the inherited prefix and
on the current path. It cannot stand in for a later Planner dispatch.

A node edit has three distinct owners:

1. **History.** `runtime/messaging/edit.rs` resolves the user in the original
   delivery log and Pi tree. For a prepared Direct turn, an edit without
   a log offset addresses the bound dispatch. The Pi reader checks its exact
   turn ID at the recorded session byte boundary. A Steer in that execution
   has a separate log offset, even when both inputs have empty text.
   `ConversationEdited.from_execution_id` owns the cut. A retry may have
   delivered the original claim, but its byte cursor cannot address the
   earlier log. The exclusive Pi entry index,
   log end and retained Steer sequences bound later edits. Subsequent cuts
   cannot restore discarded receipts.
2. **Writer.** `Snapshot::node_edit_writer` selects the authorized attempt.
   `writer_execution_id` records a transfer; session origin locates the
   directory. `session_branch/lineage.rs` verifies inherited entries and
   the active selection against known earlier attempts of the same node.
   It does not open a path supplied by `parentSession`. Edits can only
   target active messages, never abandoned turns.
3. **Workspace.** Dispatch chooses the next workspace and environment.
   Editing history does not restore the original project's files.

A [history edit](../../backend/src/server/controls/edit.rs) pins the selected
branch, takes the writer's setup gate without waiting and records any
required stop intent. Release Runtime before waiting for Pi or process
exit. A suspended call or a committed Direct queue is not a quiet writer.
Use the [source writer handoff](execution.md#resident-direct-processes) for
both active and parked source hosts. Interrupt active inference first. A
missing retirement receipt blocks the edit; it never authorizes killing
a serving host. Private and managed writers must drain before moving the leaf.
A retired service no longer owns a session and is not an edit target.

After reacquiring Runtime, recheck the Run, writer, branch and workspace
permission. Only a successfully drained node edit can stage the marker;
verify the indexed prefix, appended entries, selected branch and sealed
ancestors again. Keep the setup gate through event and receipt commit
and marker publication. `session_branch/node_marker.rs` can finish an interrupted marker
only for the still-pending edit on the verified writer. Admission and
handoff recheck the seal, including bytes copied into a fork.

A pre-delivery retry needs that writer or its verified child. A failed
start with no Pi file may replace its own bound input, not an inherited
edit. Direct openings use the active edit’s text and images. Direct-to-Compile
history ends at the recorded import byte count.

### Planner launch and history edits

The browser resolves its mutually exclusive selectors in
`server/planning_turn/request.rs`. ACP and Ambient Hooks submit literal
messages directly, not synthetic browser requests. The Run projection in
`runtime/planning/target.rs` decides whether an existing target is an initial
retry, a revision or a review. It checks the exact failed attempt and pins
the review observation across preflight. A transport does not get to
reinterpret a failed review as an ordinary revision.

Foreground admission in `planning_turn/lifecycle/slot.rs` allows up to
1.5 seconds for a previous Planner to release its slot. Each active
turn owns its own condition variable. The registry identifies both the
service and the reserved Run: a new opening can own a different UUID
before the service changes selection. A waiter releases Runtime before
sleeping on the registry mutex, then drops the registry before retrying
in Run → registry order. Wakes do not grant a slot or extend the deadline.
Recheck revision and workbench identities and the opening's driver
exclusion before claiming. Automatic review tries once under the Run
lock; it never waits behind a foreground Planner. Stop requests
cancellation; only settlement or Drop releases the reservation.

Compile requests from HTTP, ACP, Ambient Hooks and the driver's reserved review converge at
`planning_turn::run_reserved`. Only HTTP supplies an admission journal
(`server/api_transport/planner.rs`). Initial attempts commit the receipt
with `PlanningStarted`; existing graph turns publish the attempt IDs to
the journal after claiming the turn. A rejected request has no attempt
to recover. A failure after publication carries the failed summary even
if the stream disappeared. Only the adapter translates rejection into
the corresponding wire error.

`planning_turn/session.rs` inspects retained drafts without writing,
stages the new copy before publication and rechecks Pi history at launch.
`task.rs` selects the prompt or continuation independently of the files.
`tools.rs` owns the draft gate and drains RPC edits before the final read.
Both RPC and file edits use `preview.rs`; a failed projection revokes
batch delivery rather than trusting an older draft. `output.rs` writes
the original bytes before recording input consumption. `progress.rs`
folds each event once for live and final usage, replaying the persisted
log on failure.

`runtime/planning/revision.rs` owns a normalized, compiled candidate bound
to the Run and its frozen workspace policy. Structural compilation runs
once before draining writers. The server coordinates waits and pauses;
the plan checks published nodes, feedback and affected writers against the
current Run again at commit. A prior ready result grants no write access.
Invalidations and the review approval gate use the same final graph delta
and commit together.

Planner edits use the same setup gate as command discovery and revision
admission. They recheck the planning attempt, branch and edit permission
after retiring a saved writer. A failed handoff cannot publish the cut.

A saved user selection includes `planningId`, original UTF-8
`userTurnOffset` and, when present, Pi timestamp and request ID.
`server/controls/planner_edit.rs` aligns the row with the active Pi path.
Only the first unqueued user can open an attempt. A later inline user
needs its own location. A persisted consumption cursor can attest to a
missing log; equal text and projected card lengths cannot.

`PlannerConversationEdited` commits the cut, marker, original replacement
input, request ID and reserved attempt ID together. The browser sees the
pending edit sequence and replacement IDs, not saved images or marker
bytes. The replacement stream names the edit sequence. The server checks
Run, branch and text before claiming saved input. Another revision or
automatic review cannot claim it.

Preflight failure leaves the reservation available. Repair after a crash
requires the same writer, sealed prefix and matching marker bytes. First
durable admission consumes the reservation but does not establish delivery.
On explicit Continue, inspect the active suffix after the marker:

- Already delivered: continue without another user message.
- Verified empty suffix and no contradictory output: restore the saved
  input.
- Ambiguous or changed writer: block the retry.

## Pi tool execution

Rust selects the Run, attempt, role, workspace and environment. The Piⁿ
host adapts tools, manages jobs and projects results. Pi resolves tool
definitions, validates arguments, runs hooks and executes scripts. The
[execution contract](execution.md) defines the evidence exchanged between
them. Paths in this section refer to the repository root or `engine/`.

### Workbench handoff

See the [resource ownership inventory and fault matrix](session-ownership.md)
for handoff, release and failure responsibilities across the browser, Pi and backend.

The [first-turn reservation](../../backend/src/engine/home/first_turn.rs) owns
the selected Pi host before the opening transaction. On commit it
removes the workbench entry and yields one non-cloneable binding. Compile
passes it to the Planner attempt. Direct keeps it in the Run until a prepared
worker takes it under the Run lock. The cloneable job only records that it
requires this capability. A different worker, session directory or Run cannot
consume it. A failed promotion cannot fall through to a cold launch.

Before the first Direct dispatch, Stop and preparation failures can leave
a runnable input without a running worker. The primary service keeps that
Run alive independently of the two-entry cache. A retry gets a new worker
ID but retains the original session directory. Handoff, deletion, replacement
and terminal rejection release the pin.

[Recovery](../../backend/src/runtime/first_turn.rs) uses the Direct origin
and the original turn receipts to establish whether the host is required.
An unconsumed workbench input cannot restart on another process.
A prepared call cannot absorb an unrelated follow-up. Once delivery is
proven, ordinary transcript recovery applies. Non-workbench Runs keep their
usual initial-retry behavior.

For saved conversations, [reservation and lock order](session-ownership.md#reservation-and-lock-order)
apply to command discovery, command execution and input for an inactive node.
The session setup gate protects the handoff, not the Run lock. A checkout
survives a rejected transaction only if its original parking interval still
exists. Run switching and reset also drain prewarmed processes outside the
Run lock and recheck the selected Run before changing it.

### Launch and discovery

`backend/src/engine/request.rs` describes borrowed turn inputs and role
policy. `PiRole::tool_args` applies restrictions for cold, prepared and
Home sessions. In `backend/src/engine/`, `warming.rs` checks prepared identity,
`launch/command.rs` builds arguments and environment, and `turn.rs`
tracks the live turn.
`engine/session-environment.json` lists inherited keys to clear and task
keys to bind. An idle command worker does not inherit the parent workspace.

The Planner uses Pi's normal selection, including `write` and `edit`.
The Merger has a restricted tool list. Compile records the feedback and
private-workspace settings at admission; both default off. With private
workspaces disabled, Planner tools omit placement and Rust uses shared
placement for revision analysis.

`contracts/bundled-extensions.json` declares bundled entries, roles,
defaults and advertised commands. `extension-manifest.mjs` validates the
manifest without running factories. Packaging, ACP discovery and the
private runtime share it. Packaging does not enable optional extensions.
The manifest marks `pi-trim` as required.

Pi parses the original CLI arguments, including literal `--`. Its
`--agent-dir` pre-pass precedes directory setup. Pi chooses the session
directory and project trust; Piⁿ supplies storage, model configuration and
extra resource paths through session services. Explicit paths precede
discovered ones. After approval the host refreshes those paths before
Pi reloads its loader. Reload retains the session's selected factories
while picking up project resources and Pi exclusions.

The Planner keeps `--no-approve` for project extensions, skills and settings.
For a selected workbench project, the launcher binds `PI_N_PLANNER_MCP_ROOT`
to the project directory. Only the MCP loader uses that grant, and only
when the session's cwd matches. Home, idle commands and Run launches use
the same rule. An unbound Home gets no grant. ACP Compile requires project
trust for both Planner and node project MCP. The Merger never mounts MCP.

### Tool selection

`tool-registry.ts` coordinates live selection and request declarations.
The two can differ while a request is in flight.

- Install workspace adapters after Pi resolves exclusions and extension
  replacements, at the first of `session_start` and `before_agent_start`.
  A promoted Home session installs at binding without replaying startup
  hooks. Adapt only built-ins or host-owned executors. A name alone does
  not establish ownership.
- Registration in the pinned Pi can reactivate declarable `--tools`
  matches even with `defaultActive: false`. After a batch, remove previously
  inactive matches without replaying an old list over new tools.
- After extension edits and on continuations, project the final selection.
  Align the base prompt's selection and hidden declarations with the
  executors so restoring an earlier list revokes temporary grants.
  Pi reads the Code Mode Only mask later, so keep that mask through
  dispatch until assistant start or settlement.
- `codemode-discovery.ts` applies forced modes only to the managed script
  tool. Auto follows Pi. A replacement owns its activation and instructions.
  Only the live MCP client supplies its server listing. Discovery follows
  active tools declaring `reachesTools`, including when tool search takes
  over from Code Mode. Respect `--no-mcp` and explicit narrowing across
  multiple extension edits.
- Resolve ownership of `codemode` and `mcp_servers` after `before_agent_start`.
  If the original preview survives exactly once, refresh only its listing
  and keep the extension's surrounding text. Removal, rewriting or ambiguous
  copies leave the section to the extension. Suppress a duplicate namespace
  only when the managed listing actually included it.
- UI rebinding keeps the live MCP client and listing decisions. A model or
  server change can undo automatic activation, not an explicit selection.
  A2A can default to standalone exposure when no discovery route exists;
  it cannot override an extension's restriction. The client verifies task
  and context bindings before forwarding replies or stream events.

### Session lifetime

`pi-cli-services.ts` binds transport, retry policy and draft guard to the
exact services object passed to Pi. `host-session.ts` binds that session
before CLI subscription. An extension's independent SDK session in the
same process keeps native behavior.

| Lifetime | Owner and boundary |
| --- | --- |
| Home | Direct and Compile share an identity, not a process or plugin state. Only the selected role can become the writer. See [Home admission](extension-commands.md#home-is-a-pi-session-before-it-is-a-run). |
| Session | The input queue, subscriber projection, retry budget and disposer survive UI rebinds. Pi decides retry classification, timing and provider timeouts. Host retry limits stay off prototypes and disk. |
| Bind or reload attempt | `session-startup.ts` revokes a rejected attempt's uncommitted input, including delayed callbacks. An exception handled by Pi is not rejection of the attempt. Overlapping attempts release shared resources on last failure only if none succeeded. |
| Extension runner | `session-owner.ts` keys actions by the runner's model registry, not a shared history manager. Bind at startup, retire replaced keys even on failed reload, and unbind on disposal. |
| Agent loop | `tool-scope.ts` retains the admitted runner, mode, file-observation channel and usage ledger. A new loop starts outside the caller's script and result scopes. |

RPC sessions bind `tool-execution.ts` before startup, even without background
tools. Switching out of RPC stops new RPC admissions. Existing loops, jobs
and deliveries drain under their original bindings while new non-RPC loops
use Pi's native handling. Reload joins resources at `beforeSessionStart`,
after old-runner shutdown. Awaited shutdown can drain child usage.
Synchronous SDK disposal aborts jobs and records stops but cannot collect
later charges.

### Pi queue and mailbox

Piⁿ control frames apply only to the managed mailbox transport.
`backend/src/engine/mailbox.rs` escapes reserved prefixes, encodes literal
input, receipts and controls, and keeps Pi's native `steer` and `followUp`
lanes. `rpc-prompt.ts` decodes once. Ordinary RPC and ACP leave the decoder
off. A2A Direct marks peer input literal without interpreting it as control.

`session-queue.ts` reserves input order before async hooks. At the head of
the queue it rechecks the submitting attempt. A rejected startup releases
its slot even if a hook stalls. A failed opening rejects dependent steers;
a receipt releases the slot without waiting for model completion. Pi can
choose a different lane after auth, so `bindPiQueue` checks permission at
the actual queue or run commit. During `agent_settled`, Pi can defer input.
Replay keeps the original permission and decoded input, not a new identity.

Pi owns unread order. In RPC, Steer and follow-up drain in separate
batches. `queue-access.ts` associates actual posts with
labels and receipts. It captures a drain synchronously, before a promise
callback can race with recall. Reposting an object does not copy its
receipt. Reused mutable user messages are detached before another edit
can change history. A cancelled RPC loop leaves unread messages for the
next loop. Switching out of RPC restores configured queue modes.

For priority send, the selected occurrence and images stay in Pi during
abort and preparation. At `Agent.prompt`, recheck the exact object before
transferring its receipt. Until then recall can win. Equal text, a display
label or a raw Agent lane clear cannot establish delivery. Pi exposes one
prioritized preview and a two-lane clear, so selective edits temporarily
probe lane modes and restore the queue before notification.

After extension edits, subscribers see the same `piNRequestId` on the
event. `piNPlannerSteerId` persists the Planner receipt on the user entry.
`piNFeedbackId` identifies a feedback opening, not a queued message.
Provider input excludes those IDs. Structured controls distinguish
continuation, rework and review from literal user text. A continuation
starts a hidden turn without new user text or images. Rework keeps the
note separate from the user's words. A review opening is host-authored.

### RPC ownership and delivery

**Dispatch.** Capture root executor ownership at `prepareRequest`.
Resolve nested calls against the live registry at dispatch.
`tool-call-identity.ts` gives each streamed block a binding and repairs
missing or conflicting IDs before `message_end`. After extension edits,
follow unique IDs and unambiguous originals or clones. Ambiguous copies
receive new IDs rather than positional guesses. Valid IDs reused across
replies remain intact in provider calls. `piNToolIds` stores only remapped
pairs for display, evidence, ACP and forks. Descendants inherit the alias.

**Execution and review.** `tool-outcome.ts` captures native facts before
filtering and commits one top-level `isError` afterward. For example, a
Bash process can exit 0 while review rejects the result: `bashStatus` is
`completed` and `isError` is true. A filter can clear an ordinary tool's
reported business error, not a throw, cancellation, forwarded failure,
managed script failure or rejected mutation. A replacement tool owns its
own business errors. Classify Bash timeouts from native failure evidence,
not stdout or edited messages.

`tool-result-policy.ts` isolates each foreground, nested and detached
result callback, including reentrant calls. It snapshots content and JSON
metadata inside the guard. Filter failure yields a generic error while
preserving usage. If a file mutation already succeeded, the outgoing
event marks `piNFileMutationApplied` so the diff survives. Inline file
observations close at `tool_result`; a detached job closes its own.

`message_end` handlers can edit a copy of the body and custom details,
not the verdict, identity, usage or delivery evidence. Redaction belongs
in `tool_result` because execution events may precede `message_end`.
The guard does not cover progress events, independent logs or plugin
side effects.

**Background handoff.** `steer-tools.ts` binds a Steer during generation
to that reply and a later Steer to calls pending at acceptance. Check
the exact unread message at acknowledgement and handoff. A nested Bash
call can explicitly request a job with its own dispatch and parent identity.
In RPC, an unclaimed script stays inline; an explicit Bash job without
the original dispatch is rejected.

`foreground-jobs.ts` and `tool-lifecycle.ts` transfer the wait, not the
executor. Explicit background requests and eligible steered Bash or Code
Mode calls share a 500 ms window measured from tool startup. A call that
finishes inside it returns inline. A later Steer can transfer a running
call immediately. Only a real handoff creates a receipt; extension fields
named `jobId` or `backgroundStatus` are insufficient.

Foreground completion closes handoff before cleanup. A detached job
remains stoppable through review and log I/O until publication. Timeout
produces a result; Stop suppresses the wake without rewriting an observed
exit. Launch receipts bypass result filters.

**Output.** `bash-timeout.ts` uses the plugin's settings, schema, commands
and clipping policy. `bash-jobs.ts` supplies Pi's Bash options and chooses
the byte destination. Pi applies command prefix, shell and deadline.
Shell exit closes the explicit launch window before log cleanup. Review
uses the structured tail, not a parsed truncation notice.

`details.truncation.truncated` is the tool's output-limit signal. The host
captures it before result handlers run. For Code Mode and MCP, the pinned
limiters request an original-text spill only after clipping. The runtime
links those two imports to `pi-output-compat.ts`, which records that request
in the current invocation before delegating to Pi. A failed save still
counts; a job log, image, binary resource or nested call does not. Transcript
summaries, card shells and hydration keep the same field. Only the boolean
is protected across result and message edits, not a discarded preview in
`truncation.content`. A Bash timeout before a background receipt carries
the bit privately; after promotion the terminal result owns it. Display
clipping, omission for paging and text printed by tools never set it.

`job-log.ts` pins file identity before async cleanup and rechecks it before
delivery. Only complete, unchanged output may use the original file.
Temporary output is released even for late success after cancellation.
Bash and Code Mode share six-digit job IDs restored from the branch.
Log filenames use independent random suffixes. `scripts/pi-baseline.mjs`
redirects Pi's native text spill writer for bound sessions, not general
path resolution, images or the shell's temporary directory.

**Nested calls and accounting.** `piNestedTools` binds runner operations
for `nested-execution.ts`. Pi's native recorder consumes a scope at the
parent result. Detached children need both a snapshot and a continuing
ordinal, so the adapter retains the original binding, child order and
exclusive-execution permit across descendants.

`tool-usage.ts` charges a subtotal once, on the result or a separate usage
entry. Review replaces the subtotal. Forwarding a child's usage does not
charge it again; independently reported equal amounts still count twice.
At the parent result's `message_start`, commit nested records and usage,
including for a launch receipt. `codemode-usage.ts` bounds the drain of
pending model work and accounts for late charges. Pi's `appendUsage`
records later `bash`, `codemode` or `nested` charges without modifying a
committed message or adding an assistant turn.

**Terminal delivery.** `session-jobs.ts` rechecks the original binding
after settlement or compaction. `job-events.ts` builds one terminal frame.
Write `pi-n:background-result` or `pi-n:background-stop` with native IDs
before emitting its display copy and scheduling any wake. The first valid
terminal matching job ID, call ID and tool wins in log order, even if it
precedes the launch receipt. A hidden message acknowledges notification;
it is not another terminal.

On cold start, a retained, unacknowledged result supplies reviewed text
in place of a stale receipt. It does not rerun the tool, send a second
wake or charge a fork. Rebinding the same manager is not a cold start.
`backend/src/engine/tool_output.rs` projects terminal evidence for live
RPC and forks. `src/services/toolOutcome.ts` distinguishes receipt,
execution result and edited body. Each has a separate hydration key.
Loading content cannot change the verdict, process facts or duration.

### Pi compatibility boundary

The `pi` gitlink and [Pi lock](../../engine/pi-lock.json) pin the upstream
source. The CLI uses private host module URLs; extensions receive the
original SDK. `scripts/pi-cli-graph.mjs` traces CLI and service imports
during `pi:adopt`. `loadHostCli` checks locked redirects and removes the
resolver before execution. A new lazy edge needs review because it may
load after removal.

| Binding under `engine/` | Reason for the boundary |
| --- | --- |
| `pi-compat.ts` | Shared SDK, tools, keybindings, guarded output, MCP validation and loader imports. Prewarm shares imports, not factories, client instances or extension state. |
| `pi-storage-compat.ts` | Pi path semantics and validation under its settings lock without session startup. |
| `pi-output-compat.ts` | Per-invocation Code Mode and MCP text spill observation. The original Pi writer owns all file I/O. |
| `pi-provider-compat.ts` | Catalog and readiness without the session SDK or TUI. Device ID and ACP discovery load settings on demand. |
| `pi-session-compat.ts` | Instance hooks for queues, loadouts and nested dispatch. `host-session.ts` supplies the bound actions to adapters. |
| `pi-transcript-compat.ts` | Read-only discovery, ACP replay and portable export without writable admission. |
| `pi-history-compat.ts` | Isolated writable manager, file admission, branching and draft identity. ACP gets narrow writer or fork operations. |
| `pi-cli-compat.ts`, `pi-host-urls.ts` | CLI setup, settings checks, managed packages and isolated constructor identities. |

The exceptions checked by [architecture metrics](../../scripts/architecture-metrics.mjs)
are scoped to an operation and Pi member, not an entire module. Use public
operations when they provide the same guarantees.

| Private access | Behavior required from a public replacement |
| --- | --- |
| `AgentSession._preparePromptAndToolLoadout` | Project the final declarations and executors together after extension edits, including continuations. |
| `Agent.createLoopConfig`, `AgentSession._startRun` | Observe actual drains, abort without a final poll and deliver prepared priority input without rerunning hooks. |
| `AgentSession._queueSteer`, `_queueFollowUp`, `_startRun` | Cancel after auth and lane selection but before publication or run start. |
| `AgentSession._steeringMessages`, `_followUpMessages` | Recall by occurrence while preserving display, images, custom messages and sibling order. |
| `AgentSession._emit` | Publish child events and bind receipts after edits but before subscriber fan-out and persistence. |
| `SessionManager._setSessionFile`, `_loadEntries`, `_rewriteFile` | Validate owners before file repair and supply branch metadata before the first flush. Fence both rewrites and the public `_persist` append path on a retired host manager, including calls captured before rotation. |
| `DefaultPackageManager.getLegacyGlobalNpmInstallPath` | Resolve managed packages without a global npm fallback on the host constructor. |

`bindPiQueue` publishes the binding only after all hooks install. A failure
unwinds in reverse order, restoring descriptors only where the binding
still owns them. Public method overrides are reviewed separately.

The workbench composes a new `ExtensionUIContext` per runner instead of
patching Pi's RPC context. Startup prompts release their temporary stdin
reader on handoff or replacement. A bind or reload can only activate or
release its own editor. A rejected startup disposes its components, even
when the next binding is already running.

The [virtual terminal](../../engine/virtual-terminal.ts) is the only adapter
that delegates to protected Pi renderer hooks. Within Pi's scheduled frame,
`createSessionScreen` calls `super.resetRenderState()` and `super.doRender()`
so a reconnect can start with any frame, including the hardware cursor
column missing from the public snapshot. A public replacement must preserve
frame throttling and capture the full paint without scheduling a second one.
The check reviews subclass overrides separately from writes to Pi objects.
Only direct calls to the two protected methods are permitted, not renderer
state access or extracted methods. Terminal start and stop own input
availability; the screen's start hook prevents a retired generation from
reattaching its process listeners or painting over its replacement.

### Session policies

**Reading Pi history.** `SessionManager.open` can modify a file. The
read-only adapter instead validates a fixed-length view on one descriptor
before constructing an in-memory manager. After a mandatory valid header,
non-export reads can skip blank or unparsable body lines and accept a
complete final entry without a newline. Surviving entries need unique
IDs and valid parent chains. Portable export requires the owning Run,
a final newline, valid entries and at most 64 MiB. ACP checks session and
project on the opened file, uses `getBranch()` for display and
`buildSessionContext()` for effective settings.

**Direct branch cache routing.** A Direct → Direct fork records the source's
effective Codex route in `piNCodexAffinity` before assigning a new session ID.
Nested branches can reuse the route after the original Run is deleted.
Compile transfers and worker recovery forks drop it. Only the official Codex
Responses endpoint receives the route as `session-id` (SSE or WebSocket).
The local session, socket pool, continuation, `prompt_cache_key` and
`x-client-request-id` always belong to the child. This is a routing hint,
not a guarantee of a cache hit.

**Settings.** Pi can consult `sessionDir` before project trust. Validate
global settings and directories before CLI startup, and project settings
against the bound project when approved. Recheck bytes under the storage
lock before writing, including reload and device ID creation. Provider
sign-in uses global settings.

**Model selection.** `model-config-overlay.mjs` merges provider fields and
overrides recursively from Pi-validated snapshots of the default layers.
A local Pi definition replaces a Piⁿ model only within the same provider
and for the same type and ID. Missing type means `chat`; images and
classifiers can share its ID. This rule applies to `providers.<id>.models`,
not other arrays. Changed inputs stop loading; Pi diagnoses invalid layers
at their original paths.

Discovery and authentication use `createProviderRuntime`. The execution
adapter additionally projects model readers after Pi resolves overrides
and applies request-time cache policy. `model-context.json` minima apply
only to chat models from listed providers. A display ID or context window
alone establishes neither model type nor provider.

## Admission, storage and settlement

### Database admission

The data-directory owner initializes `events.sqlite` once per lease.
A recorded startup selection must point to an initialized store. A missing
or truncated selected database is an error, not a request to create one.
`Store::open_writer` and `open_reader` open existing databases; neither
creates a missing one. Run stores use `application_id=PINR` and
`user_version=1`. The singleton `transcript_format` row separately records
the transcript `version` and exact `schema_id`. Run checkpoints also use
`formatVersion: 1`. While V1 is under development, the schema fingerprint
still distinguishes incompatible database layouts.

[Schema admission](../../backend/src/store/schema.rs) builds an in-memory
reference using the initialization SQL. It hashes sorted table, index and
trigger definitions with normalized line endings, excluding SQLite internals
and data. Review SQL changes against [store-schema.lock](../../store-schema.lock)
independently of HTTP and execution bindings. `npm run api:generate` reports
the candidate digest; `npm run api:check` verifies the reviewed lock.
SQLite's schema change counter only invalidates checks on the same connection.

| Condition | Behavior |
| --- | --- |
| Incompatible database identity, a different well-formed schema ID, or an unstamped Run header with intact catalog anchors | Startup reports the incompatibility and selects separate storage. Direct opens refuse the store. Preserve the original. |
| Missing format row, malformed digest, unsupported transcript on a matching schema, or missing or altered required object | Stop admission. Do not repair or silently select empty history. |
| Incompatible preference | Use the current default for that field and retain compatible fields. Use all current defaults for an incompatible document. |

`store/settings.rs` keeps global Run defaults and the Compile visibility
preference in an optional singleton. A new database has no saved row.
Switching stores switches these preferences. Clearing history retains them;
external `config.json` files stay untouched.

For `save_config`, prepare any Run model event under the Run lock. Merge
defaults and omitted UI choices in the write transaction. Commit settings,
any event and the compact HTTP receipt together. Preferences alone do not
advance the Run cursor. Prewarming and subsequent automatic approval are
separate effects.

### Checkpoints and event integrity

On a normal Run load, **full replay starts only if there is no checkpoint**.
[Checkpoint decoding](../../backend/src/store/checkpoint.rs) validates the
format, state and checksum. The checksum covers the exact JSON object
before the checksum field was added. The store verifies the Run ID and
the event at the checkpoint sequence. An invalid or unsupported checkpoint
stops the load. Report the error and preserve the original.

A valid checkpoint supplies state through its sequence. Reduce the suffix
and restore log lengths in the same SQLite read transaction. Detailed
history keeps ordered events and rebuilds accounting once. Metadata reads
can project state without retaining event copies. Shadow retention reads
only the covered heads, feedback and passive input it needs plus the
suffix. That reduced history is not a conversation transcript.

A periodic checkpoint at the same event sequence can skip recoverable
byte-only changes. First output, PID or metric changes invalidate the
shortcut. A failed save does not mark the sequence clean.

`store/images.rs` stores image data strings over 4 KiB once per Run in
`event_images`. The storage codec alone replaces `data` with a
`piNImageBlob` reference. Blobs and referencing history share a transaction.
Full replay verifies the bytes and counts them toward replay weight.
Copying event rows alone loses this evidence.

`run_heads` records the first and last sequence and event count per Run.
The database owner checks it against the covering event index at admission.
Missing, extra or inconsistent rows fail validation without backfill.
SQLite triggers update heads in the event transaction. Event repairs and
out-of-order inserts invalidate covered checkpoints and metadata.
Replacing log or image bytes can leave both sequence and length unchanged,
so readers also track repairs.

### Dependency dispatch and publication

[CompiledGraph](../../backend/src/compiler/compiled.rs) owns the normalized
graph, execution layers, terminal nodes, parent and child indexes and feedback
routes for one revision. Parent order follows the original edges. Each
scheduler pass combines those indexes with current writer and workspace facts.

A graph change carries its validated artifact through the SQLite transaction.
The reducer installs it only after commit, so a rollback leaves the previous
revision available. A Planner turn pins the original artifact and can reuse
it for an identical normalized graph. Approval, revision impact and active
writers still require validation at commit. Journal replay rebuilds the
artifact from graph events. Checkpoints restore the indexes from the saved
graph and plan. A restored plan cannot authorize a new graph edit.

Compile schedules ready nodes as inputs and slots become available.
`scheduler/batch.rs` and `scheduler/dag.rs` rank work from one observation.
`server/driver.rs` obtains workspace facts, runs probes, launches workers
and commits results. A busy directory or pending probe calls for waiting,
not a new scheduling loop.

**Intent and placement.** `model/turn.rs` fixes the turn's intent when
`Started` claims its messages. A message's `source_direct` records standalone
intent; `Job::in_source()` describes the actual checkout. A standalone
turn can therefore use a private workspace. It does not consume graph
dependencies or reviewer verdicts. A retry retains the original intent.

| Placement | Inputs and effects |
| --- | --- |
| Shared (default when omitted) | Work directly in the bound source. Writes are visible immediately and are not rolled back on worker failure. A completed execution, not a private content head, identifies its result. |
| Private | Compose a pinned source snapshot with sealed input heads and the corresponding environment. Results reach source through publication. A retained retry needs its own prepared work. |

`DispatchTarget` authorizes placement. `WorkspaceInput` selects source,
previous work or dependencies. `WorkspacePlan::resolve` checks physical
ownership. A change in actual placement invalidates an old head; spelling
out an unchanged default does not. A pending private result retains its
placement until resolved.

After delivery, a standalone history edit uses current project files.
Explicit private placement builds a fresh slot with the Run environment
baseline and forks only the node's history. For an in-graph private
transfer, pair the writer's sealed result head with its result environment,
or its prepared input and environment if unfinished. A same-session cut
retains its earlier input. A directory left on disk grants no handoff.

**Readiness and preflight.**

1. Dispatch and per-node Continue share `Snapshot::unready_graph_inputs`.
   A completed node can still depend on provisional files from an unfinished
   ancestor. A targeted retry can unblock new consumers without restarting
   completed children or retrying their failures.
2. Rank before requesting write-back. Only shared consumers inside the
   available slot window request missing private inputs and ancestors.
   Account for ranked private preflights and shared consumers waiting only
   on active write-back. Independent private work can fill remaining slots.
   A lower-ranked source job can fill a disk-limited slot only if its
   inputs are already in source.
3. Private preflight runs off the dispatch thread. A stale probe may still
   occupy resources until it drains, but its result cannot constrain a
   newer Run, epoch, mode, Planner attempt or event generation. Recheck
   edits, pause state, repository, heads, space and slot ownership before
   admission. If source refresh fails, reconsider independent sealed inputs
   with their own disk reservation and keep the previous snapshot.
4. `runtime/execution/admission.rs` prepares the job and matching event
   batch. Persist each `Started` before admitting the next sibling.
   Launch already admitted jobs even if a later admission fails, propagate
   durable blocks and rank again. Each job carries the owned
   [execution plan](../../backend/src/runtime/plan.rs): session origin or
   fork, prompt or continuation, workspace placement, environment inputs
   and launch requirement. A clone carries no right to consume a Host.
   The job's parent heads are authoritative, including an empty list
   after publication. The driver neither rescans graph edges under the Run
   lock nor supplies node names as an alternative set of checkout inputs.

**Worker handoff.** The [worker](../../backend/src/runtime/worker.rs) checks
the admitted path first. Managed workers and the [result runner](../../backend/src/runtime/result.rs)
then enter the same [environment scope](../../backend/src/environment.rs).
Persisted requests remain readable independently of the host. The scope
validates the entire policy before running a device probe. It applies
[native limits](../../backend/src/environment_resources.rs) to the current
thread and acquires GPU leases in a stable order without changing CUDA
visibility order. The worker keeps these limits and leases through all four stages:

1. `Work` inspects the physical slot. A retained
   checkout must still belong to the original writer. It cannot fall through
   to composition. [Environment preflight](../../backend/src/runtime/worker/managed.rs)
   validates the selected input before [checkout](../../backend/src/runtime/worker/checkout.rs)
   and materializes it against the resulting head.
2. Only a successful one-shot `Prepared` callback yields the prepared work.
   The [writer handoff](../../backend/src/runtime/worker/session.rs) then
   forks or verifies the transcript and records the feedback cursor. Neither
   step is evidence of delivery.
3. Only `BoundTurn` can take the Run-owned launch and invoke Pi. It consumes
   that right once. A rejected preparation or changed writer cannot take it.
4. An `Answer` is not a completed node. [Settlement](../../backend/src/runtime/worker/settlement.rs)
   verifies ancestry, discovers live scopes, snapshots private files and
   seals managed results. Only then can the driver commit success.

**Node turns and delivery.** A conversation owns the Pi file. A turn owns
one immutable input batch and a generated UUID, independent of the worker
execution ID. Admission persists `NodeInputBound` with its `turn_id`, channel,
text, attachments and literal-slash intent. Only an expanded batch gets a
new ID and claims the queue suffix. `NodeInputRetried` references the same
payload by ID with a new attempt and cursor. `replay_of` records the previous
attempt for editing and provenance; it never determines the turn ID.

`model/node_turns.rs` folds the same events on live commits and replay.
The projection stores journal positions rather than copies of messages.
`Snapshot::opening_claim` follows the original message claim or the Direct
opening's retry chain. Recovery and dispatch use the same claim, separately
checking the live capability and any late receipt from that exact writer.
Checkpoint restoration folds the retained prefix as well as the suffix.
The database enforces one payload per turn and one binding per dispatch.
The journal pairs each binding with the matching `Started` in the same
transaction. Only a new binding can claim queue entries; a continuation
or exact retry cannot consume them. Competing retries cannot take the
same deferred input. If an existing writer or fork source is unavailable,
admission stops before claiming queued input.
Empty continuations advance the active session without claiming a new
input. An attempt's failure kind, PID and output length do not drive
delivery, and recovery does not parse worker logs.

| State | Authority |
| --- | --- |
| Pending | Binding or retry committed with `Started`. Workspace preparation is not delivery. |
| Observed | `NodeInputObserved` records Pi progress with the first relevant output. It can block replay but is not a receipt. |
| Deferred | `NodeInputDeferred` commits with `Failed` if delivery is absent or uncertain. |
| Delivered | `NodeInputDelivered` records a matching Pi turn receipt, including late delivery. |
| Completed | `Finished` closes the turn, including a successful continuation. |

A saved Pi invocation is not a replayable user prompt. Its `Invalidated`
event records `prepared_session` with the submission's request ID, not the
native payload. The queue sequence links that event to the original
`Started`; retries follow the immutable turn's payload. The Run keeps one
non-cloneable launch per affected node, pinning the service until the last
launch leaves it. Only the matching prepared worker may take the host.
Do not merge a suspended call into a batch or move it to a fork. A previous
turn can be unread even with an empty FIFO. Reconcile its writer before
committing the new call: refuse a required replay and include a verified
late receipt in the claim transaction. Without the live host or delivery
evidence, refuse replay rather than use the title.

For a native Direct, node or Planner trigger, Pi may persist a `custom_message`
instead of a user. The queue binds the actual trigger object until
`message_end`. After listeners return, the isolated manager stamps the
synchronous append with `piNCustomTurnId` on the entry, never in its
content or plugin details. This is the same immutable turn UUID. Only a
native claim permits this receipt, at its recorded byte cursor and on the
active branch. A provider failure after this append can resume without
running the plugin again. A custom message alone proves nothing.

The adapter rejects duplicate in-flight and persisted openings, including
deferred prompts during `agent_settled`. An extension can rewrite content
but cannot transfer the private identifier. User and feedback receipts
(`piNTurnId` and `piNFeedbackId`) are disjoint and stripped before model
and display projection. Feedback also pins its post-fork file boundary
to the current execution; that launch ID is not a turn ID. A queued
Planner steer has its own request ID, not the Planner opening's turn ID.

**Recovery decisions.** A request to continue is not proof that Pi
received a prompt. [Recovery](../../backend/src/runtime/execution/recovery.rs)
selects a writer for the requested node. [Writer evidence](../../backend/src/runtime/execution/retry.rs)
distinguishes an existing history, an opening that never created a writer,
and a fork that must be rebuilt from its original anchor. Keep these
questions independent:

- The session follows its verified history. A recheck can fork a reviewer's
  conversation without inheriting its directory.
- The workspace follows its own prepared attempt. If a fork failed after
  preparation, a retry can preserve that attempt's dirty files while
  forking the original conversation again.
- The input follows the immutable turn owner. Keep a borrowed reference
  until placement succeeds. An empty continuation cannot consume queued
  messages. If an old receipt arrives before the next admission, commit
  that receipt before binding only the remaining new input.

[Delivery reconciliation](../../backend/src/runtime/input/delivery.rs)
checks the receipt at the correct writer cursor even after
delivery. The same suffix reader checks both channels: exactly one
opening receipt must remain on the active path to Pi's current leaf.
Steers may follow it without acquiring a second opening identity.
A conflicting row, missing confirmed receipt, progress without a
receipt, or broken replay edge fails closed. A late matching receipt
prevents replay; the worker rechecks the writer seal after preparation.
A missing writer with prior activity blocks retry before a new attempt
can claim messages. A never-created opening or fork can be rebuilt.

`model/recovery_hints.rs` indexes the active attempt and its blocking
evidence for both commands and browser hints. A composition block must
follow the matching failure or come from the failed Merger for that node
revision. Equal diagnostic text cannot restore replaced evidence. A new
block before dispatch can revoke the previous Merger's authority even
when the node revision and checkout have not changed.

Manual resolution and Merger completion repair a single node's inputs.
Neither is a task result. Keep downstream results and independent failures
until the repaired task finishes and its output can be compared with the
original baseline. A private resolution retires that node’s failure, not
the receipt of a failed write-back on another branch. Retrying publication
replaces the receipt even when the same heads are selected.

**Source capture.** A shared parent finishing after capture requires fresh
source for its private consumer. `GraphRevised`, `ManualGraphRevised` and
`PlannerTurnAborted` invalidate source snapshots for fresh work: a Planner
can write files even if its revision never commits. Retained retries keep
their prepared inputs.

`engine/source_write_gate.rs` reports busy transitions per writing turn.
A background launch receipt does not end the write. A turn can release
only its own contribution. The cooperative wait excludes the reader's own
Run, not anonymous writers. It does not lock out future writes.

`workspace/snapshot.rs` and `graph_merge/publication.rs` share the capture
loop in `source_capture.rs`. Only an observed `SourceError::Changed`
retries capture. The four-second writer wait is a single budget across
attempts and publication verification. Cancellation, a diagnostic or a
failed lease is not a changed-source observation. Publication has a
separate pre-apply retry, not a restart after installation begins.

**Write-back.** Commit exact heads and requesting node IDs before starting
publication. `BatchHandoffRequested.consumers` lists the selected shared
readers, including repair targets. An empty list means settlement; an
absent field is invalid. Later completions and retries cannot expand the
set. The Merger sees the recorded readers, not all downstream nodes.
Source writers and overlapping consumers wait; disjoint private work can
continue. Resolving another checkout preserves an existing failed handoff.

A live graph edit removes demand from invalidated readers, not unaffected
readers of the same input. At settlement, select eligible terminals first,
then their ancestors. This excludes an intermediate result needed only
by a discarded branch. An independent standalone follow-up can deliver
even if another conversation failed.

`graph_merge/publication/journal.rs` binds a delivery attempt to its
SQLite start. Reconcile the journal with branch, HEAD, index and working
tree; a directory name is not evidence. Restart does not repeat checkout.
A confirmed unborn branch can lack a commit but still requires branch,
index lease and byte checks. The shadow repository tracks the last input
as merge base. Capture and publication do not create the user's first commit.

### Feedback

A review edge alone is not a dependency. `scheduler/feedback.rs` protects
consumers from stale pending verdicts. A rejection with remaining budget
holds the affected subgraph until writers drain and any publication using
those results commits. Acceptance or an exhausted edge does not invalidate
the subgraph.

A worker return identifies its admitted execution. Runtime reads placement,
revision, lineage and prepared inputs from that execution, never from a
returned copy. A workspace conflict commits `Failed` and `Blocked` together:
recovery must not see the failure without the evidence that owns the block.
Merger failure text and its terminal also share a transaction. A rollback
preserves real output without appending a diagnostic for an uncommitted event.

The synchronous feedback callback acknowledges the recorded UTF-8 range;
it cannot invent a verdict or substitute text. The reviewed execution must
precede the sender. A new sender does not inherit pending work merely
because both returned the same head. Pause and Stop defer application,
and a blocked node can still have a live execution draining its slot.
Before signalling writers or committing a batch, both callback and
driver paths check the logged verdict of every current member, including
acceptance and budget exhaustion. A mismatch leaves the batch pending.
Replay agreement alone cannot validate a separately stored transcript.

`runtime/feedback.rs` records sender execution IDs, heads, conversation
anchors, budget consumption and invalidation in one transaction. Private
repairs compose pinned heads, not live reviewer directories. Ready shared
targets request write-back. Pins survive retry and retire on success or
invalidation. A successful private repair records the contributing
reviewers so delivery protects their results.

A feedback notice supplies the template only for the first dispatch.
Subsequent attempts use the same turn journal and receipt checks as Direct.
A human follow-up after a delivered notice has its own user-channel ID.

Keep user input separate from reviewer instructions. Removing a reviewer
retracts its instruction and input, retaining other reviewers in order.
Planner `read_graph` and event replay use the same withdrawal plan. Preview
uses the candidate's affected writers but never spends or refunds budget,
retires an execution or takes a queued message. A live repair or composition
Merger still owns its node. Preview cannot restore a prior result until
that writer drains and the revision can commit.
A partially prepared checkout containing a retracted input cannot resume.
Before invalidation or reviewer withdrawal restores a claim, reconcile
late receipts in the same transaction. Only undelivered messages return
to the queue, in order with their identities and attachments. Withdrawing
all reviews before any repair starts can restore a completed join. Queued
questions are ordinary follow-ups, not reasons to keep a withdrawn recheck.
An old result remains provisional until its follow-up finishes. Dispatch
and delivery still wait for the input, and a changed result invalidates
consumers. Once a repair starts, even a failed attempt can leave writes
and the join must be rechecked.

### Private checkout storage

`workspace/roots.rs` and `workspace/discovery.rs` choose storage.
`workspace/checkout/` checks admission and source identity, materializes
the checkout and composes inputs. Keep repository leases through the
stages using the protected objects.

`large-files.json` and `cow/` are disposable copy hints, not snapshot
evidence. Slots cannot share writable inodes. Native cloning needs support
on both hops from source to view to checkout. Otherwise sparse copies can
use allocated ranges; dense files may require a full copy.

Probe temporary copies outside the Run lock. Under the slot Git lease,
prime regular paths against pinned object IDs. Only a successful Git
refresh permits a reduced space estimate. The final space check, forced
checkout and project-view validation still apply. A rejected allocation
drops provisional files without destroying a recycled slot's ready marker.

### Worker and Hook settlement

The [driver](../../backend/src/server/driver.rs) reserves a single Run
under its mutex, but launches and waits outside it. Runtime returns a
`DispatchPass` containing the committed jobs, their baselines and a separate
decision to wait, refill or halt. A later admission failure cannot discard
the committed prefix. Only the scheduler assigns node slots. The driver
tracks node executions, outstanding private probes and the publication
attempt separately until it accepts their completions.

The driver's [preflight registry](../../backend/src/runtime/preflight.rs)
is the single record of outstanding private probes for both scheduling
and drain. A launch offer borrows the registry. Only a successful spawn
registers its immutable request. Even a panicking worker returns that exact
identity; a different request with equal inputs cannot release the flight.
Runtime rechecks the Run, epoch, graph and physical inputs before admission.

A private admission carries its events, source and disk reservation together.
Only the selected batch receives them. The unclaimed environment guard owns
the new manifest, never shared blobs, until a matching baseline commits.
Every pass finishes outside the Run lock, including pause, Planner hold and
halt. Unconsumed results and manifests are released there, without waiting
for unrelated workers or publication to drain.

Completions enter the queue before the wakeup. The driver checks the
queue, the work generation and the Planner hold under the signal mutex,
then releases it before entering Runtime. Planner release notifies the
waiter even if no work was scheduled. It does not create another scheduling
request. Review and final cleanup require an empty pass with no outstanding
workers and no newer wakeup.

Runtime owns a separate change generation in `runtime/changes.rs`. It
advances on committed non-output batches, projection replacement, owner
transitions and cancellation or uncertain writer results. Output-only
batches and driver work requests do not advance it. Capture the generation
under the Run lock before checking live owners. Release the Run lock
before waiting; a change during a slow progress write is already visible
when the observer returns. Never acquire Runtime under the signal mutex.
Published result launches use the same signal with a two-second deadline
only during completed-driver teardown, then recheck identity and ownership.

A Planner revision does not wait on the driver's work queue. A worker
receipt is too early: the writer still owns its inputs until the terminal
batch commits. Each wake rechecks the Run, Stop
and `RevisionPlan::gate` before taking the source lock. Commit rechecks
the gate again under both locks. Neither waiting nor notification
requests another dispatch.

If a terminal cannot be saved, the live Runtime marks only that writer
ID as unconfirmed. An affected revision fails without resuming its
scheduling pause; unrelated graph changes can still pass the gate.
A durable terminal or replacement projection retires the hint. A driver
that retires with publication still pending cannot authorize a retry:
the Planner returns a verification error and leaves the delivery intact.

**Merger ownership.** `graph_merge/merger.rs` distinguishes node
composition (including its actual revision) from publication. Both use
the same Pi turn and checkout validation as a continued repair. A new
execution ID identifies each continuation; the original session ID owns
the Pi history. Only the first launch gets a new Merger system prompt.
Validation retries keep the original incoming head and conflict paths.
A private repair cannot silently become a source follow-up if its Git
input is missing or changes between admission and launch.

`server/controls/merger.rs` evaluates the same route before Git inspection
and under the admission lock. A new publication transition invalidates
the selected target even if its status and heads match. A rename does not.
The worker holds cancellation through execution, returning one result
after the Git view closes. `runtime/merger.rs` rechecks Stop at the terminal
commit. If success rolls back, record a persistence failure rather than
waking the repaired node. An inline caller must also stop composing.
Repairing a failed publication does not authorize write-back: that still
requires an explicit publication retry.

**Publication ownership.** `runtime/publication/attempt.rs` binds one
`PublicationStarted` sequence to the data directory, Run, repository and
heads. Capture, retry and cold verification check the same project binding.
`server/publication_driver/worker.rs` freezes the source binding, diff bases and
Merger context at dispatch. It checks live writers and obtains environment
metadata and exclusions under one Run lock, then installs outside that
lock. Each Merger and its events must still belong to the same attempt.

An installed marker must match the prepared result before the worker
saves the authoritative change summary. If that save fails, explicit retry
can finish bookkeeping from the retained installation without overwriting
subsequent edits. For files alone, record completion evidence bound to
the exact SQLite start. For a managed result, commit its checked launch
descriptor and delivery together; Git cannot reconstruct that descriptor.

If SQLite does not acknowledge the transaction, Runtime fences that start
before the worker returns. Drain committed peers but do not dispatch new
work, record a publication failure or restart checkout, even on a later
driver request. Replacing the projection with the same outstanding start
does not release the fence. Cold recovery verifies the original evidence
without replaying installation. Only confirmed success permits cleanup.

Transcript writers batch bounded work and flush before completion. On
persistence failure the driver stops admissions and drains outstanding
acknowledgements. `Service::commit_worker` commits events, logs and
ownership under the Run mutex, then releases it before merging derived
file summaries. Delayed sidecar writes recheck the cache generation
under their own gate. Publication still requires its authoritative summary.

`server/run_lifecycle.rs` reserves the next driver or seals the matching
Hook outcome under the Run lock. A failed seal freezes its status and log
boundary in `outbox_pending_seals`. The watcher retries seals, delivery
and acknowledgements in Run order with persisted backoff. Decode rows
independently: a null deadline in `outbox_faults` quarantines the faulty
delivery, not other turns. The receiver cursor and queue commit together.

## Concurrency and deletion

Child runtimes share a directory lease and `AppContext`. The process
directory and `RunRegistry` index weak owners. Only the primary holds the
hot service queue. `KeyedGates` shares lookup logic, not locks: Run
reservations, project bindings, sessions and checkouts have separate keys
and lifetime rules.

| Operation | Lock rule |
| --- | --- |
| Service lookup | Copy handles before releasing the directory or owner map. Do not hold those locks across SQLite, Git, network I/O or waits for another Run. Release the keyed lookup table before waiting on a gate. |
| Cold construction | Reserve the Run ID, then try the shared construction gate. A live owner switching identity tries the new reservation rather than waiting under its current Run lock. |
| Receipt publication and Run deletion | Order locks as Run → receipt publication → SQLite. The publication gate does not span command dispatch. Keep the receipt cache mutex out of I/O. |
| Source capture and approval | When both locks are needed in the driver, take the source lock before the Run lock. Revalidate the proposal after a wait. |
| Branch Fetch and Pull | Serialize by checkout. Pull then takes the source lock. Tracking-only Fetch has a 15-second deadline and does not hold a source Git lease over network I/O. |
| History clear | Take the exclusive construction gate and check live owners before deleting history. |

`server/run_cleanup.rs` removes a project's conversations, not its source
files. It takes the shared construction gate and reserves the project
binding exclusively **before** looking up Run IDs in SQLite. A new Planner
holds a shared binding reservation from before writing recoverable files
through `PlanningStarted`. A request marked `requiresPlanningStarted`
cannot be imported without that event.

Removal tries sorted Run reservations, replays cold histories one at a
time and tries live projection locks. Check ownership and activity for
every target. An ownerless history with a recognizable interrupted
writer can pass the activity check without starting recovery. Removal does not
start a service or append crash-recovery events to make history deletable.

Commit cleanup manifests, tombstones and deletions in one transaction.
A failed admission check leaves history intact. Release locks before process
teardown and filesystem cleanup.

## Streaming, storage and search performance

### Output and transcript reads

`engine/output_buffer.rs` immediately emits the first nonblank thinking
and text deltas separately for each message. Compatible later deltas
coalesce for up to 100 ms or 4 KiB. Lifecycle events and raw output flush
pending text. A single large provider frame is not truncated to that limit.

`store/logs.rs` inserts blocks of up to 32 KiB and extends a short tail
across commits only up to 896 bytes. Readers use UTF-8 byte offsets,
not row sizes. Diagnostics can be interleaved with JSONL. Bytes after
the final response marker remain visible but supply no tool, receipt,
accounting or file evidence.

`src/services/transcriptQueries.ts` checks the Run, attempt and role for
forward, tail, full and range reads. Summary and card projections retain
source offsets. Opening a card requests only its recorded ranges, batched
within Rust's count and byte limits, and requires a hydrated reply.
`useTranscriptHydration` keeps pending, failed and loaded bodies with the
mounted reader. Retrying a card does not move the page cursor or change
the branch boundary.

### Usage and context

Only contiguous committed prefixes advance incremental counters. A new
session, missing cursor, decreasing counter, changed duration, business
event or refresh-ledger change requires a full fold. Context follows
recorded session time with replay order breaking ties, not packet arrival.
An unknown context window stays unknown. Paging a transcript does not
update usage or the Run projection.

Pi initiates cache warming. The reader observes `usage/cache_warm` even
while parked. SQLite deduplicates by Run, session and Pi entry ID.
Resume reconciles saved entries without charging inherited history.
Background tokens contribute to totals, not the foreground cache-read
fraction, context size or assistant turn count.

### File changes

`file_changes/history.rs` supplies the same writer order, branch cuts and
publication spans to the Changes list and individual diffs. Merge Planner,
node and Merger evidence in durable order. Direct uses append order even
under clock skew. An explicit execution scope excludes Planner evidence
and can expose that attempt's full history after a branch cut.

A bounded prefix cannot use or populate a whole-attempt cache. If a
nonempty prefix cannot be verified within the 4 MiB summary budget, the
summary is incomplete. Do not substitute the current checkout.

`Coverage::merge` prefers a measured snapshot over the same writer's
tool log. Another writer's complete rewrite can supersede it. Resolve
publication evidence per path: a later batch may touch unrelated files.
A missing object is different from a verified empty diff. If a reclaimed
publication covered the file, the preview stays unavailable unless a
later complete write supplies the content.

### Readers, search and retention

Cache entries belong to a database generation, not just a path or event
number. The following limits describe the current implementation.
Estimated replay or retention weights are not process memory limits.

| Owner | Reuse rules |
| --- | --- |
| `store/readers.rs` | Lease connections exclusively. Keep up to four idle readers per directory. Check file identity, return no open transaction and allow another connection rather than waiting for a busy reader. |
| `server/run_queries.rs` | Share up to six settled projections per directory within a 32 MiB replay budget. Check visibility and revisions even on hits. Wait for same-Run replay outside the cache lock. |
| `store/conversations.rs` | Keep a sidebar summary per visible Run. Only recent or live entries qualify for bounded incremental replay state. Reassess unchanged entries too. |
| `server/search.rs` | Track freshness separately for each Run, execution and Planner log. Fill gates coordinate foreground and warmup work. Read rows and files, normalize and match outside the shared index mutex. |
| `cleanup/retention.rs` | Cache protected objects and views per Run within a 16 MiB estimate. Overflow disables reuse, not protection of omitted entries. |

Search reads the changed `run_heads` suffix and watermark on one WAL
snapshot. Only the index connection compares its own `PRAGMA data_version`.
Output can grow without a business event. Recheck Run revision and coverage
before returning or caching a hit. A gap, inconsistent byte count or early
EOF is not a complete match. Edited branches require only the retained
prefix. A new watermark cannot certify older log bytes.

Shadow cleanup refreshes changed heads, reconciles deletions and discards
cached rows on repair. An incomplete index needs a full membership check.
Resolve repository aliases again and recheck the watermark under the
repository's exclusive lock. Prune only from a complete, consistent set.

## Local latency and prompt cache diagnostics

Set `PI_N_RUNTIME_TRACE=1` on the backend. Compare records with the same
turn ID and account for their different clocks:

- `[Timing]` measures from engine launch to Pi's request hook, response
  headers and first provider stream event. It reports a process-local
  model pseudonym, prompt size and cached tokens, not prompt text, file
  contents, provider URLs or credentials.
- Browser `[TTFT]` measures from submission or graph approval. `domMs`
  follows the first nonempty Markdown commit. `paintEstimateMs` uses two
  animation frames, not a hardware presentation timestamp. Background
  tabs, stale history and tool-only turns yield no paint sample. P50 and
  P95 cover the last 100 observed turns per role and launch stage on the
  page. Correlation assumes a shared local clock.
- `[Dispatch]` and `[WorkerCommit]` separate lock waits and work from
  sidecar time. `[StoreWrite]`, `[Checkpoint]` and `[Replay]` distinguish
  persistence, encoding and replay. `[Search]` and `[HistoryCache]` report
  cache activity. `[SnapshotWire]` measures envelope size and encoding
  before HTTP transmission.

After building the local backend, `node --test scripts/prewarm-http.test.mjs`
uses a loopback model. `PI_N_PROBE_SCALE=1` adds synthetic history and a
larger project. `PI_N_PROBE_UI=1` adds Playwright through Markdown commit
and two frames. Prefix and key checks do not measure cloud cache hits.

### Performance probes

Run one ignored Rust test at a time with tracing off, for example:

```sh
cargo test --manifest-path backend/Cargo.toml --lib store::performance::streaming_baseline -- --ignored --nocapture
```

Compare repeated timings on the same machine and build profile. Use the
asserted results to check correctness; timings are observations, not
scheduling inputs or pass thresholds.

| Cargo `--lib` filter | Measures |
| --- | --- |
| `store::performance::streaming_baseline` | Incremental versus full accounting and checkpoint batches on in-memory SQLite, not disk latency or time to first token. |
| `conversation_projection_baseline` | Search and replay over synthetic Planner history with application caches cleared, not the OS file cache. |
| `cleanup::retention::bench::retention_scaling_baseline` | Catalog construction and retention refresh after unchanged, changed and concurrent Run writes. Excludes Git deletion and model calls. |

For `private_workspace_storage_probe`, add `--features fixture` before
`--lib` and `--test-threads=1` after `--`. Put the OS temporary directory
and `PI_N_DATA_DIR` on the disposable volume being measured.
`PI_N_REQUIRE_NATIVE_CLONE=1` rejects byte fallback. Use
`PI_N_EXCLUSIVE_CLONE_VOLUME=1` only on an otherwise idle volume; free
space reflects other writers too. See the [storage workflow](../../.github/workflows/workspace-storage.yml).

## Focused checks

Pick the smallest file or case that exercises the changed boundary.
`npm run test:list` lists suites. Use `npm run pi:setup` before tests
that need the pinned Pi sources. Examples from the repository root:

```sh
node --test --test-name-pattern="architecture boundaries" scripts/repo-contracts.test.mjs
node scripts/node-ts.mjs --test --test-name-pattern="snapshot deltas" scripts/api-protocol.test.ts
cargo test --manifest-path backend/Cargo.toml --features fixture --lib recover_stopped_
```

| Boundary | Targeted examples |
| --- | --- |
| Dependencies and Pi access | `scripts/repo-contracts.test.mjs`: `Run replay depends`, `scheduling decisions`, `browser HTTP and IPC`. `scripts/engine-boundaries.test.mjs`: `private Pi members`, `Pi inheritance`, `public Pi methods`, `CLI links follow`. |
| Store admission and integrity | Rust `--lib`: `store::schema::`, `store::settings::`, `store::checkpoint::`, `unsupported_checkpoint_is_reported`, `run_heads_`. |
| Controls, review and partial dispatch | Rust `--features fixture --lib`: `model::decisions::`, `capabilities::tests::`, `partial_graph_dispatch_drains`. |
| Snapshots and receipts | Rust `--features fixture --lib`: `browser_poll_`, `operation_receipts_`. `scripts/api-protocol.test.ts`: `Graph controls`, `a truncated 409`, `never infers admission`. |
| Connection and navigation | `scripts/desktop-api-transport.test.ts`: `desktop readiness`, `Tauri SSE`. `scripts/planner-handoff-ui.test.mjs`: `same Run already has a later revision`. |
| Queue identity and edits | Rust `--features fixture --lib`: `delivery_identity_sdk_branch_contract`, `recover_stopped_`, `inherited_edits_cut`, `server::planning_turn::replacement_tests::`. |
| Session and tool lifetime | `scripts/session-startup.test.ts`: `host installation rolls back`, `only a rejected reload`. `scripts/pi-compat.test.ts`: `late queue acknowledgement`. `scripts/tool-lifecycle.test.ts`: `tool lifecycle:`. |
| Tool results across live RPC, disk, forks and cards | Rust `--features fixture --lib`: `tool_outcome_sdk_rpc_branch_and_cards_agree`. `scripts/tool-result-policy.test.ts`: `changing Bash during`. |
| Publication, Changes and cleanup | Rust `--lib`: `unborn_publication_`, `deferred_sidecar_`, `workspace_deletion_`. With `fixture`: `search_and_publication_keep_only_retained`. |

For a public Run model change, also check the relevant external target
(`--features fixture` with `--test core` or `--test publication_state`).
Both link the library without unit-test-only implementations. For a new control,
exercise both reply/poll orders, a stale target and loss between commit,
receipt and display. Compare file lists and diffs on the same branch
before and after reload. For a new tool launch path, test both explicit
and steered handoff.

### Interpreting architecture metrics

`npm run architecture:metrics` describes source dependencies. `runtime`
follows outgoing binding edges; `runtimeConsumers` follows importers.
Reach includes direct neighbors. `browserPorts` counts distinct consumers
or dependencies, so combine sets rather than adding sibling counts.
`localRuntime` counts directed module pairs and cyclic components.
`piImports` distinguishes package roots from subpaths, not public from
private APIs. `replayImports` recognizes explicit Rust paths, not arbitrary
macros or filesystem effects.

These counts describe dependencies, not correctness or regressions.
For a suspected recurrence, record the invariant, minimal ordered inputs,
known passing and failing revisions, fix and focused test. Leave unknown
history unknown.
