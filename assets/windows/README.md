# Piⁿ on Windows

[Back to Piⁿ](../../README.md) · [macOS](../macos/README.md) · [简体中文](README.zh-CN.md)

These screenshots use a sample project called `pulse-cloud`. The conversations, benchmarks and test results are illustrative.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-home-dark.webp">
    <img src="readme-home.webp" width="100%" alt="Home with two workspaces, pinned conversations, a branch and a diamond inside the Codex Pro weekly quota ring at the bottom of the sidebar.">
  </picture>
</p>

## Direct · Review a fix alongside its tests

Ten requests hit an expired token in the same session. How many times should it refresh? The test on the left checks for one refresh. The diff in `session.ts` shows how the requests share it.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-review-dark.webp">
    <img src="readme-review.webp" width="100%" alt="With the sidebar closed, a TypeScript test and three regression cases sit beside the OAuth refresh diff.">
  </picture>
</p>

## Compile · Follow parallel tasks

Three of seven billing tasks are complete. The dashboard and usage worker are running in parallel. The purple line shows how an end-to-end check can send a metering issue back to the worker.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-graph-dark.webp">
    <img src="readme-graph.webp" width="100%" alt="The billing plan on the left and a live execution graph with two running tasks and a feedback path on the right.">
  </picture>
</p>

## Choose how much detail to show

Collapse the cards. Thought and Code Mode each take one line, with a progress update in between. The regression table shows how often each session refreshes its token.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-direct-dark.webp">
    <img src="readme-direct.webp" width="100%" alt="Collapsed thought, progress update and Code Mode summary above a TypeScript concurrency test and three OAuth refresh cases.">
  </picture>
</p>

Expand the cards. Inspect the file edits and test command, then compare the benchmarks with the SQL and TypeScript changes on the right.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-minimal-dark.webp">
    <img src="readme-minimal.webp" width="100%" alt="Expanded tool cards and benchmarks for /v1/events alongside the SQL index and TypeScript cache diffs.">
  </picture>
</p>

## Slash commands and terminal

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-terminal-dark.webp">
    <img src="readme-terminal.webp" width="100%" alt="The composer shows an extension command and a workspace skill matching deploy above a docked PowerShell terminal with git status and Vitest output.">
  </picture>
</p>

## Start from Home

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-prompt-dark.webp">
    <img src="readme-prompt.webp" width="700" alt="A /goal prompt specifies two OAuth regression tests in Direct mode with Fast enabled.">
  </picture>
</p>

### Branches and sections

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-branches-dark.webp">
    <img src="readme-branches.webp" width="520" alt="The Auth &amp; sessions section shows a Direct conversation and its numbered branch. The menu highlights Switch to Compile below Create branch.">
  </picture>
</p>

### Live Codex and Claude Plan Quotas

Hover or tap a ring at the bottom of the sidebar to see your remaining five-hour and weekly quotas and when each resets.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-codex-usage-dark.webp">
    <img src="readme-codex-usage.webp" width="380" alt="The Claude ring sits beside the hovered Codex ring. The Codex card shows 62% of the five-hour quota and 80% of the weekly quota left, with reset times for both.">
  </picture>
</p>

### Ambient Hook

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-ambient-hook-dark.webp">
    <img src="readme-ambient-hook.webp" width="650" alt="A local OpenAPI check starts a new Compile only for breaking changes.">
  </picture>
</p>

### Plugins and interface settings

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-voice-recording-dark.webp">
    <img src="readme-voice-recording.webp" width="700" alt="A live audio meter appears above the composer while “Duplicate orders” is selected in the draft.">
  </picture>
  <br>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-voice-transcript-dark.webp">
    <img src="readme-voice-transcript.webp" width="700" alt="The transcript replaces the selected text and preserves the request for a payment regression test.">
  </picture>
  <br><sub>Here Pi Voice updates a live meter above the composer, then uses Pi’s editor API to replace the selection. The rest of the draft stays intact.</sub>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-plugins-dark.webp">
    <img src="readme-plugins.webp" width="620" alt="Five default plugins and the optional global pi-n-fast extension.">
  </picture>
</p>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-harness-dark.webp">
    <img src="readme-harness.webp" width="650" alt="Harness settings with Code Mode set to Auto, Code Mode only enabled for OpenAI models, and the project’s MCP servers listed below.">
  </picture>
</p>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-composer-dark.webp">
    <img src="readme-composer.webp" width="650" alt="Compile mode turned off with attachment, terminal and Ambient Hook buttons enabled.">
  </picture>
</p>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="readme-appearance-dark.webp">
    <img src="readme-appearance.webp" width="650" alt="Desktop settings showing Blue, Neutral and Custom accent colors, Grid, Pixel field and Custom backgrounds, and the Hide Home text switch.">
  </picture>
</p>
