# 设备插件安装与托管

设备端安装由本机信任的发布密钥签名的第一方 Node 插件。插件可以在当前本人账户权限下访问文件和网络，因此发布密钥和本机配置只交给有权部署该插件的人。签名验证保护包内容，插件进程仍与本机账户共享操作系统权限。

## 制作签名包

签名输入是一个便携目录。包根包含 `plugin.json`，入口和依赖都放在目录里。使用 Node 内置模块和相对导入，随包分发依赖时应先打包。例子可以使用假数据和无外部依赖的 `server.mjs`。

```json
{
  "manifestVersion": 1,
  "id": "example",
  "version": "1.0.0",
  "entry": "server.mjs",
  "tools": [
    { "name": "example_read", "scope": "history.read", "effect": "read" },
    { "name": "example_send", "scope": "message.send", "effect": "write" }
  ],
  "events": ["message.received"]
}
```

在私有发布环境生成 Ed25519 密钥，发布端持有 PKCS#8 私钥，设备配置以发布者 ID 对应 SPKI 公钥 PEM。私钥和业务配置放在签名目录之外。

```sh
node products/linxiq-computer/plugins/runner.js sign path/to/package release-key path/to/private-key.pem
```

签名器也可由发布脚本直接调用 `signPlugin(sourceDir, keyId, privateKeyPem)`。输出 `plugin.signature.json` 与目录内容一起分发。签名覆盖发布者 ID 和排序后的相对路径、每个文件的 SHA-256，包括原始清单字节。包内允许至多 1024 个路径和 32 MiB 内容。路径采用 `/` 分隔和便携 ASCII 文件名，包内链接、硬链接、空目录和大小写冲突会被拒绝。

## 本机版本管理

- `createPluginStore({directory, trustedKeys})` 创建本机包库。`trustedKeys` 是发布者 ID 到公钥 PEM 的映射。
- `inspect(sourceDir)` 验签并返回清单，用于安装前判断待替换的插件。`install(sourceDir, {expectedId})` 重新验签，核对可选的插件 ID，把已验证字节写入按签名内容寻址的版本目录，再原子切换当前版本。重复安装当前版本保留之前的回滚指针。
- `list()` 返回当前版本的清单数组。`resolve(id)` 重新核验版本字节，并返回 `{manifest, entry}`，其中 `entry` 为绝对路径。插件未启用时的运行策略由调用方配置，`resolve` 针对安装状态。
- `rollback(id)` 核验上一个版本后交换当前版本和上一个版本。`remove(id)` 删除安装指针。已验签的版本快照留在包库，数据目录和私有配置由设备管理员另行管理。
- 同一插件的安装、移除和回滚互斥。若写入进程被强制终止而留下 `state/<id>.lock`，可以检查写入进程确实已退出后移除该空锁目录。

## MCP stdio

`createPluginRunner` 使用设备运行时同一 Node 可执行文件，以当前本人会话启动 `entry`，工作目录为插件数据目录。环境传入 `LINXIQ_PLUGIN_HOME`、`LINXIQ_PLUGIN_CONFIG`，以及 Windows 自身启动所用的 `SystemRoot`。配置路径默认为数据目录下的 `config.json`。插件从 stdin 读取每行一个 UTF-8 JSON-RPC 消息，向 stdout 写 UTF-8 JSON-RPC 行。宿主排空 stderr，避免运行日志带出插件内部数据。

运行器先执行 `initialize`、`notifications/initialized` 和 `tools/list`。公布的工具必须出现在签名清单中，并提供 `type: "object"` 的 `inputSchema`。权限范围和读写副作用始终取自签名清单。启动接口返回已公布的工具集合。

生产调用方在创建运行器时传入同步的 `verifyEntry`，让每次启动和崩溃恢复重新验证已启用版本。验证失败时不会启动入口。

```js
const plugin = store.resolve(id)
const runner = createPluginRunner({
  ...plugin,
  home,
  configFile,
  verifyEntry: () => store.resolve(id)?.entry === plugin.entry,
  onEvent: event => routePluginEvent(event),
})
```

`runner.call(name, args, {caller, approved, requestId, signal})` 将调用方身份和批准标记写入 `tools/call.params._meta` 的 `linxiq.com/caller` 和 `linxiq.com/approved` 键。`write` 要求严格的布尔批准。可选的调用方请求 ID 放入 `linxiq.com/requestId`，从宿主生成的 JSON-RPC ID 发出取消通知。已发出的调用不自动重放，崩溃时其结果可能未知。

子进程通过带 `id` 的 JSON-RPC `plugins/emit` 请求提交签名清单中声明的事件。`params` 包含 `eventId`、`name`、`accountId`、`chatId`、ISO 8601 `timestamp`，以及可选的 `senderId` 和不超过 16 KiB 的 `text`。宿主等待事件处理器后才返回 `{accepted:true}`。处理器抛错、超时或返回 `false` 时，子进程收到通用错误。需重试的发布端应保留同一个 `eventId`。

每条 stdio 消息默认最多 1 MiB，默认启动请求超时 5 秒，工具调用超时 30 秒，事件确认超时 15 秒。崩溃、协议错误和请求超时会结束当前会话，并触发 250 毫秒至 30 秒的指数退避重启。监听 `onStatus` 的 `ready` 事件可接收每次恢复后的实际工具列表。`close()` 结束托管并取消自动恢复。
