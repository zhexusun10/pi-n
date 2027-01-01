<p align="center">
  <img src="assets/icon-dots.svg" width="84" height="84" alt="Pi^n 标志">
</p>

<p align="center">
  基于 <a href="https://github.com/earendil-works/pi">Pi</a> 打造的本地桌面端 AI 编程工作台。<br>
  <strong>降低 Harness Tax。</strong> 同样一句 <code>Hi</code>，Pi<sup>n</sup> 的上下文占用约为 <a href="#为什么选择-pin">Codex 的 1/15</a>（1.17k 对 18k）。<br>
  用一个 Pi 编码，也可把任务编译成多个 Pi 并行执行。
</p>

<p align="center">
  <a href="https://github.com/zhexusun10/pi-n/releases/latest"><img src="https://img.shields.io/github/v/release/zhexusun10/pi-n?label=download&color=2563eb" alt="最新版本"></a>
  <a href="https://github.com/zhexusun10/pi-n/actions/workflows/planner-source.yml"><img src="https://github.com/zhexusun10/pi-n/actions/workflows/planner-source.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT 许可证"></a>
  <a href="https://www.rust-lang.org/"><img src="https://img.shields.io/badge/rust-stable-orange.svg" alt="Rust stable"></a>
  <a href="https://github.com/earendil-works/pi"><img src="https://img.shields.io/badge/powered%20by-Pi-111827.svg" alt="Powered by Pi"></a>
</p>

<p align="center">
  <a href="#快速开始"><strong>立即下载</strong></a> ·
  <a href="#为什么选择-pin">为什么选择 Pi<sup>n</sup></a> ·
  <a href="#工作台体验">工作台体验</a> ·
  <a href="#pi-插件生态">Pi 插件生态</a> ·
  <a href="#compile-模式确定性多-agent-执行">Compile 模式</a> ·
  <a href="#ambient-hook-experimental">Ambient Hook</a> ·
  <a href="docs/user-guide.md">使用指南</a> ·
  <a href="README.md">English</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-home-zh-dark.webp">
    <img src="assets/macos/readme-home-zh.webp" width="100%" alt="Pi^n macOS 首页：侧栏底部的 Codex Pro 额度环中央有一枚菱形。输入框中是修复 OAuth 刷新竞态的任务，已选择 Direct 并开启 Fast。">
  </picture>
  <br><sub>支持 macOS、Windows 原生桌面端（以及 Linux 浏览器发布包）。默认在 <strong>Direct</strong> 模式下使用增强版单 Pi Agent，或一键切换 <strong>Compile</strong> 驱动并行执行图。<a href="assets/windows/README.zh-CN.md">查看 Windows 图集 →</a></sub>
</p>

---

## 为什么选择 Pi<sup>n</sup>

**我们非常喜欢 [Pi](https://github.com/earendil-works/pi)。** 相比市面上堆满系统提示词的编程 Harness，Pi 极度省 Token——不硬编码 few-shot，不引入先验偏置（prior bias），把最大的施展空间留给最强的模型，换来最好的通用性（generality）。在我们看来，Pi 是迄今为止最优雅、最出色的 Agent Harness Runtime。

在 Pi<sup>n</sup> 仓库里，用 GPT-6 Luna（`max`）新建会话，只发一句 `Hi`。首轮回复后，**Pi<sup>n</sup> Direct 的上下文占用为 1.17k tokens，Codex 为 18k**。

<p align="center">
  <img src="assets/readme-context.svg" width="680" alt="首轮上下文占用：Piⁿ Direct 1.17k tokens，约为 Codex 18k 的 1/15。">
</p>

<details>
<summary>查看两端的上下文用量截图</summary>

<table>
  <thead>
    <tr>
      <th align="center">Codex — <code>18k tokens</code></th>
      <th align="center">Pi<sup>n</sup> Direct — <code>1.17k tokens</code></th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td width="50%"><img src="assets/token-usage-codex.png" width="100%" alt="Codex 回复 Hi 后显示上下文占用 18k tokens（7%）"></td>
      <td width="50%"><img src="assets/token-usage-pi-n-zh.png" width="100%" alt="Pi^n 回复 Hi 后的会话信息：GPT-6 Luna，推理级别 max，上下文占用 1.17k / 272k tokens"></td>
    </tr>
  </tbody>
</table>

<sub>Pi<sup>n</sup> 截图使用当前界面展示此前公布的读数，未重新测量。</sub>

</details>

在 **[pytest #13253](benchmark/astra-low-sessions/history/README.md#blind-review) 的历史 PR 回溯评测**中，为了公平比较并减少单次运行的偶然性，三套 Harness 均使用 GPT-6.3 Astra（low），从同一份合并前的代码出发，各自独立实现该功能 3 次。Pi<sup>n</sup> Direct 的盲评均分为 **93.33**，Codex CLI 为 **93.13**，Direct 的 **Token 总量少了 63.5%**（含缓存读取）。两者每次运行的平均耗时分别为 **86.40 秒**和 **88.46 秒**。

以下两项独立研究比较的是**上游 Pi** 与其他 Harness，并未直接评测 Pi<sup>n</sup>：

- **[HarnessTax](https://arena.ai/blog/coding-agents-harness-tax)** *（Arena.ai, 2026）* 从 SWE-bench Lite 与 Terminal-Bench 2.0 各随机抽取 30 道题，每题运行 3 次，评测了 Claude Code、Codex CLI 与 Pi 的 21 组模型–Harness 组合：Claude Code 的平均初始上下文超过 Pi 的 **10×**，在任务成功率基本持平的前提下成本高达 Pi 的 **1.5–2.0×**；在 12 组 Anthropic/OpenAI 对比中，非原生 Harness 在 **9 组**里取得了实测最高成功率（例如 GPT-5.6 Sol 在 Terminal-Bench 2.0 上用 Pi 达到 **83.3% vs. Codex 78.9%**，而成本仅约一半）。
- **[Finding the Right Fit: Model-Harness Interactions across Agent Tasks](https://arxiv.org/html/2610.00917v1)** *（Li et al., arXiv:2610.00917, 2026）* 在 TUA-Bench、ALE-CLI 与 Terminal-Bench 4 的非 H100 子集（63 道题）上评测了 66 组配置：GPT-6 Astra 在后两项测试中均搭配 **Pi** 取得了该模型的最高分——两项均超越原生 Codex（`+2.15` 与 `+4.76` 分），并在 Terminal-Bench 4 上以**不到 1/4 的单任务预估模型成本**（`$4.66` vs. `$19.94`）反超 DeepSeek Harness（`60.32%` vs. `52.38%`）。

**但 Pi 是一个极简运行时，而不是能直接开箱即用的产品。** Pi 仓库有着极其克制的边界——任何不属于最简 Agent Loop 的能力都不进入核心源码。这让 Pi 保持纯净，却也在真实工程中留下了五个高频痛点：

- **缺少开箱即用的 `web_search`** — 真实开发离不开查最新文档、RFC 与 API 变更，但裸 Pi 出厂不带联网搜索工具。
- **Loop 边界的鲁棒性隐患** — 裸 Pi 的 `bash` 没有默认超时。[Li et al. (§5.1)](https://arxiv.org/html/2610.00917v1#S5.SS1) 记录了 **34 次 Pi 运行**静默挂在最后一条命令上，直到任务超时。模型拿不到 tool result，就连自我修复的机会也没有。触及 output limit 或流式断连时，同样需要在会话边界恢复执行。
- **长任务阻塞对话** — 原生 Pi 执行 Bash 命令或 Code Mode 脚本时，模型必须等任务结束才能处理新指令。即使手动将命令放到后台，Pi 也不会在任务完成时自动把结果交给模型。
- **冗余的上下文开销** — Pi 默认系统提示词里的 tool section 重复了工具 Schema 中已有的 description，还附带 Pi 自身的文档索引。进入多轮执行后，反复回填的构建日志和测试输出又会迅速挤占上下文。
- **缺少开箱即用的工作台体验** — 内联 Diff、过程折叠阅读、停靠终端、多工作区管理与零配置安装包，都需要开发者自己拼装。

我们非常认同 Pi 守住极简内核的克制——**也正是这份克制，催生了 Pi<sup>n</sup>。** 与其在 System Prompt 里反复提醒模型「记得给命令设超时」，我们更愿意给 `bash` 一个 `120s` 的默认值。**能在 Runtime 解决的问题，就不必让模型每一轮都为它花 Token。**

- **[原生兼容 Pi 插件生态](#pi-插件生态)** — 把你在 Pi 里用惯的插件原样带进图形工作台。从自定义工具、会话钩子到快捷键和交互式界面，插件都能沿用 Pi 的扩展 API。
- **[五款插件默认启用](#内置插件)** — `pi-trim` 精简系统提示词，`pi-simple-timeout` 和 `pi-continuity` 负责命令超时与中断续跑，`pi-better-web-search` 提供联网检索。使用 `/goal` 时，`pi-goal-rail` 会在模型首次声明完成后，驱动它按原始目标逐项复查。
- **[Bash 和 Code Mode 异步执行](#code-mode)** — Pi<sup>n</sup> 让 Bash 命令和 Code Mode 脚本都能在后台运行，模型可以同时异步处理新指令。完成每个任务的速度显著提升。比如，测试还在跑时，你就能用 **Steer** 让 Agent 先查另一个问题，获得类似 Codex 的实时转向体验。
- **[专为 OpenAI 模型打磨的 Code Mode](#code-mode)** — Pi<sup>n</sup> 用 Freeform Text 替代官方默认的 Lark 语法，省去对 Code Mode 而言多余的语法声明，将工具声明从 230 tokens 精简到 139 tokens。
- **原生桌面端，开箱即用** — macOS / Windows 安装包内置 Rust 后端、Pi 和私有 Node.js `22.19.0`，并按需提供便携 Git。当前源码锁定 Pi `1.12.0`，已发布的安装包仍使用各自发布时的 Pi 版本。沿用 Pi 的 OAuth / API Key、`models.json`、MCP、Skills 与外部扩展。Linux 提供免编译浏览器发布包。
- **[Radius](#radius在手机上继续电脑里的对话)、[ACP](docs/t3-code.zh-CN.md) 和 [A2A](docs/a2a.zh-CN.md) 集成** — **远程使用首选 Radius**：用手机浏览器打开电脑上的 Piⁿ 工作台，查看进度，在原来的 Direct 或 Compile 对话中追问。如果你习惯使用 T3 Code，可以通过 ACP 接入，无需打开 Piⁿ 工作台。通过 A2A，Piⁿ 可以和其他 Agent 互相委派任务。
- **阅读时极度克制，审查时纤毫毕现** — 一键在“完整思维链 + 工具卡片 + 语法高亮内联 Diff”与“单行简约摘要”之间切换，配合停靠式原生终端、可翻阅图表堆叠与执行中随时打断引导。
- **按需无摩擦扩展至 `n` 个 Pi（`Compile` 模式）** — 当任务能拆分为数据库、API、前端、Worker 与测试等独立工作流时，将其编译为 **确定性（Deterministic）Rust 执行图**——**No more lost in translation**，**No Supervisor in the Execution Loop**。
- **[Ambient Hook（实验性）](#ambient-hook-experimental)** — 让 Pi 这个 Coding Agent 也能像 **Ambient Agent** 一样工作：**在后台监听，由事件驱动。** 通过监听脚本接入你日常使用的工具，Pi 就能根据发生的变化，判断该做什么、值不值得打扰你。

---

## 工作台体验

专为全天候工程开发打磨——**详尽过程审查** 与 **零干扰简约阅读** 在同一工作台自然共存，一键即可自由切换。

### 详尽审查与简约阅读，一键共存

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-direct-zh-dark.webp">
    <img src="assets/macos/readme-direct-zh.webp" width="100%" alt="Direct 收起卡片后，思考、进度说明和 Code Mode 操作摘要下方显示 OAuth 刷新竞态的 TypeScript 并发测试和三组回归用例。">
  </picture>
  <br><sub><strong>收起卡片：</strong>思考和 Code Mode 操作各占一行，中间保留进度说明。下方的回归测试表列出了不同会话的令牌刷新次数。</sub>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-minimal-zh-dark.webp">
    <img src="assets/macos/readme-minimal-zh.webp" width="100%" alt="展开卡片后，左侧显示工具调用和 /v1/events 的压测结果，右侧展示 SQL 索引和 TypeScript 缓存的代码差异。">
  </picture>
  <br><sub><strong>展开卡片：</strong>查看文件操作和测试命令，对照右侧的文件变更，阅读接口优化前后的压测结果。</sub>
</p>

- **结构化过程卡片与实时内联 Diff** — 随时展开 Chain of Thought、带状态与退出码的工具卡片、展示 Token 节省与计费明细的 **Compacted** 卡片，以及非报错的缓存/推理诊断提示；在 Direct 与 Compile 模式下均可呼出 **文件变更** 面板查看 `+/-` 统计、语法高亮内联 Diff 或直达本机编辑器。
- **零干扰阅读，不牺牲可观测性** — 点击 `收起卡片` 将连续的思维链、文件读写、命令执行与网络搜索归并为一行语义摘要（跨会话记忆），且每组步骤仍支持按需局部展开。
- **交互式图片堆叠与高清灯箱** — 当 Agent 输出 3 张及以上图表或截图时，自动收拢为支持滑动与键盘切换的卡片堆叠（`1 / 3`），支持点击高清原图预览及右键复制、保存、另存为或系统查看器打开。
- **Prompt Cache 可观测性** — 展开 **会话信息** 查看上下文占用、缓存读写量和命中率。前台请求的命中率与后台缓存刷新开销分开统计。
- **Steer / Queue** — 默认 **Steer** 在下一次模型调用前注入补充指令，**Queue** 等当前轮最终回复后再发送。`Option+S` / `Alt+S` 立即打断并发送，`Option+Q` / `Alt+Q` 撤回未读消息。可在 **Settings → UI** 切换默认行为。

<a name="code-mode"></a>

### Code Mode：后台执行与按需查询工具

以下改进适用于所有支持 Pi 内置 Code Mode 的模型：

- **后台执行。** 模型可以主动在后台运行脚本。你用 **Steer** 追加指令时，Pi<sup>n</sup> 也会把正在运行的 Code Mode 脚本或支持后台执行的 Bash 命令转到后台，无需重启。为了让短调用直接返回完整结果，而不是先通知启动、再通知完成，Pi<sup>n</sup> 从任务启动时起留出 **500 ms**。如果你发送 Steer 时任务已运行超过 500 ms，就立即转入后台。任务完成后，结果会自动送回，必要时唤醒空闲的模型。
- **按需查询工具。** Pi 原版提示词用 `Before first use`（首次使用前）介绍 `api()`。我们多次观察到，即使提示词中已有非延迟加载（non-deferred）工具的完整声明，Agent 仍会调用 `api()` 查询这些工具，导致同一份声明重复占用上下文。Pi<sup>n</sup> 将这段措辞改为 `To discover tools`（用于发现工具），引导 Agent 在信息充足时直接调用工具，只在缺少信息时查询。

#### OpenAI Responses：精简工具声明

Pi 和 Codex CLI 都会向 GPT-6.3 Astra 发送一段描述脚本输入格式的 Lark 语法。Pi<sup>n</sup> 在「仅 Code Mode」下优先使用自由文本输入（Freeform Text），省去这段声明，同时保留 Pi 的参数检查、沙箱隔离和工具权限。

在 GPT-6.3 Astra 的对照测试中，模型生成的脚本完全相同，**工具声明从原生 Pi 的 230 降至 139 tokens（−39.6%）**。

<details>
<summary>查看 Pi、Codex CLI 和 Piⁿ 的差异与实测条件</summary>

| GPT-6.3 Astra | Pi 1.12.0 | Codex CLI 0.180.0 | Pi<sup>n</sup> |
|---|---|---|---|
| 脚本输入格式 | Lark Grammar | Lark Grammar | **Freeform Text** |
| 顶层并行工具调用 | 默认允许 | 关闭（Responses Lite） | 关闭 |
| 脚本内部并行 | 支持 | 支持 | 支持 |
| 长任务处理 | 前台等待 | `exec` 让出控制权后用 `wait` 获取结果 | **后台执行，完成时自动通知** |

**用量实测。** 在 GPT-6.3 Astra（`low`）的两次真实 API 请求中，我们使用相同的精简提示和工具描述，只改变输入格式。两次均未命中缓存，输出均为 18 tokens。省下的 91 个输入 Token 仅指相对原生 Pi 的工具声明差额，不代表完整任务成本或相对 Codex CLI 的降幅。

**并行与兼容性。** 我们用本地模拟接口检查了 Codex CLI 的实际请求。与 [Codex CLI 的 Responses Lite 策略](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/client.rs#L1525)一致，Pi<sup>n</sup> 请求每次回复最多调用一次顶层工具，脚本内部仍能用 `Promise.allSettled()` 并行操作。网关若明确拒绝 `parallel_tool_calls: false`，只省略该参数；若拒绝 Freeform，则回退到 Pi 的 Grammar 或 JSON 格式。

</details>

首条消息使用 `openai` 或 `openai-codex` 模型的新会话默认启用「仅 Code Mode」。使用兼容 Responses 接口的第三方模型时，可在 **设置 → Harness** 手动选择「仅 Code Mode」以启用同样的协议优化。[Code Mode 设置与后台任务 →](docs/user-guide.md#code-mode)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-harness-zh-dark.webp">
    <img src="assets/macos/readme-harness-zh.webp" width="650" alt="Harness 设置中 Code Mode 选为自动，已为 OpenAI 模型开启仅 Code Mode，下方列出当前项目的 MCP 服务。">
  </picture>
</p>

### 对话分支与侧栏分区

从同一次 OAuth 竞态分析出发，主对话继续实现进程内的 `single-flight`，分支推演多实例部署下的并发控制。两条对话共享分叉点之前的上下文，之后各自独立演进。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-branches-zh-dark.webp">
    <img src="assets/macos/readme-branches-zh.webp" width="500" alt="「登录与会话」分区中的 Direct 原对话与编号分支。右键菜单中，「创建分支」下方的「转到 Compile」已高亮。">
  </picture>
</p>

- **会话级 Fork** — 在 Direct 对话中，悬停在任意已完成的回复上，点击「分支」继续使用 Direct，或点击右侧的「转到 Compile」让 Planner 接手。也可以从侧栏右键菜单操作。新对话继承截至该回复的消息与工具记录，原对话不变。每条对话单独保留文字草稿。
- **工作区级组织** — 批量将对话移入自定义分区，按组折叠、组内拖拽排序、彩色置顶。`⌘G` / `Ctrl+G` 跨对话检索，拖动侧栏边缘即可调整宽度或收起。[分支与分区 →](docs/user-guide.md#branch-and-organize-conversations)

### Codex 和 Claude 的实时套餐额度

侧栏底部实时显示套餐剩余额度。Codex 额度环中央是菱形。有两种限额时，上弧表示 5 小时额度，下弧表示每周额度；只有每周限额时，整环表示每周额度。Claude 的内环表示 5 小时额度，外环表示每周额度。悬停或轻点圆环即可查看剩余百分比和重置时间。可在 **设置 → UI** 中分别开关 Codex 和 Claude 的额度环。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-codex-usage-zh-dark.webp">
    <img src="assets/macos/readme-codex-usage-zh.webp" width="380" alt="侧栏底部并排显示 Claude 和 Codex 额度环。悬停在 Codex 上，卡片显示 5 小时额度剩余 62%、每周额度剩余 80% 及各自的重置时间。">
  </picture>
</p>

### 停靠式原生终端与 Pi 斜杠指令（`/`）

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-terminal-zh-dark.webp">
    <img src="assets/macos/readme-terminal-zh.webp" width="100%" alt="输入框同时显示匹配 deploy 的插件指令和工作区技能，下方停靠的 zsh 终端显示 git status 和 Vitest 的输出。">
  </picture>
  <br><sub>在这个示例项目中，输入 <code>/deploy</code> 就能同时找到插件注册的指令和工作区技能。</sub>
</p>

- **随时可用的停靠终端** — 从输入框一键打开当前项目目录（未绑定项目时默认主目录）的真实 Shell（`xterm.js` PTY），支持多会话、左右分屏和拖拽调高，最小化或切换工作区时开发服务器与测试监听继续运行。
- **模型与思维等级** — 点击输入框底部的模型名，在同一个菜单里选择模型和思维等级。
- **发现指令与技能** — 输入 `/` 浏览当前会话可用的指令和技能，继续输入即可筛选。菜单会随项目和已启用的插件动态更新。
- **细腻的桌面端打磨** — 支持**三色格子**、**像素点阵**与**自定义背景**（图片、动图、视频、网页快捷方式或代码），以及**蓝色（默认）**、**中性色**与**自定义 Hex** 重点色（支持主色与消息气泡次色）、中英文双语界面、后台完成通知（含可选提示音）、登录自启与签名校验的应用内更新。

<details>
<summary><strong>自定义输入框</strong></summary>

在 **Settings → UI** 中关闭「打开 Compile 模式」，新对话就只用 Direct，也不再预热 Compile。在**输入框按钮**中，可以分别选择是否显示附件、终端和 Ambient Hook。即使隐藏 Ambient Hook 按钮，仍可用 `/ambienthook` 创建 Hook。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-composer-zh-dark.webp">
    <img src="assets/macos/readme-composer-zh.webp" width="650" alt="UI 设置中的 Compile 模式开关已关闭，输入框保留附件、终端和 Ambient Hook 按钮。">
  </picture>
</p>
</details>

<details>
<summary><strong>自定义重点色与首页背景</strong></summary>

在 **设置 → 桌面** 中可选择**蓝色**、**中性色**或**自定义** Hex 重点色（支持主色与自动派生或自定义的消息气泡次色），并可在**三色格子**、**像素点阵**或**自定义**之间切换首页背景。将文件拖到 **+**，或点击选择文件，自动识别图片、动图、视频、HTTPS 网页快捷方式，以及自包含的 HTML、CSS、SVG、JavaScript Canvas 或 GLSL 代码。三种背景都可开启**隐藏首页文字**，只保留背景和输入框。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-appearance-zh-dark.webp">
    <img src="assets/macos/readme-appearance-zh.webp" width="650" alt="桌面设置中可选择蓝色、中性色或自定义重点色，切换格子、像素点阵或自定义首页背景，并开关「隐藏首页文字」。">
  </picture>
</p>
</details>

---

## Pi 插件生态

**为 Pi 开发的插件，可以原样带进 Piⁿ。** 在**设置 → 扩展**中启用插件后，它就能在首页的 Pi 会话中注册工具和指令、监听会话事件、提供补全。在你发出第一条消息之前，插件就能与草稿交互。

Piⁿ 将 [Pi 原生终端界面（TUI）](docs/architecture/extension-commands.md#embedded-pi-tui) 嵌入输入框。插件自己绘制菜单、浮层和实时组件，Pi 按原有规则处理指令重名、快捷键冲突和焦点切换。**这套能力对所有插件开放，无需逐个适配。**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-voice-recording-zh-dark.webp">
    <img src="assets/macos/readme-voice-recording-zh.webp" width="700" alt="输入框上方显示插件的实时音量条，草稿中的“重复提交”已选中。">
  </picture>
  <br>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-voice-transcript-zh-dark.webp">
    <img src="assets/macos/readme-voice-transcript-zh.webp" width="700" alt="听写结果替换了选中的文字，原有的支付接口回归测试要求保留在草稿里。">
  </picture>
  <br><sub>以 Pi Voice 为例，插件在输入框上方实时更新音量，再通过 Pi 的编辑器接口替换选中文字。其余草稿保持不变。</sub>
</p>

> Piⁿ 从 `~/.pi/agent` 发现全局扩展，读取其中的 `models.json`，并支持 **Skills** 和 **MCP**。了解[项目扩展的加载范围与指令重名规则](docs/user-guide.md#pi-slash-commands)。

### 内置插件

在 **设置 → 扩展** 中管理内置插件，默认启用五款。

在 Code Mode 未激活且启用 `pi-simple-timeout` 时，前后台 `bash` 命令只向模型返回输出末尾的 **20 KiB 或 2,000 行**（以先达到的限制为准），截断时附上完整日志路径。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-plugins-zh-dark.webp">
    <img src="assets/macos/readme-plugins-zh.webp" width="620" alt="五款默认插件与额外挂载的全局 pi-n-fast。">
  </picture>
  <br><sub>图中已额外挂载 <code>pi-n-fast</code>。在<strong>待选扩展</strong>中点击<strong>添加</strong>，再通过<strong>配置</strong>选择「会话级」或「全局」。</sub>
</p>

| 插件 | 默认状态 | 裸 Pi 的痛点 | Pi<sup>n</sup> 的解法 |
| --- | --- | --- | --- |
| **[`pi-trim`](https://github.com/zhexusun10/pi-trim)** | 始终启用 | 系统提示词重复工具描述和 Pi 自身文档索引 | *"Less Pi in Pi."* `aggressive` 模式精简 Pi 的默认系统提示词，保留工具 Schema、`<rules>` 与你的指令。 |
| **[`pi-continuity`](https://github.com/zhexusun10/pi-continuity)** | 默认启用 | 触及 output limit、流式中断或瞬时失败时直接报错，无法优雅断点续跑 | 通过 Pi 公共会话边界自动恢复输出截断、流式断连、冷却等待、额度轮询、空回复与工具调用尾挂，绝不注入伪造的 `"Continue"` 提示词。 |
| **[`pi-goal-rail`](https://github.com/zhexusun10/pi-goal-rail)** | 默认启用 | 模型可能在验证结果之前就停下 | `/goal <任务>` 让模型在首次声明完成后，对照原始目标复查。默认连续确认两次或达到 6 轮时结束。作用于 Direct 和 Compile Planner。 |
| **[`pi-simple-timeout`](https://github.com/zhexusun10/pi-timeout)** | 默认启用 | 模型漏写超时参数时，测试或命令行可能无限挂起卡死整个任务 | 前台 `bash` 命令默认 **120 秒**超时。`/timeout` 修改当前会话的超时和新会话的默认值，其他已有会话保持不变。未激活 Code Mode 时，Direct、Planner 和图节点均支持后台 Bash 任务。在 Direct 或 Planner 输入框用 `/bg` 查看、`/bg stop <id>` 停止，`/bg on` 和 `/bg off` 设置新会话的默认值。 |
| **[`pi-better-web-search`](https://github.com/zhexusun10/pi-better-web-search)** | 默认启用 | 出厂不带 `web_search`，无法检索最新文档、规范与报错信息 | 「自动」依次检查 **Octen、Perplexity、Parallel、Keenable、Exa、DeepSeek**。前五家各自独占 `web_search` 搜索和网页抓取，失败时不会切换服务商；手动选择其中一家可覆盖自动顺序。Keenable 免费公共端点默认开启，发送到该端点的搜索词和网址可能公开。可在**设置 → 扩展 → pi-better-web-search → 配置**的 Keenable 行关闭，也可在此管理 Key、为搜索与抓取选择同一个首选服务商。 |
| **`pi-n-fast`** | 默认不挂载 | 按会话请求加速档位 | 使用 `/fast` 或在支持的接口上用 `/ultra`。`openai` 和 `openai-codex` 还可点击模型名左侧的闪电切换 Fast。是否支持及如何计费取决于服务商。选择「全局」后，新会话默认开启 Fast。 |

---

## Compile 模式：确定性多 Agent 执行

> **No more lost in translation. No Supervisor in the Execution Loop. Deterministic.**  
> 告别转述失真 · 执行循环零“主管” · 全链路确定性调度

绝大多数多智能体框架把协作困在脆弱的对话循环里：由“主管 LLM”居中总结需求、派发任务并转述回复。每一轮传话都在消耗 Token、丢失技术约束，并把编排变成不可控的概率猜测。

**Pi<sup>n</sup> 将工作流从对话中彻底“编译”出来。** 当一个功能可以自然拆分为例如数据库迁移、后端接口、异步 Worker、前端界面与端到端测试等并行工作流时，把输入框切换至 **Compile** 模式即可。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-graph-zh-dark.webp">
    <img src="assets/macos/readme-graph-zh.webp" width="100%" alt="Compile 正在执行计费系统的 7 节点任务图。数据库迁移、Stripe 客户端和计费 API 已完成，React 仪表盘和用量计量 Worker 正在并行开发。虚线箭头表示安全审计可向用量计量节点反馈问题。">
  </picture>
  <br><sub>计费系统的 7 节点执行图：迁移、Stripe 客户端与计费 API 已完成，仪表盘和计量 Worker 正在并行开发。若套餐升级后页面配额与实际限额不一致，验收节点 <code>06</code> 可沿紫色 <strong>Feedback</strong> 边将计量问题发回 <code>05_usage_metering</code>。</sub>
</p>

```text
编程目标
  │
  ├── Direct（默认）──→ 单 Pi Agent（+ 默认插件）──→ 用户项目
  │
  └── Compile
        ├── 规划：Planner → 任务图 → Rust 编译器 → 批准（自动或手动）
        ├── 执行：输入就绪且有空闲执行槽时，Rust 运行时即可启动该节点
        │     ├── 共享节点 → 直接修改项目文件
        │     └── 独立节点 → 保存私有快照
        │           ├── 下游使用独立工作区 → 直接使用快照
        │           └── 下游共享源目录 → 先写回所需的上游成果
        ├── 所有可执行的节点都已结束 → 写回成功分支的剩余成果
        └── 全图完成并交付 → 可选的 Planner 复盘与后续迭代
```

1. **节点任务可独立理解** — 在共享工作区中，依赖边规定执行顺序，不传递对话。[默认 Planner](backend/resources/prompts/planner-shared.md) 会把关键决策和具体做法写进任务。负责集成或验收的节点还会拿到预期的端到端行为，知道各部分实现不一致时该以什么为准。[查看示例](docs/user-guide.md#what-a-node-receives)。
2. **No Supervisor in the Execution Loop（执行循环零主管）** — 没有居中传话、反复总结或消耗 Token 的“主管 LLM”。
3. **Deterministic（全链路确定性）** — 依赖解析、有界并发（2–40 并发）、按节点分配工作区（独立工作区使用 macOS Seatbelt / Linux `bubblewrap` 沙箱）、重试、失效重算与按需写回全部由确定性 Rust 状态机驱动。
4. **自主闭环与有界反馈** — **Auto Approve** 与 **任务后 Planner 复盘** 默认开启。交付后，Planner 可以直接回复或提出后续任务；复盘失败不影响已交付的结果。**Feedback** 默认关闭，开启后支持在执行图中添加反馈回路，让节点根据下游反馈优化。
5. **节点级恢复** — 独立工作区内，单个节点失败或暂停时，无依赖关系的分支继续执行。重试复用原会话和工作区。共享节点需要的上游成果按需写回，不必等待无关的独立分支。[恢复与重试 →](docs/user-guide.md#recover-without-starting-over)
6. **拒绝预定义“角色扮演”** — 每个节点都是全能力的通用 Pi Coding Agent，专业化完全源于任务目标与继承的代码状态。

### Direct 与 Compile 对比

| | Direct（默认） | Compile |
| --- | --- | --- |
| **最佳场景** | 日常编码、Bug 修复、强耦合线性改动 | 多条独立工作流并行（数据库 + API + 前端 + Worker + E2E） |
| **Coding Agent** | 单个增强版 Pi Agent（+ 默认插件） | 多节点执行图（DAG + 可选有界反馈） |
| **规划与审批** | 立即执行 | 编译执行图；默认开启自动批准与任务后 Planner 复盘 |
| **工作区策略** | 直接操作源项目 | 默认所有节点共享源工作区。开启「独立工作区」后，Planner 可为每个节点选择工作区。 |
| **调度引擎** | 顺序执行 | Rust 依赖感知、有界并发调度（2–40 并发） |

> **执行前注意：** 如需先审查任务图，请在**设置 → Compile** 中关闭 **Auto Approve**。即使关闭，Planner 仍能在审批前修改项目文件，拒绝任务图不会撤销这些改动。[安全与工作区隔离 →](docs/user-guide.md#before-you-approve)

---

## Ambient Hook (Experimental)

**让事件唤醒 Pi，而不是你。**

当一切都得从输入框开始，你就成了 Pi 的事件监听器。你得先注意到变化，想起它和什么有关，再把它写成一条指令。

Ambient Hook 让 Pi 这个 Coding Agent 也能像 **Ambient Agent** 一样工作：**在后台监听，由事件驱动。** 通过监听脚本接入你日常使用的工具，Pi 就能根据发生的变化，判断该做什么、值不值得打扰你。

- **有人请你审查一个 PR。** Pi 先读完 diff，指出哪处改动可能破坏现有行为、哪些边界情况还缺测试。
- **仓库里多了一个 Issue。** Pi 根据复现步骤写一个最小测试，验证当前版本能否复现问题。
- **客户发来一封报错邮件。** Pi 根据错误码找到相关 Issue，把邮件里新的复现线索带回正在排查问题的对话。
- **依赖库的更新日志页面新增了一条 `deprecated` 提示。** Pi 检查项目是否调用了这个 API。只有确实受影响时，才提醒你并标出调用位置。

无论在 Pi 内部还是外部，任何能监听到的事件，都可以触发 Pi 或脚本能完成的任何动作。一轮对话结束，可以触发外部脚本更新项目日志；日志的变化，又能成为另一个 Hook 的起点。

**监听和过滤零模型调用。** Pi<sup>n</sup> 后端托管监听进程，按事件 ID 去重。脚本可以在本地处理完整个事件，也可以将筛选后的消息路由到指定的 Direct 或 Compile 会话。

用 `/ambienthook <规则>` 描述**监听什么、触发条件和执行动作**，或在输入框的 **+ → Ambient Hook** 中指定目标会话。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-ambient-hook-zh-dark.webp">
    <img src="assets/macos/readme-ambient-hook-zh.webp" width="650" alt="新建 Ambient Hook 时选择「按描述决定」：用 oasdiff 在本地比对 OpenAPI 规范，兼容改动只记日志，不调用模型。遇到破坏性变更才新开 Compile，并行检查前端和 SDK，修复受影响的调用并运行契约测试。">
  </picture>
</p>

弹窗会启动独立的 Direct 会话编写 Hook。事件触发后，可以续接原对话、新开 Direct / Compile，或仅运行脚本。所有编写会话集中在侧栏的 **Ambient** 分组。

例如，在已登录 GitHub CLI（`gh`）的 GitHub 项目中输入：

> `/ambient hook` 每 5 分钟用 gh 检查一次这个仓库。每当有人邀请我审查新的 PR，就新开一个对话，列出最值得我看的改动和还缺的测试。不要在 GitHub 上发表评论。

Hook 卡片支持查看最近活动、修改规则、暂停与恢复。一次性 Hook 还可以在条件满足后自动结束，例如只追踪某次 CI 构建，失败时把日志送回原对话，通过则静默退出。[查看 Ambient Hook 使用指南 →](docs/user-guide.md#ambient-hooks)

---

## Radius：在手机上继续电脑里的对话

在电脑上发起 **Direct** 或 **Compile** 任务，离开书桌后，用手机打开同一条对话，查看执行结果、继续追问。任务仍在电脑上运行，两端都能看到新消息。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme-radius-zh-dark.webp">
    <img src="assets/readme-radius-zh.webp" width="680" alt="Radius 手机界面模拟图：从工作区选择 OAuth 对话，查看测试结果并继续追问。">
  </picture>
</p>

在电脑的 **设置 → 集成** 中登录 Radius，开启 **Radius 远程访问**。用手机打开生成的链接，登录同一账号即可。链接可以收藏，无需另装 Pi Roam。远程使用时，请保持电脑唤醒、Piⁿ 运行。

远程访问默认关闭。开启后，Piⁿ 每次启动都会自动重连，直到你手动关闭。**当前登录的 Radius 账号可以修改电脑上的文件并执行命令。** [查看设置与权限说明 →](docs/user-guide.md#radius-remote-access)

---

## 快速开始

### 1. 原生桌面端安装包（推荐 — macOS 与 Windows）

从 **[GitHub Releases](https://github.com/zhexusun10/pi-n/releases/latest)** 下载对应平台安装包，并使用 `SHA256SUMS.txt` 校验 SHA-256：

- **macOS（Apple Silicon）：** `Pi-n_<version>_aarch64.dmg`
- **macOS（Intel）：** `Pi-n_<version>_x64.dmg`
- **Windows（x64）：** `Pi-n_<version>_x64-setup.exe` *（当前用户 NSIS 安装程序）*

无需单独安装 Node.js、npm、Rust 或 Git——桌面端已内置编译好的 Rust 后端、锁定 Pi 运行时、内置插件与私有 Node.js `22.19.0`，若本机缺少可用 Git 将在首次启动自动下载并校验便携版 Git。

<details>
<summary>数据目录与签名应用内更新</summary>

- **数据存储：** 桌面端运行数据保存在系统应用数据目录（macOS 为 `~/Library/Application Support/io.github.zhexusun10.pi-n/data`，Windows 为 `%APPDATA%\io.github.zhexusun10.pi-n\data`），模型凭据共享 `~/.pi-n/pi-agent`。
- **应用内更新：** 在**设置 → 应用更新**中安装更新前，应用会校验更新包签名。macOS 原地替换并重启，Windows 启动 NSIS 安装程序。Windows 的 Authenticode 代码签名是独立的可选项。

</details>

### 2. 免编译 CLI / 浏览器发布包（macOS、Linux 与 Windows）

从 [GitHub Releases](https://github.com/zhexusun10/pi-n/releases/latest) 下载 `pi-n-macos-arm64.tar.gz`、`pi-n-macos-x64.tar.gz`、`pi-n-linux-x64.tar.gz` 或 `pi-n-windows-x64.zip`，校验 `SHA256SUMS.txt` 并解压后运行 `./start.sh`（macOS / Linux）或 `start.bat`（Windows）。打开 <http://127.0.0.1:1421>。需在 `PATH` 中提供 Node.js 22.19+ 和 Git（Windows 请安装含 Git Bash 的 Git for Windows）。Linux 上启动 Compile 还需要 `bubblewrap` 和非特权命名空间，即使所有节点共享工作区也一样。

### 3. 从源码运行或构建桌面端

```sh
git clone --recurse-submodules https://github.com/zhexusun10/pi-n.git
cd pi-n
npm run dev
```

`npm run dev` 会自动校验工具链、初始化 `pi/` 子模块、安装锁定依赖并编译 Rust 后端*（已有克隆仓库请先执行 `git submodule update --init --recursive`）*。

- **浏览器工作台：** 开发模式访问 <http://127.0.0.1:1420>；生产构建运行 `npm run build && npm start` 并访问 <http://127.0.0.1:1421>。
- **桌面端开发模式（Tauri v2）：** `npm run desktop:dev`
- **构建桌面端安装包：** `npm run desktop:build`。指定目标时需用 `--` 转交参数，例如 `npm run desktop:build -- --target macos-arm64`（在对应系统上选择 `macos-arm64`、`macos-x64` 或 `windows-x64`）。

### 在 T3 Code 中使用 Piⁿ（ACP）

**可选，默认关闭，不需要安装 T3 Code。** 在 **设置 → 集成** 开启「启用 ACP 接入」，点击「添加到 T3 Code」即可。只添加本机 Provider，不安装或启动 T3，也不覆盖已有配置。安装包还提供独立的 `pi-n-acp` 启动器，手动接入只填一个可执行文件路径，参数留空。默认使用 **Direct**。切换到 **Compile** 后，规划和复查期间都会流式显示 Planner 的回复、工具调用和结果，不展示节点和合并器的执行过程。客户端授权本轮执行后，Piⁿ 自动批准通过校验的任务图，调度节点并发布结果。两种模式都不需要保持工作台打开。[命令行启用、权限和验收 →](docs/t3-code.zh-CN.md)

### 60 秒开启第一个任务

1. **绑定项目与服务商** — 在侧栏 **Workspace → +** 选择可信项目目录。Direct 在发送消息前就可能加载项目扩展。在**设置**中完成服务商认证（OAuth 浏览器/设备码登录、API Key 或 `npm run pi`）并选择默认 `provider/model`。
2. **在 Direct 模式开工** — 直接发送任务，或用 `/goal` 写明验收条件。展开 **文件变更** 审查内联 Diff，在停靠终端复跑测试。
3. **按需切换 Compile 并行加速** — 将独立工作流编译为执行图，完成后直接在项目目录审查变更并提交。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/macos/readme-prompt-zh-dark.webp">
    <img src="assets/macos/readme-prompt-zh.webp" width="700" alt="Direct 中的 /goal 示例：同一会话的 10 个并发请求只刷新一次，两个会话各刷新一次。">
  </picture>
</p>

<details>
<summary>系统依赖与平台隔离说明</summary>

- **桌面端安装包：** 支持 macOS 12+（Apple Silicon 或 Intel）和 Windows x64。请登录模型服务商；若本机没有 Git，应用需联网下载。
- **源码构建：** 需 Node.js 22.19+、Git、npm、稳定版 Rust 及本机编译工具（macOS 需 Xcode Command Line Tools；Windows 需 MSVC Build Tools 和 Git Bash）。
- **[工作区隔离](docs/user-guide.md#choose-node-workspace-isolation)：** Compile 启动时不限制项目大小。需要独立工作区时，系统根据快照和工作区所在磁盘的可用空间调整并发数。空间不足时，满足条件的共享节点仍可启动。若执行暂停，释放空间后点击「继续」即可重新检查。macOS 使用 Seatbelt，Linux 使用 `bubblewrap` 和非特权 namespace，Windows 按目录隔离工作区，沿用当前用户的文件访问权限。
- **保持屏幕常亮：** macOS 和 Windows 客户端可在「设置 → 桌面 → 保持屏幕常亮」中开启，避免系统自动休眠导致 Agent 暂停。默认关闭。

</details>

---

## 文档与资源

| 文档 | 内容概览 |
| --- | --- |
| **[使用指南（User Guide）](docs/user-guide.md)** | 日常操作流程、斜杠指令、节点干预、工作区隔离与异常恢复 |
| **[基准实验](benchmark/README.md)** | Compile Planner 双向盲评、Ambient Hook 端到端验证与离线复算 |
| **[贡献指南](CONTRIBUTING.md)** | 开发环境搭建与按需验证测试套件 |
| **[安全政策](SECURITY.md)** | 安全边界与漏洞报告 |

## 参考文献

- Pan, M. Z., Yang, S., Arabzadeh, N., Chiang, W.-L., Stoica, I., & Zaharia, M. (2026). *HarnessTax: How Much Does Harness Matter for Coding Agents?* Arena.ai. <https://arena.ai/blog/coding-agents-harness-tax>
- Li, Y., Zhou, Y., Teng, Y. L., Yang, F., Deng, Y., Lyu, Z., Dong, X., Chen, F., & An, B. (2026). *Finding the Right Fit: Model-Harness Interactions across Agent Tasks*. arXiv:2610.00917v1. <https://arxiv.org/html/2610.00917v1>

## 许可证

Pi<sup>n</sup> 原创代码采用 [MIT 许可证](LICENSE)，版权所有 © 2026 Sun Zhe-xu。上游 `pi/` 子模块遵循其自身的 [MIT 许可证](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/LICENSE)；内置插件与第三方依赖遵循各自的许可证。
