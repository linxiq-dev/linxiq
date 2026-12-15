# 微信插件设计方案（纯工具集 + MCP 标准订阅 + 内置无感知真人投递）

> **状态**：设计定稿（取代已废弃的 `plugin-multi-agent-hosting.md`）  
> **适用仓库**：`linxiq-wechat`（`main`） + `linxiq`（`feat/native-plugins`，遵循 `docs/design/plugins.md` 统一规则）

---

## 1. 定位与边界（严格收口）

### 1.1 一句话定位
**微信插件 = 给 Agent 使用的高保真微信 MCP 工具集与资源订阅源，不是 Agent 托管/编排系统。**

“回不回、什么时候回、回什么、用什么身份和记忆回”**全部归调用方 Agent 用其原生能力自行决定**；微信插件只做四件事：
1. **读工具——最大化信息面**：尽最大可能完整、无损地暴露微信客户端与本地离线数据库中的全部信息，不预先过滤，不丢弃原始字段。
2. **写工具——最大化操作面**：尽最大可能完整覆盖微信客户端可执行的所有操作，读写工具按宿主机规则严格分离。
3. **真人投递模拟——插件内部不可感知的基础设施**：打字延迟、多气泡拆分与节奏、连续发送合批/排节拍、真人插话退让全部内建在发送管线中，**不暴露任何可调参数**，调用方 Agent 无需也无法感知和配置。
4. **订阅——纯 MCP 标准订阅机制**：只走 MCP 标准 `resources/subscribe` + `notifications/resources/updated`（及 `list_changed`），不兼容不支持该标准的旧客户端，不做轮询工具、Webhook 或外部事件路由器降级。

### 1.2 明确砍掉的范围（同步从代码与文档清理）
- ❌ **Agent 编排与事件路由**：移除插件设置页中的「默认路由策略」「自定义会话路由」、移除插件内对路由规则与 `targetId` 的管理。
- ❌ **托管模式**：移除 `autonomous` / `copilot_draft` / `observe_only` / `paused` 等托管状态机。
- ❌ **人设与记忆系统**：移除 `PersonaProfile`、工作空间人设目录（`PERSONA.md`/`OWNER.md`）、记忆隔离分级、冷启动语言指纹抽样及本体集成。
- ❌ **自动回复决策与草稿两步确认流**：移除插件内 `wechat_prepare_text` / `wechat_send_message` 两步草稿流、业务 Inbox 决策（`no_reply`/`defer`/`escalate_human`）；写权限确认完全交给 `linxiq` 宿主机统一的 `plugin.write` / `plugin.action` 规则。
- ❌ **非标准事件消费降级**：不对微信暴露 `link_plugin_events` 轮询工具、Webhook 回调、本地自定义 `controllers`/`destinations` 转发。

### 1.3 极简化插件设置页（仅保留 3 项）
1. **本机微信实例**：列出发现的 1~N 个微信实例，每个实例仅一个「接入/断开」开关与驱动状态（离线 WAL 零扫描 / RunningState）。
2. **工具能力与低频模块开关**：读写开关及按需暴露模块（核心默认开启，通讯录/群管理/朋友圈/窗口导航按需开关）。
3. **宿主机统一区块**：由 `linxiq` 自动追加「可以执行写操作的 Agent（收回）」与「运行日志」，插件不再自建授权界面。

---

## 2. 读工具完整清单（最大化信息面 · 严格 `effect: "read"`）

### 2.1 通用返回契约与信息最大化原则
1. **严格只读**：以下所有工具声明 `effect: "read"`，绝不混入任何写操作，完全满足宿主机 `docs/design/plugins.md` 审核要求。
2. **`parsed` + `raw` 双轨无损输出**：
   - `parsed`：稳定结构化字段，方便 Agent 直接推理；
   - `raw`：原样保留数据库原始列（如 `local_id`, `server_id`, `server_seq`, `local_type`, `sub_type`, `status`, `upload_status`, `download_status`, `origin_source`, `source_xml`, `raw_xml`, `packed_info_parsed`, `extra_buffer_parsed`），仅对超大二进制转 `artifact_id` 引用，**不静默丢弃字段**。
3. **默认不预过滤**：
   - 会话列表允许包含隐藏会话、折叠群、公众号/服务号、系统通知号（支持可选过滤参数，默认尽量全返回或显式声明类别，不悄悄吞掉）；
   - 消息历史保留全部记录（含自己发出、对方发出、撤回、系统提示、拍一拍、未下载媒体），不做 `trigger_eligible` 过滤。
4. **零风控读取优先级**：优先 **0ms 离线 WAL + SQLCipher 只读直读**（已验证可解密微信 4.2.x 全部 20 个库，空闲 0 UIA 扫描）；仅对离线库未落盘的纯只读界面态（如当前打开会话 `sessions.current`、可见气泡引用 `inspect_visible`、未入库好友申请）按需执行只读 UIA；凡会触发客户端动作或落盘的操作（如下载原图、语音转文字、截屏）统一归入写侧 `wechat_media_write`。

### 2.2 读工具逐项清单（7 个只读域工具）

| 工具名 (`effect: "read"`) | Action | 暴露信息与关键字段 | 数据来源与实现方式 | 现状 |
| --- | --- | --- | --- | --- |
| **`wechat_accounts_read`** | `list` | 全部已发现/已接入微信实例：`account_id`, `wxid`, `source_account_id`, `nickname`, `alias`, `avatar_url`, `pid`, `logged_in`, `db_ready`, `wal_active` | Restart Manager + 进程树 + `contact.db` + `general.db` | 已有基础，待补多开与全字段 |
| | `self_profile` | 当前登录账号完整资料（昵称、微信号、头像、地区、签名、绑定状态、已解密库清单） | `contact.db` + `general.db` + `head_image.db` | 待从离线库补齐 |
| | `capabilities` | 已接入账号数、离线库健康度、可用工具/资源模板清单、驱动状态 | 插件运行时元数据 | 已有 |
| **`wechat_sessions_read`** | `list` | 全量会话：`chat_id(username)`, `peer_kind`, `display_name`, `remark`, `unread_count`, `unread_first_msg_srv_id`, `unread_first_pat_msg_local_id`, `last_clear_unread_timestamp`(已读水位), `last_timestamp`, `sort_timestamp`, `summary`, `draft`, `is_top`, `is_mute`, `is_hidden`, `at_me`, `last_msg_type/sub_type/ext_type`, `last_msg_sender`, `raw` | `session.db` (`SessionTable` + `SessionDraft` + `SessionRedTipsTable` + `SessionUnreadListTable_1` + `SessionUnreadStatTable_1`) + `contact.db` | 已有基础，需补全丢弃的 10+ 列与系统/隐藏会话 |
| | `get` | 单个会话完整状态、已读/未读边界、红点提示列表、当前草稿 | `session.db` 全表关联 | 待补齐 |
| | `unread` | 全部有未读数、未读 `@我` 或未读拍一拍的会话及对应首条未读游标 | `session.db` (`SessionUnreadListTable_1` / `SessionRedTipsTable`) | 已有简版，待补全字段 |
| | `drafts` | 所有会话当前未发送草稿文本与时间 | `session.db` (`SessionDraft` + `SessionTable.draft`)，可选叠加 UIA 当前输入框 | 待新增离线直读 |
| | `current` | 微信主窗口及子窗口当前打开的会话列表与状态 | 只读 UIA（仅在调用时按需读取） | 已有 |
| **`wechat_messages_read`** | `history` | 指定会话完整历史（支持 `before/after` 双向游标 `sort_seq`/`local_id`、时间范围、`limit`），每条含完整 18 类解码 + `raw` | `message_N.db` (`Msg_<md5>` + `Name2Id`) 离线 WAL 0ms 直读 | 已有基础，需补齐全部列与 18 类解码 |
| | `get` | 按 `message_id` / `local_id` / `server_id` 读取单条完整详情（含 `raw_xml`、`source_xml`、`packed_info_data`、关联媒体索引） | `message_N.db` + `hardlink.db` + `message_resource.db` | 已有 `db_message_get`（走旧导入层），需改直读离线 DB |
| | `context` | 围绕某条 `local_id` / `server_id` 读取前后各 N 条上下文 | `message_N.db` 游标区间查询 | 待新增 |
| | `search` | 跨全账号或指定会话全文搜索（支持关键词、发送者、时间段、消息类型 `kind` / `local_type` 过滤） | `message_fts.db` FTS 索引优先 + `message_N.db` 回退扫描 | 已有基础，需接入 `message_fts.db` 与多维过滤 |
| | `biz_messages` | 公众号/服务号推送文章、模板消息与完整卡片字段 | `biz_message_0.db` + `bizchat.db` 离线直读 | 待新增 |
| | `solitaire` | 群接龙记录与结构化条目 | `solitaire.db` 离线直读 | 待新增 |
| | `inspect_visible` | 返回当前可见消息区气泡的临时 `source_refs`（供需 UIA 定位的写操作使用） | 按需 UIA | 已有 |
| **`wechat_contacts_read`** | `list` | 全量联系人/群聊/企微联系人：`username`, `alias`, `nick_name`, `remark`, `description`, `flag`, `verify_flag`, `local_type`, `delete_flag`, `labels[]`, `big_head_url`, `small_head_url`, `head_img_md5`, `chat_room_notify`, `extra_buffer_parsed`, `raw` | `contact.db` (`contact` + `contact_label` + `biz_info` + `openim_*`) 离线 0ms 直读 | 已有简版（仅读 3 列），需开放全部列 |
| | `get` | 单个联系人/公众号/企微联系人完整详情（含朋友圈权限位、来源、标签、备注、头像） | `contact.db` + `head_image.db`（可选 UIA 补资料卡动态字段） | 已有 UIA 版，需补离线直读为主 |
| | `search` | 按昵称、备注、微信号、拼音/首字母、标签、描述搜索联系人 | `contact.db` (`contact_fts.db` + `remark_quan_pin` / `quan_pin` / `contact_label`) | 已有 UIA 版，需改离线直读 |
| | `labels` | 全部联系人标签列表及每个标签下的联系人列表 | `contact.db` (`contact_label` + `contact` 关联) | 待新增离线直读 |
| | `friend_requests` | 新的朋友申请列表（申请人、验证消息、来源、状态、时间） | 优先读离线 `fmessage`/通知库，兜底 UIA 好友申请页 | 已有 UIA 版，待补离线读取 |
| **`wechat_groups_read`** | `list` | 全部群聊清单（群 ID、群名、群主、成员数、公告摘要、免打扰、是否在群） | `contact.db` (`chat_room` + `chat_room_info_detail` + `contact`) | 待新增离线直读 |
| | `detail` | 群完整详情（群主、群状态、完整群公告文本 + XML + 发布人 + 发布时间、原始 `ext_buffer`） | `contact.db` (`chat_room` + `chat_room_info_detail`) | 待新增离线直读 |
| | `members` | 完整群成员列表（每个成员 `username`、群内昵称 `display_name`、全局昵称/备注、头像、角色/群主标识、邀请人） | `contact.db` (`chatroom_member` + `chat_room.ext_buffer` protobuf + `contact` 联表)，0 UIA 秒读 | 已有 UIA 版，需升级为离线 DB 主路径 |
| **`wechat_media_read`** | `resolve` | 严格只读解析某消息关联的图片/视频/语音/文件/表情本地落盘态（`on_disk` / `not_downloaded` / `expired`、原图/大图/缩略图分级、大小、md5；**不触发下载、不写入新文件**） | `hardlink.db` + `media_0.db` + `message_resource.db` + `emoticon.db` + 本地缓存目录只读扫描 | 已有部分解析函数，需打通全库只读索引 |
| | `artifact_metadata` / `artifact_read` | 只读已有 Artifact 的元信息与分片字节（`base64`） | 本地内容寻址仓库 `art_<sha256>` 只读 | 已有 |
| | `voice_text` | **仅离线只读**数据库已保存的语音转文字结果（若尚未转文字返回 `not_transcribed`；需 UIA 触发客户端转文字归入 `wechat_media_write`） | `media_0.db` / 消息表离线只读 | 需拆分离线只读与 UIA 触发写路径 |
| | `note_read` / `merge_read` / `link_detail` | **仅离线只读**解析微信笔记正文、合并转发嵌套消息树与链接卡片详情（提取内嵌文件落盘归入 `wechat_media_write`） | 离线 XML 递归解析（`49/19`, `49/24`, `49/5`） | 需补齐离线只读主路径 |
| | `screen_ocr` | 对已有 `artifact_id` 执行只读本地 Windows OCR（不触发截屏落盘；截屏动作归入 `wechat_media_write`） | 本地 Windows Media OCR 只读计算 | 已有 |
| **`wechat_moments_read`** | `list` / `get` / `count` | 朋友圈动态列表与详情：发布人、发布时间、完整正文、位置、全部配图/视频 URL 与本地缓存、**完整点赞人列表**、**完整评论与回复树**、`raw_xml` | **`sns\sns.db` 离线 0ms 直读**（纯只读不触发刷新；需打开朋友圈拉新由写侧 `wechat_window_write(navigate="moments_open")` 触发） | `sns.db` 已可解密，需直接接入查询（替代旧 `owner_plaintext_export`） |
| | `favorites_list` / `favorites_get` | 微信收藏夹列表与详情（笔记/链接/图片/文件/聊天记录/语音及附件） | **`favorite\favorite.db` + `favorite_fts.db` 离线直读**，兜底 UIA | `favorite.db` 已可解密，需直接接入查询 |

### 2.3 消息类型全覆盖解码矩阵（`wechat_messages_read`）

`parser.rs` 需从当前简版升级为 **18 类全覆盖结构化解析器**，同时所有类型统一保留 `raw_xml` 与 `source_xml`：

| `local_type` / `AppMsg type` | 规范 `kind` | 必须提取的结构化字段（`parsed`） | 原始字段保留（`raw`） |
| --- | --- | --- | --- |
| `1` | `text` | `text`, `mentions[]`（从 `source` `<atuserlist>` 解出所有被 `@` 的 `wxid`）, `is_at_all` | `source_xml`, `message_content` |
| `3` | `image` | `md5`, `length`, `hd_length`, `width`, `height`, `cdn_url`, `local_variant` (`original`/`large`/`thumb`/`not_downloaded`), `artifact_id?` | `raw_xml`, `packed_info` |
| `34` | `voice` | `duration_ms`, `voice_format`, `client_msg_id`, `transcript?`, `media_available` | `raw_xml`, `media_0.db` 引用 |
| `42` | `contact_card` | `username`, `nickname`, `alias`, `cert_flag`, `is_official`, `province`, `city`, `sign`, `avatar_url` | `raw_xml` |
| `43` | `video` | `duration_sec`, `length`, `width`, `height`, `md5`, `thumb_available`, `video_available` | `raw_xml`, `packed_info` |
| `47` | `emoji` | `md5`, `cdn_url`, `width`, `height`, `product_id`, `desc`（关联 `emoticon.db`） | `raw_xml` |
| `48` | `location` | `latitude(x)`, `longitude(y)`, `scale`, `label`, `poi_name`, `poi_id`, `city` | `raw_xml` |
| `49 / 5` | `link` | `title`, `description`, `url`, `thumb_url`, `source_username`, `source_display_name` | `raw_xml` |
| `49 / 6`, `49 / 74` | `file` | `filename`, `file_ext`, `size_bytes`, `md5`, `download_status` (`on_disk`/`not_downloaded`/`expired`), `expire_at?` | `raw_xml`, `packed_info` |
| `49 / 19` | `merged_chat` | `title`, `desc`, `items[]`（递归解析 `<recorditem>` 每一条子消息发送者、时间、类型、正文） | `raw_xml` |
| `49 / 24` | `note` | `title`, `desc`, `items[]`（正文段落与附件列表） | `raw_xml` |
| `49 / 33`, `49 / 36` | `mini_program` | `app_id`, `username`, `page_path`, `title`, `description`, `source_display_name`, `type` | `raw_xml` |
| `49 / 51` | `channels_feed` | `feed_type`（视频/直播）, `object_id`, `nickname`, `description`, `media_count` | `raw_xml` |
| `49 / 57` | `quote` | `text`, `mentions[]`, `quoted: { server_id, local_type, sender_username, sender_display_name, parsed_content, raw_content }` | `raw_xml`, `source_xml` |
| `49 / 2000` | `transfer` | `pay_subtype`（`transfer_out`/`received`/`refunded`/`expired`）, `amount_text`, `memo`, `transaction_id`, `transfer_id`, `begin_time`, `invalid_time` | `raw_xml` |
| `49 / 2001` | `red_packet` | `sender_title`, `receiver_title`, `scene_id`, `pay_msg_id`, `native_url`, `status_hint` | `raw_xml` |
| `50` | `voip` | `media_type` (`voice`/`video`), `outcome`（接通/未接/已取消/已拒绝）, `duration_sec?` | `raw_xml` |
| `10000`, `10002` | `system` / `revoke` / `pat` | 细分 `sub_kind`: `revoke`（`revoked_server_id`, `replace_msg`）、`pat`（`from_user`, `patted_user`, `template`）、`group_event`（入群/移出/改群名/群主转让）、`system_notice` | `raw_xml`, `message_content` |
| 其它未知类型 | `raw_unknown` | `local_type`, `app_type?`, `title_hint?`, 原文完整透传不截断 | 完整 `raw_xml` / `message_content` |

---

## 3. 写工具完整清单（最大化操作面 · 严格 `effect: "write"`）

### 3.1 通用安全与确认规则（对齐 `linxiq` `7860bdb` 一条规则）
1. **严格分离（对自身完全一致）**：全部状态变更、客户端 UI 触发（含触发媒体下载/语音转文字/截屏）以及本地文件/Artifact 落盘操作一律归入 `effect: "write"` 工具，读工具零副作用，确保 100% 通过插件安全审核。
2. **两级确认语义（由宿主机统一执行，插件只在清单声明）**：
   - **常规写工具**（`effect: "write"`）：Agent 首次调用微信插件写工具时，由宿主机在账号网页端问本人一次（`plugin.write`），通过后常驻生效直至撤销。**撤回消息（`message_recall`）归属常规 `plugin.write`**（因微信撤回仅约 2 分钟窗口，若每次等待网页确认会错过窗口）。
   - **高危不可逆工具**（`effect: "write", approval: "each"`）：删消息、删会话、删好友、踢人、退群、删朋友圈评论、删收藏、发起音视频通话，每次调用都在宿主机展示完整参数由本人确认（`plugin.action`）。
3. **禁止假降级 & 禁止盲目重发**：原生引用与 `@` 失败时直接报错不降级为伪文本；所有写工具返回 `operation_id` 与终态 `verified | uncertain | failed_not_executed | yielded_to_owner | interrupted_by_inbound`，并保留 `wechat_send(action="status")` 供按 `operation_id` 核对回执。

### 3.2 写工具逐项清单（9 个写域工具）

| 工具名 (`effect: "write"`) | 确认级别 | Action | 功能说明 | 实现方式 | 现状 |
| --- | --- | --- | --- | --- | --- |
| **`wechat_send`** | `plugin.write`（首次一次） | `text` | 发文本消息（短/长文本统一入口，**内置不可感知真人投递层**） | `UIValuePattern` + `PostMessageW(VK_RETURN)` 0ms 后台发送 + WAL 回执 | 已有（需接入真人投递层、移除 `prepare_text`/`commit_text`） |
| | | `image` | 发单张或多张图片（传 `artifact_ids`） | Artifact 落盘 → 剪贴板/拖拽/文件选择 + 后台发送 | 已有 |
| | | `files` | 发单/多个文件（传 `artifact_ids`） | 同上 | 已有 |
| | | `voice` | 转发已有语音文件 | 已有 `media.forward_voice` | 已有 |
| | | `quote` | 原生引用回复指定消息（可附带 `targets` 同时 `@`） | UIA 气泡右键引用 + 0ms 输入发送 | 已有 |
| | | `mention` | 群聊原生 `@` 一人或多人（`targets[]` + `text`） | `MentionPopover` 原生选择 + 0ms 输入发送 | 已有 |
| | | `status` | 按 `operation_id` 查发信回执（含 `uncertain` 对账） | 本地命令账本 + 离线 WAL 核验 | 已有 |
| **`wechat_media_write`** | `plugin.write` | `artifact_upload` | 导入/分片上传待发媒体字节落盘，返回 `artifact_id`（`import` / `start` / `chunk` / `finish`，上限 25 MiB） | 本地内容寻址仓库 `art_<sha256>` 写入 | 已有（从原 `wechat_media` 拆出归写侧） |
| | | `download` / `save` | 对本地未下载或需导出的原图/视频/文件/表情，触发客户端下载并落盘为 `artifact_id` | UIA 气泡操作 + Artifact 落盘（含 `image_original`/`video_save`/`file_save`/`emoji_save`/`export`） | 已有（从读侧迁入写侧） |
| | | `voice_transcribe` | 触发微信客户端 UIA 对语音消息执行转文字并返回文本 | UIA 气泡右键转文字 | 已有（从读侧迁入写侧） |
| | | `note_files` / `merge_files` | 触发客户端提取微信笔记/合并转发中的内嵌附件并落盘为 `artifact_id` | UIA 提取 + Artifact 落盘 | 已有（从读侧迁入写侧） |
| | | `screen_capture` | 截取当前微信消息区画面并落盘为 `artifact_id`（供 `wechat_media_read(screen_ocr)` 使用） | GDI 截屏 + Artifact 落盘 | 已有（从读侧迁入写侧） |
| **`wechat_message_write`** | `plugin.write` | `forward_one` / `forward_multiple` / `forward_merged` / `forward_separate` | 单条/多条/合并/逐条转发消息到指定目标会话 | UIA 多选与转发弹窗 | 已有 |
| | | `favorite` | 收藏指定消息 | UIA 气泡右键收藏 | 已有 |
| | | `poke` | 拍一拍指定联系人或群成员 | UIA 头像双击 | 已有 |
| | | `recall` | 撤回消息（微信约 2 分钟窗口，故走常规 `plugin.write` 而非每次确认） | UIA 气泡右键撤回 | 已有（从高危降级归入常规写） |
| **`wechat_session_write`** | `plugin.write` | `open` / `return_main` | 打开/切到指定会话、返回主会话列表 | UIA 会话切换 | 已有 |
| | | `mark_read` | **将指定会话标为已读**（消除未读红点） | 后台打开/右键「标为已读」并校验 `session.db` `unread_count == 0` | **需新增** |
| | | `mark_unread` | 标为未读 | UIA 会话右键菜单 | 已有 |
| | | `pin` / `mute` / `hide` | 置顶/取消置顶、消息免打扰开关、隐藏/折叠会话 | UIA 会话右键菜单 | 已有 |
| | | `draft_write` / `draft_clear` / `quote_remove` | 写入草稿、清空草稿、移除当前引用条 | UIA 输入框操作 | 已有 |
| | | `subwindow_open` / `subwindow_close` | 独立打开/关闭聊天子窗口 | UIA 窗口管理 | 已有 |
| **`wechat_contact_write`** | `plugin.write` | `friend_add` | 按微信号/手机号搜索并发送好友申请 | UIA 添加朋友流程 | 已有 |
| | | `friend_accept` | 通过好友申请（可选设置备注/标签/权限） | UIA 新的朋友流程 | 已有 |
| | | `remark` / `tags` / `permissions` | 修改备注名、设置/编辑标签、修改朋友权限 | UIA 联系人资料页 | 已有 |
| **`wechat_group_write`** | `plugin.write` | `create` | 选定多人发起建群 | UIA 发起群聊流程 | 已有 |
| | | `invite` | 邀请联系人入群 | UIA 群聊设置 `+` | 已有 |
| | | `name` / `remark` / `announcement` / `my_nickname` | 修改群聊名称、群备注、发布/修改群公告、修改我在本群的昵称 | UIA 群聊设置面板 | 已有 |
| **`wechat_moments_write`** | `plugin.write` | `like` / `unlike` | 朋友圈点赞 / 取消点赞 | UIA 朋友圈窗口 | 已有 |
| | | `comment` / `reply_comment` | 朋友圈评论 / 回复他人评论 | UIA 朋友圈窗口 | 已有 |
| | | `publish` | **发朋友圈**（纯文字或图文，传 `text` + 可选 `artifact_ids` + 可见范围） | UIA 朋友圈发表弹窗 | **需新增** |
| **`wechat_window_write`** | `plugin.write` | `show` / `minimize` / `maximize` / `restore` | 控制微信主窗口显示、最小化、最大化、恢复 | Win32 / UIA | 已有 |
| | | `navigate` | 切换左侧导航栏（`files`/`search`/`video`/`stories`/`mini_program`/`phone`/`settings`/`contacts`/`favorites`/`moments_open`/`moments_close`） | UIA 侧栏导航 | 已有 |
| **`wechat_danger_write`** | `approval: "each"`（高危每次确认） | `message_delete` | 删除消息 | UIA 气泡右键 | 已有 |
| | | `session_delete` | 删除会话及本地聊天记录 | UIA 会话右键 | 已有 |
| | | `contact_delete` | 删除好友 | UIA 联系人资料页 | 已有 |
| | | `group_remove` / `group_quit` | 移出群成员 / 退出群聊 | UIA 群设置 | 已有 |
| | | `moments_delete_comment` / `favorites_delete` | 删除朋友圈评论 / 删除收藏条目 | UIA 朋友圈/收藏夹 | 已有 |
| | | `call_voice` / `call_video` | 发起语音/视频通话 | UIA 聊天工具栏 | 已有 |

---

## 4. MCP 标准 Resource 与订阅设计（零轮询/Webhook 降级）

严格遵循 MCP 最新标准规范（`resources/list`、`resources/templates/list`、`resources/read`、`resources/subscribe`、`resources/unsubscribe`、`notifications/resources/updated`、`notifications/resources/list_changed`）。不支持 MCP Resource Subscription 的旧客户端不予考虑，**不再提供自定义轮询工具或 Webhook 兼容层**。

### 4.1 URI 命名与地址空间
为天然支持同一灵栖账号下多台设备均安装微信、且每台设备多开微信号，采用两层透明 URI 映射：
- **Agent 看到的全局 URI**（由 `linxiq` `local-mcp.js` 暴露）：`wechat://<deviceId>/<path>`
- **插件进程内部 URI**（由 `linxiq-wechat` 处理）：`wechat:///<path>`
- 宿主机 `plugins/host.js` 在转发 `resources/*` 时自动完成 `<deviceId>` 前缀剥离与回填，插件无需感知设备 ID。

### 4.2 Resource 清单与模板

| 类型 | URI / Template | `mimeType` | 返回内容（`resources/read`） | 触发 `updated` 的条件 |
| --- | --- | --- | --- | --- |
| 静态 | `wechat://<deviceId>/accounts` | `application/json` | 全部已接入微信实例列表、登录态、离线库健康状态 | 微信实例启动/退出/登录/登出/设置开关变更 |
| 静态 | `wechat://<deviceId>/<accountId>/sessions` | `application/json` | 该账号全量会话快照（含未读数、已读水位、最新摘要、草稿、红点） | `session.db-wal` 变更导致任意会话变化 |
| 静态 | `wechat://<deviceId>/<accountId>/unread` | `application/json` | 当前全部未读会话 + 每会话未读消息完整解析列表（`parsed + raw`） | `session.db-wal` / `message_N.db-wal` 产生新未读或已读清零 |
| 静态 | `wechat://<deviceId>/<accountId>/contacts` | `application/json` | 通讯录摘要与标签索引、好友申请变动计数 | `contact.db-wal` 变更 |
| 静态 | `wechat://<deviceId>/<accountId>/groups` | `application/json` | 全部群聊及最新群公告摘要 | `contact.db-wal` (`chat_room` / `chat_room_info_detail`) 变更 |
| 静态 | `wechat://<deviceId>/<accountId>/moments` | `application/json` | 朋友圈最新时间线快照（含点赞与评论） | `sns.db-wal` 变更 |
| 模板 | `wechat://<deviceId>/{accountId}/chats/{chatId}` | `application/json` | 指定会话完整状态 + 最近 N 条消息（全 18 类解码 + `raw`）+ 群公告（若群聊） | 该会话 `Msg_<md5>` 新增消息、撤回、草稿变化或已读水位变化 |
| 模板 | `wechat://<deviceId>/{accountId}/chats/{chatId}/messages` | `application/json` | 该会话最新增量消息窗口（带 `sort_seq` / `local_id` 游标） | 仅该会话新增/修改/撤回消息时触发 |
| 模板 | `wechat://<deviceId>/{accountId}/contacts/{username}` | `application/json` | 指定联系人完整档案与 `raw` 字段 | 该联系人行在 `contact.db` 变更 |
| 模板 | `wechat://<deviceId>/{accountId}/groups/{chatId}` | `application/json` | 指定群聊完整成员列表、群主与公告 | 该群成员或公告变更 |
| 模板 | `wechat://<deviceId>/{accountId}/media/{artifactId}` | 动态真实 MIME | 媒体文件二进制 `blob`（Base64） | 不可变内容寻址对象，不触发更新 |

> **关键设计**：`{chatId}` 统一采用微信原生稳定 `username`（如 `wxid_xxx`、`12345@chatroom`、`filehelper`），彻底淘汰基于显示昵称编码的 `session:<display_name>`，避免好友改备注/改昵称导致订阅 URI 失效！

### 4.3 端到端订阅与推送链路（4 跳贯通 · 宿主机核心改动预警）

> **改动面说明（已确认）**：当前 `linxiq` 宿主机完全不支持 MCP `resources/*` 转发（`local-mcp.js` 仅声明 `capabilities.tools`，`runner.js`/`host.js`/`main.mjs`/`agent-links.js` 均无资源与服务端推送帧转发）。**M2 属于 `linxiq` 宿主机核心架构级改动**，需单独排期并配套独立单元/集成/断线泄漏回归测试，不得低估改动面；同时维持原决策，不做轮询/Webhook 降级。

```text
[linxiq-wechat (Rust)]
  WAL watcher (message_N / session / contact / sns / favorite)
    → 300ms 事务级去抖 + 差异计算命中已订阅 URI 集合
    → stdout 发送 JSON-RPC Notification: notifications/resources/updated { uri }
        │ (stdio)
        ▼
[linxiq 被控端: plugins/runner.js → plugins/host.js]
  • host.js 维护订阅引用计数表 uri → Set<peerId>（多 Agent 订阅同一 URI 时插件只订一份）
  • 校验 OAuth「使用插件」权限 & 实例接入开关；peer 断开时 (onPeerClosed) 自动清理并向插件 unsubscribe
  • 将插件本地 URI 补全为 wechat://<deviceId>/<path>
        │ (已有认证 E2E 远端通道 WebRTC / Relay 推送帧)
        ▼
[linxiq 主控端: main.mjs / agent-links.js → local-mcp.js]
  • local-mcp.js 在 initialize 返回 capabilities.resources = { subscribe: true, listChanged: true }
  • 透传 resources/list, resources/templates/list, resources/read, resources/subscribe, resources/unsubscribe
  • 收到远端推送帧后，精准扇出给订阅了该 URI 的 local-mcp.js 实例，直接写 stdout:
    {"jsonrpc":"2.0","method":"notifications/resources/updated","params":{"uri":"..."}}
        │ (stdio / Streamable HTTP)
        ▼
[支持 MCP Subscriptions 的 Agent 客户端]
  收到 updated 通知 → 原生调用 resources/read 或 wechat_messages_read → 自主决策
```

### 4.4 内部防抖与通知纪律
- 微信写入一条消息通常会连续触发 `message_0.db-wal`、`session.db-wal`、`message_fts.db-wal` 多次文件事件；插件内部 `watcher.rs` 做 **250~400ms 文件系统事务合批**，再增量 diff 受影响的 URI，单条消息只发出 1 次 `notifications/resources/updated`。
- 推送 `notifications/resources/updated` **包含真人自己手机发出的消息与撤回**（因为 Agent 可能需要感知最新上下文）；是否回复由 Agent 自己看 `direction` 字段判断。
- 断线重连后，订阅关系不跨会话幽灵残留（随 `onPeerClosed` 释放），Agent 重连后重新 `resources/subscribe` 并 `resources/read` 对齐最新状态即可。

---

## 5. 真人投递模拟：插件内部不可感知的基础设施

### 5.1 核心约束：对调用方完全透明
- **零参数暴露**：`wechat_send` 的 JSON Schema **不包含** `delay_ms`、`split`、`bubbles`、`typing_speed`、`humanize`、`yield` 等任何控制字段。
- **不可关闭、不可感知**：Agent 只管传入要发的业务内容（例如 `text`），插件内部的 `human_delivery` 管线自动以最接近真人的节奏与物理交互完成投递。

### 5.2 内部五段式投递管线（`src/human_delivery.rs` + `src/anti_risk.rs`）

```text
Agent 调用 wechat_send(text / quote / mention / image / files)
   │
   ▼ 1. 账号与会话级串行排入 PerChatSendQueue（按 account_id + chat_id 严格 FIFO）
   │
   ▼ 2. 真人插话退让检查（Human Auto-Yield Gate）
   │    • 检查离线 WAL：该会话近期是否出现非插件发出的 outbound 消息（机主手机/PC 亲自回复）
   │    • 检查 Win32 GetLastInputInfo：机主此刻是否正在微信窗口打字
   │    • 若处于机主接管滑动冷却期（约 3 分钟，带小幅随机抖动 150~210 秒；机主每发一条新消息重新计时）：
   │      **不排队、不等待、不发送**，立即返回：
   │      { status: "yielded_to_owner", retry_after_seconds: <剩余秒数>, sent_segments: 0 }
   │      由调用方 Agent 自行决定是否稍后重试或放弃
   │
   ▼ 3. 发送侧短窗合批与自然阅读补偿（Coalesce & Reading Pace）
   │    • 若同一会话在极短时间窗内连续排队多条文本发送，统一按顺序排节拍，绝不瞬时连炸
   │    • 读取该会话最新入站消息时间戳与字数：若距入站时间短于自然阅读时长
   │      （对数正态分布：base 1.2~3.8s + inbound_chars * 35~55ms，上限 ~10s），自动补足剩余阅读停顿
   │    • 若 Agent 自己已思考超过阅读时长，阅读补偿为 0（不额外拖慢）
   │
   ▼ 4. 自动多气泡自然拆段（Zero-Config Smart Splitting + 结构化内容保护）
   │    • 短文本（<= ~85 字且无多段空行）：直接单气泡发出
   │    • 较长口语文本：按自然段落（\n\n）或句末标点（。！？!?）自动拆为 2~4 个自然气泡
   │    • **结构化与正式内容保护（严禁硬拆）**：
   │        - 清单 / 编号列表（如 `1.`、`2.`、`-`、`•`、`（一）` 等连续条目）、表格（`|...|` 或对齐列）、
   │          收货/通讯地址块、成段正式文本/通知公告：**绝不按句末标点硬拆**；仅在明确空行段落边界拆分或整段保持完整
   │        - 原子保护块：代码块（```）、URL、文件路径、带原生引用/艾特的首段绝不劈断
   │    • 超长文本（>1500 字）：沿用现有分段策略（优先按空行段落切分），每段保持自然节拍
   │
   ▼ 5. 逐气泡打字节奏 + 中途打断检测 + 0ms 后台发送
        • 每气泡前按字数施加对数正态打字停顿（等效中文 ~4.5~7.5 字/秒 + 随机抖动，单气泡封顶防 MCP 超时）
        • 气泡间隙实时复检 WAL：
            - 若机主手机/PC 突然插话 → 立即中止剩余未发气泡、激活/重置约 3 分钟（150~210s）滑动冷却，
              并立即返回 { status: "yielded_to_owner", retry_after_seconds: <剩余秒数>, sent_segments: <已发段数>, total_segments: <总段数> }
            - 若对方同一会话突然补发新消息 → 立即中止剩余气泡并返回
              { status: "interrupted_by_inbound", sent_segments: <已发段数>, total_segments: <总段数> }
        • 通过现有 WritePacer（账号级 60s 滚动限流）+ 0ms 后台发送（UIValuePattern + PostMessageW）
          + 离线 WAL 回执核验落盘
```

### 5.3 关键工程细节（避免超时与破坏体验）
1. **机主插话退让的明确非阻塞语义**：
   - 滑动冷却窗为 **约 3 分钟（`150~210` 秒随机抖动）**，机主每在该会话发送一条新消息即重置计时器；
   - 冷却期内新来的 `wechat_send` **不排队、不阻塞等待、不触发发送**，直接快速返回 `{ status: "yielded_to_owner", retry_after_seconds, sent_segments: 0 }`；
   - 气泡发送中途检测到机主插话时，已发出的气泡如实上报 `sent_segments`，未发出的剩余气泡立刻取消不重发，同样返回 `yielded_to_owner` 与 `retry_after_seconds`；
   - 退让状态严格按 `(account_id, chat_id)` 隔离，机主在会话 A 插话不影响会话 B 正常发送。
2. **严格控制在 MCP 工具调用超时预算内**：单次 `wechat_send` 总拟真停顿设置内部硬上限（例如短回复总停顿 `1.5~8s`，多气泡累计不超过 `22s`，远低于 `linxiq` 工具调用默认超时），确保既像真人、又绝不因等待导致调用超时进入 `uncertain`。
3. **仅对纯文本聊天启用智能拆气泡**：图片/文件/转发/引用单条均按原子操作执行，仅保留自然的发送前停顿与相邻操作节奏，不破坏媒体顺序；结构化内容（清单/编号列表、表格、地址、成段正式文本、代码块、URL）遵循只按段落边界或整段保护策略。
4. **机主接管判定零误判**：所有插件自己发出的消息均写入 `anti_risk::record_outbound_text`（按 `(account_id, chat_id, text_hash, ts)` 登记，后续升级按 `local_id/server_id` 精确登记），离线 WAL 只有检测到**未登记的新 `outbound` 消息**（且非系统撤回/拍一拍）才判定为机主亲自发言并触发退让。
5. **反风控协同**：与现有 `anti_risk.rs`（`WritePacer`、安全重登提示检测、零禁用 PE 符号）完全共用底层熔断器；任何风控提示立即阻断全账号写操作。

---

## 6. 多微信号接入与隔离方式（1~N 开，默认支持 4 开）

### 6.1 无注入多实例精确发现（严守 0/12 禁用 PE 符号）
借鉴 `wechat-auto` 多开实战经验，全程零内存写入：
1. **主窗口枚举与评分去重**：`EnumWindows` 筛选 `Weixin.exe` 顶层窗口，忽略 `<480×320` 的辅助/托盘壳，每个 PID 仅保留最高分主窗（`mmui::MainWindow`）。
2. **Restart Manager 持锁关联**：对微信数据根目录下所有账号子目录的 `db_storage/session/session.db`（兜底 `contact.db`）调用 Windows **Restart Manager**（`RmStartSession` / `RmRegisterResources` / `RmGetList`，`ERROR_MORE_DATA` 有界重试且出错 fail-closed），再通过 `CreateToolhelp32Snapshot` 沿进程树上下追踪至多 32 层（兼容微信 4.x 子进程持锁），精确配对 `PID ↔ 账号数据目录`。
3. **防 PID 复用与登录态确认**：
   - 每个实例以四元组锚定：`InstanceRef { pid, hwnd, process_started_filetime, instance_epoch }`；
   - 文件锁仅证明进程归属数据目录，**不等于已登录**；必须经只读 UIA 检查语义根窗口类（`mmui::MainWindow` = 已登录，`mmui::LoginWindow` = 未登录阻塞）。

### 6.2 五维强隔离设计
1. **规范身份隔离**：
   - 微信 4.x 数据目录带随机 4 字符后缀（如 `wxid_abc_7ab6`）。建立持久化映射 `wxid → canonical_account_id`（`wechat-account:<wxid>`），保留随机目录名为设备本地 `source_account_id`；
   - 聊天标识 `chat_id` 全面统一为微信原生 `username`（`wxid_xxx` / `xxx@chatroom` / `filehelper`），不再依赖可变显示昵称。
2. **密钥与缓存目录隔离**：
   - 密钥：`%LOCALAPPDATA%\linxiq-wechat\wechat-keys\<wxid>_<hash>\keys.json`；
   - 解密快照缓存：`%LOCALAPPDATA%\linxiq-wechat\cache\<dir_name>\`；
   - Artifact 仓库按 `sha256(account_id)` 分桶，杜绝跨号访问媒体文件。
3. **WAL 监听与 MCP 订阅隔离**：
   - 每个已接入 `account_id` 独立 WAL `watcher` 与增量游标；
   - 所有 Resource URI 强制包含 `<accountId>`，订阅 A 号绝不会收到 B 号的变更通知。
4. **投递队列与限流隔离**：
   - 每个 `account_id` 独立 `WritePacer`（60s 滚动限流互不连坐）；
   - 每个 `(account_id, chat_id)` 独立 `PerChatSendQueue` 与真人插话退让状态；
   - 每次 0ms 发送前校验 `target.hwnd` 与 `target.pid` 精确匹配对应 `account_id` 的 `InstanceRef`，**物理上杜绝发错微信号**。
5. **显式接入控制**：
   - 新启动的第 2/3/4 个微信实例默认仅展示为「未接入」，用户在插件设置页开启对应实例开关后才对其暴露工具与 Resource。

---

## 7. 与现有代码的差距分析

| 维度 | 现有代码现状 | 目标方案要求 | 关键改造点 |
| --- | --- | --- | --- |
| **工具读写边界** | `linxiq-wechat/src/tool_router.rs` 共 8 个工具，仅 `wechat_send` 为 `write`，其余 7 个标为 `read` 却混含大量写操作（违反宿主机 `7860bdb` 审核红线） | 读（7 纯只读工具，零落盘/触发副作用）与写（9 写工具，含独立 `wechat_media_write`；`recall` 归常规 `plugin.write`，其余高危归 `wechat_danger_write` 标 `approval: "each"`）100% 严格分离 | 重构 `tool_router.rs`、`catalog.json`、同步更新 `scripts/sync-driver.mjs` 与打包清单 |
| **读信息面覆盖** | `db/mod.rs` 仅查 3 个库（`session`/`contact`/`message_0`），丢弃 `SessionTable` 10+ 列、`contact` 大量列、`Msg_<md5>` 的 `server_id`/`source`/`packed_info`；`parser.rs` 仅解 ~8 类消息；`sns.db`/`favorite.db`/`message_fts.db`/`hardlink.db` 已解密但未直读 | 开放全部已解密库直读（含群公告、群成员、标签、草稿、已读水位、朋友圈、收藏、公众号、接龙），18 类消息全结构化解码 + `raw` 无损透传，不预过滤 | 扩展 `src/driver/windows/db/{mod,parser}.rs`，新增 `contact_ext`/`group`/`sns`/`favorite`/`media_index` 只读查询 |
| **写能力缺口** | 124 个操作已覆盖绝大部分能力，但缺少 `mark_read`（标已读）与 `moments.publish`（发朋友圈），且保留着废弃的两步草稿 `prepare_text`/`commit_text` | 补齐 `mark_read` 与 `moments.publish`，移除两步草稿审批流，独立 `wechat_media_write` 承接全部媒体落盘与 UIA 触发操作 | 扩展 `windows_connector/workflows/native.rs` 与 `catalog.json`，删除旧草稿审批死代码 |
| **订阅与通知机制** | `linxiq-wechat` 走自定义 `plugins/emit`；`linxiq` 宿主机 `local-mcp.js` / `host.js` / `runner.js` **均未实现** MCP `resources/*` 与 `notifications/resources/updated` | 四跳全链路原生实现 MCP 标准 `resources/list`/`templates/list`/`read`/`subscribe`/`unsubscribe` + `notifications/resources/updated`，移除微信侧轮询/路由依赖 | 改造 `linxiq`（`runner.js`、`host.js`、`main.mjs`、`agent-links.js`、`local-mcp.js`）与 `linxiq-wechat`（`protocol.rs`、`watcher.rs`） |
| **真人投递模拟** | 仅在 `anti_risk.rs` 有 `pre_submit_pause_ms`、`WritePacer` 与 `GetLastInputInfo` 避让；无阅读延迟补偿、无自动多气泡拆分、无 WAL 真人插话自动退让 | 内置不可感知的五段式 `human_delivery` 管线（零暴露参数） | 新增 `linxiq-wechat/src/human_delivery.rs` 并接入 `sender/windows.rs` 与 `windows_connector` 发送出口 |
| **多微信实例** | 数据结构与密钥缓存已按 `account_id` 区分，但进程发现偏单实例假设，`chat_id` 仍混用昵称编码 `session:<name>` | 2~4 开无注入精确隔离（Restart Manager + 32 层进程树 + `InstanceRef` + 原生 `username` `chat_id` + 账号级独立队列/限流） | 升级 `src/driver/windows/account_lock.rs`、`db/mod.rs`、`semantics.rs` |
| **设置页与残留编排** | `src/settings.rs` 含 `routing`、`chat_routes`、`auto_read_unread` 等路由/托管配置项 | 极简化设置页，仅保留「本机微信实例开关 + 能力/模块开关」（其余交宿主机统一渲染） | 精简 `src/settings.rs`、`src/store.rs` |

---

## 8. 分阶段落地计划

### M1 · 瘦身与契约合规 + 读信息面最大化（`linxiq-wechat`）
- **改动**：
  1. 清理 `src/settings.rs` / `src/store.rs` 中的路由与托管残留配置，移除废弃的 `prepare_text` / `commit_text` 两步草稿流。
  2. 重构 `src/tool_router.rs` 与清单声明：严格拆清 7 个零副作用 `effect: "read"` 工具与 9 个 `effect: "write"` 工具（将 `download`/`save`/`voice_transcribe`/`note_files`/`merge_files`/`screen_capture`/`artifact_upload` 全部迁入 `wechat_media_write`；`message_recall` 归入 `wechat_message_write` 常规 `plugin.write`；其余 9 项高危归 `wechat_danger_write` 标 `approval: "each"`），100% 通过 `linxiq` `7860bdb` 一条规则检查。
  3. 全面升级 `src/driver/windows/db/` 与 `parser.rs`：实现 18 类消息全结构化 + `raw` 无损输出；打通 `session.db` 全列（已读水位/草稿/红点/系统与隐藏会话）、`contact.db` 全列（标签/群公告/群成员 `ext_buffer`）、`message_fts.db`、`biz_message_0.db`、`solitaire.db`、`sns.db`、`favorite.db`、`hardlink.db` / `media_0.db`。
- **验收门禁**：`cargo test` 全绿、0 警告、0/12 禁用 PE 符号、`verify-connector` 通过；在新版 `linxiq`（`c3a4c12`）实机验证只读工具零弹窗且零落盘副作用、写工具首次触发 `plugin.write`（含撤回）、高危工具触发 `plugin.action`、18 类消息与群公告/朋友圈均可 0ms 离线读全。

### M2 · `linxiq` 宿主机核心改造：MCP 标准 Resources & 订阅四跳贯通（单独排期与回归）
- **改动面预警**：M2 的主要工程成本在 **`linxiq` 宿主机核心层**（横跨 `plugins/runner.js`、`plugins/host.js`、`main.mjs`、`agent-links.js`、`local-mcp.js` 四跳，含 E2E 远端推送通道与订阅生命周期管理），需单独排期并做专项回归，不做轮询/Webhook 降级。
- **改动**：
  1. **`linxiq` 宿主机四跳贯通**：`local-mcp.js` 声明 `capabilities.resources = { subscribe: true, listChanged: true }` 并透传 `resources/list`、`resources/templates/list`、`resources/read`、`resources/subscribe`、`resources/unsubscribe`；`main.mjs` 与 `agent-links.js` 建立服务端推送转发与共享连接扇出；`plugins/host.js` 实现 OAuth/实例准入拦截、多 Agent 引用计数去重、`onPeerClosed` 自动退订；`plugins/runner.js` 实现子进程 `resources/*` 与 `notifications/resources/updated`/`list_changed` 双向桥接。
  2. **`linxiq-wechat` 协议与监听适配**：`protocol.rs` 实现全部 MCP `resources/*` 处理器，`watcher.rs` 将离线 WAL 变更经 250~400ms 事务合批转为标准 `notifications/resources/updated`；`chat_id` 全面规范化为原生 `username`。
- **专项回归门禁**：
  - 宿主机单测 + 跨跳集成测试（覆盖：单/多 Agent 同订同一 URI 引用计数去重、Agent 异常断连退订防泄漏、权限收回后立即停止推送、共享 `agent-links` 扇出隔离、断线重连重新订阅）；
  - 实机端到端验收：支持 MCP Subscriptions 的客户端订阅 `wechat://<deviceId>/<accountId>/chats/<chatId>` 与 `/unread`，手机发消息后 `<1.5s` 收到标准 `notifications/resources/updated`，`resources/read` 拿到完整 `parsed + raw` 数据。

### M3 · 内置无感知真人投递管线 + 写工具补全（`linxiq-wechat`）
- **改动**：
  1. 实现 `src/human_delivery.rs` 并接入发送主路径：入站阅读延迟补偿、发送侧短窗排队节拍、**带结构化保护的语义多气泡自动拆分**（保护清单/编号列表、表格、地址、成段正式文本、代码块、URL、原生引用首段）、约 3 分钟（`150~210s`）机主插话滑动退让（冷却期不排队立即返回 `yielded_to_owner + retry_after_seconds`；发送中途插话立即中止剩余气泡并回报 `sent_segments`）与对方新消息打断，Schema 保持零拟真参数暴露。
  2. 补齐 `wechat_session_write(action="mark_read")` 与 `wechat_moments_write(action="publish")`。
- **验收门禁**：
  - **真实样本拆气泡实测并汇报**：构造并实测至少 7 类真实样本（短闲聊、150+ 字长口语、编号/项目符号清单、表格文本、含收货/通讯地址、含代码块与 URL、原生引用长回复），逐类汇报拆分结果确认结构化内容不被劈散；
  - 机主退让与打断实测：发送间隙手机回一句 → 立刻中止剩余气泡并返回 `yielded_to_owner` + `sent_segments` + `retry_after_seconds`；冷却期内再次调用 `wechat_send` → 立即非阻塞返回 `yielded_to_owner`；手机再发一句 → 3 分钟计时重置；
  - `mark_read` 实测后 `session.db` `unread_count` 归零，`moments.publish` 实测可用。

### M4 · 多微信号 2~4 开隔离压测 + 上游同步与正式发版（`linxiq-wechat` + `linxiq`）
- **改动**：
  1. `linxiq-wechat` 落地 Restart Manager + 32 层进程树持锁配对 + `InstanceRef` + `wxid` 规范化 + 账号级独立 `WritePacer` / WAL 监听 / Artifact 分桶。
  2. `linxiq` 合入 `origin/develop`（`rc.35~rc.38` 含 `agent-runtime/`），使用正式发布密钥将 `linxiq-wechat` 推入服务端签名插件目录（`linxiq-plugins/current/catalog.json`）实现一键安装与无感更新。
- **验收门禁**：单台 Windows 同时运行 2~4 个微信实例并发收发与订阅，跨号零串消息、零错发、零风控提示、一键更新后实例接入配置保留完好。
