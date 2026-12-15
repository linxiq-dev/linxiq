# 插件事件主控适配器

设备端路由根据本地配置选择事件主控。插件提交来源和事件内容，目标、主控指令、执行程序及凭据均由设备所有者配置。适配器的会话键包含目标 ID、插件 ID、账号 ID 和聊天 ID。固定的 Codex 及 DSH 会话在首次选中时持久绑定到该来源。

主控接口为 `createControllerTarget({ directory, target })`，其中 `directory` 是设备本地的插件路由数据目录。调用 `await deliver(event, { signal })` 可以获取提交回执，也可用可选的 `signal` 取消尚未发出的事件。调用 `close()` 停止适配器。回执表示事件已被接收或进入运行队列。任务的最终结果在相应会话查看。路由层负责事件去重、持久队列和重试次数，适配器仅在确认可安全重试时返回 `error.retryable === true`。

## Codex

```json
{
  "id": "codex-inbox",
  "type": "codex",
  "threadId": "已有 Codex 线程的 ID",
  "cwd": "D:/workspace/project"
}
```

`executable` 可选，默认为 PATH 中的 `codex`。Windows 可以填写可信的 `codex.exe` 绝对路径。子进程以 JSONL stdio 通信，完成 `initialize` 后使用 `thread/resume` 或 `thread/start`，等待空闲，再调用 `turn/start`。固定线程需能由该进程以当前操作系统账号和 Codex 配置打开。`cwd` 可省略，恢复线程时使用该线程保存的目录，新建线程时使用插件数据目录。省略或留空 `threadId` 会为每个来源新建独立会话并保存映射；服务重启后按映射恢复。新线程尚无首轮记录时，Codex 可能尚未创建磁盘会话，适配器在确认自动分配的线程已不存在后为下一条事件建立新线程。固定线程始终使用配置给出的 ID。回执包含 `threadId` 和 `turnId`。 [Codex App Server 协议](https://learn.chatgpt.com/docs/app-server)

同一来源按顺序提交，前一轮完成后再开始下一轮。独立 stdio app-server 只知道自己进程中的运行状态。固定线程适用于已经写入 Codex 本地历史并由这个事件主控独占处理的会话。在另一个客户端同时编辑同一线程时，各进程不共享实时状态。

事件轮次使用只读沙盒和 `never` 审批策略，覆盖 shell、浏览器、桌面操作、插件、钩子、搜索等功能，并在启动或恢复线程时禁用其所在目录中的 MCP 服务。客户端拒绝 app-server 发出的权限请求及未知请求。外部内容作为 JSON 数据传入，可信处理规则同时交给 Codex 的开发者指令。若 Codex 未返回要求的审批和沙盒设置，事件提交中止。 [OpenAI Codex 的隔离请求实现](https://github.com/openai/codex/blob/main/codex-rs/tui/src/temporary_structured_request.rs)

在发送 `turn/start` 之前，临时连接失败或等候忙碌线程超时可由路由层重试。路由可通过 `queueWaitMs` 控制单次等待时长，等待超时后该尝试退出队列。发送之后遇到断线、超时或无效回执时，当前事件进入结果未知状态。前一轮的最终失败也不会作为重新投递的依据。

## ChatGPT Workspace Agent

```json
{
  "id": "workspace-inbox",
  "type": "workspace-agent",
  "agentId": "agtch_example",
  "tokenEnv": "LINXIQ_WORKSPACE_AGENT_TOKEN"
}
```

`agentId` 是已发布 Agent 的 API 触发 ID，`tokenEnv` 指向运行设备端进程的环境变量。适配器使用固定的官方 HTTPS API，并通过 `conversation_key` 恢复同一来源的对话。每次事件有稳定的 `Idempotency-Key`，因此连接失败、HTTP 408、429 和 5xx 可在原目标上使用同一键安全重试。HTTP 202 表示进入服务端持久队列，回执在 API 提供时包含 `conversationUrl` 和 `runId`。云端 Agent 的工具权限由 Workspace 管理员和 Agent 发布者配置。 [Workspace Agent 触发接口](https://learn.chatgpt.com/workspace-agents/trigger-runs)

## DSH

```json
{
  "id": "dsh-inbox",
  "type": "dsh",
  "executable": "/opt/linxiq/bin/linxiq-dsh",
  "args": ["plugin-event"],
  "device": "设备标识",
  "sessionId": "会话标识"
}
```

DSH 的适配器直接启动配置的可执行文件。标准输入是一行 JSON，包含 `requestId`、`device`、`sessionId` 和封装外部事件的 `text`。标准输出中的 JSON 必须包含相同的 `requestId` 和 `accepted: true` 才计为成功。只有接收端确认未提交且返回 `accepted: false, retryable: true` 的匹配回执才可重试。缺少确认、断线和退出保留结果未知状态。DSH 会话沿用 DSH 侧的权限设置。

## HTTPS Webhook

```json
{
  "id": "receiver-inbox",
  "type": "webhook",
  "url": "https://receiver.example/events",
  "secretEnv": "LINXIQ_WEBHOOK_SECRET"
}
```

请求体包含 `conversationKey`、`kind` 和 `event`。使用密钥环境变量计算 HMAC-SHA256，发送 `X-Linxiq-Signature: sha256=<hex>`。`X-Linxiq-Timestamp` 是 Unix 秒，签名覆盖下列原始 UTF-8 字节。

```text
<X-Linxiq-Timestamp>.<Idempotency-Key>.<请求体>
```

接收端可按原始请求体核验签名、检查时间窗口并以 `Idempotency-Key` 去重。事件字段来自外部聊天，接收端应将字段值当作数据处理。收到 2xx 即返回状态码。通用接收端是否支持幂等未知，发送后的失败交由设备所有者核实。

## 本地验证

运行 `node --test tests/plugin-controllers.test.mjs`。测试通过注入的 stdio 和 fetch 替代实际进程与网络，覆盖固定会话绑定、按聊天独立建会话、忙碌队列、权限拒绝、提交失联、云端幂等和签名。
