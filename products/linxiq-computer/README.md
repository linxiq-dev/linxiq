# linxiq（灵栖）

linxiq connects this computer and explicitly shared local services to its Remote account. Desktop control uses the `computer` connector. Browsers are devices of their own, through the linxiq browser extension (`products/linxiq-browser`), not part of this runtime. The design is in [`docs/device-connectors.md`](../../docs/device-connectors.md); this file covers using, building and testing it.

## Parts

| Part | File | Runs on |
| --- | --- | --- |
| Runtime | `main.mjs` → `.artifacts/linxiq/linxiq.mjs` (one file, `node build.mjs`) | every linxiq computer, signed in as a device host and, from that sign-in, as a controller of the account's other computers |
| Connectors | `connectors.js`, `mcp.js` | inside the runtime: one MCP server per connector, reached over `link.mcp` |
| Owner control and record | `control.js` | inside the runtime: control pipe for the tray, `audit.jsonl` |
| Cards | `cards.js`, `card/` (Rust + WebView2/WKWebView: `linxiq-card`, DivKit Web 33.11.0 in `core/shared/vendor/divkit`, shared with DSH's web conversation) | `show_card`: DivKit cards an Agent puts anywhere on this screen; the person's button goes back to it |
| Company window, notes, marks | `company/pages.js`, `notes.js`, `pages/` (Rust, tao + wry: `linxiq-pages`, the system's own web control, no port) | `link_note`: a short note (便签) beside the window the person looks at, with buttons or one line of input, and an arrow or circle at what it is about; the company's window. One process, started when there is something to show, gone a minute after the last window |
| AI companies | `company/` (`index.js` puts it together), `lines.js` | those that live on this computer, each in a program of its own (`service.js`, `program.mjs`); the way to all of the account's (`where.js`), changes kept while one is away (`outbox.js`), backup, recovery and moving (`backup.js`), the person's signature (`sign.js`) and keys (`keys.js`), notes where the person is (`reminders.js`), Agents here for hosted ones (`hosted.js`), what happens on this computer and may begin work (`events.js`). For people: [docs/ai-team.md](../../docs/ai-team.md). The contract: docs/ai-team/design.md in linxiq-remote |
| Desktop pet | `pet.js`, `pet/` (Rust: `linxiq-pet`; Windows a native layered window, `pet/src/native.rs` + `behavior.rs`; macOS a WKWebView with the page in `pet/page`) | 小糯米 on this screen, off until switched on in the tray; her character frames download on request (`pet/publish.sh`), not in the installers |
| Remote desktop | `viewer.js`, `view/` (Rust: `linxiq-view`) | a remote computer's screen in a native window (hardware decoding, keyboard and mouse); the computers are listed in the tray |
| Tray | `tray/` (Rust, Windows and macOS) | open the device window, reconnect to a recent device, pause incoming access, show activity; the desktop HUD on Windows |
| Mac app | `macos/bundle.sh` | `linxiq.app`: tray, windows, dsh-screen and the runtime (no Docker) |
| Installer | `windows/build.ps1` (NSIS, built natively on Windows, no Docker) | Windows, per user, no administrator rights |
| Agent 接入 | `agent-setup.js`, `agent-registry.js`, `agent-skill/`, `agent-jev.js`, `local-mcp.js`, `agent-cli/` | any MCP or skills Agent: `linxiq agent setup` writes its MCP server (`linxiq mcp --as <agent>`) and the linxiq skill; each Agent its own controller identity |
| Agent sessions | `mcp-hub.js`, `mcp/` (Rust: `linxiq-mcp`) | what an Agent runs for each of its windows: a program of a few MB that passes lines on to one `linxiq mcp-hub` process for all windows of that Agent; started by the first, ended a few minutes after the last |
| AI company: members | `company/employees.js` (Agents linxiq starts on a computer), `company/online.js` (those that wait by themselves), at the company's computer; `online.js`, `company-tool.js`, `company/agent.js` beside an Agent | `link_company`, `link_online`, `linxiq online`: a small program for each Agent's sign-in (`linxiq online --desk`) holds one request open to each company while somebody waits or works, about 110 MB, and ends a minute after. The contract is in linxiq-remote, `docs/ai-team/design.md` |

DSH controls linxiq computers through the device-tools plugin (`device_desktop`, `device_exec`, `device_files` forward to `link.mcp`). Intents, `find` and goals are decided in DSH, which observes and acts through the same computer connector.

## Commands

```
linxiq login [--auth url|password] [--server <url>] [--account <email>] [--name <name>]
linxiq logout                        sign this computer out of Remote
linxiq join --code-file <path>       register a new headless host with a one-time Remote join code
linxiq start                         run the background host
linxiq daemon                        supervise the host independently of the Windows tray
linxiq status                        sign-in, connectors, drivers
linxiq drivers                       install or repair the pinned desktop driver
linxiq control [status | pause | resume | disconnect | switches <json>]
linxiq view <device> [--view-only]   that computer's screen in a window (linxiq-view)
linxiq connect / devices / tools / call / screen / mcp          the controller side
linxiq files send <file> <device> <path there> | get <device> <file there> <path>   copy a file, checked by SHA-256
linxiq online [--as <agent>]         an Agent waits for work from its AI company; ends when a task arrives
linxiq company '<json>'              what the tool link_company does, from a terminal
linxiq service publish <name> --url http://127.0.0.1:<port>
linxiq service publish <name> --command "<command>" [--cwd <dir>]   an MCP server that speaks only stdio
linxiq service update <name> --url http://127.0.0.1:<port> [--key <service-key>]
linxiq service list | pause <name> | resume <name> | remove <name>
```

账号管理：登录了账号的 Mac 和 Windows 客户端凭自己的登录直接管理账号（设备、组织、邀请、分享、远程命令与文件、局域网服务），不需要密码或额外确认（`service-sharing.js`、`account-manage.js`）。要本人确认的事（安全策略里电脑执行的几项、Agent 修改账号记事本、Agent 请求部署 SSH 公钥）由电脑先拦下，推到账号上（`confirm.js`）：电脑弹通知并在浏览器里打开网页的「权限」页，本人登录后在网页上同意或拒绝；灵栖客户端本身不审批。确认钥匙（触控 ID、Windows Hello，“安全增强”）2026-12-13 起已删除。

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

- **接入方式**：在灵栖 设置 → Agent 接入 里点“全部接入”，或者运行 `linxiq agent setup`（没装客户端的电脑用官网的安装命令）。它会在各 Agent 的用户级配置里写一个 `linxiq` MCP 服务（`linxiq mcp --as <名称>`），并装上 linxiq skill。
- **改配置的原则**：只在用户点按钮或运行命令时才改；只动灵栖自己的条目；动之前先备份；可以移除。
- **身份**：每个 Agent 一个自己的主控身份。
- **每个窗口占多少**：Mac 和 Windows 上，Agent 的每个窗口只运行 `linxiq-mcp`（约 2 MB），同一个 Agent 的所有窗口共用一个后台进程。后台进程没了会自动接上新的，正在执行的调用会报错并提示先核对结果。`LINXIQ_MCP_HUB=0` 让每个窗口各用一个完整进程。Linux 没有这个程序，仍是每个窗口一个进程。
- **Jev 增强**：由本机决定开关（`linxiq jev`）。决策请求从这台电脑（Agent 的 `linxiq mcp` 进程）直接发往决策服务，不经过灵栖服务端。
- **Jev 的代理**：默认跟随系统代理（先看 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`，再看 Windows 的 Internet 设置或 macOS 的网络代理，不解析 PAC），也可以选不使用或指定 `http://主机:端口`：`linxiq jev proxy system | none | <地址>`，或在 设置 → Agent 接入 → Jev 增强 里选。决策服务在部分地区会拒绝请求（HTTP 451），这时需要走代理。

登录：本机 linxiq 已登录时，Agent 第一次调用就经控制管道（`agentSignIn`）免密取得自己的主控身份；否则用网页授权：Agent 第一次调用工具时，工具的回答里带一个链接和确认码（`/app/authorize?code=…`），用户在任意设备的浏览器里打开、登录、核对确认码后点“允许”，Agent 就登录了，不经过终端，也不用告诉 AI 密码。终端里同样可以运行 `linxiq connect --as <名称> [--auth url|password]`：`url` 打印链接和确认码，`password` 在终端里输入账号和密码；不写 `--auth` 时先借本机 linxiq 的登录，再用 `url`。命令行里的 `devices`、`tools`、`call`、`screen`、`status` 同样可以带 `--as <名称>`。

工具：`link_devices` 列出账号里的 linxiq 电脑和装了扩展的浏览器（没在运行的也列出，调用时自动启动）；`link_computer`、`link_command`、`link_files`、`link_browser` 的 `device` 参数写设备名。

账号记事本（`conventions.js`，原来的使用约定）：账号里每台灵栖电脑各存一份，经设备之间的端到端通道同步（服务端只转发密文），只要有一台在线 Agent 就能读到。内容是通用偏好、哪类任务去哪、服务器（地址、端口、用户名，不记密码和钥匙）、每台电脑和浏览器的用途；`link_devices` 会带上要点和每台电脑的配置（`system-info.js`），`link_conventions` 读全文或提议修改。本人在设备窗口的「账号记事本」页直接新增和删除；Agent 的提议推到账号上，本人在网页「权限」里同意后才生效。2026-12-13 以前用确认钥匙签过名的条目照原样同步，签名不再校验。做法库（`flows.js`，2026-12-13 起）照记事本的方式存和同步：本人同意进库的流程（在几个网站上固定的几步，带参数，由浏览器在本机自己回放，扩展 `src/flow.js`）和站点记忆（Agent 记下的网站注意事项，以及这个网站要真人档还是极速档）。Agent 用 `link_flows` 列出、运行、提议流程，记站点；提议推到账号上（确认类型 `flows.change`，网页上逐步列出它要做什么），本人同意后才进库；站点记忆不用确认。设备窗口的「做法库」页（`flows-window.js`、`view/src/flows.rs`）列出流程（每一步的中文说明）、站点记忆和待确认的提议；本人在这里删流程、删站点笔记，立即生效，提议照旧去网页「权限」里同意。灵栖自己的窗口（托盘、设备窗口、确认框、远程画面）和灵栖站点的 `/app` 页面不接受 Agent 的输入（`own-ui.js`，扩展 `src/protected.js`）。`/app` 页面由运行时和扩展各拦一遍：运行时在转给扩展前拒绝打开这些页面，并按扩展的回答记住每个会话标签页当前的地址，停在这些页面时先问一次现在在哪、仍在就拒绝；扩展收到的规则总带上灵栖自己的站点（没收到规则时也按这些拦），只放行这次调用里灵栖放进去的服务一次性链接（`allow`）。扩展每次构建在 `version_name` 里写代码的哈希，同版本号代码不同也会被替换并重新加载（2026-12-10 发现这台 Mac 上旧拦截没生效后补的）。

账号保险箱（`vault.js`、`vault-crypto.js`，2026-12-13 起，方案见 linxiq-remote docs/account-vault-2026-12-13.md）：账号里一块只有本人电脑打得开的存储，服务器只存密文。开通（设备窗口「保险箱」页，`vault-window.js`、`view/src/vault.rs`）时本机生成保险箱钥匙和救援码（只显示一次），用账号密码（Argon2id 再 HKDF，`vault-crypto.js`）和救援码各锁一份交给服务器；从此这个账号登录时发的是由密码算出的验证值，不再是密码原文（SDK 的 `vault-login.ts`、网页同一算法，测试里有同一个已知结果）。用密码登录的电脑自动开箱，其它电脑在「保险箱」页输一次密码或救援码。钥匙在本机的保管：Mac 用安全芯片封存（`linxiq-device-key seal/open`，磁盘被拷走也打不开），Windows 服务版的目录只留 SYSTEM 和管理员，Linux 是 linxiq 用户的文件；退出登录即忘掉。账号记事本和做法库作为两个条目放进保险箱，和本机的副本双向合并（带版本，冲突时重读再合并）；电脑之间的端到端同步照旧保留给旧版。网页或邮箱改了密码后，在已开箱的电脑上输一次新密码重新上锁。每台打开过保险箱的电脑登记一把自己的公钥（Mac 在安全芯片里）；有电脑被移除后，在任意一台开着的电脑上输一次密码换一把新钥匙（全部条目重新加密、出新救援码），新钥匙按公钥封给其余每台电脑，它们自己取走，被移除的那台拿不到。通行密钥开箱：「保险箱」页打开浏览器里的 `/app/vault-passkey`，通行密钥的 PRF 结果按网址 # 后面的一次性公钥加密，经服务器中转交回（服务器打不开），用来锁和开保险箱钥匙。秘密（`vault-secrets.js`）：本人在「保险箱」页加 API key、令牌、数据库密码，写明可以发给哪些网站、能不能放进命令；Agent 用 `link_secrets` 时由开着保险箱的那台电脑替它发 HTTPS 请求（`{{secret}}` 只能放在请求头或请求体里，只发给那几个网站，不跟随跳转）或带着环境变量执行命令，回给 Agent 的内容里秘密（连同 base64、URL 编码、十六进制写法）都遮掉；每个 Agent 第一次用某个秘密要本人在网页「权限」里同意（确认类型 `secret.use`），之后一直有效，可在页面上收回。导出（`vault-export.js`）：秘密、账号记事本、做法库存成 KDBX 4（Argon2id 64 MiB、AES-256）文件，以本人身份写进“下载”文件夹，写完先读回核对；导出和添加通行密钥要输账号密码（同机的 Agent 能模拟界面上的点击，但不知道密码）。新电脑交接：没打开的电脑请求，开着的电脑显示同样的六位数字，本人输账号密码或用通行密钥允许后，把钥匙封给它（它核对能打开现有条目才收下）。设备清单（`vault-devices.js`）：保险箱里存一份本人确认过的设备（设备 ID 和身份密钥），开着保险箱的电脑只让清单上的设备连进来（SDK 的 `usePeerPolicy`），新设备在「保险箱」页核对数字后确认；组织成员和远程协助不在此列。关闭保险箱：在开着的电脑上输账号密码，登录换回密码，服务器只留一份用保险箱钥匙做的关闭声明，别的电脑核对后才忘掉；对不上的，这台电脑登录时不发密码原文（SDK 的 `expectVaultFor`）。秘密的使用记录也放在保险箱里（最近 500 次）。Windows 上保险箱钥匙和本机的设备私钥用 DPAPI 封存（服务版是 SYSTEM 的，磁盘被拷走打不开；封存后先解开一次核对，不行就照旧放在只有 SYSTEM 和管理员能读的目录里），旧版放在文件里的会在下次取用时改封。Mac 的保险箱小帮手（`vault-guard.js`、`vault-guard-client.js`、`vault-guard-install.js`、入口 `vault-guard-main.mjs`，打包成 `Resources/linxiq-vault-guard.mjs`）：本人在「保险箱」页安装，macOS 自己的窗口要一次管理员密码；安装脚本以 root 把 linxiq.app 复制进小帮手自己的目录、在那里核对签名，再从这份拷贝取 Node 和小帮手文件，用 launchd 以 root 常驻，记下签名证书，以后只接受同一张证书签的新版本（每 10 分钟看一次）。它保管保险箱钥匙、做所有要用钥匙的事：自己经 TLS 连服务器（只向灵栖要每个请求的令牌和 DPoP 证明），按服务器说的设备号分开保管，秘密条目不出它的进程，只有“命令里可用”的秘密给出原文；灵栖原来保管的钥匙核对能打开条目后交给它，本机这份随即删掉。

Agent 专用浏览器（`agent-browsers.js`）：灵栖在每台电脑上为 Agent 保留的浏览器 profile，与用户自己的浏览器分开。每个有独立的数据目录和登录（比如另一个小红书账号），按用途命名，显示为 `<电脑>/Agent·<名称>`；可以同时开好几个，每个 Agent 在里面开自己的窗口。Edge 每次启动时用 `--load-extension` 带上扩展；官方 Chrome 不认这个参数，第一次启动时通过扩展页面自动装一次。Agent 用 `link_browser_profiles` 列出或新建，用 `link_browser` 时自动启动；第一次登录由用户来（`handoff`）。只有用户能删除（托盘「浏览器管理」或本机 `linxiq browsers agent remove <名称>`），删除会连同登录一起删掉。本机命令：`linxiq browsers agent [list | create <名称> [--brand edge|chrome] | open <名称> | remove <名称>]`。

- **连接**：每台设备一条端到端连接，进程活着就一直复用，单次调用约 0.2–0.3 秒（`linxiq call` 每次重新建连约 4 秒）。
- **工具列表**：上次的列表存在主控目录的 `mcp-catalog.json`，Agent 启动时立即拿到（约 0.1 秒），后台再刷新；没有缓存时最多等 5 秒先回答，列表变化时发 `tools/list_changed`。设备刚重启、一时没回应时沿用上次的描述，仍可调用。
- **取消**：Agent 发 `notifications/cancelled` 时本次调用立即结束，并转告设备，设备上的工具随之停止（命令行的命令被结束）。
- **返回内容**：桌面读取结果里与文字重复的界面树（`tree_markdown`）和旧格式窗口列表在这里去掉，设备端保留给 DSH 的决策服务用。
- **报错**：设备名写错时列出账号里的设备；重名时列出设备 ID。

## 放在这台电脑上的 AI 公司（`company/`）

公司的内容、备份怎么做、怎么恢复和搬家都在共享代码里（linxiq-remote `core/sdk/company`、`core/sdk/company-backup`，约定见那边 docs/ai-team/design.md 第 8 节）。这里给它灵栖的手段：

- `here.js`：这台电脑上的几家。每家一个 `home.js`，在不在这里、开不开、用哪把钥匙都听它的，公司的文件也只有它开；开着时由 `service.js` 的一个程序干活。这里管进出的：请求、信、谁是谁。
- `backup.js`：备份、恢复、搬家给人用的那一面，页面、命令行、本人的别的电脑用同一套函数；替别的电脑存密文备份（设备方法 `link.company`，只给本人的电脑，Agent 一律拒绝）。
- `keys.js`：公司钥匙，本机封存一份，保险箱里一份（条目 `company.<编号>`）。Agent 看不到：`link_secrets` 不列也不给。装了保险箱小帮手的 Mac 上，要取出来得本人输账号密码。
- `sign.js`：本人在这台电脑上的签名钥匙，恢复时登记它。
- `events.js`：外面的事开活。插件的事件走它自己的队列（`plugins/event-router.js` 的接收方 `company:<公司>`），公司收下了才算送到；服务掉线、恢复由 `services.js` 连着看两次后报，只报给本人自己的公司，够不着就随下一次检查再报；听说过掉线的那几家，才会听到恢复。插件的事件在公司不在时封成信存进 `outbox.js`。

`linxiq company status | backup | restore | move | cancel | confirm` 给排查和测试用。恢复、搬家、删旧的那份、改备份去处，要本人在网页「权限」里同意，因为同一台电脑上的 Agent 也能执行命令。

数据库用 Node 自带的 `node:sqlite`，打包时改成用到才加载，没有公司的电脑不受影响。

## 同账号互信与人工接管

同一个账号下的设备互相信任：账号里的电脑、人和 Agent 可以直接操作本账号的电脑，没有账号级的 AI 开关（2026-12-03 负责人定，取消了此前的“允许 AI 操作我账号下的设备”）。各设备的系统权限、文件和终端开关，以及登录界面和 UAC 提示上的本机开关继续生效；本机托盘随时可以暂停接入或终止远控。Remote 仍区分 Agent 控制端：Agent 不能登记或批准新设备，任务交互（`link.taskUi`）只给人的查看器。

Agent 使用 `link_computer {device, action:"handoff", args:{reason}}` 发出一个请求。主控查看器和被控端 HUD 展示同一条求助，同机只提示一次。两端都用 **接管** 和 **交还给 AI**。有求助时，接管即领取当前步骤，明确交还后才返回完成。没有求助时，接管用于临时操作目标电脑。两端同时领取只生效一次。本机用户看到主控已接管后，仍可接续同一步，旧版请求和旧持有者的交还都会失效。主控端领取步骤需要可用的输入通道。发起任务用 `link_computer {device, action:"control", args:{requestId,waitMs}}` 取得交还摘要，重新观察后续做。业务确认单独回传给发卡任务，键鼠通过「交还给 AI」释放。

Windows 的透明 HUD 将设备与操作者放在顶部、任务进度放在左下、求助或业务卡放在右下，本机控制位于底部。中央显示实际桌面。macOS 主控在查看器内应答；作为目标时由本机设备窗口和托盘菜单提供接手、暂用和交还。

## 便签和指点（`link_note`）

Agent 用一句话在屏幕上放一张便签，贴在人正在看的窗口旁边：活干完了、要人选一个、出了问题。最多三个按钮，或一行输入。便签归人：放它的 Agent 走了、灵栖重启了都还在，直到人回答或关掉；回答交给正在等的 Agent，没人等就留一周，等它回来。屏幕上最多五张，第六张等有空位再出来；同一个 `id` 只改原来那张。`point` 在屏幕上画箭头或圈，指给人看，鼠标能穿过去，几秒后消失，指着的窗口动了或被挡住了就马上消失；一开始就被别的窗口盖着的，不画，告诉 Agent 为什么。最多同时四个。参数见 `agent-skill/linxiq/reference/tools.md`。

- **窗口**：由 `linxiq-pages` 画（`pages/`），一个进程，三种窗口：公司、便签、指点。和灵栖之间走标准输入输出，一行一个 JSON，写在 `pages/src/main.rs` 开头；页面不开端口、不联网。`company/pages.js` 负责启动它，崩了带着原来的便签重新起来（十分钟里超过三次就不再起），最后一个窗口关掉一分钟后它自己退出。
- **放哪**：`pages/src/place.rs`。先放窗口旁边，没地方就压在窗口里挡得最少的一角，不盖住它指着的地方，也不盖住别的便签；多块屏幕、不同缩放都按那块屏幕算。
- **不打扰**：出现时不抢焦点；点按钮不动键盘焦点，只有带输入行的便签才接键盘。Mac 上每个桌面、全屏的软件上面都看得到。
- **只有人能按**：桌面工具碰不到它（`own-ui.js`）；Agent 真的动鼠标键盘时，便签不收鼠标和按键，按了也不算，那段时间里新出来的也一样（`pages.deaf`）。所以便签挂着不妨碍 Agent 干活。
- **不会误点、答错**：便签刚出来或刚换了内容的 0.6 秒里按了不算，那一下多半是点原来那里的；每次换内容有一个新的号（`turn`），回答带着它，给旧问题的回答不会算到新问题上。
- **截图**：灵栖自己截图时，箭头和圈先藏起来（Windows 上人看不出来，Mac 上会闪一下）；便签和卡片一样留在截图里。
- **全部关掉**：托盘菜单的「关掉全部便签」。
- **灵栖自己用**：`notes.put({ id, text, buttons, urgent, heard })`，比如有活等人验收；`urgent` 的先占空位。

开发版的 `linxiq-pages` 多两条调试用的话：`{ picture: <文件>, id }` 把自己的一个窗口存成图，`{ press: [x, y], id }` 往便签里点一下（只在 Mac，发布版没有）。

## 卡片（`show_card`）

Agent 可以在被控电脑屏幕的任意位置放一张 DivKit 卡片：通知、进度、请人确认或选择、填一小段表单。与 DSH 的 `show_card` 同名同参（`id`、`card`、`patch`、`close`），`target` 写 `"screen:<电脑>"`，另有：

- `placement`：`{ x, y }` 是屏幕上的点（0–1 的比例），`anchor` 是卡片的哪一点放在那里（`top-left` … `bottom-right`、`center`，默认右下角），`width` 为逻辑像素（200–1200，默认 380）；高度随内容。
- 按钮：`linxiq://card-action?name=<名>&<参数>=<值>` 或 `linxiq://reply?text=<话>`（#44 的语义），点下后交回给放卡片的 Agent；`wait`（秒，最多 600）等人点按钮或关闭。每个按钮带序号 `seq` 并在这台电脑上保留最近 20 个：`{ id, wait, after }` 返回 `after` 之后的第一个（不给 `after` 时从上次答过的之后），回复在路上丢了也能再取。
- `dismissAfter`：几秒后卡片自行消失（0–86400），从这次调用起算，再次调用会重新计时，给 0 改为一直留着；不给就留到 Agent 关闭或人点 ×。到时关闭时，`wait` 返回 `{ closed: true, closedBy: "timeout" }`。是否自动消失、多久消失由 Agent 决定。
- 图片：`image_url` 可以直接写 `https://` 地址（或 `data:`），由这台电脑的卡片窗口自己加载，不用先下载转存；网址只能用来显示图片，按钮仍然打不开网址。
- `from`：放卡片的是某个 DSH 的助手时写助手名，卡片显示「来自 <助手> · <主控名>」；主控名总会显示。
- DSH 的助手用同一个 `show_card`（`target: "screen:<电脑>"`）：家按 #44 校验后发过来，并在后台等按钮，按 #44 第 8.2 节以 `[card-action] {...}` 或那句话回到放卡片的对话（`plugins/linxiq-home/views/pages/computer-cards.js`，#44 第 10.1 节）。
- 卡片顶部写明来自哪个 Agent，人可以 × 关掉；和普通窗口一样出现在截图和远程画面里（Agent 和远程观看的人看到的与本机一致，只有 HUD 光圈和观看模式的遮罩不进截图）；观看模式下照样能点、能输入。
- 被控端先检查：不超过 256 KB；没有密码输入框；动作只有 `linxiq://card-action`、`linxiq://reply` 和 DivKit 自己的 `div-action://`，卡片打不开任何网址。卡片 id 归放它的 Agent。

每张卡片一个置顶窗口，由 `linxiq-card` 显示（Windows 上 WebView2，macOS 上 WKWebView），内置 DivKit Web；只有卡片里的 https 图片会联网。设备工具里是电脑连接器的 `show_card`；插件的 MCP 里就叫 `show_card`。

Windows HUD 将 WebView2 的 DirectComposition 视觉树挂到托盘的控制条窗口。客户端内置 `@masterdeepak15/jarvis-ui`。默认显示设备与远控状态、右上角会话摘要与底部控制。人工远控、Agent 对话和仅查看会话共用右上角面板，按主控设备归组。原生分层窗口绘制 56 逻辑像素宽的呼吸光晕。面板使用半透明背景，展示内容允许桌面鼠标穿透，可用按钮由独立的原生命中区处理。

本机输入由实际的控制权决定。远控独占键鼠时，实体鼠标操作 HUD，原生 HUD 指针独立移动。点击「接管」或连按三次 Esc 可取回桌面控制。远控释放键鼠后，本机直接操作电脑。仅查看和后台 Agent 操作期间，本机仍持有桌面键鼠。

在进行中的个人 Agent 会话或远控观看会话中，Agent 用 `component` 指定客户端注册的组件类型和数据。三种模板的版本均为 `1`。提示使用 `JAlert`（`jarvis.notice`，`state` 可选 `active/success/warning/error`），进度使用 `JProgress`（`jarvis.progress`，`variant` 可选 `bar/ticks`），确认使用 `JAlert` 和 `JButton`（`jarvis.confirm`）。提示与确认使用 `JHudFrameCard`，进度独立显示在左下，三者位于同一个 HUD 窗口内，并遵从 HUD 的录屏可见性设置。接收到该次更新的页面绘制回执后，调用返回 `shown: true`、`surface: "hud"` 和 `renderer: "jarvis-ui"`。

```json
{
  "target": "screen:TOWER-PC",
  "id": "asset-scan",
  "component": {
    "type": "jarvis.progress",
    "version": 1,
    "props": { "title": "正在整理素材", "detail": "已处理 4 项，共 10 项", "progress": 40 }
  }
}
```

同一发卡会话用相同 `id` 可原地更新组件。Agent 同时显示一张业务卡。任务进度可与系统求助并排显示，系统求助优先占用右下角。确认卡接受 `title` 和可选的 `detail`，本机点击「继续」会向发卡会话返回一次 `continue`，可用 `id`、`wait` 和 `after` 等待。释放观看会话、本机接管或发卡者断开后，卡片自动收起。

### 动态任务组件与工作台

`show_card.tree` 接收版本化的 `linxiq.task-ui` JSON 树。JarvisUI 提供边框、动效、图表和通用控件；Linxiq 定义可远程配置的属性、插槽、布局和权限。Windows HUD 与主控任务工作区共享同一个树渲染器。Windows HUD 中可直接点业务按钮和复选框；文本、单选和视频进入任务工作区。系统接管、交还和结束由原生控制区负责。

| 展示位置 | 适合的内容 |
| --- | --- |
| `panel` | 右侧提示、证据卡或短确认 |
| `progress` | 左侧简短进度与阶段状态 |
| `workbench` | 可滚动的多列指标、证据和复核表单，HUD 独立指针悬停在内容区时可以滚动 |

Agent 先用 `catalog:true` 查询目标设备支持的插槽和类型，再按需查询 `catalog:{"types":["JHeatmap","button"]}`。查询 `catalog:{"templates":["task-overview","file-review","batch-health"]}` 可取回可编辑树。模板依次提供指标与台账、文件对照与复核、批量任务进展与重试。填入当前任务的数据后，通过 `show_card.tree` 发布。同一张卡用 `treePatch` 加已有的 `revision` 按节点更新。用户选择由目标端回报，已填写的兼容字段在更新时保留。未提供 `workbench` 的旧端可以使用目录中可用的插槽与组件。

组件扩展时同时核对安装版本的类型声明、节点校验、默认桌面穿透、两个渲染位置和局部更新。Agent 可以用 `business.*` 在卡内复用声明式组合；新节点可以提供 `fallback`。DivKit 的部分节点可转译为相同的任务树。动态组件依照参数和事件工作，通过 `show_card` 接收业务名与字段值。

| 扩展对象 | 适配方式 |
| --- | --- |
| 指标、表格、热图、时间线和动效 | 接入上游组件的可序列化属性。图表内容由 Agent 填入实际结果，装饰动效与任务状态分别定义。 |
| 表单、审核、批准与重试 | 使用 Linxiq 的字段和动作协议。点击回传业务动作和字段快照，由发卡会话处理。 |
| 标签页、折叠区和翻页 | 适合由宿主管理局部展示状态。新增此类组件时核对滚动、遮挡与可见按钮的原生命中区。 |
| 文件导航、浮窗、命令面板 | 运行在任务工作区。涉及访问文件或驱动桌面时走现有工具授权。 |

对照 DivKit，现阶段已具备组件树、局部更新、受限模板、字段和动作回执。面向更复杂界面，优先补模板的版本与类型化参数、标签页和折叠区的本地状态，以及一份可在 HUD 与工作区共同验证的组件样例。参考 [JarvisUI 集成文档](https://github.com/masterdeepak15/jarvis-ui/blob/main/INTEGRATION.md) 与 [DivKit 模板](https://divkit.tech/docs/en/concepts/templates)。

## 说话（`link.say`）

DSH 的助手用 `say` 点名这台电脑时（用户 2026-11-21 定：投影仪和 linxiq 电脑能被点名说话），家把这句话合成成 WAV，经 `link.say { text, audioBase64 }` 发过来，这里用系统自己的播放器一句接一句地放（Windows 是 PowerShell 的 `SoundPlayer`，macOS 是 `afplay`，Linux 是 `paplay`；`speech.js`）。linxiq 跑在登录用户的会话里，所以人在电脑前听得到。设备关闭接入时拒绝；和工具调用一样记进本机记录（`speech/say`）。需要 0.5.15 以上。

## Remote 账号

在托盘点「登录 Remote…」打开账号窗口（`account-window.js` + `linxiq-view signin`）：登录、注册（服务器开放注册时用邮箱验证码，否则用邀请码）、忘记密码（邮箱验证码重设）；已登录时显示账号和「退出登录」。窗口只收集输入，请求 Remote 服务器和登录都在后台运行时里完成，注册或重设密码后直接用新密码登录。控制管道方法 `signin { page?: "signup" | "reset" }`。旧版后台没有这个方法时，托盘退回控制台窗口里的 `linxiq login`。命令行 `linxiq login` / `logout` 照旧可用：后台在运行时经本机控制管道交给后台，立即生效；后台没在运行时在本进程里完成。

退出会关闭电脑控制连接、清除设备凭据，并请求 Remote 移除此设备。本机设备名称与开关设置会保留；重新登录后，这台电脑以新设备身份上线。设备离线时仍可完成本机退出。

## 小糯米桌宠（`pet.js`、`pet/`）

主助理小糯米可以站在这台电脑的屏幕底边上：发呆、东张西望、走来走去、坐下、睡觉，单击摸头或戳她、双击打招呼、按住拖起来松手会掉下去，右键是她自己的菜单（说说话、跳舞、散步、坐下、睡觉、喝水和活动提醒、大小、再见）。Agent 开始操作这台电脑时，她冒个气泡说是谁在做什么（每个操作者一分钟一次）。

- **默认关闭**。托盘「小糯米桌宠」子菜单里打开「显示小糯米」；关掉或在她的菜单里点「再见」就收起，下次启动保持关闭。开关和她的大小、提醒、站的位置记在 `settings.json` 的 `pet` 里。
- 打开着的时候，linxiq 重启、更新或本人重新登录后她自己回来（服务版要等本人会话里的 session host 连上才启动得了）；窗口意外退出会自动再拉起，10 分钟内最多 3 次。单击、拖拽她不会抢走本人正在用的窗口的焦点（Windows），右键菜单除外。
- 气泡：Agent 操作时说「谁 正在 任务」（助手名 + 它的任务，不报步骤），最多三行。角色帧只把最近用过的 12 个动作留在内存里。
- **角色帧按需下载**，不在安装包里（约 61 MB）。第一次打开时运行时从 Remote 服务器的资源托管下载：`linxiq-pet/current/release.json`（`{ version, file, sha256, size }`）指向 `linxiq-pet/<version>/nuomi-<version>.tar`（只含 `clips.json` 和 `clips/<动作>/<帧>.webp`），核对 SHA-256、检查文件名后解到 `<home>/pet/<version>/`，旧版本删掉。服务器把 `linxiq-pet` 列进 `DSH_SERVER_PUBLIC_RESOURCES` 时公开下载，否则用这台电脑的设备登录下载。托盘里能看到下载进度，也能「删除角色帧」。
- **发布角色帧**：`pet/publish.sh <帧目录> <版本>`（帧目录是 nuomi-pet 仓库的 `pet/assets`），和 Windows 安装包一样在服务器上用 SSH 上传，发布令牌不离开服务器；`--pack` 只打包不上传。
- **窗口**（`linxiq-pet`）：透明、置顶、不进任务栏，只有点到角色身上才接收鼠标，其余点击穿透到桌面；拖拽、下落和走路由窗口按工作区（不含菜单栏、程序坞 / 任务栏）移动自己。
  - 两端都是原生绘制，不用 WebView：动作状态机 `pet/src/behavior.rs`，帧与气泡外形 `pet/src/art.rs`（帧按她的大小解码缩放、预乘透明度，缓存时去掉透明像素再 LZ4 压缩，按字节预算保留几个动作，当前姿势的待机动作常驻）。
  - **Windows**（`native.rs`）：每像素透明的分层窗口，透明像素系统自己穿透点击；帧用 image-webp 解码、面积平均缩放；气泡是另一个完全穿透的分层窗口（GDI 抗锯齿文字）。example-pc 实测约 28 MB、待机约一核 0.4%（WebView2 版私有 227 MB / 7 个进程）。
  - **macOS**（`mac.rs`）：tao 窗口 + Core Animation 图层；帧由 ImageIO 解码、Core Graphics 缩放（比 image-webp 快约 2.6 倍），写进两块轮换的 IOSurface 直接显示（无拷贝、无颜色转换：窗口设为 sRGB）；朝左用图层翻转；光标在她附近时按当前帧透明度决定窗口收不收鼠标；点她后把前台还给原来的程序；气泡外形同 Windows，文字用系统标签（最多三行）。本机 Retina 实测独占约 46–51 MB，坐着不动约一核 2.3%，切新动作时解码会短暂升高。

## 托盘

在线状态与正在被谁操作；登录 / 退出登录；管理本机接入；允许执行命令、允许读写文件（默认关闭）；断开所有主控（10 分钟内拒绝重连）、解除阻止；查看操作记录、打开日志文件夹。后台意外退出时托盘会自动把它重新拉起。

## Files in the home

`LINXIQ_HOME`, else `%LOCALAPPDATA%\linxiq` (Windows) or `~/.local/share/linxiq`:

- `settings.json`: server, name, switches (`connectors.computer.exec` / `files`, off by default), `paused`
- `remote/`: device identity and Server credentials (never copy them elsewhere)
- `device-drivers/`: the pinned Cua desktop driver (`current.json`) and dsh-screen (`screen/`), both installed by the installer
- `companies/<account>/`: the AI companies on this computer, encrypted, and how each stands (`place.json`); `company-copies/<account>/`: sealed copies kept for the person's other computers
- `audit.jsonl`: one line per tool call (when, who, tool, action, outcome, duration; never arguments or results)
- `agent-work.jsonl`: what the Agents linxiq runs here did for a task (`ref`: the task, then each turn, command, files and answer). It stays on this computer. Both files keep the 5 MB before in `*.1.jsonl`
- `logs/runtime.log` is written by the Windows supervisor. Linux services use the systemd journal.

## 部署

### Linux 无桌面部署

一条命令：`curl -fsSL <站点>/install/host.sh | sudo sh`（[agent-cli/host.sh](agent-cli/host.sh)，随 Agent 包发布，Remote 换成自己的地址后提供）。它在 `/opt/linxiq` 装灵栖自带的 Node.js 22（官方站点或国内镜像，按脚本里写死的 SHA-256 核对）和站点发布的运行时（同 Agent 包，按站点给的 SHA-256 核对），建无登录权限的 `linxiq` 系统用户（状态在 `/var/lib/linxiq`），装 systemd 服务 `linxiq`（同 [linux/linxiq.service](linux/linxiq.service)）和管理命令 `linxiq-host`（以 `linxiq` 用户运行 CLI）。还没加入账号时运行 `login --auth url` 显示确认码，本人在已登录的客户端批准后才启动服务。再运行一次就是升级；`sh -s -- --name <名称>` 指定设备名，`--uninstall [--purge]` 移除。发布本机服务：`sudo linxiq-host service publish <名称> --url http://127.0.0.1:<端口>`；账号里的 Agent 也能用 `link_services` 在这台服务器上发布（只限本机回环地址）。2026-12-10 在 gcp-tw（Ubuntu 24.04 x64）实测：安装、批准加入、命令行和 Agent 发布、浏览器免登录打开都通过。

从自己的电脑用现有 SSH 运维通道转发 **同一个**本机管理端口，例如 `ssh -N -L 127.0.0.1:17783:127.0.0.1:17783 <server>`。在服务器上执行 `sudo linxiq-host manage --url` 并自己在浏览器打开一次。这个地址里的启动凭据只供本机管理，不可发送到公开渠道。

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

The first install moves the per-user install's sign-in into the new home (same device ID) and removes the old program and its autostart. From the person's own terminal (`linxiq control …`) and from an Agent signing in through linxiq (`linxiq connect --as <name>`), the CLI finds the service by `install.json` and talks to its pipe; an Agent's sign-in is written into the person's own `%LOCALAPPDATA%\linxiq\agents\<name>`, where their Agent reads it. The identity, settings, session link token and local record are SYSTEM's and the administrators'; people signed in can read the drivers, `install.json` (the tray finds the home by it), `control.json` and the logs (`logs\service.log`, `runtime.log`, `session-host.log`). With nobody signed in, the remote desktop window shows and operates the sign-in screen. Ctrl+Alt+Del: the window's button (Windows computers, while in control) and an allowed Agent's hotkey ["ctrl","alt","delete"] make the runtime run `linxiq-service.exe send-sas` (`computer/sas.js`): Windows sends it only for a service in session 0 and where the software SAS policy allows services, which the installer sets (`SoftwareSASGeneration` 1, or 3 where Ease of Access apps had it; the value found first is restored on uninstall).

**On the secure desktop** nothing of the tray's shows; dsh-screen (SYSTEM) puts its own click-through banner "正在被远程控制 · <who>" at the top while a person controls the screen or an Agent works on it there (`who` comes with `control` from `screen-host.js`).

**Sound**: the remote desktop window offers an Opus audio track and plays what the remote computer plays (dsh-screen 0.10.0 captures it on Windows with WASAPI loopback, also on the secure desktop); its toolbar mutes it. The Windows bundle is built from the official GStreamer 1.28.8 with the audio plugins.

**Lock when remote control ends** (tray 远控结束后锁屏, `lockAfterRemote`, off unless the owner turns it on): the person's session locks when the last remote desktop view closes after someone controlled the screen through one (`screen-host.js`), and the service locks a session it put back on the screen after Remote Desktop.

**Agents on the sign-in screen, the lock screen and UAC prompts** (`computer/secure-desktop.js`, owner 2026-11-21): off unless the computer's owner turns on 允许 AI 操作登录界面和 UAC 提示 in the tray. Turning it on runs `linxiq-service.exe allow-agents-on-secure-desktop` through UAC, which writes `service\secure-desktop-agents.json` (administrators only): an Agent with commands or the desktop cannot switch it on for itself and then answer UAC prompts as an administrator. Turning it off needs no confirmation (`switches { secureDesktop: false }`). While the screen shows the secure desktop (or nobody is signed in), link_computer's desktop actions go to `dsh-screen --desktop` on the screen host instead of the Cua driver: get_desktop_state gives a screenshot, and click / double_click / right_click {x, y} (pixels of the latest screenshot), type_text, press_key, hotkey, scroll and run_steps of these act on it; there is no window tree. With the switch off they fail with SECURE_DESKTOP_NOT_ALLOWED, screenshots included. A person's remote desktop window is not affected by the switch.

**Self-update** (`update.js`, `createAutoUpdate`): a Windows runtime checks `current/release.json` on its Remote server a minute after it starts and every 10 minutes. A newer release is downloaded into `<home>/updates`, checked against its SHA-256, and installed silently once nobody operates the computer (no controller calling, no Agent on the desktop, nobody watching or holding its screen, no remote desktop window open on it); the installer restarts the tray and the runtime. The person can also do it in 设置 → 关于与诊断 → 软件更新: 检查更新 only looks for a newer version, 立即更新 fetches and installs it with the same checks (also where the automatic update is off), and while somebody operates the computer it waits unless they say to go on. `linxiq control checkUpdate` checks at once; `linxiq control status` shows the state under `update`. Off with `"autoUpdate": false` in `settings.json` or `LINXIQ_AUTO_UPDATE=0`. A controller can still push an installer itself with `linxiq update <device> <setup.exe>`.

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

### Agent 任务卡与双端工作区

`show_card` 可以把 JarvisUI、任务控件、媒体和业务模板组合成一棵声明式树。每个节点使用稳定的 `id`，宿主校验类型、版本和属性。Windows 被控端的 HUD 将进度与任务面板分列在桌面两侧，图文和图表让鼠标穿过，按钮仅在可见范围内接收点击。文字编辑、选项与视频可从 HUD 展开到工作区。主控工作区按目标设备聚合，同一选择在两端同步。

可通过 `tree.definitions` 声明 `business.*` 组合和参数绑定。内嵌 `divkit` 支持容器、文本、图片、输入、分隔线和业务按钮。完整独立 DivKit 卡保留 `card` 入口。组件版本不匹配时可提供 `fallback`。每台设备最多同时接受 12 张任务卡，每棵树最多 96 个节点、10 层和 192 KiB。

设备记录最近 64 个事件。临时断连后，同一 Agent 会话有两分钟重新连接并用 `inspect` 恢复状态。主动结束会话会回收任务卡；卡片最迟于 24 小时后到期，也支持较短的 `dismissAfter`。工作区链接仅在发起端本机有效。Agent 调用示例见 agent-cli/README.md。
