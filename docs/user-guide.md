# Using Pi^n: plan, run, recover

> **Audience:** Users running coding tasks. Start with the [English](../README.md#quick-start) or [Chinese](../README.zh-CN.md#快速开始) README for installation.

**Review the plan. Watch the work. Check the published result.** A finished agent response is not the same as a successfully delivered Compile result.

## Choose the right mode

- **Direct** *(default)*: one agent works directly in your project. Prefer it for small, linear or tightly coupled changes.
- **Compile**: the Planner builds a task graph and ready nodes run automatically unless you turn off **Auto Approve**. By default, all nodes share your source project. Nodes keep separate conversations. A Compile graph can have just one node.

More agents help only when work can progress independently. Repeatedly splitting edits to the same files can add conflicts instead of useful parallelism.

In **Settings → Compile mode settings**, **Auto Approve** and **Post-task Planner review** default on. **Private workspaces** and **Enable Feedback** default off. These choices belong to the [active Run database](#data-and-removal).

## Code Mode

Choose a default for new Direct and Compile sessions in **Settings → Harness**. Each session keeps this setting across reloads and restarts. **Auto** follows Pi’s active tools: MCP discovery or an extension can switch Code Mode on or off for the next model request, even during the same turn. Turning Code Mode off does not stop a running background script. The Merger keeps its fixed tool set.

**Code Mode only for OpenAI models** is on by default. If the first message uses any model from `openai` or `openai-codex`, the session uses Code Mode only, even without MCP servers. Other sessions use the general mode below. Switching models later does not change either choice. Turn off this option to use the general mode for all new sessions.

| Mode | How the model calls tools |
|---|---|
| Off | Call tools directly. MCP servers and individual tools configured for Code Mode use tool search instead. Direct and hidden exposures stay unchanged. |
| Auto (default) | Follow Pi settings and MCP discovery. One enabled MCP server using the default exposure normally activates Code Mode. |
| Always on | Use JavaScript scripts alongside direct calls, even without MCP servers. |
| Code Mode only | Call direct tools through JavaScript. Pi hides their separate declarations and lists them in the script instructions. |

Pi’s optional `grep`, `find` and `ls` tools are available but inactive by default. Enable them through Pi’s `defaultTools`, `--tools` or an extension. Explicit tool exclusions still apply inside scripts.

Pass the actual path to Pi file tools. Pi treats `@notes.md` and `notes.md` as different files. `write` preserves Unicode spaces in file names. `read` and `edit` try the exact spelling before alternatives. ACP shows the same path for write approvals, results and replay.

The Harness modes control Pi’s built-in script tool. If an extension replaces `codemode`, Pi uses the extension’s activation rules and instructions, even in Off mode. Use `--exclude-tools codemode` to exclude the name entirely. Excluding the tool does not stop jobs already in progress.

In Auto, if an extension turns off only Code Mode, eligible MCP tools remain available through tool search. If the extension narrows the selection further or removes both discovery tools, Piⁿ respects that selection for the request. An extension that replaces `/mcp` manages its own connections.

The Harness panel previews MCP settings without connecting to servers. In Auto mode, setting `autoEnableCodemode` to `false` in `mcp.json` defaults servers to tool search and preserves explicit `exposure` and `toolExposure` rules.

Code Mode defaults to Auto when the saved mode is missing or invalid. The explicit modes override automatic activation without editing `mcp.json` or Pi settings.

Code Mode keeps Pi’s native Bash output and limits. With `pi-simple-timeout` enabled, each Bash call uses the session timeout (initially 120 seconds), including calls inside a background script. Set `/timeout 5m` to change the limit for subsequent commands or `/timeout off` to remove it. An explicit `timeout` in seconds takes precedence for that command. Disabling the plugin removes the default timeout.

In Direct, Planner and Graph nodes, scripts start in the foreground by default. If you steer during a script’s first 500 ms, it returns inline if it finishes within that window. Otherwise it moves to the background without restarting. Steering after 500 ms moves a running script to the background immediately. The window starts when the script runs, not when you steer. Further instructions do not reset it. If you withdraw all pending steers before the window closes, the script stays in the foreground.

If you steer while the model is still writing the script, the same rule applies when it starts unless you withdraw the instruction first. This works even with the Bash plugin disabled. Code Mode disables the Bash `background` parameter and `/bg on|off`.

To start a script in the background, put `// @options: {"background":true}` on the first line. There is no default script timeout. An optional `timeout_ms` limits the whole script, including time spent in the foreground. For example, this script has a 30-second deadline.

```js
// @options: {"background":true,"timeout_ms":30000}
const result = await tools.bash({command: "git status --short"})
return result.output
```

Foreground and background scripts use Pi’s `max_output_tokens` limit (default 10,000). If the text exceeds it, Pi keeps the start and end and links to the full output. Background notifications preserve the preview and leave `<`, `>` and `&` unchanged for both scripts and Bash commands.

Scripts must await the calls they start. With `background:true`, the same 500 ms window applies without a steer. Only scripts that move to the background get a job ID. Bash and Code Mode share six-digit job IDs within the session, independent of log filenames. Their results arrive after the current tool batch or wake the idle agent. In Direct or the Planner, use `/bg` in the same conversation to list running jobs and their log paths, including jobs moved to the background by steering. Graph nodes can run background jobs, but the workbench does not offer `/bg` in node dialogs. Bash logs include output from before the switch. If a result filter is registered, the log stays empty until review finishes. Otherwise Bash streams output while the command runs. Code Mode writes the script result when it finishes. Both background logs and full text saved after truncation use the session directory: `pi-bash-<random>.log` for Bash and `pi-codemode-<random>.log` for Code Mode. Truncated [A2A tool results](a2a.md#delegate-to-an-agent) use `pi-a2a-<random>.log` in the same directory. Deleting the conversation removes its logs unless the session is shared. In Direct or the Planner, use `/bg stop <id>` (for example, `/bg stop 382916`) to stop a job without waking the agent. Reloading or closing the Pi process stops its jobs. Use the workspace terminal for persistent services.

Expand a Code Mode card to inspect the script and its calls. When history contains only Pi’s summary, successful calls may have no saved output. Scripts can use the structured result from `tools.bash()` directly. Check `exit_code` for failed commands and `truncated` before relying on large outputs.

In Code Mode, `await tools.web_search(...)` returns an object. Read `search_status` to check whether a search succeeded (`"success"`) or failed while a page fetch succeeded (`"failed"`). A provider can include its own `search.error` even on success. Fetch-only calls omit `search_status`. Exa searches require both `query` and `objective`. Perplexity accepts a single query or up to five queries in an array. Check `fetched[].error` for individual page failures and `truncated` for omitted data. Complete failures reject the call.

## Bundled Pi plugins

Manage bundled extensions in **Settings → Global Pi extensions**. Five are enabled by default. Removing an extension disables it in Pi^n and leaves global files intact.

- **`pi-trim`** *(always enabled)*: trims Pi's redundant system-prompt boilerplate while preserving tool schemas, `<rules>`, and your instructions.
- **`pi-continuity`**: automatically recovers interrupted streams, output-length truncations, cooldowns, and dangling tool-call tails without injecting synthetic "Continue" prompts. For usage limits, the extension honors the provider’s retry delay first, then checks `pi-usage` if it’s active in the session. If neither supplies a reset time, Piⁿ retries every 10 minutes for up to 24 hours per request (`--continuity-usage-poll-hours=24`). Use `/pi-continuity status` to check the current settings.
- **`pi-goal-rail`**: use `/goal <task>` in an idle Direct or Planner conversation. The agent continues unfinished work and rechecks it after the first completion claim. It stops after two confirmations or six rounds by default. Extra rounds use model quota. Compile nodes and Merger do not load this extension.
- **`pi-simple-timeout`**: Foreground `bash` commands default to 120 seconds. Use `/timeout 5m` to set a five-minute limit, `/timeout off` to disable the timer, or `/timeout reset` to restore 120 seconds. Changes apply to the current session and set the default for new sessions. Other sessions keep their own settings, even after a reload or restart. Each Compile node has its own timer. An explicit timeout on a command takes precedence. Outside Code Mode, the plugin shows the last 20 KiB or 2,000 lines of foreground and background output, whichever limit is reached first. Truncated results include the full log path. `/timeout off` disables only the timer. To restore Pi’s native output limits, disable the plugin in **Settings → Extensions**. When enabled, the Merger runs the plugin in foreground-only mode.

  Outside Code Mode, background Bash is on by default for Direct, the Planner and graph nodes, including under ACP. In the Direct or Planner composer, use `/bg off` or `/bg on` to change the default for new sessions. Existing sessions keep their setting across reloads and resumes.

  - With background jobs enabled, steering a foreground command uses the same 500 ms window as [Code Mode scripts](#code-mode), even if the model is still writing the command. Moving a running command to the background does **not** remove its foreground timeout.
  - A command launched with `background: true` has **no default timeout**. If it finishes within 500 ms, it returns inline without a job ID or follow-up turn. Only truncated output needs a log in that case. Otherwise it gets a job ID and keeps the turn open. A graph node stays `running` until its jobs finish.
  - Completion, failure and timeouts deliver results after the current tool batch. The notification tag contains only the job ID; nonzero exits appear in the body. If the agent is idle, delivery starts a new turn. Waiting alone makes no model calls. Use the workspace terminal for persistent services.
- **`pi-better-web-search`**: provides `web_search` and URL fetching. In Settings → Extensions, choose **Configure** on the pi-better-web-search row to manage keys or choose a provider. **Auto** checks Octen, Perplexity, Parallel, Keenable, Exa, then DeepSeek. The first five use dedicated schemas and never fall back to another provider. Selecting one for either operation pins both search and fetch. If the pinned provider becomes unavailable or two pins conflict, requests stop. Restore access, select another provider or choose **Auto** to clear both preferences. Keenable’s free public endpoint is enabled by default. Pi^n uses it when no enabled Parallel, Octen, Keenable, Exa, or Perplexity key is available. Queries and URLs sent there may be public. Uncheck **Allow the public endpoint** in the Keenable row to keep it off, even if you later remove a key. Choosing **Automatic** in `/web-search-api keenable` also requires a key. Unreadable search settings do not enable public access.
- **`pi-n-fast`** starts off. Click **Add** to enable [speed commands](#pi-slash-commands) per session. To request Fast by default, choose **Configure → Global**. Neither option changes your standalone Pi settings.

External extensions discovered from `~/.pi/agent` start disabled (opt-in) in **Settings → Global Pi extensions** so unrelated extensions cannot unexpectedly conflict with Pi^n's built-in tool adapters.

## Refresh local Pi models

The Pi 1.12.0 catalog includes Claude Opus 5.6, Claude Sonnet 5.6 and Gemini Helium. If your saved model is no longer listed (for example, `gpt-5` on OpenAI or Azure), choose another in **Settings → Model configuration**.

For `openai` and `openai-codex`, Pi^n uses at least 500,000 tokens for context usage and automatic compaction. Larger model windows stay unchanged. This local setting leaves other providers and standalone Pi untouched. If a service enforces a smaller limit, a long request can fail before Pi^n compacts the conversation.

After editing `~/.pi/agent/models.json`, open **Settings → Model configuration → Manage visible models** (or run `/scoped-models`, or reload the UI) to refresh the provider/model catalog. Pi^n reads the latest local definitions for the catalog and for new execution runtimes. A model appears in role selectors only when its Provider is available; authenticate it in Settings if needed. Running sessions retain their current runtime.

For OpenAI Codex OAuth on the host computer, choose **Browser login (default)** in the sign-in panel below its Provider card, then click **Continue sign-in**. If your browser blocks the authorization page from opening, use the authorization link in that panel. Device-code login is also available. After successful authentication, the supported-provider list automatically collapses after a short confirmation period. Bound credentials start collapsed each time you reopen Settings.

Both quota switches are always available directly below **Composer buttons** in **Settings → UI**. They default to on. Each sidebar ring appears only after you sign in to its subscription provider. Neither uses an API key or makes a model call:

- **Show remaining Codex quota** uses your **OpenAI Codex** sign-in, not the separate OpenAI sign-in. Select **Switch account** in the hover card to sign in to another Codex account in your browser. The ring refreshes after sign-in.
- **Show remaining Claude quota** uses your **Anthropic** subscription sign-in. The orange ring shows Claude plan usage, not a guarantee of included usage in Piⁿ. Third-party requests may be billed separately. Hover for model-specific limits and extra usage costs when available.

Codex shows a diamond with the five-hour quota above it and the weekly quota below it. If only one limit is available, it uses the whole ring. Claude shows the five-hour quota on the inner ring and the weekly quota on the outer ring. Below 10%, only the remaining arc and its percentage turn red for either provider. Hover, focus or tap a ring for remaining percentages and reset times. The card shows the signed-in email when available. From the Codex ring, press Tab to reach **Switch account**. Press Escape to dismiss the card. Hovering, focusing or tapping refreshes readings at least **15 seconds** old. Visible rings check once a minute when idle. While conversations run, providers in use refresh every 30 seconds and other providers every five minutes. Turn completions trigger a check after two seconds, with a ten-second minimum between completion-driven requests. Quota windows are checked again three seconds after reset.

Windows on the same backend share reads. On startup a signed local snapshot (up to 24 hours old, bound to the same subscription login) can display while fresh data loads. Only quota values, the measurement time and a verification tag are stored in the Pi agent directory, not credentials or email addresses. Signing out clears that provider’s snapshot. Failed reads retry after 5, 15, 30, 60 and then 120 seconds, respecting provider cooldowns. The last successful values stay visible until their windows reset.

If Pi^n also has its own `models.json`, local Pi definitions win for the same provider, model type and ID. Pi^n-only models remain. Chat (the default), image and classifier models can share an ID without replacing each other. The original Pi^n file is retained and backed up as `models.json.pi-n-backup`. To remove an old model that only exists in that file, remove it there as well. These files may contain credentials; keep them private. Merged snapshots are normally removed on exit, but a forced termination or crash may leave a `pi-n-models-*` directory in the system temporary directory; check it before sharing or cleaning temporary files.

## Customize the home screen

In **Settings → Desktop → Home background**, choose **Tri-color grid** (default), **Pixel field** (a fading pattern with the three logo colors), or drop a file on **+**. Clicking **+** opens the same file picker for every format. Drop another file on the preview to replace it, then **Save**. Cancel keeps your previous background. Turn on **Hide Home text** below the background choices to hide the headline and subtitle without moving the composer. This setting applies to all backgrounds.

- Images (including animated GIF, WebP and APNG) and videos are kept in their original format, up to 100 MiB. Codec support depends on your browser or desktop WebView. Videos loop silently and pause when Home is inactive.
- Import self-contained HTML, CSS, SVG, JavaScript Canvas or GLSL files, or choose **Paste code or URL**. Code is limited to 512 KiB. Scripts run in a sandbox without application access; external dependencies are blocked. Only use code you trust.
- For an online background, paste an HTTPS URL or import a Windows `.url` or XML `.webloc` shortcut. Home contacts the site after you save, not while editing. Pages that disallow embedding or need sign-in may not work.

Under **Accent color**, choose **Blue** (the default), **Neutral** or **Custom**. Neutral uses dark controls in light mode and light controls in dark mode. For Custom, enter a hex color and either use the suggested message bubble tint or choose a second color, then save. Dark mode lightens dim accents for readability and keeps your saved hex values. Sidebar selection and hover backgrounds stay neutral gray with every accent.

In **Settings → UI**, configure **Enable Compile mode**, **Auto-expand chain of thought while running**, **Completion notifications** (on by default, with a desktop OS permission button when needed), and **Notification sound** (off by default). Appearance and notification preferences are local to this browser or desktop app. **Enable Compile mode** is saved in the active Run database. Turning it off hides Compile for new conversations and skips Compile prewarming; existing Runs are not converted.

## Choose node workspace isolation

By default, every node works in the source project. Turn on **Settings → Compile
mode settings → Private workspaces** to let the Planner set `isolatedWorkspace`
independently on each node in new runs. The approval dialog shows how many
nodes use each workspace mode. Hover over a count to see the node IDs.

Standalone ACP and A2A Compile sessions do not read workbench settings. To
allow private workspaces there, start the host with `PI_N_ISOLATED_WORKSPACES_ENABLED=true`.

- **`false`**: work directly in the source project. Nodes can see one another's
  edits as they happen, so give concurrent writers different files.
- **`true`**: work in a private snapshot. Use this when intermediate changes
  could interfere with other work or a task needs stable inputs.

Both kinds of nodes can run together. Pi^n waits for source writers to finish
before capturing new source inputs or publishing private results. Unrelated
private nodes can keep running. Shared changes are not rolled back on failure.
If B needs A's result, add a dependency even if both share source. A shared
consumer waits for private inputs to be written back; a private consumer of
shared work waits for a snapshot that includes that work.

With private workspaces enabled, omitting the field means shared source in a new Planner graph, even if every
node omits it. You can change a node’s choice in the Graph IR editor before approval.

A follow-up on a node
that still has undelivered private work continues privately until that work is
written back.

The Compile graph groups nodes by dependency. Nodes do not wait for an entire layer to finish.

If A and B both use private workspaces, B depends only on A and A has no other
consumer, B can take over A's workspace without writing to the source directory first.
This works even if all other nodes have finished. Private branches and joins
can also continue from saved snapshots at that point. Each branch
gets a separate workspace, and a join combines its parents' results.

Pi^n schedules by dependency, not by layer. When slots are limited, resumed
nodes take priority, then nodes on the longest unfinished dependency path.
Feedback edges do not count toward path length. Ties keep layer and graph order.
A lower-priority node still waiting for a slot does not trigger a snapshot or
write-back that would delay the selected work. If a node cannot start because
its required environment is unavailable, another ready node can take the slot.

Private workspace checks run in the background. Once Pi^n captures the required
source snapshot, eligible shared nodes can start and finish while a private
environment initializes. Other private branches with saved inputs can prepare
independently. Source capture and environment imports that read the source
directory still need exclusive access to it.

For example, if private nodes A and B run together and shared node C depends
only on A, Pi^n can write back A's results and start C while B is still running.
Private consumers can use completed parent snapshots without writing them back.
A join waits for all its inputs. A source writer, overlapping workspace, feedback
check, active Planner edit or disk limit can still defer a start.

Each write-back records its inputs and the shared nodes that requested them.
If a conflict requires a Merger, its instructions identify those readers.
The graph keeps the original dependency for a private node already using a
snapshot. Results that finish later do not join this write-back, even on retry.
When work settles, Pi^n delivers the remaining results of successful branches,
including those that finished while another branch was blocked. You can retry a failed write-back while unrelated private nodes
run, but not while another worker is writing to the source or to a workspace
used by that write-back. Stopping the whole run prevents new dispatch. Planner
review waits for successful completion and delivery of the entire graph.

A request for
changes can lead to another graph revision. Leaving a note on a completed node keeps the review and any outstanding retry for the same delivery.

If an edit was saved but its replacement turn never started, reopen the
conversation and choose **Retry starting the replacement turn**. The saved input
includes the original images. You do not need to edit the message again.

Sharing source reduces environment setup and merge costs and makes intermediate
files visible immediately. Shared agents have no
per-node filesystem isolation: concurrent edits can overwrite each other, failed
work remains in source, and there is no automatic file rollback. Your external
file edits before or during a source-native node's execution are accepted as live
changes, not treated as workspace-integrity failures. Keep backups and avoid
assigning overlapping edits. Each node still has its own conversation.

## Before you approve

**Approval starts execution; it is not a “no changes yet” checkpoint.** **Auto Approve** defaults on. To inspect each Compile graph before execution, turn it off in **Settings → Compile mode settings** and save before submitting your goal.

- On Linux, starting Compile requires `bubblewrap` (`/usr/bin/bwrap`) and permission to create unprivileged user, mount and PID namespaces, even if all nodes share the project.
- Initial Planner commands run in your source project and can change files before approval. Rejecting a plan, stopping it or encountering a failure does **not** roll those writes back.
- The Planner has the standard `write` and `edit` tools. Node workspace isolation does not change where the Planner runs.
- Git snapshots collect project files even when `.gitignore` matches them. Compile snapshots/history stay private and leave your branch and staging area unchanged. Write-back updates files only and creates no commit, even in a new Git repository. Runtime internals and managed environment scopes are excluded; `.gitignore` is not a secret or artifact filter.
- You can select your desktop as a workspace. If you send a message in Compile there, Pi^n keeps the draft and asks you to use Direct or select a project folder. Folders on the desktop support both modes. Compile can plan projects of any size. Starting a conversation does not scan the project to measure its size.
- Before starting private nodes, Pi^n budgets space on the drives that store the source snapshot and private workspaces. It counts each new snapshot once and estimates each node’s copy from the baseline and any larger unpublished inputs. In-place handoffs do not need a second full copy. The budget includes pending copies across conversations in this backend and leaves 512 MiB of headroom per drive. The final checkout check uses the same 512 MiB margin, not a second one. Both checks include that margin in the space requirement they report. As copies finish, Pi^n checks whether more workers can start without changing your configured limit or switching to shared source.
- If no new copy fits, Pi^n can still start eligible shared nodes. It never moves a private node into the source directory to save space. When no work can proceed, the graph pauses and shows the affected path, estimated requirement and available space. Running siblings can finish and waiting nodes keep their place. Free space on that drive and click **Resume** to check again. The budget is an estimate, not an OS-level reservation: other apps, Git metadata, environments and builds can still consume space. If a write itself fails after the check, free space and retry the failed node.
- Use trusted projects, extensions and tools. Private workspaces are not credential vaults. **Windows has no per-node filesystem sandbox**; macOS/Linux have private-execution access restrictions, but these are not a general malicious-code guarantee.

Start with a disposable project and keep an independent backup of important work.

### What a node receives

Each Compile node gets its own task and works with project files.

Large project files, including model weights, stay visible in private workspaces. For files of at least 8 MiB, Pi^n tries to share storage blocks through copy-on-write when the file system supports it. Editing a private copy does not change the source or another node’s copy. Without cloning, Pi^n can still preserve holes in highly sparse files and keep unchanged files in recycled workspaces. Dense files on ordinary NTFS need their own storage on first checkout. To use native cloning, keep the project, Pi^n's data directory and the private workspace parent on the same clone-capable volume, such as an appropriate ReFS Dev Drive on Windows. If the cache is unavailable or damaged, Git restores the snapshot bytes.

The scheduler starts with a full-copy estimate. When space is tight, it compares the cost of updating eligible idle workspaces with the cost of creating a new workspace, including tested clone or sparse-file savings. A discount belongs only to the selected slot. Just before checkout, Pi^n checks the space needed for the files Git still has to write. If a cached copy is missing or unusable, the worker requests the difference from the shared budget. If it cannot reserve that space, the graph pauses before Git overwrites the checkout. Click **Resume** after freeing space.

The [default Planner](../backend/resources/prompts/planner-shared.md) spells out key decisions and suggests a concrete approach. For integration or verification, look for how the parts should work together from start to finish and which behavior takes precedence if they conflict.

For example, “check sidebar order” leaves the agent guessing whether recency or pinning wins. “Pin a conversation, create another in the same project, then reopen the app. The pinned conversation must stay above the new one” gives the agent a test and the expected result. If a key decision is missing, ask the Planner to revise the task before approval. [How we compared Planner prompts](../benchmark/README.md#compile-planner).

## Follow and steer the work

For Compile runs with **Auto Approve** off, inspect tasks and dependencies, then choose **Approve** and confirm with **Approve and start**. With Auto Approve on, execution starts automatically. Independent ready nodes can run in parallel. Failure in one branch need not stop unrelated branches.

| What you want | Action and effect |
| --- | --- |
| Use minimalist collapsed-cards view | Click **Collapse cards** in the workbench footer to fold consecutive reasoning, tool-call, and error cards into scannable single-line activity summaries. If a group starts with a transcript error, its summary shows an error icon and a preview after any activity labels. Click any summary row to expand its cards individually, or **Expand cards** to restore all cards. The choice is remembered across conversations in this browser. |
| Open the built-in workspace terminal | Choose **+ → Open terminal** in the composer (available in both desktop and browser modes) to open a docked native PTY shell (`xterm.js`) in your active workspace. Click **+** at the top right to start another shell. When two or more sessions are open, select a shell in the right sidebar. Drag its left edge to change the width; at the narrowest width, each shell is a clickable icon. Double-click the divider to restore the default width. Hover or keyboard-focus a row to split that shell into side-by-side panes or delete just that session. Minimizing or switching workspaces keeps the shells running. Use the terminal shortcut beside the composer’s **+** to restore that workspace’s terminal. The red close button closes only the active pane; middle-clicking a row closes it without switching. Removing the workspace or exiting the app closes all its shells. |
| Open a URL printed in the terminal | Use **Ctrl+click** (Windows/Linux) or **⌘+click** (macOS) on an HTTP(S) URL printed as text, or select the full URL and press **Ctrl+K** while the terminal has focus. The desktop app opens your system browser; the browser app opens a new tab. A loopback address such as `http://127.0.0.1:1420/` refers to the machine running the browser, not a remote terminal host. |
| Hide or show workspace or conversation cards | Hover the **Workspace** or **Conversation** row to the left of **+** and click its chevron. Only the expand chevron remains beside the title while the list is collapsed. The selected workspace and conversation stay unchanged. |
| Resize or hide the sidebar | Drag the sidebar’s right edge to resize it up to 20% wider than the default. Drag left until it snaps closed, then click the thin vertical bar to reopen it at your saved width. Pi^n remembers the width across restarts. Double-click the divider to restore the default. |
| New conversation | Press **⌘N** (macOS) or **Ctrl+N** (Windows/Linux). The current run continues in the background. |
| Find text in the current conversation | Press **⌘F** (macOS) or **Ctrl+F** (Windows/Linux). Use **Enter** / **Shift+Enter** to move between matches and **Esc** to close. In long conversations, use **Search earlier messages** to continue through older history. |
| Search conversations in a workspace | Press **⌘G** (macOS) or **Ctrl+G** (Windows/Linux), or hover the expanded **Conversation** row and click the search icon to the right of Archive. |
| Guide a running task | Send an instruction to that node's live conversation. |
| Add input to a node that has not started or is waiting after feedback | Send a message to queue it. It accompanies the task/feedback turn when dependencies and scheduling allow; it does not start the node early or resume a paused Run. |
| Add work to a completed node | Send a follow-up to continue its own conversation. While the graph is still active, a shared-source follow-up reruns dependents because its file changes cannot be compared by snapshot. After the whole graph completes, a follow-up runs just that node, using its planned workspace. This also applies when another follow-up is running. Asking a reviewer a question at this point does not trigger another feedback round. |
| Change the overall plan | Send a Compile follow-up without selecting a node; the Planner revises the graph. |
| Add a Compile node yourself | Right-click empty graph space and choose **New node**. Enter an `id` and task, optionally connecting a predecessor (`from`) and target (`to`), with feedback on the outgoing edge if enabled in Settings and needed. Saving validates the graph. Connecting to completed work requires confirmation and may rerun downstream results; feedback triggers rework only if applied. Pause or wait for affected running nodes first. An approved, unpaused Run starts new work when ready. |
| Continue a sidebar conversation in Pi | Select the conversation(s), choose **Export → Pi session**, then open each downloaded file with `pi --session ./file.jsonl`. This exports the current branch of the main serial task or graph Planner, not its separate worker sessions. The file can contain tool output and local paths; review it before sharing. |
| Pin a conversation | Right-click the conversation and choose **Pin conversation** to reuse the last color, or open its submenu. Use **Pin color** to change the color without reordering the list. |
| Copy a conversation's original prompt or ID | Right-click it in the sidebar and choose **Copy prompt** or **Copy conversation ID**. The ID identifies the saved Run, not an individual agent session. |
| Check token usage and context | Expand session details. **Output** beside **Uncached Input** includes any reported reasoning tokens. **Output** beside **Cached Input** counts tokens written to cache. **Hit Rate** is the share of foreground input tokens read from cache (background cache refreshes count toward totals but not the hit rate), and **Context Used** shows the current context against the model’s window. |
| Find running Compile work | Use the topology's **Fit View** button. If the whole graph cannot fit at the minimum zoom, it centers running cards where possible; otherwise it fits the whole graph. |
| Collapse or reopen the execution graph | Drag the divider past the graph's minimum width to collapse it; use the edge arrow to reopen it at the previous width. You can also focus the divider and press Enter. |
| Pause Compile node work | Use the topology's **Pause**; it interrupts active node processes and stops new dispatches for that Run. Pause is disabled while the Planner is working; use the Planner conversation's **Stop** for that turn. Wait for node pausing to finish. Continuing user-paused work does not count as another attempt. Other Runs are unaffected. |
| Stop just one conversation | Use that node conversation's **Stop** to interrupt only that node. The Planner conversation's **Stop** cancels only its current Planner turn and leaves running node agents untouched. A run-wide Stop/cancel also cancels planning. |
| Review local Git changes | Hover over a workspace card to see the branch, commit, upstream, ahead/behind counts and number of changed files. Right-click the card and choose **Local changes**. The File changes pane shows staged changes (HEAD to index) and unstaged changes (index to working tree), including untracked files marked **U**. It refreshes while open, including on Home, and loads up to 2,000 files per group in batches of 60. This is separate from the changes attributed to a conversation. |
| Inspect a changed file and inline diff | Open the **File changes** pane and click any row to expand its **syntax-highlighted inline diff**. Click the row's external-link icon to open the file in your system default application from its execution workspace, Planner workspace, or source repository. Deleted files remain listed with a deleted-file notice and cannot be opened. |
| Preview a file mentioned in a reply | Click a file reference to read the current file in the **File changes** pane. Relative paths stay within the workspace. For files saved elsewhere, use a local absolute path such as `/tmp/report.md` or a home-relative path such as `~/Desktop/report.md`. Markdown files open in the reader by default. Choose **View source** to see the original text, or **File changes** to inspect a diff. A link with a line number opens the source and highlights that line. |
| Inspect context compaction | When Pi compacts context (manually via `/compact` or automatically on threshold/overflow), a collapsible **Compacted** card appears in the transcript showing token reduction, trigger badge, copyable summary, and tracked modified/read file chips. |
| Read older execution records | The newest output loads first. Earlier failed or stopped attempts start collapsed; expand their headers to load them. Successful earlier turns stay expanded and load when reached. Your expand/collapse choices survive new attempts. A slow or failed older read does not hide newer replies; retry is local to that record. |

On macOS and Windows, **Settings → Desktop → Keep screen on** is off by default. Enable it to keep the display and system awake so idle sleep won’t pause long-running agents. The change takes effect immediately and is saved on this device. It applies even when Pi^n is in the background or no agent is running, and can increase battery use. Turn it off or quit Pi^n to release the request. It does not override locking, manual sleep or lid-close policies. For the standalone backend, use `PI_N_KEEP_AWAKE=1` instead.

Pi^n keeps up to eight idle Direct agents warm as a **soft limit**. When over budget, it releases the least recently used eligible agent, not the conversation or its saved history. The next message can reload that history. Idle time alone never releases a Direct agent. Switching projects or closing a browser tab does not stop a Run's services while the backend stays up. Before releasing an agent, Pi^n checks again for child processes and local listeners, including servers started after the turn ended. A pending command, an unanswered question or an inconclusive check also keeps the agent running. If all are protected, more than eight can stay running.

A successful Planner turn in the source project can also leave background services running. Its worker exits because each turn needs a fresh graph connection. Compile node workers are not retained. A service that depends on its parent, or state held only in a plugin's memory, cannot be guaranteed to survive a worker restart. Save important work and run critical servers independently. Deleting the Run or workspace, resetting the workspace, clearing history, or exiting Pi^n can stop related services. Editing Direct history also retires the old shell.

### Branch and organize conversations

Only **Direct** conversations support branching. To explore a different solution without changing the original conversation, hover over the lower left of a completed assistant reply and click **Branch**. To branch from the latest completed reply instead, right-click the conversation in the sidebar and choose **Create branch**.

**Branch** opens a new Direct conversation. To continue with the Planner instead, click **Switch to Compile** to the right of **Branch**, or choose **Switch to Compile** in the sidebar menu for the latest completed reply. The Planner waits for your next message before starting.

Both options open a numbered conversation in the same project directory. It inherits messages and tool history through the selected reply. A divider marks where the histories split. The original conversation stays in Direct, and the project files are not rolled back.

Markdown exports follow the current conversation. A raw trace can include messages and replies from abandoned branches, even when you no longer see them in the conversation.

- **Check for new results:** A small, softly glowing dot pulses while the conversation is working. With reduced motion it stays still. A larger solid dot marks an unread result on unpinned conversations. With completion notifications enabled and system permission granted, a successful reply can notify you even on the New conversation screen. Opening an unpinned conversation clears the dot. Pinned conversations keep a solid dot in their chosen color after reading.
- **Group related conversations:** Right-click a conversation and choose **Move to section**. Name a new section or pick an existing one. To move several together, hover over **Conversation**, click **Select conversations**, select the rows, then use **Move to section** in the toolbar.
- **Keep a thread handy:** Pinning moves it above the named sections. Unpinning returns it to its section. Drag to reorder conversations within a group.
- **Clear the sidebar without deleting history:** Click a heading to collapse or expand the group. To remove a named section, use **… → Delete section** on its heading. Its conversations return to the default groups; pinned and archived conversations keep their status.

### Steers and attachments

On desktop, drop a project file or folder into the prompt to insert an editable `@` path. Project paths are relative to the workspace; other folders use absolute paths. A folder reference does not grant sandbox access or upload its contents. Other external files and files added with the file picker are attachments. Browsers hide local paths, so browser drops attach files; type a folder path instead. PNG, JPEG, GIF and WebP images are sent inline, including project images. Pi^n preserves the original bytes unless the combined images exceed the 24 MiB base64 budget for the turn. On overflow, the composer tries the largest images first and keeps the original order. Pi may still resize for the selected model.

In **Settings → UI → Messages while running**, choose **Steer** (default) to send before the next model call or **Queue** to wait for the current final reply. Switching modes affects new messages only. Each message keeps its own attachments. Press **Ctrl + Enter** in the message input to interrupt the current agent and send your draft immediately in either mode. This does not change how **Enter** sends subsequent messages.

When you send a message or interrupt a running Planner, Direct agent, node or Merger, it applies only to the turn you were viewing. If that turn ends before accepting your message, the next turn won’t receive it. A rejected send keeps your draft and attachments. Check the current turn before sending again. A late reply won’t erase newer typing.

Accepted text clears from the input. Planner steers appear in a separate pending area and join the conversation when taken, usually after the current tool-call batch. An ordinary steer does not interrupt tools. If the connection drops, Pi^n keeps the message in the current view and won’t resend it automatically. Only confirmed queued messages have queue controls. Tool cards distinguish calls being generated from calls running.

With the message input focused, **Option + Q** (macOS) / **Alt + Q** (Windows/Linux) withdraws unread messages from the current agent's live queue and returns them to the input, keeping any existing draft. **Option + S** (macOS) / **Alt + S** (Windows/Linux) interrupts its current tool execution and immediately sends your draft. If the input is empty, it sends the oldest unread queued message for that agent instead; if neither exists, it does nothing. On macOS and Windows the same shortcut also works after you move focus to the transcript. Already-read messages are not withdrawn, and other agents keep running.

Hover over an unread queued message to use **↑** (interrupt and send just that message) or **↓** (recall just that message to the input). Both actions keep your current draft.

If the connection drops during recall, the app checks the original request. It does not clear the queue again. If the app cannot confirm what was removed, it tries to refresh the conversation in the background and leaves your draft unchanged. A new recall applies to the messages currently waiting.

After a node reads a steer, you can edit it, even after reload. The node continues from just before that message without changing its task goal. Earlier replies and tool records stay visible, and earlier steers remain editable even when repeated.

You can also edit an earlier node message after feedback and repair. This changes that node’s conversation, not the files already written back. After the graph finishes, the edited node uses your current project files. A shared node works in the project; a private node gets a fresh private copy and writes back its changes when it finishes.

After **Stop** in Direct, a node or a Merger, or **Pause** in the topology, wait for the affected agents to finish stopping. Pi^n appends confirmed unread messages and their images to each agent’s own draft, keeping anything you’ve typed. A failed stop doesn’t return messages. If Pi reads a message while stopping or delivery is uncertain, check the conversation before sending it again. Nothing is resent automatically. To recall unread Planner messages, use the live queue controls before stopping the Planner.

Switching conversations does not stop Runs. Direct, Planner, node and Merger composers save unsent text locally in your browser or desktop app, separately for each conversation and data directory. Text survives a reload or restart when local storage is available. Files and images do not survive a reload or restart. Selecting or removing an attachment does not change project files. Sending uses a unique path without overwriting existing files. For a completed node, the attachment is staged for its follow-up without changing the completed snapshot. If the workspace is unavailable or the backend lacks safe upload support, the draft and attachment remain for retry.

Replies can display web images and local raster screenshots inline—supporting workspace-relative paths (including `.tmp/` and `../`), `/tmp` (or the Windows temp directory), home-relative `~/...` paths, and local absolute paths (optionally via `file://`). Local previews support PNG, JPEG, GIF, WebP and BMP up to 20 MiB and read the current file on disk, not a saved historical image. Missing, deleted, non-regular, or unsupported files show an image-unavailable label; `.git`/`.pi-n` paths and remote `file://` hosts are never previewed. When three or more consecutive images appear in a reply, Pi^n groups them into an interactive **image stack** that you can flip by dragging, scrolling, or clicking side cards, and open in a full-screen lightbox.

### Planner follow-ups and review

The Planner edits its candidate graph with `edit_graph`, combining related node and edge changes in one batch. Only the final graph is validated; a rejected batch changes nothing, while earlier successful calls remain. With `read_graph`, it sees the candidate's edges and node statuses, including earlier successful edits but not rejected ones. It can pass `node_id` to read one node's full task and status. With private workspaces enabled, both views include `isolatedWorkspace`, defaulting to `false` when omitted. Replacing a task without this field keeps the previous workspace choice; changing only the workspace keeps the task. Inspecting the candidate does not change it or the graph already approved for execution.

If the graph changes while you are editing its JSON, saving rejects the stale version and keeps your text in the editor. Copy the edits you want to keep, reopen the editor and apply them to the current draft.

The Planner always works in your source project, including during private execution. In `read_graph`, `completed` means the result is available in your project. A node that finished in a private workspace is shown to the Planner as `awaiting_integration` until its result is written back. Already running work can finish and eligible results can be written back during a Planner turn. A later `read_graph` in that same turn can see `completed`, and the Planner can inspect the files in source. New nodes wait for the turn to end. Draft edits that invalidate a result can hold its delivery. The graph UI still shows execution status, and edits can cause nodes in either state to rerun.

Feedback is **off by default**. Enable it to let the Planner and manual node editor add feedback routes and to adjust the feedback budget. Existing sessions keep their feedback edges visible because those routes, execution and queued feedback are preserved, not cancelled. Sessions without Feedback omit the edge-type legend; old sessions with retained routes keep their edges and legend.

When enabled, review nodes can send bounded feedback to their graph-defined target. The target continues its own conversation with explicit instructions and completed file state. Reviewers and other affected nodes retain their own conversations too: after their dependencies update, they receive a new message and recheck their tasks against current files instead of starting over. Old results still need fresh verification; agent chat histories are never passed between nodes. An exhausted feedback budget means the requested rework was **not applied**, not that the review passed.

Only reviewers that requested the current repair contribute files to it. A private target reads their sealed snapshots without first writing them back to the project. A shared target waits for those private inputs to be written back. Files already in the shared project are not rolled back.

Separate continuation notices are provided for feedback senders and other affected nodes. If a custom notice template is empty or unreadable, history and pending work remain intact; fix the template. No placeholder message is sent.

## Recover without starting over

After fixing the cause, use the play button in an empty Node, Direct Agent or Planner composer when available to continue that agent without adding a message. If a multi-node Compile graph is globally paused, use the run-wide control; individual node continuation does not bypass that pause.

| Situation | What to do |
| --- | --- |
| App/process interruption or an explicit pause | Inspect the retained output, then use **Continue** when offered. Startup does not silently resume model calls. |
| Provider credentials missing or expired | Re-authenticate in Settings or select an available provider, then use **Continue**. If Pi rejected the prompt before receiving it, Direct and node conversations resend the original message and images. If Pi already saved it, Continue resumes without sending a duplicate. |
| Provider connection failure (`Connection error.`, connection reset/refused) | Check your network or proxy if it persists, then use **Continue** for the affected conversation. It resumes the unfinished turn in the same session. |
| Other task/provider failure, including an unrecognized error | Inspect and fix the cause, then use **Continue** to retry the failed tasks. You can also intervene on a node or change its Node model/thinking settings first. |
| Conflict while combining parent results | Merger checks its resolution with Git; if backend validation finds a remaining issue, it automatically receives bounded repair follow-ups in the same conversation. If repair still fails, inspect that conversation and retained workspace, then retry the node; publication retry does not fix this conflict. |
| An intermediate or final write-back failed | Inspect any publication Merger, then retry publication. A “Source files changed” error names any mismatching paths and fails closed rather than overwriting unverified edits; inspect and reconcile those files manually before retrying. Retry reuses retained results rather than rerunning the graph. A changed branch is not silently written; interrupted-checkout recovery may require restoring the captured branch. Staged changes in excluded environment/runtime scopes stay staged and are not published; commit or unstage them explicitly. |

Changing the conversation's Node model or reasoning level applies to its future node attempts, including retries, feedback repairs, rerun descendants and follow-ups to completed nodes, except nodes with an explicit individual selection. Newly dispatched Merger work follows the same selection, including publication retries after restart, unless an explicit Merger environment override is set. A running attempt keeps its current model and is not restarted; its recorded model remains in the history. Session details show a retry selection separately from the previous model. Other conversations keep their own settings, and environment overrides take precedence. After saving, reopening Settings shows that conversation's saved selection. Model commands and the inline composer model selector in the home composer apply to the conversation you are preparing, and are remembered as the default for new conversations. Settings opened outside a conversation instead saves defaults for new conversations.

### Pi slash commands

Type `/` to see commands for the current session. Search ignores case, but submission uses the **exact name** shown, including any suffix Pi adds to resolve a conflict. Examples below use the usual names. If another extension owns `/fast`, for example, choose the speed command shown in the menu instead.

To start a goal, enter `/goal <task>` without attachments in an idle Direct or Planner conversation. The bundled goal command also works in pasted or restored drafts. To discuss it without starting it, put it in backticks or start with other text.

Type `/model` or `/thinking` to open suggestions, enter `/model provider/model` or `/thinking high` directly, or use the inline model selector on the composer. In the Compile home input this changes Planner; in Direct it changes Node. In a node input it changes only that node, leaving other nodes unchanged. Settings always edits the whole conversation's role profiles, even while viewing an individual node; node commands remain node-specific. Changes take effect on subsequent calls, without restarting a running call. Changing the conversation's Node defaults also updates roles configured to inherit those defaults; explicitly selected role models stay unchanged.

In the inline selector, the thinking-level submenu checks the active level for the current model and the last remembered level for other models. An inactive model without a remembered choice shows no checkmark.

Use `/scoped-models` (or `/scoped model`) to hide models globally from all model pickers, including Settings. The same manager is at the bottom of the Settings model card. Save in that manager applies across conversations and workspaces and survives restart; it does not change any existing model assignment. Use it again to restore hidden models.

Use `/name <title>` in the main conversation input to rename the sidebar card, not in a node dialog. During a live turn, `/session` (or `/stats`) shows session statistics, `/copy` copies the latest reply and `/compact` waits for the current response before compressing history. These commands require a live turn even if you can use extension commands between turns.

Use `/mcp` for MCP status. With MCP enabled, `/mcp login`, `/mcp logout` and `/mcp reconnect` accept an optional server name. Use `/skill:...` for skills. Bare `/quit`, `/new`, `/tree` and other Pi session-management commands are unavailable; use the workbench controls instead. Unregistered paths and slash-prefixed prose are ordinary prompt text.

#### Where extension commands run

- **Home:** Pi opens a session when the workbench is ready, before a Run exists. Without a project you can use global commands. Each project has its own Home. Only Direct loads project extensions on Home. Both modes share a Home session ID but keep separate plugin state. Switching projects or leaving Home idle does not expire the session. The first turn adopts the selected mode’s session.
- **Saved conversations:** A live turn handles its own commands. Between turns, Direct, Planner and node commands reuse the matching Pi process or reopen the saved transcript. A new process restores saved entries, not in-memory plugin state. Opening the menu does not itself request inference. If the session changes or the menu cannot load, check the draft and refresh before retrying.
- **Extension activity:** An extension can ask questions during startup and keep displaying widgets or notices after a command returns. In project Home or idle Direct it can also start a turn, even without a slash command. A delayed request waits for the matching composer to be visible, idle and empty. If an extension sends editor text while you have a draft, you can append or dismiss it.

#### Speed controls

Under **Settings → Global Pi extensions**, click **Add** on the **pi-n-fast** row. This extension starts off even if you enabled the standalone `openai-fast.ts` in Pi. Click **Configure** to choose **Per session** (the default) or **Global**. You can configure the scope before adding the extension. **Remove** disables it and resets the scope to **Per session**.

Choose a project, then use `/fast` or, where supported, `/ultra`. The lightning button is specific to `openai` and `openai-codex`. Slash commands can also request Fast on other APIs, including Anthropic Messages, Google and Bedrock. Those APIs do not offer Ultra through this extension. Repeat the same command or use `/fast off` to turn acceleration off. Use `/fast status` to see the requested mode. **Global** starts new conversations in Fast. Switching between **Global** and **Per session** does not change existing conversations, even after a restart. Commands override the default for the current conversation.

The main Compile input changes the Planner and every node in the graph, including nodes that start later. The Merger stays unchanged. A speed command in a node’s own Pi session overrides only that node. The override survives resuming the same node session, even after a restart, until the next graph-wide speed change. Changes apply to subsequent requests and preserve the model and thinking level. Availability and charges depend on the provider, model and account. A provider may ignore or reject a requested tier.

#### Refreshing commands and answering dialogs

Use the `/` menu’s refresh button after changing extensions outside Piⁿ. On Home, refreshing reloads changed extension or skill files, which can reset in-memory plugin state. An unchanged catalog preserves that state. If the process exits or the app restarts, run any needed setup commands again.

If the `/` menu fails to load, use the refresh button in its header to try again. Changing extension selections in Settings refreshes the menu. Only one command can run at a time in a Pi process. When the web search extension is loaded, select `/pi-better-web-search login` from the menu to configure a search API key. Press Esc to dismiss suggestions for the current `/` and continue typing. Selection dialogs support keyboard navigation and filter long lists. Escape cancels; Enter submits a text input, Shift+Enter inserts a newline, and Ctrl/Cmd+Enter submits an editor. IME composition keeps its normal confirmation behavior.

### Continuing and editing work

In Compile mode, Continue resumes paused or queued work first; after it settles, Continue again retries failed nodes without rerunning completed branches. Failed or paused private nodes continue in their original workspaces and conversations without writing unfinished files to source just to resume them. In a dependency-scheduled graph, a failed or individually stopped node blocks its dependents, not independent branches. Results already written back remain in the source project. An independent private node can retry while its siblings keep working, subject to available worker slots and workspace ownership. This also survives restart; acknowledging a repaired conflict does not count as task completion. Sending a new instruction keeps the stopped node in its original workspace. If another write-back has already started, an unfinished node with a separate retained workspace can continue working when its files are not inputs to that write-back; shared source and overlapping inputs still wait. Retained workspaces preserve partial work; missing or changed recovery evidence may require explicit repair.

**Editing a message branches the conversation, not the source project.** Direct and shared Compile nodes do not rewind project files. During graph execution a private node can restart from the edited turn’s saved input. After the graph has been delivered, editing a private node’s earlier message starts a standalone turn from a fresh snapshot of the current project. It does not undo delivered changes or rerun downstream tasks.

## Ambient Hooks

Select a project and choose **+ → Ambient Hook** in the home or main conversation composer. Describe what to watch, what to do and when to involve a conversation. You don't need to know the configuration format. For example:

> When the sandbox service goes down, run the project's recovery tool once. If it succeeds, stay quiet. If it fails, bring just the service name and error code back here.

Under **When triggered**, choose where the task should go, then click **Create Hook**:

| Choice | What happens |
| --- | --- |
| **Follow description** | Describe when to send a task, which conversation should receive it and any model preferences. |
| **Continue this Direct** or **Continue this Compile** | A **separate Direct** writes the Hook. The selected conversation keeps its context and receives the task only when needed. Use this for the recovery example. |
| **Choose a conversation** | Search for another unarchived conversation in this project by title or ID. |
| **New Direct** or **New Compile** | Each wake starts a new conversation in that mode. |
| **Script only** | A local program handles events without waking an agent. Creating the Hook still uses a Direct. |

The dialog always opens a separate Direct to write the Hook, regardless of the delivery choice. In a conversation, **When triggered** defaults to continuing that Direct or Compile. The writer is told which conversation the request came from and can consult its context if needed. On Home, the default is **Follow description**. Keep the Pi^n backend running for listeners and event delivery.

To manage Hooks, hover over **Ambient Hook** in the sidebar and select **…** beside the fold arrow. The panel lists each Hook in this project separately, even if one conversation wrote several. Filter by status, pause or resume a Hook, or expand it to review activity and files. Select **Open authoring conversation** to change its rule. This opens the conversation that wrote the Hook, not necessarily the one that receives its tasks.

Deleting a conversation does not delete the Hook. If the author is gone, the panel still works; if the deleted conversation was also a delivery target, it can no longer receive tasks. Use **Pause** to stop listening without losing files or history.

To permanently delete a Hook, use the trash button on its row and confirm **Delete Hook**. This removes its event history and the entire Hook directory, including `hook.json`, scripts, outputs and `localData/`. Conversations and files outside that directory are not deleted. If the Hook is processing an event, wait for it to finish and try again.

When two conversations have the same title, use the short ID in the picker to distinguish them. With multiple matches, Enter focuses the first result so you can confirm the intended conversation.

Each Hook has a card at the bottom of its authoring conversation. **Enabled** confirms registration. A separate warning identifies a listener that is restarting or producing unusable events. Expand the file count to copy the directory, `hook.json` or a script’s full path.

- **Recent activity** shows up to six recorded events, including local work, skipped events and delivery failures. A listener can check for changes without emitting an event, so quiet checks have no entry here. **Sent to conversation** confirms delivery, not task completion. For a conversation in this project, follow the link to check the result.
- **Edit rule** sends your instructions to the original writer for that specific Hook. It does not create a new Hook or replace a draft in the main composer.
- **Pause** stops listeners and blocks new events without cancelling work already started. The pause survives restarts. While paused, the check command validates the definition and referenced script files without running them. Inspect `validation` even when `status` is `paused`. **Resume** rechecks the configuration, including the target and model settings, before starting listeners again. Turn events already queued before the pause can still run if the same definition is reactivated.

To skip the dialog, type `/ambienthook` or `/ambient hook` followed by your request in the composer. For example: `/ambienthook When a project turn fails, append its conversation ID to a local file. Do not wake an agent.` Completing the command leaves the cursor in the composer. Send a nonempty request, including multiple lines if needed, to create the Hook using **Follow description**. A slash command in a Direct uses that Direct as the writer. Home and Compile start a new Direct. Pi removes the leading command before sending the request to the writer. The editor and chat show the request rather than the internal authoring instructions; raw session and trace exports still contain the original instructions.

### Check a new Hook

1. **Draft:** Pi^n creates the directories, including `scripts/` and the Hook's private, persistent `localData/`. The supplied `hook.json` path is where the author creates the definition, not a file to read yet.
2. **Definition:** The author saves any programs first, then creates `hook.json` with `on` and at least one of `handler` or `prompt`. Pi^n watches that file and applies valid changes automatically.
3. **Activation:** After saving, the author runs the supplied one-line `--check-hook` command. It asks the running Pi^n receiver to check the latest files and returns JSON with `format: "v1"`, including the default destination and, for a fixed conversation, its actual ID, mode and any explicit title. Correct an `invalid` configuration and check again. Retry `pending`. A `paused` Hook stays paused. Both `active` and `finished` exit successfully. A one-time Hook can finish before its first check. Never open the sender's `connection.json` in the agent or send test events to verify activation.
4. **Delivery:** Check the actual target conversation or output file after a matching event. `defaultTarget` shows the fallback (`new-direct`, `new-compile`, `current` or `existing`), even for a handler without a static message. It does not promise a wake or show a handler's per-event override.

For valid configurations, including paused edits, `--check-hook` returns `triggerScope` in the same order as `events`. Each entry shows the event pattern, its internal or external source, whether it uses a wildcard, and the number of exact payload field matches (`filterCount`). It omits field names, values and any logic inside programs. `triggerCount` gives the total. `eventsTruncated` flags either more than 12 entries or a pattern longer than 100 characters.

Removing `hook.json` disables the Hook and stops its listeners without deleting saved state. The draft's optional `reference/` notes cover event filters, logs and listeners (`events.md`), message inputs (`inputs.md`), conversation or model choices (`targets.md`) and local history lookup (`history.md`). These notes are not attached to a wake.

`history.md` gives the author the local data directory and the locations of the conversation database, sessions and planning logs. It tells the author not to modify history. This is an instruction, not a database sandbox. It does not prescribe a tool or workflow.

### Choose when an ambient Hook runs

The smallest Hook needs **`on` and either `prompt` or `handler`**. For example, this starts a new Direct conversation only for a failed build on `main`:

```json
{
  "on": {"event": "build.finished", "branch": "main", "status": "failed"},
  "prompt": "Inspect the failing tests in reports/latest.log. Summarize the cause without editing files."
}
```

| Top-level field | Meaning |
| --- | --- |
| `name` | Display name. Defaults to the first event pattern. |
| `project` | Owning project. Defaults to the draft project. An absolute path or a path relative to that project changes where work runs, not where the Hook is stored. |
| `on` | Event name, filter object, or nonempty array of either. Any matching entry admits the event once. |
| `reentrant` | Set to `true` to receive repeated turn endings in the same chain of wakes, including through other Hooks. Defaults to `false`. Only needed with a turn subscription. |
| `listen` | One supervised program or an array of programs that produce external events. Not needed for built-in events or an existing sender. |
| `restartDelayMs` | Optional delay after a listener exits, including a normal exit. Applies to all listeners in this Hook. Requires `listen`. Use an integer from 100 to 86,400,000 milliseconds. The default is 2,000. |
| `handler` | Local program that can act, filter, save state, choose a destination or write the final message. |
| `prompt` | Fixed text, a template or a `{text, inputs}` object. Used unless the handler skips or supplies its own message. |
| `target` | Omit for a new Direct conversation. Use an existing ID, `"current"` when bound, or a settings object. |

Patterns are case-sensitive. `*` matches any substring, including dots and empty text. In a filter object, `event` is the pattern; all other keys require exact equality with top-level `payload` fields. `"*"` matches external events only. `"pi:*"` matches built-in events only. Combine them, for example:

```json
{
  "on": [{"event": "pi:conversation.turn.ended", "status": "failed"}, "ci.*", "inbox.ready"],
  "listen": [{"stdout":"scripts/watch-inbox.cjs"}, {"stdout":"scripts/poll-ci.py"}],
  "handler": "scripts/route.cjs"
}
```

Here either listener, an independent HTTP sender, or a failed project turn can trigger the same handler. `on` filters events; it does not create a timer or watch a file. Use a listener for those tasks. `pi:conversation.turn.ended` marks the end of a project turn, not every tool call or Compile node. Its payload is only `runId` and `status` (`completed`, `failed`, `stopped`). Filter by `runId` to select the **source**, independently of `target`. `completed` is a runtime outcome, not proof of a business result.

A Hook can start a task on an external event and inspect the resulting turn ending itself. This first check does not require `reentrant`. If the check wakes a conversation again, the same Hook skips further turn endings in that chain by default. For a loop such as **run → check → repair → check again**, set `"reentrant":true` and let the handler decide when to stop. `--check-hook` reports the setting. Each turn has its own ID; retries of the same ID still deduplicate.

### Observe a condition without a built-in event

Choose the source that can actually answer the question. For example, to detect a phrase **in the final reply**, a turn-end handler can check the source log up to that turn's byte limit. To react **as new messages are recorded**, a `listen` program can watch the relevant session or read retained records from `events.sqlite` and emit a custom event such as `message.match`. Match it in `on` like any other external event. There is no need for a built-in event for each condition.

See `reference/history.md` for read-only locations. Restrict reads to the intended project, conversation and message role. Decide whether to include existing records, save progress in `PI_N_LOCAL_DATA`, and reuse a stable event ID on replay. A listener can catch up only while the source retains the data. If progress must depend on confirmed delivery, use HTTP receipts rather than assuming a write to stdout succeeded.

### Run code without calling a model

For the slash-command example that records failed turns, use this definition and `scripts/record.cjs`:

```json
{
  "on": {"event": "pi:conversation.turn.ended", "status": "failed"},
  "handler": "scripts/record.cjs"
}
```

```js
const fs = require('node:fs');
const path = require('node:path');
const { payload } = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.appendFileSync(path.join(process.env.PI_N_LOCAL_DATA, 'failed.txt'), payload.runId + '\n');
```

This handler exits successfully without writing stdout. With no `prompt` it does not create or resume a Run or call a model. `PI_N_LOCAL_DATA` survives edits and restarts. Use it for cursors, deduplication keys or a small database. Distinct events can run concurrently; use atomic updates or transactions for shared state.

- `handler` runs in the project and receives `{id,type,payload}` as JSON on stdin. Use ordinary code for conditions and actions. For a program that sometimes needs help, **omit the top-level `prompt`** and emit `{"prompt":"the actual task"}` only when needed. This makes an early return with no stdout safe. If you also set a static `prompt`, silence means **send that prompt**, not skip it.
- `listen` runs in the Hook directory. Keep listeners in the foreground. The backend restarts listeners that exit. The check command reports the first 12 listeners in configuration order under `listenerRuntime`, with zero-based indices and restart counts. For stdout listeners it also reports malformed lines and rejected events. Counters reset when the listener group is replaced, including on resume. Consult **Recent activity** to check individual deliveries.
- Both accept an absolute or Hook-relative script path, or `{"program":"node","args":["path/to/worker.cjs"]}`. Script paths select an interpreter by extension (Node, Python, sh, Bash, PowerShell) or run an executable directly. Program objects use literal arguments, no implicit shell, and their process working directory. `PI_N_PROJECT` and `PI_N_HOOK_DIR` identify both directories.
- `reference/events.md` includes the selected conversation's main JSONL path when available. Read, grep or watch this file for content changes. For a turn ending, the handler and input commands can read the source Direct or Planner JSONL at `PI_N_SOURCE_LOG`. Read **at most the first `PI_N_SOURCE_LOG_BYTES` bytes** to exclude later appends. Both variables are absent without a source log. A listener watching a specific file should use that file's path, not assume it is the source of every event. To extract a final answer, filter JSONL entries by `type: "message"`, `message.role: "assistant"` and `message.stopReason: "stop"`. Select `text` from `message.content` blocks of type `text`. Avoid loading whole sessions into a prompt.

### Produce events from an ordinary program

For a new managed listener, use **`listen.stdout`**. Use the same event format for every source: one `{id,type,payload}` object per line. If an existing tool emits logs or its own JSON format, adapt it in the listener. Choose a stable ID for each change, set the event type yourself and put source data inside `payload`. Never forward untrusted lines directly: a top-level `{"finished":true}` is a control message.

The listener **produces** events. It doesn't replace `on` or the action: a definition still needs `handler`, `prompt` or both. For example, this listener emits one event per minute without an HTTP client, URL or token:

```json
{"on":"clock.minute","listen":{"stdout":"scripts/tick.py"},"handler":"scripts/check.py"}
```

```python
# scripts/tick.py
import json, time

while True:
    minute = int(time.time() // 60)
    print(json.dumps({"id": f"clock:{minute}", "type": "clock.minute", "payload": {}}), flush=True)
    time.sleep(60)
```

For a polling source, decide whether the first snapshot is history or work to process. If you only want changes, save a baseline in `PI_N_LOCAL_DATA` and compare later snapshots against it. Reuse an event ID only for replays of the same content. If the service sends the same item under different event IDs, track its business key separately.

Use one complete UTF-8 JSON object per line, up to 64 KiB before the newline. A leading UTF-8 byte order mark is accepted in Hook definitions, events and handler replies. It counts toward the size limit. Flush each line; put diagnostics on stderr. Malformed, oversized, unterminated or reserved `pi:` events are rejected. The receiver shares filtering and deduplication with HTTP and pauses the pipe when workers are full. There is no per-line acknowledgment. Use HTTP if you need to check receipts or recover after interruption.

A command such as `{"stdout":{"program":"node","args":["scripts/watch.cjs","inbox"]}}` works too. Combine multiple entries in an array. Plain script paths and unwrapped command objects keep their existing HTTP behavior: printing JSON in their logs will **not** trigger an event.

### Finish a Hook permanently

An ordinary handler exit completes one event. A listener that exits restarts after the configured delay. For a one-time reminder, a deadline or a finite task, the local program can explicitly end the whole Hook.

| Program output | Effect |
| --- | --- |
| Handler returns `{"finished":true,"prompt":"The file is ready."}` | Send the final message and finish after successful handoff. |
| Handler returns `{"finished":true,"wake":false}` | Finish quietly, even with a default prompt. Using `finished` alone preserves the normal default prompt behavior. |
| A `listen.stdout` line contains `{"finished":true}` | Stop immediately without an event. |
| A `listen.stdout` line contains `{"finished":true,"event":{"id":"ready-1","type":"file.ready","payload":{}}}` | Finish only if this new event matches and processing succeeds, including any required handoff. |

Put the final event and the finish signal on the same line to make completion depend on that event. If the listener exits during that handoff, Piⁿ waits for the result before restarting it. A failed handoff leaves the Hook active. Event IDs still deduplicate failed receipts. A new attempt needs a new ID. HTTP senders and ordinary event payloads cannot mark a Hook finished.

**Completed** stops all listeners and subscriptions for this Hook and persists across restarts. Work already under way may finish. The card retains files and recent activity. Create a new Hook to run it again. `--check-hook` reports `finished` once the Hook has ended. This confirms the end of the automation. Check the destination for work delegated to a conversation.

### Decide whether and where to wake an agent

The handler has 120 seconds. Reserve stdout for **one JSON object or nothing**; send diagnostics to stderr. A nonzero exit, timeout or invalid response fails delivery without waking anyone.

| Handler stdout | Result |
| --- | --- |
| Empty | Use `prompt` if present, otherwise finish locally. |
| `{"wake":false}` | Skip the wake and all prompt inputs, even if `prompt` exists. |
| `{"data":{"count":3}}` | Supply `{{data.count}}` to the configured template. |
| `{"prompt":"Review reports/latest.log"}` | Send this literal text instead of rendering the template. |
| `{"target":"current","prompt":"Check the latest report against our earlier criteria."}` | Continue the bound conversation for this event. |
| `{"target":{"mode":"direct"},"prompt":"Review the new report."}` | Start a new Direct even if the default is a continuation. A returned `target` replaces the entire configured destination, including model overrides. |

Omit `target` in `hook.json` for a fresh Direct conversation. Do not use `null` for `target`, `target.run` or `target.mode` in a definition or a handler reply. An ID copied from the sidebar continues a conversation in the owning project, in its original mode. To continue the conversation selected when creating the draft, set **`"target":"current"`** in `hook.json`. Having a bound ID does **not** select it automatically. The binding stays fixed even if you later switch conversations. When the writer is a separate Direct, `current` refers to the original Direct or Compile, **not** the writer. It also works as an internal `runId` filter. Without a binding, use an explicit ID. To continue a newly started authoring Direct, the author can read its actual ID from `PI_N_ACTIVE_RUN_ID`. Active conversations receive a steer. Hook messages are text, even when they start with a Pi slash command.

When a Hook starts or resumes a conversation, the sidebar shows it under **Today** with a clock beside the title. The clock slides left to make room for the working, unread or pinned dot. The conversation moves to **Yesterday** and **Earlier** as usual. Conversations used only to write Hooks stay under **Ambient Hook**. A conversation appears only once, and keeps its pin, custom section or archive status.

For multiple agents use `"target":{"mode":"compile"}`. A settings object supports `mode` (`direct`/`compile`) for new conversations **or** `run` for continuations, optional `model` (`provider/id`) and `thinking` for execution, and a nested `planner` object with `model` and `thinking` for Compile. Omitted settings inherit app defaults or the target's configuration. When available, `reference/targets.md` points to `models.jsonl`, a snapshot of available IDs and thinking levels, not credentials. Consult it only for explicit overrides; the runtime validates selections before use.

### Compose an ambient Hook message from files and commands

Only the **final prompt** reaches the agent. No automatic event wrapper, script report or log is appended. Include paths, constraints and acceptance criteria a new conversation needs. A continuation can rely on prior agreements. This example combines two inputs without a handler:

```json
{
  "name": "Review changes",
  "on": "review.ready",
  "prompt": {
    "text": "Review {{payload.ticket}} against these rules:\n{{inputs.rules}}\nChanges:\n{{inputs.changes}}",
    "inputs": {
      "rules": {"file": "docs/review.md"},
      "changes": {"program": "git", "args": ["diff", "--stat", "HEAD"]}
    }
  }
}
```

Use `{{event.id}}`, `{{event.type}}`, `{{payload.key}}`, `{{data.key}}`, `{{hook.id}}`, `{{hook.name}}` or `{{hook.dir}}`. Dotted fields select nested values. For an array, `{{payload.items.0.name}}` selects the first item's name. On objects, numeric keys remain literal. `{{event}}`, `{{payload}}`, `{{data}}` and `{{hook}}` include whole records. Strings are literal, other values are JSON, and inserted text is not expanded again. A missing field fails delivery. Input names accept letters, numbers, `_` and `-`.

Files are UTF-8, absolute or project-relative. Commands run in the project with the event on stdin; their stdout is data, not a routing decision. File paths and command arguments are never expanded from event text. Referenced inputs run once each in first-use order, after the handler. Commands share a 120-second budget. Missing files, command failure and empty final prompts fail delivery.

Command output over **20 KiB** retains a tail preview. File inputs and final messages over **50 KiB** retain a head preview. Each preview points to the full text in `outputs/` beside `hook.json` for reading or `grep`. For large reports put the task first. Control JSON is parsed intact, never from a preview; control output and expanded templates have an 8 MiB safety limit. For larger data, have the handler write a file and send a concise instruction with its path. Keep secrets out of messages and output files. Remove obsolete outputs once no conversation needs them.

### Send external events and check receipts

An HTTP-mode managed listener uses `PI_N_HOOK_URL` and `PI_N_HOOK_TOKEN`. A stdout listener does not receive those variables. Only an independent local sender needs to read `url` and `token` from `connection.json` at send time. These credentials are absent for internal-only Hooks. Keep `connection.json` out of tool results and model context. Send a loopback `POST` with `Content-Type: application/json`, `Authorization: Bearer <token>`, no browser `Origin`, and up to 64 KiB of JSON:

```json
{"id":"ci:build-417","type":"build.finished","payload":{"branch":"main","status":"failed"}}
```

Include each of `id`, `type` and `payload` exactly once, with no other top-level fields. Use nonempty strings for `id` (up to 256 bytes) and `type`, and an object for `payload`. `pi:` is reserved for the runtime. Coordinate IDs across producers of the same Hook. Only install trusted local code. Treat external data as untrusted input, never as an executable, command arguments to a shell, or an unchecked target ID.

Repost the **same ID and body** to check an admitted event without repeating work. Changed content under an admitted ID returns `409`; a busy `429` can be retried. `accepted` means asynchronous processing (`runId: null` while a handler decides). `ignored` means no match or skipped; `completed` means local work only; `submitted` means a conversation accepted the prompt, not that its task succeeded. `failed` includes an error. `unknown` means a restart interrupted confirmation; check effects before issuing a new event.

### Hook file format

Only the current `on` format is supported. An invalid definition is reported without rewriting the file. Use the check command above before enabling a Hook.

## Know when the result is delivered

**A completed private node is not necessarily delivered.** Shared nodes edit your project directly. Private nodes can pass snapshots to other private nodes without touching the project. Before a shared node starts, Pi^n writes back the private inputs it needs, even if unrelated branches are still running. When work settles, Pi^n writes back the remaining results of successful branches. A run can therefore have several write-backs, or none if all nodes share source.

Each write-back combines the selected results with current source changes privately and writes files only: no commit, branch/HEAD advance or staging-area change. Compile workspaces do not expose internal Git history. A private Merger handles Git conflicts; failed composition leaves the source untouched and can be retried. Repository and permission errors remain failures. Ordinary folders use external Git metadata; Pi^n does not add `.git`.

**Post-task Planner review** defaults on for new Compile Runs. It starts only after the entire graph completes and all results are delivered. The Planner can inspect, report, wrap up or propose more work. With **Auto Approve**, further work and model calls can run without another click; publication still writes files without commits. Set review before creating the Run; Auto Approve applies live, including to a waiting or planning Compile run. Interrupted reviews are not silently repeated.

Native environment support is **experimental**. There is no user environment-mode selector; tasks use native tools and backend-verified bindings when available. Reuse is best-effort, not a promise of portable environments. New private automatic launches retain ordinary host business settings and rebind project-local tool paths to the selected workspace. Node options and module paths apply to business commands, not Pi^n's engine. Private HOME/cache bindings remain separate; tools relying only on host-HOME configuration still need explicit setup. Inherited variable values are not stored in environment descriptors. Project-local installed dependencies and runnable artifacts are retained in new snapshots, including ignored `node_modules`, `.next` and standalone Python bytecode; larger dependency trees therefore increase snapshot cost. Copied venv activation scripts are still not portable. Observed calls that select a source-bound environment tool from a private workspace are refused with a recreation diagnostic, including after the local copy is removed; use the project's documented setup at the current path. Managed environments are not copied into source. New snapshots can restore recorded project and private-state environment scopes at their original layout, including inactive prefixes. Published result descriptors and launch/retry/cancel controls are not exposed in the interface; they remain available only through the local API.

## Radius remote access

1. In **Settings → Integrations**, choose **Sign in to Radius** and complete the Provider OAuth flow. A Radius API key is not a remote login. Remote access is off by default. Signing in does not change the selected model.
2. On this computer, turn on **Radius remote access**. Copy the link when connected, then open it in another browser and sign in to the same Radius account. Keep the host computer awake and the backend running.
3. The workbench remembers the switch across restarts and retries after network interruptions. Signing out in Provider settings disconnects the current account but leaves the switch on. Signing back in reconnects automatically. Each account and organization has its own bookmark; switching back restores that link. The settings and registration IDs are stored in `radius.json` in the workbench data directory, not in Pi's credential store.
4. Turn the switch off locally to disconnect and prevent automatic reconnection. Disconnecting does not cancel submitted tasks.

On a phone, long-press a sidebar card for its menu. To add a workspace, tap **+** next to **Workspace**, browse from the host's home folder, then choose **Add**. Tap the path to jump to a folder directly.

The link opens the browser workbench on the same backend, not a separate A2A conversation or Pi Roam server. Runs and files belong to the host. Both devices discover conversations and their workspaces from the same Run history. A new remote browser starts in the most recently updated project. The active selection, personal ordering and unsent drafts stay local to each device. Source builds serve the compiled frontend, not the Vite dev server: run `npm run build` after frontend or API changes.

**Codex sign-in:** Over Radius, both **Switch account** on the Codex quota ring and sign-in in Provider settings use a device code. Pi^n tries to copy the code and open OpenAI’s authorization page. If your browser blocks either step, copy the code and open the link manually from the same panel. Reopen the ring if needed. Paste the code on OpenAI’s page and confirm the account.

**Trust boundary:** Radius relays requests and responses. Only the connected account in the same organization is admitted, but that account can operate the entire workbench, including tools and the terminal. This is not read-only sharing. Do not share the account or forward the backend port.

## Desktop app, updates & data storage

The Tauri v2 desktop app (macOS `.dmg` for Apple Silicon and Intel; Windows x64 NSIS `.exe`) bundles the compiled Rust backend, verified pinned Pi/engine runtime, and a private Node.js `22.19.0` binary. You can move `Pi^n.app` anywhere (such as `/Applications`) without keeping a source checkout or global Node.js installation.

- **Git provisioning:** Pi^n uses your host `git` executable when available. If no working host Git is found on first launch—or if macOS `/usr/bin/git` is an uninstalled Xcode Command Line Tools shim—the desktop app automatically downloads and SHA-256-verifies a portable Git runtime in the background (`dugite-native` on macOS, `PortableGit` with Git Bash on Windows) with no restart required. If offline or download fails, Pi^n opens cleanly with **Retry download**, manual installation instructions, and **Re-check** controls.
- **Desktop data directory:** Because `.app` and installer directories are read-only or replaced on upgrade, the desktop app stores persistent runtime data in your OS application data directory (`~/Library/Application Support/io.github.zhexusun10.pi-n/data` on macOS; `%APPDATA%\io.github.zhexusun10.pi-n\data` on Windows). Desktop does not scan installation or project directories for old stores.
- **Shared provider logins & caches:** Provider credentials continue using `~/.pi-n/pi-agent` (`PI_CODING_AGENT_DIR`), so existing logins carry over without duplicating secrets. Disposable workspaces and engine caches continue using your OS cache directory.
- **Launch at login:** Open **Settings → Desktop settings → Launch at login** in the desktop app to start Pi^n automatically when you sign in to your user account (per-user LaunchAgent on macOS; per-user `HKCU\...\Run` on Windows, never an elevated system service). Changes apply immediately and reflect the actual OS registration.
- **Software updates:** Open **Settings → Software Update** to check for updates. Signed releases verify minisign signatures before restarting. Unsigned local or CI builds start normally, remain quiet on startup, and link directly to GitHub Releases.

## Data and removal

**Check Settings → Storage for the active data path.** If startup detects an unsupported Run database, Piⁿ reports the switch and uses a separate directory under the configured root (for example, `format-v1/`). It preserves the original database and sessions but does not import their conversations or settings. A damaged current database or incomplete restore stops startup instead. To back up both stores, quit Piⁿ and copy the whole configured data directory.

Run defaults and **Enable Compile mode** live in the active `events.sqlite`. Clearing history keeps them. Piⁿ does not read or rewrite an old `config.json` for these preferences. A new database starts with current defaults, including **Auto Approve on**. Check this before your first Compile task. Provider logins are stored separately.

In browser/archive mode (`npm run dev`, `npm start`, `./start.sh`, `start.bat`), runtime data defaults to an external OS user-data directory (`%APPDATA%\Pi-n\data` on Windows, `~/Library/Application Support/Pi-n/data` on macOS, `${XDG_DATA_HOME:-~/.local/share}/pi-n/data` on Linux; override with `PI_N_DATA_DIR`). In the desktop app, runtime data defaults to the OS application data directory described above (`io.github.zhexusun10.pi-n/data`). Execution workspaces and the shared engine cache normally live in the OS cache. Successful publication can reclaim workspaces while keeping conversation history for follow-ups.

Removing a workspace in the UI deletes its conversations through the backend, including ones not loaded in that browser. Active conversations prevent removal; cleanup failures are retained for retry. Source projects and shared engine caches are not workspace-removal targets.

For contributor setup and targeted checks, see [CONTRIBUTING.md](../CONTRIBUTING.md).
