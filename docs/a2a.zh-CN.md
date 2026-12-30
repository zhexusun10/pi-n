# Agent2Agent（A2A）接入指南

[English](a2a.md) · [协议规范](https://a2a-protocol.org/latest/specification/)

**A2A 默认关闭。** 在 **设置 → 集成** 打开「启用 A2A 接入」，或在源码目录运行 `npm run a2a -- --enable`。开关独立于 ACP，同时控制两个方向，不会自动启动服务或访问远端。「调用远端」可复制配置路径和示例，编辑文件后点刷新即可核对 Agent 列表。「接收任务」可复制令牌变量名、启动命令和默认 Agent Card 地址。

关闭开关或运行 `npm run a2a -- --disable` 会阻止新的远端调用和入站请求，保留 Agent 配置。已接收的任务可继续完成，原监听进程在重新启用前返回 HTTP 403。按 Ctrl+C 可彻底停止监听。

## 调用其他 Agent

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

按上方 JSON 示例创建 `~/.pi-n/pi-agent/a2a.json`，把 `url` 换为对方的 HTTPS 站点或完整 Agent Card 地址。公开服务可省略 `tokenEnv`；否则在启动 Piⁿ 的环境中设置对应变量，文件中只放变量名。只允许回环地址使用 HTTP，不接受跳转或跨源调用。配置至少一个有效 Agent 后，新会话才会注册 `a2a`。Code Mode 生效时该工具为 `deferred`，不会默认向模型声明或内联参数，可通过 `api("a2a")` 查询和 `await tools.a2a({ action: "list" })` 调用。非 Code Mode 下优先使用工具搜索，否则直接声明。新建 Direct、Planner 或图节点会话后可要求模型“用 a2a 工具把这段摘要交给 reviewer 审查”。只向可信服务发送允许外传的内容。

工具只返回精简的名片、任务列表、状态和回复正文，不附带原始协议消息或任务历史。与前台 Bash 一样，最多显示末尾 20 KiB 或 2,000 行，先达到哪个限制就按哪个截断。截断时，完整输出保存到 `pi-a2a-*.log`。Code Mode 返回 `output`、`truncated`，截断时另附 `full_output_path` 或 `full_output_error`。任务 ID、上下文 ID、状态和分页令牌作为独立字段返回。如果超过 1 KiB 的标识或令牌与正文合计超出预览限制，请从完整日志首行读取该字段。CLI 仍返回协议 JSON。

通过 ACP 使用 Direct 时，拒绝 `a2a` 工具调用会阻止本次获取远端名片或发送任务，但不会撤销模型推理或取消已提交的远端任务。ACP 的 Compile 模式按整轮授权，不逐次询问工具权限。

## 提供 Piⁿ 服务

先配置模型，在目标目录打开终端，设置随机环境变量 `PI_N_A2A_TOKEN`（至少 32 个字符），再运行面板中的命令。源码环境可用下面的示例（POSIX Shell）。安装包中执行其他子命令时，保留面板命令开头到 `a2a`（含）为止的部分，替换 `serve --cwd .` 即可。默认只监听 `127.0.0.1:8790`，Direct 直接使用已配置的工具，Ctrl+C 关闭。公开名片在服务启动时读取实际可用的工具名，包括扩展和 MCP 工具，不含隐藏或停用的工具。每轮 Direct 结束后更新；如需在下一轮前更新，请重启服务。远程使用需自备 HTTPS 反向代理，并用 `--public-url` 指定公开站点。

```sh
export PI_N_A2A_TOKEN="$(openssl rand -hex 32)"
npm run a2a -- serve --cwd /absolute/path/to/project --port 8790
```

**权限边界**：启动服务即允许令牌持有人使用工具，无需逐次授权。`--mode compile` 还会自动批准并执行通过校验的任务图，需要原生后端。应把令牌视作主机命令执行权限，工作目录不是沙箱。每个服务只面向一个受信任主体，令牌持有人共享任务和上下文。请用独立账号或隔离环境。

## 验证与续聊

**端到端验证**：在上述 JSON 中把 reviewer 的 URL 改为 `http://127.0.0.1:8790`，将客户端的 `REVIEWER_TOKEN` 设为服务端相同的密钥。另开终端运行 `npm run a2a -- send reviewer "你好" --stream`。长任务用 `--async`，再通过 `get`、`subscribe`、`cancel` 跟踪或取消。续聊用 `--context-id`，不要重用已完成的任务 ID。断开流不等于取消任务；若流提前结束，先用 `get` 查询状态，避免重复执行。

**Compile 写回失败**时，请查阅本地监听器日志，修复原因后沿用失败任务的 `contextId` 发送新消息。消息只能有一个文本段，内容为 `/retry-publication`。这会重试已保存的写回并恢复审查。其他上下文、多段消息或 Direct 会话都不会触发重试。复盘中断不影响已交付的结果。除上述 Compile 重试外，Direct 和 Compile 都原样传入文本，不添加前缀，不执行本地命令或展开模板、技能。多段文本用换行符连接。

**范围**：基于标准 1.0.1，协议头写 `1.0`。客户端支持 JSON-RPC 和 HTTP+JSON，服务端支持 JSON-RPC 与 SSE。仅处理文本，不支持文件、推送、gRPC 或 0.3。共用 Agent 目录的监听器可在不同项目目录并行执行。同一项目目录一次只允许一个 A2A 任务执行。默认忙时拒绝；启动时加 `--queue N`（0–128）可按先后顺序排队，等待中的任务也可以取消。队列只在当前监听器内生效，轮到执行时如果其他监听器仍占用该目录，任务会被拒绝。中间回复和任务图进度通过状态事件发送，最终产物只包含最后一条完整回复，不附带内部工具和节点的输出。

**重试与恢复**：首次发送就指定 `--message-id ID`（工具参数 `messageId`），重试同一请求时沿用该 ID，Piⁿ 返回原任务，不会重新执行。相同 ID 配不同文本或上下文会被拒绝。忙时被拒绝的任务要用新 ID 重新提交。监听器将任务、回执和上下文映射保存在 Agent 目录的 `a2a-state/`，按项目真实路径、模式和令牌隔离。变更这些值会使用独立历史。重启时未完成任务会标记失败，不自动重跑。Direct 会话和 Compile Run 分别保存在 `a2a-sessions/` 和 `a2a-compile/`。本地文件包含对话和结果，请妥善保管。

**订阅和超时**：模型可用 `a2a` 工具的 `subscribe` 操作订阅任务。在 `a2a.json` 的各 Agent 配置中可设置正整数毫秒数：`connectTimeoutMs`（发现及建立流，默认 30000）、`idleTimeoutMs`（响应分块之间，默认 300000）、`taskTimeoutMs`（总时限，默认 900000）。阻塞发送等待首个响应时受总时限约束。
