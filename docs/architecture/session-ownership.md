# Session ownership and failure boundaries

**Admission** is the backend's decision about one operation. **Delivery** is
Pi's receipt of a particular input. **Projection** is a view of a Run. None
of these facts is a substitute for either of the others.

A checked start or operation receipt can settle the browser claim even when
navigation, deletion or a failed read suppresses the Run projection. Follow
only the original operation ID; never repeat a POST to resolve uncertainty.
The [admission owner](../../src/features/conversation/application/openingAdmission.ts)
does not choose a Run, infer a delivered message or control Stop. A carried
plugin draft is the user's **unsent** input. It belongs to the composer that
actually received it, not to the extension's turn.

## Resource inventory

| Resource | Created by | Current owner | Transfer condition | Release condition | If interrupted or repeated |
| --- | --- | --- | --- | --- | --- |
| Page lease | Browser before open | Document, scoped to backend epoch | No execution authority; accepted admission retires it | Confirmed release or departure | Only an acquired Web Lock and matching epoch authorize a sibling to relinquish orphans. A cached page retains ownership. |
| Workbench session | Rust Home registry | Home; page has an opaque reference | Reserve the selected role on the exact current binding | Explicit release, abandonment, or commit; maintenance may remove old **empty** slots | Unknown selection cannot reuse the old binding. Late callbacks cannot replace a new project entry. |
| [Unbound process](execution.md#home-preparation) | Engine prewarm | One matching pool slot or one Home startup claim | A direct spare has no project yet; a Planner spare must match its project. Check the resource generation and consume the worker once. | Invalidation, failed bootstrap or shutdown | If a waiting page leaves before handoff, publish the still-unbound spare. Never replay an uncertain Home binding. |
| Pi host | Engine | Home role, parked interval or exclusive reservation | Correlated input control on the same pipe | RAII for an unconsumed host; full termination only at its owning boundary | A definite refusal can restore the same call. Lost promotion is not permission to resend. |
| Launch binding | Admission | Run (Direct/node) or Planner attempt | Matching prepared worker takes the non-cloneable binding once | Consumption, explicit invalidation or confirmed Pi exit | Preparation failure may keep the original binding. An absent host cannot be recreated from its title. |
| Launch pin | Runtime on first outstanding launch | Primary service registry | No cache entry grants authority | Last binding consumed, invalidated or confirmed exited | The sweep skips a busy Run. OS query failure is not evidence of exit. |
| Parked writer | Source turn or restored session | Run-scoped resident pool | Exact session and current execution resources, or confirmed retirement | Positive idle evidence for agent-only eviction, or explicit full cleanup | A lost retirement reply cannot authorize a new writer. A stale generation is not proof the process is disposable. |
| Background service | Pi or a descendant | Backend process boundary, indexed by Run | Keep the parent if necessary; otherwise retain surviving descendants | Confirmed exit, explicit service/full cleanup, Run deletion or backend shutdown | Preserve pipe draining. A retained parent is not an input endpoint. Old page leases cannot address it. |

[Page cleanup](extension-commands.md#home-ownership-and-loss) never uses
SSE loss, elapsed silence, visibility or focus as proof of death. Focus can
initiate a lock check. [Resident eviction](execution.md#resident-direct-processes)
uses a soft budget. Closing stdin can kill a dependent server just as surely
as terminating the whole tree. Without positive evidence, keep the process.
Bind the next inbox before sending `park`, but do not offer it for reuse
until the original pipe returns a correlated `handled`. Two registrations
for the same key do not identify a unique writer. Keep protected processes
visible for cleanup instead of closing the old one or guessing a winner.

## Reservation and lock order

A [parked host](../../backend/src/engine/host/parked.rs) owns one guarded
child, process tree and set of pipes. Moving this value transfers ownership;
it does not decide which role is eligible to use it. The Home slot and the
saved-session pool enforce their own admission rules.

1. [Saved-session access](../../backend/src/server/saved_session.rs) captures
   the Run, repository and writer under the Run lock. Try the session setup
   gate, then release the Run lock **before** waiting on a host or Pi.
2. Recheck the Planner attempt or the node's execution, revision, cwd and
   mode before committing. An unrelated node's output is not an identity
   change. While holding a host, command authorization can only **try** the
   Run lock. Release it before sending. Revalidate a newly opened transcript
   before publishing its host and a delayed catalog before returning it.
3. A [checkout](../../backend/src/engine/lingering.rs) keeps the original
   parking interval occupied but unavailable to other borrowers. Rollback
   replaces only that interval. Explicit cleanup revokes the return right;
   a late refusal cannot register the old process under a reused key.
   Catalog discovery and input admission share the same writer check.
   A retiring writer can still be alive after preparation failed. Finish
   its exact retirement before opening the transcript; a queued Direct
   reservation is neither a command endpoint nor permission to replace it.
   A handoff to background services rechecks this right under the destination
   lock. Full cleanup revokes checkouts first, then drains the service pool.
   Execution, eviction and exited-leader maintenance also hold this exact
   interval, even when no worker is visible in resident status. An EOF
   request, timeout or failed process query cannot release the writer.
   Without confirmed exit, keep the child and its non-reusable slot.

   Only **parked** intervals spend the idle budget. A **checked-out**
   writer still blocks replacement but belongs to the borrower. Enqueue
   makes it **active**; rollback restores its original place in the idle
   queue. Full cleanup can revoke the checkout before either transition.
   Checking the soft limit and moving a parked interval to closing are one
   operation under the pool lock. Concurrent sweeps cannot both spend the
   same excess slot. Closing no longer counts against the target, but still
   blocks a second writer and remains subject to deletion. After EOF it
   accepts neither commands nor another eviction. A failed query before EOF
   leaves the retirement channel available for a retry. Maintenance or the
   next claim can complete a close on positive child exit evidence.

   A copied interval pointer only lets a borrower wait for the worker.
   Recheck the exact registration after acquiring it and after any pending
   rollback. A replacement with the same Run and session IDs does not
   authorize work on the detached worker.
4. A refused prepared call returns its existing delegation without invoking
   the handler again. A refused ordinary reservation publishes a rollback
   barrier before scheduling IPC. The rollback worker or the first borrower
   completes it on the same pipe, never while holding the pool lock.
   Home uses its selected role slot for the same barrier. An unconfirmed
   rollback never makes a host available for new input.

## Failed launch and service-only ownership

A [saved launch](../../backend/src/engine/idle/transfer.rs) keeps the exact
parking checkout through transcript validation, model selection, promotion,
owner assignment and initial RPC enqueue. A normal pre-admission refusal
returns the writer; a committed native call can never be returned as available.
Only a successful FIFO send marks a saved checkout active. Until then, even
a failure registering the RPC owner must leave the slot visibly occupied.
The active host owns settlement, including output-adapter failures.
Until enqueue, dropping the launch schedules retirement outside Runtime. The
checkout blocks another writer and remains revocable by full cleanup. It is
not a lookup key for the next turn.

For a failed committed call, `discardWriter` fences the session manager and
closes the original suspended call without dispatching it. It cannot cancel
an unrelated hook. A lost fence leaves an inaccessible barrier, not a fresh
prompt. Acknowledged retirement moves the parent and its pipes to the Run's
service pool; an observed exit transfers only surviving descendants. This
does not make a private checkout reusable, bypass resource generation checks
or override an explicit stop.

## Navigation, history and restart

Foreground selection is not a transfer of execution rights. A Run with an
unconsumed launch remains pinned independently of the hot service cache.
Returning to it uses the original launch once. Navigating elsewhere does
not authorize using that launch or exposing its callback to a different Run.

A [history cut](runtime.md#managed-sessions-and-node-history-edits) revokes
the old writer, not the Run's services. Under the session gate, an active
source turn registers a one-use interrupt. An edit detaches its tree from
the cancelled attempt under the process registry lock. The turn still owns
the RPC reader: it sends Pi's `abort`, then obtains a separate writer fence.
The editor waits outside Runtime. If it cannot confirm handoff it refuses
the edit; it must never fall back to killing that tree. Private and managed
writers still require physical drain. Process ownership transfer clears
the writer registration under the same lock used to select writers for a
stop. Selection for termination prevents a later transfer. Signal and drain
outside that lock and outside Runtime.

Writer retirement can precede a failed database transaction. On restart,
only a committed edit selects a replacement. An interrupted marker can be
completed on the exact verified file; a different suffix is a conflict.
Do not recreate a host, a plugin callback or a service from a saved PID.

## Fault matrix

The [HTTP fixture](../../scripts/first-turn-admission.test.mjs) uses actual Pi
processes and a loopback provider. The other rows name focused tests at the
boundary where the failure is observable. A successful rendering alone is
not a delivery assertion.

| Injected failure | Required observation | Verification |
| --- | --- | --- |
| Prepared invocation after an unread typed turn | Reopen the command catalog once, refuse admission without changing the Run, and recover only the typed input after cancellation | HTTP, `Compile reopens a fenced writer` |
| Provider rejects a delivered custom trigger | After restart, resume or accept a new prompt without replaying the display title or the extension | HTTP, `custom receipt survives provider failure` |
| Switch projects before a plugin's provisional view is promoted | Return the latest unsent text, images and files to the original project, not the currently visible composer | [Landing drafts](../../scripts/landing-draft.test.ts), `a detached plugin` |
| Navigate A → B → A under cache pressure | A consumes its original launch once. B retains its writer and HTTP counter. | HTTP, `A B A navigation` |
| Edit while an active, parked or retired parent serves requests | Old inference cancelled, fresh session context, same parent PID and increasing parent or child HTTP counter until Run deletion | HTTP, `Direct history edit preserves` |
| A writer is checked out while another settles | Keep all idle slots available and preserve the original LRU order on rollback | [Pool](../../backend/src/engine/lingering.rs), `checked_out_writer_blocks_replacement` |
| Settlement and maintenance overlap | Reserve one close per excess agent; keep its session fenced until exit | [Pool](../../backend/src/engine/lingering.rs), `overlapping_pressure_passes` |
| Reopen a session while a command waits for its old worker | The waiter cannot run on the removed interval or its replacement | [Pool](../../backend/src/engine/lingering.rs), `waiting_command_cannot_borrow` |
| Delete during LRU shutdown | Child born at EOF cannot be retained after deletion | HTTP, `LRU cannot publish` |
| Child status fails before or after EOF | Original child stays fenced and revocable, never classified as a service | [Host](../../backend/src/engine/resident/tests.rs), `an_unknown_exit` |
| Active writer stalls during an edit | No second writer or process-tree signal | [Processes](../../backend/src/process_control.rs), `session_edit_timeout` |
| A retired Planner remains alive after settlement | First catalog request opens a fresh host; old callbacks cannot write, and deletion reclaims the original PID | HTTP, `Saved Planner catalog opens once` |
| Planner callback competes with an edit | Refuse before the cut; only the original ticket can cancel the call. Keep the service after the later edit. | HTTP, `Planner history edit rejects` |
| Writer retirement stalls and node revision changes | Runtime stays responsive; neither edit nor marker is published | [Commands](../../backend/src/server/controls/command/tests.rs), `a_stalled_history_edit` |
| Restart on either side of edit commit | Keep the original conversation after refusal; deliver only the replacement after commit. | HTTP, `Direct edit restart`; [marker recovery](../../backend/src/runtime_tests/conversation_edits.rs), `node_edit_reserves_the_marker` |
| Saved Direct launch fails before enqueue after resource invalidation | One handler call, no new model input, same HTTP counter for parent or child, fenced transcript; control keeps the exact writer | HTTP, `Saved Direct launch after worker failure` |
| An unreferenced listener closes on a retired writer | Original parent survives while listening, then exits naturally; registry count goes to zero before Run deletion | HTTP, `Only a retired source parent` |
| Cleanup races a failed committed launch | The stale retirement cannot restore the writer or retain a new service | [Saved input](../../backend/src/engine/idle/tests.rs), `failed_launch_holds_the_original_interval` |
| A saved command stalls while its writer changes | Stop makes progress before Pi replies. Catalog, command execution and intervention cannot use a stale identity. | [Run cache](../../backend/src/service_cache_tests.rs), `a_stalled_saved_command`; HTTP, `A stalled resident cancellation` |
| A retired parent has a second service or the resource inventory fails | Closing an HTTP listener cannot release a remaining file watcher; an inconclusive inspection cannot release stdin. | [SDK](../../scripts/pi-compat.test.ts), `Direct writer retirement` |
| Rollback receipt stalls | The refusing thread returns, the slot stays occupied and retry observes one rollback | [Saved input](../../backend/src/engine/idle/tests.rs), `dropping_a_saved_reservation` |
| Run cleanup during checkout | A late refusal cannot restore the removed writer | [Saved input](../../backend/src/engine/idle/tests.rs), `cleanup_during_a_saved_reservation` |
| Open response lost | One open, no second initialization; forget relinquishes only the old lease | [Workbench state](../../scripts/planner-launch.test.ts), `lost open` |
| Mode switch before first selection | Late preparation can return only to its own role. Commit detaches an unanswered alternative without blocking the selected role. | [First-turn admission](../../scripts/first-turn-admission.test.mjs), `An unanswered Direct preparation` and `Admitting Compile detaches` |
| Role switch or project deletion during select | No stale claim, no resurrection, no queued write after a synchronous claim | [Workbench state](../../scripts/planner-launch.test.ts), `selection and submission` and `late selection` |
| Direct extension hook runs before ticket publication | Competing intervention gets 409 with no new execution; the original callback still runs once | HTTP, `Saved Direct preflight` |
| Direct queue loses its transaction or its worker | Restore the same writer after refusal, or keep the committed reservation through explicit resume; no extra model call | HTTP, `Direct reservation rollback` and `Direct queue keeps` |
| Later Direct request fails or the parent exits | The attempt fails; prior listener or surviving child retains its HTTP counter, no old transcript writes, explicit deletion stops it | HTTP, `Direct failed follow-up` |
| Database rejects a reserved input | No Run or provider request before rollback; same ticket, one handler invocation and one model request on retry | HTTP, `rejected native opening` |
| COMMIT followed by disconnect | One POST and original receipt; admission survives cancellation of the projection read | [Protocol](../../scripts/api-protocol.test.ts), `lost stream confirms admission`; HTTP, `lost Planner stream` |
| Promotion response lost or unusable | No second promotion or replacement prompt | [RPC](../../backend/src/engine/resident/tests.rs), `a_promotion_applied_before_pipe_loss`; [host controls](../../backend/src/engine/home/first_turn.rs), `control_retries_only_reversible`; HTTP, `losing the reserved process` |
| Worker preparation fails | Same prepared call, no repeat of the handler | HTTP, `survives worker preparation failure` and `Compile node holds` |
| Pi confirms retirement after Run deletion | Neither a new service nor a replacement writer is authorized | [Saved input](../../backend/src/engine/idle/tests.rs), `cleanup_revokes_a_pending_transfer` |
| Both rollback acknowledgements lack a disposition | Same rollback ID, original parent alive but ineligible for input | [Saved input](../../backend/src/engine/idle/tests.rs), `an_ambiguous_rollback` |
| Windows publishes exit before signaling the process handle | The old writer cannot authorize recovery. The exit code is not proof of process-tree drain. | [Host](../../backend/src/engine/resident/tests.rs), `a_parked_writer_cannot_accept_work` |
| Unconsumed Pi exits | Release the final launch pin, preserve history, never synthesize input | [Run cache](../../backend/src/service_cache_tests.rs), `a_pending_direct_launch`; HTTP, `cannot replay` |
| Renderer crash | Acquire the dead page's lock; live and cached leases survive | [Browser](../../scripts/composer-commands-ui.test.mjs), `destroyed document` |
| Over budget or agents-only release | Keep the dependent parent and its in-memory HTTP counter; evict an eligible peer instead | [Native pool](../../backend/src/engine/tests.rs), `direct_lru`; HTTP, `Direct protects a localhost` |
| Resource generation changes | New provider nonce, same service PID and increasing counter, one Run, zero Homes, old writer cannot append | HTTP, `Direct rotation keeps`; [SDK](../../scripts/pi-compat.test.ts), `Direct writer retirement` |
| Retirement acknowledgement lost | No second writer, same parent, explicit cleanup still works | [RPC](../../backend/src/engine/resident/tests.rs), `an_unconfirmed_retirement` |
| Compile replaces a serving writer | Same PID and increasing HTTP counter after a new attempt; late writes are fenced and Run deletion stops the service | HTTP, `Compile protects` and `Compile source node protects` |
| Saved input hook has no ticket yet | No competing attempt, then one request on the original host | HTTP, `Saved Planner preflight` and `Compile node preflight` |
| One of two failed workers loses its pending host | Reject that retry before adding a new attempt. The other node keeps the same private call through cache eviction. | HTTP, `Compile keeps the sibling launch pinned` |
