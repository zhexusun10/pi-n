# Pi extension commands

API v1 is unreleased and open to revision.

## Design

Piⁿ maintains its bundled extensions. For third-party extensions, the reference behavior is the pinned Pi version with the same extensions, settings and session state. Pi resolves commands, runs hooks, handles conflicts and decides what a prompt does. Piⁿ displays the catalog and events and records the Run facts it observes.

The workbench uses Pi's resolved invocation names, including disambiguation suffixes. Search can ignore case. Submission matches the exact name in the current catalog. Local shortcuts such as `/scoped models` and `/ambient hook` apply only if Pi has no registration for the first word. A path-like name needs a matching entry. The composer preserves literal input and distinguishes an explicit command from pasted prose.

### Managed actions

The [bundled manifest](../../engine/contracts/bundled-extensions.json) declares the optional actions of our own registrations. The [host binding](../../engine/command-actions.ts) matches their actual extension path and original registration before Pi assigns invocation names. The catalog exposes the resolved name, source category, description and optional action. Loader paths stay private. Toolbar actions use the invocation returned by Pi. A refresh that changes a known command's action invalidates the selection.

The workbench uses a bundled default spelling only to look up a pasted task or explain an absent command. An actual third-party registration always takes precedence. The [task adapter](../../engine/goal.ts) lets Pi invoke the resolved handler and associates the bundled task's nested prompt with its own model admission. The history marker applies only to an unchanged task. An edit can repeat the marked invocation with its original suffix.

## Native behavior checked against Pi 1.12.0

- [Session creation](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/main.ts) uses an in-memory session for `--no-session`. The [CLI flags](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/cli/args.ts) describe `--offline` as disabling startup network operations. An extension can still use the configured model.
- The [command registry](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/core/extensions/runner.ts) resolves duplicate names. The [RPC catalog](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/rpc/rpc-mode.ts) publishes those invocation names. [AgentSession](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/core/agent-session.ts) uses the name to find a handler. The same handler can display a dialog, change settings, or call `sendUserMessage` depending on its arguments and state.
- A handler can throw and Pi can emit `extension_error` while acknowledging the prompt as `handled`. A nested turn can also start after that acknowledgement. Pi's model retry can continue a turn without invoking the command handler again.
- A second extension can rewrite a Goal input. Pi saves the effective message. Piⁿ tests its bundled Goal integration for actual model admission and completion. Third-party plugins need no special command type, hidden-prompt parser or rule for restoring earlier text.

## Home is a Pi session before it is a Run

The [workbench API](api.md) allocates a logical Home before starting a role host. This gives the UI an address for questions raised by `session_start` before selection returns. An unbound Home can use global resources but cannot start a Run. A project Home has a separate [Rust owner](../../backend/src/engine/home.rs). Opening a menu, selecting a model or switching modes does not create a Run.

The [workbench selection hook](../../src/hooks/useWorkbenchSession.ts) publishes the display address while Pi starts. [Project references](../../src/features/conversation/application/workbenchRefs.ts) serialize selection writes and are scoped to one backend lifetime. The browser loads commands on demand. A stalled menu does not gate a normal send. The [opening listener](../../src/hooks/useSessionOpenings.ts) observes held input even if the menu has never opened.

Direct and Compile share the logical identity but have separate Pi processes, session managers and plugin state. Only Direct loads project extensions. A successful selection rotates the binding, even when returning to a previous role. A failed switch leaves the previous selection intact. Catalog reads neither allocate a Home nor authorize a selection. Ordinary messages use the selected reference without waiting for a command catalog.

### First turn

Three boundaries have different failure semantics:

| Boundary | Evidence and ownership |
| --- | --- |
| Reserve input | The selected host reserves either the typed input slot or the exact prepared call in [Pi's queue](../../engine/command-opening.ts). An input hook still preparing a turn can block the reservation before an opening is visible. On definite refusal, roll back the claim without rerunning the handler. |
| Admit Direct | [Direct admission](../../backend/src/server/direct.rs) transfers the selected host after `DirectOpened`, input storage, selection and operation receipt commit together. The response carries a Run snapshot. |
| Admit Compile | [Planning admission](../../backend/src/server/planning_turn/submission.rs) commits `PlanningStarted`, the new Run selection and, for token-bearing requests, the admitted Run/attempt pair together. Only the selected role transfers to the Run. `run_started` reports this decision; disconnecting the stream cannot reverse it. |
| Deliver to Pi | [Promotion](../../engine/command-drafts.ts) attaches the Run resources and, for Compile, the Planner tools. Pi acknowledges actual delivery separately. The first Direct worker can fail after admission succeeds. A lost host is not evidence that a new prompt is safe. |

An extension can request input during startup, a command, a timer or an external callback. A consumed input or failed model preflight produces no opening. A command can report an opening through polling, or the visible workbench can discover one after the command returns. Reads do not consume it. The ticket identifies one suspended call, not a write token. Admission checks the project, binding, role, ticket and input. Private custom payloads stay in Pi; the display title cannot reconstruct the call. After actual start, Pi handles waiting inputs with their original delivery options and async context.

After a definite refusal, the workbench offers an explicit retry for the same suspended call and binding. The handler already consumed the slash invocation. Neither the command arguments nor the opening's display title belong in the next draft. Starting a new session instead releases the old reference, not the user's draft.

The user's unsent text, images and files do not become the plugin's input. They follow the provisional conversation and can be edited independently. A refusal must not overwrite newer Home input. If admission is unknown, consult the original operation receipt, never the most recently selected Run. Neither a missing session nor a replacement backend authorizes replay.

### Home ownership and loss

| Owner | What releases it |
| --- | --- |
| Page | Release a specific binding or relinquish its release-only lease. Switching projects, losing focus and missing SSE frames do not count as departure. |
| Home | Release both unclaimed candidates on departure. Periodic maintenance only prunes dead hosts and open allocations at least ten minutes old with **no** role host. |
| Reservation | A page can remove the lookup while Pi is reserved, but cannot revoke the reservation. Rollback returns the same host only to the original Home; a detached owner cannot be looked up again. Commit moves just the selected host. |
| Run | Pin the service independently of the hot cache until the last Direct or node launch leaves it. Check for confirmed child exit at recovery and dispatch, not only during maintenance. Remove only that node’s launch and preserve surviving services. Failure to inspect a process is not exit. Never replay a missing launch. |

[Page cleanup](../../src/services/workbenchPage.ts) holds one exclusive Web Lock. Only while holding it may the page publish a release marker in local storage: backend epoch and lease UUIDs, never a submission handle, path or input. On ordinary departure send one bounded batch per 256 leases. A cached page retracts its marker before yielding its lock, then republishes after restoration. After a renderer crash another document in the same storage partition can claim the marker **only by acquiring its lock**. Check the epoch before dispatch. Do not use a timer, lock inventory or an inactive window as evidence of death. Without another visit or focus, Web Locks, usable storage or successful delivery, a live Home may remain until explicit cleanup or backend shutdown.

**Transparent reconstruction is not safe for an initialized Home.** A quiet extension can have an in-memory counter, an external subscription, a suspended callback or a service inside the process. Neither a clean transcript nor the resident eviction probe proves that these are reproducible. Before attempting process creation a failed preflight can leave the role cold. A spawn/tracking error may follow execution of third-party code, so the role loses cold eligibility before that boundary. Recreating an initialized role would require proof of the exact extension/resource set, restorable private state and external effects, drained writers, and no pending or uncertain delivery. The current Pi contract supplies no such proof. Preserve the draft and require an explicit new session instead.

### Commands between turns

Pi calls extension handlers on the current AgentSession, including while idle. An active turn uses its live RPC owner. After a Direct turn parks, [idle commands](../../backend/src/engine/idle.rs) use the matching Run, project and Pi session. The instance returned by the catalog identifies that parking interval. Stale invocations cannot move to a replacement process.

For saved conversations, the [command owner](../../backend/src/server/composer/idle_catalog.rs) resolves the current writer under the Run lock. It follows the same session origin and history validation as export. Under the session setup gate it reuses a resident Pi, or opens the exact file and checks the ID and file Pi reports. A missing, unsupported or mismatched transcript fails explicitly. The browser never chooses a transcript path. Reopening restores the entries Pi persisted. Process-local extension variables start afresh.

Direct can reuse the restored process for its next ordinary turn. Planner and graph nodes need a fresh execution binding for each attempt. While idle they use Pi's normal command and input queue on the selected transcript. When a plugin requests a turn, the scheduler admits that input, checks the original writer and attaches the new attempt to the waiting process. Only then can Pi resume the prepared call. An unrelated ordinary attempt starts with fresh resources.

Before publishing a saved Planner revision, continuation or review, or admitting a graph node follow-up, Rust checks out the exact parked writer. An ordinary attempt can replace it only after Pi confirms there is no input in preparation. A suspended invocation requires its own instance, ticket and input. On refusal the original writer returns to the pool; after admission a prepared call moves to launch and cannot fall through to a cold prompt.

A prepared Home opening may persist as Pi's `custom_message` rather than a user row. For review and continuation, require the prepared admission and its exact host-stamped turn ID on the active branch at the committed cursor. An assistant response is neither required nor sufficient. A header, setup metadata or the display title is not evidence of a conversation.

A prepared node call moves to the Run at the message commit, not when the worker starts. A preparation failure can retry on the original host. Losing that host never authorizes text replay. While a launch is pending the catalog cannot restore a competing writer.

A private node can reopen a released checkout after publication if it still owns that slot. The runtime uses the Run's source binding and exclusions to prepare a fresh private view. Existing checkouts stay intact. The host rejects a different writer or workspace.

The visible composer checks for deferred input on entry, notification and reconnect. A watchdog covers missed notifications. Reading the pending input neither starts a process nor invokes a command. The view checks its identity again before dispatch. Saved conversations send the originating instance and ticket with the exact text and images. Planner uses a revision of its own Run. Direct and nodes use an intervention. The process keeps the original custom payload and Pi's prepared input.

## Session display

Pi starts extensions before its RPC stdin reader is attached. The [startup reader](../../engine/session-startup-ui.ts) handles the initial GUI answers and private terminal input, then returns unrelated input bytes in order. On local abort or timeout the startup reader withdraws only its own question and invalidates its response receipt. Subsequent interactions belong to Pi's RPC reader.

A parked RPC borrows output forwarding for the exchange. A command keeps the same guard across polls only while a poller is expected to read its output. Completion, cancellation and delegation to an opening release that guard. The opening remains owned by its original ticket. Cancelling a poll does not prove that Pi has returned from its handler: the stdout reader keeps the original command ID until its reply, cancelling late dialogs without offering them to a new invocation.

The stdout reader observes the command acknowledgement in wire order. Events within a command have its invocation receipt. Questions, notifications and editor writes outside that interval have single-use session receipts. Only the foreground role can present them. Replies are delivered to the original process with the original Pi request ID. A view change does not replay an answer or let another role overwrite the editor.

Pi sends keyed widgets and status lines on the same RPC stream as command replies. The [stdout reader](../../backend/src/engine.rs) captures these updates before command, turn and parked-output handling. The [host display](../../backend/src/engine/session_ui.rs) keeps the latest value per kind and key in memory. Clearing one entry leaves other kinds and keys alone. The display survives command acknowledgements, a parked Direct process and promotion into a Run. A new process starts empty. Closing the host or its stdout clears the display, even if a service inherits an output pipe.

The [composer](../../src/components/ui/SessionDisplay.tsx) reads a snapshot of both Home roles, including during a slow role switch. Each role keeps its own component keys and running extensions. Widgets and status lines display the extension's text without a role prefix. On admission only the selected display becomes addressable by Run. Runtime events wake matching readers using random display scopes, never component contents or input handles. Rebinding wakes all readers. A conditional read checks the version of both Home roles and skips copying the components when neither changed. The visible view also reconciles after reconnects and missed signals.

The area above the editor divider hosts command replies, errors, extension questions, default text widgets and local slash and file completions. Closing a reply or a suggestion list leaves the widgets intact. Typing a speed command shows Pi's notification. The lightning button confirms a successful toggle through its icon and still surfaces warnings and errors.

The GUI groups requests by Pi interaction method. Each process has an independent queue for notices, questions and editor writes. A command question has focus priority, followed by the foreground session's first question. Editor writes wait until the question is resolved. A pending session form keeps its input and filter in memory for the life of the mounted request, including while the role or window is hidden. Only active fields appear in the DOM. Filtering uses the visible label, while selecting an option returns its exact Pi value.

Status text and text widgets placed `belowEditor` share the horizontal strip between the tools button and the model controls. Multiline text flows across that strip and retains its line breaks in the tooltip. Both areas strip terminal formatting. These regions display what [Pi RPC](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/src/modes/rpc/rpc-mode.ts) sends.

## Editor, shortcuts and completions

The [managed RPC host](../../engine/session-editor.ts) binds Pi's editor methods before extension startup. Each runner has a separate editor key. Reloading retires the previous key, input listeners and outstanding completion requests. The [editor channel](../../backend/src/engine/session_ui/editor.rs) uses the session's existing input and output pipes and memory-only HTTP receipts. Draft contents, key data and suggestion results stay out of Run transcripts and global event broadcasts.

Only the foreground composer synchronizes its text and UTF-16 selection with the host. A key request includes a fresh snapshot so a shortcut can synchronously read the text even during fast typing. Paste replaces the current selection and retains both surrounding fragments. A delayed replacement for an older revision follows the existing draft confirmation flow.

The [keyboard adapter](../../src/components/ui/prompt-input/usePiEditor.ts) translates textarea keys to terminal input. Pi resolves extension shortcut conflicts using its effective keybindings. Input listeners may transform or consume a key before shortcut dispatch. Unclaimed input returns to the normal composer. IME composition and system editing shortcuts remain local. Shortcuts reserved by the OS or browser may never reach the editor.

Pi composes registered autocomplete providers over the workbench's existing command and file candidates. Registered command argument providers use Pi's resolved invocation name. The browser presents labels in the existing suggestion panel. The host retains the original items for the provider's apply callback, including any private fields. A changed draft, selection or runner invalidates an outstanding result.

Editor bindings exist only while the Pi session is attached. For a saved conversation with no running process, opening the command menu restores the session on demand.

## Embedded Pi TUI

Direct, Planner and graph node sessions with a workbench UI bind Pi extensions in `tui` mode. Their [transport](../../engine/session-transport.ts) remains RPC across partial binds, reload and Home promotion. The queue, background jobs, tool execution and credential prompts consult that transport. Standalone CLI and RPC clients retain Pi's own mode.

The [session adapter](../../engine/session-tui.ts) mounts functional widgets, headers, footers and `ui.custom()` in Pi's `TuiMainScreen`. Pi owns component rendering, key dispatch, overlay geometry and focus. Standard questions, notifications, text widgets and the default editor stay in the workbench. A widget key can switch between text and a component. Replacement, completion, reload and shutdown dispose the applicable components. Each Home role keeps its own screen while another role is selected.

The [virtual terminal](../../engine/virtual-terminal.ts) captures complete paints with colors and cursor position. The [display](../../backend/src/engine/session_ui/tui.rs) advertises only surface and focus changes through session snapshots. A private stream supplies the latest paint for each visible surface and skips superseded frames. The [browser](../../src/components/ui/SessionTui.tsx) uses xterm.js for rendering and input. The active component receives keys through the session's existing pipe. Replacing the component invalidates the old focus token. Passive components leave the draft editable.

This provides an embedded text terminal. It does not replace the workbench editor with an arbitrary `setEditorComponent` factory, emulate a process TTY, or implement image, external link and clipboard escape protocols.

## Verification

Use a non-fixture backend for the HTTP → Pi tests. The SQLite fault probes operate on disposable databases, and the inference endpoint is loopback only.

| Boundary | Targeted check |
| --- | --- |
| Rollback after selection or admission receipt failure; duplicate token and restart | [Production HTTP checks](../../scripts/check-project-binding.mjs) and [admission tests](../../backend/src/server/planning_turn/submission/tests.rs) |
| In-flight input hook, rollback, prepared call, additional waiting inputs | [Session startup](../../scripts/session-startup.test.ts), [Pi queue](../../scripts/pi-compat.test.ts) and [RPC promotion](../../scripts/pi-process-contract.test.mjs) |
| Role isolation, execution ownership, startup UI, TUI and Fast Mode | [Native Home tests](../../backend/src/engine/home/tests.rs) |
| Stale binding after switching back, two independent writes, host/resource loss, native opening retry, backend replacement, stream loss under cache pressure | [First-turn HTTP acceptance](../../scripts/first-turn-admission.test.mjs) |
| Stalled catalog, command ticket, newer edits, unsent images and attachments | [Browser application](../../scripts/bootstrap-settings-ui.test.mjs), [composer](../../scripts/composer-commands-ui.test.mjs) and [landing draft](../../scripts/landing-draft.test.ts) |

Count persisted admissions, actual handler invocations and provider requests separately. An HTTP success alone cannot demonstrate single delivery. For changes to worker handoff, also exercise Stop before promotion, thread creation failure and loss of an unconsumed binding. Recovery must not turn a lost prepared call into a cold prompt.
