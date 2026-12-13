# 设备插件安装与托管

## 随客户端交付签名目录

第三方可用[独立 SDK](https://github.com/linxiq-dev/linxiq-plugin-sdk)开发和生成 LXP。公开客户端源码不包含私有插件、签名密钥或客户配置。没有额外构建输入时，默认目录为空，支持手动导入受信任包。

发行者在构建机上把环境变量 `LINXIQ_PLUGIN_CATALOG` 指向一个 UTF-8 JSON 数组文件，再执行 `node products/linxiq-computer/build.mjs`。每项指定 `id`、`title`、`description`、`version`、`platform`（如 win32-x64）、`file`（LXP 文件名）、`sha256`、`keyId` 和 `publicKey`（Ed25519 公钥 PEM）。同一 ID 只能出现一次。只将公开校验材料编入客户端，私钥必须留在签名环境中。请在不同批次中保持正式发行公钥稳定。

Windows 打包时将上面的产物用 `-Runtime` 交给 `windows/build.ps1`，用 `-PluginBundle` 传入同名 LXP。安装程序把文件放入与运行时相邻的 `bundled-plugins`，不会直接启用业务能力。也可在目录项里提供无查询参数或凭据的 HTTPS `url`，本地没有包时仅在本人点安装后下载。校验失败的本地包不会自动切换到网络下载。

安装时宿主在本机独立核对完整文件摘要、发布公钥、清单 ID、版本、运行平台与签名库存。插件中心向普通用户展示可用性和版本，不把签名和下载配置发送给模型。V2 的资源向导及绑定接口仅在本机授权页面可用。参见[插件中心](plugin-console.md)。

设备端安装由本机信任的发布密钥签名的第一方插件。插件可以在当前本人账户权限下访问文件和网络，因此发布密钥和本机配置只交给有权部署该插件的人。签名验证保护包内容，插件进程仍与本机账户共享操作系统权限。

## 制作签名包

签名输入是一个便携目录。包根包含 `plugin.json`，入口和依赖都放在目录里。Node 插件使用 Node 内置模块和相对导入，随包分发的依赖在签名前打包。下面是带资源绑定与写入预览的 Windows 原生插件清单。

```json
{
  "manifestVersion": 2,
  "id": "example",
  "version": "1.0.0",
  "title": "示例",
  "runtime": "native",
  "platforms": ["win32-x64"],
  "entry": "bin/example.exe",
  "resources": true,
  "tools": [
    { "name": "example_prepare", "scope": "message.send", "effect": "read", "prepares": "example_send" },
    { "name": "example_send", "scope": "message.send", "effect": "write", "approval": "draft" }
  ],
  "events": ["message.received"]
}
```

在私有发布环境生成 Ed25519 密钥，发布端持有 PKCS#8 私钥，设备配置以发布者 ID 对应 SPKI 公钥 PEM。私钥和业务配置放在签名目录之外。

```sh
node products/linxiq-computer/plugins/runner.js sign path/to/package release-key path/to/private-key.pem
node products/linxiq-computer/plugins/runner.js pack path/to/package path/to/example-v1.0.0.lxp
```

发布脚本可调用 `signPlugin(sourceDir, keyId, privateKeyPem)` 生成 `plugin.signature.json`，再调用 `packPlugin(sourceDir, outputFile)` 生成 `.lxp`。签名覆盖发布者 ID、排序后的相对路径和每个文件的 SHA-256，包括原始清单字节。包内允许至多 1024 个路径。V1 包内容上限 32 MiB，V2 上限 128 MiB。路径采用 `/` 分隔和便携 ASCII 文件名，包内链接、硬链接、空目录和大小写冲突会被拒绝。

LXP 单文件布局依次为 12 字节 ASCII 魔数 `LINXIQ-LXP1\n`、4 字节大端无符号 JSON 头长度、UTF-8 头部和逐文件原始字节。头部格式为 `{"formatVersion":1,"files":[{"path":"…","size":0}]}`。文件按 ASCII 路径排序，包含签名文件。打包器检查文件摘要与签名清单一致，输出需使用新文件。设备在安装时重新核验签名和全部文件字节。

## 本机版本管理

- `createPluginStore({directory, trustedKeys})` 创建本机包库。`trustedKeys` 是发布者 ID 到公钥 PEM 的映射。
- `inspect(source)` 接收签名目录或 `.lxp` 文件，验签并核对平台后返回清单。`install(source, {expectedId})` 重新验签，核对可选的插件 ID，把已验证字节写入按签名内容寻址的版本目录，再原子切换当前版本。重复安装当前版本保留之前的回滚指针。
- `list()` 返回当前版本的清单数组。宿主提供 `onUnavailable` 处理无法验签的版本，撤销对应插件的启用、绑定、授权和路由，其他插件仍可工作。`resolve(id)` 重新核验版本字节，返回清单、绝对入口路径、发布者公钥指纹和旧版路径兼容标志。
- `rollback(id)` 核验上一个版本后交换当前版本和上一个版本。`remove(id)` 删除安装指针。已验签的版本快照留在包库，数据目录和私有配置由设备管理员另行管理。
- 同一插件的安装、移除和回滚互斥。若写入进程被强制终止而留下 `state/<id>.lock`，可以检查写入进程确实已退出后移除该空锁目录。

## MCP stdio

V1 继续使用 Node 入口。V2 的 `runtime` 可为 `node`、`native` 或 `mcp`，需要声明兼容的 `platforms`。`node` 使用设备运行时同一 Node 可执行文件，工作目录是插件数据目录。`native` 直接执行签名 `.exe`，工作目录是入口所在的已验证目录。`mcp` 使用相同的本机 stdio 托管，按入口文件类型选择 `.exe` 或 Node。`.exe` 仅在声明的 Windows 架构运行。

插件在当前本人会话启动。环境传入 `LINXIQ_PLUGIN_HOME`、`LINXIQ_PLUGIN_CONFIG`，以及 Windows 自身启动所用的 `SystemRoot`。新安装的默认配置和数据目录按发布者 SPKI 公钥指纹与插件 ID 区分。已验证为同一发布者的旧版可以继续使用原路径。换签名者后不会自动加载原配置和数据，旧文件留在原处。插件仍然具有登录用户的系统权限。插件从 stdin 读取每行一个 UTF-8 JSON-RPC 消息，向 stdout 写 UTF-8 JSON-RPC 行。宿主排空 stderr，避免运行日志带出插件内部数据。

运行器先执行 `initialize`、`notifications/initialized` 和 `tools/list`。公布的工具必须出现在签名清单中，并提供 `type: "object"` 的 `inputSchema`。权限范围和读写副作用始终取自签名清单。启动接口返回已公布的工具集合。

V2 调用方提供绝对入口路径和同步的 `verifyEntry`，让每次启动和崩溃恢复重新验证已启用版本。V1 可以沿用同一回调。验证失败时不会启动入口。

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

带 `resources: true` 的 V2 插件提供本机管理协议。宿主使用 `runner.resources()` 发送 `plugins/resources` 并读取资源对象，使用 `runner.bind(resources)` 发送 `plugins/bind`。绑定项包含 `accountId`、`resourceId`、`receiveEvents`。宿主可在创建运行器时传入已保存的 `bindings`，运行器在每次启动后重建绑定，再接纳事件和开放工具调用。插件先确认绑定，再发送绑定授权的事件。资源管理接口只通过设备宿主调用。

子进程通过带 `id` 的 JSON-RPC `plugins/emit` 请求提交签名清单中声明的事件。`params` 包含 `eventId`、`name`、`accountId`、`chatId`、ISO 8601 `timestamp`，以及可选的 `senderId` 和不超过 16 KiB 的 `text`。V2 可以用 `resourceId`，运行器转为宿主的 `chatId` 字段。宿主等待事件处理器后才返回 `{accepted:true}`。处理器抛错、超时或返回 `false` 时，子进程收到通用错误。需重试的发布端应保留同一个 `eventId`。

资源发现返回的账号 `status` 或资源 `kind` 可以是 `window_read_only`。当权限只适用于当前屏的一次快照时，资源使用 `kind: "visible_snapshot"`，即使账号可用也必须只读。两类绑定均不得启用事件、写入及带 `prepares` 的工具。插件需要在画面变化后让旧快照失效，重新检测时为新画面提供不同的资源标识。主控不得凭同名会话取得新资源的权限。

可选的 `diagnostics` 字符串数组使用宿主识别的 `APP_*` 诊断码，例如 `APP_HIDDEN`、`APP_SIGN_IN`、`APP_WINDOW_READ_ONLY`、`APP_VISIBLE_SNAPSHOT`、`APP_SNAPSHOT_CHANGED`、`APP_OCR_UNAVAILABLE`、`APP_CAPTURE_UNAVAILABLE` 和 `APP_CHAT_NOT_SELECTED`。未知文本不直接展示。

插件还可在 `online` 账号下以独立资源提供以下类型。类型只从签名插件的本机发现响应中取得，保存于本机策略，不能由调用方自报。新资源不得复用旧快照 ID。

| kind | 支持的事件 | 可授权操作 |
|---|---|---|
| `visible_commands` | `conversation.command` | `chats.read` 的状态工具 |
| `visible_incoming` | `conversation.new_text` | `chats.read` 的状态工具 |
| `owner_composer` | 无 | 状态、单行草稿、一次性发送申请及原编号查账 |

可见变化事件不能代替带可信原生消息标识的入站消息。正文默认不转发。本人复核路径必须经原有草稿绑定和审批，回执 `local_echo` 只表示本机界面出现匹配文字。结果不明时按原编号核查，不自动提交第二次。Windows Lab 使用独立的程序名、密钥作用域和签名验证。

每条 stdio 消息默认最多 1 MiB，默认启动和绑定请求超时 5 秒，资源发现和事件确认超时 15 秒，工具调用超时 30 秒。已派发的写调用收到撤权取消时，宿主会停止相应进程，按结果未知处理，不自动重放。崩溃、协议错误和请求超时会结束当前会话，并触发 250 毫秒至 30 秒的指数退避重启。监听 `onStatus` 的 `ready` 事件可接收每次恢复后的实际工具列表。`close()` 结束托管并取消自动恢复。
