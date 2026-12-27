# Architecture acceptance — Windows x64

**Release decision: hold. Seven checks passed in their stated scope. Checks 3 and 9 lack native evidence; check 10 lacks a valid matched performance comparison.** Baseline: `1f4b58591a2b0acf9040068c98f76701585c8e8c`, Pi 1.12.0. A passed simulation is not a passed native installation.

## Ten independent checks

| # | Result | Evidence and limits |
|---|---|---|
| 1 | Pass | `capabilities::tests` and `browser_delta_and_every_sqlite_checkpoint_reconstruct_the_same_turn` compare uninterrupted reduction, every persisted split plus suffix, reopened readers and actual snapshot deltas. Compare Run, event cursor, approval, actions/reasons, review owner/retry, activity, outcome and notification source; keep wall times, process IDs and connection-specific versions separate. Sparse output and hidden receipt advances must not change the draft being approved. |
| 2 | Pass | A missing or foreign decision does not authorize a Run. The two-window approval race returned 200 and 409 with one approval event. Old drafts, wrong versions and selected-Run fallbacks left the original four events and selection unchanged. Navigation back to the same Run does not restore the old foreground generation. |
| 3 | Partial | Actual HTTP backend with the browser client and **simulated** desktop IPC: 2 clients × 2 commands × 3 first-read states. No read: epoch → write; blocked read: bootstrap → epoch → write; ready: bootstrap → write. Each case issued one write; an explicit replay still left one Run. Four concurrent duplicates returned one 200 and three 409s. Cross-version requests on the same port returned 415 before admission. Actual WebView2 first-write traces are missing. |
| 4 | Pass | `server::controls::command::tests` inject faults at routing, selection and receipt insertion, and after commit in the first observer. No partial creation or second Run. The HTTP kill/restart test checks that the selected Run, committed event count and receipt set survive. The earlier four-event trace included an environment-policy event; the current probe compares the actual journal before and after restart. The receipt identifies an admission, not the result of the external work. |
| 5 | Pass in fault fixtures | Stop, withdrawal and Git have separate proof requirements. A negative proof check must not trigger a second external action. |
| 6 | Pass | [Shared entry cases](../../scripts/fixtures/entry-results.json) drive the native Compile and ACP/A2A tests. Manual approval can notify but is not a Hook delivery. Background review does not veto a delivery or its subsequent follow-ups. Stopped, protocol failure and unknown failure stay distinct. ACP may acknowledge insertion before settlement; A2A also requires a text result. Pi-only Direct does not invent a graph review. |
| 7 | Pass | The identity, desktop transport, API, graph-command and navigation files passed 253 checks, plus 30 notification checks. Delayed successes may confirm an operation without replacing a newer cache entry, editing a different visit, moving its scroll position or notifying twice. The UI checks use Chromium and controlled transport, not native Windows notification delivery. |
| 8 | Pass | One declaration supplied the disabled extension’s catalog, roles, commands and launch path. The temporary probe verified disabled/enabled/repeated enable/disabled, command execution and prewarm invalidation. The extracted Windows runtime also exercised cold/warm loading away from the source tree. Boundary tests found no new private Pi access. |
| 9 | Blocked | The local unsigned Windows x64 package (SHA-256 `076e11e6ea4afc2b72fcaf900eb314a1d4cf749418e89436308b3e31f0584739`, 7,250 unpacked files) was unpacked and checked, including the embedded frontend, Node, Pi, ACP, extensions, backend binding and sidecar. This is **not** an installed app. Missing: real WebView2 lifecycle, clean install, upgrade, cancelled uninstall, updater restart, uninstall and non-app file comparison in a disposable VM, plus supported macOS/Linux native exercises. See [native acceptance](../../scripts/native-acceptance/README.md). |
| 10 | Blocked | The existing-module counts meet the maintenance target after the second round: review 9 → 3, extension 1 → 1, path 3 → 2. A valid matched performance comparison is still missing. |

### Current-only boundary recheck

* The same 108 callable command/operation pairs determine write identity in Rust, the generated app and the offline inventory. Check the inventory against dispatch, not just the number of entries. An inherited policy is not permission to call the unnamed default.
* The Run index check reads the covering event index once at owner admission, not on each sidebar refresh or child open. Include large histories in startup timings. This is not evidence for the matched release performance check.
* The working-tree import analysis found no browser or Engine runtime cycles, no browser port violations and no increase over the baseline's 12 private Pi members and 59 public override members. These counts measure coupling, not correctness. Keep Pi upgrade checks separate from the Piⁿ wire protocol.

This recheck does not replace the missing native or performance evidence in checks 3, 9 and 10.

### Recovery evidence

* **Stop:** a committed decision before a signal had a successful receipt while the original child was still alive. On reopening, an interrupted worker was not a proven kill. A refused signal did not prevent signalling a second worker. A natural exit with code 0 was not a user kill. The old target could not stop the replacement.
* **Withdrawal:** the queue fixture removes A, queues B, then loses the RPC/HTTP acknowledgement or the local commit. In the 32-case fault matrix, B remained queued in every case. Twelve cases recovered only A; twenty returned unknown without inventing a withdrawal. Proof expiry is exclusive. The RPC fault source is simulated; a separate prepared-Pi test exercised real queue identities.
* **Write-back:** the injected completion transaction failed after installation. In the recovery trace the Run stayed at event 13 with an unsealed candidate; proof allowed completion at 14 and settlement at 15, with one sealed candidate. Reopening again left the manual edit, index, branch, HEAD and receipt intact. Missing/mismatched proof, a moved branch and a newly staged change were not permission to overwrite. The outbox assertion does not prove OS delivery.

**Storage and rollback.** A missing or empty main database with surviving SQLite side files must stop initialization. An incompatible store remains separate; the backend announces the active directory in `pi_n_ready.dataDir`. Inspect that database, not a guessed `events.sqlite` under the configured root. Stop writers before making a complete backup including side files, session files, settings and workspaces.

## Change accounting

`npm run --silent architecture:metrics -- --compare 1f4b585` includes untracked inputs. The measured working tree also contains concurrent changes; these are **not** author-attributed savings. The previous counter missed the four final-package verifier modules and the extension declaration; all five count as production here.

- Second review: browser runtime edges 1,467 → 1,463, Engine 268 → 289. Both had zero cyclic components and browser boundary violations stayed at zero. The pinned Pi import boundary checks passed. Non-root Pi import targets stayed at 23. The conversation port kept 3 outgoing direct dependencies; reachable dependencies rose from 34 to 37.
- Final review measurement: handwritten production 391 paths, +10,751/−12,285 (net −1,534). Net by area: backend −2,134, frontend −388, desktop −518, host +115, Engine +743, packaging +648. Tests: 334 paths, +14,628/−9,045. Generated: 3 paths, +114/−88. Mixed Rust modules can occur in both production and test counts.
- In the first trial, a narrower replacement check (controls, publication, capabilities, Planner recovery, completion and indicators in the UI) was +160/−244. New reliability mechanisms are substantial: the connection/decoder/store and shared decision contract were +733/−278, and the four new verifier modules added 523 lines. These selected groups describe scope; they do not prove the net effect of every replacement. Only the path drill reduced existing module count in that trial.

## Focused reproduction

During review, the binding probe counted the database at the configured root rather than the selected one. Tracking the active store for both reads and fault injection fixed the false zero-Run failure. Replay tests now supply a review delivery identity and an explicit empty set of retained steer sequences. The workspace test first publishes terminal parents, then adds their private children: it exercises physical slot reuse while confirming that the producer’s sealed head survives child removal. It does not reintroduce an intermediate batch publication.

Use disposable project, home, cache and data directories. For Git-backed Windows tests choose a **short** temporary root outside another repository. A nested repository triggered the ancestor-binding guard; a long Windows temporary root independently hit Git path limits (`$GIT_DIR too big` and `Filename too long`). After the Git path fixes, the targeted long-root cases passed with and without fixtures (9/9 each). Native Git still failed to initialize a separate 271-character path.

```sh
npm run api:check
npm run check
npm run check:tests
npm run test:inventory
npm run --silent architecture:metrics -- --compare 1f4b585
node scripts/cargo.mjs test --manifest-path backend/Cargo.toml --features fixture --lib -- capabilities::tests server::controls::command::tests publication_http_tests live_withdrawal recover_stopped_ store::withdrawals browser_delta_and_every_sqlite_checkpoint server::controls::transition:: planner_keeps_published_parent_visible_after_private_handoff_and_removal --test-threads=1
node scripts/cargo.mjs test --manifest-path backend/Cargo.toml --lib -- server::acp_compile::tests browser_delta_and_every_sqlite_checkpoint ambient_internal_terminal_evidence ambient_direct_wake ambient_outbox_approval ambient_outbox_result_failure ambient_outbox_failed_seal_survives ambient_outbox_ack_retry ambient_outbox_startup_retry_freezes_direct_state ambient_internal_compile_revisions startup::tests server::commands::inventory::tests --test-threads=1
node scripts/cargo.mjs test --manifest-path backend/Cargo.toml --features fixture --test publication_recovery --test publication_state
node scripts/cargo.mjs test --manifest-path crates/host/Cargo.toml --lib -- paths::tests terminal::tests
node scripts/node-ts.mjs --test scripts/operation-identity.test.ts scripts/desktop-api-transport.test.ts scripts/api-protocol.test.ts scripts/graph-command-lifecycle.test.ts scripts/run-navigation.test.ts
node --import tsx --test scripts/completion-notifications.test.ts
node --test --test-name-pattern='entry matrix|contradictory review|never advertises a review|Direct settlement|strict Compile terminal' scripts/acp-compile.test.mjs scripts/a2a.test.mjs scripts/acp.test.mjs
node --test scripts/frontend-boundaries.test.mjs scripts/engine-boundaries.test.mjs
node --test scripts/desktop-packaging.test.mjs scripts/windows-upgrade-cleanup.test.mjs scripts/native-acceptance.test.mjs
node scripts/cargo.mjs build --manifest-path backend/Cargo.toml --bin pi-n
node scripts/check-project-binding.mjs
```

Set `PI_N_ENV_TEST_BACKEND_BIN` to a verified unpacked backend to test it instead of the debug executable. For timings use `node scripts/probe-release-perf.mjs --exe EXE --dist DIST --runtime RUNTIME --out NEW_DIR --pairs 30`, then `node scripts/release-perf-report.mjs BASE_DIR CANDIDATE_DIR`. Repeat both sides of a p95 increase over 10%. The receipt check counts admissions, not model successes: the intentionally empty installation in the binding test cannot run the Planner.
