# 插件事件路由

插件把已观测到的事件交给本机路由器。路由器按本人配置的规则把事件交给本机目标，或保留在源设备，等待规则指定的 Agent 设备通过已鉴权连接拉取；给 AI 公司的由灵栖取走、送到公司。

## 事件和规则

- `publish(event, { fromPeer })` 接收 `eventId`、`pluginId`、`name`、`accountId`、`chatId`、ISO 格式 `timestamp`，以及可选 `text` 和 `senderId`。正文限制为 16 KiB。插件接入层负责校验事件名已在插件清单声明，使用来源提供的稳定事件 ID 和原始时间戳，过滤本人发出的消息、机器人消息和插件操作的回显。路由器另拒绝显式标记的自发、出站、机器人和回显事件。
- 规则必须填写 `id`、`pluginId`、`name`、`accountId`、`chatId`、`targetId` 和布尔值 `includeText`。插件、事件名、账号和会话精确匹配。可选 `contains` 按大小写敏感的普通子串匹配。可选 `senderId` 按稳定发送者 ID 精确匹配。重复的规则 ID 无效。
- 只有 `includeText: true` 的匹配规则才会保存和交付 `text` 与 `senderId`。过滤条件可以引用这两个字段。原始事件、凭据、附件和其他输入属性均被丢弃。
- 从另一设备收到的事件以 `{ fromPeer: true }` 交给目标路由器。此入口只匹配本机目标，事件沿用源设备提供的身份和 ID。

## 接口

`createEventRouter({ directory, rules, deliver, enabled, isTargetAuthorized })` 返回 `publish`、`poll`、`ack`、`status` 和 `close`。每个目录由一个运行中的路由器实例独占，调用者在可信账号的数据目录下为实例创建专用子目录。`rules` 可传数组或同步读取当前规则的函数。`enabled()` 和 `isTargetAuthorized(targetId, rule)` 同步返回布尔值。路由器在接纳、投递、对等拉取和确认时读取当前设置。调用者以运行时确认的设备身份、账号状态和授权作出判断。

| 调用 | 结果 |
| --- | --- |
| `await publish(event, { fromPeer })` | `{ accepted: true, queued }` 表示持久接纳。`reason: 'duplicate'` 和 `reason: 'unmatched'` 也返回 `accepted: true`，两者的 `queued` 都是 `0`。拒绝时 `accepted: false`，`reason` 为 `invalid`、`expired`、`disabled`、`full` 或 `storage`。`expired` 包括超过允许未来时钟偏差的事件。 |
| `await poll(peerId, { waitMs, signal })` | 从 `peer:<peerId>` 的当前授权范围拉取 `{ deliveryId, event }`。最长等待 25 秒，空队列、没有权限、取消或关闭时返回 `null`。`peerId` 来自传输层验证的 Agent 设备身份。 |
| `await ack(peerId, deliveryId)` | 当前授权设备确认自己已拉取的投递后返回 `true`。规则及设备授权仍有效且成功记录仍在审计保留范围内时，同一设备可重复确认。 |
| `await companyNext()` | 取下一条给 AI 公司（`company:<公司编号>`）的事件：`{ deliveryId, company, event }`，没有就是 `null`。灵栖自己来取，租约和重试同对等拉取。 |
| `await companySettled(deliveryId, taken)` | 公司收下了（`true`），或者永远不会收（`false`，记为失败）。没说的，租约到期后再给。 |
| `await status()` | 返回开关、存储错误和本机队列计数。 |
| `await close()` | 唤醒等待中的对等调用，尝试中止进行中的本机投递，并保留尚未开始的队列。 |

## 持久化和投递

同一插件、账号、会话、事件名及事件 ID 组成去重键。路由器在一次原子替换中写入去重凭据及全部匹配规则的投递任务。即使事件当时没有匹配规则，也会保存去重凭据，随后新增的规则只接收新事件。默认接受最近一小时的事件，允许一分钟未来时钟偏差。默认最多保存 128 条活动投递和 8192 条去重凭据。容量不足时整条事件由来源稍后重试。

对等拉取通常持有 30 秒租约。租约和投递 ID 都持久保存，未确认任务在租约到期后可再次拉取，始终使用同一投递 ID。接收端在任务已持久接纳、或确认此前已经持久接纳时回传 `ack`。交给目标设备的路由器时，`publish` 的 `accepted: true` 可以作为确认依据。对等任务随源事件的有效期到期。

本机路由器在调用 `deliver(targetId, event, deliveryId, { signal })` 前持久标记投递已开始。适配器成功返回表示目标已接纳。只有适配器能确认目标未接纳时才抛出 `retryable: true`，路由器会退避并用原投递 ID 重试。调用超时、未明确标记的失败，以及投递过程中的服务中断都记为结果未知，由运维或操作者核实。适配器应尊重 `AbortSignal`，在取消时及时停止或中断传输。

每条队列记录绑定匹配时的规则设置。规则修改、删除、禁用或目标撤权时，路由器清理旧任务。尚未完成的工作在重启、下一次操作及活动队列的定期检查中重新接受授权和期限检查。启动时无法解读持久状态将拒绝接纳并保留现有文件。

`plugin-events.json` 在活动投递记录中保留规则允许的必要事件字段。完成、过期、撤权或结果未知后移除该负载。去重凭据保存散列及有效期，最近 128 次终结审计保存投递 ID、时间和结果，成功的对等确认另外保存目标和规则散列。`status()` 仅返回汇总。账号侧数据目录仍需使用客户端自己的访问控制。
