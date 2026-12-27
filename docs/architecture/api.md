# Piⁿ local API v1

**Decision:** freeze the meaning of v1. Every process accepts one reviewed
contract, not a range of versions. An application release is not a wire
revision. This decision applies to POST `/api/<command>`, including Planner
and terminal streams and image reads. It does not assign a common lifetime to
SQLite, Pi sessions, workspace evidence, Tauri IPC, Planner RPC, ACP or A2A.

## Binding

| Identity | Purpose | Lifetime |
| --- | --- | --- |
| `apiMajor` | Wire semantics: addressing, admission, replies, replay and failure | Change for an incompatible semantic change |
| `contractId` | SHA-256 of the declared wire descriptor | Changes when the descriptor changes, even within a major |
| `applicationVersion` | Package and desktop installation pairing | Product releases |
| `X-Pi-N-Instance` | Owner of a live HTTP receipt registry | A backend epoch, independent of the port |
| `X-Pi-N-Request-Id` | Correlate one HTTP attempt | One request; never a business receipt |

The reviewed [lock](../../api-contract.lock) contains exactly one media type:
`application/vnd.pi-n.v1.<contractId>+json`. Use the generated constant, not
a string assembled from the product version. A client must not automatically
adopt a different server's digest. The desktop shell supplies its own release
and binding to its child; the backend checks them **before** selecting a data
directory or recovering workers. Startup also checks the executable's own
descriptor against the embedded lock. A stale browser POST receives 415
without an instance advertisement or receipt lookup. Stop; do not resend.

The descriptor in [protocol.rs](../../backend/src/server/protocol.rs) includes
the operation inventory, top-level field kinds and presence, control forms,
error policies, Rust wire declarations, Run phases and request limits.
It excludes application version, Git revision, rustdoc and machine paths.
The digest is neither authentication nor proof of behavior. It cannot infer
semantic changes inside a handler or a client-owned nested payload. Such
changes require explicit review and a conformance test. Keep Host/Origin
checks, owner checks and domain validation independent of this binding.

## Admission

1. Inspect `pi-n --api-inventory` offline. Use rows with `callable: true`.
   An unnamed policy for a command with sub-operations is not an operation.
   The request body is one JSON object. Keys must be unique at every depth.
   Omit an absent field; explicit null is allowed only where declared.
2. Use the exact media type on **every** POST. The envelope can select
   `detail: "metadata"` and boolean `compact`. Named operations use a literal
   string `operation`; the empty registry key means **omit** that property.
   A wrong field, wrong primitive type, unsafe cursor or contradictory control
   address is an invalid request, not permission to widen the target.
3. Resolve the command and validate its top-level input before receipt
   admission, cold reads, Run lookup or stream startup. Then validate nested
   DTOs and operation-specific evidence. Shape alone cannot authorize a write.
   In particular, check the owner and the version under the Run lock.
4. Selection is not identity. Unscoped snapshot/poll reads intentionally
   observe the current selection. A file change or diff read names its Run.
   Creation, global settings and whole-queue actions use explicit documented
   omissions. A draft needs both Run and proposal sequence. Approval binds
   the draft; recovery binds the event cursor; edits bind the branch. A live
   queue names either a Planner attempt or a node execution, never both.
5. `control` is a tagged union. See the inventory's `controls` for the exact
   required and optional fields per action, in addition to `action` and
   `runId`. Stop on a Run, a live execution and a Direct startup slot have
   different addresses. Do not translate missing evidence into a Run-wide Stop.

## Delivery and recovery

| Policy identity | Caller obligation |
| --- | --- |
| `read` | No operation token. Only retry as declared. A terminal stream resumes from consumed cursors. |
| `connectionToken` | Send a canonical UUID correlation ID and `X-Pi-N-Operation: <epoch>:<timestampMs>:<uuid>`. If necessary, obtain the epoch using the read-only `operation_epoch` request. Bind once at dispatch. |
| `businessRequestId` | Send the correlation ID and a canonical body `requestId`, not a transport token. A pending withdrawal is not a final receipt. |

A JSON success is HTTP 200 with exactly `{"result": ...}`, including a real
null when declared. Failures carry `error` and `errorInfo`; diagnostics never
select an error code. For Planner SSE, `run_started` is admission, not
completion. `complete` carries exactly `{"snapshot": ...}`. A JSON replay
wraps that same object in `result`. A stream error is terminal even though
the HTTP headers have already been sent. GET `/api/events` is a wake-up hint,
not evidence of completion or permission to act.

After a lost reply, use `operation_status` with the **original** token. Never
mint a new token for a possibly dispatched write. Only an unexpired, identical
request explicitly fenced as `not_dispatched` can reclaim a reservation in the
same epoch. A missing, expired or interrupted receipt does not prove failure.
A full reply and a compact outcome are mutually exclusive. The registered
projection constrains recovery; snapshot-like data cannot grant it. Refresh
only the bound Run (the child for a fork), never the latest selection. Queue
messages cannot be reconstructed from a snapshot. A committed decision does
not prove a process exited, a queue drained or files were installed.

The [Transcript Format](execution.md) descriptor participates in the API fingerprint, including the vocabulary inside JSONL log pages and the Planner stream. The private host and session declarations have a separate review lock.

## Changing the contract

- No wire change: keep the major and lock. A product-only release does not
  require regenerating the API.
- An additive change that preserves existing meanings may keep the major.
  Exact bindings still move together. A changed meaning, target, retry rule
  or interpretation of existing data requires a new major and a coordinated
  replacement. There is no dual dispatch, fallback parser or version archive.
- Edit the [registry](../../backend/src/server/commands.rs), [input grammar](../../backend/src/server/commands/input.rs)
  or owning DTO. Run `npm run api:generate`; it writes candidates, **not**
  the lock. Review the generated diff, inventory and negative cases, including
  wrong-owner and lost-reply behavior. Only after review, replace the one
  line of `api-contract.lock` with the reviewed media type.
- Run `npm run api:check`, `npm run check`, `npm run check:tests` and focused
  protocol tests. Check the actual production binary with
  `node scripts/check-project-binding.mjs`. A passing source check is not a
  substitute for exercising a packaged WebView and its own sidecar.
