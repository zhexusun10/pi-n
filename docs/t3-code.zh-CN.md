# 在 T3 Code 中使用 Piⁿ

[English](t3-code.md) · [ACP 说明](https://t3.codes/docs/providers-acp)

## 接入

在运行 T3 服务的电脑上，进入 Piⁿ **设置 → Provider** 完成认证，再到**设置 → 模型 → 管理可见模型**确认目标模型未被隐藏。如果是第一次使用 T3，请先自行打开一次。进入 Piⁿ **设置 → 集成**，开启「启用 ACP 接入」，点击「添加到 T3 Code」，然后在 T3 的模型列表选择 **Piⁿ**。仅开启 ACP 不会读写 T3 设置，也不会安装或启动 T3。工作台不需要保持打开。

添加时只向本机 T3 的 `settings.json` 添加 `pi-n`。若其他 ID 已配置相同入口，会沿用原实例，不更改名称、颜色、环境变量或启用状态。遇到同名冲突、损坏的配置或文件链接时不会覆盖。关闭 ACP 不删除 T3 配置或对话。

## 源码与命令行

在新克隆的仓库中使用 Node.js 22.19+、npm 和 Git：

```sh
git submodule update --init --recursive
npm ci --ignore-scripts
npm run pi:setup
npm run --silent acp -- --enable
npm run --silent acp -- --add-to-t3
```

运行 `npm run --silent acp -- --disable` 关闭接入。运行 `npm run --silent t3:config` 只打印 Provider 配置。

## 手动接入

在 Piⁿ 的「手动接入」中复制当前安装路径，填到 T3 的 **Local ACP command → Executable**。安装包使用 `pi-n-acp` 启动器时，**Arguments 留空**。源码运行时若显示两项参数，请逐行点击 **Add argument** 填入，按 Tab 等待保存，不要加引号。已有实例报 **Not found** 可直接修改 **Runtime**，不必删除实例。新建时在 **Identity** 页填 `Piⁿ`、`pi-n` 和 `#2B66E5`。高级设置里的 JSON 仅用于合并配置文件，不要粘贴到 Executable。

`acpRegistry_local_acp` 是 T3 根据默认名称 `Local ACP` 生成的实例 ID。如果已有对话使用这个 ID，建议保留，在 **Settings → Providers** 中只修改显示名称和重点色。T3 v0.1.16 为本地 ACP 命令显示颜色徽标，不支持自定义图标。

## Direct：查看实时操作

在 T3 Code v0.1.16 的 **Settings → Chat → Tool calls in chat** 选择 **Show all**。执行时点击 **Working for …** 下方的 **Read …** 或 **Running rg** 等操作，就能展开之前的步骤，查看命令和结果。回复结束后，点击 **Worked for …** 回看。即使选了 **Show all**，T3 也会把连续操作折叠到一起。

Direct 在模型给出工具名称和 ID 时就显示该操作，执行开始时再补上文件路径或命令。模型可能先花一段时间处理请求，尚未调用工具；前 10 秒没有可见输出时，支持 ACP 通知的客户端会收到一次提示。

## Compile：与 Planner 对话

```sh
node scripts/cargo.mjs build --manifest-path backend/Cargo.toml --bin pi-n
```

在 T3 模型选择器中选择 **Piⁿ Mode → Compile**，不是 T3 的 Plan。源码环境先执行上面的构建命令，安装包已带运行时。**Supervised** 可在启动前拒绝整轮任务；可信项目选择 **Full Access** 后，只需与 Planner 对话。授权覆盖本轮的命令和文件修改，Piⁿ 会自动批准通过校验的非空任务图，执行节点、交付变更，再由 Planner 复查；不会修改工作台的审批偏好。节点默认共享源目录。如需允许 Planner 为节点选择独立工作区，请在 ACP 宿主环境设置 `PI_N_ISOLATED_WORKSPACES_ENABLED=true`。规划和复查期间，客户端会实时展示 Planner 的回复、工具调用状态和结果预览。读写任务图（`read_graph`、`edit_graph`）也按普通工具调用展示。重新打开对话只回放记录，不会重新执行工具。节点和合并器的执行过程、内部复查提示均不展示。停止会中断本轮，不回滚已写入的文件。继续在原线程发送即可沿用 Planner 上下文；请 Planner 修改任务图可重新调度，单纯提问不会自动重启已停止的节点。Direct 与 Compile 的上下文独立，重新打开时恢复最后选中的模式，即使切换后尚未发送消息。只有 Direct 支持分支。

客户端可看到任务图进度。用量汇总 Planner、节点和合并器的消耗。ACP v1 返回会话累计 Token，v2 返回本轮 Token；两者的费用都按会话累计，上下文窗口只看 Planner。整轮授权后，只有 Planner 能使用客户端传入的 MCP 服务，节点和合并器不会收到这些配置。

**写回失败时**，修复报错原因后，在同一 Compile 会话中单独发送 `/retry-publication`，用已保存的结果重试写回，再继续调度和复盘。普通消息不会触发写回。复盘中断不影响已交付的结果。如果发现遗漏，Planner 可以安排返工。

## 资源管理

**同一会话只允许一个连接写入。** 即使执行进程已经空闲或释放，会话仍归打开它的连接所有。换客户端续聊时，先在原客户端关闭会话（`session/close`）或断开连接。查看会话列表和配置选项不占用写入权。

启用不会启动服务。模型发现和历史回放不启动 Pi 执行进程或 MCP。默认最多同时执行 3 个 ACP 会话，所有名额都忙时请稍后重试。Direct 和 Compile 默认空闲 5 分钟后释放；选择「每轮结束后」更省内存，下次发送会重新加载。Compile 仅在同一会话内复用运行时。切换模式、变更信任或 MCP 配置会释放原进程。每轮仍需授权。保留连接时适配器本身仍占内存。设置页约每 5 秒刷新连接、执行进程和估算 RSS，RSS 不计 Compile 子进程、T3、模型服务和工具子进程。设置保存在 Piⁿ Agent 目录的 `acp.json`，不改变工作台的 Direct 或 Compile 配置。

## 能力与权限

同一个启动器自动协商 ACP v2 预览版或稳定版 v1，无需修改 T3 配置。v2 收到消息 ID 只表示消息已插入，`state_update` 变为 `idle` 才表示本轮结束。后续消息按顺序排队。`$/cancel_request` 可单独撤回排队消息及其同键重试；`session/cancel` 中断当前轮并撤回此前排队的消息。`session/close` 若中断了当前轮，会在返回前发送 `idle` 和取消原因。Direct 支持模型与推理等级、流式消息、图片、工具审批、中断、恢复、整段分支和 T3 的 MCP。默认复用 `~/.pi-n/pi-agent` 的认证与模型，v2 的 `auth/logout` 仅结束当前连接的访问，不退出共享的提供商账号。建议先选 **Supervised**。这不是沙箱；只连接可信客户端和 MCP 服务。默认不信任项目本地 Pi 配置，只有确认该实例下的所有项目都可信才追加 `--trust-project`。任务图可视化和需要 Pi 专用交互界面的配置请在工作台内使用；后台 Bash 与 Code Mode 任务在 ACP 下同样运行，并保持该轮打开直到任务结束。

[完整协议说明](t3-code.md#scope-and-permissions) · [验收命令与环境要求](t3-code.md#acceptance)
