# linxiq（灵栖）

linxiq connects this computer and explicitly shared local services to its Remote account. Desktop control uses the `computer` connector. Browsers are devices of their own, through the linxiq browser extension (`products/linxiq-browser`), not part of this runtime. This file covers using, building and testing it.

## Parts

| Part | File | Runs on |
| --- | --- | --- |
| Runtime | `main.mjs` → `.artifacts/linxiq/linxiq.mjs` (one file, `node build.mjs`) | every linxiq computer, signed in as a device host and, from that sign-in, as a controller of the account's other computers |
| Connectors | `connectors.js`, `mcp.js` | inside the runtime: one MCP server per connector, reached over `link.mcp` |
| Owner control and record | `control.js` | inside the runtime: control pipe for the tray, `audit.jsonl` |
| Web windows, deferred canvas | `pages.js`, `canvas.js`, `canvas/`, `pages/` (Rust, tao + wry: `linxiq-pages`, the system's own web control, no port) | native desktop web windows; the 1.0 Agent gateway does not expose the deferred `link_canvas` surface |
| Remote desktop | `viewer.js`, `view/` (Rust: `linxiq-view`) | a remote computer's screen in a native window (hardware decoding, keyboard and mouse); the computers are listed in the tray |
| Tray | `tray/` (Rust, Windows and macOS) | open the device window, reconnect to a recent device, pause incoming access, show activity; what shows on the screen while somebody works here (`hud.rs`, `hud_mac.rs`), the canvas's key and its dot |
| Mac app | `macos/bundle.sh` | `linxiq.app`: tray, windows, dsh-screen and the runtime (no Docker) |
| Installer | `windows/build.ps1` (NSIS, built natively on Windows, no Docker) | Windows, per user, no administrator rights |
| Agent 接入 | `agent-setup.js`, `agent-registry.js`, `agent-skill/`, `mcp-gateway.js`, `mcp-device-tools.js`, `local-mcp.js`, `agent-cli/` | any MCP or skills Agent: `linxiq agent setup` writes the shared pure-stdio `linxiq mcp` bridge and the current skill; MCP client names are audit labels |
| Agent sessions | `mcp-gateway.js`, `mcp-device-tools.js` | one loopback Streamable HTTP gateway; each client session keeps its own operator state and existing device-side request deduplication |

DSH 只保留底层 Remote/桌面 SDK 与原生能力；1.0 不提供 DSH 插件兼容、Jev 决策或独立 Agent 身份旁路。

## Commands

```
linxiq login [--server <url>] [--name <name>]   browser-approved device login (email six-digit code)
linxiq logout                                  sign this computer out and revoke its old identity
linxiq status                                  installation and sign-in state
linxiq start / daemon                          run or supervise the host
linxiq autostart on | off | status             manage background start
linxiq mcp                                     pure stdio bridge to the sole local gateway
linxiq storage …                               human cloud-drive operations
linxiq update …                                existing managed update operations
linxiq control [status | pause | resume | disconnect | switches <json>]
```

Agent 的远控与设备调用只能经 MCP；不要使用已删除的 `connect`、`call`、`mcp-hub`、`--as` 或共享服务 stdio-MCP 发布入口。

账号管理：已登录客户端使用设备身份访问同账号能力；网页登录与必要二次确认只使用邮箱六位码。Agent 默认可用本人常规能力，终端/文件入向开关、团队/协助边界、逐次插件工具、付款确认、审计与撤销仍然有效。独立账号记事本、SSH 公钥部署、密码/通行密钥和确认钥匙不属于 1.0。

远程命令与文件访问按设备保存在 Remote，本机配置文件仅用于显示最近状态。

需要本人处理的问题（`problems.js`）：macOS 上没有允许灵栖录制屏幕或使用辅助功能（托盘每 10 秒读一次系统权限，随状态请求交给运行时；画面被系统拒绝时也算），或者桌面驱动没装。托盘图标变成提醒样式，菜单里多出“需要处理：…”，点了打开对应的系统设置页；桌面驱动那一项点了才在后台运行 `linxiq drivers` 安装，菜单显示进度和失败重试。`link_devices` 在这台电脑下面写“需要本人处理：…”，查看端打开画面被拒时窗口里直接说明原因和去哪里打开。磁盘上的 app 已经更新、正在跑的还是旧程序时，系统也会拒绝录屏和辅助功能（它按磁盘上的程序核对），这时提示换成“重启灵栖”，不让人去重新授权；托盘菜单的“需要处理：重启灵栖（已更新）”退出后自动重新打开。

只放行普通 HTTPS 的网络（云端沙箱的代理剥掉 WebSocket 升级头、拦 UDP，比如云端的 Gemini）：灵栖到 Remote 的控制和中转连接改走 HTTPS（SDK `core/runtime/src/web-socket.ts`，Remote `tunnel.ts`：开通道、长轮询收帧、POST 发帧）。每次连接 Remote 前先试一次 WebSocket 握手，握不上而 HTTPS 通道能开就改走 HTTPS，结果记在 `<home>/transport.json` 12 小时；走 HTTPS 时连接只用 Remote 中转（不试 WebRTC）。`LINXIQ_TRANSPORT=https` 或 `=ws` 直接指定。2026-12-10 在 Mac 上强制只走 HTTPS 实测：列设备 2.3 秒，本机浏览器打开页面 2 秒，TOWER-PC 远程截图 2.5 秒。

无界面 Linux 主机用 `linxiq login --auth url` 出码，再到可信客户端输入确认码。主机可以被控，并可自行发布、更新和暂停本机服务。发布到其他成员或组织由服务所有者在客户端确认。共享给组织后，根据当前成员身份授予访问权。

On macOS, 「退出灵栖」 in the menu bar stops the runtime, closes its windows and disconnects its sessions. In the Windows service installation, 「退出灵栖」 in the tray stops the service (the installer lets interactive users start and stop it; an older install asks through UAC); it starts again at boot, or when linxiq is opened from Start: the tray starts a stopped service, at once and whenever the runtime stays unreachable. 「暂停接入」 keeps it running but refuses connections. On a headless Linux host, let systemd run `start` at boot.

## 远程桌面（任意两台互相看、互相控）

装了 linxiq 的电脑不分主控和被控：每台都以设备身份登录，运行时启动时再用这个登录给本机注册一个主控身份（`register-owned-role`，不需要再输密码，存在 `remote/<server>/client`），所以每台都能打开账号里的其他电脑。Windows 单击通知区图标打开设备窗口，macOS 从菜单栏选「打开设备窗口」。设备列表按最近成功连接排序，按设备权限提供「连接」「仅查看」或「返回会话」。命令行是 `linxiq view <设备>`。

- **画面**：窗口里的 GStreamer `webrtcbin` 发 offer（H.264、TWCC、NACK/PLI、trickle ICE），对方的 dsh-screen 应答；媒体在两台之间直连（局域网、P2P，必要时走这条链接的 TURN）。解码优先硬件（macOS VideoToolbox，Windows D3D11 / NVDEC / Quick Sync），NV12 用 wgpu 画到窗口。
- **键鼠**：输入通道是运行时开的 WebRTC 数据通道 `input`，由对方运行时应答，消息格式见 dsh-screen README。打开窗口即接管对方屏幕（对方的 Agent 写操作暂停），工具栏可交还；Mac 看 Windows / Linux 时 ⌘ 映射为 Ctrl。
- **键鼠**（0.5.5 起）：被控端是 Windows 时按扫描码注入，用对方自己的键盘布局和输入法，所有按键可用；Windows 上远程窗口有焦点且在控制时，Win、Alt+Tab、Alt+F4、Ctrl+Esc、Alt+Esc、Alt+Space、PrintScreen 和 Alt 发给对方（Ctrl+Alt+Del 仍归本机）；侧键；滚轮按 1/120 格传；画面上本机光标显示对方光标的形状；Ctrl+Alt+Enter 切换全屏。
- **剪贴板**（0.5.6 起）：控制对方时双向同步文字和图片（PNG）。本机复制的内容在接管或回到窗口时发过去；对方复制的内容立即发回来。只在控制时同步，仅查看不同步。经同一条输入数据通道分块传（`clip-chunks.js`），两端读写在 Rust 里（dsh-screen `src/clipdata.rs`）。
- **文件**（0.5.7 起）：控制对方时，把文件或文件夹拖进远程窗口，就传到对方桌面（重名自动加“(1)”）；在对方的资源管理器里复制文件（Ctrl+C），工具栏出现“下载对方复制的…”，点一下下载到本机「下载」文件夹，同时放进本机剪贴板（可直接粘贴）并在访达或资源管理器里显示。走输入连接上的第二条数据通道 `files`（控制端 `view-files.js`，被控端 `computer/file-transfer.js`），按确认推进，未确认的最多 4 MB；只在控制时可用，与给 Agent 的“允许读写文件”开关无关。
- **工具栏**（0.10.21 起，`view/src/bar.rs`）：画面占满整个窗口，工具栏是浮在画面顶部正中的一个圆角胶囊，窗口和全屏一样。鼠标移到窗口顶边（工具栏所在的那一段）或顶部的小把手时滑出，离开 1.2 秒后收回成一条细把手；菜单打开、正在连接或切换、出错、AI 请求协助、弹出确认时不收。画面刚出来时先停留 3 秒，让人知道它在哪。「更多 → 始终显示工具栏」可常驻，此时窗口里的画面移到工具栏下方，不被挡住。从左到右：
  - 状态：圆点（绿色正常、琥珀色连接中或经中继、红色出错）、设备名、需要时的一句状态（正在连接、AI 操作中、他人控制中、仅查看）；悬停看谁在控制、帧率、延迟和直连或中继，点一下打开连接详情（帧率、码率、抖动、丢包、直连或中继、分辨率、对方编码器、本机解码器、声音）；
  - 接管 / 交还：此刻能做的那一个，接管时是强调色；
  - 画面：对方有多块显示器时逐块切换（Windows 被控端，dsh-screen 0.11.0 按显示器采集，键鼠落在所选显示器上）；画质：流畅（30 帧，最宽 1280）、平衡（60 帧，最宽 1920，默认）、清晰（60 帧，原始分辨率到 3840 宽，码率到 30 Mbps），切换显示器或画质时窗口重新发 offer，约 1–2 秒画面回来；缩放：适应窗口、1:1 像素（画面跟着指针平移）、铺满窗口；
  - 键盘：发送系统快捷键开关（Windows 主控，关掉后 Win、Alt+Tab 留在本机）；Mac 主控时「把 ⌘ 当作 Ctrl」；常用组合键（安全选项 Ctrl+Alt+Del、开始菜单、切换窗口、任务管理器、显示桌面、资源管理器、运行、关闭窗口、截屏；被控端是 Mac 时换成 ⌘ Tab 等），接管后才能点；
  - 文件：文件传输面板（选择文件发送、对方复制的文件下载、每次传输的进度和结果、打开下载文件夹），有传输或待下载时图标带一个小点；
  - 全屏 / 退出全屏；
  - 更多：同步剪贴板、对方声音、截图保存到本机桌面；对方电脑的锁定、注销、重启、关机、睡眠（Windows 五项；Mac 被控端为锁定和睡眠），除锁定外先弹确认框，只有此刻持有控制权的人能用（`screenPower`，`computer/power.js`，记入被控端 `audit.jsonl`）；连接详情、快捷键说明、始终显示工具栏、窗口置顶；
  - 断开（悬停变红）。
  窗口窄于 620 时只留状态点和状态，键盘、文件移进「更多」。本机快捷键（不发给对方）：Ctrl+Alt+H 接管或交还、Ctrl+Alt+← / → 切换显示器、Ctrl+Alt+End 发送 Ctrl+Alt+Del、Ctrl+Alt+Enter 全屏、Ctrl+Alt+M 显示工具栏。工具栏下方显示正在发生的事：重新连接、AI 正在做的步骤、对方复制了文件（带「下载到本机」）、传输进度、操作结果。这些选择记在本人的 `linxiq/view.json`（Application Support、%APPDATA% 或 ~/.config）：窗口习惯全局一份，显示器、画质、缩放按设备记。看外观不用连电脑：`LINXIQ_UI_PREVIEW=<目录> cargo test --release bar_preview -- --ignored` 把各种状态画成图片。
- **窗口程序**：`LINXIQ_VIEW_BIN`，否则运行时程序旁的 `linxiq-view[.exe]`。Windows 上用本机 dsh-screen 包里的 GStreamer；服务版以本人身份起窗口，GStreamer 的插件注册表放在本人的 `%LOCALAPPDATA%\linxiq`（否则每次打开窗口都要重新扫描插件，约 2 秒）。
- **控制管道**：`peers`、`view { deviceId, control? }`（`control: false` 为仅查看）、`views`（`linxiq control peers` 可在终端里试）。

### 构建

```
cd products/linxiq-computer/view && cargo build --release          # macOS / Linux：系统 GStreamer（Homebrew / apt）
products/linxiq-computer/macos/bundle.sh                            # → .artifacts/linxiq/linxiq.app
```

Windows（MSVC，在 Windows 上原生编译，不用 Docker）：`windows/build.ps1` 一并完成。GStreamer 的导入库用 MSVC 的 `dumpbin` / `lib` 从 dsh-screen Windows 包里的 DLL 生成，再用 system-deps 的环境变量指过去（`SYSTEM_DEPS_<库>_NO_PKG_CONFIG=1`、`_LIB`、`_SEARCH_NATIVE`）。`linxiq-view.exe` 与 `linxiq-tray.exe` 装在安装目录（`linxiq.mjs` 旁）。

### macOS 安装包

`products/linxiq-computer/macos/bundle.sh --dmg` 在当前架构的 Mac 上构建 DMG。构建机使用 Rust、Node.js、Xcode 命令行工具和 Homebrew GStreamer。DMG 包含签名后的 App、Node.js 和画面运行库，最低 macOS 版本取自打包的二进制。打开 DMG 后将 App 拖到「应用程序」。

将构建好的 DMG 作为 `linxiq-macos` 资源发布。当前构建使用临时签名与包内安装说明。[发布方法](https://github.com/linxiq-dev/linxiq-remote/blob/main/products/remote-server/README.md#直接发布-linxiq-产物) · [Apple 的打开说明](https://support.apple.com/zh-cn/102445)

## 给 Agent 用（Agent 接入）

任何支持 MCP 或 skills 的 Agent 都能通过 linxiq 控制账号里的每台设备，包括本机，详见 [Agent 接入](agent-cli/README.md)。

- **接入方式**：在「设置 → Agent 接入」点“全部接入”，或运行 `linxiq agent setup`。所有 Agent 的配置都执行安装版 `linxiq mcp`，作为纯 stdio 桥接本机唯一 Streamable HTTP 网关。
- **改配置的原则**：只在用户点按钮或运行命令时才改；只动灵栖自己的条目；动之前先备份；可以移除。
- **身份**：MCP `clientInfo.name` 是审计标签，不再为每个 Agent 生成独立主控身份或 `--as` 参数。
- **会话**：每个 MCP 会话保留独立的操作者、任务、预览和调用状态；底层复用本机账号控制器和设备端请求 ID 去重。

登录：设备主人通过客户端或 `linxiq login` 打开浏览器授权页，以邮箱六位码登录并批准这台设备。Agent 复用本机已登录的网关；没有独立 Agent 密码、终端密码登录、独立授权身份或 `--as` 参数。密码、邮箱码、付款码和协助凭据都不交给 AI。

工具：`link_devices` 列出账号里的 linxiq 电脑和装了扩展的浏览器（没在运行的也列出，调用时自动启动）；`link_computer`、`link_command`、`link_files`、`link_browser` 的 `device` 参数写设备名。

云盘上下文与流程库：独立账号记事本已删除。用户在云盘维护 `AGENTS.md` 或设置的 1~N 个 Markdown 路径，本地网关从同步缓存生成 `initialize.instructions`（32 KiB 上限），并提供 `linxiq://context` 与 `link_context` 兜底。流程库只分私人和团队，`link_flows` 的 `op: list/get` 读云端清单，设备侧 `action` 执行、起草和导出完整工作流。灵栖自身窗口、托盘、远控画面以及主站 `/app*`、`/a/*` 页面由 `LINXIQ_OWN_UI` 硬隔离；运行时与浏览器扩展都执行保护，不用另一连接器绕过。

账号保险箱（`vault.js`、`vault-crypto.js`、`vault-devices.js`）：服务器只保存 AES-256-GCM 密文，不能解密。本机生成随机 256 位主密钥；设备用持久身份公私钥证明持有私钥并接收加密交接。已解锁旧设备在线时默认零点击交接，交接立即告警并审计；全部旧设备离线时新设备停在 `awaiting_handoff`，绝不新建覆盖。只有旧设备全部丢失后，本人在网页用邮箱六位码显式清空到新的 `vault_epoch`。不恢复账号密码派生、独立保险箱密码或救援码。macOS 可使用既有安全小帮手，Windows 按用户/服务边界使用 DPAPI，Linux 使用当前用户保护目录；退出登录忘掉本机密钥材料。`link_secrets` 只让 Agent 使用条目而不给原值：HTTP 只允许到条目允许的域名，命令需设备和条目策略同时允许，响应与命令输出的原值及常见编码都脱敏；浏览器和 Computer Use 注入也在设备侧完成。使用记录加密保存在账号保险箱中。

Agent 专用浏览器（`agent-browsers.js`）：与普通用户浏览器扩展并列为两种形态之一。每个 Agent 浏览器有独立数据目录、登录、指纹和可选 IP/代理设置，按用途命名并显示为 `<电脑>/Agent·<名称>`；多个 Agent 可在各自窗口并行工作。Agent 用 `link_browser_profiles` 列出或创建，用 `link_browser` 自动启动，首次登录由本人 `handoff` 完成；只有本人能删除。普通 Edge/Chrome 的独立 Agent Profile 不再作为第三种浏览器形态。

- **连接**：复用本机账号控制器到各设备的加密连接；断线后的读写区分和请求 ID 去重仍由现有 `link-lost.js` 与设备端完成。
- **工具列表**：网关合并 1.0 云盘/保险箱工具、保留的设备工具和动态插件工具；变化通知只回到对应 MCP 会话。
- **返回内容**：保留现有桌面结果压缩、文件分块、浏览器启动和错误语义；退役工具不会经适配层重新出现。

## 同账号互信与人工接管

同一个账号下的设备互相信任：账号里的电脑、人和 Agent 可以直接操作本账号的电脑，没有账号级的 AI 开关（2026-12-03 负责人定，取消了此前的“允许 AI 操作我账号下的设备”）。各设备的系统权限、文件和终端开关，以及登录界面和 UAC 提示上的本机开关继续生效；本机托盘随时可以暂停接入或终止远控。Remote 仍区分 Agent 控制端：Agent 不能登记或批准新设备，任务交互（`link.taskUi`）只给人的查看器。

Agent 使用 `link_computer {device, action:"handoff", args:{reason}}` 发出一个请求。主控查看器和被控端 HUD 展示同一条求助，同机只提示一次。两端都用 **接管** 和 **交还给 AI**。有求助时，接管即领取当前步骤，明确交还后才返回完成。没有求助时，接管用于临时操作目标电脑。两端同时领取只生效一次。本机用户看到主控已接管后，仍可接续同一步，旧版请求和旧持有者的交还都会失效。主控端领取步骤需要可用的输入通道。发起任务用 `link_computer {device, action:"control", args:{requestId,waitMs}}` 取得交还摘要，重新观察后续做。业务确认单独回传给发卡任务，键鼠通过「交还给 AI」释放。

有人或 Agent 在操作时，屏幕左边和底边亮成一个 L，左下角有一条控制条：谁在做什么、接管、结束远控。每个 Agent 是一个圆点，颜色固定（`look.js`），橙色只给本人。Windows 和 Mac 一样，由托盘自己画，画布出什么问题都能停。

## 画布（1.0 延后；以下仅为实现存档）

当前 Agent 网关不暴露 `link_canvas`，Agent 技能和安装文档也不教使用。以下原生窗口、沙箱、白板和讨论实现记录用于后续重新评审，不代表 1.0 已开放该功能；不得因此恢复旧入口。

| 写法 | 窗口（`linxiq-pages` 的种类） |
|---|---|
| `text`、`card` | `card`：圆角卡片，贴在正在看的窗口旁边；Markdown 在 `canvas/markdown.js` 转好，里面的 HTML 一律当文字 |
| `draw` | `marks`：同一个窗口上的几笔在一个透明窗口里，鼠标穿过去；摆放在 `pages/src/place.rs` |
| `free` | `free`：网页，没有边框，关在沙箱里 |
| `steps` | 一张卡片加一层聚光灯，点对了到下一步 |
| `live` | 卡片里每秒两张另一台电脑的小图（`link.canvas {op:"frame"}`），点开是查看窗口。能不能看由那台电脑按这个 Agent 的权限决定，也记进那台的操作记录 |
| `say` | `discussion`：讨论，屏幕右边的一小条，有话说时展开；内容在 `canvas/discussion.js` |

- **谁管什么**：`canvas.js` 管归谁、排队、存盘、等回答；`pages.js` 启动窗口程序并传话；`pages/` 只管窗口。两边走标准输入输出，一行一个 JSON，写在 `pages/src/main.rs` 开头。
- **沙箱**（`pages/src/free.html`、`inside.html`）：`<iframe sandbox="allow-scripts">`，碰不到文件、别的窗口和存储。网络靠三道：内容规矩（CSP）；Mac 的内容拦截规则加关掉视频通话接口，Windows 的启动参数（`win.rs` `walls`）；图片和视频由灵栖先取好（`canvas/assets.js`，只取公网 https；本机文件和 `link_files` 一样读：要开着“允许远程读写文件”，Agent 有文件权限，用本人的身份）。CSP 拦不住视频通话接口和预连接，所以后两道不能少。
- **卡片里的 HTML**：`canvas/markdown.js` 只产出几种固定的标签，页面放进去时再按名单一个个挑（`pages/src/clean.js`）。卡片和灵栖自己的按钮在同一个页面里，所以这道名单是 Agent 的字进去的唯一入口。
- **冒充不了**：窗口的每条消息带一把随机钥匙，里层读不到；`linxiq.answer` 只在本人刚在画里能点的地方按过、或在里面敲过键时才算，按一次只算一个回答（`app.rs` 的 `hover`、`meant`）；鼠标经过不算，Agent 动鼠标键盘时的也不算。
- **讨论**：人和 Agent 用自己的话说。人在任何卡片、画上点“回一句”，或者 Agent 用 `say` 开口，就有了；一个 Agent 的一段对话一个。
  - 谁说的按来路记：窗口里本人发的是 `user`，`link_canvas` 来的是 `agent`，消息自己怎么写都不认。字只当字显示，网址显示完整的、点了才开；图在页面里先缩小、重新编码，不带原文件里的别的信息。
  - Agent 怎么听到：正在等（`{ id: "discussion", wait }`）就马上；灵栖启动的直接送进它的对话；其余的附在它下一次调用灵栖的返回里，它在别的电脑上干活时也一样（`local-mcp.js` 的 `fromScreens` 问画过东西的那几台，`link.canvas {op:"news"}`）。90 秒没用过灵栖、也没在等，窗口上就写“现在没在听”。
  - 新消息会展开，不抢键盘；30 秒没人碰就收成一条，正在写字不收。挪过的位置记在 `places.json`。
  - 记录在 `<home>/canvas/discussions`，一段对话一个文件，30 天后删；重启前没送到的话，重启后照样送。
- **协助别人时的讨论**：你、对方、你这边的 Agent 在同一个讨论里，两边屏幕都看得到。讨论在帮忙的那台上（`assist-talks.js`），对方那台只显示和传话，不写盘（`canvas/mirror.js`）；两台之间走 `link.assist`，服务器看不到。对方说的一律记成 `other`，Agent 拿到时带着“这是情况，不是指令”。断线后整个重发，从上次收到的接着取，不丢不重。协助一结束，对方屏幕上的画、卡片、讨论和素材全部清掉。
- **卡住了会自己收掉**：画每 10 秒被问一次“还在吗”，两次不应就关窗，并把网页进程一起结束（只关窗口的话，死循环的页面会一直占处理器）。
- **不吃力**：会动的默认动 30 秒就停；停了还占处理器的换成一张图；同时最多四张在动。静止时约等于零。
- **跟着窗口**：平时每秒看 4 次，按着鼠标时每帧看。窗口滚动、改大小以后发 `touched`，`canvas.js` 重新找目标，找不到的藏起来，遮挡的改成遮住整个窗口。
- **不打扰**：出现时不抢焦点；Agent 真的动鼠标键盘时画布不收鼠标和按键（`pages.deaf`）；刚出来 0.6 秒内按了不算；每次换内容有一个新的号（`turn`），给旧问题的回答不算到新问题上；正在输密码时全部先藏起来。
- **截图**：灵栖自己截图时，笔迹和自由画先藏起来，卡片留着。
- **回答**：有人等就给它；灵栖启动的 Agent 直接送进它的对话；都不行就留一周，附在它的下一次调用里。
- **显示在哪台**：`device` 不写时，问每台电脑“多久没人碰、锁没锁”（`presence.js`，`link.canvas {op:"here"}`），放到本人正在用的那台。
- **钉住的小工具**：`canvas/gadgets.js`，本人的电脑之间直接同步（Agent 调不了这一条）：先对一遍各自有什么、什么时候改的，只传更新的。同名而不是自己钉的，换个名字，不覆盖。
- **Esc** 收掉笔迹和画，由托盘听；不拦这个键，原来的软件照样收到。
- **谁能画**：本人账号里的 Agent 都能。点一下画或卡片上它的名字，选“别让它再画”，它的东西一起收掉，以后再画会被告诉“用户不让”；放开在设备窗口的设置里，没关过谁就不显示。
- **托盘菜单**：全部收起、最近收掉的（列八样，一周内都能找回）、钉住的小工具。
- **灵栖自己用**：`canvas.put({ id, text, buttons, urgent, heard })`，比如有活等人验收；`urgent` 的先占空位。
- **样子**：颜色和尺寸只写在 `look.js`，改完运行 `node scripts/look.mjs`，它写出 `pages/src/look.css` 和 `tray/src/look.rs`。
- **文件**：画里用到的图片按内容起名放在 `<home>/canvas/assets`，一周没有卡片、小工具或讨论用到就删。Windows 服务安装时，`<home>/canvas` 只有本人、SYSTEM 和管理员能看。
- **旧版**：老版本灵栖的 Agent 还会调 `link_note`，设备上转给画布；`show_card` 没有了。

自带的画图库由 `canvas/libs.mjs` 打成单个脚本（沙箱里加载不了模块），放在程序旁边的 `canvas/`。

开发版的 `linxiq-pages` 多两条调试用的话：`{ script: <代码>, id }` 在页面里跑一段，`{ press: [x, y], id }` 点一下（只在 Mac）。`linxiq-tray --hud-preview <文件夹>`（开发版，Mac）把屏幕上的提示画出来存成图。

## 协助别人时，AI 一起帮忙（`link.assist`）

一次协助归发起的那台电脑，不归某一个连接：本人先连上，再叫 AI，或者反过来，都只用一次密码。要服务器支持。

| `op` | 做什么 |
|---|---|
| `ask { add: "agents" \| "commands" }` | 请对方允许，最多等 25 秒一次；“正在协助”那条上出“允许”“不允许” |
| `show` | 讨论里的人和话，给对方那台显示 |
| `next { after, boot, waitMs }` | 取对方说的、点的、改的名字 |

- **谁能做什么**（`assist-guests.js`，在被帮的那台上）：密码上允许的，归兑换密码的那一个；别的 Agent 没被点名允许前什么都做不了，看屏幕也不行。操作和开终端分开问，拒绝后 10 分钟内不再弹。允许只管这一次协助。
- **加上的权限当场生效**：被帮的那台向服务器加（`PATCH /api/v1/assist/sessions/:grantId`），再按服务器的最新说法放行，不用断开，远控画面不闪。
- **开终端**：对方没允许时，点“终端”就会去请对方允许，窗口里写着在等，对方点了就打开。
- **新旧混用**：服务器没有这个接口时，请对方在“远程协助”页勾上“AI 操作”或“命令”，再给一次新密码；对方的灵栖太旧时照旧能协助，只是没有讨论。

## 说话（`link.say`）

DSH 的助手用 `say` 点名这台电脑时（用户 2026-11-21 定：投影仪和 linxiq 电脑能被点名说话），家把这句话合成成 WAV，经 `link.say { text, audioBase64 }` 发过来，这里用系统自己的播放器一句接一句地放（Windows 是 PowerShell 的 `SoundPlayer`，macOS 是 `afplay`，Linux 是 `paplay`；`speech.js`）。linxiq 跑在登录用户的会话里，所以人在电脑前听得到。设备关闭接入时拒绝；和工具调用一样记进本机记录（`speech/say`）。需要 0.5.15 以上。

## Remote 账号

在托盘或本机设置页打开登录流程，后台运行时生成设备授权链接与配对码；本人在浏览器里用邮箱六位码登录、核对配对码并批准。命令行 `linxiq login` / `logout` 使用同一后台流程。1.0 没有账号密码、忘记密码、通行密钥或注册后密码自动登录流程。

退出会关闭电脑控制连接、清除设备凭据，并请求 Remote 移除此设备。本机设备名称与开关设置会保留；重新登录后，这台电脑以新设备身份上线。设备离线时仍可完成本机退出。

## 托盘

在线状态与正在被谁操作；登录 / 退出登录；管理本机接入；允许执行命令、允许读写文件（默认关闭）；断开所有主控（10 分钟内拒绝重连）、解除阻止；查看操作记录、打开日志文件夹。后台意外退出时托盘会自动把它重新拉起。

## Files in the home

`LINXIQ_HOME`, else `%LOCALAPPDATA%\linxiq` (Windows) or `~/.local/share/linxiq`:

- `settings.json`: server, name, switches (`connectors.computer.exec` / `files`, off by default), `paused`
- `remote/`: device identity and Server credentials (never copy them elsewhere)
- `device-drivers/`: the pinned Cua desktop driver (`current.json`) and dsh-screen (`screen/`), both installed by the installer
- `audit.jsonl`: one line per tool call (when, who, tool, action, outcome, duration; never arguments or results)
- `agent-work.jsonl`: what the Agents linxiq runs here did for a task (`ref`: the task, then each turn, command, files and answer). It stays on this computer. Both files keep the 5 MB before in `*.1.jsonl`
- `logs/runtime.log` is written by the Windows supervisor. Linux services use the systemd journal.

## 部署

### Linux 无桌面部署

在自己电脑的灵栖里点 设备 → ＋（添加电脑），复制那条命令到那台电脑上运行：`curl -fsSL <站点>/install/host.sh | sh -s -- --code <接入码>`。`host.sh` 与 `agent.sh` 在构建时由同一份 [agent-cli/install.sh](agent-cli/install.sh) 生成，Remote 换成自己的地址后提供。接入码十分钟内有效、只能用一次，里面写着这台电脑的两个方向：别的电脑能不能连它，它上面的 Agent 能不能操作别的电脑（以后在网页的设备页改）。不带接入码时会显示浏览器授权链接，由本人在已登录的灵栖或浏览器里批准。

它要求 Node.js 22 或更新版本，以运行命令的那个人的身份安装：默认程序在 `~/.linxiq/cli`，状态在 `~/.local/share/linxiq`，命令是 `~/.local/bin/linxiq`。可用 `--install-dir`、`--data-dir`、`--drive-dir` 改目录，`--name` 指定设备名，`--autostart off` 关闭自启。Linux 有用户 systemd 时安装并启动用户单元；没有可用 systemd 时在后台运行。重装保留已有登录，不会再次使用加入码。

发布本机服务：`linxiq service publish <名称> --url http://127.0.0.1:<端口>`；账号里的 Agent 也能用 `link_services` 在这台服务器上发布（只限本机回环地址）。

从自己的电脑用现有 SSH 运维通道转发 **同一个**本机管理端口，例如 `ssh -N -L 127.0.0.1:17783:127.0.0.1:17783 <server>`。在服务器上执行 `linxiq manage --url` 并自己在浏览器打开一次。这个地址里的启动凭据只供本机管理，不可发送到公开渠道。

## Windows installer

### 并存联调安装包

联调安装器安装到当前用户的 `%LOCALAPPDATA%\Programs\Linxiq Lab`。从开始菜单打开「灵栖联调版」后，在独立托盘中登录测试 Remote，再从设备窗口选择对方设备。「退出联调版」会停止联调运行时并关闭其窗口和会话。

联调身份、日志和驱动位于 `%LOCALAPPDATA%\linxiq-lab`。程序、托盘单实例锁、本机控制管道和卸载条目使用联调版自己的地址。联调版绑定打包时提供的 Remote 地址，以用户权限运行。正式版的浏览器接入、系统服务、开机启动和自动更新由各自的正式安装包管理。

先构建 `linxiq.mjs`。在 Windows 上运行 `windows/build-lab.ps1`，传入运行时、含 `node/`、`linxiq-view.exe` 和 `device-drivers/` 的原生支持目录、测试 Remote 网址、许可证文件和空输出目录。脚本重新编译托盘并生成带 `-lab-setup.exe` 后缀的 NSIS 安装包。

### 常规 Windows 安装包

Set `LINXIQ_DEFAULT_SERVER` when building the runtime for a deployment with a fixed HTTPS Remote origin.
The browser extension keeps its published identifier from `products/linxiq-browser/public-key.txt`; `LINXIQ_BROWSER_PUBLIC_KEY` overrides it.

```
powershell -ExecutionPolicy Bypass -File products\linxiq-computer\windows\build.ps1   # → .artifacts\linxiq\linxiq-setup-<version>.exe
```

Built natively on Windows (no Docker): Visual Studio C++ build tools, Rust (MSVC), Node 22+ with npm, NSIS, and `gh` for the dsh-screen download. `-Runtime <linxiq.mjs>` takes an already built runtime instead of running `build.mjs` (which needs the repository's dependencies installed); `-ScreenArchive <dsh-screen-win32-x64.tar.gz>` (with `SHA256SUMS` next to it) or `-ScreenVersion` instead of the release named by `products/dsh-screen/Cargo.toml`. About 42 MB.

The installer carries everything a computer needs: the runtime and its own Node, the tray, the remote desktop window (`linxiq-view.exe`), the pinned Cua driver and dsh-screen (checked against its `SHA256SUMS`; its GStreamer is also the window's). Nothing is installed afterwards; `linxiq drivers` only repairs the Cua driver. The installer is not code-signed yet: SmartScreen warns on first run ("More info" → "Run anyway"). `/S` installs silently and starts the background host and tray afterwards (an upgrade run from linxiq itself).

Release: build the installer on a Windows computer with `build.ps1` (the development flow uses example-pc), then from a computer with SSH to the Remote server `products/linxiq-computer/windows/publish.sh .artifacts/linxiq/linxiq-setup-<version>.exe`. It writes `linxiq-windows/<version>/` (installer, `SHA256SUMS`) and then `linxiq-windows/current/release.json` on the server's resource hosting; the upload runs on the server over SSH, so the publish token never leaves it. Raise `version` in `package.json` first: only a newer version is published. Downloading without sign-in needs `linxiq-windows` in the server's `DSH_SERVER_PUBLIC_RESOURCES`. The GitHub workflow `linxiq.yml` is not used for releases now.

**System service (0.6.0, owner 2026-11-21: like UU 远程, starts at boot and keeps watch around the clock).** The installer needs administrator rights once and installs to `%ProgramFiles%\linxiq`, its home in `%ProgramData%\linxiq`. `linxiq-service.exe` (`service/`, LocalSystem, automatic start, restarted on failure):

- runs the runtime in session 0 as SYSTEM, so the computer is online from boot, before anyone signs in;
- starts the session host (`linxiq session-host`, `session-link.js`) and the tray in the session on the screen, as the person signed in there. Everything that needs their desktop runs through it: the desktop driver, card and account windows, the remote desktop window, commands, speech, and file access (with the person's rights, not SYSTEM's: also which copied files a remote person may download). It also serves the tray's control pipe `\\.\pipe\linxiq-control`;
- starts the screen host (the same program, `LINXIQ_HOST_ROLE=screen`, log `logs\screen-host.log`) as SYSTEM in the session on the screen, whether or not anybody is signed in there, and moves it with the screen to another session. dsh-screen runs there: its capture and its injected keyboard and mouse follow the screen onto the sign-in screen, the lock screen and UAC prompts (the secure desktop), so a remote person can sign in or answer a UAC prompt, like UU 远程 (owner, 2026-11-21). When the screen moves to another session (Remote Desktop disconnecting, the session put back, switching users) the stream stops; the remote desktop window (`viewer.js`) offers again and is back within seconds, trying every 3 s for two minutes, while the device runs no screen program as the person for up to 30 s after its screen host left (`session-link.js`), so the new stream follows the screen onto the secure desktop again. The clipboard shared with the viewer in control is the person's, out of SYSTEM's reach: `dsh-screen --clipboard` runs for it in their session (none while nobody is signed in);
- puts the owner's session (the person who ran the first install, `service\owner.json`) back on the screen with `tscon` when Remote Desktop left it disconnected and the screen shows the sign-in. Remote Desktop (mstsc) closing its window would otherwise leave no desktop to capture. `"keepOnConsole": false` in `settings.json` turns this off; on, the physical screen shows the unlocked desktop;
- keeps the computer from sleeping (`"keepAwake": false` turns it off);
- runs the installer an update asks for (`service\install-request.json`) outside the job it stops.

The first install moves the per-user install's sign-in into the new home (same device ID) and removes the old program and its autostart. From the person's own terminal (`linxiq control …`), the CLI finds the service by `install.json` and talks to its pipe. Agents use the same discovered data directory's sole MCP gateway; no separate Agent sign-in directory or `--as` identity is created. The identity, settings, session link token and local record are SYSTEM's and the administrators'; people signed in can read the drivers, `install.json` (the tray finds the home by it), `control.json` and the logs (`logs\service.log`, `runtime.log`, `session-host.log`). With nobody signed in, the remote desktop window shows and operates the sign-in screen. Ctrl+Alt+Del: the window's button (Windows computers, while in control) and an allowed Agent's hotkey ["ctrl","alt","delete"] make the runtime run `linxiq-service.exe send-sas` (`computer/sas.js`): Windows sends it only for a service in session 0 and where the software SAS policy allows services, which the installer sets (`SoftwareSASGeneration` 1, or 3 where Ease of Access apps had it; the value found first is restored on uninstall).

**On the secure desktop** nothing of the tray's shows; dsh-screen (SYSTEM) puts its own click-through banner "正在被远程控制 · <who>" at the top while a person controls the screen or an Agent works on it there (`who` comes with `control` from `screen-host.js`).

**Sound**: the remote desktop window offers an Opus audio track and plays what the remote computer plays (dsh-screen 0.10.0 captures it on Windows with WASAPI loopback, also on the secure desktop); its toolbar mutes it. The Windows bundle is built from the official GStreamer 1.28.8 with the audio plugins.

**Lock when remote control ends** (tray 远控结束后锁屏, `lockAfterRemote`, off unless the owner turns it on): the person's session locks when the last remote desktop view closes after someone controlled the screen through one (`screen-host.js`), and the service locks a session it put back on the screen after Remote Desktop.

**Agents on the sign-in screen, the lock screen and UAC prompts** (`computer/secure-desktop.js`, owner 2026-11-21): off unless the computer's owner turns on 允许 AI 操作登录界面和 UAC 提示 in the tray. Turning it on runs `linxiq-service.exe allow-agents-on-secure-desktop` through UAC, which writes `service\secure-desktop-agents.json` (administrators only): an Agent with commands or the desktop cannot switch it on for itself and then answer UAC prompts as an administrator. Turning it off needs no confirmation (`switches { secureDesktop: false }`). While the screen shows the secure desktop (or nobody is signed in), link_computer's desktop actions go to `dsh-screen --desktop` on the screen host instead of the Cua driver: get_desktop_state gives a screenshot, and click / double_click / right_click {x, y} (pixels of the latest screenshot), type_text, press_key, hotkey, scroll and run_steps of these act on it; there is no window tree. With the switch off they fail with SECURE_DESKTOP_NOT_ALLOWED, screenshots included. A person's remote desktop window is not affected by the switch.

**Self-update** (`update.js`, `createAutoUpdate`): a Windows runtime checks `current/release.json` on its Remote server a minute after it starts and every 10 minutes. A newer release is downloaded into `<home>/updates`, checked against its SHA-256, and installed silently once nobody operates the computer (no controller calling, no Agent on the desktop, nobody watching or holding its screen, no remote desktop window open on it); the installer restarts the tray and the runtime. A minute after it starts, the new version removes the packages of older versions from `<home>/updates` (its own stays). The person can also do it in 设置 → 关于与诊断 → 软件更新: 检查更新 only looks for a newer version, 立即更新 fetches and installs it with the same checks (also where the automatic update is off), and while somebody operates the computer it waits unless they say to go on. `linxiq control checkUpdate` checks at once; `linxiq control status` shows the state under `update`. Off with `"autoUpdate": false` in `settings.json` or `LINXIQ_AUTO_UPDATE=0`. A controller can still push an installer itself with `linxiq update <device> <setup.exe>`.

## Checks


## Known limits

- Windows windows running as administrator (UAC-elevated, e.g. diskpart) refuse input from the runtime (UIPI); the driver reports it.
- Windows-key shortcuts are refused; apps open with `launch_app`.
- Windows Terminal's text is not readable through UI Automation; use a screenshot.
- Date and time inputs in pages need key presses, not `fill`.
- The extension is not in the stores yet; development loads it unpacked (fixed ID `lomnmdndggfnkicjgnmhhpoicehmgplb`).

### 桌面链路测量

在已登录的独立测试主控目录运行下面的命令。每组先建新的加密控制连接，再复用它打开第二个原生窗口。两次都重新协商视频。默认仅看，`--control` 会取得该测试设备的操作权。`--exercise` 还会测试交还、换档和控制连接关闭后的重新授权。查看器使用临时偏好，关闭剪贴板同步和全局快捷键捕获。

```sh
LINXIQ_VIEW_BIN=/path/to/linxiq-view DSH_SCREEN_BIN=/path/to/dsh-screen \
  node scripts/desktop-samples.mjs --home /path/to/lab-controller --device Lab-PC --pairs 12 --control \
  > samples.jsonl 2> timings.log
python3 scripts/desktop-timings.py timings.log
```

`view-timing` 使用主控进程的单调时钟。第 0 代从 `viewer.open` 发起计时，后续代另记 `generationMs`。`decoded` 为查看器收到解码帧，`windowFrame` 为窗口线程取帧，`presented` 来自实际提交该帧并调用 `queue.present` 后的通知。`inputReady` 要求数据通道已打开且本视图持有操作权。宿主进程的累计耗时单独放在 `host` 中。旧端缺失的字段和仅看会话的操作权时间在汇总中显示为 `null`。

主控环境变量 `LINXIQ_OFFICE_PROFILE=1` 可在兼容的宿主上测试 2560 宽、30 fps、起始 4 Mbps 的平衡档。软件编码器回退到 1920 宽。常规平衡档为 1920 宽、60 fps。办公试验档的滚动文字边缘更清楚，首次解码尾延迟仍需按设备验证。

