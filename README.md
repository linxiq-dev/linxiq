# Linxiq

Self-hostable remote control for computers and browsers. People can open a
remote desktop, and AI agents can use the same account’s devices through MCP.
The computer and browser components run independently of DeepSeek Harness.

灵栖提供可自建的电脑和浏览器远控。用户可以打开远程桌面，Agent 可以通过
MCP 使用同一账号下授权的设备。DeepSeek Harness 用户可选装
[linxiq-dsh](https://github.com/linxiq-dev/linxiq-dsh)。

## 设备插件与来信唤醒

在客户端主窗口点击右上角的设置图标，从左侧选择「插件中心」，即可安装签名插件、连接本机账号、绑定资源并为主控单独授权。V2 支持 Windows 原生程序、Node 和签名包内的 stdio MCP 入口。使用[独立的公开 SDK](https://github.com/linxiq-dev/linxiq-plugin-sdk)开发与打包插件不需要 Remote 源码。

获授权的主控可按账号和资源查询数据。插件还可以把匹配的事件交给指定电脑、Codex、ChatGPT Work、Workspace Agent、DSH 或签名 Webhook。默认不转发正文，工具授权和事件路由分别配置。

从 [插件与事件接入指南](docs/design/plugins.md) 开始。Windows 托盘的「插件中心」和 `linxiq plugin ui` 都会切换到同一原生窗口。安装插件不会自动订阅事件或启用发送。

## AI 公司

成员是人和 Agent 的公司：你派活、验收，他们分工做。怎么开、怎么招人、Muse、Claude Code、Codex、ChatGPT 怎么上线、电脑坏了怎么办，见 [AI 公司](docs/ai-team.md)。

An AI company: people and Agents share out tasks and the person has the last word. See [the guide (Chinese)](docs/ai-team.md).

## Build / 构建

Use Node.js 24 and the pinned pnpm from `package.json`.

```sh
node scripts/sdk-prepare.mjs
pnpm install --frozen-lockfile
pnpm check
pnpm build
```

`pnpm build` builds the Node computer runtime, unpacked browser extension,
and agent bundle. Platform installers and the native streaming
helper have separate prerequisites. See the [computer build instructions](products/linxiq-computer/README.md),
[screen helper](products/dsh-screen/README.md) and
[browser extension](products/linxiq-browser/README.md).

## Self-host / 自建

Follow the [Remote server guide](https://github.com/linxiq-dev/linxiq-remote/blob/main/products/remote-server/README.md) for account
initialization, persistent storage, HTTPS and optional STUN/TURN. For local
development the default server is `http://127.0.0.1:8080`. For a remote host use
your own HTTPS origin when signing in.

## Remote SDK / 通用 SDK
`node scripts/sdk-prepare.mjs` fetches the exact Git commit in `sdk-lock.json` from
[linxiq-remote](https://github.com/linxiq-dev/linxiq-remote) and copies the shared files listed in `sdk-files.json`.
For a private checkout, configure Git access or provide a GitHub CLI read token through `GH_TOKEN`.
Use `--checkout /path/to/linxiq-remote` to read the pinned commit from an existing clone.
The checksum-pinned legacy archive is available through `--archive /path/to/linxiq-remote-sdk.tgz`.

## License / 许可

Apache-2.0. The independently released Remote SDK carries its own upstream notices.
