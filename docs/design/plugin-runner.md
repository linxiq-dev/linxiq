# 设备插件安装与托管

插件在当前本人的账户权限下运行，可以访问文件和网络（[常驻插件](#常驻插件)例外，它以灵栖自己的身份运行）。签名保护包的内容和来源，不限制插件进程能做什么，
所以只信任有权部署该插件的发布者。

## 插件从哪里来

| 来源 | 说明 |
| --- | --- |
| 在线目录 | 灵栖服务器的 `linxiq-plugins` 资源，见[发布插件目录](#发布插件目录)。插件出新版本不用发客户端 |
| 随客户端提供 | 构建时把 `LINXIQ_PLUGIN_CATALOG` 指向目录条目的 JSON 数组。Windows 打包用 `-PluginBundle` 带上同名 `.lxp`，安装到运行时旁边的 `bundled-plugins` |
| 本地安装 | 本人选择的签名包，发布者须已信任 |

目录条目的字段是 `id`、`title`、`description`、`version`、`platform`（如 `win32-x64`）、`file`、`sha256`、`keyId`、
`publicKey`（Ed25519 公钥 PEM）和可选的 HTTPS `url`。同一插件每个系统一条。两个来源都有时用版本较新的。

安装时在本机核对整个文件的摘要、发布者公钥、插件 ID、版本、系统和签名内的每个文件。校验失败的本地包不会改为从网络下载。
从目录安装后，该发布者的公钥留在本机配置里，以后读不到目录也能继续运行。

## 发布插件目录

杭州的插件目录由 linxiq-dev/linxiq-release 流水线发布（`node scripts/run.mjs <插件>`）。下面是它做的事，手动发时也照这个顺序。

```sh
# 加入或替换一个插件（每个系统一条）。首次加入要写说明
node scripts/plugin-catalog.mjs add out/catalog.json out/notes-1.1.0.lxp publisher-public.pem --description '搜索和记录本地笔记'
# 用客户端的发布密钥签名，再核对
node scripts/sign-release.mjs json <发布私钥.pem> <发布密钥ID> out/catalog.json
node scripts/plugin-catalog.mjs check out/catalog.json
```

1. 把 `.lxp` 上传到服务器资源 `linxiq-plugins/current/`，最后上传 `catalog.json`。
2. 资源名 `linxiq-plugins` 要列在服务器的 `DSH_SERVER_PUBLIC_RESOURCES` 里，客户端不登录也能读。

目录用客户端更新包的同一组发布密钥签名（`release-keys.js`），所以服务器被控制也不能推送别人的插件。
`kind` 固定为 `linxiq-plugins`，更新包的签名不能冒充目录。客户端记住读到的最新目录，拒绝 `issuedAt` 更早的。
目录在插件中心打开时读取，一分钟内不重复读取，启动时不读。

更换发布者密钥时使用新的 `keyId`。同一个 `keyId` 换公钥会让已安装的版本不再受信任。

## 制作签名包

签名输入是一个便携目录。包根包含 `plugin.json`，入口和依赖都放在目录里。Node 插件使用 Node 内置模块和相对导入，随包分发的依赖在签名前打包。下面是带资源绑定的 Windows 原生插件清单。写清单和协议的完整说明见 [SDK](https://github.com/linxiq-dev/linxiq-plugin-sdk)。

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
    { "name": "example_history", "scope": "history.read", "effect": "read" },
    { "name": "example_send", "scope": "message.send", "effect": "write" },
    { "name": "example_delete", "scope": "message.delete", "effect": "write", "approval": "each" }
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

### 清单里决定权限的字段

| 字段 | 含义 |
| --- | --- |
| `effect` | `read` 直接执行；`write` 先问本人 |
| `approval` | 不写：每个 Agent 问一次，之后有效。`each`：每次都问，显示全部参数。`draft`：每次都问，显示由 `prepares` 工具生成的预览 |
| `scope` | 写操作按它记录授权。新版本出现新的写 `scope` 时再问一次 |
| `resources` | 内容由本人在灵栖里选择，参数带 `account_id`、`resource_id` 或 `chat_id` 的工具只能用于选中的内容 |
| `settings` | 插件返回自己的设置页，并自己决定能用哪些内容。页面带回的 `sync` 保存后，绑定有变就立刻用 `plugins/bind` 告诉正在运行的插件；绑定超过 512 条或写法不对时沿用之前的，页面照常打开并提示 |
| `resident` | 由灵栖自己一直运行，见[常驻插件](#常驻插件)。只认灵栖自己的签名 |

### MCP 资源的地址

插件可以提供标准的 MCP 资源（`resources/list`、`read`、`subscribe`）。内容由本人在灵栖里选择的插件
（`resources: true`，没有 `settings`），资源地址必须写成：

```text
<插件ID>:///<账号ID>/<资源ID>[/更多…]
```

两个 ID 各自做百分号编码。灵栖按它核对本人的选择：没选中的不列出，读取和订阅都被拒绝，已有的订阅不再收到更新。
其他写法（包括带 `.`、`..` 的）一律当作没选中。有自己设置页的插件由它自己决定。
读取和订阅写进操作记录，也显示在电脑上；记录里不写地址。

## 本机版本管理

- `createPluginStore({directory, trustedKeys})` 创建本机包库。`trustedKeys` 是发布者 ID 到公钥 PEM 的映射。
- `inspect(source)` 接收签名目录或 `.lxp` 文件，验签并核对平台后返回清单。`install(source, {expectedId})` 重新验签，核对可选的插件 ID，把已验证字节写入按签名内容寻址的版本目录，再原子切换当前版本。重复安装当前版本保留之前的回滚指针。已有的文件损坏时（例如程序被杀毒软件拿走），重装同一版本会把坏的目录改名挪开，再装新的。
- `list()` 返回当前版本的清单数组。宿主提供 `onUnavailable` 处理无法验签的版本，撤销对应插件的启用、绑定、授权和路由，其他插件仍可工作。`resolve(id)` 重新核验版本字节，返回清单、绝对入口路径、发布者公钥指纹和旧版路径兼容标志。
- `rollback(id)` 核验上一个版本后交换当前版本和上一个版本。`remove(id)` 删除安装指针。已验签的版本快照留在包库，数据目录和私有配置由设备管理员另行管理。
- 同一插件的安装、移除和回滚互斥。若写入进程被强制终止而留下 `state/<id>.lock`，可以检查写入进程确实已退出后移除该空锁目录。

### Windows 上的长路径

灵栖的数据目录很深、装不下插件的完整路径时，改放到 `%LOCALAPPDATA%\lxq` 下的短目录，和数据目录一样长期保留。
从不放进系统临时目录，那里会被系统自动清理。早期版本用 64 位名字的账号目录，里面没有装成功的插件时改用短名，设置一起带过去。

## MCP stdio

V1 继续使用 Node 入口。V2 的 `runtime` 可为 `node`、`native` 或 `mcp`，需要声明兼容的 `platforms`。

| 入口 | 怎么启动 | 系统 |
| --- | --- | --- |
| `.js`、`.mjs`、`.cjs` | 用灵栖自带的 Node，工作目录是插件数据目录 | 全部 |
| `.exe` | 直接启动，工作目录是入口所在的目录 | 仅 Windows |
| 其他文件名 | 直接启动，工作目录是入口所在的目录。安装时给入口加上执行权限 | 仅 Mac 和 Linux |

`native` 不能用脚本入口，`mcp` 按入口文件决定。一个原生包只放一个系统的程序，其他系统另外打包。
Mac 程序要能在本机直接运行（Apple 芯片至少需要临时签名）。

插件在当前本人会话启动。环境传入 `LINXIQ_PLUGIN_HOME`、`LINXIQ_PLUGIN_CONFIG`，以及 Windows 自身启动所用的 `SystemRoot`。新安装的默认配置和数据目录按发布者 SPKI 公钥指纹与插件 ID 区分。已验证为同一发布者的旧版可以继续使用原路径。换签名者后不会自动加载原配置和数据，旧文件留在原处。插件仍然具有登录用户的系统权限。插件从 stdin 读取每行一个 UTF-8 JSON-RPC 消息，向 stdout 写 UTF-8 JSON-RPC 行。stderr 写进本机的插件日志。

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

`runner.call(name, args, {caller, approved, requestId, signal})` 将调用方身份和批准标记写入 `tools/call.params._meta` 的 `linxiq.com/caller` 和 `linxiq.com/approved` 键。`write` 要求严格的布尔批准，由宿主在本人同意之后给出。可选的调用方请求 ID 放入 `linxiq.com/requestId`，从宿主生成的 JSON-RPC ID 发出取消通知。已发出的调用不自动重放，崩溃时其结果可能未知，见[写操作只做一次](#写操作只做一次)。

带 `resources: true` 的 V2 插件提供本机管理协议。宿主使用 `runner.resources()` 发送 `plugins/resources` 并读取资源对象，使用 `runner.bind(resources)` 发送 `plugins/bind`。绑定项包含 `accountId`、`resourceId`、`receiveEvents`。宿主可在创建运行器时传入已保存的 `bindings`，运行器在每次启动后重建绑定，再接纳事件和开放工具调用。插件先确认绑定，再发送绑定授权的事件。资源管理接口只通过设备宿主调用。

子进程通过带 `id` 的 JSON-RPC `plugins/emit` 请求提交签名清单中声明的事件。`params` 包含 `eventId`、`name`、`accountId`、`chatId`、ISO 8601 `timestamp`，以及可选的 `senderId` 和不超过 16 KiB 的 `text`。V2 可以用 `resourceId`，运行器转为宿主的 `chatId` 字段。宿主等待事件处理器后才返回 `{accepted:true}`。处理器抛错、超时或返回 `false` 时，子进程收到通用错误。需重试的发布端应保留同一个 `eventId`。

资源带 `readOnly: true`，或账号 `status` 为 `read_only` 时，只能用读工具，不能接收事件。旧写法 `window_read_only` 含义相同。

`diagnostics` 使用宿主认识的 `APP_*` 代码，列表在 `plugins/hints.js`。不认识的文字不显示。插件返回 `APP_HIDDEN` 之后，本人可以要求唤醒，宿主会带 `{"wake": true}` 再次请求 `plugins/resources`。

## 写操作只做一次

断线时，主控会带着同一个请求号把调用再发一遍。宿主按“Agent + 请求号”记住每次写操作（`plugins/writes.js`）：

| 情况 | 再收到同一个请求时 |
| --- | --- |
| 还在做 | 等第一次的结果 |
| 做完了 | 返回第一次的结果。内容已被本人收回，或结果超过 256 KB 的，只说“有过答复” |
| 交给插件后没有下文（崩溃、超时、灵栖重启、断电） | 回答“不知道有没有做成，先核对”，不再执行 |
| 没有交给插件（被拒绝、在等本人同意、本机没法记录） | 当作新的执行 |

- 先写盘，再交给插件。记录在 `<插件目录>/writes/`，灵栖重启后仍然有效，保留一天。最多记一万次，满了先删一小时以前的，仍然放不下就拒绝新的写操作。
- 同一个请求号换了内容，直接拒绝。
- 读操作不记，重发就再读一次。
- 主控只在对方声明会记住插件请求（`link.events` 的 `keeps` 含 `plugins`）时才重发，旧版本的电脑不重发。断线期间对方正好从旧版本更新过来的，也不重发。
- 写操作进行中本人暂停了接入、改了插件设置或收回了权限，Agent 得到的也是“不知道有没有做成，先核对”，不会是“没有授权”。

## 常驻插件

清单里写 `resident` 的插件是灵栖自己的程序，由灵栖一直运行（`plugins/residents.js`）：

```json
{ "resident": { "memoryMb": 256 }, "events": [], "tools": [{ "name": "office_wait", "scope": "look", "effect": "read", "timeoutMs": 600000 }] }
```

| | 普通插件 | 常驻插件 |
| --- | --- | --- |
| 谁能发布 | 本人信任的发布者 | 只有灵栖自己（`release-keys.js` 的发布密钥），本人信任别的发布者也不行 |
| 以谁的身份 | 登录的本人 | 灵栖自己：Windows 服务版是系统服务的身份，其他情况是运行灵栖的用户 |
| 什么时候运行 | 在线、没暂停、本人没接管桌面 | 随灵栖启动，不等人登录 Windows，也不等连上服务器。暂停和接管时继续运行，只是暂停时 Agent 用不了 |
| 放在哪 | `plugins/<账号>/` | `residents/<账号>/`。服务版只有 SYSTEM 能读，其他情况权限是 0700。权限设不上就不启动 |
| 一次调用最久 | 30 秒 | 30 秒，或工具的 `timeoutMs`（1 秒到 10 分钟） |

安装、启用、更新、回滚、日志和写操作确认都和普通插件一样，插件中心里列在一起。退出账号时停止，换了账号用另一个目录。

**内存上限** `memoryMb`（32 到 4096）：每 30 秒量一次，超过就重新启动。Mac 和 Linux 把它启动的子进程算在内，Windows 只算它自己。
Node 入口另外用 `--max-old-space-size` 限制堆。灵栖的 Windows 服务虽然会建作业对象，但只用在它自己启动的进程上，
运行时没有办法给子进程设系统强制的上限，所以各系统都是盯着量，两次之间可能短时超出。

**协议**在普通插件的 stdio 协议上加了这些：

| 方向 | 消息 | 说明 |
| --- | --- | --- |
| 灵栖 → 程序 | `initialize` 的 `capabilities.experimental["linxiq.com/resident"]` | `{ memoryMb, methods }`，`methods` 是可以向灵栖请求的名字。没有这一项，说明在不支持常驻的旧版灵栖里运行，程序应当退出 |
| 程序 → 灵栖 | `linxiq/<名字>` 请求 | 没有时限，做多久都行。出错时 `error.data.code` 是原因代码。回答超过一条消息的上限时得到错误，程序不受影响。现有 `linxiq/about`：版本、系统、设备名、设备 ID（还没连上过服务器时没有）、是否在线和暂停 |
| 程序 → 灵栖 | `notifications/cancelled` | 带 `requestId`，不再需要那次请求 |
| 灵栖 → 程序 | `linxiq/<名字>` 请求 | 灵栖自己要问的，不是 Agent 的。宿主用 `residents.ask(id, 名字, 参数, { timeoutMs, signal })` |
| 双向 | 不带 `id` 的 `linxiq/<名字>` | 通知，不回答。宿主用 `residents.tell` |
| 灵栖 → 程序 | `ping` | 每 30 秒一次，15 秒不答算卡死，重新启动 |

- 两个方向各自最多 256 个同时进行。长时间的工作不要占住一次调用：先回答，进展用通知或资源更新告诉对方。
- 一次调用超时或被取消时，只发 `notifications/cancelled`，程序继续运行。普通插件在这种情况下会被结束。
- 事件不走 `plugins/emit`，`events` 必须为空。要告诉 Agent 有变化，用 MCP 资源订阅。
- 停止时先关闭 stdin，程序要在 4 秒内存好退出，过时强制结束。灵栖崩溃时 stdin 同样会关闭，程序也要退出。
  断电和服务被强行停止时没有这个机会，数据要随时经得起突然结束，并自己锁住数据文件，防止两份同时写。
- 崩溃后 250 毫秒至 30 秒退避重启。

新的 `linxiq/<名字>` 加在 `main.mjs` 里 `createResidents` 的 `methods`。

## 运行日志

每个插件一份，在插件数据目录的 `logs/<插件ID>.log`，满 1 MiB 换新文件并保留上一份。内容是插件的 stderr，以及灵栖记录的启动、就绪、退出码和重试原因。只给本机的本人看，不发给 Agent 和服务器。

## 限制和超时

每条 stdio 消息默认最多 1 MiB，默认启动和绑定请求超时 5 秒，资源发现、MCP 资源列表和订阅、事件确认超时 15 秒，工具调用超时 30 秒。已派发的写调用收到撤权取消时，宿主会停止相应进程，按结果未知处理，不自动重放。崩溃、协议错误和请求超时会结束当前会话，并触发 250 毫秒至 30 秒的指数退避重启。超时的时候还有写操作在进行，就等它做完再结束（最多 30 秒），这期间不接新的写操作；迟到的回答也算回答，收到就不再结束。监听 `onStatus` 的 `ready` 事件可接收每次恢复后的实际工具列表。`close()` 结束托管并取消自动恢复。
