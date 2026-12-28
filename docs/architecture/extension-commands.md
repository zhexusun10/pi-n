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

The [Home composer](../../src/hooks/useComposerCommands.ts) opens its session once the workbench is ready. The [Rust owner](../../backend/src/engine/home.rs) allocates an opaque browser handle and a separate Pi session ID. Opening the menu, running a settings command, or switching modes does not publish a Run. An unbound Home uses global resources without project discovery. Selecting a project opens its own Home.

Direct and Compile are two possible roles of the same project Home. The selected role starts first. Switching roles lazily prepares the other environment, then selects it only after its catalog is ready. Both roles share a session ID but keep separate Pi processes, session managers and plugin state across switches. Only Direct loads project extensions. A failed switch leaves the previous role selected. Only the selected process may become the writer. The unused candidate is retired when admission commits.

### First turn

- A normal first message goes through `plan_goal_stream` with the Home handle. The registry reserves the session for the matching project and role. A rejected reservation releases the claim. `run_started` commits it. [Promotion](../../engine/command-drafts.ts) preserves the selected process and manager, attaches the Run resources and installs the Planner graph tools for Compile.
- An extension can call `sendUserMessage` or trigger a custom turn during startup, a command, a timer or an external callback. The [session opening](../../engine/command-opening.ts) waits at the existing Pi queue commit boundary, after Pi has processed the input and chosen to start a turn. A consumed message or a failed model preflight produces no opening. The workbench receives an opaque ticket, the prepared text and optional images. Private custom payloads stay in Pi. Admission checks the ticket, project, role and input. The first Run RPC resumes the original call once. It never runs the command again.
- The first prepared input supplies the opening. Further calls keep their async context, images and delivery options. Once the first turn starts, Pi handles the waiting calls through its native streaming behavior. If a hook handles an earlier input locally, the next call can supply the opening. Cancellation releases the waiting calls without starting inference.
- A prompt started inside the handler can supply the opening through command polling. After `handled`, the visible Home listens for a deferred opening. A change of project or role invalidates the read. The opening uses its own input. The user's draft and attachments follow the conversation into the Run and can still be edited or sent separately. A direct provider call by an extension does not itself constitute an Agent turn.
- An expired Home that ran commands reports lost state. A fresh conversation gets a fresh session. A Home without a selected project can operate global commands, while starting a Run requires project selection.

Home keeps a quiet session until admission, explicit release, process exit or shutdown. Opening another project does not evict it. The timeout for an abandoned in-flight command is separate from session idleness.

### Commands between turns

Pi calls extension handlers on the current AgentSession, including while idle. An active turn uses its live RPC owner. After a Direct turn parks, [idle commands](../../backend/src/engine/idle.rs) use the matching Run, project and Pi session. The instance returned by the catalog identifies that parking interval. Stale invocations cannot move to a replacement process.

For saved conversations, the [command owner](../../backend/src/server/composer/idle_catalog.rs) resolves the current writer under the Run lock. It follows the same session origin and history validation as export. Under the session setup gate it reuses a resident Pi, or opens the exact file and checks the ID and file Pi reports. A missing, unsupported or mismatched transcript fails explicitly. The browser never chooses a transcript path. Reopening restores the entries Pi persisted. Process-local extension variables start afresh.

Direct can reuse the restored process for its next ordinary turn. Planner and graph nodes need a fresh execution binding for each attempt. While idle they use Pi's normal command and input queue on the selected transcript. When a plugin requests a turn, the scheduler admits that input, checks the original writer and attaches the new attempt to the waiting process. Only then can Pi resume the prepared call. An unrelated ordinary attempt starts with fresh resources.

A private node can reopen a released checkout after publication if it still owns that slot. The runtime uses the Run's source binding and exclusions to prepare a fresh private view. Existing checkouts stay intact. The host rejects a different writer or workspace.

The visible composer checks for deferred input on entry, notification and reconnect. A watchdog covers missed notifications. Reading the pending input neither starts a process nor invokes a command. The view checks its identity again before dispatch. Saved conversations send the originating instance and ticket with the exact text and images. Planner uses a revision of its own Run. Direct and nodes use an intervention. The process keeps the original custom payload and Pi's prepared input.

## Session display

Pi starts extensions before its RPC stdin reader is attached. The [startup reader](../../engine/session-startup-ui.ts) handles the initial GUI answers and private terminal input, then returns unrelated input bytes in order. On local abort or timeout the startup reader withdraws only its own question and invalidates its response receipt. Subsequent interactions belong to Pi's RPC reader.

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

The [native Home tests](../../backend/src/engine/home/tests.rs) exercise isolated roles, in-memory extension state, ordinary and plugin-initiated admission, late callbacks, single-use tickets, session manager identity and model requests. The [composer tests](../../scripts/composer-commands-ui.test.mjs) cover slow initialization, role changes, project switches and delayed input. The [application tests](../../scripts/bootstrap-settings-ui.test.mjs) verify rejection, retry and the next independent conversation.
