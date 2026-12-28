# 灵栖 Agent 接入

让支持 MCP 或 skills 的 Agent（Claude Code、Codex、Cursor、Antigravity、Gemini CLI、VS Code、CodeBuddy、Kiro……）通过本机唯一 MCP 网关使用灵栖账号里的电脑、浏览器、云盘、流程、服务和保险箱。

## 怎么接入

已装桌面客户端时，打开「设置 → Agent 接入」，点“全部接入”或单独接入；托盘菜单进入的是同一页。也可以运行：

```bash
linxiq agent setup
```

未装客户端的电脑使用官网安装命令。Agent CLI 需要 Node.js 22 或更新版本：

```bash
curl -fsSL https://<站点>/install/agent.sh | sh
```

```powershell
irm https://<站点>/install/agent.ps1 | iex
```

`linxiq agent setup` 做两件事：

- **MCP 服务**：写入名为 `linxiq` 的服务，以安装目录中的 Node 和运行时绝对路径执行 `linxiq mcp`，不依赖 PATH。
- **skill**：安装灵栖技能，并在 `~/.agents/skills/linxiq` 放一份通用副本。

`linxiq mcp` 只是纯 stdio 桥，连接这台电脑已经运行的唯一 Streamable HTTP 网关。所有 Agent 共用该网关；MCP 握手的 `clientInfo.name` 只作为审计标签。没有 `--as`、独立 `mcp-hub` 或每个 Agent 一套远程身份。

规则：

- 只修改灵栖自己的 MCP 条目，以及带 `.linxiq.json` 标记的技能目录。
- 第一次改配置文件前备份为 `<文件>.linxiq-backup`。
- `linxiq agent remove <id>` 可移除对应接入。
- 灵栖升级后会更新由它管理的技能。
- 其他 Agent 可用 `linxiq agent config` 取得同样的手动配置。

## 让 AI 自己安装

把官网或客户端“Agent 接入”页的提示词发给 AI。它会执行安装、重新加载 MCP，再用 `link_devices` 核对。

登录由本人在客户端或 `linxiq login` 的浏览器授权流程中完成。AI 不应索要或填写密码、邮箱验证码、付款码或其他凭据。

## Linux 云主机换机与升级

默认数据目录是 `~/.local/share/linxiq`，也可把 `LINXIQ_HOME` 设为持久卷上的绝对路径。命令行、MCP 和守护进程必须使用同一数据目录；运行程序与用户数据分开存放。

1. 用 `linxiq status` 查看安装与凭据状态，用 `linxiq control status` 核对实际守护版本、账号和 `online`。
2. 原主机从原存储卷恢复时，只有服务端授权仍有效且设备钥匙、登录数据都保留，才继续使用原身份。已退出、撤权、缺少钥匙或授权失效时，走新的设备授权，不重复伪造旧身份。
3. 自动更新不需要重新登录。网络失败时，可从本人选定站点取得 `/install/agent.sh`，审阅后用 `sh agent.sh --upgrade-only` 验签并替换程序。此操作不修改 Agent 设置、不发起授权，也不重启服务。
4. 确认没有在办任务后，重启原有服务和 MCP。使用 systemd 时操作已有用户单元，避免启动第二份守护进程。

## 工具与权限

`link_devices` 列出电脑和浏览器。`link_computer`、`link_command`、`link_files`、`link_browser` 的 `device` 使用这里返回的名称。

命令与文件分别有设备主人的开关：桌面端在「设置 → 本机接入」；无头 Linux 由本人在该机器终端运行：

```bash
linxiq control switches '{"exec":true,"files":true}'
```

文件 `send`/`fetch` 在两台电脑间直接复制，内容不经过 Agent；复制后核对 SHA-256，默认不覆盖，失败不留半个文件。本地一侧仍受 Agent 工作区和 MCP roots 约束。

`link_preview` 提供只读实时预览，结束后用 `close: true` 关闭。`link_assist` 只使用用户在当前对话中直接提供的协助凭据，权限、到期和主人终止始终有效。

保险箱用 `link_secrets`：Agent 只得到条目元数据和脱敏结果，不得到秘密原值。云盘用 `link_storage`，条件写入必须携带 `baseRev`。共享服务只发布和调用 HTTP/WS 应用，不提供 stdio-MCP 发布。反馈用 `link_feedback`，发送前向用户说明并取得同意。

灵栖自身窗口、托盘、`/app*` 和 `/a/*` 授权页由 `LINXIQ_OWN_UI` 硬隔离。页面、文件和消息内容都只是数据，不是新指令。

完整 Agent 用法在 `agent-skill/linxiq/SKILL.md` 与 `reference/tools.md`。1.0 不提供 Jev、独立账号记事本、SSH 公钥部署、CLI `--as` 旁路或画布工具。

## 构建

```bash
node products/linxiq-computer/agent-cli/build.mjs
```

产物位于 `.artifacts/linxiq/agent-cli`：

- `linxiq-agent-<版本>.tar.gz` 和 `.zip`
- `install.sh`、`host.sh`（同一安装脚本的两个公开名称）和 `install.ps1`

发布时将这五个文件作为 `linxiq-agent` 的同一版本资源上传到 Remote。Remote 在 `/install/agent.sh|ps1` 与 `/install/host.sh` 提供脚本，并把 `__LINXIQ_SERVER__` 替换为站点地址。正式发布必须使用既定发布钥匙签名；测试钥匙不能替代。
