# 通过灵栖将设备事件接入 ChatGPT Work

每个 Work 连接使用一个专用的 MCP Events 目标，例如
`{"type":"mcp-events","id":"work","port":17441,"tokenEnv":"LINXIQ_WORK_TOKEN"}`。
在灵栖进程环境中配置独立的随机 Bearer（至少 32 字节的随机来源），再在本机批准要公开的
插件、事件名、账号和会话组合。只在确有需要的组合中允许正文。
事件源发送的是已批准范围内的消息事件，Work 对话还需要创建相应的订阅。

## 发布独立回环入口

在运行灵栖的设备上，使用与运行时一致的 `LINXIQ_WORK_TOKEN`，将它经标准输入交给发布命令。
以下示例会登记一个新服务。对于已有的专用服务，可以用相同的名称执行 `service update`。

```powershell
if (-not $env:LINXIQ_WORK_TOKEN) { throw 'LINXIQ_WORK_TOKEN 尚未配置' }
"Bearer $env:LINXIQ_WORK_TOKEN" | linxiq service publish linxiq-work-events --url http://127.0.0.1:17441/mcp --authorization -
```

- 使用新建的事件专用服务。服务只转发到这个回环端口，MCP 路径为 `/mcp`。在 ChatGPT 填写
  灵栖返回的 HTTPS 服务地址，确保路径是 `/mcp`。认证选择 OAuth，并在授权页核对只授权这个服务。
- 在灵栖网页「服务 → 分享与管理」中确认该服务「仅自己能打开」。作废仍有效的分享链接和授权码，
  撤销「组织共享」，移除「个人访问者」。也收回此服务上已经不需要的连接器授权。
- OAuth 访问令牌由灵栖 Worker 校验，设备网关校验服务断言后，使用本机保存的 Authorization 转发。
  固定 Bearer 用于本机转发链路。ChatGPT 自定义 MCP 界面通过 OAuth 获取的是灵栖访问令牌。
  [添加自定义 MCP 服务](https://developers.openai.com/api/docs/guides/custom-mcp-server)
- 在使用支持 MCP Events 的 Work 对话里选择这个连接。插件发现应列出批准的事件，订阅的过滤参数为
  `plugin_id`、`account_id` 和 `chat_id`，均为精确值。官方文档列有 Work、Cloud 和工作区权限条件。
  [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events)

## 订阅边界和停止方式

- 同一个本机端口和 Bearer 是一个订阅主体。设备网关会核验并记录远端访问者，但给每个通过网关的调用方
  注入同一个服务 Bearer，MCP 端看不到远端账号或 OAuth 授权编号。在需要服务多个主体时，给每个主体独立的
  目标、端口、Bearer 和发布权限。若未来复用同一公开入口，网关需从已验签断言传入可信主体信息，
  MCP 服务再按主体隔离订阅，并在出站时复核该授权。
- 停止单个回调使用原始参数调用 `events/unsubscribe`。停止本机事件路由可撤销对应的本机规则、停用目标，
  或更换 Bearer 后更新发布服务。只撤销灵栖 OAuth、暂停或移除发布服务会关闭远端入站访问，
  已经保存的 Webhook 仍由设备直接发送，直到本机同时收回出站许可。
- 订阅默认有效 24 小时。短暂故障会重试，已收妥的队列可在重启后重试。发送失败后的补发保留事件 ID，
  供接收方去重。协议 `cursor` 为 `null`，订阅创建之前或事件尚未收妥时的消息由事件源决定能否补回。
- 回调地址、签名密钥和待发内容保存在本机加密状态中。发送前重新解析并校验回调地址，
  只向验证过且仍获本机许可的公网 HTTPS 地址投递。正文默认省略，获准的正文最多携带 16 KiB UTF-8；
  发送者标识省略。

本地验证入口为 `node --test tests/plugin-mcp-events.test.mjs`，使用假 DNS 和假回调，不访问 ChatGPT 或真实接收方。
