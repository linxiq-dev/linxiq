# dsh-screen

linxiq 电脑的屏幕推流程序（设备控制方案第 2 阶段；方案已归档，见[删除前版本](https://github.com/linxiq-dev/linxiq/blob/d9759caeef3cabf595830394fa37fb13a26a2508/docs/device-control-plan.md)，未完成事项见 [issue #11](https://github.com/linxiq-dev/linxiq/issues/11)）。每个观看者一个进程：原生采集 → I420 → 低延迟 H.264 → RTP（含 TWCC）→ GStreamer `webrtcbin` 应答观看者的 offer，并由 `rtpgccbwe`（Google Congestion Control）按观看者的反馈实时调整编码码率。linxiq 的电脑运行时（`products/linxiq-computer/computer/screen-engine.js`）在找到它时用它推桌面视频，找不到时退回 werift + ffmpeg 引擎。

## 协议

标准输入第一行是请求，之后保持打开，用来授予或收回输入（见下）；关闭标准输入即结束推流。

```json
{ "offer": { "sdp": "…" }, "source": { "kind": "desktop" }, "fps": 30, "maxWidth": 1920,
  "startKbps": 3000, "minKbps": 300, "maxKbps": 8000,
  "iceServers": [{ "urls": ["turn:host:3478?transport=udp"], "username": "…", "credential": "…" }] }
```

标准输出每行一个 JSON：`answer`（SDP、编码器、负载类型、是否启用拥塞控制）、每 2 秒的 `stats`（码率、连接与 ICE 状态）、`error`。

可选字段：`encoder`（见下文“采集与编码”）、`congestionControl`（默认开）、`relayOnly`、`localAddresses`（限定 ICE 地址：运行时只给物理网卡、每个子网一个，见 `products/linxiq-computer/ice-addresses.js`）。`source.kind` 为 `test`（测试图案）或 `raw`（从 fd 3 读 I420 帧，测速用）。

### 远程输入（0.3.0 起）

观看者的键盘和鼠标走另一条只含 `input` 数据通道的 WebRTC 连接，由设备工具（werift）应答，再以 `{ "type": "input", "data": "…" }` 逐条写入 dsh-screen 的标准输入（0.4.1 起；GStreamer 自带的数据通道在 Windows 上不可靠）。dsh-screen 用 [enigo](https://github.com/enigo-rs/enigo)（MIT）注入本机桌面：Windows SendInput、macOS CGEvent（需要"辅助功能"授权）、Linux X11 XTEST。

移动客户端可在左键或 Tab 抬起消息中携带 `focus` 请求 ID。Windows 普通桌面和 macOS 通过系统辅助功能确认当前焦点能否输入文本。向持有控制权的客户端发送 `{ "t": "text-focus", "id": "…", "editable": true }` 一类应答。应答只包含请求 ID 和可编辑状态。移动端根据匹配且及时的应答唤出键盘。旧版推流组件和未提供焦点状态的桌面仍可使用手动键盘。

- **跟随屏幕上的桌面**（0.8.1 起，Windows）：登录界面、锁屏和 UAC 提示在另一个桌面（Winlogon）上，输入只能从该桌面上的线程送进去。以 SYSTEM 运行时（linxiq 服务版的屏幕宿主），注入线程和光标线程在每次注入前切到当前接收输入的桌面（`OpenInputDesktop` + `SetThreadDesktop`），采集由 `d3d11screencapturesrc` 自己切换；以普通用户运行时打不开那个桌面，留在用户自己的桌面上。
- **默认不放行**。只有设备工具在标准输入里写入 `{ "type": "control", "allow": true }` 后才注入；设备工具只对持有这块屏幕控制权的那个观看者放行（见方案第 3 节）。收回控制权时，观看者仍按着的键和鼠标键全部松开。
- 键鼠注入在收到第一条输入时才初始化，且不主动弹系统授权框（0.8.0 起；macOS 的"辅助功能"由启动 dsh-screen 的应用申请一次）。
- 消息为 JSON 字符串，坐标是画面的 0–1 比例：`{"t":"m","x","y"}` 移动、`{"t":"b","b":"l|r|m|x1|x2","d":1|0,"x","y"}` 按键按下/抬起（x1 后退、x2 前进侧键）、`{"t":"w","dx","dy"}` 滚轮（单位为 1/120 格，即 Windows 的 WHEEL_DELTA，正值向下/向右）、`{"t":"k","c":"KeyA","d":1|0}` 按键（`KeyboardEvent.code`）、`{"t":"x","s":"文本"}` 文本。
- Windows 上按键按扫描码注入（[src/keymap.rs](src/keymap.rs) 的表，linxiq 远程窗口也用这张表），被控电脑自己的键盘布局和输入法照常处理，小键盘、Insert、Pause、菜单键、F13–F24、媒体键都可用；滚轮按原始单位注入，高精度滚轮和触控板平滑滚动。其他平台仍经 enigo。
- 控制者在控时，Windows 上每 50 ms 查看一次光标形状，变化时输出 `{ "type": "cursor", "peer", "shape" }`（CSS 光标名，隐藏时为 `none`），由设备工具经同一条输入数据通道发回观看者，观看者在画面上用本机光标显示这个形状。
- `stats` 里多一项 `input`：是否放行，以及点击、按键、字符、滚动的计数（不记录内容），用于交还摘要。
- `answer` 里的 `stdinInput: true` 表示支持经标准输入注入。

### 声音（0.10.0 起，Windows）

观看端的 offer 里有 Opus 音频 m-line 时，第一个这样的观看端到来时开始采集本机的声音：`wasapi2src loopback=true`（系统正在播放的混音）→ 48 kHz 立体声 → `opusenc`（可变码率，目标 96 kbps，20 ms 帧）→ 共享的 tee，每个要声音的观看端一条 `rtpopuspay` 分支接到它的音频 m-line（只发不收）。offer 里没有音频的观看端（DSH 网页）照旧只有画面。`answer` 里 `audio: true` 表示这一路带声音；`--probe` 的 `audio` 表示本机能采集。经典 `wasapisrc` 优先（以 SYSTEM 运行时 `wasapi2src` 拿不到数据），`DSH_SCREEN_AUDIO=wasapi2` 可改用后者。安静超过半秒（低于 -60 dBFS）就不再编码发送，有声音立即恢复（Opus 自带的 DTX 只对语音模式有效）；实测安静时从 13 KB/s 降下来，播放时约 19 KB/s。声音出错只停声音、不影响画面（`audio-error`）。

**安全桌面上的提示**（0.10.3 起，Windows，以 SYSTEM 运行时）：有人在远程控制、或 Agent 刚经 `--desktop` 看过或操作过时，屏幕在登录界面、锁屏或 UAC 提示上，就在顶部显示一条置顶、可点透的横幅"正在被远程控制 · 谁"（谁由设备工具在 `control` 消息里给出 `who`）；回到用户桌面时收起（那里由 linxiq 托盘提示）。

**多个观看端**：移除一个观看端（停止它的 webrtcbin）放在单独线程里，不占主循环，已断开的观看端停得再慢也不会挡住新观看端的应答（0.10.4 起；以前窗口异常退出后一分钟内重开要等约 20 秒并退回 werift）；trickle 时应答生成即发出。观看端的画面和声音分支在应答生成之后才接到共享的 tee 上（0.11.1 起）：之前数据先流进 webrtcbin，它会拿输入端带着编码器自己 profile-level-id 的 caps 去和 offer 求交集，浏览器只给 42e01f 时视频就被拒（挂声音那一步稍慢时出现，网页远程桌面实测）。Windows 包另外带上 wasapi2、opus、audioconvert、audioresample、volume、autodetect 插件，linxiq 的远程窗口用同一套 GStreamer 播放（解码后经 `volume` 可静音）。

### 多显示器（0.11.0 起，Windows）

`answer` 里带本机的显示器列表 `displays: [{ id, x, y, width, height, primary }]`（主显示器在前，其余从左到右；`id` 是系统设备名，如 `\\.\DISPLAY2`，各进程一致）和这一路推的 `display`。请求里 `source.monitor` 填某个 `id` 就推那块显示器（找不到时退回主显示器）：dsh-screen 在本进程里把它换成 `HMONITOR` 交给 `d3d11screencapturesrc monitor-handle`，观看端的 0–1 坐标落在这块显示器上（`SendInput` 绝对坐标 + `MOUSEEVENTF_VIRTUALDESK`，进程按每显示器 DPI 感知运行，矩形和指针都是物理像素）。同一进程只推一块显示器；linxiq 按显示器和画质分进程，看同一块、同画质的观看端共用一路。

### 只管剪贴板、给 Agent 的安全桌面（0.9.0 起）

- `dsh-screen --clipboard`：只做剪贴板同步，不推流。linxiq 服务版的推流跑在 SYSTEM 身份下，看不到登录用户的剪贴板（实测 SYSTEM 进程读到的剪贴板是空的），这时推流请求里带 `"clipboard": false`，运行时在用户自己的会话里起这个进程代为同步。标准输入为 `{ "type": "control", "peer", "allow" }` 和 `{ "type": "clipboard", "peer", "kind", "data" }`，标准输出为 clipboard、clipboard-files、clipboard-error。复制的文件在 Windows 上直接读 CF_HDROP，复制方还占着剪贴板时最多重试 2 秒。
- `dsh-screen --desktop`（Windows）：给 Agent 用的安全桌面通道，以 SYSTEM 在屏幕所在会话里运行。每行一个请求、一行应答（带同一个 `id`）：`state` 返回当前接收输入的桌面（`Default`、`Winlogon`…）；`shot` 用 GDI 截主屏，缩到 `maxDimension` 以内，返回 PNG；`input` 按上面远程输入的消息格式（0–1 坐标）注入，注入完才应答。

## 采集与编码

| 平台 | 采集 | 编码优先级（0.7.0 起硬件优先） |
| --- | --- | --- |
| Windows | `d3d11screencapturesrc`（DXGI Desktop Duplication），GPU 上转成编码器要的格式 | NVENC（`nvd3d11h264enc` / `nvcudah264enc` / `nvh264enc`）→ Quick Sync（`qsvh264enc`）→ AMF（`amfh264enc`）→ x264 → OpenH264 |
| macOS | ScreenCaptureKit（0.8.0 起，[src/sck.rs](src/sck.rs)；系统直接缩放成 NV12，经 `appsrc` 进管道；需"屏幕录制"授权，归启动它的应用，如 linxiq） | VideoToolbox（`vtenc_h264_hw`）→ x264 → OpenH264 |
| Linux | `ximagesrc`（X11；Wayland 待做） | NVENC → VA-API（`vah264lpenc` / `vah264enc`）→ Quick Sync → x264 → OpenH264 |

[src/encoders.rs](src/encoders.rs) 负责选择：

- **只有能用的才用**：硬件编码器只在有对应显卡和驱动时才由 GStreamer 注册；注册了也可能用不了（NVENC 会话数用完、驱动版本太旧），所以每个候选先编几帧测试画面，失败就换下一个，并输出 `{ "type": "encoder-fallback" }` 说明原因。测试通过的编码器及其可用的 H.264 profile 在临时目录缓存 7 天，之后打开推流不再重复测试；推流中编码器出错会清掉缓存，下次重新测试。
- **低延迟参数**：不用 B 帧和前瞻、恒定码率、约两帧的 VBV、每 10 秒一个关键帧（丢包后观看端会主动要关键帧）。各编码器、各 GStreamer 版本的属性名不同，只设置元件实际有、且值可用的属性。硬件编码器输入 NV12，x264 输入 I420。
- **profile**：依次尝试 constrained-baseline、baseline、main、high，用第一个可用的（VideoToolbox 不支持 constrained-baseline，用 baseline）。浏览器都能解码；不用 B 帧，所以 main/high 也没有重排序延迟。
- **码率**：拥塞控制在推流中调整码率，各编码器都按自己的单位和类型设置。
- **指定编码器**：请求里的 `encoder`，或设备工具的环境变量 `DSH_SCREEN_ENCODER`：`software`（只用 x264 / OpenH264）、`hardware`、`nvenc`、`qsv`、`amf`、`va`、`vtenc`、`x264`、`openh264` 或元件名。`answer` 里的 `encoder`、`hardwareEncoder` 是实际使用的。
- **提前打开（Windows）**：读请求之前先加载插件，并把缓存里选定的硬件编码器打开到 READY（`preloaded` 阶段的 `warmEncoder`）。推流管线直接沿用它的 D3D11 设备，不再新建设备：NVENC 上从收到请求到开始采集由约 175 ms 降到约 7 ms。运行时会提前启动一个这样的进程等请求。`DSH_SCREEN_NO_WARM=1` 关闭。
- **连通性检查间隔**：libnice 每个 Ta 发一次检查（默认 20 ms，Mac 上实测约 30 ms），并在之后的 tick 上提名，局域网那一对排在隧道地址后面时，从收到 answer 到连通约 190 ms。两端（这里和 linxiq-view）都把 Ta 设为 RFC 8445 允许的最小值 5 ms，约 50 ms。
- **新观众从关键帧开始**：DTLS 连通前不给这个观众送帧（以前 webrtcbin 会扣住第一个包，队列丢掉后面的，观众先收到过时的 P 帧，丢掉后再要关键帧，多约 65 ms）。ICE 连上时就请求关键帧，DTLS 连上时再请求一次，从这之后的第一个关键帧开始送；1 秒内没等到就照常送（观众端会自己要关键帧）。

`dsh-screen --probe` 会列出本机每个编码器的测试结果（`encoders`），`encoder` 是推流会用的那个。

### 编码器对比：`dsh-screen --bench`

```sh
dsh-screen --bench [--encoder <名称>] [--seconds 10] [--width 1920] [--height 1080] [--fps 30] [--kbps 4000]
```

用合成的 1080p 动态画面（移动的 zone plate，较难编码）逐个测试本机能用的编码器，每个输出一行 JSON：编码延迟（编码器输入到输出，p50 / p95 / 最大）、实际码率与目标码率、进程 CPU（100 = 一个核心）及扣除无编码时的部分，以及码率减半后的实际码率（看拥塞控制能否调动它）。不需要观看端，可以在被控设备上直接运行。

MacBook Pro M1 Pro，GStreamer 1.28.8，1080p：

| 编码器 | 帧率 / 目标码率 | 编码延迟 p50 / p95 | 实际码率 | 编码 CPU | 码率减半后 |
| --- | --- | --- | --- | --- | --- |
| VideoToolbox | 30 / 4000 kbps | 15.8 / 16.1 ms | 4061 kbps | 0.9% | — |
| x264 | 30 / 4000 kbps | 2.1 / 2.4 ms | 3178 kbps | 19.7% | — |
| VideoToolbox | 60 / 8000 kbps | 15.7 / 16.2 ms | 8048 kbps | 1.8% | 4092 kbps |
| x264 | 60 / 8000 kbps | 1.8 / 2.0 ms | 6429 kbps | 33.2% | 3089 kbps |

example-pc（RTX 3060 Laptop，驱动 617.42；同机还有 AMD 核显，其 AMF 运行库过旧，未注册），GStreamer 1.28.8：

| 编码器 | 画面 | 编码延迟 p50 / p95 | 实际码率 | dsh-screen CPU（100 = 一个核心） |
| --- | --- | --- | --- | --- |
| NVENC（`nvd3d11h264enc`） | 合成 1080p60，目标 8000 kbps | 2.4 / 2.8 ms | 8197 kbps，减半后 4076 | 编码部分 9.8% |
| x264 | 同上 | 3.6 / 4.1 ms | 5456 kbps，减半后 2605 | 编码部分 73% |
| NVENC，全程在显卡 | 真实桌面 2560×1080 缩到 1920 宽，60 帧 | 1.6 / 2.4 ms | — | 6% |
| NVENC，下载后在 CPU 缩放 | 同上 | 2.0 / 2.7 ms | — | 18.9% |
| x264 | 同上 | 1.8 / 2.4 ms | — | 34% |

从 测试主机 的 DSH 打开 example-pc 桌面预览：浏览器解码 1920×810、60 帧/秒；example-pc 上一个 NVENC 会话，dsh-screen 7–18% 单核（同画面走 CPU 缩放时 17–54%）。

**Windows 上画面不离开显卡**：编码器能直接读 D3D11 纹理时（NVENC 的 `nvd3d11h264enc`、Quick Sync、AMF），采集、缩放和转 NV12 都由 `d3d11convert` 在显卡上完成，编码器直接读取，不经过内存。自检会单独验证这条路径，不通过就用"下载后在 CPU 缩放"的方式。`answer` 里的 `gpuPipeline` 表示是否走了这条路径。

VideoToolbox 每帧多约 14 ms，但几乎不占 CPU，且码率贴合目标。2026-11-04 测得的 107–144 ms 是平均码率模式下的结果（码率失控、缓冲变深）；改用 `rate-control=cbr` 加 `realtime` 后没有这个问题。

## 发布与运行

预编译版本由手动触发的 CI（`dsh-screen.yml`）构建，版本号取自 `Cargo.toml`；同一批文件发布为 GitHub Release `dsh-screen-v<版本>`，并上传到 Remote 服务器的资源托管。设备只从 Remote 服务器下载（引导脚本、一键更新、`pnpm device:screen`），不需要 GitHub。每个平台一个**自带 GStreamer 的完整包**：`dsh-screen-linux-x64.tar.gz`、`dsh-screen-win32-x64.tar.gz`、`dsh-screen-darwin-arm64.tar.gz`，外加 `SHA256SUMS`。设备上**不需要另装 GStreamer**，也不需要管理员权限、Homebrew 或 apt。

### 包里有什么

[bundle.mjs](bundle.mjs) 以 dsh-screen 和约 15 个 GStreamer 插件为起点，收集它们依赖的所有非系统库：

- **插件**：采集（`applemedia` / `d3d11` / `ximagesrc`），格式转换，H.264（x264；有 OpenH264 时一并带上），RTP，WebRTC（webrtcbin、DTLS、SRTP、libnice、SCTP），GCC 码控（`rsrtp`，打包主机有时才带）。
- **库的处理**：
  - macOS：用 `otool` 收集依赖，路径改写为 `@loader_path` 后重新签名。
  - Linux：用 `ldd` 收集依赖，启动时通过 `LD_LIBRARY_PATH` 加载；C 运行库和 X11/GL 用系统自带的。
  - Windows：读 PE 导入表收集依赖，DLL 放在 exe 旁边。
- **自检**：打包后在包内运行 `dsh-screen --probe`，所有元件都必须从包内加载，否则打包失败。
- **启动方式**：设备工具启动它时只使用包内的插件、插件扫描程序、注册表和库，不会混用系统里的 GStreamer。

```
dsh-screen[.exe]  lib/  plugins/  libexec/gst-plugin-scanner  bundle.json  NOTICE.txt
```

v0.2.0 各平台的包（CI 打包时都在包内跑过 `--probe`）：

| 平台 | GStreamer | 插件 / 库 | 解开后 | 压缩包 | GCC 码控 | 实测 |
| --- | --- | --- | --- | --- | --- | --- |
| Windows x64 | 1.28.8（官方 MSVC） | 16 / 33 | 34.6 MB | 12.0 MB | 有 | example-pc（0.2.1）：经 TURN 中继 30 帧/秒、约 4.5 Mbps，丢包全部经重传修复，无卡顿，往返 38 ms |
| macOS arm64 | 1.28.6（Homebrew） | 15 / 41 | 34.5 MB | 12.6 MB | 有 | 本机从 Release 安装后端到端通过；探测时加载的 1,550 个库里没有一个来自 Homebrew |
| Linux x64 | 1.24.2（Ubuntu 24.04） | 15 / 68 | 70.6 MB | 28.4 MB | 无（Ubuntu 不提供 rtpgccbwe） | 测试主机（Ubuntu 24.04）安装后端到端通过 |

Linux 包需要 glibc 2.39 以上（Ubuntu 24.04 及更新）。更早的发行版需要在对应系统上另外打包。v0.2.0 发版计费约 18 分钟（Windows 命中 GStreamer 缓存后 98 s）。

### 安装

dsh-screen 随 linxiq 安装包一起装好，不需要单独安装：打 Windows 安装包时（`products/linxiq-computer/windows/build.ps1`）按 `Cargo.toml` 的版本下载这个版本的 Windows 包，用 `SHA256SUMS` 校验后放进安装包；安装时装到 linxiq 数据目录的 `device-drivers/screen`（Windows 为 `%LOCALAPPDATA%\linxiq\device-drivers\screen`），升级时随安装包一起替换。`linxiq status` 显示装着的版本。所以改了 dsh-screen 要先发它的版本（见下），再发 linxiq。

DSH 自己不推流（它不是被控设备），不需要安装。

### 发版

1. 修改 `Cargo.toml` 的版本号并提交。
2. 手动运行工作流 **dsh-screen release**（`.github/workflows/dsh-screen.yml`）：

```bash
gh workflow run dsh-screen.yml -f platforms=all
```

工作流按最小计费设计：
- 只能手动触发，版本已发布时直接拒绝，不会重复编译。
- 可以只编部分平台。macOS 按 10 倍、Windows 按 2 倍计费。
- 缓存 Rust 编译和 Windows 上的 GStreamer 安装（缓存不计费）。
- 端到端检查默认关闭（`-f check=true` 打开）。
- 每个任务都有超时，中间产物只保留 1 天。

工作流发布 Release 后，把它上传到 Remote 服务端，设备就可以从服务端安装：

```bash
pnpm resources:publish
```

需要在仓库的 `.env`（已忽略）中设置 `DSH_SERVER_PUBLISH_TOKEN`，与服务端一致。

v0.1.0（裸程序）首次发版的各任务用时：Windows 285 s、Linux 124 s、macOS 60 s，约合 25 分钟计费额度。

### 本地开发

```bash
cd products/dsh-screen && cargo build --release && node bundle.mjs
```

设备工具查找顺序：环境变量 `DSH_SCREEN_BIN`，然后 `<DSH_HOME>/device-drivers/screen/dsh-screen[.exe]`。如果所在目录有 `plugins/`，就按完整包启动；如果只有程序本身，就使用系统 GStreamer（Windows 上会自动找到官方安装）。dsh-screen 无法启动时，视频自动退回旧的 werift 推流方式。

## 实测（M1 Pro，回环，1080p30 合成画面，x264）

| | 首帧 | 延迟 p50 / p95 | 发送端 CPU |
| --- | --- | --- | --- |
| 拥塞控制开 | 82–101 ms | 27–41 / 49–50 ms | 24–25% |
| 拥塞控制关 | 81 ms | 30 / 37 ms | 24% |

许可：完整包里随带第三方组件，各自的许可证写在包内的 NOTICE.txt 中。GStreamer、GLib、libnice 是 LGPL。**x264 是 GPL-2.0，现在随包一起分发**，因此对外分发时需要同时提供 x264 的源码获取途径（NOTICE 里已经给出链接）。如果以后要避免 GPL，可以在打包主机上只保留 OpenH264。
