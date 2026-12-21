# Piⁿ 的 Windows 工作台

[返回项目首页](../../README.zh-CN.md) · [macOS](../macos/README.zh-CN.md) · [English](README.md)

以下截图使用示例项目 `pulse-cloud`。对话、压测数据和测试结果均为演示内容。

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

工具卡片里可以看到修改的文件和运行的测试命令。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-direct-zh-dark.webp">
    <img src="readme-direct-zh.webp" width="100%" alt="Direct 对话中的工具卡片、并发测试和回归用例表，表格下方显示「复制」「分支」和「转到 Compile」操作。">
  </picture>
</p>

收起卡片后，可以一边读压测表，一边核对 SQL 索引和 TypeScript 缓存的改动。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-minimal-zh-dark.webp">
    <img src="readme-minimal-zh.webp" width="100%" alt="事件列表接口的优化前后数据与两处文件变更。">
  </picture>
</p>

## 斜杠指令和终端

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-terminal-zh-dark.webp">
    <img src="readme-terminal-zh.webp" width="100%" alt="用 /mod 筛选指令，底部停靠的 PowerShell 终端显示 git status 和 Vitest 输出。">
  </picture>
</p>

## 从首页开始

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-home-zh-dark.webp">
    <img src="readme-home-zh.webp" width="100%" alt="默认三色格子首页，侧栏中有两个工作区、置顶对话、分支和 Ambient 分组。">
  </picture>
</p>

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
    <img src="readme-composer-zh.webp" width="650" alt="隐藏 Compile 模式，保留附件、终端和 Ambient Hook 按钮。">
  </picture>
</p>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-appearance-zh-dark.webp">
    <img src="readme-appearance-zh.webp" width="650" alt="重点色和首页背景选项，当前选中蓝色和三色格子。">
  </picture>
</p>
