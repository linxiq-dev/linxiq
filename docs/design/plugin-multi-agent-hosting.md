# 拟真多微信多 Agent 托管架构设计与交接方案（Workspace-First）

> **状态**：设计定稿，待 Phase 1 实施  
> **适用分支**：`linxiq` (`feat/native-plugins`, 基线已同步至 `origin/develop 0.10.23-rc.29`) + `linxiq-wechat` (`main @ 8e141a8`)  
> **设计目标**：支持在一台或多台被控设备接入多个微信实例（例如 4 开），将任意微信号、指定会话或跨微信会话组灵活托管给灵栖账号下任意在线设备的任意本地 Agent（无需预开对话窗口、原生支持多会话并发与跨会话协同），并借助标准托管工作空间、人设边界与拟真对话动力学，让不同联系人在微信中获得**稳定、自然、可信的真人对话体验**。

---

## 1. 核心设计原则（不可违背的架构边界）

1. **Workspace-First · 复用各 Agent 原生能力，不手搓记忆与上下文引擎**
   - Claude Code、Codex、Antigravity、Gemini CLI 等主流 Agent 自身已具备极强的上下文压缩、Prompt Caching、多轮 `resume`、文件读写检索、Skill 加载与原生记忆机制。
   - **灵栖不做通用的向量记忆引擎，也不手搓复杂 Token 截断与大 JSON 上下文拼装器**——灵栖只负责**组织标准化的托管工作空间（Workspace）**、维护只读观测投影、可靠投递增量事件，并守住出站拟真发信与安全闸门。
   - 同一微信号从 Antigravity 切换托管给 Claude Code 或 Codex 时，只需让新驱动指向**同一个工作空间目录**，人设、关系档案与笔记零迁移无缝继承。
2. **主控端 7×24 常驻，不依赖用户先打开 Agent 对话框**
   - 宿主机的 `linxiq` 后台守护进程开机常驻并向账号宣告本机可用的 Agent 运行时目录（`hostedAgents`）。
   - 来消息时，由目标主控机的常驻 `linxiq` 进程按需恢复或冷拉起对应 `(account_id, chat_id)` 的持久 Agent 会话；若恰好有活跃会话在热值守（如 Antigravity 通道 A），优先毫秒级热唤醒复用。
3. **本体内核思想内化为目录契约；本体/记忆服务由用户按需自部署**
   - 默认开箱走 **L0 零部署纯文件模式**，把本体内核最关键的 4 条防幻觉约束（规范 ID、权威分层、推断带证据、跨会话隐私隔离）落成工作空间文件契约与极简校验。
   - 用户若需要跨会话语义召回或强治理关系图谱，可自行部署 `capalayer-memory` 和/或精简本体服务（`capalayer-ontology-platform` 加载 `wechat-agent-cognition` v4 模型包），在工作空间 `.mcp.json` 中以标准 MCP 挂载，由 Agent 按需原生调用；**灵栖核心不强绑定外部数据库，也不写复杂双速 CQRS 同步中间件**。
4. **零风控与防错发红线**
   - `linxiq-wechat` 严守**零内存写入**（0/12 禁用 PE 符号）、离线 WAL 只读 SQLCipher、空闲 0 UIA 扫描、0ms 无焦点后台发送与 `GetLastInputInfo` 人工输入避让。
   - 严守**绝不自动转发 LLM 原始输出**、**绝不自动重发 `uncertain` 指令**、**绝不降级伪造原生引用/`@`**、**真人手机/PC 插话立即自动退让**。

---

## 2. 现有代码底座盘点（接手起点）

### 2.1 `linxiq` 宿主机（`feat/native-plugins`）
- **跨设备传输与共享主控连接**：`products/linxiq-computer/main.mjs`、`products/linxiq-computer/agent-links.js`（已补齐 `plugin:*` 的 `mcp` 转发）。
- **出站多 Agent 注册与发现**：`products/linxiq-computer/agent-registry.js` + `agent-setup.js`（已支持扫描本机 14 款 Agent 并写入 `linxiq mcp --as <id>`）。
- **事件路由与持久化队列**：`products/linxiq-computer/plugins/event-router.js`（支持 `default`/`exact`/`drop` 路由优先级、去重、租约、回放防护与持久化）。
- **主控端监听与控制器**：`products/linxiq-computer/plugins/listen.js`、`destinations.js`、`controllers.js`（已有 `codex app-server`、`workspace-agent`、`webhook`、`dsh` 适配，需扩展为常驻统一 `AgentDriver` 层）。
- **E2E 同步账号记事本（L1 账号记忆底座）**：`products/linxiq-computer/conventions.js`（基于 LWW CRDT 跨设备加密同步，天然适合作为只读 `OWNER.md` 上游数据源）。
- **纯 Web OAuth 确认**：已同步 `origin/develop`（`0.10.23-rc.29`），移除 Windows Hello / Touch ID `approval-key.js`，插件兜底确认已接 `confirmStep`。

### 2.2 `linxiq-wechat` 插件（`main @ 8e141a8`）
- 经过两轮精简（累计 -56.6%，Release 4.24 MB，259/259 单测，0 警告，0/12 禁用 PE 符号）。
- 已有能力：8 个收敛域工具 + 124 个原生操作、动态能力裁剪、插件自绘设置页（`src/settings.rs`）、离线 WAL 只读 SQLCipher（`src/driver/windows/db/mod.rs`）、0ms 后台盲发（`src/sender/windows.rs`）、防风控限流与回声登记（`src/anti_risk.rs`）。
- 待补齐项（Phase 2）：4 开多实例并发隔离实测、Restart Manager 锁追踪与 `InstanceRef`、增强入站事件语义字段（`peerKind`、`groupMentionOrReply`、`filehelper` 回声区分、`owner.took_over` 信号）。

---

## 3. 总体架构与职责划分

```text
[被控端：微信所在 Windows 主机 · 1~4 开实例]
  Weixin.exe #1..#4 (wxid_A / B / C / D)
     │
     ▼
  linxiq-wechat（离线 WAL 零扫描 · 0ms 后台发送 · 真人插话检测）
     │
     ▼
  linxiq EventRouter（四级路由 · 双栅栏 route_revision + authorization_epoch）
     │
     │  灵栖 E2E 加密通道（LAN / P2P / Relay）
     │  plugin:events（events/next 长轮询 + events/ack 精确签收）
     ▼
[主控端：账号下任意在线主机 · linxiq 后台守护进程 7×24 常驻]
  ├─ Event Consumer & Business Inbox
  │     • Transport ACK 与业务解决状态解耦
  │     • 真滑动静默合批（debounce）+ 公平 Round-Robin 调度
  │     • 真人接管自动退让（human_takeover 冷却）
  │
  ├─ Workspace Organizer（工作空间组织器）
  │     • 自动维护每个微信号 / 跨号托管组的标准工作空间目录
  │     • 写入只读投影（OWNER.md / contacts/*/observed.md）并校验不可变权威文件
  │     • 自动生成最小权限 .mcp.json（linxiq + 可选自部署 memory / ontology MCP）
  │
  ├─ Unified AgentDriver Pool（无 PTY 结构化唤醒，按 account+chat 持久化多会话）
  │     • codex         → codex app-server --listen stdio://（多 threadId）
  │     • claude-code   → claude -p --output-format stream-json --resume <session_id>
  │     • antigravity   → agent-bridge（通道 A 热值守 / 通道 B ConversationService 冷拉起）
  │     • acp           → 标准 ACP stdio JSON-RPC（Gemini CLI / OpenCode / Kiro）
  │     • webhook / dsh → 已有外部集成
  │
  └─ Human-Likeness Execution Gate（拟真物理发信执行器）
        • wechat_send(action="bubbles")：阅读/打字抖动、多气泡拆分间隔
        • 中途打断：气泡间隙若对方发新消息或真人手机插话，立即中止未发气泡
        • 确定性反 AI 味与红线拦截（Markdown / 自曝词 / 越权承诺）
        • wechat_inbox_resolve：支持显式 no_reply / defer / escalate_human
```

### 3.1 职责切分清单（防止范围蔓延）
- **`linxiq` 负责**：跨设备事件总线、常驻 Agent 目录宣告、多会话调度与栅栏、工作空间目录组织、只读投影同步、拟真物理发信执行与安全拦截。
- **各 Agent 原生负责**：加载 `AGENTS.md`/`CLAUDE.md`/`PERSONA.md`/`skills/`、多轮上下文维护与压缩、Prompt Caching、按需读联系人档案与离线聊天记录、按需写工作区笔记或调用外部 `memory`/`ontology` MCP。
- **用户可选自部署负责**：`capalayer-memory`（显式个人记忆与作用域召回）、`capalayer-ontology-platform`（精简内核 + `wechat-agent-cognition` v4：实体消歧、双时间演化、SHACL 校验）。

---

## 4. 标准化「托管工作空间」契约（Workspace Spec）

### 4.1 工作空间粒度与目录结构
- **默认单微信号隔离**：`<LINXIQ_HOME>/workspaces/wechat/<account_slug>/`（4 个微信天然物理隔离，防止人设与隐私串台）。
- **跨微信托管组**（用户显式创建）：`<LINXIQ_HOME>/workspaces/group/<group_slug>/`（用于把多个微信号的指定会话归给同一个 Agent 协同处理）。

```text
<workspace_root>/
├── .workspace.json                 # 元数据（kind, scopeAccounts[], routePolicyRef, externalMcps[], readonlyHashes）
├── AGENTS.md                       # 统一入口规则（Codex / Antigravity / OpenCode 原生加载）
├── CLAUDE.md                       # Claude Code 原生入口（与 AGENTS.md 保持同步）
├── GEMINI.md                       # Gemini CLI 原生入口（与 AGENTS.md 保持同步）
├── OWNER.md                        # [只读投影] L1 账号级记忆与全局红线（来自 conventions.js 账号记事本）
├── PERSONA.md                      # [仅本人可写] L2 本微信号人设卡（身份、语言指纹、表情习惯、作息、硬红线）
├── POLICY.md                       # [仅本人可写] 托管模式、群聊触发规则、跨会话读取权限、升级条件
├── contacts/
│   ├── _index.md                   # [只读投影] 规范 chat_id / wxid → 目录映射表（绝不以昵称作主键）
│   └── <sha256(accountId+chatId)[0..16]>/
│       ├── observed.md             # [只读投影] 微信同步的客观字段（昵称、备注、群成员列表、覆盖率声明）
│       ├── owner.md                # [仅本人可写] 本人手写关系画像（称呼、亲密度 1..5、雷区、专属偏好）
│       └── notes.md                # [Agent 可追加] 推断/过程笔记（强约束格式：含 evidence 消息ID 与 visibility 标记）
├── memory/
│   ├── commitments.md              # [Agent 维护] 未完承诺与待办（强制带日期、对象与 evidence 消息ID）
│   └── episodes/                   # [Agent 维护] 按月/按会话归档的轻量情景摘要
├── skills/
│   └── wechat-humanlike/
│       └── SKILL.md                # 拟真聊天 Skill（去 Markdown、短气泡、何时不回、原生引用/@规范）
└── .mcp.json                       # 主控端自动生成的最小权限 MCP 配置（linxiq + 可选自部署 memory/ontology）
```

### 4.2 吸收自本体内核的 4 条工作空间防幻觉契约
1. **规范身份与目录分离**：联系人目录以规范 `sha256(accountId + '\0' + chatId)` 命名，永不因对方改昵称导致记忆断裂或张冠李戴；同名联系人绝不自动合并。
2. **三层写入权威硬隔离（防 Prompt Injection）**：
   - `observed.md` / `OWNER.md` / `_index.md`：仅由 `Workspace Organizer` 覆盖刷新，永不覆盖 `owner.md`；
   - `PERSONA.md` / `POLICY.md` / `owner.md`：仅本人通过 UI/本地编辑修改，主控端在 `.workspace.json` 记录 SHA-256，检测到 Agent 越权篡改时拒绝生效并告警；
   - `notes.md` / `memory/`：允许 Agent 追加，但模板要求每条记录携带 `[evidence: <eventId|messageId>]` 与 `[epistemic: inferred]`，让 Agent 清楚区分“确凿事实”与“自己之前的推断”。
3. **跨会话防泄密分级（参考 `wechat-auto` `pi-runtime`）**：
   - `notes.md` 与外部记忆标记可见性：`chat_only`（默认，严禁带出当前会话）、`explicit_confidential`（绝不外传）、`account_shared`（同微信号内允许参考）、`owner_cross_account`（仅经本人移入 `OWNER.md` 或明确授权）。
4. **极简事件触发信封（充分利用 Agent 原生缓存）**：
   - 唤醒 Agent 时，主控端**不塞入全量历史与人设全文**，只发送轻量化触发指令：
     ```json
     {
       "kind": "linxiq.wechat.incoming_burst.v1",
       "accountId": "wechat-account:wxid_example",
       "chatId": "wechat-chat:session:example_chat",
       "peerKind": "private",
       "contactDir": "contacts/a1b2c3d4e5f60708",
       "routeRevision": 12,
       "authorizationEpoch": 5,
       "mode": "autonomous",
       "scheduleState": "work_hours",
       "events": [
         { "eventId": "evt_1", "timestamp": "...", "sender": "...", "kind": "text", "text": "..." }
       ]
     }
     ```
   - Agent 首次进入该会话时按 `AGENTS.md` 自行读 `PERSONA.md`、`contacts/<hash>/owner.md` 并调 `link_wechat_message(history)` 补足近况；后续轮次直接命中原生上下文与 Prompt Cache。

---

## 5. 主控端多 Agent 枢纽、路由与调度设计

### 5.1 账号级常驻 `hostedAgents` 目录
每台设备的 `linxiq` 守护进程在 `deviceHost.describe()` 中上报本机可托管 Agent 列表（取代“必须先开对话框”模式）：

```json
{
  "hostedAgents": [
    {
      "agentUid": "agent:<deviceId>:antigravity",
      "deviceId": "<deviceId>",
      "deviceName": "WORK-PC",
      "driver": "antigravity",
      "displayName": "WORK-PC · Antigravity",
      "availability": "hot_and_cold",
      "hotSessionActive": true,
      "capabilities": ["multi_session", "cold_start", "mcp_tools", "multimodal"],
      "maxConcurrentSessions": 6
    }
  ]
}
```

### 5.2 四级路由优先级与双栅栏机制
在 `plugins/event-router.js` 基础上扩展规则优先级（从高到低匹配，首个命中生效）：
1. **黑名单/屏蔽规则**：`(accountId, chatId) → drop`
2. **单会话精确覆写**：`(accountId, chatId) → targetAgent + mode + trigger + contactPolicy`
3. **跨微信多会话托管组**：`groupId → [(accountId_1, chatId_1), (accountId_2, chatId_2)] → targetAgent + sharedGroupWorkspace`
4. **微信实例默认路由**：`(accountId, "*") → targetAgent + accountWorkspace + perPeerKindDefaults`

**托管模式（`mode`）**：`autonomous`（全自动拟真）｜`copilot_draft`（生成草稿待真人一键发送）｜`observe_only`（只记录不回复）｜`human_takeover`（真人接管冷却中）｜`paused`。  
**触发条件（`trigger`）**：`eligible_message`（私聊默认）｜`mention_or_reply`（群聊默认，严格评估 `groupMentionOrReply === true`）｜`keyword_or_urgent`（夜间免打扰）｜`manual`（公众号/系统号默认）。

**双栅栏铁律（借鉴 `wechat-auto`）**：
- 任何路由切换、账号暂停、模式变更或真人插话，原子执行 `fenceChat(accountId, chatId)`：
  1. 递增 `authorization_epoch`；
  2. 取消在途推理与未发送的气泡队列；
  3. 拒绝旧 `authorization_epoch` 的一切出站发送（`EPOCH_STALE`），绝不将历史积压重放给新 Agent。

### 5.3 统一 `AgentDriver` 接口与多会话调度
重构 `products/linxiq-computer/plugins/controllers.js`：

```ts
export interface AgentDriver {
  readonly kind: 'codex' | 'claude-code' | 'antigravity' | 'acp' | 'webhook' | 'dsh'
  detect(): Promise<{ ready: boolean; hotSessionActive?: boolean; reason?: string }>
  ensureSession(binding: {
    sessionKey: string      // sha256(accountId + '\0' + chatId + '\0' + workspaceDir)
    workspaceDir: string
    mcpConfigPath: string
  }): Promise<{ sessionId: string; resumed: boolean }>
  runTurn(sessionId: string, burst: IncomingBurstEnvelope, signal: AbortSignal): Promise<{
    outcome: 'completed' | 'aborted' | 'busy' | 'failed'
    retryable?: boolean
    summary?: string
  }>
  cancelTurn(sessionId: string): Promise<void>
}
```

各驱动要点：
- **`codex`**：复用现有 `codex app-server --listen stdio://`，为每个 `sessionKey` 持久化 `threadId`；放开只读沙盒中受限于当前工作空间的 `linxiq` MCP 工具权限。
- **`claude-code`**：`claude -p --output-format stream-json --resume <session_id> --mcp-config <workspace>/.mcp.json`，以 `cwd = workspaceDir` 运行，解析流式 JSON 获取真实 `session_id` 与状态。
- **`antigravity`**：内嵌 `agent-bridge` 机制——有活会话挂 `watch` 时优先通道 A 毫秒级热唤醒；无活会话时由主控守护进程走通道 B（本机 `ConversationService`）按 `sessionKey → conversationId` 恢复或新建会话，严格隔离宿主凭据于主控本机私有目录。
- **`acp`**：标准 Agent Client Protocol（stdio JSON-RPC），覆盖 Gemini CLI、OpenCode、Kiro 等支持 ACP 的本地 Agent。

### 5.4 并发与队列可靠性（规避 `wechat-auto` 已知坑点）
1. **Transport ACK ≠ Business Resolution**：收到事件并持久化写入主控本地 `inbox_items` 后立即 `events/ack`，杜绝 15s 未签收重放导致的三连发；业务解决状态由 `inbox_items` 独立追踪（`pending → batching → running → resolved(handled | no_reply | defer | escalated_human)`）。
2. **真正的滑动静默合批（Sliding Debounce）**：每当同一 `(accountId, chatId)` 在窗口内到达新消息，**必须 `clearTimeout` 并重置 `quietTimer`**（私聊 `jitter(3500, 6000)ms`，群聊 `jitter(2000, 4000)ms`），同时用首条到达时间锚定 `maxWaitTimer`（`12000~18000ms`），计时基于主控端接收时钟 `received_at`。
3. **双 `PerKeyFifo` 防死锁**：同一会话拆分为 `inboundFifo` 与 `outboundFifo`，确保入站轮次等待出站回执时不互相阻塞。
4. **跨会话 Round-Robin 公平调度**：按 `oldest_pending_received_at` + 轮询游标分配 `maxConcurrentSessions` 槽位，防止高频大群饿死重要私聊。

---

## 6. 拟真物理层守门（Human-Likeness Execution Gate）

### 6.1 多气泡拟真发送原语：`wechat_send(action: "bubbles")`
不让 Agent 自己 `sleep` 阻塞会话槽位，而是在 MCP 发信侧提供原生多气泡动作：

```json
{
  "action": "bubbles",
  "account_id": "wechat-account:wxid_example",
  "chat_id": "wechat-chat:session:example_chat",
  "idempotency_key": "turn_20261215_001",
  "route_revision": 12,
  "authorization_epoch": 5,
  "intent": "normal",
  "bubbles": [
    { "text": "刚看到消息" },
    { "text": "下午三点那版方案我再核一遍发你", "quote_message_id": "wechat-message:db:..." }
  ]
}
```

执行器按顺序执行以下 5 项守门逻辑：
1. **确定性反 AI 味与红线预检（<2ms，零额外 LLM 调用）**：
   - 拦截未清洗的 Markdown（`**加粗**`、`### 标题`、`` ``` ``、编号长清单）、模型自曝词（`作为AI`、`作为语言模型`）、客服套话，以及 `POLICY.md` 声明的硬红线（转账/借款/合同承诺/验证码）。命中后直接拒绝并返回明确原因给 Agent 改写或改走 `escalate_human`。
2. **自然阅读与打字节奏**：
   - 首个气泡前按对数正态随机抖动施加阅读停顿（`quick_ack`: 2~6s、`normal`: 4~12s、`thoughtful`: 8~20s，随作息时段缩放）；
   - 气泡间按字数模拟打字耗时（中文约 3.5~6 字/秒 + 随机抖动），绝不使用固定 `3000ms` 机械间隔。
3. **中途被打断立即止损**：
   - 气泡 1 发完、停顿等待气泡 2 期间，实时检查 WAL 尾部游标与 `authorization_epoch`：若对方补发新消息或真人亲自插话，**立刻取消剩余气泡**并返回 `{ interrupted: true, sent_count: 1, reason }`。
4. **原生表达不降级**：
   - 原生引用（`quote_message_id`）或群聊原生 `@`（`mentions`）失败时 fail-closed 返回错误，绝不降级成机械的 `「xxx」` 或纯文本 `@Name`。
5. **幂等与防重发**：
   - 复用 `idempotency_key` 账本；任何 `uncertain` / `sent_unverified` 终态严禁自动重发，支持按 `(chat_id, idempotency_key)` 查询状态（避免 LLM 抄错 64 位哈希）。

### 6.2 显式静默、延后与升级请示：`wechat_inbox_resolve`
- `decision: "no_reply"`：对方发“好的/嗯嗯/收到”或群里无关闲聊时，像真人一样不回并关闭该批 Inbox 条目。
- `decision: "defer", wake_at`：深夜或忙碌时段暂缓回复，到点再唤醒（新到达的紧急消息不继承旧消息的 `defer` 计时）。
- `decision: "escalate_human", urgency, summary, suggested_draft?`：遇到敏感决策或红线时暂停发微信，通过灵栖系统通知把摘要与建议草稿推给真人接管。

### 6.3 真人接管自动退让（Human-Takeover Auto-Yield）
- 当 `linxiq-wechat` 离线 WAL 观测到某会话新增 `outbound` 消息且**不在**插件 `anti_risk::is_known_outbound` 登记窗口内时，发出 `owner.took_over` 事件。
- 主控端立即对 `(accountId, chatId)` 执行 `fenceChat()`，取消未发气泡与在途推理，并置入 `human_takeover` 冷却态（默认 20 分钟，若真人持续发言则滑动顺延）。
- 冷却期保持 `observe_only` 静默记录，冷却结束且对方再次发来消息时，Agent 透过 L4 离线历史自动看到真人刚说过的话并无缝接续。

---

## 7. 微信 4 开多实例改造要点（`linxiq-wechat`）

1. **多实例精确发现（借鉴 `wechat-auto/wechat/manager.rs` + `file_locks.rs`，保持零内存修改）**：
   - 窗口枚举过滤 `<480×320` 辅助窗并按主窗评分去重；
   - 通过 Windows **Restart Manager**（`RmStartSession` / `RmRegisterResources` / `RmGetList`）反查每个数据目录 `db_storage/session/session.db`（兜底 `contact.db`）的持锁 PID，沿 `CreateToolhelp32Snapshot` 进程树向上/向下追踪至多 32 层完成 `PID ↔ 数据目录` 关联；
   - 以 `InstanceRef { pid, hwnd, process_started_filetime, instance_epoch }` 防止 PID 复用，通过只读 UIA 根窗口类（`mmui::MainWindow` vs `mmui::LoginWindow`）确认登录完成态。
2. **规范身份与 4 路隔离**：
   - 维护 `wxid → canonical_account_id` 映射，剥离微信 4.x 目录名末尾随机 4 字符 `_XXXX`（仅保留为设备本地 `source_account_id`）；
   - 4 路独立密钥缓存、4 路独立 WAL 监听游标、4 路独立 60s 滚动限流器、发送前强校验 `target.hwnd + target.pid == InstanceRef`。
3. **事件字段补齐**：
   - `peerKind` 严格按原生 ID 判定（`filehelper` / `@chatroom` / `gh_` / 系统号 / `private`）；
   - `groupMentionOrReply` 精确判定原生 `<atuserlist>` / `@本号核验昵称` / 引用本号消息；
   - `filehelper` 按 `origin_source == 1` 区分本机 PC 回声与手机同步入站；
   - 检测非插件发出的 `outbound` 消息并上报 `owner.took_over`。

---

## 8. 可选自部署认知服务挂接规范（`capalayer-memory` & `capalayer-ontology`）

当用户需要跨月、跨多微信号的强记忆召回或严格图谱治理时，只需自部署服务并在工作空间配置中填入连接参数，`Workspace Organizer` 自动注入 `.mcp.json`：

1. **挂载 `capalayer-memory`（Go + PostgreSQL 显式个人记忆服务）**：
   - 按 `tenant_id + namespace("wechat:<account_id>") + owner_principal_id` 隔离作用域；
   - 保持默认 `explicit_only` 策略，由 Agent 按需调用记忆检索与显式记忆写入。
2. **挂载 `capalayer-ontology-platform`（推荐精简部署仅启内核 + 运行时 + MCP，无需 Console）**：
   - 模型包：将仓库内已验证的 `wechat-agent-cognition` v3（19 类 / 132 属性）扩展为 **v4 数据包**（零改动平台核心代码），新增 4 个领域类 + SHACL Shape：`PersonaProfile`、`RelationshipDynamic`、`MemoryEpisodeNote`、`SocialBoundaryPolicy`。
   - World 分区：每个微信号独立一个 `world:wechat-account:<hash>`，通过 `ONTOLOGY_MCP_ALLOWED_WORLD_IDS` 做硬隔离；Agent 提炼的事实始终以 `origin: 'inferred', lifecycle: 'proposed', admissionMode: 'record-with-report'` 提交，不污染 `admitted` 视图。
   - **已知小修复项（对接本体服务时顺手修复）**：
     - `capalayer-ontology-platform/packages/runtime/src/adapters/comunica/index.ts:134-138` 中 `findUnsupportedFunction` 检查 `record.aggregator`，而 `sparqljs` 产出 `record.aggregation`，修复后即可正常使用 SPARQL `COUNT` 等聚合查询。
     - 避免高频逐条写本体（冷快照约 1.2~2.9s 且写入会清空 `WorldReadModel` 缓存），仅由 Agent 在会话告一段落或按需提炼重要承诺/关系/实体消歧候选时批量调用。

---

## 9. 分阶段实施清单（Claude 接手可直接执行）

### Phase 1 · 工作空间组织器 + 主控端常驻多 Agent 唤醒 + 拟真发信（MVP）
- [ ] **1.1 Workspace Organizer**（`products/linxiq-computer/plugins/workspace.js`）：
  - 实现单微信 / 跨号托管组工作空间初始化、模板生成（`AGENTS.md`/`CLAUDE.md`/`GEMINI.md`/`PERSONA.md`/`POLICY.md`/`skills/wechat-humanlike/SKILL.md`）、`OWNER.md`（同步自 `conventions.js`）与 `contacts/*/observed.md` 只读投影、`.mcp.json` 生成及权威文件哈希保护。
- [ ] **1.2 主控端常驻消费与 Business Inbox**（`products/linxiq-computer/plugins/inbox.js` + 集成到 `main.mjs` 守护进程）：
  - 实现 Transport ACK 与 Business Inbox 解耦、真滑动重置 Debounce（3.5~6s quiet + 12~18s max）、双 `PerKeyFifo`、Round-Robin 公平调度、`authorization_epoch` 栅栏、以及 `owner.took_over` 触发的 `human_takeover` 自动退让。
- [ ] **1.3 统一 `AgentDriver` 驱动层**（重构 `products/linxiq-computer/plugins/controllers.js`）：
  - 抽象统一 `AgentDriver` 接口；升级现有 `codex` 驱动支持工作空间与 scoped MCP；新增 `claude-code`（`stream-json` + `--resume`）与 `antigravity`（集成 `agent-bridge` 通道 A+B）驱动。
- [ ] **1.4 拟真发信与决策工具**（`linxiq` 侧封装或 `linxiq-wechat` 扩展）：
  - 落地 `wechat_send(action: "bubbles")`（反 AI 味与红线预检、阅读/打字抖动、气泡间打断检测）与 `wechat_inbox_resolve`（`no_reply` / `defer` / `escalate_human`）。
- [ ] **Phase 1 验收**：关掉所有 Agent 窗口，用微信连发 3 条碎句 → 主控端合批、自然延迟后分 2~3 条无 Markdown 短气泡回复；期间手机亲自发 1 句 → 立刻中止未发气泡并进入 20 分钟人工退让冷却；切 Claude Code / Codex 指向同一工作空间无缝延续人设与笔记。

### Phase 2 · 微信 4 开多实例隔离 + 跨设备 `hostedAgents` 目录与托管组
- [ ] **2.1 `linxiq-wechat` 多开隔离**：引入 Restart Manager + 进程树锁追踪 + `InstanceRef` + `wxid` 规范化，补齐 `peerKind`、`groupMentionOrReply`、`filehelper` 回声过滤与 `owner.took_over` 上报，完成 2~4 开实机联调。
- [ ] **2.2 跨设备 Agent 目录与路由升级**：主控守护进程在 `deviceHost.describe()` 上报 `hostedAgents`；升级 `event-router.js` 与 `linxiq-view` 设置页支持四级路由（屏蔽 / 单会话 / 跨号托管组 / 实例默认）与 `copilot_draft` 副驾驶模式。
- [ ] **Phase 2 验收**：Windows 2~4 开微信并存，分别将微信号 A 托管给本机 Antigravity、微信号 B 托管给远端 MacBook Claude Code、将跨号两个群划入同一托管组，并发互发零串号、零漏消息、零风控。

### Phase 3 · 可选外部认知 MCP 挂接 & 人设冷启动工具
- [ ] **3.1 工作空间外部 MCP 编排**：在设置页/配置中支持为工作空间挂载自部署的 `capalayer-memory` 与 `capalayer-ontology` MCP 端点（自动注入作用域参数与 `.mcp.json`）。
- [ ] **3.2 人设冷启动分析命令（可选）**：只读抽样本地离线微信历史，统计本人历史发言的句长分布、高频口头禅、常用微信表情与作息活跃时段，生成初始 `PERSONA.md` 草案供本人审阅微调。
