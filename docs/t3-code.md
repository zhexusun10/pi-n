# Piⁿ in T3 Code

[Chinese guide](t3-code.zh-CN.md)

T3 Code is the client. The Piⁿ launcher is a local [ACP provider](https://t3.codes/docs/providers-acp), **not** T3's built-in Pi provider. Neither mode requires an open workbench, global Pi CLI or network listener. Direct runs on Node.js alone. Compile also uses the local Piⁿ binary.

## Connect

1. On the T3 server machine, sign in under **Piⁿ → Settings → Provider**. Under **Settings → Model → Manage visible models**, make sure the model you want is visible. Open T3 Code once if it hasn't created its user directory yet.
2. In **Piⁿ → Settings → Integrations**, turn on **Enable ACP access**, then click **Add to T3 Code**. Enabling ACP alone does not read or write T3 settings. Neither action installs or starts T3 Code.
3. Select **Piⁿ** and a model in T3 Code. T3 v0.1.16 watches its settings file; refresh providers if needed. If no models appear, check the server's user account, `PI_CODING_AGENT_DIR` and credentials. Do not put secrets in command arguments.

Only an explicit add writes `providerInstances.pi-n` in `<T3CODE_HOME>/userdata/settings.json` (default `~/.t3/userdata/settings.json`). If another ID already points to the same launcher, Piⁿ reuses it without changing its name, color, environment variables or enabled state. Conflicting IDs, malformed files and file links are not overwritten. If another client is editing settings, wait for it to finish before retrying. Turning ACP off does not remove T3 providers or threads.

## Checkout and CLI

For a checkout, use Node.js 22.19+, npm and Git. From a fresh clone:

```sh
git submodule update --init --recursive
npm ci --ignore-scripts
npm run pi:setup
npm run --silent acp -- --enable
npm run --silent acp -- --add-to-t3
```

Disable with `npm run --silent acp -- --disable`. `npm run --silent t3:config` only prints the provider JSON. Packaged launchers accept the same flags, e.g. `pi-n-acp --enable` then `pi-n-acp --add-to-t3`.

## Manual setup

Open **Manual setup** in Piⁿ to copy the actual path for this installation. In **T3 Code → Settings → Providers → Add provider → Show more → Local ACP command**, fill in **Executable**. For an existing provider with **Not found**, edit **Runtime** instead of deleting the provider. **Never paste JSON into Executable.**

| Installation | Executable | Arguments |
| --- | --- | --- |
| macOS desktop | `/Applications/Pi^n.app/Contents/Resources/runtime/pi-n-acp` | None |
| Windows desktop | `runtime\pi-n-acp.exe` inside the installation | None |
| Release archive (system Node.js on PATH) | `pi-n-acp` or `pi-n-acp.exe` inside the archive | None |
| Source checkout | Absolute Node.js path from Piⁿ | Absolute `engine/entrypoint.mjs` path, then `acp`, one literal argument per row |

On **Identity**, set **Label** to `Piⁿ`, then explicitly set **Instance ID** to `pi-n`. **Accent color** is `#2B66E5` (optional). **Advanced settings** includes a JSON snippet for manual merging only.

For a packaged launcher, leave **Arguments** empty. For a source checkout, click **Add argument** for each argument shown in Piⁿ. Enter it without quotes, then press Tab and wait for T3 to save it.

**Existing threads:** T3 generates `acpRegistry_local_acp` from the default label `Local ACP`. If you already use that ID, keep it so existing threads still resolve their provider. Edit the display name and color under **Settings → Providers** instead. T3 v0.1.16 shows an accent badge, not a custom icon for local ACP commands.

## Direct: see work in progress

In T3 Code v0.1.16, select **Settings → Chat → Tool calls in chat → Show all**. During a turn, click the activity under **Working for …** (for example, **Read …** or **Running rg**) to expand earlier steps and inspect commands and results. After the reply, expand **Worked for …**. T3 groups these steps even with **Show all** selected.

Direct announces a tool as soon as the model provides its name and ID, then fills in the file or command when execution starts. If the model sends no visible output for the first 10 seconds, clients supporting ACP notices get one update. A model may take time before requesting any tools.

## Compile: chat with Planner

Choose **Piⁿ Mode → Compile** in T3's model picker (CLI: `--option mode=compile`). **Direct** is the default. This is separate from T3's Plan interaction mode. Desktop and release packages include the native runtime. In a checkout, build it once and rebuild after backend changes:

```sh
node scripts/cargo.mjs build --manifest-path backend/Cargo.toml --bin pi-n
```

- **Authorize the whole turn.** Supervised can decline before Planner starts. With Full Access on a trusted project, no separate click is needed. Once authorized, Planner and workers can execute commands and change files without further tool prompts. Piⁿ automatically approves **validated, nonempty** graphs for this conversation only. This does not toggle the workbench's Auto Approve preference. Nodes share the source project by default. To let the Planner choose [private workspaces](user-guide.md#choose-node-workspace-isolation), set `PI_N_ISOLATED_WORKSPACES_ENABLED=true` in the ACP host environment.
- **Follow the Planner’s replies, tool status and result previews** during planning and review. Graph reads and edits (`read_graph`, `edit_graph`) appear like any other tool calls. Reloading replays the activity without running the tools again. The runtime dispatches nodes, integrates changes and returns to Planner for review, including any further planning and execution. The turn stays open until that work settles. Node and Merger streams and the internal review prompt stay out of chat. A clarification without a graph starts no nodes. Stop cancels the current turn, not changes already written. After a stop, ask Planner to revise the graph to run new work. A question alone does not resume stopped nodes.
- **Retry a failed write-back.** Correct the reported cause, then send `/retry-publication` alone in the same Compile thread. This retries the saved results and resumes scheduling and review without repeating the completed nodes. An ordinary message does not authorize a retry.
- An interrupted post-task review does not invalidate a delivery. The Planner can still schedule repairs by editing the graph.
- **Keep talking in the same thread.** The selected model and thinking level apply to Planner and workers. The runtime and Planner context persist under `acp-compile/` in the agent directory. Switching modes keeps Direct and Compile contexts separate. Reload restores the selected mode even if you have not sent a message since switching. Only Direct can fork. Compile shows graph progress separately from chat. Usage includes the Planner, nodes and Merger. ACP v1 reports session token totals and v2 reports tokens for the completed turn. Cost is cumulative in both; context size is the Planner’s, not a sum of windows. Once execution is authorized, only the Planner receives the client’s MCP servers. Direct commands and skill aliases are not forwarded to Compile.

## Resources

- Only an external client launches the stdio adapter. Model discovery, configuration and replay do not start a Pi worker or client MCP servers. Extension-provided commands refresh on the first prompt.
- **Release idle workers** applies to Direct and Compile and defaults to 5 minutes. Compile keeps a private native runtime for the conversation, never across trust or MCP changes. Each turn still needs permission. The session limit is not a cap on nodes within a graph. **After each turn** gives the lowest idle memory at the cost of a cold start on the next message. The connection and transcript remain; memory for the adapter itself is released on disconnect.
- **One writer per conversation.** A session belongs to the connection that opened it until `session/close` or disconnect, even if its worker is idle or released. To move a conversation to another client, close it in the first client and then resume it in the second. Listing and inspecting session options do not take a writer slot.
- **Concurrent sessions** defaults to 3 (1–8), shared by ACP clients using the same agent directory. If all are busy, retry after a turn finishes. Changing settings never interrupts a running turn. Disabling access prevents new work and closes idle connections.
- The settings panel shows sampled adapter + Direct worker RSS, not Compile subprocesses, T3, model servers or child tools. Samples refresh about every five seconds. Preferences live in `acp.json` in the Piⁿ agent directory, not in project files. Only the ACP adapter uses them.

## Scope and permissions

- The same stdio launcher negotiates **ACP v2 Preview** when offered, or **ACP v1**. No new flags or T3 settings are needed. For other ACP clients use the same executable and arguments, or `npm run --silent acp` from the checkout. Only JSON-RPC goes to stdout.
- In v2, `session/prompt` returns a `messageId` on insertion. Watch `state_update` for completion (`idle`), cancellation or errors. Additional prompts wait in order. Retry the same submission with the same `idempotencyKey` to avoid repeating retained work. `session/resume` returns current state; include `replayFrom: { type: "start" }` to replay the transcript through `replay_complete` first. Only Direct supports whole-session forks.
- In v2, `$/cancel_request` withdraws a waiting prompt and all pending retries with the same key, not a message already inserted. `session/cancel` stops the active turn and withdraws all earlier waiting prompts. `session/close` also releases the session and, if it interrupted a turn, sends the final `idle` update with `stopReason: "cancelled"` before replying.
- Models and thinking levels come from Piⁿ Direct. Model IDs too long for T3's 128-character limit, or with `/` in the provider name, use stable `pi-n-…` aliases in the picker protocol. Pi still sends the original ID to the model provider.
- Supports Direct extensions, slash commands, skills (`$name`), text, resource links, embedded text and images (vision model required). T3's stdio/HTTP MCP servers are registered for that session only. Use unique server names and absolute stdio executable paths. Both protocol versions reject additional workspace roots and custom system prompts. Commands requiring a Pi-specific interactive dialog must be configured in Piⁿ. Graph visualization remains a workbench feature; background Bash and Code Mode jobs also run under ACP, keeping the turn open until they finish.
- Each session runs in the requested project directory. **Not a sandbox.** Start with **Supervised**: in Direct, reads run directly and other tools ask T3 for permission. Compile requests execution permission for the whole turn instead. T3 may automatically approve based on the tool and selected permission mode. Trust the client and its configured MCP servers: starting an MCP server may execute local code. Pi project-local configuration is untrusted by default; append `--trust-project` only for an instance restricted to trusted repositories.
- Authentication and models default to `~/.pi-n/pi-agent` (override with `PI_CODING_AGENT_DIR`). In v2, `auth/logout` ends access on that connection, not shared provider logins. Direct ACP history is separate under `acp-sessions/`. Use T3's **List sessions** for a project to import a previous ACP conversation. Reopening and whole-session forks require the original project directory. Empty probes create no conversation. Workbench runs are not imported or overwritten.

## Acceptance

```sh
npm run test:acp
npm run test:acp-compile
npm run test:t3
npm run test:t3 -- --browser
```

`test:acp-compile` builds and exercises the native runtime. `test:t3` requires that build and the real `t3` CLI on `PATH` (or `T3_BIN` pointing to its absolute executable). The browser option also needs Playwright Chromium (`npx playwright install chromium`). To verify a relocated desktop build, run its bundled Node with `scripts/accept-t3.mjs --browser --entrypoint /path/to/runtime/engine/entrypoint.mjs` from this checkout. The test uses a temporary home, Git project and loopback inference endpoint. It checks model discovery and reasoning level selection, a real file write, restart with the original native transcript, and a call to T3's own MCP server bound to the correct thread. It also switches to Compile, verifies a node's file write and Planner's review, and restarts T3 to continue the same graph. The browser path also holds the model response open while checking the wait notice, pending call, file read, search and command in T3's live activity log. It changes models, interrupts a streaming reply, sends another turn and checks Supervised rejection of both a Direct edit and an entire Compile turn before Planner starts. No live model credentials are needed.
