# 设备插件

插件把设备上的一个应用接进灵栖：提供工具给 Agent 调用，也可以报告事件。插件系统负责安装和运行插件、
决定谁能用、把事件交出去。Agent 怎么被唤醒、怎么处理事件，是接收方的事。

| 文档 | 内容 |
| --- | --- |
| 本文 | 谁能用、写操作怎么确认、事件去向、更新 |
| [插件中心](plugin-console.md) | 界面上能做什么 |
| [安装与托管](plugin-runner.md) | 签名包、本机包库、插件进程、发布插件目录 |
| [事件路由](plugin-event-router.md)、[跨机监听](plugin-listen.md)、[主控适配器](plugin-controllers.md)、[MCP 事件](plugin-mcp-events.md) | 事件交出去之后的投递 |
| [插件 SDK](https://github.com/linxiq-dev/linxiq-plugin-sdk) | 写插件：清单、stdio 协议、打包 |

## 用一个插件

1. 打开灵栖主窗口右上角的设置，进入「插件中心」。在「可用插件」里点「一键安装」，或用「本地安装」选择签名包。
2. 点「启用」。
3. 点「设置」，选择 Agent 能用哪些内容，以及事件交给谁。

之后账号里允许「使用插件」的 Agent 就能用它。

灵栖自己的程序也可以做成插件，由灵栖一直运行，见[常驻插件](plugin-runner.md#常驻插件)。

## 谁能用

每个插件都按同一套规则，由灵栖检查，不由插件决定。

| 事情 | 规则 | 在哪里改 |
| --- | --- | --- |
| 用插件 | 同一账号的 Agent，权限范围里有「使用插件」。组织共享和远程协助的连接不能用 | 账号的「权限」页 |
| 用哪些内容 | 本人选中的账号和资源。插件有自己的设置页时由它决定 | 插件的「设置」 |
| 读 | 直接执行 | — |
| 写 | 每个 Agent 第一次用每个插件写时问本人一次，之后一直有效 | 插件的「设置」里收回 |
| 插件标明要每次确认的写操作 | 每次都问，并把要写的内容完整给本人看 | — |

- 确认在账号上进行：灵栖发邮件，本人在浏览器里登录后点「同意」或「拒绝」。十分钟没答复就不做。Agent 的调用一直等到有结果。
- 同一个 Agent 同时发起的几个首次写操作只问一次。
- 答复回来时会重新检查账号、权限和设备状态。期间换了账号或收回了权限，就不执行。
- 每次都要确认的操作，内容会发到灵栖服务器供本人在网页上查看。它只放在服务器内存里，最多二十分钟后删除，不写进邮件和操作记录。
- 新版本新增的写权限范围会再问一次。
- 写操作超时或中断时，Agent 得到的答复是“不知道有没有做成，先核对”，灵栖不会自动重做。断线后重发的同一个请求只返回第一次的结果，见[写操作只做一次](plugin-runner.md#写操作只做一次)。

读写由插件清单声明，清单在签名之内。把会改变外部状态的工具声明成只读，等于绕过了确认，审核插件时要看这一点。

确认类型是 `plugin.write`（首次写）和 `plugin.action`（每次确认），服务端见 linxiq-remote 的 `confirmations.ts`。
本机保存在 `<数据目录>/plugins/<账号>/policy.json` 的 `writers` 里。

## 事件去向

插件报来的事件只交给本人指定的接收方，没有指定就不交。默认只告诉对方有新事件，不带正文和发送人。
接收方可以是：

- 账号里的某个 Agent（`peer:<设备 ID>`），需要后台唤醒时用 [`linxiq plugin wait`](plugin-listen.md) 等一条，写入标准输出后签收。用 `link_plugin_events` 批量领取时，下一次灵栖调用才算签收。未签收的投递可重试。
- 账号里的某家 AI 公司（`company:<公司编号>`）。灵栖把事件送过去，公司按自己的“例行工作”决定开不开活；公司收下，或者它不在、封好存下了，才算签收。见 [AI 公司](../ai-team.md#自己开活)；
- 本机配置的其他接收方（[主控适配器](plugin-controllers.md)、[MCP 事件](plugin-mcp-events.md)）。

开始接收之前发生的事件不会补发。取消选中某项内容时，还没交出去的事件一起作废。

收到事件不等于获得授权。事件里的文字是外部内容，不能替本人批准任何操作。

## 资源订阅

声明了 MCP 资源的插件，Agent 可以用标准的 `resources/subscribe` 订阅，内容变化时收到 `notifications/resources/updated`，再自己去读。

订阅在下面这些情况后自动恢复，每个恢复的资源给 Agent 补发一次“有更新”，让它重新读：

- 连接断开后重连，或者从中转换成直连；
- 插件停下又启动：暂停接入再恢复、本人接管桌面、启用或更新任意一个插件、插件自己重启；
- 任意一边的灵栖重启。

每次推送前向服务器核对权限。服务器没答复时，这次推送留到能核对时再发，订阅不变。服务器明确说没有权限，订阅就结束，
重新得到权限后要由 Agent 再订阅。Agent 重复订阅同一个资源时，每次都向那台电脑核对。

插件收到订阅请求却一直不回答，它的进程会被结束并重新启动。为了不让同一个资源反复打断插件，这个资源过 1 分钟后才再问，
还不回答就加倍，最长隔 10 分钟。

电脑上能用的工具变了，由那台电脑经已有的连接告诉各个 Agent，Agent 的灵栖只重新问这一台。空闲的 Agent 不定时查询，
10 分钟没有调用、也没有订阅时断开连接。

实现：电脑端 `plugins/bridge.js`（按连接记住订阅）和 `plugins/host.js`，主控端 `resource-watch.js`。

## 更新

插件和客户端分开更新。插件中心打开时从灵栖服务器读取带签名的插件目录，有新版本时显示「更新」。

- 同一发布者的新版本保留启用状态、选中的内容、事件去向和写操作授权。
- 发布者不同时从头开始：插件先停用，原来的设置和授权全部清除。
- 新版本有问题时，在「更多管理」里回滚到上一个版本，设置同样保留。

目录的格式和发布步骤见[安装与托管](plugin-runner.md#发布插件目录)。

## 命令行

```text
linxiq plugin status | catalog
linxiq plugin trust <签名密钥ID> --key <发布者公钥.pem>
linxiq plugin install <.lxp 或已签名目录> | installCatalog <插件ID>
linxiq plugin enable|disable|remove|rollback|logs <插件ID>
linxiq plugin revoke <插件ID> --agent <Agent 的设备ID>
linxiq plugin resources <插件ID> | bind <参数.json>
linxiq plugin route <参数.json> | unroute <规则ID>
linxiq plugin target <参数.json> | untarget <接收方ID>
linxiq plugin configure <配置.json>
```

`configure` 会**整份替换**这台设备上的插件配置，日常修改用插件中心或上面的单项命令。文件里的 `writers` 不起作用：
谁能执行写操作只由本人在账号上同意，原有的授权保持不变。

```json
{
  "trustedKeys": { "team": "<发布者公钥 PEM>" },
  "configs": { "notes": "/Users/me/private/notes.json" },
  "enabled": [], "bindings": {}, "rules": [], "targets": []
}
```

旧版本配置里的 `grants`（逐个会话授权）不再使用，读取时忽略。

## 验证

```sh
node --test tests/plugin-*.test.mjs
cargo test --locked --manifest-path products/linxiq-computer/view/Cargo.toml
```

在 SDK 仓库设置 `LINXIQ_CHECKOUT` 为本仓库的绝对路径后运行 `node --test`，会用真实的安装器安装并调用示例插件。
