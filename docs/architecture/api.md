# Piⁿ local API

**API v1 is evolving.** Each build accepts one contract for
`POST /api/<command>`, including streams and image reads. It can change
within the same `apiMajor`. This contract does not govern stored data,
Pi session formats, Tauri IPC, Planner RPC, ACP or A2A.

## Binding

Send [`BROWSER_API_MEDIA_TYPE`](../../src/services/apiContract.generated.ts)
as `Content-Type` on every POST:
`application/vnd.pi-n.v1.<contractId>+json`. A mismatch returns HTTP 415
before receipt lookup, without `X-Pi-N-Instance`. Report the mismatch;
do not retry or adopt a different digest automatically.

`contractId` is the SHA-256 of the [wire descriptor](../../backend/src/server/protocol.rs):
the command manifest, wire types, Run phases, limits and
[transcript format](execution.md). The hash excludes `applicationVersion`.
It neither authenticates callers nor detects undeclared behavior changes.
Before selecting a data directory, the backend checks its
[embedded lock](../../api-contract.lock) and, on desktop, the shell's
application version and media type.

In browser development only, `npm run dev` configures Vite to rewrite Piⁿ
POST media types to the value reported by its backend at launch. It does
not convert payloads or retry requests. Restart dev after Rust changes.

## Admission

Run `pi-n --api-inventory` offline. Select a `commands` row with
`callable: true`, look up its `input` in `inputs` and follow its
`policy.identity` and `retry` rules. For example, `composer_command.poll`
means POST to `/api/composer_command` with `"operation": "poll"` in the
body. An empty operation name means omit the field.

Send one JSON object with unique keys at every depth. Use only declared
fields and send `null` only where allowed. Projection options are
`detail: "metadata"` and boolean `compact`. The backend checks Host/Origin,
request identity and top-level fields before reserving a receipt, looking
up a Run or starting a stream. Handlers validate nested data and, for Run
mutations, check the target and relevant versions under the Run lock.

- Without `runId`, `snapshot` and `snapshot_if_changed` follow the current
  selection. `get_file_changes` and `get_file_diff` require `runId`.
- File changes identify the contributing writers in `owners: Actor[]`.
  Pass those identities unchanged to `get_file_diff` and `open_workspace_file`.
  With `executionIds`, both filters must match for private workspace and
  transcript access. A task named `planner` has `{kind:"task", value:"planner"}`.
  The Planner itself has `{kind:"planner"}`. A Merger has `kind:"merger"`
  and a `value` of `{kind:"publication"}` or `{kind:"node", value:nodeId}`.
- In `mergers`, `mergerTarget` identifies the typed destination and `id` the
  execution. Read card IDs, execution layers and publication links from
  `workbench.graphView`. A successful Planner tool message can arrive before
  its projection. Render the `graph` and `graphView` in the matching
  `graph_preview` together, ordered by `eventCursor` within the same attempt.
- Metadata writes and startup may include `snapshot.observation` (or
  `observation` directly on a returned Run). Its `version` and `activity`
  describe the exact metadata projection. Remove `observation` before using
  that projection as a delta base. It can be omitted, for example when a
  fork has no live owner. Never infer a version from `eventCursor` or an
  SSE hint.
- For `save_graph`, send `runId` and `draftSequence` together to update a
  draft; omit both to create a Run. For draft saves, approval and rejection,
  use `approvalSequence` as `draftSequence`. Recovery uses the event cursor
  as `recoverySequence`; conversation edits use `branchSequence`.
- For `control`, send `runId`, `action` and one matching form from `controls`.
  For an admitted Direct Run, include the fields of `workbench.directStop`
  with `action: "stop"`: either `executionId` or the pair `directStartIndex`
  and `directStartSequence`. If absent, do not infer a target from history.
  A click before admission uses (0, 0) after the opening receipt confirms the Run.
  Graph Stop uses `node` and `executionId`, or neither for a graph-wide stop.
  Malformed combinations return 400. A valid selector for
  the wrong mode or an obsolete startup returns 409 without changing the Run.
- For `intervene` on idle Direct, send the positive `eventCursor` seen at
  submission as `branchSequence`. For live input send only `executionId`.
  An edit invalidates the old branch even when the text is later restored.
  Keep the original selector when repeating an accepted business `requestId`.
  Changing the selector, body, ordered images, effective literal slash,
  command instance, queue or action gives a conflict. A receipt proves
  acceptance independently of whether Pi consumed the input.
- The workbench uses `intervene` for a follow-up on a completed node.
  For a waiting node the same action queues input for its next dispatch.
  Queueing input on a paused Run preserves the pause.

## Delivery and recovery

Both write policies require `X-Pi-N-Request-Id`, a canonical UUID for one
HTTP attempt. It is not a receipt. Choose the policy from the inventory,
not from the presence of `requestId` in the body.

| `policy.identity` | What to send |
| --- | --- |
| `read` | No operation token. |
| `connectionToken` | `X-Pi-N-Operation: <epoch>:<timestampMs>:<uuid>`. Use Unix milliseconds and a fresh canonical UUID. |
| `businessRequestId` | A canonical UUID in the body's `requestId`; no operation token. |

At dispatch, use the receipt registry's epoch from `X-Pi-N-Instance`. If
needed, POST `{}` to `/api/operation_epoch` for this header (`result: null`).
If the epoch changes at the same URL, the workbench retires old reads
and caches but keeps issued tokens bound to their original requests.

JSON success is HTTP 200 with exactly `{"result": ...}`. JSON errors include
`error` and `errorInfo`; use `errorInfo.code`, not message text. Image reads
return bytes. Resume `terminal_stream` from each session's consumed cursor.

For Direct, call `start_direct` with `goal`, `config` and optional ordered
`images` and `literalSlash`. A pure image can use an empty goal.
`DirectConfig` carries only `repository`, `model`, `thinkingLevel` and
optional `roleModels.nodeAgent`. The opening, Run snapshot and checkpoint
omit Planner models and Compile preferences. A managed environment is invalid
for this source-only route. Global settings and Compile continue to use `Config`.

A successful
JSON response contains the committed Run snapshot in `result`. The first
transaction commits `direct_opened`, all input storage, applicable outbox,
workspace selection and the operation receipt. The worker starts separately.
A dropped response must be resolved through the original token. A compact
`snapshot` receipt points to that exact Run. `DIRECT_NOT_ADMITTED` indicates
a failed admission. An unknown outcome does not authorize another send.

Only Compile exposes `approved` and a proposal's `approvalSequence`.
Direct exposes `planType: "serial"` and `workbench.directRecovery`. Its
`action` is `resume`, `wait`, `new`, `reinvoke` or `none`. Use the matching
`recoverySequence` when continuing. A lost prepared call requires explicit
reinvocation. Its display text is never a prompt.

For a new Compile Run, the first `PlanningStarted`, Run selection and stream's
admission receipt commit together. The `plan_goal_stream` event `run_started`
reports that `runId` and `planningId`, not Pi input delivery or completion. `complete` carries
`{"snapshot": ...}`; JSON replay wraps that object in `result`. An `error`
event ends the stream. `GET /api/events` signals when to recheck state,
not whether a write succeeded.

### Lost replies

For `connectionToken`, call `operation_status` with the original token as
`operationId`. Never issue a new token to retry an uncertain write.
Tokens from earlier epochs are for lookup only.

| State | Action |
| --- | --- |
| `pending` | Do not resend. For Planner streams, keep checking the same receipt. |
| `completed` | Check the status in the full `response` or compact `outcome`. They are mutually exclusive. |
| `not_dispatched` | Only this state permits redispatch. Reuse the unexpired token with the same epoch, port, command and body. |
| `interrupted` | If the receipt provides `pendingRunId` and `pendingPlanningId`, inspect that admitted attempt. Never resend. |
| `unknown` or missing receipt | Stop. Neither proves the write failed. |

A compact success allows reconstruction only when `outcome.projection`
is present and matches the operation's `compactProjection`. Refresh the
receipt's Run (the child for a fork), not the current selection. For Planner,
also match the attempt. For settings, reload preferences and the original
Run, if any. A snapshot cannot recover queue messages. A commit alone does
not prove that a process exited, a queue drained or files were installed.

For `composer_command.withdraw`, omitting `queuedMessageId` selects the
whole queue. Recover a lost reply with `recover_withdrawal`. For a stopped
execution, poll `recover_stopped` while pending. Keep the original
`requestId` and scope in either case. Only the final result is a receipt.

## Settings

`save_config` replaces global preferences. Supply all `settingsRequired`
fields in `config`, including boolean `autoApprove`. Omit `runId` for Home.
Stored preferences use current defaults for incompatible fields.

A successful save returns `SettingsResult`: `config`, `hideCompileMode`,
`dataPath` and `snapshot` (null for Home). It never loads the sidebar.
To revalidate a settings receipt, use `get_settings` with `{}` to read
committed global preferences without a Run, then read the receipt's named
Run separately if present. The stored compact projection label is `bootstrap`.

One SQLite transaction covers preferences, any model change event for the
named Run and the compact receipt (see `settingsCommit`). Preferences alone
do not advance the Run cursor. The receipt does not cover later automatic
approval or prewarming. To change only a conversation or node model, use
`composer_models`; the change and its receipt also commit together.

## Workbench sessions

Before the first Run, use `workbench_session`. Every operation takes an
HTTP write token and has process-local receipts. After a lost response
look up that operation; never repeat a plugin startup as a read retry.
Use the same `repository` for open, prepare, select and release, or omit it for a
global Home (global commands only, no Run). An open or select reply is a
`WorkbenchSessionRef`:

```json
{
  "workbenchSessionId": "home:4d6c0f0c-5511-4727-83e3-c08ad5ba79d7",
  "sessionBinding": "168e2d78-e383-4db9-9467-c4e5641abb7c"
}
```

1. `open` takes a fresh client-generated UUID (`leaseId`) and allocates a
   logical identity only. The lease only authorizes release. Never expose
   it in displays, event broadcasts, URLs, transcripts or diagnostics.
   Subscribe to `session_ui.home` using `workbenchSessionId` **before**
   preparing or selecting a host. A plugin may require an answer during startup.
2. Optional `prepare` takes both reference fields, `mode` (`serial` or `graph`)
   and optional `model` and `thinkingLevel`. Only an unselected Home can
   start this operation. It initializes one role, returns null, and cannot
   rotate the binding, authorize input or refresh an existing role. Join an
   outstanding preparation for the **same** role, not for the other role.
   A delayed result does not select the role or override a newer binding.
3. `select` takes both reference fields and `mode` (`serial` or `graph`).
   It prepares the selected role, optionally with `model`, `thinkingLevel`
   and an explicit `refresh: true`. A successful selection returns the same
   ID and a new binding. Serialize selections using the last returned pair.
   Do not route input through an unselected reference or an earlier binding,
   even after switching back to the same mode.
4. `release` takes both fields and returns null. Never release a Run-owned host.
5. `abandon` takes only `leaseIds` (1–256 UUIDs) and returns null. Use it on
   permanent page departure, not for a cached page or a project switch.
   A lease can relinquish a Home even during selection, but cannot authorize
   a message, revoke a reservation or terminate a host transferred to a Run.

The browser uses [exclusive page ownership](extension-commands.md#home-ownership-and-loss)
for best-effort crash recovery. `get_resident_processes.workbenchSessions`
counts registered pre-admission Homes, not operating-system processes.
One Home may own zero, one or two roles. An input reserved for admission
can outlive its removed Home. Do not add this count to `parkedAgents`.

Treat the ID and binding as opaque. A binding is neither an operation
token nor the `sessionId` of a saved Pi transcript. The display reads
both roles without changing selection. `pi_extensions.fast_status` takes
both reference fields instead of a Run/session target for a selected Home.

For a Direct first message send `start_direct` with the selected pair and
omit `mode`. For Compile send `plan_goal_stream` with the pair and
`mode: "graph"`. Both commands take `goal`, `config` and optional input fields.
No catalog read is required.
Only a prepared Home call adds `openingTicket` (a separate canonical UUID).
A new Run without a workbench omits all three owner/ticket fields. Never
combine them with a revision, continuation, edit or resident command.
`plan_goal` accepts only a new Compile Run without a workbench.

`SESSION_NOT_FOUND` (404) identifies an absent logical owner.
`SESSION_BINDING_STALE`, `SESSION_IN_USE`, `SESSION_CONTINUITY_LOST` and
`SESSION_INPUT_CHANGED` (409) distinguish a stale selection, exclusive
use, lost process state and a different pending input. None authorizes
automatic replay. Use admission evidence, not a session error, to decide
whether a Run exists. On backend replacement retire references, preserve
user input and check any outstanding operation under its original identity.

## Pi commands

Use the invocation name from `catalog` exactly, including any suffix.
An optional `action` identifies a bundled workbench action. Send `execute`
with the returned `instance`, a fresh `commandId` and `text`. Reuse the
owner, instance and command ID for `poll` and `respond`. Answer command
dialogs with `respond` and a `response` object.

### Live turn: `composer_command`

Send `runId` plus either `planningId` or both `node` and `executionId`.
Use a canonical UUID for `commandId`. Start `poll` at `cursor: 0` per
invocation. Advance by the number of events delivered. Repeating a cursor
can return the same events plus newer ones. The active invocation rejects
cursors below the acknowledged count or beyond the last batch offered.

### Home and idle conversations: `extension_command`

Choose by [session](extension-commands.md), not Run activity: a Planner can
be idle while nodes run. Saved conversations use their own Pi session.
Here, `poll` consumes events and requires a write token, not a cursor.
`cancel` uses the same address as `poll`.

| Owner | Fields on every call | Additional fields for `catalog` and `execute` |
| --- | --- | --- |
| Home | `repository` if selected, `sessionBinding` | `mode`; `workbenchSessionId` on catalog only |
| Direct | `repository`, `sessionRunId`, `sessionId` | `mode: "serial"` |
| Planner | `repository`, `sessionRunId` | `mode: "graph"` |
| Graph node | `repository`, `sessionRunId`, `sessionId` | `mode: "graph"`, `nodeScope: true`; add `sessionNode` to `catalog` only |

The Home catalog only queries the selected host. The returned `instance`
is its `workbenchSessionId`. Echo that `instance` and the same `sessionBinding`
on execute, poll, respond and cancel. Never send model selection or refresh
fields to the Home catalog.

### Plugin-initiated turns

A plugin can request a turn in `poll` (`opening`) or outside a command.
Check `extension_command.pending_opening` on entry, reconnect and
`command_opening` events. Use the Home catalog address (both reference
fields, repository if selected and mode), or a saved session's address
and mode. This read returns a `CommandOpening` or `null` without consuming
the input. Never replay a plugin command.

Submit the opening's exact goal and images with `literalSlash: true`.
For saved conversations, also send its `instance` as `commandInstance`
and `ticket` as `requestId`. Do not rerun the command or submit an opening
to a replacement host.

| Owner | Submission |
| --- | --- |
| Home | Use `start_direct` for Direct or `plan_goal_stream` for Compile in the selected project. Send both reference fields and the returned `ticket` as `openingTicket`. |
| Planner | `plan_goal_stream` with `mode: "graph"` and the Run ID as `revisionRunId`. |
| Direct or graph node | `control` with `action: "intervene"`, `runId`, `node` and the goal as `instruction`. Idle Direct also requires the original `branchSequence`. |

## Session UI

`session_ui` reads return `{version, scopes, display}`. On entry read without a
version. Send the opaque `version` on subsequent reads of the same owner.
A null `display` confirms that exact version. Otherwise replace the display,
including widgets, statuses, interactions, editors and terminal metadata.
An empty array clears it. The random `scopes` are observation hints, not
session IDs or input handles. Recheck on matching `session_ui_changed`
scopes, on an unscoped binding change and after reconnecting. There is no
replay cursor.

- `home`: send `workbenchSessionId` and the session’s repository, if any. The display
  has separate `serial` and `graph` arrays.
- `run`: send `runId` and, for Direct or a graph node, the Pi `sessionId`.
  Omit `sessionId` for Planner. The display is one array.
- `respond`: send the interaction's single-use `key` and a `response` object.
  Use `{}` for notifications and editor text updates, boolean `confirmed`
  for confirmations, string `value` for other answers or `{"cancelled":true}`
  to cancel.
- `editor`: send the editor component's `key` and an
  [editor request](../../engine/contracts/editor.ts) in `request`.
  `sync` returns `null`.
- `tui` accepts a surface `key` with either the current non-null `focus` and
  terminal input `data` (up to 65536 UTF-8 bytes), or viewport dimensions
  `cols` (8–240) and `rows` (1–64). Expired keys and stale focus are rejected.

Receipts for `respond`, `editor` and `tui` are memory-only.

For components of kind `tui`, POST the visible `keys` array to
`session_tui_stream`. Each SSE data record contains `key`, `cols`, visible
`rows` and ANSI `data` for one complete paint. Reconnect with the current
keys to receive the latest paints. There is no scrollback or resume cursor.
Paint changes alone do not trigger a session snapshot.

## Changing the contract

1. Update the [registry](../../backend/src/server/commands.rs),
   [input grammar](../../backend/src/server/commands/input.rs) or owning
   type and its callers together. Product-only releases need no API change.
2. Run `npm run api:generate`. It writes candidates, not locks. Review the
   diff and inventory. Test behavior, including wrong targets and lost
   replies, even when the digest is unchanged. If the binding changed,
   replace the single line in `api-contract.lock` after review. Assess
   persisted formats separately and preserve unsupported data.
3. Run `npm run api:check`, `npm run check`, `npm run check:tests` and
   focused protocol tests. To check a specific non-fixture binary, set
   `PI_N_ENV_TEST_BACKEND_BIN` for `node scripts/check-project-binding.mjs`.
   Verify the packaged WebView with its own sidecar.
