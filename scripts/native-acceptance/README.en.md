# 10b native acceptance checks for 10-final

[Chinese original](README.md)

Run from the repository root with Node 24 x64 and the locked dependencies, including esbuild and Playwright. Do not download a browser.

```sh
node scripts/native-acceptance/windows.mjs --dry-run
node --test scripts/native-acceptance.test.mjs
```

Even without arguments, the first command only prints the plan and the current generated media type. It does not probe the system or connect to any port. The second uses synthetic HTTP and Tauri events, in-memory SQLite and temporary files to verify the probes. It does not start the desktop app, a browser, a model or a shell session. **Neither command constitutes a native pass.**

The VM-only smoke step records `native.performance`: launch to WebView2 first contentful paint (null if unavailable), P50/P95 over 20 read-only backend URL IPC calls, and per-process working set and cumulative CPU milliseconds while visible, hidden and idle. Compare the two background samples by PID and birth time, using the actual sampled timestamps. Working set includes shared pages. Wait for the prompt before restoring the window.

## Why not run the app on a development machine?

- `src-tauri/tauri.conf.json` fixes the identifier at `io.github.zhexusun10.pi-n`. The Windows single-instance plugin registers first in `src-tauri/src/lib.rs`. A second instance reveals the existing window. Changing the executable name, HOME, working directory, port or WebView2 profile does not isolate single-instance behavior or OS integration.
- `src-tauri/src/backend.rs` obtains Tauri’s `app_data_dir`. The sidecar launcher in `sidecar.rs` **resets** the child’s `PI_N_DATA_DIR` to the `data` subdirectory. The shell also stores state under `app_local_data_dir`. It no longer scans the installation’s `.pi-n` directory.
- `crates/host/src/runtime_lock.rs` and `backend/src/startup.rs` lock `runtime.lock`, retaining the parent lock on redirection. These locks do not isolate profiles or prevent an existing instance from activating first. The harness therefore offers no commands for launching on the host, choosing arbitrary paths or ports, attaching to an existing browser, installing, uninstalling or cleaning up.

## Three independent disposable Windows snapshots

1. Work only in clean Hyper-V, VMware or VirtualBox guests running Windows 11 x64. Use the machine name **PIN-VM-10B**, no domain, a fresh standard local user with a three-character Chinese name (for example, `测试员`), a local C: drive, default profile directories and one display at 150% scaling. Preinstall WebView2 Evergreen, 64-bit Windows PowerShell able to run local scripts, Node 24 and offline source dependencies. Do not relax execution policy. Allow no signed-in accounts, secrets, history, earlier installs or apps with the same identifier, PowerShell profiles, automation agents, WebView2 policies or other operators.
2. After provisioning, **remove the network adapter**. Disable shared folders and drives, redirection, clipboard sharing, proxies, port forwarding, host communication and other sessions. Confirm there are no Piⁿ processes, tray entries, startup items, shortcuts, uninstall registrations, old data or directory junctions. Do not borrow a personal VM. CIM, names and UUIDs only help prevent mistakes; they do not prove these external conditions. Stop if you cannot verify them. Use a separate terminal without proxy variables, `PI_N_*`, `WEBVIEW2_*`, `GIT_*`, `NODE_OPTIONS` or `NODE_PATH`.
3. Prepare three images: `fresh` with Git; `upgrade` with Git, trusted older Node and tools already early in PATH, plus an older official installer; and `no-git` with no Git, shim or managed cache. Use prebuilt images only. **Do not change PATH.** Invoke the acceptance Node binary by absolute path. Keep sources and tools outside the test root. Manually record `where.exe node`, `where.exe git`, versions or absence, and the image ID. Do not simulate missing Git by hiding it.
4. Create an empty local `C:\PiN-Lab` in the guest. Place only independently verified official `Pi-n_<version>_x64-setup.exe` installers (two for upgrade) and a UTF-8 `disposable.json` without a BOM there. Obtain lowercase SHA-256 values for the installer, packaged GUI and `runtime/pi-n.exe` from a trusted release manifest or independently signature-verified artifacts, not from the installation under test. Check the signing policy, package origin and version-to-commit mapping. Missing official packages or trusted hashes block the test. Script hash checks do not replace release signature verification. Only three-part stable versions qualify. The `current` version must match the repository. In the VM, use `(Get-CimInstance Win32_ComputerSystemProduct).UUID` for `uuid` and `[guid]::NewGuid()` for a fresh `nonce` per snapshot. Declare `isolated` only after completing all manual checks.

```json
{
  "plan": "upgrade",
  "isolated": true,
  "uuid": "<VM UUID>",
  "nonce": "<new UUID>",
  "current": { "version": "2.9.1", "setup": "<sha256>", "gui": "<sha256>", "backend": "<sha256>" },
  "old": { "version": "2.8.9", "setup": "<sha256>", "gui": "<sha256>", "backend": "<sha256>" }
}
```

Versions are examples. For the other two snapshots, change `plan` and omit `old`. Do not pre-create `PiN Test [nonce]` or alter markers, checkpoints or packages. **Confirm each stage separately**; never run stages in a loop. The example uses a preinstalled guest Node path. Replace `begin` with the stage in the table.

```powershell
& 'C:\Tools\Node24\node.exe' scripts/native-acceptance/windows.mjs --vm begin I-OWN-DISPOSABLE-PIN-10B
```

## Manual actions and executable checkpoints (guest only)

| Plan | Action → stage | Pass criteria |
| --- | --- | --- |
| All | `begin` → manually install with the corresponding official NSIS wizard. For upgrade, **install old first**. | Use only the printed, new `Desktop [应用]` path. Install for the current user, keep the Start menu entry, select a desktop shortcut and clear “Run after installation.” Stop if the wizard changes the target, finds existing files or apps, or asks to force-close anything. |
| All | Before first launch: `installed` | Verify GUI and backend hashes, staged version, private Node, engine, Start menu and absence of a pre-existing profile. Manually check the installed app version and both shortcut targets and icons. Do not double-click to test an already running app. The script exclusively creates one unrelated sentinel inside the new installation. |
| fresh | `smoke` (only automatic launch). At each prompt, hide with X, show from the tray, then exit from the tray. | Minimizing is not hiding. Require the same window throughout, one tray entry, no clipping or blurring and no tray entry after exit. Do not approve, submit a prompt or open another window. See evidence below. |
| upgrade / no-git | With no process running, launch from Start for the first time. Select synthetic project `Unrelated [测试]` and enable launch at login in Settings. Hide and restore once → `live`. | Check the single shell and its child backend, `--autostart` path, dialogs at 150% and project name. For upgrade, open Settings, the model list and terminal, quit normally and cold-start again to populate the old WebView, runtime and settings caches. Record actual cache presence and versions without clearing them. For no-git, require offline startup, download failure, retry and manual installation guidance. Do not install online. Check again after autostart. |
| upgrade / no-git | With the app running, start an interactive uninstall from Installed apps. Choose Cancel/No at the close prompt → `cancelled`. | If no cancellation is offered, record failure. Do not confirm forced termination. Shell and backend PIDs **and creation times**, files, shortcuts and startup registration must be unchanged. Restore the same window manually. Check the project is usable and the original terminal echoes input. Relaunching does not count. |
| upgrade | Exit from the tray, verify process tree and listeners have been released, then manually upgrade in place with **current**. Keep data and disable launch on finish → `upgraded`. | Verify new version and hashes, no old bundled files or processes, and unchanged path, shortcuts and project sentinel. Do not move data before opening. |
| upgrade | Reboot the guest, sign in as the same user and wait for autostart without launching manually → `restarted`. | Require one new process pair and a restorable hidden tray launch. Manually verify version, prior settings and project state, and cache reuse or safe rebuilding. Check that command lines and module paths use the new runtime and private Node, not older PATH tools. This verifies restart after an NSIS upgrade, **not** the network updater, signature rejection or automatic restart chain. Mark those BLOCKED without a separate trusted offline update environment. |
| All | Disable launch at login in Settings if enabled and verify. Quit normally, confirm no processes, then interactively uninstall the official package, retaining data → `removed`. | Require no app processes, bundled runtime/node, main executable, Start menu or desktop links, or Run entry. PATH hash must be unchanged. Manually verify removal of the uninstall registration and preservation of other system shortcuts and unrelated processes. Record retained user data directories without cleanup. Preserve the unrelated sentinel, every sibling-project file hash and every empty directory. |

At each step check the prepared inventory of **other synthetic** files and directories and the PIDs and start times of unrelated processes. The automated inventory covers the sibling project (including same-named runtime and node directories and empty directories) and unrelated files in the installation, not the entire system. Use each snapshot exclusively. Never “fix” differences by changing unrelated content.

In another independent snapshot, manually verify wrong-target protection. Point the installer at a directory containing only synthetic runtime/node directories without an app marker. Installation must be blocked and the before/after inventories must match entry by entry. Never use a real directory.

## Smoke test scope and evidence

- Set a fresh HOME/TEMP, isolated model configuration, WebView2 user data and ephemeral CDP on `127.0.0.1` only for the child. The real data root remains the new guest user’s Tauri directory. Read `DevToolsActivePort` only in the new directory. Verify the sole IPv4 loopback listener, WebView2 command-line profile, parent PID, sidecar image and port, and IPC URL. Playwright then connects directly to that WebSocket without scanning ports. Block on policy overrides, ambiguous ownership, anything other than a single `tauri.localhost` page or incorrect DPI.
- Load a separate `graphApi` client from matching source in memory on the actual main page. Keep real IPC/HTTP and do not modify page fetch or application state machines. This measures **a cold client’s first write**, not the packaged UI’s first click. Manually verify packaged startup, rendering and project selection separately. Create one pending-approval draft in the synthetic directory without running a model. Expect `operation_epoch → save_graph → operation_status → snapshot`, four HTTP 200 responses with distinct request IDs and the same instance. Simulate only losing an acknowledged write response. Replay reads the original token and reprojects the same Run; never resend the write. HTTP success is not execution evidence.
- Use the real `desktopTerminal` in the same project to create a ConPTY, resize it, enter input, compute a marker once and exit naturally once. On hide and restore, verify `document.hidden`, the original process pair, the same port and a named read of the same Run on the same instance after restore. On exit, verify CDP disconnection, disappearance of PIDs, managed children and ports, and exclusive read-only access to `runtime.lock`. Only then open the fresh guest SQLite database read-only. Require one Run, only the four admission events from `creation.rs` (`created=1`), exactly one sealed receipt for the same token and no approval or execution. Manually verify no leftover terminal hosts, SSE closure on hide and resubscription on restore, actual handles and CPU. Do not infer these from counts.
- Each successful stage prints and exclusively saves `<stage>.json` with stage/at/plan, marker and PATH digests, shortcuts, startup count and inventory. Smoke also records native.media/owners/webview/protocol (sequence, statuses, instance, run, tokenHash)/terminal/visibility/store/released. Include `{revision, packageSha256, image, osBuild, webviewVersion, dpi, stage, manual:[{check,status,evidence}], result}` in the handoff, using PASS/FAIL/BLOCKED/UNKNOWN. Share only redacted counts, screenshot IDs and necessary failure details. Do not upload databases, command lines, full environments, raw tokens or debug URLs.
- Treat failure or timeout as UNKNOWN or FAIL. Record the last stage, exit code and first error. Do not retry, force-kill, continue installation or reuse the root. The script does not quit the app for you. If isolation remains intact, you may exit manually from the tray. Otherwise discard the guest snapshot. Never report a pass without evidence.

## macOS and Linux

Reuse the offline cases, synthetic project inventory, media type, epoch, token, receipt, named-read and SQLite criteria above. Each platform still requires its own offline guest and fresh user. Never target existing services. Record native evidence separately and do not run the Windows VM instructions.

- **macOS:** On both architectures verify signing and notarization, DMG drag-install, in-place upgrade, WKWebView data and keychain isolation, Dock Reopen, close/restore, login items and Cmd-Q. Use a Unix PTY, not WebView2 or ConPTY. Check case sensitivity, Unicode normalization, paths with spaces and missing Git or Command Line Tools shims.
- **Linux:** Current releases do not include a Linux desktop installer. Test the standalone backend, browser and HTTP Unix PTY with isolated HOME, XDG and `PI_N_DATA_DIR`. Check loopback, case sensitivity, permissions, symlink rejection and lock release on exit. If testing a desktop port separately, report WebKitGTK, Wayland/X11 and tray availability independently. Do not present these as Windows single-instance, NSIS or macOS results.
