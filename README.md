<p align="center">
  <img src="assets/icon-dots.svg" width="84" height="84" alt="Pi^n logo">
</p>

<p align="center">
  A local-first AI coding workbench powered by <a href="https://github.com/earendil-works/pi">Pi</a>.<br>
  <strong>Cut the harness tax.</strong> <a href="#why-pin">~15× less context</a> after <code>Hi</code> (Pi<sup>n</sup> 1.17k vs. Codex 18k).<br>
  Code with one Pi, or compile a task into many running in parallel.
</p>

<p align="center">
  <a href="https://github.com/zhexusun10/pi-n/releases/latest"><img src="https://img.shields.io/github/v/release/zhexusun10/pi-n?label=download&color=2563eb" alt="Latest release"></a>
  <a href="https://github.com/zhexusun10/pi-n/actions/workflows/planner-source.yml"><img src="https://github.com/zhexusun10/pi-n/actions/workflows/planner-source.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <a href="https://www.rust-lang.org/"><img src="https://img.shields.io/badge/rust-stable-orange.svg" alt="Rust stable"></a>
  <a href="https://github.com/earendil-works/pi"><img src="https://img.shields.io/badge/powered%20by-Pi-111827.svg" alt="Powered by Pi"></a>
</p>

<p align="center">
  <a href="#quick-start"><strong>Download</strong></a> ·
  <a href="#why-pin">Why Pi<sup>n</sup></a> ·
  <a href="#the-workbench">Workbench</a> ·
  <a href="#pi-plugin-ecosystem">Pi Plugins</a> ·
  <a href="#compile-mode-deterministic-multi-agent-execution">Compile Mode</a> ·
  <a href="#ambient-hook-experimental">Ambient Hook</a> ·
  <a href="docs/user-guide.md">User Guide</a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-home-dark.webp">
    <img src="assets/macos/readme-home.webp" width="100%" alt="Pi^n Home on macOS with a diamond inside the Codex Pro quota ring at the bottom of the sidebar. The composer shows an OAuth task in Direct mode with Fast enabled.">
  </picture>
  <br><sub>Native desktop workbench for macOS &amp; Windows (plus browser build for Linux). Start in <strong>Direct</strong> mode with one upgraded Pi agent, or switch to <strong>Compile</strong> to orchestrate parallel execution graphs. <a href="assets/windows/README.md">View Windows screenshots →</a></sub>
</p>

---

## Why Pi<sup>n</sup>

**We love [Pi](https://github.com/earendil-works/pi).** Compared to bloated coding harnesses, Pi is remarkably token-efficient—no hardcoded few-shots, no baked-in prior bias, giving frontier models maximum room to reason and the broadest generality across real engineering work. To us, Pi is the cleanest, most elegant agent harness runtime built so far.

Same Pi<sup>n</sup> repo, same GPT-6 Luna model (`max`), same `Hi` in a fresh session. Context after the first reply: **1.17k tokens in Pi<sup>n</sup> Direct vs. 18k in Codex**.

<p align="center">
  <img src="assets/readme-context.svg" width="680" alt="First-turn context: Piⁿ Direct used 1.17k tokens, about one fifteenth of Codex’s 18k.">
</p>

<details>
<summary>Compare the context readings in both apps</summary>

<table>
  <thead>
    <tr>
      <th align="center">Codex — <code>18k tokens</code></th>
      <th align="center">Pi<sup>n</sup> Direct — <code>1.17k tokens</code></th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td width="50%"><img src="assets/token-usage-codex.png" width="100%" alt="Codex showing 18k tokens of context (7%) after replying to Hi"></td>
      <td width="50%"><img src="assets/token-usage-pi-n.png" width="100%" alt="Pi^n session details after replying to Hi: GPT-6 Luna, max reasoning, 1.17k of 272k context tokens"></td>
    </tr>
  </tbody>
</table>

<sub>The Pi<sup>n</sup> screenshot uses the current UI to display the previously published readings. We did not rerun the measurement.</sub>

</details>

In a **retrospective benchmark of [pytest #13253](benchmark/astra-low-sessions/history/README.md#blind-review)**, each harness independently implemented the feature three times from the same pre-merge codebase using GPT-6.3 Astra (low) to ensure a fair comparison and reduce run-to-run variance. Pi<sup>n</sup> Direct scored **93.33 vs. 93.13** for Codex CLI in blind review while using **63.5% fewer total tokens** (including cache reads). Direct averaged **86.40 s** per run and Codex CLI **88.46 s**.

Two independent studies compared **upstream Pi**, not Pi<sup>n</sup>, with other harnesses:

- **[HarnessTax](https://arena.ai/blog/coding-agents-harness-tax)** *(Arena.ai, 2026)* evaluated 21 model–harness pairs across Claude Code, Codex CLI, and Pi on 30 randomly sampled tasks per benchmark (SWE-bench Lite and Terminal-Bench 2.0), with three attempts per task: Claude Code started with **>10× Pi's mean initial context** and cost **1.5–2.0× as much as Pi** for comparable task success, while an alternative harness had the highest observed success rate in **9 of 12** Anthropic/OpenAI comparisons (e.g., GPT-5.6 Sol hit **83.3% in Pi vs. 78.9% in Codex** on Terminal-Bench 2.0 at roughly half the cost).
- **[Finding the Right Fit: Model-Harness Interactions across Agent Tasks](https://arxiv.org/html/2610.00917v1)** *(Li et al., arXiv:2610.00917, 2026)* evaluated 66 configurations across TUA-Bench, ALE-CLI, and a 63-task non-H100 subset of Terminal-Bench 4: GPT-6 Astra achieved its best ALE-CLI and Terminal-Bench 4 scores under **Pi's lean scaffold**—beating native Codex on both (`+2.15` and `+4.76` pts) and outperforming DeepSeek Harness on Terminal-Bench 4 (`60.32%` vs. `52.38%`) at **under a quarter of the estimated model cost per task** (`$4.66` vs. `$19.94`).

**But Pi is a minimal runtime, not an out-of-the-box product.** By design, Pi keeps anything outside the minimal agent loop out of its core repository—and in day-to-day engineering, five real gaps show up fast:

- **No built-in web search** — Real tasks constantly require checking current docs, RFCs, or breaking API changes, yet bare Pi ships without a `web_search` tool.
- **Fragile loop edges** — Pi's `bash` tool has no default timeout. [Li et al. (§5.1)](https://arxiv.org/html/2610.00917v1#S5.SS1) recorded **34 Pi runs** stuck in a final shell command until the task deadline. Without a tool result, the model never gets a chance to recover. Output caps and dropped streams also call for recovery at the session boundary.
- **Long-running tasks block the conversation** — While stock Pi runs a Bash command or Code Mode script, the model must wait for it to finish before acting on new instructions. Manually moving a command to the background doesn’t automatically deliver its result to the model.
- **Redundant context** — Pi's default system prompt repeats descriptions from tool schemas and includes pointers to Pi's own docs. Once the loop starts, a single verbose `bash` result can dwarf the entire system prompt.
- **Workbench ergonomics** — Inline diffs, collapsible transcripts, docked terminals, and cross-project session management are left for each developer to wire up.

We deeply respect Pi's discipline in keeping its core minimal—**and that is exactly why Pi<sup>n</sup> exists.** We'd rather give `bash` a `120s` default than put “remember to set a timeout” in every system prompt. **If the runtime can solve it once, the model shouldn't spend tokens on it every turn.**

- **[Native support for the Pi plugin ecosystem](#pi-plugin-ecosystem)** — Bring the extensions you already use in Pi into the graphical workbench, complete with custom tools, session hooks, shortcuts and interactive menus.
- **[Five plugins enabled by default](#bundled-plugins)** — `pi-trim` trims the system prompt, `pi-simple-timeout` and `pi-continuity` handle command timeouts and interrupted turns, and `pi-better-web-search` adds web search. Use `/goal` to engage the completion loop in `pi-goal-rail`.
- **[Asynchronous Bash and Code Mode](#code-mode)** — Pi<sup>n</sup> can run Bash commands and Code Mode scripts in the background while the model handles new instructions, significantly reducing the time it takes to finish each task. For example, use **Steer** to ask the agent to investigate another issue while tests are still running, much like real-time steering in Codex.
- **[Code Mode tuned for OpenAI models](#code-mode)** — Pi<sup>n</sup> replaces the default Lark grammar with Freeform Text, dropping a grammar declaration Code Mode doesn’t need and trimming the tool declaration from 230 to 139 tokens.
- **Native workbench out of the box** — macOS and Windows installers include the Rust backend, Pi, private Node.js `22.19.0`, and on-demand portable Git. Builds from the current source pin Pi `1.12.0`; published installers use the Pi version pinned for their release. Keep using Pi's OAuth/API keys, `models.json`, MCP, Skills, and extensions. Linux has a prebuilt browser bundle.
- **[Radius](#radius-continue-a-conversation-on-your-phone), [ACP](docs/t3-code.md) and [A2A](docs/a2a.md)** — **We recommend Radius for remote access.** Open your computer’s Piⁿ workbench in your phone’s browser to check progress and continue the same Direct or Compile conversation. If you prefer working in T3 Code, ACP lets you use Piⁿ without opening the workbench. With A2A, Piⁿ can delegate tasks to other agents and accept tasks from them.
- **Calm when reading, surgical when inspecting** — Toggle between full tool/reasoning/diff inspection and a quiet one-line minimalist summary in one click, paired with a docked native terminal, swipeable chart decks, and mid-flight steering.
- **Scale cleanly to `n` Pis (`Compile` mode)** — When work splits into independent tracks (schema, API, UI, workers, tests), compile your goal into a **deterministic** Rust execution graph—**no more lost in translation**, **no Supervisor in the execution loop**.
- **[Ambient Hook (experimental)](#ambient-hook-experimental)** — Pi can work as an **ambient agent**, not just a coding agent. **It listens in the background and responds to events.** Connect your everyday tools through listener scripts, and Pi can decide what to do when something changes and whether it’s worth interrupting you.

---

## The Workbench

Designed for all-day engineering, Pi<sup>n</sup> lets **deep execution inspection** and **zero-noise minimalist reading** live side by side—flipping between them in a single click.

### Inspect Every Step—or Read Just the Signal

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-direct-dark.webp">
    <img src="assets/macos/readme-direct.webp" width="100%" alt="Collapsed thought, progress update and Code Mode summary above a TypeScript concurrency test and three OAuth refresh cases.">
  </picture>
  <br><sub><strong>Collapsed cards:</strong> Thought and Code Mode each take one line, with a progress update in between. The regression table shows how often each session refreshes its token.</sub>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-minimal-dark.webp">
    <img src="assets/macos/readme-minimal.webp" width="100%" alt="Expanded tool cards and benchmarks for /v1/events alongside the SQL index and TypeScript cache diffs.">
  </picture>
  <br><sub><strong>Expanded cards:</strong> Inspect the file edits and test command, then compare the benchmarks with the SQL and TypeScript changes on the right.</sub>
</p>

- **Structured Transcripts & Inline Diffs** — Inspect collapsible Chain of Thought, tool cards with status badges and exit codes, **Compacted** context cards (token savings, billing, and retained files), and non-error cache/reasoning notices. Open **File changes** in Direct or Compile mode for per-file `+/-` stats, inline syntax-highlighted diffs, and one-click external-editor launch.
- **Zero-Noise Reading Without Lock-In** — `Collapse cards` folds consecutive reasoning, edits, shell runs, and web searches into a single semantic summary line remembered across conversations—while every group stays expandable on demand.
- **Interactive Image Decks & HD Lightbox** — When an agent generates 3+ charts or screenshots, Pi<sup>n</sup> stacks them into a swipeable, keyboard-navigable deck (`1 / 3`) with click-to-preview full-resolution lightboxes and right-click copy, save, or open-in-viewer actions.
- **Prompt Cache Metrics** — Expand **Session details** for context usage, cache reads, writes, and hit rate. Background cache refresh costs are tracked separately from the foreground hit rate.
- **Steer / Queue** — **Steer** (default) injects instructions before the next model call. **Queue** waits for the current final reply. Use `Option+S` / `Alt+S` to interrupt and send immediately, or `Option+Q` / `Alt+Q` to recall unread messages. Set the default in **Settings → UI**.

<a name="code-mode"></a>

### Code Mode: Background Execution and On-Demand Tool Discovery

These improvements work with any model that supports Pi’s built-in Code Mode:

- **Background execution.** The model can start scripts in the background. **Steer** can also move a running Code Mode script or a Bash command with background jobs enabled to the background without restarting it. Pi<sup>n</sup> allows **500 ms from launch** for short calls to return their results inline rather than sending separate launch and completion messages. If you steer after 500 ms, the handoff is immediate. Results arrive automatically and wake the model if it’s idle.
- **On-demand tool discovery.** With Pi’s original wording, `Before first use`, we repeatedly saw agents call `api()` to look up non-deferred tools even when the prompt already included their full declarations. The duplicate declarations took up space in the agent’s context window. Pi<sup>n</sup> changes the wording to `To discover tools` so agents can call tools directly and look up only what’s missing.

#### OpenAI Responses: Smaller Tool Declarations

Both Pi and Codex CLI send GPT-6.3 Astra a Lark grammar describing the script input format. In **Code Mode only**, Pi<sup>n</sup> prefers freeform text, omitting the grammar while keeping Pi’s option checks, sandbox isolation, and tool permissions.

In a controlled test on GPT-6.3 Astra, the model generated identical scripts. **The tool declaration shrank from 230 tokens in stock Pi to 139 in Pi<sup>n</sup> (−39.6%).**

<details>
<summary>Pi vs. Codex CLI vs. Piⁿ: comparison and test conditions</summary>

| GPT-6.3 Astra | Pi 1.12.0 | Codex CLI 0.180.0 | Pi<sup>n</sup> |
|---|---|---|---|
| Script input | Lark grammar | Lark grammar | **Freeform text** |
| Parallel top-level tool calls | Allowed by default | Off (Responses Lite) | Off |
| Parallel calls inside a script | Yes | Yes | Yes |
| Long-running scripts | Foreground | `wait` retrieves results after `exec` yields | **Background with automatic completion notifications** |

**Token usage.** We sent two live requests to GPT-6.3 Astra (`low`) with the same minimal prompt and tool description. Only the input format changed. Neither request hit the cache, and both used 18 output tokens. The 91 input tokens saved refer only to the tool declaration compared with stock Pi, not total task cost or a comparison with Codex CLI.

**Parallelism and compatibility.** We captured Codex CLI requests with a local mock endpoint. Like [Codex CLI with Responses Lite](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/client.rs#L1525), Pi<sup>n</sup> requests at most one top-level tool call per reply. Scripts can still run operations concurrently with `Promise.allSettled()`. If a gateway explicitly rejects `parallel_tool_calls: false`, Pi<sup>n</sup> omits just that parameter. If it rejects freeform input, Pi<sup>n</sup> falls back to Pi’s grammar or JSON format.

</details>

New sessions that start with an `openai` or `openai-codex` model default to **Code Mode only**. For third-party models on compatible Responses endpoints, select **Code Mode only** in **Settings → Harness** to get the same protocol optimizations. [Code Mode settings and background jobs →](docs/user-guide.md#code-mode)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-harness-dark.webp">
    <img src="assets/macos/readme-harness.webp" width="650" alt="Harness settings with Code Mode set to Auto, Code Mode only enabled for OpenAI models, and the project’s MCP servers listed below.">
  </picture>
</p>

### Conversation Branches & Sidebar Sections

Start with one diagnosis of an OAuth refresh race. Implement in-process `single-flight` in the original conversation and explore concurrency across replicas in a branch. Both inherit the same context up to the fork, then evolve independently.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-branches-dark.webp">
    <img src="assets/macos/readme-branches.webp" width="520" alt="The Auth &amp; sessions section shows a Direct conversation and its numbered branch. The menu highlights Switch to Compile below Create branch.">
  </picture>
</p>

- **Session forks** — From a completed Direct reply or the sidebar, choose **Branch** to stay in Direct or **Switch to Compile** to continue with the Planner. Both open an independent session with the message and tool history up to that point. Each conversation keeps its own text draft.
- **Workspace organization** — Move conversations into named sections in bulk, collapse groups, drag to reorder, and pin threads with color. Search across conversations with `⌘G` / `Ctrl+G`. Drag the sidebar edge to resize or collapse it. [Branches and sections →](docs/user-guide.md#branch-and-organize-conversations)

### Live Codex and Claude Plan Quotas

The sidebar shows your remaining quota in real time. The Codex ring surrounds a diamond. The upper arc shows your five-hour quota and the lower arc shows your weekly quota. On weekly-only plans, the whole ring shows your weekly quota. For Claude, the inner ring shows five-hour quota and the outer ring shows weekly quota. Hover or tap a ring to see percentages and reset times. In **Settings → UI**, you can turn the Codex and Claude rings on or off independently.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-codex-usage-dark.webp">
    <img src="assets/macos/readme-codex-usage.webp" width="380" alt="The Claude ring sits beside the hovered Codex ring. The Codex card shows 62% of the five-hour quota and 80% of the weekly quota left, with reset times for both.">
  </picture>
</p>

### Docked Native Terminal & Instant Slash Commands (`/`)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-terminal-dark.webp">
    <img src="assets/macos/readme-terminal.webp" width="100%" alt="The composer shows an extension command and a workspace skill matching deploy above a docked zsh terminal with git status and Vitest output.">
  </picture>
  <br><sub>In this example project, typing <code>/deploy</code> finds both a command registered by an extension and a workspace skill.</sub>
</p>

- **Real Shell, Right Where You Code** — Pop open an `xterm.js` PTY terminal in your project directory (or home directory before binding a workspace) straight from the composer. Run multiple shells, split panes side by side, and keep dev servers and test watchers running while minimized or switching workspaces.
- **Model and thinking level** — Click the model name at the bottom of the composer to choose both in one menu.
- **Discover commands and skills** — Type `/` to browse the commands and skills available in this session. Keep typing to filter the list. The menu updates as you switch projects or enable extensions.
- **Thoughtful Desktop Craft** — Pick from **Tri-color grid**, **Pixel field**, or a **custom background** (animated images, videos, web shortcuts, or code) and **Blue** (default), **Neutral**, or **Custom Hex** accent themes (primary and message bubble colors), switch between **English** and **简体中文**, get background completion alerts (with optional sound), enable **Launch at login**, and stay up to date with signed in-app updates.

<details>
<summary><strong>Customize the composer</strong></summary>

In **Settings → UI**, turn off **Enable Compile mode** to use Direct only for new conversations without prewarming Compile. Under **Composer buttons**, choose whether to show Attachments, Terminal, and Ambient Hook. You can still use `/ambienthook` if you hide the button.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-composer-dark.webp">
    <img src="assets/macos/readme-composer.webp" width="650" alt="UI settings with Compile mode turned off and the attachment, terminal, and Ambient Hook buttons selected.">
  </picture>
</p>
</details>

<details>
<summary><strong>Customize accent color &amp; home background</strong></summary>

In **Settings → Desktop**, switch between **Blue**, **Neutral**, or **Custom** Hex accent colors (with a primary color and an automatic or custom message bubble tint), and pick **Tri-color grid**, **Pixel field**, or **Custom**. Drop a file onto **+** or click to choose one. Images, videos, HTTPS shortcuts and self-contained HTML, CSS, SVG, JavaScript Canvas or GLSL backgrounds are detected automatically. With **Custom** selected, turn on **Hide Home text** to hide the headline and subtitle without moving the composer.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-appearance-dark.webp">
    <img src="assets/macos/readme-appearance.webp" width="650" alt="Appearance settings showing Blue, Neutral, and Custom Hex accent color options (Main and Tint hex pickers) above the home background options.">
  </picture>
</p>
</details>

---

## Pi Plugin Ecosystem

**Build for Pi, run in Piⁿ.** Enable your plugins in **Settings → Extensions**. They run in the Pi session on Home, where they can register tools and commands, respond to session events, offer completions and edit your draft before you send your first message.

Piⁿ embeds [Pi’s own terminal UI](docs/architecture/extension-commands.md#embedded-pi-tui) in the composer. Extensions draw their own menus, overlays and live widgets. Pi handles command names, shortcut conflicts and keyboard focus just as it does in the terminal. **Every extension can use these capabilities without a plugin-specific integration.**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-voice-recording-dark.webp">
    <img src="assets/macos/readme-voice-recording.webp" width="700" alt="A live audio meter appears above the composer while “Duplicate orders” is selected in the draft.">
  </picture>
  <br>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-voice-transcript-dark.webp">
    <img src="assets/macos/readme-voice-transcript.webp" width="700" alt="The transcript replaces the selected text and preserves the request for a payment regression test.">
  </picture>
  <br><sub>Here Pi Voice updates a live meter above the composer, then uses Pi’s editor API to replace the selection. The rest of the draft stays intact.</sub>
</p>

> Piⁿ discovers global extensions in `~/.pi/agent`, reads `models.json` there and supports **Skills** and **MCP**. See [how Piⁿ loads project extensions and handles command name conflicts](docs/user-guide.md#pi-slash-commands).

### Bundled Plugins

Manage the five default plugins in **Settings → Extensions**.

Outside Code Mode, when `pi-simple-timeout` is enabled, foreground and background `bash` commands show the last **20 KiB or 2,000 lines**, whichever limit is reached first. Truncated results include a path to the full log.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-plugins-dark.webp">
    <img src="assets/macos/readme-plugins.webp" width="620" alt="Five default plugins plus the optional pi-n-fast set to Global.">
  </picture>
  <br><sub>This example also enables <code>pi-n-fast</code>. Click <strong>Add</strong> under <strong>Available extensions</strong>, then <strong>Configure</strong> to choose <strong>Per session</strong> or <strong>Global</strong>.</sub>
</p>

| Plugin | Default | Gap in bare Pi | How Pi<sup>n</sup> solves it |
| --- | --- | --- | --- |
| **[`pi-trim`](https://github.com/zhexusun10/pi-trim)** | Always on | System prompt repeats tool descriptions and includes Pi's own documentation index | *"Less Pi in Pi."* `aggressive` mode shortens Pi's default system prompt while preserving tool schemas, `<rules>`, and your instructions. |
| **[`pi-continuity`](https://github.com/zhexusun10/pi-continuity)** | On | Output-limit truncations, dropped streams, and transient errors fail turns with no clean recovery | Resumes output-cap truncations, dropped streams, retry cooldowns, quota polling, empty replies, and dangling tool tails cleanly via Pi's public session boundaries—zero synthetic `"Continue"` prompts. |
| **[`pi-goal-rail`](https://github.com/zhexusun10/pi-goal-rail)** | On | The agent can stop before verifying the result | `/goal <task>` rechecks the original requirements after the first completion claim. The loop stops after two consecutive confirmations or six rounds by default. Available in Direct and the Compile Planner. |
| **[`pi-simple-timeout`](https://github.com/zhexusun10/pi-timeout)** | On | Models that omit timeouts can hang test suites or shell commands indefinitely | Foreground `bash` commands default to **120s**. Use `/timeout` to change the current session and the default for new sessions. Outside Code Mode, Direct, Planner and graph nodes support background Bash jobs. In the Direct or Planner composer, use `/bg` to list jobs, `/bg stop <id>` to stop one, or `/bg on` and `/bg off` to change the default for new sessions. |
| **[`pi-better-web-search`](https://github.com/zhexusun10/pi-better-web-search)** | On | Ships with no `web_search` tool for live docs, RFCs, or API lookups | **Auto** checks **Octen, Perplexity, Parallel, Keenable, Exa, then DeepSeek**. Each of the first five handles both `web_search` and URL fetching without cross-provider fallback. A manual selection of any of those five overrides Auto. Keenable’s free public endpoint is on by default. Queries and URLs sent there may be public. Open **Settings → Extensions → Configure** to turn it off in the Keenable row, manage keys, or choose a preferred provider for search and fetch. |
| **`pi-n-fast`** | Off | Request a faster service tier per conversation | Use `/fast` or, where supported, `/ultra`. The lightning button is available for `openai` and `openai-codex`. Support and pricing depend on the provider. **Global** starts new sessions in Fast. |

---

## Compile Mode: Deterministic Multi-Agent Execution

> **No more lost in translation. No Supervisor in the Execution Loop. Deterministic.**

Most multi-agent frameworks trap execution inside a fragile chat loop where a "Supervisor LLM" summarizes instructions, messages sub-agents, and re-interprets replies. Every hop burns tokens, distorts technical constraints, and turns orchestration into guesswork.

**Pi<sup>n</sup> compiles the workflow out of the conversation.** Switch the composer from **Direct** to **Compile** whenever a goal splits cleanly into parallel tracks—such as schema migrations, API endpoints, background workers, frontend UI, and end-to-end verification.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-graph-dark.webp">
    <img src="assets/macos/readme-graph.webp" width="100%" alt="Compile is running a seven-node billing graph. Migrations, the Stripe client and the billing API are complete. The React dashboard and usage worker are running in parallel. A dashed arrow leads from the security audit back to the worker for feedback.">
  </picture>
  <br><sub>A seven-node billing graph: migrations, Stripe client, and billing API are complete. The dashboard and metering worker run in parallel. If the displayed quota diverges from the enforced limit after an upgrade, verification node <code>06</code> can route metering errors back to <code>05_usage_metering</code> via the purple <strong>Feedback</strong> edge.</sub>
</p>

```text
Coding goal
  │
  ├── Direct (default) ──→ Single Pi Agent (+ default plugins) ──→ Your project
  │
  └── Compile
        ├── Plan: Planner → task graph → Rust compiler → approval (automatic or manual)
        ├── Run: Rust starts each node when its inputs and a worker are ready
        │     ├── Shared node → edits project files directly
        │     └── Private node → saves a snapshot
        │           ├── Private consumer → uses the snapshot directly
        │           └── Shared consumer → waits for the inputs to be written back
        ├── When work settles → write back remaining successful branches
        └── After full delivery → optional Planner review and further work
```

1. **Self-contained tasks** — In the shared workspace, dependencies order execution without passing conversations. The [default Planner](backend/resources/prompts/planner-shared.md) spells out key decisions and a concrete approach. For integration and verification, it also describes what users should see and how to resolve disagreements between components. [See an example](docs/user-guide.md#what-a-node-receives).
2. **No Supervisor in the Execution Loop** — No middle-manager LLM summarizing instructions, babysitting workers, or burning tokens between hops.
3. **Deterministic** — Dependency resolution, bounded concurrency (2–40 workers), per-node workspace selection (macOS Seatbelt / Linux `bubblewrap` for private workspaces), retries, invalidation, and on-demand write-back are all deterministic Rust state transitions.
4. **Autonomous Loops & Bounded Feedback** — **Auto Approve** and **Post-task Planner review** are on by default. After delivery, the Planner can reply or propose more work. Review failures do not undo delivery. **Feedback** is off by default. Turn it on to let nodes refine their work based on downstream feedback.
5. **Node-level recovery** — A failed or paused private node leaves independent branches running. Retries reuse its session and workspace. Shared consumers get their upstream results without waiting for unrelated private branches. [Recovery and retries →](docs/user-guide.md#recover-without-starting-over)
6. **Zero Hardcoded Role Theater** — Every node runs a full-capability Pi coding agent; specialization comes purely from its task objective and inherited repository state.

### Direct vs. Compile

| | Direct (Default) | Compile |
| --- | --- | --- |
| **Best for** | Everyday coding, bug fixes, tightly coupled changes | Parallel workstreams (DB + API + UI + workers + E2E tests) |
| **Agents** | Single upgraded Pi agent (+ default plugins) | Multi-node execution graph (DAG + optional bounded feedback) |
| **Planning & approval** | Starts immediately | Compiled graph; Auto Approve & Post-task review on by default |
| **Workspace** | Direct in your project | Nodes share the source project by default. Enable **Private workspaces** to let the Planner choose per node. |
| **Scheduling** | Sequential | Dependency-aware, bounded parallelism (2–40 workers) in Rust |

> **Before you run:** To review graphs before execution, turn off **Auto Approve** in **Settings → Compile**. The Planner can still edit project files before approval. Rejecting a graph does not undo those edits. [Safety and workspace isolation →](docs/user-guide.md#before-you-approve)

---

## Ambient Hook (Experimental)

**Let events wake Pi, not you.**

When everything starts with a prompt, you’re Pi’s event listener. You have to notice what changed, remember why it matters, and turn it into a request.

With Ambient Hook, your coding agent can work as an **ambient agent**. It’s **event-driven**: scripts run in the background, listening for events from your tools. When something changes, Pi can decide what to do and whether it’s worth interrupting you.

- **Someone requests your review on a PR.** Pi reads the diff and flags changes that could break existing behavior or leave edge cases untested.
- **Someone opens an issue.** Pi turns the steps to reproduce into a minimal test and checks whether the bug still happens on the current version.
- **A customer emails an error report.** Pi matches the error code to an open issue and brings new clues from the email into the conversation where you’re already investigating it.
- **The word `deprecated` appears on a dependency’s changelog page.** Pi checks whether your project uses the affected API. If it does, Pi shows you the exact call sites. Otherwise, it stays quiet.

Connect any event you can listen for, inside or outside Pi, to any action Pi or a script can take. For example, the end of a conversation turn can trigger a script to update your project journal. That edit can trigger another Hook.

**Listening and filtering require zero model calls.** The Pi<sup>n</sup> backend supervises listener processes and deduplicates events by ID. Scripts can handle the entire event locally or route a filtered message to a Direct or Compile session.

Use `/ambienthook <rule>` to describe **the event source, trigger condition, and action**, or choose a target session from **+ → Ambient Hook** in the composer.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-ambient-hook-dark.webp">
    <img src="assets/macos/readme-ambient-hook.webp" width="650" alt="Ambient Hook with Follow description selected. A local oasdiff check logs compatible OpenAPI changes without calling a model. Only breaking changes start a Compile to update the frontend and SDK in parallel and run contract tests.">
  </picture>
</p>

The dialog opens a separate Direct session to write the Hook. Each trigger can resume the original conversation, start a new Direct or Compile, or run a script. The **Ambient** sidebar group keeps the authoring sessions together.

If you’re signed in to the GitHub CLI (`gh`), try this in a GitHub project:

> `/ambient hook` Check this repo every five minutes with gh. Whenever someone requests my review on a new PR, open a conversation highlighting the changes most worth my attention and any missing tests. Don’t post comments on GitHub.

The Hook card shows recent activity and lets you edit, pause, or resume the rule. One-shot Hooks can also end automatically: watch a single CI build, send failure logs back to the original conversation, or exit silently on success. [Explore Ambient Hook →](docs/user-guide.md#ambient-hooks)

---

## Radius: Continue a Conversation on Your Phone

Open a **Direct** or **Compile** conversation on your phone, check the results, and send a follow-up. Piⁿ runs on your computer, where the project files and tools stay. Messages appear on both devices.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme-radius-dark.webp">
    <img src="assets/readme-radius.webp" width="680" alt="Phone mockups showing a Piⁿ workspace in Radius: selecting an OAuth conversation and asking for a follow-up after the tests pass.">
  </picture>
</p>

In **Settings → Integrations** on your computer, sign in to Radius and turn on **Radius remote access**. Open the link on your phone with the same account and bookmark it. Keep Piⁿ running and your computer awake. No separate Pi Roam installation is needed.

Remote access is off by default. Once enabled, it reconnects on startup until you turn it off. **The signed-in account can modify files and run commands on your computer.** [Setup and access details →](docs/user-guide.md#radius-remote-access)

---

## Quick Start

### 1. Desktop App (Recommended — macOS & Windows)

Download the latest installer from **[GitHub Releases](https://github.com/zhexusun10/pi-n/releases/latest)** and verify its SHA-256 against `SHA256SUMS.txt`:

- **macOS (Apple Silicon):** `Pi-n_<version>_aarch64.dmg`
- **macOS (Intel):** `Pi-n_<version>_x64.dmg`
- **Windows (x64):** `Pi-n_<version>_x64-setup.exe` *(per-user NSIS installer)*

No separate Node.js, npm, Rust, or Git installation required—the bundle ships with the Rust backend, pinned Pi runtime, bundled plugins, private Node.js `22.19.0`, and automatic SHA-256-verified portable Git bootstrap if host Git is missing.

<details>
<summary>Data directory &amp; signed in-app updates</summary>

- **Data storage:** Runtime state lives in your OS app-data directory (`~/Library/Application Support/io.github.zhexusun10.pi-n/data` on macOS; `%APPDATA%\io.github.zhexusun10.pi-n\data` on Windows); provider logins remain shared in `~/.pi-n/pi-agent`.
- **In-app updates:** **Settings → Software Update** verifies the update package signature before installation. macOS replaces the app and relaunches; Windows starts the NSIS installer. Windows Authenticode signing is separate and optional.

</details>

### 2. Prebuilt CLI / Browser Archive (macOS, Linux & Windows)

Download `pi-n-macos-arm64.tar.gz`, `pi-n-macos-x64.tar.gz`, `pi-n-linux-x64.tar.gz` or `pi-n-windows-x64.zip` from [GitHub Releases](https://github.com/zhexusun10/pi-n/releases/latest), verify `SHA256SUMS.txt`, extract, and run `./start.sh` (macOS/Linux) or `start.bat` (Windows). Open <http://127.0.0.1:1421>. Requires Node.js 22.19+ and Git on `PATH` (Git for Windows with Git Bash on Windows). On Linux, Compile also requires `bubblewrap` and unprivileged namespaces, even for shared workspaces.

### 3. Run or Build from Source

```sh
git clone --recurse-submodules https://github.com/zhexusun10/pi-n.git
cd pi-n
npm run dev
```

`npm run dev` verifies prerequisites, initializes the `pi/` submodule, installs locked dependencies, and builds the Rust backend *(for an existing clone, run `git submodule update --init --recursive` first)*.

- **Browser workbench:** Open <http://127.0.0.1:1420> in dev mode, or run `npm run build && npm start` and open <http://127.0.0.1:1421>.
- **Desktop dev (Tauri v2):** `npm run desktop:dev`
- **Build installers:** `npm run desktop:build`. To specify a target, use e.g. `npm run desktop:build -- --target macos-arm64` (`macos-arm64`, `macos-x64` or `windows-x64` on the matching OS).

### Use Piⁿ in T3 Code (ACP)

**Optional and off by default. Piⁿ does not require T3 Code.** In **Settings → Integrations**, enable ACP access and click **Add to T3 Code**. This adds only the local provider, never installs or starts T3, and keeps existing providers and threads. For manual setup, desktop and release builds include a single `pi-n-acp` executable with no arguments. Choose **Direct** (default) or **Compile** in the Piⁿ mode selector. Compile streams the Planner’s replies, tool calls and results, including during review. Node and Merger activity stays out of chat. Once the client authorizes the turn, Piⁿ automatically approves valid graphs and runs them through publication. Neither mode needs an open workbench. [Headless setup, permissions and verification →](docs/t3-code.md)

### Your First 60 Seconds

1. **Bind & sign in** — Choose a trusted project folder under **Workspace → +**. Direct can load project extensions before you send a message. In **Settings**, sign in to your model provider (OAuth browser/device flow, API key, or `npm run pi`) and choose your default `provider/model`.
2. **Code in Direct mode** — Send a task directly or use `/goal` with explicit acceptance criteria. Review inline diffs in **File changes** and rerun tests in the docked terminal.
3. **Scale to Compile mode** — Compile independent workstreams into an execution graph, then review and commit the resulting changes in your repo.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-prompt-dark.webp">
    <img src="assets/macos/readme-prompt.webp" width="700" alt="A Direct /goal with two regression cases: ten concurrent requests in one session trigger one refresh; two sessions trigger two.">
  </picture>
</p>

<details>
<summary>System requirements &amp; platform isolation notes</summary>

- **Desktop installers:** macOS 12+ (Apple Silicon or Intel) or Windows x64. Sign in to your model provider. If Git is missing, the app needs network access to download it.
- **Source builds:** Node.js 22.19+, Git, npm, stable Rust and native build tools (macOS Xcode Command Line Tools; Windows MSVC Build Tools and Git Bash).
- **[Workspace isolation](docs/user-guide.md#choose-node-workspace-isolation):** Compile has no project size limit. Pi^n adjusts private workspace concurrency to available disk space. Ready shared nodes can still start when a private checkout won't fit. If scheduling pauses, free space on the indicated drive and click **Resume**. macOS uses Seatbelt, Linux uses `bubblewrap` with unprivileged namespaces, and Windows uses separate directories with the current user's filesystem permissions.
- **Keep screen on:** On macOS and Windows, turn on **Settings → Desktop → Keep screen on** to prevent idle sleep from pausing agents. Off by default.

</details>

---

## Documentation

| Guide | What it covers |
| --- | --- |
| **[User Guide](docs/user-guide.md)** | Everyday workflow, steering controls, slash commands, workspace isolation, and recovery |
| **[Benchmarks](benchmark/README.en.md)** | Blind pairwise Planner evaluations, end-to-end Ambient Hook checks, and offline reproduction |
| **[Contributing](CONTRIBUTING.md)** | Development setup and targeted test suites |
| **[Security](SECURITY.md)** | Security boundaries and vulnerability reporting |

## References

- Pan, M. Z., Yang, S., Arabzadeh, N., Chiang, W.-L., Stoica, I., & Zaharia, M. (2026). *HarnessTax: How Much Does Harness Matter for Coding Agents?* Arena.ai. <https://arena.ai/blog/coding-agents-harness-tax>
- Li, Y., Zhou, Y., Teng, Y. L., Yang, F., Deng, Y., Lyu, Z., Dong, X., Chen, F., & An, B. (2026). *Finding the Right Fit: Model-Harness Interactions across Agent Tasks*. arXiv:2610.00917v1. <https://arxiv.org/html/2610.00917v1>

## License

Original Pi<sup>n</sup> code is licensed under the [MIT License](LICENSE), copyright © 2026 Sun Zhe-xu. The upstream `pi/` submodule is governed by its own [MIT license](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/LICENSE). Bundled plugins and third-party dependencies retain their respective licenses.
