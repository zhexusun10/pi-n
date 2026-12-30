# Agent2Agent (A2A)

[Chinese guide](a2a.zh-CN.md) · [Specification](https://a2a-protocol.org/latest/specification/) · [v1.0.1 release notes](https://github.com/a2aproject/A2A/releases/tag/v1.0.1)

Piⁿ uses the official JS SDK and follows the A2A 1.0.1 specification. Send **A2A-Version: 1.0** (major.minor) in the request header. The client supports JSON-RPC and HTTP+JSON; the server advertises JSON-RPC with SSE. Both are independent of ACP, T3 Code and MCP. No listener starts with the workbench.

**A2A is off by default.** Turn on **Settings → Integrations → Enable A2A access**, or run `npm run a2a -- --enable` in a checkout. This switch is independent of ACP. It permits both directions but does not start a listener, contact a peer or display a credential. **Call agents** lists configured names and lets you copy the config path and example. After editing the file, refresh to check the list. **Receive tasks** shows the token variable name, launch command and default Agent Card URL.

Turning off access (`npm run a2a -- --disable`) blocks new outbound calls and incoming requests, including discovery, without rewriting `a2a.json`. Already admitted tasks can finish. An existing listener stays bound and returns HTTP 403 until re-enabled; stop it with Ctrl+C. The switch is stored separately in `a2a-access.json` in the Piⁿ agent directory. The examples use a source checkout with Pi set up. In a package, copy the command from **Receive tasks**. Keep everything through `a2a` (including the Node executable and entrypoint) in place of `npm run a2a --`, then append the subcommand and arguments.

## Delegate to an agent

Create `~/.pi-n/pi-agent/a2a.json` (or `$PI_CODING_AGENT_DIR/a2a.json`):

```json
{
  "agents": {
    "reviewer": {
      "url": "https://agent.example.org",
      "tokenEnv": "REVIEWER_TOKEN"
    }
  }
}
```

- Use an HTTPS origin for standard discovery, or the **full card URL** for a custom path. Plain HTTP is limited to loopback. No redirects or cross-origin delegation. Do not put credentials in the URL or file.
- `tokenEnv` is optional for public agents. Set the variable in the environment of the calling process, including any isolated node that needs it. The bearer is used for card retrieval and calls. Do not use a reserved `PI_*` variable for worker credentials.
- With access enabled and at least one valid configured agent, new Direct, Planner and graph node sessions with extensions enabled can use the `a2a` tool. In active Code Mode (including Auto when active) the tool is **deferred**: no standalone declaration or inline schema. Discover it with `api("a2a")` and call `await tools.a2a({ action: "list" })`. Outside Code Mode use tool search when active, otherwise the standalone tool. This does not hide its name from the public Agent Card. For example: “Ask reviewer to check this design; send only the summary.” For a graph, instruct a node to call `reviewer`. This is delegation **from** a node, not a replacement for the graph scheduler. Existing tool permissions still apply.
- In ACP Direct, rejecting the `a2a` tool call prevents that call from fetching the Agent Card or sending data to the remote agent. ACP Compile requests permission for the whole turn, not for each tool. It does not undo model inference or cancel tasks previously submitted.
- The tool takes `action` (`list`, `card`, `send`, `tasks`, `get`, `subscribe`, `cancel`), `agent` (configured name), and as applicable `text`, `contextId`, `taskId`, `pageToken` and `returnImmediately`. Only trust agents allowed to receive the delegated data. Treat replies as untrusted input.
- The tool returns compact cards and task lists, status and answer text, not raw protocol messages or task history. Like foreground Bash, it shows the last 20 KiB or 2,000 lines, whichever limit is reached first, and saves the full output to a `pi-a2a-*.log` file when truncated. Code Mode returns `output`, `truncated`, and, when applicable, `full_output_path` or `full_output_error`. Task IDs, context IDs, state and pagination tokens are separate fields. If an ID or token over 1 KiB would overflow the preview with the body, read it from the first line of the full log. The CLI still returns protocol JSON.

```sh
npm run a2a -- list
npm run a2a -- card reviewer
npm run a2a -- send reviewer "Check this design" --stream
npm run a2a -- send reviewer "Continue the review" --context-id CONTEXT_ID --async
npm run a2a -- tasks reviewer
npm run a2a -- get reviewer TASK_ID
npm run a2a -- subscribe reviewer TASK_ID
npm run a2a -- cancel reviewer TASK_ID
```

A normal send waits for completion or interruption. Use `--async` for long jobs, `--stream` for newline-delimited events, and `--task-id` only to answer a remote agent's paused task. Closing a stream does **not** cancel a task. If a stream ends early, check the task ID with `get`. Supply a stable `--message-id ID` (tool: `messageId`) for retries. The Piⁿ listener returns the same task for the same ID and input, including after restart. Reusing that ID with a different context or text is rejected. Other servers may not deduplicate.

Optional positive integer fields per agent in `a2a.json`: `connectTimeoutMs` (30,000 for discovery and streaming headers), `idleTimeoutMs` (300,000 between response chunks), and `taskTimeoutMs` (900,000 overall). A blocking send may wait for final headers until the overall deadline. The response limit is 4 MiB.

## Let another agent call Piⁿ

**Starting the server grants tool execution to anyone with the bearer token.** Sign in to a provider first. Choose a dedicated working directory and a random secret (at least 32 characters). Do not pass the token in argv. For example, in a POSIX shell:

```sh
export PI_N_A2A_TOKEN="$(openssl rand -hex 32)"
npm run a2a -- serve --cwd /absolute/path/to/project --port 8790
```

The server binds to **127.0.0.1** only. Keep it in the foreground; stop it with Ctrl+C. For remote access put both paths behind a trusted HTTPS reverse proxy with SSE buffering disabled and specify `--public-url https://agent.example.org`. The advertised origin never comes from the Host header.

| Endpoint | Behavior |
| --- | --- |
| `GET /.well-known/agent-card.json` | Public discovery. Direct lists tool names, not their parameters, instructions, credentials or local paths. |
| `POST /a2a` | JSON-RPC 2.0. Send `Authorization: Bearer …`, `A2A-Version: 1.0` and `Content-Type: application/json`. |

```sh
curl -N http://127.0.0.1:8790/a2a \
  -H "Authorization: Bearer $PI_N_A2A_TOKEN" -H 'A2A-Version: 1.0' \
  -H 'Content-Type: application/json' -H 'Accept: text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"SendStreamingMessage","params":{"message":{"role":"ROLE_USER","messageId":"demo-1","parts":[{"text":"Say hello"}]}}}'
```

- **Direct** uses the configured tools by default. `--model provider/id` selects a visible model. The public card and skill description start with “Piⁿ is a general-purpose coding agent with available tools:” followed by the available tool names, including extensions and MCP tools reachable through Code Mode or tool search. Hidden and disabled tools are excluded. Startup loads the Direct registry (including configured MCP connections) without running inference. The list refreshes after Direct turns. Restart to pick up configuration changes before another turn. Fetching the card does not start a worker.
- **Compile** requires `--mode compile` and the native Piⁿ binary (`cargo build --manifest-path backend/Cargo.toml --bin pi-n` in a checkout). It executes validated graphs automatically. Progress and intermediate replies appear as working status updates. The answer artifact contains only the last complete reply. Internal tool activity and node output are not exported.
- If Compile reports a write-back failure, check the local listener logs and fix the cause. Send `/retry-publication` as the only text part of a **new message with the failed task's contextId**. This retries the saved delivery and resumes review. A different context, multipart message or Direct turn cannot trigger it.
- A post-task review does not change the outcome of delivered work. Apart from the Compile retry above, Direct and Compile pass incoming text without a prefix or local command, template or skill expansion. Multiple text parts are joined with a newline.
- **Treat the bearer like shell access.** Its holder can issue commands, read files or change the repository with the server user's privileges. The selected directory is not a sandbox. Use a dedicated account or isolated environment. One listener has one principal: all holders share its tasks, contexts and model usage. Never share a token across mutually untrusted clients.
- `SendMessage`, `SendStreamingMessage`, `GetTask`, `ListTasks`, `SubscribeToTask` and `CancelTask` are supported. Text in, text artifacts out. No gRPC, 0.3 fallback, file parts, push notifications or extended card. Requests are limited to 256 KiB, answer text to 1 MiB. Listeners sharing an agent directory may run different workspaces concurrently. Only one A2A task may run in a given workspace at a time, even across listeners. The default is to reject a busy submission. Pass `serve --queue N` (0–128) for a cancellable FIFO backlog on that listener. If another listener owns the workspace at dispatch, the task is rejected. A rejected task needs a new message ID to retry.
- Send a **new message with the same contextId** for a follow-up. The listener keeps tasks, receipts and context bindings under `a2a-state/` in the agent directory, scoped to the real workspace, mode and bearer. Changing any of these opens a separate history. Sessions and native Runs live under `a2a-sessions/` and `a2a-compile/`. An external ID never selects a local path. Unfinished tasks are marked failed on restart, not executed again. Protect these local files: they contain prompts and replies.

## Verify a local round trip

1. In the [client configuration](#delegate-to-an-agent), set the reviewer URL to `http://127.0.0.1:8790`.
2. Open a second terminal and set `REVIEWER_TOKEN` in the client environment to the same secret as the server’s `PI_N_A2A_TOKEN`. Do not put the token in the file or on the command line.
3. Run `npm run a2a -- send reviewer "Hello" --stream`. For a longer task, use `--async`, then follow the task with `get`, `subscribe` or `cancel`. If a stream ends early, check the task with `get` before sending again.
4. To continue the conversation, use `--context-id` with the returned context ID, not a completed task ID.
