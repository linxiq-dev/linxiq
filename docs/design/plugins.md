# 设备插件与主控端唤醒

这个分支把设备上的签名插件接入灵栖。插件通过本机 stdio 报告事件，宿主先按账号、会话与目标过滤，再持久化。可以在同一台电脑上投递，也可以把事件通过灵栖的加密连接交给另一台电脑上已登录的专用主控。应用的凭据和驱动留在源设备。

## 选择需要的主控

| 需求 | 目标类型 | 需要运行的组件 |
| --- | --- | --- |
| 在本机或另一台电脑上启动专用 Codex 对话 | `codex` | Codex app-server。留空线程 ID 时按账号、聊天分配独立线程。主动推送使用只读配置 |
| 让指定的 ChatGPT Work 对话收到新消息 | `mcp-events` | 受保护的独立 MCP Events 服务，用户在该对话订阅。需要支持插件事件的 Work 环境 |
| 在云端启动已发布的工作区 Agent | `workspace-agent` | 已授权的 API 触发 ID 和专用访问令牌。使用稳定会话键 |
| 给已有 DSH 会话排队 | `dsh` | 配置已构建的 dsh-fleet `--plugin-event` 接收器、固定设备与会话 |
| 投递到自己的接收程序 | `webhook` | 固定 HTTPS 地址及签名密钥。程序负责将事件转换成工作 |
| 只中转到指定灵栖主控 | 规则目标 `peer:<主控设备 ID>` | 接收电脑上常驻 `plugin listen`，由接收端选择上面一种或多种目标 |

普通 ChatGPT 历史对话不接受任意外部写入。Work 的投递范围取决于订阅。用户无需在触发时保持一个正在问答的前台窗口，源插件和选定的接收进程仍要在线。一次触发只表示创建或恢复回合，不能用作允许工具操作或对外发消息的授权。收到事件与自动回复是两个环节。

## 先准备设备

使用包含此分支改动的 Remote 与客户端。两边先按各仓库 README 构建。客户端建议 Node 22.23.5 或更新的受支持版本。这里的 `linxiq` 指新构建的入口；在源码目录可使用 `node .artifacts/linxiq/linxiq.mjs`。请勿用旧版安装目录替换已运行的正式服务。

1. 设备主人在目标设备上登录灵栖，运行主机。Windows 服务安装中，包、进程与数据放在登录用户的会话里，未登录时不启动插件。
2. 如需跨设备接收，在接收电脑用 `linxiq connect --as inbox` 登录专用身份，执行 `linxiq plugin identity --as inbox` 取得稳定 ID。在账号权限页仅为此身份勾选所需设备与「使用插件」。不要和已启动的 MCP 或其他主控进程共用同一身份。
3. 从可信渠道取得签名目录和单独核对过的发布者公钥。插件专用的应用账号配置文件放在用户私有目录，禁止放入安装包。签名方可使用 [打包与校验流程](plugin-runner.md)。签名只确认来源和完整性，首版仅运行可信代码。
4. 用下面的本机策略导入信任根与配置路径。示例 JSON 中的值需要替换，公钥采用 PEM 的 JSON 字符串。命令 `configure` **完整替换** 当前策略，安装后日常操作优先使用插件中心，避免误清空已有授权。

```json
{
  "trustedKeys": { "team": "<发布者公钥 PEM>" },
  "configs": { "wechat": "D:/Private/linxiq/wechat.json" },
  "enabled": [],
  "grants": [],
  "rules": [],
  "targets": []
}
```

```text
linxiq plugin configure owner.json
linxiq plugin install D:/Releases/approved-plugin
linxiq plugin ui --open
```

点击 Windows 托盘的「插件中心」也能进入同一界面。安装后默认停用。换版或回滚会清除该插件的授权与路由，需要重新确认。卸载解除激活并移除配置引用，保留已缓存版本、插件私有数据和外部应用凭据。需要完全清理时，先停用并在应用端撤销该身份，核对所有待查命令，再按实际数据目录单独处理。

## 示例一，给指定主控发送来信

以可选微信适配器为例，在其本机配置中选择一个已分配给该适配器的测试会话，允许接收入站事件。不要改变其他托管者的路由。在插件中心的「来信路由」添加下面的规则，也可用 `linxiq plugin route route.json` 导入。确认范围后再启用插件。

```json
{
  "id": "project-inbox",
  "pluginId": "wechat",
  "name": "message.received",
  "accountId": "account-A",
  "chatId": "chat-A",
  "targetId": "peer:<接收主控的完整设备ID>",
  "includeText": false
}
```

默认示例只传事件元数据。确需传递消息内容时，设备主人须在相应路由明确勾选「转发正文」。还可用配置字段 `contains` 匹配正文子串、`senderId` 精确匹配发送人。事件投递独立于查询授权。给助手撤销查询后，如需同时停止来信，务必停用对应规则或整个插件。

在接收设备建立 `inbox.json`，为同一来源指定自己的处理方式。这里使用自动分配的 Codex 线程。若目标程序不在 PATH 中，在可信配置中用绝对路径指定 `executable`。指定 `threadId` 时选择允许此来源独占的已有线程，避免同时由多个客户端编辑。

```json
{
  "targets": [{ "id": "desk", "type": "codex" }],
  "rules": [{
    "id": "read-project", "pluginId": "wechat", "name": "message.received",
    "accountId": "account-A", "chatId": "chat-A", "targetId": "desk", "includeText": false
  }]
}
```

```text
linxiq plugin enable wechat
linxiq plugin status
```

在接收端执行以下命令。使用源电脑的 ID，不能用名称。目标端不能恢复源端已经隐藏的正文。按 Ctrl+C 停止监听，重启时用相同登录身份和目录恢复队列。目标进程收到的消息只能交给本机目标，不能再次转发给另一个 peer。

```text
linxiq plugin listen <源电脑的完整设备ID> --config inbox.json --as inbox
```

如果 Codex 就在源电脑上，可直接在该电脑的插件中心新增 Codex 主控，将规则目标设为它的 ID，不用另设监听进程。详见 [主控适配器](plugin-controllers.md)、[事件队列](plugin-event-router.md) 和 [跨机监听](plugin-listen.md)。

## 示例二，订阅至 ChatGPT Work

在运行主控的电脑设置独立的随机密钥并使进程可以读取。新建 `mcp-events` 主控，端口例如 17441，环境变量名例如 `LINXIQ_WORK_TOKEN`。只将选定的会话绑定到此主控。按 [受保护的专用入口](plugin-mcp-events.md) 配置灵栖服务和 OAuth，不要直接发布应用网关或插件中心。

在支持事件的目标 Work 对话中明确请求订阅该插件的 `message.received`，给出已授权的账号和会话标识、触发条件与处理要求。订阅成功后才会有向该对话的回调。每个独立受信主体使用独立端口、密钥及受保护的服务，禁止组织和个人分享。停用订阅时还要在源端删除路由；只关掉对外入口不能取消已经建立的出站投递。

## 主动查询、草稿与确认

事件订阅本身不提供消息历史。若需要从获授权的灵栖 Agent 主动查询，仍须用插件中心授权具体 Agent、账号、会话及工具范围。应用插件的本机允许名单也需包含同一调用者。例如用 `linxiq plugin grant grant.json` 仅授权读取。

```json
{
  "pluginId": "wechat", "peerId": "<调用者完整设备ID>",
  "accountId": "account-A", "chatId": "chat-A", "scopes": ["history.read"]
}
```

刷新 `link_devices` 后，在对应设备使用 `link_wechat_get_chat_history`，并传递稳定的 `account_id` 和 `chat_id`。插件不对组织共享或协助连接开放。授权与权限收窄取交集，关键步骤无法实时核对权限时拒绝。通用桌面、文件、命令和服务是其他独立权限，需分别管理。

开通 `message.prepare`、`message.send` 和 `message.status` 后，先生成草稿，发送请求只会形成一项本机待确认操作。查看完整正文、来源和目标后，使用新版 Windows 托盘组件和 Windows Hello 批准。确认两分钟有效，界面不能安全展示或超过 600 个 UTF-16 单元的正文不允许发送。当前不支持远程代批微信正文。用原 `operation_id` 查状态，提交后断线不能自动补发。更改插件策略、切换身份或重启会清除尚未提交的预览。

## 运维与检验

- 用 [插件中心](plugin-console.md) 查看插件、权限、来信路由和待核对操作。配置变更会重建运行实例。涉及授权的旧缓存不会重新获得执行权。
- 插件目录属于登录用户，由账号、服务地址和本机身份隔离。事件与队列本地持久化。开启正文后队列可能保存消息原文，应使用受限的用户目录。通用审计只写操作信息和资源摘要。
- 在客户端仓库运行 `node --test tests/plugin-*.test.mjs`。在已构建的独立 Remote 仓库设置 `LINXIQ_CHECKOUT` 为本仓库绝对路径，执行 `node --test tests/plugin-link.test.mjs` 可使用临时账号和回环服务验证加密中继、工具授权、事件领取与撤权。
