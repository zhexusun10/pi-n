# Runtime architecture

Piⁿ is a local application. The desktop shell and the HTTP backend are separate processes. `crates/host` contains the shared lock, codec and PTY primitives, without importing either application. The shell adapts terminal events to Tauri and the backend adapts them to HTTP. Never include the other application's private source by path.

## Ownership and data flow

```text
React view -> feature action -> typed request -> command registry -> live Run owner
                                                       |                 |
                                     history query -> reader       SQLite COMMIT
                                                       |                 |
                                                projection <--- reducer + log cursors
                                                       |                 |
                                                full / delta       SSE wakeup hint
                                                       |                 |
                                         RunSnapshotStore <----- polling scheduler
```

`server/commands.rs` chooses service, read/write policy and handler together. `server::typescript_contract` combines its policy table with the Rust wire DTOs. The **actual** `SnapshotProjection` is also the generated browser type. Persisted checkpoints and events are not the browser schema. Run `npm run api:generate` after a wire change; `npm run api:check` detects drift. Browser compatibility with older sidecars is handled at the boundary (`src/types.ts`, `src/lib/runPhase.ts`).

`model`, `runtime`, `store` and `engine` must not import the HTTP server. Shared prompt markers and resource resolution live below the adapter. In the browser, services do not import views, feature controllers or React hooks; the workbench loader is owned by its hook. `src/app/` assembles subscriptions, while business decisions such as grouping and graph activity can be tested without rendering.

## Pi tool execution

- `engine/pi-compat.ts` binds one `engine/tool-execution.ts` pipeline per RPC session before `session_start`, including foreground-only workers with neither the timeout plugin nor Code Mode. Subscribers may precede binding. Rebinding reuses the owner; reload drains the old runner before installing the new one, retaining ID history. Each agent loop captures its mode and file-observation channel at admission. Switching out of RPC stops new admissions but keeps the old hooks until the last RPC loop, job and delivery finish. New non-RPC loops use Pi's native result handling even during that drain. Shutdown, disposal and failed initial binding release the hooks. A failed initial bind first cancels its own startup work without closing the registries needed for a retry. Use awaited session shutdown to drain child usage. Direct synchronous SDK disposal aborts jobs and snapshots stops before invalidating the extension API; it cannot collect later charges.
- `engine/tool-call-identity.ts` assigns each streamed block its own binding. Repair missing or conflicting dispatch IDs before the first `message_end` handler. After handlers clone, reorder or remove blocks, follow unique dispatch IDs. For collisions, reserve the original reference or its unique unchanged clone before allocating IDs to copies. If ownership is ambiguous, issue fresh IDs rather than guessing by position. Pi uses those IDs for pending calls, nested recorders, usage and persisted call/result pairs. Valid IDs reused across replies stay unchanged in history and provider requests; only display, permissions and evidence need session-unique aliases. Descendants inherit the parent's alias.
- `engine/tool-result-policy.ts` guards the Agent's result callback, standalone runner emissions and the entire nested `ctx.executeTool` result callback. The pinned `AgentSession._afterToolCall` adapter in `engine/pi-compat.ts` includes Pi's post-filter image normalization. Snapshot nested content inside the guard so a lazy text getter cannot throw later in Pi's recorder and lose usage. One async scope per invocation attributes thrown errors and Pi's reported `tool_result` errors, even during concurrent or reentrant calls. A filter failure replaces the final result with a generic error and the original usage. An ordinary tool failure is still a result; successful middleware keeps Pi's patch semantics. This protects final results, not progress events, separate diagnostics, independent logs or plugin side effects.
- `engine/steer-tools.ts` admits only pending top-level model calls for handoff. `engine/foreground-jobs.ts` transfers cancellation and delivery, not dispatch or filtering policy. The actual result keeps its original binding and runs through the same policy once; its receipt is not another result to filter. Nested calls still wait for their own results. A new Agent loop, including a custom wakeup, starts outside the caller's script and result scopes. This boundary and user steering do not require the optional queue identity adapter.

## Activity is not a permission

`Snapshot::activity_facts` derives durable observations. Do not infer all behavior from `phase` or a single `active` flag.

| Situation | Sidebar and polling | Other policy |
| --- | --- | --- |
| Graph revision while `completed`, `paused` or `awaiting_approval` | `plannerRunning` keeps the Run watched | Do not change the committed graph phase just for display. |
| `followup` or `completed` with a live task or Merger | `hasActiveExecutions` keeps it watched | Block removal until writers finish. |
| `dirty` node, no writer, paused | Idle | A pending invalidation can still protect the topology. |
| `launching_result` or active result | Live | Do not admit a graph revision while the result owns the workspace. |

The sidebar stores a lightweight summary for every visible Run. Incremental replay state is disposable: only recent or live entries qualify, with a hard count and cumulative reduced-input budget. Re-evaluate unchanged entries too. The byte weight is a proxy for replay cost, not a heap-size guarantee.

`run_heads` is a rebuildable index of the first and last event sequence and event count per Run. Schema admission backfills it for existing databases. SQLite triggers keep it in the event transaction; never populate it from the best-effort `run_metadata` table. Search reads the changed suffix and its watermark on the same WAL snapshot. Deletion, repair and out-of-order inserts invalidate that suffix. The same transaction retires affected checkpoints and workspace metadata because their sequence alone cannot detect changes to the covered history. Normal log appends, including UTF-8 tail growth, still require independent transcript freshness checks. Replacing committed bytes or deleting individual log blocks advances the repair counter, since both the event sequence and the transcript byte count can stay unchanged. A periodic shadow sweep may reuse its retention union only after checking the watermark under each repository's exclusive lock.

Shadow cleanup shares a disposable retention index across the lease's writers and cleanup readers for the same database file. Per-Run rows retain only the recorded repository, protected commits and retained views, with a 16 MiB estimated budget. Appends refresh the changed `run_heads` suffix; deletions reconcile membership and repairs retire all rows. An incomplete index (budget overflow or excluded Run) must reconcile every visible head on the next scan. Resolve repository aliases anew and recheck the stamp before using the union. Never prune from a partially refreshed index.

`AppContext` retains up to four idle read-only SQLite connections per directory. Check file identity before reuse and never return a connection with an open transaction. Scope history projections, poll versions, file-change pages and transcript offset caches to generation, not just a path or event number. Checkout is exclusive, not a wait queue: concurrent readers can open another handle and excess idle handles close on return. No directory or pool lock spans SQLite or filesystem work.

Settled history readers share an LRU of at most six projections per directory, with a 32 MiB estimated replay budget. They check the event and warming revisions on hits. Do not hold the LRU lock across replay or wait for a per-Run slot under that lock.

## Concurrency and deletion

- One data-directory lease and application context are shared by child runtimes. The registry indexes weak service owners; only the primary pins a small hot queue. The process directory holds weak references, never a strong path back to an owner.
- Never hold the directory or owner-map lock across SQLite, Git, waiting for another Run or network I/O. Snapshot the handles first. Cold construction reserves the target ID and **tries** the shared construction gate. A live identity switch must **try** the new ID reservation, not wait while holding its current Runtime lock.
- Full history clear takes the exclusive construction gate. Project removal takes a shared gate and tries sorted identity reservations for affected Runs. Replay cold histories one at a time. Under an identity reservation, only ownerless histories with recognizable interrupted writers may pass the activity check. Use their existing ownership evidence directly. Never start a Service or append recovery events just to delete history: a rejected or rolled-back removal must leave the original events intact. Try-lock live projections, validate ownership and activity, then commit cleanup manifests, tombstones and deletion in one transaction. Release locks before process teardown and filesystem cleanup. Never partially delete on a failed check.
- Transcript writers batch bounded work. A flush barrier precedes completion. On persistence failure stop admissions and drain pending acknowledgements. Publish observable state and wakeups only after durable commit. Outbox evidence is durable; SSE is not.

## Admission, storage and settlement

- Initialize the event database once per directory lease. Child projections and cleanup use `Store::open_writer`; history uses `open_reader`. Neither creates a missing database. The shared `AppContext` serializes the entire default-settings read/modify/replace operation. Take the Run lock before the settings writer, never in reverse.
- Project removal exclusively reserves the repository binding **before** enumerating Run IDs. A new Planner takes a shared reservation before writing recoverable files, through `PlanningStarted`. Requests marked `requiresPlanningStarted` are never imported without that durable event. Existing owners can finish planning or edit drafts on the same binding: the Run reservation and live-owner checks already protect them. New or changed bindings must still pass admission.
- `runtime/execution/admission.rs` binds each node’s session, workspace, inputs and environment to its `Started` event. Persist each ready node before admitting the next. A later failure must not strand the already committed jobs. Workers revalidate physical ownership before mutation.
- `Service::commit_worker` retains synchronous event, log and ownership updates but releases the Run mutex before merging derived file summaries. A delayed save rechecks the cache generation under the sidecar gate and captures current rows, not a stale copy. Publication still requires its authoritative summary before completion.
- `RunLifecycle` reserves the next driver or seals Hook evidence at the owner boundary, including after a committed failure. A failed seal update freezes its status and log boundary in `outbox_pending_seals` so later provisional evidence cannot overwrite it. The watcher retries seal, receiver and ACK failures in Run order with persisted backoff. Decode each message's bytes independently, not while collecting the SQLite batch. An `outbox_faults` row with a null deadline quarantines an undecodable delivery until history is deleted; it does not block other turns. The receiver cursor and queue remain one transaction.
- Set `PI_N_RUNTIME_TRACE=1` to compare `[Dispatch]` and `[WorkerCommit]` lock timings with `sidecar_us` and `[Replay]` duration. Timings are observational, not scheduling inputs.

### Dependency dispatch and publication

For new Planner graphs, `runtime/scheduler.rs` computes ready nodes and free slots. `runtime/execution/dag.rs` checks their inputs and ranks eligible work. Topology layers are not barriers. `ExecutionBatchStarted` records an admission pass, not a group that must finish together. Unannotated historical and imported graphs retain the legacy scheduler in `workspace_policy.rs`.

- `model/turn.rs` classifies the queued turn and freezes its intent when `Started` claims messages. The legacy message field `source_direct` records standalone intent. The worker's `Job.source_direct` describes the actual checkout. `dag_private_workspace` keeps an undelivered result private even if an edit normalizes an omitted workspace choice to `false`. Changing the actual placement invalidates the old head; spelling out a default does not.
- The scheduler omits incoming dependencies for standalone turns. A retry still releases dependency blocks on newly added consumers. It leaves completed children and their own failed attempts alone. `needs_writeback` checks a result against completed receipts. `results_covered_by` also accounts for a proposed receipt when preparing final delivery.
- Shared nodes read source directly. Private nodes compose sealed parent heads with a pinned source snapshot. A shared parent finishing after capture requires a new snapshot before its private consumer can run. Capture waits for source writers, not unrelated private jobs.
- The driver runs private preflight off the dispatch thread. It tracks each outstanding request until its completion and can admit a separate branch against sealed inputs. Capture and explicit source imports exclude source writers. With a source-independent environment, commit the snapshot before running the baseline probe so shared nodes can start. Recheck the Run, edit and pause history, repository identity, input heads, disk budget and slot ownership before admission. Discard stale results and provisional environment versions.
- If a source refresh fails, exclude nodes that need that refresh for one pass and recheck independent private nodes against their sealed inputs. Apply the slot limit after this exclusion. The fallback gets its own disk reservation and leaves the previous source snapshot intact.
- During a live Planner edit, omit write-back requests from readers the draft removes or invalidates. An unaffected reader of the same input retains its request. At settlement, select unaffected terminals first and then include their ancestors. This delivers independent branches without exposing an intermediate result used only by an invalidated branch.
- Manual insertion confirms each affected completed result by node ID, revision, head and latest non-superseded completed `executionId` in dispatch order. Shared repairs can reuse both revision and empty head. Reject an older client's confirmation without `executionId` if multiple completions match, even if an earlier completion was superseded.
- Rank ready nodes before requesting publication. Only shared consumers within the available worker slots request their missing private inputs and ancestors. Before filtering busy inputs, reserve slots for ranked private nodes already in preflight and for ranked shared consumers whose missing inputs are all in the active write-back. Independent private workers can fill the remaining slots. Disk backfill can use a lower-ranked source job only if all its inputs are already in source.
- The scheduler commits the exact heads and requesting node IDs together before launching the publication worker. `BatchHandoffRequested.consumers` lists the selected shared readers, including shared repair targets. An empty list means settlement; an absent field indicates an older receipt or a legacy batch. Neither a later completion nor a retry may expand these sets. The Merger prompt and graph projection use the recorded readers, not every downstream node of a producer. Resolving another node’s private checkout preserves a failed handoff and its retry record. Source writers and consumers of overlapping inputs must wait. Node retry controls and dispatch check the same workspace ownership and input pins, even during a write-back.
- After a durable admission block, propagate the failure and rank the remaining candidates again. If other jobs were admitted, the driver launches them before rechecking free slots, even when all of them use shared source. A busy directory or a pending preflight is not progress; wait for the owner instead of spinning.
- A shared writer has no content head. Its completed execution is delivery evidence for graph edits, even before the first private write-back. Treat an in-graph follow-up with a recorded baseline as a new input even if both heads are empty. Standalone turns after delivery have no comparison baseline. A private history edit at that point uses the current source snapshot rather than rewinding published files. At `Started`, index their execution IDs from the claimed turn or recovery directive, independently of the physical workspace. They consume neither graph dependencies nor review verdicts. A failed standalone turn does not block another conversation.
- A review edge alone does not hold ready nodes. A pending rejection with budget holds the affected subgraph until its writers drain and any publication using those results commits. Disjoint private repairs and rechecks can proceed during publication. Invalidation drops retries bound to the old inputs, even if the earlier session never started.
- Pin the execution IDs and heads of applied feedback senders on the repair target. Private targets compose those heads as required inputs, not live sender directories. Only ready shared targets request write-back. Retain the pins through retry and release them on success or invalidation. A revision that retires a reviewer also retracts its outstanding instruction and input. Use recorded byte lengths to preserve the remaining reviewers’ messages in order. Never resume a partial checkout that included a retracted input.
- While a repair is pending, keep user turns separate from reviewer instructions. If the repair is withdrawn after a preparation failure, restore its undelivered messages to the front of the queue with their original identities and attachments. A successful private repair records the contributing reviewer execution IDs on its result head so delivery protects those reviewers from deletion.
- When work settles, deliver outstanding results of completed branches. Exclude provisional graph results downstream of unfinished ancestors. A successful standalone follow-up can deliver its own files even if another conversation failed. Planner review requires full delivery and graph completion.
- All DAG turns retain claimed messages until delivery or terminal evidence. Invalidation before launch restores them in order. Overlapping repairs preserve a reviewer's pending sender notice unless its own target is invalidated. If all reviews affecting a completed join are withdrawn before any repair starts, restore its result in dependency order. Once an upstream repair starts, even a failed attempt can leave writes and the join must recheck.
- DAG checkpoints use format version 3. They preserve the scheduling mode across empty drafts, undelivered node messages and the previous completion state of rechecks. Rebuild older DAG projections from the event log. Historical batch and Direct runs continue to use version 1. Replay an unindexed batch checkpoint when a node ran more than once so a retry can recover its original intent.

### Private checkout storage

A view may carry `large-files.json` and a `cow/` directory alongside its checksum. These are disposable hints, not part of the snapshot format or evidence. Never reconstruct a retry from the live source or share a writable inode between slots. Source capture, view storage and checkout must support native cloning across both hops. For best results, keep them on one clone-capable volume. When cloning is unavailable, sparse copies use allocated ranges only, with at most 16 MiB of sparse seed data per view. Normal dense files still need a full copy on NTFS.

When full leases would limit dispatch, probe temporary copies outside the Run lock. The probe cannot waive the final space check. Under the slot Git lease a fresh checkout primes only regular paths with pinned object IDs; Git refreshes matching content. If the full tree would not fit, charge the remaining delta against free space after priming. A rejected allocation drops its provisional copies; a recycled slot keeps its previous ready marker. Always finish with forced checkout and the existing project-view validation.

To measure a volume, place the OS temporary directory and `PI_N_DATA_DIR` in disposable directories on that volume and run `cargo test --manifest-path backend/Cargo.toml --features fixture --lib private_workspace_storage_probe -- --ignored --nocapture --test-threads=1`. Set `PI_N_REQUIRE_NATIVE_CLONE=1` to fail on a byte fallback. Free-space deltas include unrelated writers; only use `PI_N_EXCLUSIVE_CLONE_VOLUME=1` on an otherwise idle disposable volume. The manual [storage workflow](../../.github/workflows/workspace-storage.yml) runs the probe on hosted macOS and Windows and on fresh XFS, Btrfs and ReFS images.

## Streaming, storage and search performance

The first nonblank thinking and text deltas bypass coalescing. Later compatible deltas share a 100 ms / 4 KiB window, with lifecycle and raw output as barriers. Bulk log inserts still use up to 32 KiB per row. Cross-commit appends only grow the last row to 896 bytes so a pair of UUIDs, record headers and the text fit locally on the default 4 KiB SQLite index page. Readers must use byte offsets, not a fixed row size. Check the WAL frame budget with `cargo test --manifest-path backend/Cargo.toml --test store_optimization small_output_batches_ -- --nocapture`.

New events and checkpoints store image data strings over 4 KiB once per Run in `event_images`. Only the storage codec handles the `{piNImageBlob: digest}` object in place of `data`. Inserts and deletion share the referencing history's transaction. Full replay verifies the bytes in the same SQLite snapshot and counts them toward the replay cache budget. Old inline events remain readable without a backfill; older binaries cannot replay new image references. Do not edit, copy or export raw event rows in isolation.

Live output advances foreground counters only for contiguous committed log prefixes. Session context is ordered by timestamp, then by the original Planner / execution / merger fold order, not by arrival. A new session, missing cursor, decreasing counter, changed duration, business event or refresh ledger change uses the full fold. The ordering index is derived and never enters the wire format or a checkpoint.

Checkpoint encoding borrows state and streams attempt metadata into JSON, staging nodes for the image codec. The checksum covers the exact object bytes before appending the checksum field. Readers also accept the previous canonical sorted-object checksum and fall back to event replay on damage. For early checkpoints without `latestSourceBase`, recover the last nonempty source reference from the covered event prefix before applying later events. Shadow retention projects the suffix without loading image blobs and reads only head, feedback and passive-queue evidence from the covered prefix. Never serve the reduced event list as conversation history.

A writer can skip a periodic checkpoint at the same business sequence when only output lengths changed. Replay restores those lengths from log tails in the same SQLite read transaction. First output, PID changes and metric changes retire that hint. Terminal writes still checkpoint; a failed checkpoint never marks a sequence clean.

Sidebar, search and workspace metadata readers use `project_event` for state transitions without retaining event copies or building usage totals. Full replay keeps the ordered event prefix available to recovery and rebuilds accounting once, using the latest summary for each Planner turn. Live writers still record each business event before notifying observers.

Foreground searches and warmup use per-Run, per-execution and per-Planner fill gates. Wait, read SQLite rows or files, normalize text and match immutable results outside the shared index mutex. Only the index connection observes `PRAGMA data_version`; never compare that counter across SQLite connections. A cold query lazily leases its own reader, rechecks the Run revision before publishing or returning a hit, and never stamps an older log prefix with a newer observed version. A fill must cover the observed prefix: reject gaps or inconsistent byte counts in SQLite and premature EOF in Planner logs, without caching partial matches. Terminal output counts also catch missing final blocks, including in imported conversations. Edited branches only require their retained prefix.

With `PI_N_RUNTIME_TRACE=1`, compare these metadata-only diagnostics:

- `[StoreWrite]`: writer `wait_us` and time in the write section (`write_us`, including SQL and commit). `count` is input events for event/log batches or affected rows for metadata/checkpoints.
- `[Checkpoint]`: serialized `bytes`, projection/encode/checksum `build_us`, or `skipped=bytes_only`.
- `[Search]`: foreground `hits` / `lookups` across Run, execution and Planner caches, index `wait_us`, and `search_us` after catalog filtering. `[HistoryCache]` reports a hit flag per lookup. Both `cache_bytes` values are estimated retained weights, not process RSS.
- `[SnapshotWire]`: JSON envelope size in bytes and `encode_us` before HTTP transmission, including unchanged, busy and error responses.

Run the provider-free probe with tracing **off**: `cargo test --manifest-path backend/Cargo.toml --lib store::performance::streaming_baseline -- --ignored --nocapture`. It compares the same 32 streamed records with forced full folds and incremental updates, asserts equal totals, and times 128-event batches including a checkpoint on in-memory SQLite. Compare medians and P95 from 20 post-warmup samples on the same machine and build profile. This is not disk latency or time to first token. Deterministic regression checks run separately with `cargo test --manifest-path backend/Cargo.toml --lib store::performance::`.

For long conversations, `cargo test --manifest-path backend/Cargo.toml --lib conversation_projection_baseline -- --ignored --nocapture` measures a cold user search (including the sidebar catalog) and a full replay without checkpoints over 256 synthetic Planner turns. It clears application caches, not the OS file cache.

## Local latency and prompt cache diagnostics

Start the backend with `PI_N_RUNTIME_TRACE=1`. `[Timing]` records are correlated by a random turn ID. Provider offsets start at engine launch and refer to Pi’s request hook, response headers and first provider stream event. A process-local model pseudonym, prompt size and cached tokens are reported when the text-bearing response finishes. No prompt, file content, provider URL or credential is included in these timings.

The browser console’s `[TTFT]` record for the same turn uses milliseconds **from submit** (or approval for a Graph node). `domMs` follows the first nonempty Markdown commit. `paintEstimateMs` uses two animation frames, not a hardware presentation timestamp. It excludes background tabs and stale history. P50/P95 cover the last 100 observed turns per role and launch stage in the current page. Browser and backend must share a local clock. A tool-only turn without text has no paint sample.

Build the local backend and run `node --test scripts/prewarm-http.test.mjs` for a loopback-only model. Set `PI_N_PROBE_SCALE=1` for synthetic 16 MiB history, 3,000 tracked files and (on Windows) two Compile nodes. `PI_N_PROBE_UI=1` additionally measures browser submission through a real Markdown commit and two animation frames with Playwright. Prefix and key checks do not measure cloud cache hits. Every node keeps its own Pi session and cache identity. The model picker’s Auto option leaves upstream compatibility settings untouched, including overrides in `models.json`.

Only Pi initiates cache warming. The output reader observes `usage/cache_warm` even while parked. SQLite deduplicates by Run, session and Pi entry ID. On resume the adapter reconciles persisted entries, excluding inherited history. Background tokens count in totals, not in the foreground cache-read fraction, context size or assistant turn count.

## Snapshot protocol

A wire version is opaque and scoped to a Run and backend lifetime. An event sequence orders durable content; the client revision fences simultaneous reads at equal sequence. A displayed Planner preview is **never** a delta base. Cold history has a separate version namespace and does not create a scheduler merely to read a settled projection.

Named `snapshot` metadata reads can request `withVersion: true`. A versioned reply uses the `snapshot_if_changed` envelope; a legacy server or a busy live owner may return plain metadata instead. Install a cursor only when the matching navigation read wins. A live preview overlays the durable base, and detaching restores that base locally. A busy poll never acknowledges a push or advances the watchdog; retry per Run after 50, 100, 200, 400, then 800 ms until a successful read.

Clients opt into `executionUpdates` on delta polls. The output cursor coalesces byte counts, PID and metrics for running attempts on a matching base. Validate both the collection index and execution ID, and reject duplicate or regressing updates. Older clients still receive full replacement arrays. Preserve that version for general deltas by layering the latest changed fields over the shared projection. Business changes and late logs for settled attempts retire the cursor: even a single byte can invalidate a recovery hint. General deltas verify the event prefix because later Planner summaries can change prior display fields. Send a full projection when the base, identity or prefix no longer matches. The client checks immutable event prefixes, graphs and node maps by their own identities and validates each appended event suffix, falling back to a full read on an invalid patch.

Runtime SSE subscribers share one immutable byte buffer per broadcast, with separate read cursors and bounded queues. Single-consumer Planner streams move their owned buffers directly. SSE producers merge hints by Run and output identity before serialization. Preserve the highest byte watermark and any terminal flag. Overflow closes the affected streams so reconnection reconciles durable revisions rather than silently losing completion. Output pages and polls remain authoritative.

On the first SSE open **and** reconnect, reconcile idle sidebar watermarks with one `conversation_revisions` request. Startup discovery uses `list_plannings` with `activeOnly: true` to consult the published turn registry rather than enumerate history. The selected Run's snapshot still has to confirm ownership and activity.

A missing Planner response header has the same 45-second idle budget as a silent stream. Recover only by reading `operation_status` for the original operation ID. A pending receipt may identify an admitted `pendingRunId`. When the response body exceeds the receipt cache budget, a completed receipt carries a compact `outcome` instead. Re-read the identified snapshot or settings projection, never re-submit a write to reconstruct lost return data. These receipts are process-local, not durable evidence across backend restarts.

## Retention and concurrent Run baseline

Run `cargo test --manifest-path backend/Cargo.toml --lib cleanup::retention::bench::retention_scaling_baseline -- --exact --ignored --nocapture` without tracing. The disposable SQLite fixture measures 1,024 Planner revisions, a 4,097-Run catalog, and four concurrent Run writers (append plus replay). Cold catalog construction is a single timing; compare medians and P95 for repeated operations on the same machine and profile. The test asserts equal evidence and replay counts (0 unchanged, 1 changed, 4 after concurrent writes), not wall-clock thresholds. It does not time Git deletion or model calls.

## Focused checks

```sh
node --test --test-name-pattern='architecture boundaries' scripts/repo-contracts.test.mjs
node scripts/node-ts.mjs --test --test-name-pattern='sidebar and snapshot agree' scripts/node-working.test.ts
node scripts/node-ts.mjs --test --test-name-pattern='snapshot deltas' scripts/api-protocol.test.ts
cargo test --manifest-path backend/Cargo.toml --lib sidebar_cache_
cargo test --manifest-path backend/Cargo.toml --lib -- run_heads_ search_refreshes_ historical_queries_ periodic_gc_and_run_deletion_
cargo test --manifest-path backend/Cargo.toml --lib workspace_deletion_
cargo test --manifest-path backend/Cargo.toml --lib ambient_outbox_
cargo test --manifest-path backend/Cargo.toml --lib shared_settings_writer_
cargo test --manifest-path backend/Cargo.toml --lib deferred_sidecar_
cargo test --manifest-path backend/Cargo.toml --lib runtime_writer_open_
cargo test --manifest-path backend/Cargo.toml --features fixture --lib partial_graph_dispatch_drains
npm run test:compile-scheduling
cargo test --manifest-path backend/Cargo.toml --lib browser_poll_
cargo test --manifest-path backend/Cargo.toml --lib sse_inbox_
cargo test --manifest-path crates/host/Cargo.toml --lib runtime_lock::tests
```
