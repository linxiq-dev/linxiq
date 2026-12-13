use crate::panel_style::{self as panel, ActionTone, Palette, Tone};
use egui::{RichText, Ui};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

type Action = (&'static str, Value);
const MANUAL_PEER: &str = "\0manual-peer";

#[derive(Default)]
pub(super) struct Access {
    grant: Draft,
    route: Draft,
    last_page: Option<bool>,
}

#[derive(Default)]
struct Draft {
    plugin: String,
    account: String,
    chat: String,
    destination: String,
    manual_peer: String,
    event: String,
    scopes: BTreeSet<String>,
    grant_address: Option<(String, String, String, String)>,
    grant_snapshot: Option<Value>,
    include_text: bool,
    requested_resources: bool,
    original_rule: Option<Value>,
    new_rule: Option<(Value, String)>,
    scroll_to_form: bool,
}

impl Draft {
    fn choose_plugin(&mut self, plugin: String) {
        self.plugin = plugin;
        self.account.clear();
        self.chat.clear();
        self.event.clear();
        self.scopes.clear();
        self.grant_address = None;
        self.grant_snapshot = None;
        self.include_text = false;
        self.requested_resources = false;
    }

    fn load_rule(&mut self, rule: &Value) {
        *self = Self {
            plugin: field(rule, "pluginId").into(),
            account: field(rule, "accountId").into(),
            chat: field(rule, "chatId").into(),
            destination: field(rule, "targetId").into(),
            event: field(rule, "name").into(),
            include_text: flag(rule, "includeText"),
            original_rule: Some(rule.clone()),
            scroll_to_form: true,
            ..Self::default()
        };
    }

    fn resolved_destination(&self, routing: bool, choices: &[Choice]) -> Option<String> {
        if self.destination == MANUAL_PEER {
            let raw = self.manual_peer.trim();
            let peer = raw.strip_prefix("peer:").unwrap_or(raw);
            if !valid_id(peer) {
                return None;
            }
            let result = if routing {
                format!("peer:{peer}")
            } else {
                peer.to_owned()
            };
            valid_id(&result).then_some(result)
        } else {
            (valid_id(&self.destination)
                && choices.iter().any(|choice| choice.id == self.destination))
            .then(|| self.destination.clone())
        }
    }

    fn load_grant(&mut self, record: Option<&Value>) {
        self.scopes = record
            .map(|grant| {
                entries(&grant["scopes"])
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        self.grant_snapshot = record.cloned();
    }

    fn grant_params(&self, peer: &str) -> Value {
        let mut params = json!({
            "pluginId": self.plugin, "peerId": peer, "accountId": self.account.trim(),
            "chatId": self.chat.trim(), "scopes": self.scopes
        });
        if let Some(expiry) = self
            .grant_snapshot
            .as_ref()
            .and_then(|grant| grant["expiresAt"].as_str())
        {
            params["expiresAt"] = Value::String(expiry.to_owned());
        }
        params
    }
}

impl Access {
    pub(super) fn completed(&mut self, action: &str) {
        match action {
            "grant" => self.grant = Draft::default(),
            "route" => self.route = Draft::default(),
            _ => {}
        }
    }

    pub(super) fn draw(
        &mut self,
        ui: &mut Ui,
        state: &Value,
        routing: bool,
        busy: bool,
    ) -> Option<Action> {
        let draft = if routing {
            &mut self.route
        } else {
            &mut self.grant
        };
        if self.last_page != Some(routing) {
            draft.requested_resources = false;
            self.last_page = Some(routing);
        }
        let status = &state["status"];
        let enabled = flag(status, "running") && !busy;
        ui.push_id(
            if routing {
                "plugin-routes"
            } else {
                "plugin-grants"
            },
            |ui| {
                panel::section(
                    ui,
                    if routing {
                        "事件转发规则"
                    } else {
                        "会话授权"
                    },
                );
                let form = panel::card(ui, false, |ui| {
                    ui.add_enabled_ui(enabled, |ui| draw_form(ui, state, draft, routing))
                        .inner
                });
                panel::section(
                    ui,
                    if routing {
                        "现有规则"
                    } else {
                        "现有授权"
                    },
                );
                let list = draw_records(ui, state, draft, routing, enabled && form.is_none());
                form.or(list)
            },
        )
        .inner
    }
}

fn entries(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn field<'a>(value: &'a Value, name: &str) -> &'a str {
    value[name].as_str().unwrap_or_default()
}

fn flag(value: &Value, name: &str) -> bool {
    value[name].as_bool() == Some(true)
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.encode_utf16().count() <= 256
        && !value
            .chars()
            .any(|value| value.is_whitespace() || value.is_control())
}

fn named<'a>(value: &'a Value, label: &str, id: &'a str) -> &'a str {
    let label = field(value, label);
    if label.is_empty() {
        id
    } else {
        label
    }
}

fn by_id<'a>(values: &'a Value, id: &str) -> Option<&'a Value> {
    if id.is_empty() {
        return None;
    }
    entries(values)
        .iter()
        .find(|value| field(value, "id") == id)
}

fn filtered(rule: &Value) -> bool {
    flag(rule, "hasFilter") || rule.get("contains").is_some() || rule.get("senderId").is_some()
}

pub(super) fn scope_name(name: &str) -> &str {
    match name {
        "history.read" => "读取会话历史",
        "message.send" => "发送消息",
        "contacts.read" => "读取联系人",
        "chat.read" | "chats.read" => "读取会话",
        "members.read" => "查看已观察的成员",
        "message.prepare" => "生成草稿",
        "message.status" => "查看发送结果",
        _ => name,
    }
}

fn event_name(name: &str) -> &str {
    match name {
        "message.received" => "收到消息",
        "conversation.unread" => "未读数量增加",
        "message.updated" => "消息已更新",
        "clipboard.changed" => "剪贴板有变化",
        "conversation.command" => "指令监听",
        "conversation.new_text" => "可见来信候选",
        _ => name,
    }
}

fn target_kind(kind: &str) -> &str {
    match kind {
        "codex" => "Codex",
        "workspace-agent" => "工作区 Agent",
        "mcp-events" => "MCP 事件",
        "webhook" => "Webhook",
        "dsh" => "DSH",
        _ => "本机目标",
    }
}

#[derive(Clone)]
struct Choice {
    id: String,
    label: String,
}

impl Choice {
    fn new(id: impl Into<String>, label: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            label: label.into(),
        }
    }

    fn detail(&self) -> String {
        let visible_id = self.id.strip_prefix("peer:").unwrap_or(&self.id);
        if self.label == visible_id
            || self.id == MANUAL_PEER
            || self
                .label
                .strip_prefix(visible_id)
                .is_some_and(|suffix| suffix.starts_with(" · "))
        {
            self.label.clone()
        } else {
            format!("{} · {visible_id}", self.label)
        }
    }
}

struct BoundAccount {
    account: Choice,
    chats: Vec<Choice>,
}

fn bound_accounts(data: &Value, routing: bool) -> Vec<BoundAccount> {
    let mut account_labels = HashMap::new();
    let mut resources = HashMap::new();
    let mut window_accounts = BTreeSet::new();
    let mut temporary_accounts = BTreeSet::new();
    for account in entries(&data["accounts"]) {
        let account_id = field(account, "id");
        account_labels.insert(account_id, named(account, "label", account_id));
        if account["status"] == "window_read_only" {
            window_accounts.insert(account_id);
        }
        for chat in entries(&account["resources"]) {
            let chat_id = field(chat, "id");
            if super::visible_snapshot(chat)
                || super::visible_listener(chat).is_some()
                || super::owner_composer(chat)
            {
                temporary_accounts.insert(account_id);
            }
            resources.insert((account_id, chat_id), (account, chat));
        }
    }
    let mut indices = HashMap::<&str, usize>::new();
    let mut result: Vec<BoundAccount> = Vec::new();
    for binding in entries(&data["bindings"]) {
        let account = field(binding, "accountId");
        let chat = field(binding, "resourceId");
        let details = resources.get(&(account, chat)).copied();
        if details.is_some_and(|(account, chat)| !super::available_resource(account, chat)) {
            continue;
        }
        if !valid_id(account)
            || !valid_id(chat)
            || !account_labels.contains_key(account)
            || (temporary_accounts.contains(account) || window_accounts.contains(account))
                && details.is_none()
            || routing
                && (!flag(binding, "receiveEvents")
                    || window_accounts.contains(account)
                    || details.is_some_and(|(account, chat)| {
                        super::read_only_window(account, chat) || super::owner_composer(chat)
                    }))
        {
            continue;
        }
        let index = *indices.entry(account).or_insert_with(|| {
            let index = result.len();
            let label = account_labels.get(account).copied().unwrap_or(account);
            result.push(BoundAccount {
                account: Choice::new(account, label),
                chats: Vec::new(),
            });
            index
        });
        let resource = details.map_or(&Value::Null, |(_, resource)| resource);
        let label = named(resource, "label", chat);
        let category = if super::visible_snapshot(resource) {
            Some("当前屏快照")
        } else if super::owner_composer(resource) {
            Some(super::OWNER_COMPOSER_LABEL)
        } else {
            super::visible_listener(resource).map(super::VisibleListener::label)
        };
        let label = category.map_or_else(
            || label.to_owned(),
            |category| format!("{label} · {category}"),
        );
        result[index].chats.push(Choice::new(chat, label));
    }
    result
}

fn scopes_for(plugin: &Value, read_only: bool) -> BTreeSet<&str> {
    let tools = entries(&plugin["tools"]);
    let mut available = tools
        .iter()
        .map(|tool| field(tool, "scope"))
        .filter(|scope| valid_id(scope))
        .collect::<BTreeSet<_>>();
    if read_only {
        for tool in tools
            .iter()
            .filter(|tool| tool["effect"] == "write" || !field(tool, "prepares").is_empty())
        {
            available.remove(field(tool, "scope"));
        }
    }
    available
}

fn scopes_for_resource(
    plugin: &Value,
    read_only: bool,
    listener: Option<super::VisibleListener>,
    composer: bool,
) -> BTreeSet<&str> {
    let mut available = scopes_for(plugin, read_only || listener.is_some());
    if composer {
        available.retain(|scope| {
            matches!(
                *scope,
                "chats.read" | "message.prepare" | "message.send" | "message.status"
            )
        });
    } else if listener.is_some() {
        available.retain(|scope| *scope == super::LISTENER_STATUS_SCOPE);
    }
    available
}

pub(super) fn scope_label(
    scope: &str,
    listener: Option<super::VisibleListener>,
    composer: bool,
) -> &str {
    if composer {
        match scope {
            "chats.read" => "查询会话状态",
            "message.prepare" => "生成单行文本草稿",
            "message.send" => "提交本人复核发送申请",
            "message.status" => "查询发送结果",
            _ => scope_name(scope),
        }
    } else if listener.is_some() && scope == super::LISTENER_STATUS_SCOPE {
        super::LISTENER_STATUS_LABEL
    } else {
        scope_name(scope)
    }
}

fn events_for(plugin: &Value, listener: Option<super::VisibleListener>) -> Vec<&str> {
    entries(&plugin["events"])
        .iter()
        .filter_map(Value::as_str)
        .filter(|name| {
            listener.map_or_else(
                || !super::listener_event(name),
                |kind| *name == kind.event(),
            )
        })
        .collect()
}

pub(super) fn find_grant<'a>(status: &'a Value, parameters: &Value) -> Option<&'a Value> {
    entries(&status["grants"]).iter().find(|grant| {
        ["pluginId", "peerId", "accountId", "chatId"]
            .iter()
            .all(|key| grant[*key] == parameters[*key])
    })
}

fn destination_choices(state: &Value, routing: bool) -> Vec<Choice> {
    let mut choices = Vec::new();
    if routing {
        for target in entries(&state["status"]["targets"]) {
            let id = field(target, "id");
            if valid_id(id) {
                choices.push(Choice::new(
                    id,
                    format!("{id} · {}", target_kind(field(target, "type"))),
                ));
            }
        }
    }
    for peer in entries(&state["peers"]["items"]) {
        let id = field(peer, "id");
        if valid_id(id) {
            let key = if routing {
                format!("peer:{id}")
            } else {
                id.to_owned()
            };
            choices.push(Choice::new(key, named(peer, "name", id)));
        }
    }
    choices.push(Choice::new(MANUAL_PEER, "手动输入主控设备 ID"));
    choices
}

fn quiet(ui: &mut Ui, text: impl Into<String>) {
    let color = Palette::get(ui).muted;
    ui.add(egui::Label::new(RichText::new(text.into()).size(12.0).color(color)).wrap());
}

fn combo(ui: &mut Ui, label: &str, placeholder: &str, current: &mut String, choices: &[Choice]) {
    let label_id = ui.label(RichText::new(label).strong().size(13.0)).id;
    let selected = choices
        .iter()
        .find(|choice| choice.id.as_str() == current.as_str());
    let text = selected.map_or(placeholder, |choice| choice.label.as_str());
    let width = ui.available_width().clamp(1.0, 420.0);
    let response = egui::ComboBox::from_id_salt(label)
        .width(width)
        .height(260.0)
        .wrap()
        .selected_text(text)
        .show_ui(ui, |ui| {
            ui.set_max_width(ui.available_width().min(width));
            for choice in choices {
                let details = choice.detail();
                if ui
                    .add(egui::Button::selectable(*current == choice.id, details.as_str()).wrap())
                    .on_hover_text(details.as_str())
                    .clicked()
                {
                    current.clone_from(&choice.id);
                    ui.close();
                }
            }
        })
        .response
        .labelled_by(label_id);
    if let Some(selected) = selected {
        response.on_hover_text(selected.detail());
    }
}

fn field_pair(ui: &mut Ui, first: impl FnOnce(&mut Ui), second: impl FnOnce(&mut Ui)) {
    if ui.available_width() >= 460.0 {
        ui.columns(2, |columns| {
            first(&mut columns[0]);
            second(&mut columns[1]);
        });
    } else {
        first(ui);
        second(ui);
    }
}

fn manual_field(ui: &mut Ui, label: &str, hint: &str, value: &mut String) {
    let label = ui.label(RichText::new(label).strong().size(13.0));
    let width = ui.available_width().clamp(1.0, 420.0);
    panel::field(ui, value, hint, width, false, true).labelled_by(label.id);
}

fn choose_conversation(ui: &mut Ui, draft: &mut Draft, accounts: &[BoundAccount]) -> bool {
    let original_account = draft.account.clone();
    if draft.account.is_empty() && accounts.len() == 1 {
        draft.account.clone_from(&accounts[0].account.id);
    }
    let account_choices = accounts
        .iter()
        .map(|item| item.account.clone())
        .collect::<Vec<_>>();
    combo(ui, "账号", "选择账号", &mut draft.account, &account_choices);
    if !original_account.is_empty() && original_account != draft.account {
        draft.chat.clear();
    }
    let chats = accounts
        .iter()
        .find(|item| item.account.id == draft.account)
        .map_or(&[][..], |item| &item.chats[..]);
    combo(ui, "会话", "选择已绑定的会话", &mut draft.chat, chats);
    chats.iter().any(|chat| chat.id == draft.chat)
}

fn draw_form(ui: &mut Ui, state: &Value, draft: &mut Draft, routing: bool) -> Option<Action> {
    let status = &state["status"];
    let plugins = &status["plugins"];
    let plugin_choices = entries(plugins)
        .iter()
        .filter_map(|value| {
            let id = field(value, "id");
            valid_id(id).then(|| Choice::new(id, named(value, "title", id)))
        })
        .collect::<Vec<_>>();
    let editing = draft.original_rule.is_some();
    let heading = match (routing, editing) {
        (true, true) => "编辑转发规则",
        (true, false) => "添加转发规则",
        (false, _) => "添加会话授权",
    };
    let title = ui.label(RichText::new(heading).size(16.0).strong());
    if std::mem::take(&mut draft.scroll_to_form) {
        title.scroll_to_me(Some(egui::Align::TOP));
    }
    quiet(
        ui,
        if routing {
            "选择接收会话事件的主控或本机目标。"
        } else {
            "为一个主控开放指定会话的工具权限。"
        },
    );
    ui.add_space(3.0);

    let destinations = destination_choices(state, routing);
    if !draft.destination.is_empty()
        && !destinations
            .iter()
            .any(|choice| choice.id == draft.destination)
    {
        let peer = if routing {
            draft.destination.strip_prefix("peer:")
        } else {
            Some(draft.destination.as_str())
        };
        if let Some(peer) = peer {
            draft.manual_peer = peer.to_owned();
            draft.destination = MANUAL_PEER.into();
        } else {
            draft.destination.clear();
        }
    }
    let mut plugin = draft.plugin.clone();
    field_pair(
        ui,
        |ui| {
            combo(ui, "设备插件", "选择插件", &mut plugin, &plugin_choices);
        },
        |ui| {
            combo(
                ui,
                if routing {
                    "接收目标"
                } else {
                    "主控设备"
                },
                "选择接收方",
                &mut draft.destination,
                &destinations,
            );
        },
    );
    if plugin != draft.plugin {
        draft.choose_plugin(plugin);
    }
    if draft.destination == MANUAL_PEER {
        manual_field(
            ui,
            "主控设备 ID",
            "粘贴完整的主控设备 ID",
            &mut draft.manual_peer,
        );
    } else if state["peersError"].as_bool() == Some(true)
        || state["peersError"]
            .as_str()
            .is_some_and(|value| !value.is_empty())
    {
        quiet(ui, "主控列表暂不可用，可以手动输入主控设备 ID。");
    }

    let chosen = by_id(plugins, &draft.plugin);
    let mut requested = None;
    let mut conversation = false;
    let mut read_only = false;
    let mut snapshot = false;
    let mut listener = None;
    let mut composer = false;
    let previous_address = (draft.account.clone(), draft.chat.clone());
    if let Some(plugin) = chosen {
        if flag(plugin, "resources") {
            if flag(plugin, "enabled") {
                let data = state["resources"]
                    .get(&draft.plugin)
                    .filter(|value| value.is_object());
                if let Some(data) = data {
                    let accounts = bound_accounts(data, routing);
                    if accounts.is_empty() {
                        let has_snapshot = entries(&data["accounts"])
                            .iter()
                            .any(super::has_visible_snapshot);
                        quiet(
                            ui,
                            if has_snapshot && routing {
                                "当前屏快照只供读取，无法加入事件转发。"
                            } else if has_snapshot {
                                "请先到「连接账号」重新检测并勾选当前屏快照，再回来授予读取权限。"
                            } else if entries(&data["accounts"]).is_empty()
                                && !entries(&data["bindings"]).is_empty()
                            {
                                "请重新读取账号和会话，再新增配置。已有配置仍可撤销。"
                            } else if routing {
                                "先在插件的「连接账号」中选择会话并开启接收事件。"
                            } else {
                                "先在插件的「连接账号」中选择要授权的会话。"
                            },
                        );
                    } else {
                        conversation = choose_conversation(ui, draft, &accounts);
                        if let Some(account) = by_id(&data["accounts"], &draft.account) {
                            let resource =
                                by_id(&account["resources"], &draft.chat).unwrap_or(&Value::Null);
                            read_only = super::read_only_window(account, resource);
                            snapshot = super::visible_snapshot(resource);
                            if conversation {
                                listener = super::visible_listener(resource);
                                composer = super::owner_composer(resource);
                            }
                        }
                    }
                } else {
                    quiet(ui, "读取已绑定的账号和会话后即可选择。");
                }
                let clicked =
                    panel::link_action(ui, "重新读取会话", ActionTone::Secondary, true).clicked();
                if ui.is_enabled() && (clicked || data.is_none() && !draft.requested_resources) {
                    draft.requested_resources = true;
                    requested = Some(("resources", json!({ "id": draft.plugin })));
                }
            } else {
                quiet(ui, "启用插件后可读取已绑定的会话。");
            }
        } else {
            field_pair(
                ui,
                |ui| manual_field(ui, "账号 ID", "输入账号 ID", &mut draft.account),
                |ui| manual_field(ui, "会话 ID", "输入会话 ID", &mut draft.chat),
            );
            conversation = valid_id(draft.account.trim()) && valid_id(draft.chat.trim());
        }
    }

    if routing
        && (listener.is_some() || super::listener_event(&draft.event))
        && (previous_address.0 != draft.account || previous_address.1 != draft.chat)
    {
        draft.event.clear();
        draft.include_text = false;
    }

    let destination = draft.resolved_destination(routing, &destinations);
    let mut grant_changed = false;
    if !routing {
        let address = destination.as_ref().filter(|_| conversation).map(|peer| {
            (
                draft.plugin.clone(),
                peer.clone(),
                draft.account.trim().to_owned(),
                draft.chat.trim().to_owned(),
            )
        });
        let record = address.as_ref().and_then(|(plugin, peer, account, chat)| {
            find_grant(
                status,
                &json!({
                    "pluginId":plugin,"peerId":peer,"accountId":account,"chatId":chat
                }),
            )
        });
        if address != draft.grant_address {
            draft.grant_address = address;
            draft.load_grant(record);
        } else if draft.grant_snapshot.as_ref() != record {
            quiet(ui, "此会话的授权已在别处更改。请先读取当前授权。");
            if panel::link_action(ui, "读取当前授权", ActionTone::Secondary, true).clicked() {
                draft.load_grant(record);
            } else {
                grant_changed = true;
            }
        }
    }
    let mut capability = false;
    if let Some(plugin) = chosen {
        if routing {
            let events = events_for(plugin, listener)
                .into_iter()
                .map(|name| Choice::new(name, event_name(name)))
                .collect::<Vec<_>>();
            if let Some(listener) = listener {
                quiet(ui, listener.hint());
                quiet(ui, super::LISTENER_FORWARD_HINT);
            }
            if events.is_empty() {
                quiet(ui, "该资源没有可转发的事件。");
            } else {
                combo(ui, "事件类型", "选择事件", &mut draft.event, &events);
                capability = events.iter().any(|choice| choice.id == draft.event);
            }
            let body_label = if listener.is_some() {
                "转发检测到的文字"
            } else {
                "同时转发正文和发送者"
            };
            ui.horizontal_wrapped(|ui| {
                if panel::toggle(ui, draft.include_text, true, body_label).clicked() {
                    draft.include_text = !draft.include_text;
                }
                ui.label(body_label);
            });
        } else if draft.grant_address.is_some() {
            if composer {
                quiet(ui, super::OWNER_COMPOSER_HINT);
            } else if snapshot {
                quiet(ui, super::VISIBLE_SNAPSHOT_HINT);
            } else if listener.is_some() {
                quiet(ui, "只授予查询监听状态。");
            } else if read_only {
                quiet(ui, "仅当前窗口 · 只读，切换后需重新连接。");
            }
            let available = scopes_for_resource(plugin, read_only, listener, composer);
            if available.is_empty() {
                quiet(ui, "该插件没有可授予的工具权限。");
            } else {
                ui.label(RichText::new("允许的操作").strong().size(13.0));
                draft
                    .scopes
                    .retain(|scope| available.contains(scope.as_str()));
                ui.horizontal_wrapped(|ui| {
                    ui.style_mut().wrap_mode = Some(egui::TextWrapMode::Wrap);
                    for scope in available {
                        let mut selected = draft.scopes.contains(scope);
                        if ui
                            .checkbox(&mut selected, scope_label(scope, listener, composer))
                            .on_hover_text(scope)
                            .changed()
                        {
                            if selected {
                                draft.scopes.insert(scope.to_owned());
                            } else {
                                draft.scopes.remove(scope);
                            }
                        }
                    }
                });
                capability = !draft.scopes.is_empty() && !grant_changed;
            }
        } else {
            quiet(ui, "先选择主控和会话，再勾选允许的操作。");
        }
    }

    let current_edit = draft.original_rule.as_ref().is_none_or(|original| {
        by_id(&status["rules"], field(original, "id"))
            .is_some_and(|latest| latest == original && !filtered(latest))
    });
    if !current_edit {
        quiet(ui, "这条规则已变更。取消编辑后，可以查看当前规则。");
    }
    let ready =
        chosen.is_some() && conversation && capability && current_edit && destination.is_some();
    ui.add_space(2.0);
    let mut submit = false;
    let mut cancel = false;
    ui.horizontal_wrapped(|ui| {
        submit = panel::action(
            ui,
            if routing {
                if editing {
                    "更新规则"
                } else {
                    "添加规则"
                }
            } else if draft.grant_snapshot.is_some() {
                "更新授权"
            } else {
                "保存授权"
            },
            true,
            ready,
        )
        .clicked();
        if editing {
            cancel = panel::action(ui, "取消编辑", false, true).clicked();
        }
    });
    if cancel {
        *draft = Draft::default();
        return None;
    }
    if !submit {
        return requested;
    }
    let target = destination?;
    let account = draft.account.trim();
    let chat = draft.chat.trim();
    if routing {
        let mut params = json!({ "pluginId": draft.plugin, "name": draft.event, "accountId": account,
            "chatId": chat, "targetId": target, "includeText": draft.include_text });
        let id = if let Some(original) = &draft.original_rule {
            field(original, "id").to_owned()
        } else if let Some((_, id)) = draft
            .new_rule
            .as_ref()
            .filter(|(previous, _)| previous == &params)
        {
            id.clone()
        } else {
            let id = route_id(&status["rules"]);
            draft.new_rule = Some((params.clone(), id.clone()));
            id
        };
        params["id"] = Value::String(id);
        Some(("route", params))
    } else {
        Some(("grant", draft.grant_params(&target)))
    }
}

fn route_id(current: &Value) -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    loop {
        let next = NEXT.fetch_add(1, Ordering::Relaxed);
        let id = format!("rule-{time:x}-{:x}-{next:x}", std::process::id());
        if by_id(current, &id).is_none() {
            return id;
        }
    }
}

fn plugin_label<'a>(state: &'a Value, id: &'a str) -> &'a str {
    if let Some(plugin) = by_id(&state["status"]["plugins"], id) {
        let title = field(plugin, "title");
        if !title.is_empty() {
            return title;
        }
    }
    by_id(&state["catalog"]["items"], id).map_or(id, |entry| named(entry, "title", id))
}

fn peer_label<'a>(state: &'a Value, id: &'a str) -> &'a str {
    by_id(&state["peers"]["items"], id).map_or(id, |peer| named(peer, "name", id))
}

fn display_ref(label: &str, id: &str) -> String {
    if label == id {
        id.to_owned()
    } else {
        format!("{label} ({id})")
    }
}

fn draw_records(
    ui: &mut Ui,
    state: &Value,
    draft: &mut Draft,
    routing: bool,
    enabled: bool,
) -> Option<Action> {
    let records = entries(&state["status"][if routing { "rules" } else { "grants" }]);
    if records.is_empty() {
        panel::card(ui, false, |ui| {
            quiet(
                ui,
                if routing {
                    "暂无事件转发规则。"
                } else {
                    "暂无会话授权。"
                },
            )
        });
        return None;
    }
    let mut action = None;
    for (index, record) in records.iter().enumerate() {
        let plugin = field(record, "pluginId");
        let account_id = field(record, "accountId");
        let chat_id = field(record, "chatId");
        let resource = &state["resources"][plugin];
        let account = by_id(&resource["accounts"], account_id);
        let account_label = account.map_or(account_id, |item| named(item, "label", account_id));
        let chat = account.and_then(|item| by_id(&item["resources"], chat_id));
        let chat_label = chat.map_or(chat_id, |item| named(item, "label", chat_id));
        let listener = chat.and_then(super::visible_listener);
        let composer = chat.is_some_and(super::owner_composer);
        ui.push_id(index, |ui| {
            panel::card(ui, false, |ui| {
                let name = plugin_label(state, plugin);
                let heading = if routing {
                    format!("{name} · {}", event_name(field(record, "name")))
                } else if composer {
                    format!("{name} · {}", super::OWNER_COMPOSER_LABEL)
                } else {
                    name.to_owned()
                };
                ui.add(egui::Label::new(RichText::new(heading).strong()).wrap());
                let account = display_ref(account_label, account_id);
                let chat = display_ref(chat_label, chat_id);
                if ui.available_width() < 400.0 {
                    quiet(ui, format!("账号：{account}"));
                    quiet(ui, format!("会话：{chat}"));
                } else {
                    quiet(ui, format!("会话：{account} / {chat}"));
                }
                if routing {
                    let id = field(record, "id");
                    let target = field(record, "targetId");
                    let destination = target.strip_prefix("peer:").map_or_else(
                        || target.to_owned(),
                        |peer| display_ref(peer_label(state, peer), peer),
                    );
                    quiet(ui, format!("接收目标：{destination}"));
                    let has_filter = filtered(record);
                    ui.horizontal_wrapped(|ui| {
                        panel::chip(
                            ui,
                            if flag(record, "includeText")
                                && super::listener_event(field(record, "name"))
                            {
                                "含检测到的文字"
                            } else if flag(record, "includeText") {
                                "含正文和发送者"
                            } else {
                                "仅事件信息"
                            },
                            Tone::Neutral,
                        );
                        if has_filter {
                            panel::chip(ui, "含高级过滤", Tone::Accent)
                                .on_hover_text("在本机插件配置中编辑这条规则，保留过滤条件。");
                        } else if panel::link_action(
                            ui,
                            "编辑规则",
                            ActionTone::Secondary,
                            enabled && valid_id(id),
                        )
                        .clicked()
                        {
                            draft.load_rule(record);
                            ui.ctx().request_repaint();
                        }
                        if panel::link_action(
                            ui,
                            "删除规则",
                            ActionTone::Destructive,
                            enabled && valid_id(id),
                        )
                        .clicked()
                        {
                            action = Some(("unroute", json!({ "id": id })));
                        }
                    });
                } else {
                    let peer = field(record, "peerId");
                    quiet(
                        ui,
                        format!("主控：{}", display_ref(peer_label(state, peer), peer)),
                    );
                    let scopes = entries(&record["scopes"])
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>();
                    let scope_labels = scopes
                        .iter()
                        .map(|scope| scope_label(scope, listener, composer))
                        .collect::<Vec<_>>()
                        .join("、");
                    quiet(ui, format!("权限：{scope_labels}"));
                    if let Some(expiry) = record["expiresAt"].as_str() {
                        quiet(ui, format!("有效期至 {}", super::display_time(expiry)));
                    }
                    if panel::link_action(
                        ui,
                        "撤销授权",
                        ActionTone::Destructive,
                        enabled && !scopes.is_empty(),
                    )
                    .clicked()
                    {
                        action = Some((
                            "revoke",
                            json!({ "pluginId": plugin, "peerId": peer, "accountId": account_id,
                        "chatId": chat_id, "scopes": scopes }),
                        ));
                    }
                }
            })
        });
    }
    action
}

#[cfg(test)]
mod tests {
    use super::super::VisibleListener;
    use super::*;

    #[test]
    fn visible_listeners_only_allow_their_own_events_and_status_scope() {
        let plugin = json!({
            "events":["message.received","conversation.command","conversation.new_text"],
            "tools":[{"scope":"chats.read","effect":"read"},{"scope":"history.read","effect":"read"},
                {"scope":"message.send","effect":"write"},{"scope":"message.prepare","effect":"read","prepares":"send"}]
        });
        assert_eq!(events_for(&plugin, None), ["message.received"]);
        assert_eq!(
            events_for(&plugin, Some(VisibleListener::Commands)),
            ["conversation.command"]
        );
        assert_eq!(
            events_for(&plugin, Some(VisibleListener::Incoming)),
            ["conversation.new_text"]
        );
        assert!(events_for(
            &json!({"events":["message.received"]}),
            Some(VisibleListener::Commands)
        )
        .is_empty());
        for kind in [VisibleListener::Commands, VisibleListener::Incoming] {
            assert_eq!(
                scopes_for_resource(&plugin, false, Some(kind), false),
                BTreeSet::from(["chats.read"])
            );
        }
        let overbroad = json!({"tools":[{"scope":"chats.read","effect":"write"}]});
        assert!(
            scopes_for_resource(&overbroad, false, Some(VisibleListener::Commands), false)
                .is_empty()
        );
    }

    #[test]
    fn owner_composer_is_only_a_separate_grant_with_the_four_declared_scopes() {
        let mut data = json!({"accounts":[{"id":"a","status":"online","resources":[
            {"id":"composer","label":"已核对会话","kind":"owner_composer"},
            {"id":"commands","kind":"visible_commands"},
            {"id":"snapshot","kind":"visible_snapshot"}
        ]}],"bindings":[
            {"accountId":"a","resourceId":"composer","receiveEvents":true},
            {"accountId":"a","resourceId":"commands","receiveEvents":true},
            {"accountId":"a","resourceId":"snapshot","receiveEvents":false}
        ]});
        let routes = bound_accounts(&data, true);
        assert_eq!(
            routes[0]
                .chats
                .iter()
                .map(|choice| choice.id.as_str())
                .collect::<Vec<_>>(),
            ["commands"]
        );
        let grants = bound_accounts(&data, false);
        assert_eq!(grants[0].chats[0].label, "已核对会话 · 本人复核发送");
        data["accounts"][0]["status"] = json!("offline");
        assert!(bound_accounts(&data, false)[0]
            .chats
            .iter()
            .all(|choice| choice.id != "composer"));
        let plugin = json!({"tools":[{"scope":"chats.read","effect":"read"},
            {"scope":"message.prepare","effect":"read","prepares":"send"},
            {"scope":"message.send","effect":"write"},{"scope":"message.status","effect":"read"},
            {"scope":"history.read","effect":"read"},{"scope":"files.send","effect":"write"}]});
        assert_eq!(
            scopes_for_resource(&plugin, false, None, true),
            BTreeSet::from([
                "chats.read",
                "message.prepare",
                "message.send",
                "message.status"
            ])
        );
        let status = json!({"grants":[
            {"pluginId":"sample","accountId":"a","chatId":"commands","peerId":"agent","scopes":["chats.read"]},
            {"pluginId":"sample","accountId":"a","chatId":"snapshot","peerId":"agent","scopes":["history.read"]}
        ]});
        assert!(find_grant(
            &status,
            &json!({"pluginId":"sample","accountId":"a","chatId":"composer","peerId":"agent"})
        )
        .is_none());
    }

    #[test]
    fn listening_resources_do_not_inherit_a_snapshot_grant_or_enable_events_when_offline() {
        let mut data = json!({
            "accounts":[{"id":"a","status":"online","resources":[{"id":"snap","kind":"visible_snapshot"},
                {"id":"command","kind":"visible_commands"},{"id":"incoming","kind":"visible_incoming"}]}],
            "bindings":[{"accountId":"a","resourceId":"snap","receiveEvents":true},
                {"accountId":"a","resourceId":"command","receiveEvents":true},
                {"accountId":"a","resourceId":"incoming","receiveEvents":false}]
        });
        let routes = bound_accounts(&data, true);
        assert_eq!(routes[0].chats.len(), 1);
        assert_eq!(routes[0].chats[0].id, "command");
        let status = json!({"grants":[{"pluginId":"sample","accountId":"a","chatId":"snap","peerId":"agent",
            "scopes":["history.read"]}]});
        assert!(find_grant(
            &status,
            &json!({"pluginId":"sample","accountId":"a","chatId":"command","peerId":"agent"})
        )
        .is_none());
        assert!(find_grant(
            &status,
            &json!({"pluginId":"sample","accountId":"a","chatId":"incoming","peerId":"agent"})
        )
        .is_none());
        data["accounts"][0]["status"] = json!("offline");
        assert!(bound_accounts(&data, true).is_empty());
        assert_eq!(bound_accounts(&data, false)[0].chats[0].id, "snap");
    }

    #[test]
    fn a_missing_account_cannot_supply_a_new_grant_or_route() {
        let data = json!({"accounts":[],
            "bindings":[{"accountId":"missing","resourceId":"old","receiveEvents":true}]});
        assert!(bound_accounts(&data, false).is_empty());
        assert!(bound_accounts(&data, true).is_empty());
    }

    #[test]
    fn only_the_discovered_snapshot_is_eligible_for_read_access_and_neither_can_route() {
        let data = json!({
            "accounts":[{"id":"a","resources":[{"id":"screen-2","label":"当前会话","kind":"visible_snapshot"}]}],
            "bindings":[{"accountId":"a","resourceId":"screen-1","receiveEvents":true},
                {"accountId":"a","resourceId":"screen-2","receiveEvents":true}]
        });
        assert!(bound_accounts(&data, true).is_empty());
        let grants = bound_accounts(&data, false);
        assert_eq!(grants[0].chats.len(), 1);
        assert_eq!(grants[0].chats[0].id, "screen-2");
        assert_eq!(grants[0].chats[0].label, "当前会话 · 当前屏快照");
        assert!(super::super::read_only_window(
            &data["accounts"][0],
            &data["accounts"][0]["resources"][0]
        ));
    }

    #[test]
    fn editing_permission_scopes_preserves_the_original_expiry() {
        let mut draft = Draft {
            plugin: "chat".into(),
            account: "account".into(),
            chat: "room".into(),
            ..Default::default()
        };
        draft.load_grant(Some(
            &json!({"scopes":["history.read"],"expiresAt":"2026-12-31T00:00:00Z"}),
        ));
        assert_eq!(draft.scopes, BTreeSet::from(["history.read".to_owned()]));
        draft.scopes.insert("contacts.read".into());
        assert_eq!(
            draft.grant_params("agent"),
            json!({"pluginId":"chat","peerId":"agent","accountId":"account",
            "chatId":"room","scopes":["contacts.read","history.read"],"expiresAt":"2026-12-31T00:00:00Z"})
        );
        draft.load_grant(None);
        assert!(draft.scopes.is_empty());
        assert!(draft.grant_params("another").get("expiresAt").is_none());
    }

    #[test]
    fn temporary_window_excludes_event_routes_and_scopes_with_any_writing_tool() {
        let data = json!({
            "accounts":[{"id":"temporary","status":"window_read_only","resources":[{"id":"only"}]},
                {"id":"account","resources":[{"id":"reachable"},{"id":"readonly","kind":"window_read_only"}]}],
            "bindings":[
                {"accountId":"temporary","resourceId":"only","receiveEvents":true},
                {"accountId":"account","resourceId":"reachable","receiveEvents":true},
                {"accountId":"account","resourceId":"readonly","receiveEvents":true}]
        });
        let routes = bound_accounts(&data, true);
        assert_eq!(routes.len(), 1);
        assert_eq!(routes[0].chats.len(), 1);
        assert_eq!(routes[0].chats[0].id, "reachable");
        let plugin = json!({"tools":[{"scope":"history.read","effect":"read"},
            {"scope":"draft","effect":"read","prepares":"plugin_send"},
            {"scope":"mixed","effect":"write"},{"scope":"mixed","effect":"read"}]});
        assert_eq!(scopes_for(&plugin, true), BTreeSet::from(["history.read"]));
        assert_eq!(
            scopes_for(&plugin, false),
            BTreeSet::from(["history.read", "draft", "mixed"])
        );
    }

    #[test]
    fn conversation_choices_only_show_bound_resources_and_armed_routes() {
        let data = json!({
            "accounts": [{ "id": "account", "label": "个人账号", "resources": [
                { "id": "bound", "label": "协作群" }, { "id": "unbound", "label": "私人聊天" }
            ] }, { "id": "another", "resources": [{ "id": "armed" }] }],
            "bindings": [
                { "accountId": "account", "resourceId": "bound", "receiveEvents": false },
                { "accountId": "another", "resourceId": "armed", "receiveEvents": true }
            ]
        });
        let grants = bound_accounts(&data, false);
        assert_eq!(grants.len(), 2);
        assert_eq!(grants[0].account.label, "个人账号");
        assert_eq!(grants[0].chats.len(), 1);
        assert_eq!(grants[0].chats[0].label, "协作群");
        let routes = bound_accounts(&data, true);
        assert_eq!(routes.len(), 1);
        assert_eq!(routes[0].account.id, "another");
        assert_eq!(routes[0].chats[0].id, "armed");
    }

    #[test]
    fn named_agent_and_local_targets_serialize_for_the_right_action() {
        let state = json!({ "status": { "targets": [{ "id": "local", "type": "codex" }] },
            "peers": { "items": [{ "id": "agent-device", "name": "工作台" }] } });
        let draft = Draft {
            destination: "agent-device".into(),
            ..Default::default()
        };
        assert_eq!(
            draft
                .resolved_destination(false, &destination_choices(&state, false))
                .as_deref(),
            Some("agent-device")
        );
        let draft = Draft {
            destination: "local".into(),
            ..Default::default()
        };
        assert_eq!(
            draft
                .resolved_destination(true, &destination_choices(&state, true))
                .as_deref(),
            Some("local")
        );
        assert_eq!(
            draft.resolved_destination(false, &destination_choices(&state, false)),
            None
        );
        let draft = Draft {
            destination: MANUAL_PEER.into(),
            manual_peer: " peer:offline-device ".into(),
            ..Default::default()
        };
        assert_eq!(
            draft.resolved_destination(false, &[]).as_deref(),
            Some("offline-device")
        );
        assert_eq!(
            draft.resolved_destination(true, &[]).as_deref(),
            Some("peer:offline-device")
        );
    }

    #[test]
    fn advanced_filters_are_detected_and_new_rules_default_to_metadata() {
        assert!(filtered(&json!({"contains": "keyword"})));
        assert!(filtered(&json!({"senderId": "sender"})));
        assert!(filtered(&json!({"hasFilter": true})));
        assert!(!filtered(&json!({"hasFilter": false, "includeText": true})));
        let mut access = Access::default();
        access
            .route
            .load_rule(&json!({"id": "old", "includeText": true}));
        assert!(access.route.include_text);
        access.completed("route");
        assert!(access.route.original_rule.is_none());
        assert!(!access.route.include_text);
    }
}
