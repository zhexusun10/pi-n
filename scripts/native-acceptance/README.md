# 10b 原生验收（给 10-final）

[English](README.en.md)

从仓库根执行，Node 24 x64，使用已锁定的依赖（含 esbuild、Playwright），不下载浏览器。

```sh
node scripts/native-acceptance/windows.mjs --dry-run
node --test scripts/native-acceptance.test.mjs
```

第一条省略参数也只输出计划和当前生成的 media type，不探测系统、不连端口。第二条用合成 HTTP、Tauri 事件、内存 SQLite 和临时文件验证探针，不启动桌面、浏览器、模型或 shell 会话。**两者都不是实机通过。**

在隔离 VM 的 `smoke` 步骤中，`native.performance` 记录进程启动到 WebView2 首次内容绘制的毫秒数（没有 Paint Timing 时为 null）、20 次只读 `backend_url` IPC 的 P50/P95，以及可见、隐藏后和后台空闲期末的进程工作集与累计 CPU 毫秒。用相同 PID 和 born 的两个后台样本之差计算空闲 CPU，采样间隔以 sampledAtMs 为准。工作集包含共享页，不等于独占内存。整个采样期间请等提示再恢复窗口。

## 为什么不能在开发机启动

- `src-tauri/tauri.conf.json` 固定 `io.github.zhexusun10.pi-n`；`src-tauri/src/lib.rs` 先注册 Windows single-instance，第二实例会显示旧窗口。改 exe 名、HOME、工作目录、端口或 WebView2 profile 不能隔离单实例和系统集成。
- `src-tauri/src/backend.rs` 取 Tauri app_data_dir，`sidecar.rs` 给子进程**重设** PI_N_DATA_DIR 为其 data 子目录。app_local_data_dir 也存壳状态。不再扫描安装目录中的 .pi-n。
- `crates/host/src/runtime_lock.rs` 与 `backend/src/startup.rs` 锁 runtime.lock（重定向时还保留父锁）。它们不是 profile 隔离，也不能防止先激活旧实例。故不提供本机启动、任意路径/端口、附着已有浏览器、安装/卸载或清理命令。

## 三份独立的一次性 Windows 快照

1. 仅在干净的 Hyper-V/VMware/VirtualBox Windows 11 x64 客体内操作。机器名 **PIN-VM-10B**、非域、全新三汉字本地用户（如 测试员）、普通权限、本地 C:、系统默认用户目录、单屏 150%。预置 WebView2 Evergreen、可正常运行本地脚本的 64 位 Windows PowerShell、Node 24、离线源码依赖。不要放宽执行策略。无登录账号/密钥、历史、旧安装/同标识应用、PowerShell profile、自动化代理、WebView2 策略或其它测试操作者。
2. 预置材料后**移除网络适配器**，禁止共享目录/盘、重定向、剪贴板、代理/端口转发、宿主互通与其它会话。确认没有 Piⁿ 进程、托盘、启动项、快捷方式、卸载登记、旧数据或目录联接。不得借用个人 VM。CIM、名称、UUID 只是防误用，不能证明以上外部条件；无法确认就停止。只从无代理环境变量及 `PI_N_*`、`WEBVIEW2_*`、`GIT_*`、NODE_OPTIONS、NODE_PATH 的独立终端操作。
3. 三份基线分别为 `fresh`（有 Git）、`upgrade`（有 Git，PATH 前面已有可信旧 Node、旧工具，另备旧正式包）、`no-git`（未装 Git、无 shim、无托管缓存）。只用预制镜像，**不改 PATH**。用绝对路径调用验收 Node，源码及工具放在测试根外。人工记下 `where.exe node`、`where.exe git`、版本/缺失和镜像编号；不能靠隐藏 Git 模拟无 Git。
4. 在客体本地新建空的 `C:\PiN-Lab`，只放已独立验证来源的正式 `Pi-n_<version>_x64-setup.exe`（upgrade 两份）及 UTF-8 无 BOM 的 `disposable.json`。从受信发布清单/独立签名验证的制品取安装包、已打包 GUI 和 runtime/pi-n.exe 的 SHA-256 小写值，不从待测安装自签自证。核对签名策略、包来源、版本与提交关系；缺正式包/可信哈希即阻断。脚本校验散列，不替代发布签名验证。只接受三段稳定版本，current 须等于仓库版本。VM 内用 `(Get-CimInstance Win32_ComputerSystemProduct).UUID` 和 `[guid]::NewGuid()` 分别取 uuid、每份全新 nonce。完成以上人工检查才能声明 isolated：

```json
{
  "plan": "upgrade",
  "isolated": true,
  "uuid": "<VM UUID>",
  "nonce": "<new UUID>",
  "current": { "version": "2.9.1", "setup": "<sha256>", "gui": "<sha256>", "backend": "<sha256>" },
  "old": { "version": "2.8.9", "setup": "<sha256>", "gui": "<sha256>", "backend": "<sha256>" }
}
```

版本仅示意；另两份改 plan 并省略 old。不要预建 `PiN Test [nonce]`，不要改动标记、检查点或包。其后**每个阶段单独确认**，不循环执行。下面以客体预置 Node 路径为例，按表格把 begin 换成指定阶段：

```powershell
& 'C:\Tools\Node24\node.exe' scripts/native-acceptance/windows.mjs --vm begin I-OWN-DISPOSABLE-PIN-10B
```

## 人工动作与可执行检查点（只在上述客体）

| 顺序 | 动作 → 执行阶段 | 通过条件 |
| --- | --- | --- |
| 所有 | `begin` → 人工用对应正式 NSIS 向导安装，upgrade **先装 old** | 仅用打印的全新 `Desktop [应用]`，当前用户，保留开始菜单、选择桌面快捷方式，取消“完成后运行”。若向导改了目标、已有文件/应用或要求强关，停止。 |
| 所有 | 首次打开前 `installed` | GUI/后端散列、stage 版本、私有 Node、engine、开始菜单、无既有 profile。人工看已安装应用版本、两处 .lnk 目标和图标；不要双击验证正在运行的应用。脚本仅在新安装目录独占创建一个非应用哨兵。 |
| fresh | `smoke`（唯一自动启动），等提示按 X 隐藏 → 等提示托盘显示 → 等提示托盘退出 | 不能最小化代替隐藏。全程同一窗口、一个托盘项、无裁切/模糊，退出后托盘消失。不要点批准、提交提示词或启动第二个窗口。见下方证据。 |
| upgrade / no-git | 仅在无进程时用开始菜单首次打开，选合成 `Unrelated [测试]` 项目；在设置打开登录自启。隐藏/恢复一次 → `live` | 核对唯一壳和其子后端、--autostart 路径、150% 对话框、项目名。upgrade 打开设置/模型列表及终端后正常退出再冷开，预热旧 WebView、运行时和设置缓存，记录实际缓存存在性与版本，不清缓存。no-git 应离线可打开、有下载失败/重试与手动安装指引，不联网安装；自启后再次核对。 |
| upgrade / no-git | 保持应用运行，在“已安装的应用”交互卸载，关闭应用提示选取消/否 → `cancelled` | 无取消机会则记失败，不确认强关。壳/后端 PID **及创建时间**、文件、快捷方式、自启不变。人工恢复同一窗口检查项目仍可用、原终端能回显，不能重开代替。 |
| upgrade | 托盘退出，确认树与监听已释放，人工运行 **current** 原位升级，保留数据、取消完成后运行 → `upgraded` | 版本和哈希已切换，未残留旧捆绑文件/进程，路径、快捷方式、项目哨兵不变。打开前不要移动数据。 |
| upgrade | 重启客体并以同一用户登录，等自启，不手动再开 → `restarted` | 仅一个新进程对，托盘隐藏启动可恢复。人工核对版本、旧设置/项目、热缓存兼容或安全重建、命令行/模块路径确实用新 runtime 和私有 Node 而非 PATH 旧工具。此项是 NSIS 更新后重启，**不证明**联网更新器、签名拒绝或自动重启链路；无独立离线受信更新环境则那些项标 BLOCKED。 |
| 所有 | 若已启用自启，用设置关闭并核对；正常退出，确认无进程，交互卸载正式包，保留数据 → `removed` | 进程、runtime/node、主程序、开始菜单/桌面链接、Run 项消失，PATH 哈希不变。人工核对卸载登记、系统其它快捷方式及无关进程不变；记录保留的用户数据目录，不清理。非应用哨兵、兄弟项目每个文件哈希和空目录必须都在。 |

每步核对预先准备的**其它合成**目录/文件清单和无关进程 PID、启动时间。自动清单范围为兄弟项目（含同名 runtime、node、空目录）和安装内无关文件，不扫描整机。每份快照独占，禁止修改非应用内容“修复”差异。另在独立快照人工验证错误目标保护：安装向导目标为只含合成 runtime/node 且无本应用标记的目录，应阻断，前后清单逐项相同；勿用真实目录。

## smoke 边界与证据

- 只给子进程设置新 HOME/TEMP、模型隔离、WebView2 user-data 和 `127.0.0.1` ephemeral CDP。真正数据根仍为客体新用户的 Tauri 路径。只读新目录 DevToolsActivePort，核对唯一 IPv4 loopback 监听、WebView2 命令行 profile、父 PID、侧车映像/端口与 IPC URL，随后 Playwright 直连该 WebSocket；不是搜索端口。策略覆盖、归属不明确、页面不是唯一 tauri.localhost、DPI 不符都阻断。
- 在实际主页面内存加载同版源码的独立 graphApi 客户端，保留真实 IPC/HTTP，不改页面的 fetch 或业务状态机。测的是**冷客户端首写**，不是包内 UI 首击；另人工核对包内 UI 启动、渲染和项目选择。仅向合成目录创建一个待批准草稿，不执行模型。预期 `operation_epoch → save_graph → operation_status → snapshot`，四个 200、不同请求 ID、同 instance。只模拟丢失已确认的写回复；回放是原 token 读回与同 Run 重投影，绝不重发写。禁止把 HTTP 成功当执行证据。
- 实际 desktopTerminal 在同项目创建 ConPTY、resize、输入、计算标记一次和自然退出一次。隐藏和恢复验证 document.hidden、原进程对、同端口与恢复后同实例同 Run 的命名读。退出验证 CDP 断连、PID/受控子进程及端口消失、runtime.lock 可独占只读打开；仅在此后只读新客体 SQLite，要求单 Run、仅 creation.rs 的 4 个入场事件（created=1）、同 token 已封存回执=1，无批准/开跑。人工另核对无残留终端宿主、SSE 隐藏关闭/恢复重订阅、实际句柄和 CPU；不由这些计数推定。
- 每阶段成功输出并独占保存 `<stage>.json`：stage/at/plan、标记及 PATH 摘要、链接、自启数、清单，smoke 另含 native.media/owners/webview/protocol（sequence、statuses、instance、run、tokenHash）/terminal/visibility/store/released。交接另附 `{revision, packageSha256, image, osBuild, webviewVersion, dpi, stage, manual:[{check,status,evidence}], result}`，状态用 PASS/FAIL/BLOCKED/UNKNOWN。只带脱敏计数、截图编号与必要故障点；不上传数据库、命令行、完整环境、原 token 或调试 URL。
- 失败/超时即 UNKNOWN 或 FAIL，记录最后阶段、退出码与首个错误；不重试、不强杀、不继续安装、不复用根。脚本不会替你退出应用；隔离未受损时可手动托盘退出，否则直接丢弃客体快照。没有证据不能报通过。

## macOS / Linux

复用上方离线用例、合成项目清单、同 media/epoch/token/回执/命名读与 SQLite 判据；仍需独立离线客体及新用户，不能指向现有服务。按平台分别记录原生证据，不运行 Windows VM 指令：

- macOS：两种架构各核对签名/公证、DMG 拖放、覆盖升级、WKWebView 数据与钥匙串隔离，Dock Reopen、关闭/恢复、登录项和 Cmd-Q；Unix PTY，非 WebView2/ConPTY。检查大小写、Unicode 归一、空格路径、Git/CLT shim 缺失。
- Linux：当前发布目标不含 Linux 桌面安装器；以独立后端 + 浏览器和 HTTP Unix PTY 验证，独立 HOME、XDG、PI_N_DATA_DIR、loopback、大小写/权限、符号链接拒绝与退出锁释放。若另验桌面移植，单列 WebKitGTK、Wayland/X11、托盘可用性；不冒充 Windows 单实例、NSIS 或 macOS 结果。
