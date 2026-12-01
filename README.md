# Linxiq

Self-hostable remote control for computers and browsers. People can open a
remote desktop, and AI agents can use the same account’s devices through MCP.
The computer and browser components run independently of DeepSeek Harness.

灵栖提供可自建的电脑和浏览器远控。用户可以打开远程桌面，Agent 可以通过
MCP 使用同一账号下授权的设备。DeepSeek Harness 用户可选装
[linxiq-dsh](https://github.com/linxiq-dev/linxiq-dsh)。

## Build / 构建

Use Node.js 24 and the pinned pnpm from `package.json`.

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm build
pnpm sdk:pack
```

`pnpm build` builds the Node computer runtime, unpacked browser extension,
Remote server and agent bundle. Platform installers and the native streaming
helper have separate prerequisites. See the [computer build instructions](products/linxiq-computer/README.md),
[screen helper](products/dsh-screen/README.md) and
[browser extension](products/linxiq-browser/README.md).

## Self-host / 自建

Follow the [Remote server guide](products/remote-server/README.md) for account
initialization, persistent storage, HTTPS and optional STUN/TURN. For local
development the default server is `http://127.0.0.1:8080`. For a remote host use
your own HTTPS origin when signing in.

## Downstream SDK / 下游 SDK

`pnpm sdk:pack` writes the versioned `@linxiq/dsh-sdk` source archive to
`.artifacts/sdk/`. A downstream build can use that archive while the package
is awaiting its first registry release. The SDK contains shared runtime and
build sources used by linxiq-dsh. The Remote server is packaged separately.

## License / 许可

Apache-2.0 for this repository and AGPL-3.0-only for
[the Remote server](products/remote-server/LICENSE). Upstream notices are retained
with the relevant code.
