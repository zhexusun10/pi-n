# Piⁿ 的 Windows 工作台

[返回项目首页](../../README.zh-CN.md) · [macOS](../macos/README.zh-CN.md) · [English](README.md)

以下截图使用示例项目 `pulse-cloud`。对话、压测数据和测试结果均为演示内容。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-home-zh-dark.webp">
    <img src="readme-home-zh.webp" width="100%" alt="首页侧栏列出两个工作区、置顶对话和分支，底部带菱形的 Codex Pro 额度环显示每周剩余额度。">
  </picture>
</p>

## Direct · 对照测试和代码改动

同一会话的 10 个请求同时遇到令牌过期，应该刷新几次？左侧的回归测试验证只刷新一次，右侧的 `session.ts` 展示如何按会话合并请求。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-review-zh-dark.webp">
    <img src="readme-review-zh.webp" width="100%" alt="收起侧栏后，左侧是 TypeScript 并发测试和三组回归用例，右侧是 OAuth 刷新逻辑的逐行差异。">
  </picture>
</p>

## Compile · 跟踪并行任务

计费系统的 7 个任务中，3 个已完成。仪表盘和用量计量正在并行开发。紫色虚线表示端到端测试发现计量问题时，可以把问题交回计量任务。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-graph-zh-dark.webp">
    <img src="readme-graph-zh.webp" width="100%" alt="左侧是计费需求和规划进度，右侧执行图显示依赖关系、两个运行中的任务和反馈路径。">
  </picture>
</p>

## 切换阅读方式

收起卡片后，思考和 Code Mode 操作各占一行，中间保留进度说明。下方的回归测试表列出了不同会话的令牌刷新次数。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-direct-zh-dark.webp">
    <img src="readme-direct-zh.webp" width="100%" alt="Direct 收起卡片后，思考、进度说明和 Code Mode 操作摘要下方显示 OAuth 刷新竞态的 TypeScript 并发测试和三组回归用例。">
  </picture>
</p>

展开卡片，查看文件操作和测试命令，对照右侧的文件变更，阅读接口优化前后的压测结果。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-minimal-zh-dark.webp">
    <img src="readme-minimal-zh.webp" width="100%" alt="展开卡片后，左侧显示工具调用和 /v1/events 的压测结果，右侧展示 SQL 索引和 TypeScript 缓存的代码差异。">
  </picture>
</p>

## 斜杠指令和终端

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-terminal-zh-dark.webp">
    <img src="readme-terminal-zh.webp" width="100%" alt="输入框同时显示匹配 deploy 的插件指令和工作区技能，下方停靠的 PowerShell 终端显示 git status 和 Vitest 的输出。">
  </picture>
</p>

## 从首页开始

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-prompt-zh-dark.webp">
    <img src="readme-prompt-zh.webp" width="700" alt="输入框中用 /goal 定义 OAuth 刷新的两条回归测试，已选择 Direct 并开启 Fast。">
  </picture>
</p>

### 对话分支与分区

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-branches-zh-dark.webp">
    <img src="readme-branches-zh.webp" width="500" alt="「登录与会话」分区中的 Direct 原对话与编号分支。右键菜单中，「创建分支」下方的「转到 Compile」已高亮。">
  </picture>
</p>

### Codex 和 Claude 的实时套餐额度

悬停或轻点侧栏底部的额度环，查看 5 小时和每周的剩余额度及重置时间。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-codex-usage-zh-dark.webp">
    <img src="readme-codex-usage-zh.webp" width="380" alt="侧栏底部并排显示 Claude 和 Codex 额度环。悬停在 Codex 上，卡片显示 5 小时额度剩余 62%、每周额度剩余 80% 及各自的重置时间。">
  </picture>
</p>

### Ambient Hook

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-ambient-hook-zh-dark.webp">
    <img src="readme-ambient-hook-zh.webp" width="650" alt="在本地检查 OpenAPI 变更，仅在出现破坏性改动时新开 Compile。">
  </picture>
</p>

### 插件与界面设置

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-voice-recording-zh-dark.webp">
    <img src="readme-voice-recording-zh.webp" width="700" alt="输入框上方显示插件的实时音量条，草稿中的“重复提交”已选中。">
  </picture>
  <br>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-voice-transcript-zh-dark.webp">
    <img src="readme-voice-transcript-zh.webp" width="700" alt="听写结果替换了选中的文字，原有的支付接口回归测试要求保留在草稿里。">
  </picture>
  <br><sub>以 Pi Voice 为例，插件在输入框上方实时更新音量，再通过 Pi 的编辑器接口替换选中文字。其余草稿保持不变。</sub>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-plugins-zh-dark.webp">
    <img src="readme-plugins-zh.webp" width="620" alt="五款默认插件和可选的全局 pi-n-fast。">
  </picture>
</p>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-harness-zh-dark.webp">
    <img src="readme-harness-zh.webp" width="650" alt="Harness 设置中 Code Mode 选为自动，已为 OpenAI 模型开启仅 Code Mode，下方列出当前项目的 MCP 服务。">
  </picture>
</p>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-composer-zh-dark.webp">
    <img src="readme-composer-zh.webp" width="650" alt="关闭 Compile 模式，保留附件、终端和 Ambient Hook 按钮。">
  </picture>
</p>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-appearance-zh-dark.webp">
    <img src="readme-appearance-zh.webp" width="650" alt="桌面设置中可选择蓝色、中性色或自定义重点色，切换格子、像素点阵或自定义首页背景，并开关「隐藏首页文字」。">
  </picture>
</p>
