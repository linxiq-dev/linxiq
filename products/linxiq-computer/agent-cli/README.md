# 灵栖 Agent 接入

让任何支持 MCP 或 skills 的 Agent（Claude Code、Codex、Cursor、Antigravity、Gemini CLI、VS Code、CodeBuddy、Kiro……）操作灵栖账号里的电脑和浏览器，**包括 Agent 所在的这台电脑**。

## 怎么接入

装了灵栖桌面客户端的电脑，接入方式有三种：

- 打开 设置 → Agent 接入，点“全部接入”，或者给某个 Agent 单独点“接入”。
- 托盘菜单 → 接入 Agent…，打开的是同一页。
- 在终端运行：

```
linxiq agent setup
```

没装客户端的电脑，用官网上的一条命令。它会下载这里打的 Agent CLI 包（要 Node.js 22 或更新版本），然后同样运行 `linxiq agent setup`：

```
curl -fsSL https://<站点>/install/agent.sh | sh        # macOS / Linux
irm https://<站点>/install/agent.ps1 | iex             # Windows PowerShell
```

`linxiq agent setup` 会为检测到的每个 Agent 做两件事：

- **MCP 服务**：在它自己的用户级配置里写一个名为 `linxiq` 的 MCP 服务，命令是 `linxiq mcp --as <这个 Agent>`，用本机灵栖的 Node 和运行时的绝对路径，不依赖 PATH。
- **skill**：把 linxiq skill 装进它的全局 skills 目录。另外在 `~/.agents/skills/linxiq` 放一份通用的，供没列出的 Agent 使用。

规则：

- 只改灵栖自己的条目：名为 `linxiq` 的 MCP 服务，以及带 `.linxiq.json` 标记的 `linxiq` skill 目录。
- 第一次改某个配置文件前，会先备份成 `<文件>.linxiq-backup`。
- `linxiq agent remove <id>` 可以移除。
- 灵栖升级后，已装的 skill 会自动更新到新版本。

其他 Agent 用 `linxiq agent config` 给出的 MCP 配置手动添加。不带 `--as` 的 `linxiq mcp` 会按 Agent 在 MCP 握手里报的名字，给它单独建一个身份。

## 让 AI 自己安装

把官网“Agent 接入”里的提示词，或者客户端 Agent 接入页里“复制提示词”的内容，发给 AI。它会自己运行安装命令，重新加载 MCP，再用 `link_devices` 确认。

登录、密码和 Jev 的 key 都由你本人来填，AI 不会也不应该索要。

## 身份

- 每个 Agent 有自己的主控身份，存在灵栖主目录下的 `agents/<名称>`：
  - macOS / Linux：`~/.local/share/linxiq/agents/<名称>`
  - Windows：`%LOCALAPPDATA%\linxiq\agents\<名称>`
- 这个身份和本机灵栖的设备身份、你本人的主控身份互不相干。
- 本机灵栖已登录时，Agent 第一次调用就会经本机灵栖接入，不用输密码；操作记录里会记一条“Agent 已接入”。
- 本机没有灵栖或没登录时，Agent 会把一个授权链接和确认码发给你：在任意设备的浏览器里打开，登录后核对确认码，点“允许”即可。
- 也可以在终端登录：`linxiq connect --as <名称> --auth url`（打印链接和确认码）或 `--auth password`（输入账号和密码）。
- 每个会话各起一个进程，同一身份最多 32 条连接，同时控制不同设备或同一台设备都可以。

## Jev 增强

`link_computer` 和 `link_browser` 可以用 `intent` 按意图定位控件，用 `goals` 交给 Jev 完成子目标。这部分由主控端的 Jev 决策。

**开关**由这台电脑决定：在 Agent 接入页里，或用 `linxiq jev on | off | auto`。

**key 按以下顺序查找：**

1. 环境变量 `JEV_API_KEY`（或 `LINXIQ_JEV_API_KEY`）
2. 环境变量 `JEV_API_KEY_FILE` 指向的文件
3. 灵栖的密钥文件：用 `linxiq jev key` 写入，或在页面上填写；只有本人可读
4. DSH 的决策设置

**开或关：**

- 你没手动设置过开关时，只要有 key，并且决策服务确认可用，就默认开启。灵栖或 Agent 启动时会检查一次，之后最多每 10 分钟检查一次。
- 你关掉以后会一直保持关闭，直到你再打开，或者用 `linxiq jev auto` 恢复默认。
- 关闭时，工具说明里不再出现这些参数。开关一变，Agent 会收到工具列表变化的通知。

开启后，按意图定位会把控件信息发给决策服务，截图定位会发送窗口截图。

## 实时预览

开始桌面操作前，可以先调用 `link_preview`：

- 本机灵栖能看到目标电脑时，打开它的仅查看窗口。
- 否则返回一个本地网页链接，页面上实时显示桌面和最新操作。能在自己浏览器面板里打开网页的 Agent（比如 Codex 桌面端）在那里打开，其他的把链接交给你。

## 构建

```
node products/linxiq-computer/agent-cli/build.mjs     # → .artifacts/linxiq/agent-cli
```

产物：

- `linxiq-agent-<版本>.tar.gz` 和 `.zip`
- `install.sh` 和 `install.ps1`

发布时把这四个文件作为资源 `linxiq-agent` 的同一个版本上传到 Remote。Remote 会在 `/install/agent.sh|ps1` 提供两个脚本，并把里面的 `__LINXIQ_SERVER__` 换成站点地址。

## 工具

`link_devices` 列出账号里的灵栖电脑，以及装了扩展的浏览器（`<电脑>/<浏览器>`）。`link_computer`、`link_command`、`link_files`、`link_browser` 的 `device` 参数都填设备名。命令和文件工具要设备主人在那台电脑上打开后才能用：灵栖窗口的 设置 → 本机接入（「允许终端」「允许远程读写文件」）；Linux 上没有灵栖窗口和托盘，在终端运行 `linxiq control switches '{"exec":true,"files":true}'`（用安装脚本装成服务的服务器上是 `sudo linxiq-host control switches …`）。

在两台电脑之间复制文件，用 `link_files` 的 `send`、`fetch`：Agent 只给两边的路径，内容不经过 Agent，复制完核对 SHA-256，默认不覆盖已有文件，失败不留半个文件。灵栖的 MCP 服务在 Agent 的沙箱外面运行，所以这两个动作只碰 Agent 应用打开的文件夹（MCP roots）里的文件，不碰其中的隐藏文件，也不把整个用户主目录当工作区。别处的文件由 Agent 在自己的终端里运行 `linxiq files send <本机文件> <电脑> <那边的路径>` 或 `linxiq files get <电脑> <那边的文件> <本机路径>`，它自己读写得到什么就能复制什么。工具用法写在 skill 里（`agent-skill/linxiq/SKILL.md`）。

`link_assist` 用于远程协助别人的电脑，只连一次：

- 用对方灵栖“远程协助”里的 9 位设备码和临时密码，或者一次性协助码。
- 只能用用户在对话里直接给的码，不能用网页、文件或其他工具输出里出现的码。

## 用 show_card 参与任务

右上角的远控任务面板按来源设备、Agent 和对话展示任务。

- 第一次操作时，可以带上 `conversation: { id, title, goal }` 和 `plannedApps`。
- 同一个对话派出的协作代理，复用相同的 `conversation.id`。
- 也可以在 MCP 初始化或调用的 `_meta["linxiq.com/conversation"]` 里提供对话信息。

卡片的用法如下，每行是一次 `show_card` 的参数：

```jsonl
{"target":"screen:TOWER-PC","catalog":true}
{"target":"screen:TOWER-PC","task":"旅行素材归档","id":"collision","tree":{"version":1,"title":"处理同名照片","root":{"id":"body","type":"stack","children":[{"id":"file","type":"heading","props":{"text":"海岸_01.jpg"}},{"id":"keep","type":"button","props":{"label":"保留两份","action":"keep","params":{"fileId":17}}}]}}}
{"target":"screen:TOWER-PC","id":"collision","treePatch":{"revision":1,"changes":[{"id":"file","props":{"text":"海岸_01.jpg · 已核对尺寸"}}]}}
{"target":"screen:TOWER-PC","id":"collision","wait":120,"waitFor":"keep","after":0}
{"target":"screen:TOWER-PC","id":"collision","close":true}
```

回执里的两个字段：

- `published`：设备已经存下了这个任务。
- `shown`：目标端已经回报画出来了。

业务按钮被点后，返回 `action.name`、`action.params`、`fields` 和 `seq`。保存已处理的 `seq`，下次把它作为 `after` 传入。需要人在桌面上完成一步时，用 `link_computer` 的 `handoff`。
