# 在目标设备接收插件事件

`listenForPluginEvents` 使用当前 Agent 的已连接 Remote 控制端，按源设备的稳定 ULID 或 UUID 拉取事件。调用方为当前账号、Agent 主体和源设备提供独立的持久队列目录，传入目标设备批准的 `targets` 和 `rules`，并持有连接和中止信号。

监听器通过 `plugin:events` 调用源设备的 `events/next`，请求最长等待 20 秒。已收到的投递用 `{ fromPeer: true }` 交给本机目标路由，沿用源端事件 ID。设备间的二次转发由路由器阻止。来源规则控制发出的事件内容，目标设备可以进一步缩小白名单或移除正文。

本机路由持久接纳事件后，监听器调用 `events/ack`，只传原投递 ID。重复事件和当前没有任何目标规则的事件也会持久接纳。目标判定事件已过期时，监听器确认终止这条源投递。暂时过载、存储故障或连接中断会保留源设备上的未确认记录。当源端再次提供同一个事件时，目标路由用源事件身份持久去重。

持续失败时，重试间隔从 250 毫秒增长到 15 秒。中止信号结束本次拉取或重试等待，并关闭目标路由。目标路由保留尚未开始的本机任务，正在发送的任务按不确定结果处理。日志只记录通用运行状态。

测试通过替代控制连接和目标工厂验证拉取、确认与中止。确认断线测试使用真实临时文件验证接纳顺序和重投去重。

## 命令行

先用 `linxiq connect --as <名称>` 登录目标设备上的独立 Agent，再用 `linxiq plugin identity --as <名称>` 查询它的稳定设备 ID。源设备的事件规则将该 ID 填入 `targetId: "peer:<目标 Agent 的设备 ID>"`。在目标设备启动监听时，使用源设备在灵栖中的稳定设备 ID 和目标设备的配置文件。

```text
linxiq plugin listen <源设备ID> --config <目标配置.json> --as <名称>
```

目标配置包含 `targets` 和 `rules` 两个数组，支持带 UTF-8 BOM 的文件。队列位于当前 Agent 数据目录下，由 Remote 服务器、Agent 设备 ID 和源设备 ID 共同确定。同一 Agent 主控在同一个 Remote 只运行一个监听进程。独占锁在连接 Remote 之前取得，并在监听进程退出时释放。按 Ctrl+C 结束本次监听。

在运行灵栖的源设备上使用本机所有者方式配置和管理插件。

```text
linxiq plugin configure <配置.json>
linxiq plugin install <已签名包目录>
linxiq plugin status
linxiq plugin enable <插件ID>
linxiq plugin route <规则.json>
linxiq plugin ui
```

`plugin ui` 在终端打印本机会话链接，使用 `plugin ui --open` 可打开默认浏览器。会话在空闲 5 分钟后关闭，最多持续 30 分钟。升级前可按同一插件 ID 查看状态，`disable`、`remove`、`rollback`、`grant`、`revoke`、`unroute`、`approve` 和 `reject` 也可通过 `linxiq plugin` 执行。

签名方可运行 `linxiq plugin keygen <新目录>` 生成 `public.pem` 与 `private.pem`。私钥保存在插件包目录之外。本机信任配置使用公钥和预先选择的签名密钥 ID。

```text
linxiq plugin sign <包目录> --key-id <签名密钥ID> --key <private.pem>
```
