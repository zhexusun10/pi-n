# Piⁿ in T3 Code / 在 T3 Code 中使用 Piⁿ

T3 Code is the client. The Piⁿ launcher is a local [ACP provider](https://t3.codes/docs/providers-acp), **not** T3's built-in Pi provider. Neither mode requires an open workbench, global Pi CLI or network listener. Direct runs on Node.js alone. Compile also uses the local Piⁿ binary.

## Connect / 接入

1. Configure a visible model in **Piⁿ → Settings → Providers** on the T3 server machine. Open T3 Code once if it hasn't created its user directory yet.
2. In **Piⁿ → Settings → Integrations**, turn on **Enable ACP access**, then click **Add to T3 Code**. Enabling ACP alone does not read or write T3 settings. Neither action installs or starts T3 Code.
3. Select **Piⁿ** and a model in T3 Code. T3 v0.1.16 watches its settings file; refresh providers if needed. If no models appear, check the server's user account, `PI_CODING_AGENT_DIR` and credentials. Do not put secrets in command arguments.

**中文快速接入：** 在运行 T3 服务的电脑上配置好 Piⁿ 模型。如果是第一次使用 T3，请先自行打开一次。进入 Piⁿ **设置 → 集成**，开启「启用 ACP 接入」，点击「添加到 T3 Code」，然后在 T3 的模型列表选择 **Piⁿ**。仅开启 ACP 不会读写 T3 设置，也不会安装或启动 T3。工作台不需要保持打开。

Only an explicit add writes `providerInstances.pi-n` in `<T3CODE_HOME>/userdata/settings.json` (default `~/.t3/userdata/settings.json`). A matching provider under another ID is reused without changing it. A disabled instance stays disabled. Conflicting IDs, malformed files and file links are not overwritten. If another client is editing settings, wait for it to finish before retrying. Turning ACP off does not remove T3 providers or threads.

添加时只向本机 T3 的 `settings.json` 添加 `pi-n`。若其他 ID 已配置相同入口，会沿用原实例，不更改名称、颜色、环境变量或启用状态。遇到同名冲突、损坏的配置或文件链接时不会覆盖。关闭 ACP 不删除 T3 配置或对话。

## Checkout and CLI / 源码与命令行

For a checkout, use Node.js 22.19+ and Git. From a fresh clone:

```sh
git submodule update --init --recursive
npm ci --ignore-scripts
npm run pi:setup
npm run --silent acp -- --enable
npm run --silent acp -- --add-to-t3
```

Disable with `npm run --silent acp -- --disable`. `npm run --silent t3:config` only prints the provider JSON. Packaged launchers accept the same flags, e.g. `pi-n-acp --enable` then `pi-n-acp --add-to-t3`.

## Manual setup / 手动接入

Open **Manual setup** in Piⁿ to copy the actual path for this installation. In **T3 Code → Settings → Providers → Add provider → Show more → Local ACP command**, fill in **Executable**. For an existing provider with **Not found**, edit **Runtime** instead of deleting the provider. **Never paste JSON into Executable.**

| Installation | Executable | Arguments |
| --- | --- | --- |
| macOS desktop | `/Applications/Pi^n.app/Contents/Resources/runtime/pi-n-acp` | None |
| Windows desktop | `runtime\pi-n-acp.exe` inside the installation | None |
| Release archive (system Node.js on PATH) | `pi-n-acp` or `pi-n-acp.exe` inside the archive | None |
| Checkout / older versions without a launcher | Absolute Node.js path from Piⁿ | Absolute `engine/entrypoint.mjs` path, then `acp`, one literal argument per row |

On **Identity**, set **Label** to `Piⁿ`, then explicitly set **Instance ID** to `pi-n`. **Accent color** is `#2B66E5` (optional). **Advanced settings** includes a JSON snippet for manual merging only.

在 Piⁿ 的「手动接入」中复制当前安装路径，填到 T3 的 **Local ACP command → Executable**。安装包使用 `pi-n-acp` 启动器时，**Arguments 留空**。源码或旧版若显示两项参数，请逐行点击 **Add argument** 填入，按 Tab 等待保存，不要加引号。已有实例报 **Not found** 可直接修改 **Runtime**，不必删除实例。新建时在 **Identity** 页填 `Piⁿ`、`pi-n` 和 `#2B66E5`。高级设置里的 JSON 仅用于合并配置文件，不要粘贴到 Executable。

**Existing threads / 已有对话：** T3 generates `acpRegistry_local_acp` from the default label `Local ACP`. If you already use that ID, keep it so existing threads still resolve their provider. Edit the display name and color under **Settings → Providers** instead. T3 v0.1.16 shows an accent badge, not a custom icon for local ACP commands.

`acpRegistry_local_acp` 是 T3 根据默认名称 `Local ACP` 生成的实例 ID。如果已有对话使用这个 ID，建议保留，在 **Settings → Providers** 中只修改显示名称和重点色。T3 v0.1.16 为本地 ACP 命令显示颜色徽标，不支持自定义图标。

## Direct: see work in progress / 查看实时操作

In T3 Code v0.1.16, select **Settings → Chat → Tool calls in chat → Show all**. During a turn, click the activity under **Working for …** (for example, **Read …** or **Running rg**) to expand earlier steps and inspect commands and results. After the reply, expand **Worked for …**. T3 groups these steps even with **Show all** selected.

Direct announces a tool as soon as the model provides its name and ID, then fills in the file or command when execution starts. If the model sends no visible output for the first 10 seconds, clients supporting ACP notices get one update. A model may take time before requesting any tools. Compile intentionally shows only Planner messages.

在 T3 Code v0.1.16 的 **Settings → Chat → Tool calls in chat** 选择 **Show all**。执行时点击 **Working for …** 下方的 **Read …** 或 **Running rg** 等操作，就能展开之前的步骤，查看命令和结果。回复结束后，点击 **Worked for …** 回看。即使选了 **Show all**，T3 也会把连续操作折叠到一起。

Direct 在模型给出工具名称和 ID 时就显示该操作，执行开始时再补上文件路径或命令。模型可能先花一段时间处理请求，尚未调用工具；前 10 秒没有可见输出时，支持 ACP 通知的客户端会收到一次提示。Compile 仍只展示 Planner 对话。

## Compile: chat with Planner / 与 Planner 对话

Choose **Piⁿ Mode → Compile** in T3's model picker (CLI: `--option mode=compile`). **Direct** is the default. This is separate from T3's Plan interaction mode. Desktop and release packages include the native runtime. In a checkout, build it once and rebuild after backend changes:

```sh
node scripts/cargo.mjs build --manifest-path backend/Cargo.toml --bin pi-n
```

- **Authorize the whole turn.** Supervised can decline before Planner starts. With Full Access on a trusted project, no separate click is needed. Once authorized, Planner and workers can execute commands and change files without further tool prompts. Piⁿ automatically approves **validated, nonempty** graphs for this conversation only. This does not toggle the workbench's Auto Approve preference.
- **Only Planner replies stream to the client.** The runtime dispatches nodes, integrates changes and returns to Planner for review, including any further planning and execution. The turn stays open until that work settles. No graph editor, node or merger output, or synthetic review prompt is sent to chat. A clarification without a graph starts no nodes. Stop cancels the current turn, not changes already written. After a stop, ask Planner to revise the graph to run new work. A question alone does not resume stopped nodes.
- **Retry a failed write-back.** Correct the reported cause, then send `/retry-publication` alone in the same Compile thread. This retries the saved results and resumes scheduling and review without repeating the completed nodes. An ordinary message does not authorize a retry.
- **Retry an incomplete review.** Send `/retry-review` alone in the same Compile thread. This checks the existing delivery against the current requirements. If the checks reveal missing work, the Planner can schedule repairs.
- **Keep talking in the same thread.** The selected model and thinking level apply to Planner and workers. The runtime and Planner context persist under `acp-compile/` in the agent directory. `acp-planner-sessions/` holds only a replayable conversation. Switching modes keeps Direct and Compile contexts separate. Reload restores the last active transcript; only Direct can fork. Client MCP, Direct commands and skills are not forwarded to Compile.

**写回失败时**，修复报错原因后，在同一 Compile 会话中单独发送 `/retry-publication`，用已保存的结果重试写回，再继续调度和复盘。普通消息不会触发写回。若提示验收未完成，在原会话中单独发送 `/retry-review` 即可按当前要求重新验收。如果发现遗漏，Planner 可以安排返工。

**中文：** 在 T3 模型选择器中选择 **Piⁿ Mode → Compile**，不是 T3 的 Plan。源码环境先执行上面的构建命令，安装包已带运行时。**Supervised** 可在启动前拒绝整轮任务；可信项目选择 **Full Access** 后，只需与 Planner 对话。授权覆盖本轮的命令和文件修改，Piⁿ 会自动批准通过校验的非空任务图，执行节点、交付变更，再由 Planner 复查；不会修改工作台的审批偏好。对话中只流式展示 Planner，不展示节点、合并器和内部提示。停止会中断本轮，不回滚已写入的文件。继续在原线程发送即可沿用 Planner 上下文；请 Planner 修改任务图可重新调度，单纯提问不会自动重启已停止的节点。Direct 与 Compile 的上下文独立，重新打开时恢复最后使用的对话，只有 Direct 支持分支。

## Resources / 资源管理

- Only an external client launches the stdio adapter. Model discovery, configuration and replay do not start a Pi worker or client MCP servers. Extension-provided commands refresh on the first prompt.
- **Release idle workers** applies to Direct and defaults to 5 minutes. Compile holds one session slot through review and releases its native processes after every turn. The session limit is not a cap on nodes within a graph. **After each turn** gives the lowest idle memory at the cost of a cold start on the next message. The connection and transcript remain; memory for the adapter itself is released on disconnect.
- **Concurrent sessions** defaults to 3 (1–8), shared by ACP clients using the same agent directory. Idle slots are reused first. If all are busy, retry after a turn finishes. Changing settings never interrupts a running turn. Disabling access prevents new work and closes idle connections.
- The settings panel shows sampled adapter + Direct worker RSS, not Compile subprocesses, T3, model servers or child tools. Samples refresh about every five seconds. Preferences live in `acp.json` in the Piⁿ agent directory, not in project files. Only the ACP adapter uses them.

**资源策略：** 启用不会启动服务。模型发现和历史回放不启动 Pi 执行进程或 MCP。默认最多同时执行 3 个 ACP 会话，优先复用空闲名额，所有名额都忙时请稍后重试。Direct 默认空闲 5 分钟释放；选择「每轮结束后」更省内存，下次发送会重新加载。Compile 每轮占用一个会话名额，完成复查后释放运行时。保留连接时适配器本身仍占内存。设置页约每 5 秒刷新连接、执行进程和估算 RSS，RSS 不计 Compile 子进程、T3、模型服务和工具子进程。设置保存在 Piⁿ Agent 目录的 `acp.json`，不改变工作台的 Direct 或 Compile 配置。

## Scope and permissions / 能力与权限

- The same stdio launcher negotiates **ACP v2 Preview** when offered, or **ACP v1** for older clients. No new flags or T3 settings are needed. For other ACP clients use the same executable and arguments, or `npm run --silent acp` from the checkout. Only JSON-RPC goes to stdout.
- In v2, `session/prompt` returns a `messageId` on insertion. Watch `state_update` for completion (`idle`), cancellation or errors. Additional prompts wait in order. Retry the same submission with the same `idempotencyKey` to avoid repeating retained work. `session/resume` returns current state; include `replayFrom: { type: "start" }` to replay the transcript through `replay_complete` first. Only Direct supports whole-session forks.
- In v2, `$/cancel_request` withdraws a waiting prompt and all pending retries with the same key, not a message already inserted. `session/cancel` stops the active turn and withdraws all earlier waiting prompts. `session/close` also releases the session and, if it interrupted a turn, sends the final `idle` update with `stopReason: "cancelled"` before replying.
- Models and thinking levels come from Piⁿ Direct. Model IDs too long for T3's 128-character limit, or with `/` in the provider name, use stable `pi-n-…` aliases in the picker protocol. Pi still sends the original ID to the model provider.
- Supports Direct extensions, slash commands, skills (`$name`), text, resource links, embedded text and images (vision model required). T3's stdio/HTTP MCP servers are registered for that session only. Use unique server names and absolute stdio executable paths. Both protocol versions reject additional workspace roots and custom system prompts. Commands requiring a Pi-specific interactive dialog must be configured in Piⁿ. Graph visualization remains a workbench feature; background Bash and Code Mode jobs also run under ACP, keeping the turn open until they finish.
- Each session runs in the requested project directory. **Not a sandbox.** Start with **Supervised**: in Direct, reads run directly and other tools ask T3 for permission. Compile requests execution permission for the whole turn instead. T3 may automatically approve based on the tool and selected permission mode. Trust the client and its configured MCP servers: starting an MCP server may execute local code. Pi project-local configuration is untrusted by default; append `--trust-project` only for an instance restricted to trusted repositories.
- Authentication and models default to `~/.pi-n/pi-agent` (override with `PI_CODING_AGENT_DIR`). In v2, `auth/logout` ends access on that connection, not shared provider logins. Direct ACP history is separate under `acp-sessions/`. Use T3's **List sessions** for a project to import a previous ACP conversation. Reopening and whole-session forks require the original project directory. Empty probes create no conversation. Workbench runs are not imported or overwritten.

**中文说明：** 同一个启动器自动协商 ACP v2 预览版或稳定版 v1，无需修改 T3 配置。v2 收到消息 ID 只表示消息已插入，`state_update` 变为 `idle` 才表示本轮结束。后续消息按顺序排队。`$/cancel_request` 可单独撤回排队消息及其同键重试；`session/cancel` 中断当前轮并撤回此前排队的消息。`session/close` 若中断了当前轮，会在返回前发送 `idle` 和取消原因。Direct 支持模型与推理等级、流式消息、图片、工具审批、中断、恢复、整段分支和 T3 的 MCP。默认复用 `~/.pi-n/pi-agent` 的认证与模型，v2 的 `auth/logout` 仅结束当前连接的访问，不退出共享的提供商账号。历史单独保存在 `acp-sessions/`。建议先选 **Supervised**。这不是沙箱；只连接可信客户端和 MCP 服务。默认不信任项目本地 Pi 配置，只有确认该实例下的所有项目都可信才追加 `--trust-project`。任务图可视化和需要 Pi 专用交互界面的配置请在工作台内使用；后台 Bash 与 Code Mode 任务在 ACP 下同样运行，并保持该轮打开直到任务结束。

## Acceptance / 验收

```sh
npm run test:acp
npm run test:acp-compile
npm run test:t3
npm run test:t3 -- --browser
```

`test:acp-compile` builds and exercises the native runtime. `test:t3` requires that build and the real `t3` CLI on `PATH` (or `T3_BIN` pointing to its absolute executable). The browser option also needs Playwright Chromium (`npx playwright install chromium`). To verify a relocated desktop build, run its bundled Node with `scripts/accept-t3.mjs --browser --entrypoint /path/to/runtime/engine/entrypoint.mjs` from this checkout. The test uses a temporary home, Git project and loopback inference endpoint. It checks model discovery and reasoning level selection, a real file write, restart with the original native transcript, and a call to T3's own MCP server bound to the correct thread. It also switches to Compile, verifies a node's file write and Planner's review, and restarts T3 to continue the same graph. The browser path also holds the model response open while checking the wait notice, pending call, file read, search and command in T3's live activity log. It changes models, interrupts a streaming reply, sends another turn and checks Supervised rejection of both a Direct edit and an entire Compile turn before Planner starts. No live model credentials are needed.
