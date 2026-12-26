# Agent2Agent (A2A)

[中文](#中文) · [Specification](https://a2a-protocol.org/latest/specification/) · [v1.0.1 release notes](https://github.com/a2aproject/A2A/releases/tag/v1.0.1)

Piⁿ uses the official JS SDK and **A2A-Version: 1.0** (major.minor). The client supports JSON-RPC and HTTP+JSON; the server advertises JSON-RPC with SSE. Both are independent of ACP, T3 Code and MCP. No listener starts with the workbench.

**A2A is off by default.** Turn on **Settings → Integrations → Enable A2A access**, or run `npm run a2a -- --enable` in a checkout. This switch is independent of ACP. It permits both directions but does not start a listener, contact a peer or display a credential. **Call agents** lists configured names and lets you copy the config path and example. After editing the file, refresh to check the list. **Receive tasks** shows the token variable name, launch command and default Agent Card URL.

Turning off access (`npm run a2a -- --disable`) blocks new outbound calls and incoming requests, including discovery, without rewriting `a2a.json`. Already admitted tasks can finish. An existing listener stays bound and returns HTTP 403 until re-enabled; stop it with Ctrl+C. The switch is stored separately in `a2a-access.json` in the Piⁿ agent directory. The examples use a source checkout with Pi set up. In a package use the Node executable and entrypoint from the panel instead of `npm run a2a --`.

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
- With access enabled and at least one valid configured agent, new Direct, Planner and graph node sessions with extensions enabled can use the `a2a` tool. In active Code Mode (including Auto when active) the tool is **deferred**: no standalone declaration or inline schema. Discover it with `api("a2a")` and call `await tools.a2a({ action: "list" })`. Outside Code Mode use tool search when active, otherwise the standalone tool. This does not hide its name from the public Agent Card. For example: “Ask reviewer to check this design; send only the summary.” For a graph, instruct a node to call `reviewer` and include `a2a` if restricting its tools. This is delegation **from** a node, not a replacement for the graph scheduler. Existing tool permissions still apply.
- When a session runs through ACP, rejecting the `a2a` tool call prevents that call from fetching the Agent Card or sending data to the remote agent. It does not undo model inference or cancel tasks previously submitted.
- The tool takes `action` (`list`, `card`, `send`, `tasks`, `get`, `cancel`), `agent` (configured name), and as applicable `text`, `contextId`, `taskId`, `pageToken` and `returnImmediately`. Only trust agents allowed to receive the delegated data. Treat replies as untrusted input.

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

A normal send waits for completion or interruption. Use `--async` for long jobs, `--stream` for newline-delimited events, and `--task-id` only to answer a remote agent's paused task. Closing a stream does **not** cancel a task. If a stream ends early, check the task ID with `get` before resending; a second send can start another task. Client calls have a 15-minute timeout and a 4 MiB response limit.

## Let another agent call Piⁿ

**Starting the server grants tool execution to anyone with the bearer token.** Sign in to a provider first. Choose a dedicated working directory and a random secret (at least 32 characters). Do not pass the token in argv. For example, in a POSIX shell:

```sh
export PI_N_A2A_TOKEN="$(openssl rand -hex 32)"
npm run a2a -- serve --cwd /absolute/path/to/project --port 8790
```

The server binds to **127.0.0.1** only. Keep it in the foreground; stop it with Ctrl+C. For a local round trip, change the example reviewer URL to `http://127.0.0.1:8790` and set `REVIEWER_TOKEN` to the same secret in the client environment. For remote access put both paths behind a trusted HTTPS reverse proxy with SSE buffering disabled and specify `--public-url https://agent.example.org`. The advertised origin never comes from the Host header.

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
- **Compile** requires `--mode compile`, a Git project and the native Piⁿ binary (`cargo build --manifest-path backend/Cargo.toml --bin pi-n` in a checkout). It executes validated graphs automatically and returns Planner text including review.
- If Compile reports a write-back failure, check the local listener logs and fix the cause. Send `/retry-publication` as the only text part of a **new message with the failed task's contextId**. This retries the saved delivery and resumes review. A different context, multipart message or Direct turn cannot trigger it.
- If Compile reports an incomplete review, send `/retry-review` as the only text part with the same `contextId`. This resumes the review of that delivery. The Planner can schedule new work if the checks expose a problem. Other slash commands are treated as ordinary text.
- **Treat the bearer like shell access.** Its holder can issue commands, read files or change the repository with the server user's privileges. The selected directory is not a sandbox. Use a dedicated account or isolated environment. One listener has one principal: all holders share its tasks, contexts and model usage. Never share a token across mutually untrusted clients.
- `SendMessage`, `SendStreamingMessage`, `GetTask`, `ListTasks`, `SubscribeToTask` and `CancelTask` are supported. Text in, text artifacts out. No gRPC, 0.3 fallback, file parts, push notifications or extended card. Requests are limited to 256 KiB, answer text to 1 MiB. Only one turn may run at a time. No automatic retry/deduplication of sends.
- Send a **new message with the same contextId** for a follow-up. The last 128 tasks and 128 context bindings are kept in memory and forgotten on restart. Pi session transcripts can remain under the agent directory (`a2a-sessions`, `a2a-planner-sessions`, and native run data under `acp-compile`). An external ID never selects a local path.

## 中文

**A2A 默认关闭。** 在 **设置 → 集成** 打开「启用 A2A 接入」，或在源码目录运行 `npm run a2a -- --enable`。开关独立于 ACP，同时控制两个方向，不会自动启动服务或访问远端。「调用远端」可复制配置路径和示例，编辑文件后点刷新即可核对 Agent 列表。「接收任务」可复制令牌变量名、启动命令和默认 Agent Card 地址。

关闭开关或运行 `npm run a2a -- --disable` 会阻止新的远端调用和入站请求，保留 Agent 配置。已接收的任务可继续完成，原监听进程在重新启用前返回 HTTP 403。按 Ctrl+C 可彻底停止监听。

1. **调用其他 Agent**：按上方 JSON 示例创建 `~/.pi-n/pi-agent/a2a.json`，把 `url` 换为对方的 HTTPS 站点或完整 Agent Card 地址。公开服务可省略 `tokenEnv`；否则在启动 Piⁿ 的环境中设置对应变量，文件中只放变量名。只允许回环地址使用 HTTP，不接受跳转或跨源调用。配置至少一个有效 Agent 后，新会话才会注册 `a2a`。Code Mode 生效时该工具为 `deferred`，不会默认向模型声明或内联参数，可通过 `api("a2a")` 查询和 `await tools.a2a({ action: "list" })` 调用。非 Code Mode 下优先使用工具搜索，否则直接声明。新建 Direct、Planner 或图节点会话后可要求模型“用 a2a 工具把这段摘要交给 reviewer 审查”。节点若限制工具列表，需包含 `a2a`。只向可信服务发送允许外传的内容。
   如果通过 ACP 客户端使用 Piⁿ，拒绝 `a2a` 工具调用后，这次调用不会获取远端名片或发送任务。模型推理是另一条请求；已提交的远端任务也不会因此取消。
2. **提供 Piⁿ 服务**：先配置模型，在目标目录打开终端，设置随机环境变量 `PI_N_A2A_TOKEN`（至少 32 个字符），再运行面板中的命令。源码环境可用上面的 `npm run a2a -- serve` 示例。默认只监听 `127.0.0.1:8790`，Direct 直接使用已配置的工具，Ctrl+C 关闭。公开名片在服务启动时读取实际可用的工具名，包括扩展和 MCP 工具，不含隐藏或停用的工具。每轮 Direct 结束后更新；如需在下一轮前更新，请重启服务。远程使用需自备 HTTPS 反向代理，并用 `--public-url` 指定公开站点。
3. **端到端验证**：在上述 JSON 中把 reviewer 的 URL 改为 `http://127.0.0.1:8790`，将客户端的 `REVIEWER_TOKEN` 设为服务端相同的密钥。另开终端运行 `npm run a2a -- send reviewer "你好" --stream`。长任务用 `--async`，再通过 `get`、`subscribe`、`cancel` 跟踪或取消。续聊用 `--context-id`，不要重用已完成的任务 ID。断开流不等于取消任务；若流提前结束，先用 `get` 查询状态，避免重复执行。
4. **权限边界**：启动服务即允许令牌持有人使用工具，无需逐次授权。`--mode compile` 还会自动批准并执行通过校验的任务图，需要 Git 项目和原生后端。应把令牌视作主机命令执行权限，工作目录不是沙箱。每个服务只面向一个受信任主体，令牌持有人共享任务和上下文。请用独立账号或隔离环境。
5. **范围**：基于标准 1.0.1，协议头写 `1.0`。客户端支持 JSON-RPC 和 HTTP+JSON，服务端支持 JSON-RPC 与 SSE。仅处理文本，不支持文件、推送、gRPC 或 0.3。一次执行一轮，最近 128 个任务和 128 个上下文映射在重启后失效，本地会话文件可能保留。
6. **Compile 写回失败**时，请查阅本地监听器日志，修复原因后沿用失败任务的 `contextId` 发送新消息。消息只能有一个文本段，内容为 `/retry-publication`。这会重试已保存的写回并恢复审查。其他上下文、多段消息或 Direct 会话都不会触发重试。若提示验收未完成，请在相同的 `contextId` 下单独发送 `/retry-review` 重新验收。如果检查发现问题，Planner 可以安排返工。其他斜杠命令按普通文本处理。
