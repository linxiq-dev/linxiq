//! Local-only page in the existing device window. No browser, URL or HTTP listener.
mod access;
mod targets;

use crate::panel_style::{self as panel, ActionTone, Icon, Palette, Tone};
use crate::stream::emit;
use egui::{Align, Layout, RichText, Ui};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::sync::Arc;

type Action = (&'static str, Value);
type Bindings = BTreeMap<(String, String), bool>;
const VISIBLE_SNAPSHOT_HINT: &str = "仅能读取绑定时这屏可见的文字。本机 OCR 可能有误。聊天变化后，请重新检测并勾选新快照。自动监听和发送不可用。";
const LISTENER_STATUS_SCOPE: &str = "chats.read";
const LISTENER_STATUS_LABEL: &str = "查询监听状态";
const LISTENER_FORWARD_HINT: &str = "主控收到正文需要先配置事件转发规则，并勾选转发正文。";
const OWNER_COMPOSER_KIND: &str = "owner_composer";
const OWNER_COMPOSER_LABEL: &str = "本人复核发送";
const OWNER_COMPOSER_HINT: &str = "仅支持单行文本草稿、发送申请和查账。Windows Hello 批准后切回已选会话并点空输入框，核对填入的文字后亲自点发送。不会自动点发送。";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum VisibleListener {
    Commands,
    Incoming,
}

impl VisibleListener {
    fn from_kind(kind: &str) -> Option<Self> {
        match kind {
            "visible_commands" => Some(Self::Commands),
            "visible_incoming" => Some(Self::Incoming),
            _ => None,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Commands => "指令监听",
            Self::Incoming => "可见来信候选",
        }
    }

    fn event(self) -> &'static str {
        match self {
            Self::Commands => "conversation.command",
            Self::Incoming => "conversation.new_text",
        }
    }

    fn hint(self) -> &'static str {
        match self {
            Self::Commands => "仅监听文件传输助手中新出现的「灵栖联调 123456」或「灵栖提问 你的问题」。同一窗口内有效。",
            Self::Incoming => "只观察当前聊天左侧新增的可见文字，可能误识别。请保持当前聊天，滚动或切换可能暂停。候选需要核对，不能作为原生消息。",
        }
    }
}

fn visible_listener(resource: &Value) -> Option<VisibleListener> {
    VisibleListener::from_kind(text(resource, "kind"))
}

fn owner_composer(resource: &Value) -> bool {
    resource["kind"] == OWNER_COMPOSER_KIND
}

fn available_resource(account: &Value, resource: &Value) -> bool {
    (visible_listener(resource).is_none() && !owner_composer(resource))
        || account["status"] == "online"
}

fn listener_event(name: &str) -> bool {
    name == VisibleListener::Commands.event() || name == VisibleListener::Incoming.event()
}

fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or_default()
}
fn title(item: &Value) -> &str {
    let name = text(item, "title");
    if name.is_empty() {
        text(item, "id")
    } else {
        name
    }
}
fn find<'a>(items: &'a Value, id: &str) -> Option<&'a Value> {
    array(items).iter().find(|v| text(v, "id") == id)
}
fn caption(label: &str, id: &str) -> String {
    if label.is_empty() || label == id {
        id.to_owned()
    } else {
        format!("{label}（{id}）")
    }
}
fn peer_caption(state: &Value, id: &str) -> String {
    caption(
        find(&state["peers"]["items"], id).map_or("", |item| text(item, "name")),
        id,
    )
}
fn conversation_caption(data: &Value, account_id: &str, chat_id: &str) -> (String, String) {
    let account = find(&data["accounts"], account_id);
    let chat = account.and_then(|item| find(&item["resources"], chat_id));
    (
        caption(account.map_or("", |item| text(item, "label")), account_id),
        caption(chat.map_or("", |item| text(item, "label")), chat_id),
    )
}
fn conversation_resource<'a>(data: &'a Value, account: &str, resource: &str) -> Option<&'a Value> {
    find(&data["accounts"], account).and_then(|item| find(&item["resources"], resource))
}
fn display_time(value: &str) -> String {
    if let Some((date, time)) = value
        .strip_suffix('Z')
        .and_then(|value| value.split_once('T'))
    {
        format!("{date} {} UTC", time.split('.').next().unwrap_or(time))
    } else {
        value.to_owned()
    }
}
fn binding_rows(bindings: &Bindings) -> Vec<Value> {
    bindings
        .iter()
        .map(|((account, resource), events)| {
            json!({
                "accountId":account, "resourceId":resource, "receiveEvents":events
            })
        })
        .collect()
}

fn read_bindings(data: &Value) -> Bindings {
    array(&data["bindings"])
        .iter()
        .map(|b| {
            (
                (
                    text(b, "accountId").to_owned(),
                    text(b, "resourceId").to_owned(),
                ),
                b["receiveEvents"] == true,
            )
        })
        .collect()
}

fn discovered(data: &Value) -> BTreeSet<(String, String)> {
    array(&data["accounts"])
        .iter()
        .flat_map(|a| {
            array(&a["resources"])
                .iter()
                .filter(move |r| available_resource(a, r))
                .map(move |r| (text(a, "id").to_owned(), text(r, "id").to_owned()))
        })
        .collect()
}

fn read_only_window(account: &Value, resource: &Value) -> bool {
    account["status"] == "window_read_only"
        || resource["kind"] == "window_read_only"
        || visible_snapshot(resource)
}

fn visible_snapshot(resource: &Value) -> bool {
    resource["kind"] == "visible_snapshot"
}

fn has_visible_snapshot(account: &Value) -> bool {
    array(&account["resources"]).iter().any(visible_snapshot)
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Hash)]
enum Tab {
    #[default]
    Library,
    Permissions,
    Events,
    Targets,
    Approvals,
}

#[derive(Default)]
struct Editor {
    plugin: String,
    version: String,
    original: Bindings,
    selected: Bindings,
    query: String,
    snapshot: Option<Arc<Value>>,
    known: BTreeSet<(String, String)>,
    read_only: BTreeSet<(String, String)>,
    visible_snapshots: BTreeSet<(String, String)>,
    owner_composers: BTreeSet<(String, String)>,
    preparing_save: bool,
    conflicts: usize,
}
impl Editor {
    fn load(&mut self, data: &Value) {
        let latest = read_bindings(data);
        let known = discovered(data);
        let mut selected = latest.clone();
        self.conflicts = 0;
        for key in self
            .original
            .keys()
            .chain(self.selected.keys())
            .collect::<BTreeSet<_>>()
        {
            let before = self.original.get(key);
            let wanted = self.selected.get(key);
            if before == wanted {
                continue;
            }
            let current = latest.get(key);
            if current == before {
                if let Some(events) = wanted {
                    selected.insert(key.clone(), *events);
                } else {
                    selected.remove(key);
                }
            } else if current != wanted {
                self.conflicts += 1;
            }
        }
        self.read_only = array(&data["accounts"])
            .iter()
            .flat_map(|account| {
                array(&account["resources"])
                    .iter()
                    .filter_map(move |resource| {
                        read_only_window(account, resource).then(|| {
                            (
                                text(account, "id").to_owned(),
                                text(resource, "id").to_owned(),
                            )
                        })
                    })
            })
            .collect();
        self.visible_snapshots
            .retain(|key| latest.contains_key(key) || selected.contains_key(key));
        self.owner_composers
            .retain(|key| latest.contains_key(key) || selected.contains_key(key));
        self.owner_composers
            .extend(array(&data["accounts"]).iter().flat_map(|account| {
                array(&account["resources"])
                    .iter()
                    .filter(|resource| owner_composer(resource))
                    .map(move |resource| {
                        (
                            text(account, "id").to_owned(),
                            text(resource, "id").to_owned(),
                        )
                    })
            }));
        for account in array(&data["accounts"])
            .iter()
            .filter(|account| has_visible_snapshot(account))
        {
            let account_id = text(account, "id");
            for resource in array(&account["resources"])
                .iter()
                .filter(|resource| visible_snapshot(resource))
            {
                self.visible_snapshots
                    .insert((account_id.to_owned(), text(resource, "id").to_owned()));
            }
            if account["status"] == "window_read_only" {
                // The earlier snapshot may no longer be returned by discovery while its binding is still saved.
                self.visible_snapshots.extend(
                    latest
                        .keys()
                        .filter(|key| key.0 == account_id && !known.contains(*key))
                        .cloned(),
                );
            }
        }
        self.read_only
            .extend(self.visible_snapshots.iter().cloned());
        for key in self.read_only.iter().chain(&self.owner_composers) {
            if let Some(receive) = selected.get_mut(key) {
                *receive = false;
            }
        }
        self.original = latest;
        self.selected = selected;
        self.known = known;
        self.snapshot = Some(Arc::new(data.clone()));
    }

    fn unavailable_selections(&self) -> usize {
        self.selected
            .iter()
            .filter(|(key, events)| {
                !self.known.contains(*key)
                    && self
                        .original
                        .get(*key)
                        .is_none_or(|before| **events && !*before)
            })
            .count()
    }

    fn has_unavailable_snapshots(&self) -> bool {
        self.selected
            .keys()
            .any(|key| self.visible_snapshots.contains(key) && !self.known.contains(key))
    }

    fn discard_unavailable_snapshots(&mut self) {
        self.selected
            .retain(|key, _| !self.visible_snapshots.contains(key) || self.known.contains(key));
    }

    fn prepared_binding(&self) -> Option<Action> {
        (self.original != self.selected
            && self.conflicts == 0
            && self.unavailable_selections() == 0)
            .then(|| {
                (
                    "bind",
                    json!({"id": self.plugin, "resources": binding_rows(&self.selected)}),
                )
            })
    }

    fn changes_summary(&self) -> String {
        let empty = Value::Null;
        let data = self.snapshot.as_deref().unwrap_or(&empty);
        let changes = self
            .original
            .keys()
            .chain(self.selected.keys())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .filter_map(|key| {
                let before = self.original.get(key);
                let after = self.selected.get(key);
                if before == after {
                    return None;
                }
                let change = match (before, after) {
                    (None, Some(false)) if self.visible_snapshots.contains(key) => {
                        "绑定当前屏只读快照"
                    }
                    (None, Some(false)) if self.owner_composers.contains(key) => "绑定本人复核发送",
                    (_, None) => "取消绑定",
                    (None, Some(false)) => "绑定",
                    (None, Some(true)) => "绑定并接收事件",
                    (_, Some(false)) => "关闭事件接收",
                    (_, Some(true)) => "开启事件接收",
                };
                let (account, chat) = conversation_caption(data, &key.0, &key.1);
                let listener =
                    conversation_resource(data, &key.0, &key.1).and_then(visible_listener);
                let qualifier =
                    listener.map_or(String::new(), |kind| format!(" · {}", kind.label()));
                Some(format!("{change}：{account} / {chat}{qualifier}"))
            })
            .collect::<Vec<_>>();
        let mut lines = changes
            .iter()
            .take(12)
            .map(String::as_str)
            .collect::<Vec<_>>()
            .join("\n");
        if changes.len() > 12 {
            lines.push_str(&format!("\n另有 {} 项变更。", changes.len() - 12));
        }
        lines
    }
    fn row(&mut self, ui: &mut Ui, key: (String, String), name: &str, kind: &str, available: bool) {
        let previous = self.original.get(&key).copied();
        let selection = self.selected.get(&key).copied();
        let mut bound = selection.is_some();
        let read_only = self.read_only.contains(&key);
        let snapshot = self.visible_snapshots.contains(&key);
        let listener = VisibleListener::from_kind(kind);
        let composer = self.owner_composers.contains(&key);
        let allow_events = !read_only && !composer;
        let mut receive = allow_events && selection.unwrap_or_default();
        let label = if name.is_empty() { &key.1 } else { name };
        let caption = listener
            .map(VisibleListener::label)
            .unwrap_or_else(|| match kind {
                _ if snapshot && !available => "旧快照当前不可见",
                _ if snapshot => "当前屏快照 · 只读",
                _ if composer => OWNER_COMPOSER_LABEL,
                "group" => "群聊",
                "private" | "direct" => "私聊",
                "visible" => "临时",
                "filehelper" => "文件传输",
                "official" => "公众号",
                _ if !available => "当前不可见",
                _ => "",
            });
        ui.push_id(&key, |ui| {
            ui.style_mut().wrap_mode = Some(egui::TextWrapMode::Wrap);
            ui.add_enabled(
                available || bound || previous.is_some() && !snapshot && !composer,
                egui::Checkbox::new(&mut bound, label),
            )
            .on_hover_text(format!("{label}\n账号：{}\n会话：{}", key.0, key.1));
            if !bound {
                receive = false;
            }
            ui.horizontal_wrapped(|ui| {
                ui.add_space(18.0);
                if !caption.is_empty() {
                    panel::chip(
                        ui,
                        caption,
                        if available {
                            Tone::Neutral
                        } else {
                            Tone::Warning
                        },
                    );
                }
                ui.add_enabled(
                    allow_events && bound && (available || receive || previous == Some(true)),
                    egui::Checkbox::new(&mut receive, "接收事件"),
                );
            });
            if let Some(listener) = listener {
                ui.add(egui::Label::new(RichText::new(listener.hint()).weak()).wrap());
            } else if composer {
                ui.add(egui::Label::new(RichText::new(OWNER_COMPOSER_HINT).weak()).wrap());
            } else if read_only && !snapshot {
                ui.weak("仅当前窗口 · 只读，切换后需重新连接。");
            }
        });
        if bound {
            self.selected.insert(key, receive);
        } else {
            self.selected.remove(&key);
        }
    }
    fn draw(
        &mut self,
        ui: &mut Ui,
        plugin: &Value,
        busy: bool,
        running: bool,
    ) -> (bool, Option<Action>) {
        let mut leave = false;
        let mut action = None;
        ui.horizontal_wrapped(|ui| {
            let back_label = if self.original == self.selected {
                "返回"
            } else {
                "放弃修改"
            };
            if panel::device_action(ui, Icon::Back, back_label, ActionTone::Secondary, !busy)
                .clicked()
            {
                leave = true
            }
            ui.strong(format!("连接账号  /  {}", title(plugin)));
            if panel::link_action(ui, "重新检测", ActionTone::Secondary, !busy && running).clicked()
            {
                action = Some(("resources", json!({"id":self.plugin})));
            }
        });
        ui.add_space(5.0);
        ui.weak("只勾选希望接入的会话。接收事件默认关闭，转发目标和正文权限另行设置。");
        let Some(data) = self.snapshot.clone() else {
            if busy {
                ui.spinner();
            } else {
                ui.weak("未能获取会话，请重新检测。");
            }
            return (leave, action);
        };
        for issue in array(&data["diagnostics"]).iter().filter_map(Value::as_str) {
            ui.colored_label(Palette::get(ui).warning, issue);
        }
        if !self.visible_snapshots.is_empty() && array(&data["diagnostics"]).is_empty() {
            ui.add(egui::Label::new(RichText::new(VISIBLE_SNAPSHOT_HINT).weak()).wrap());
        }
        if self.has_unavailable_snapshots() {
            ui.weak("旧快照当前不可见。重新检测会列出新快照，需由你勾选。");
            if panel::link_action(
                ui,
                "取消选中旧快照",
                ActionTone::Secondary,
                !busy && running,
            )
            .clicked()
            {
                self.discard_unavailable_snapshots();
            }
        }
        if self.conflicts > 0 {
            ui.colored_label(
                Palette::get(ui).warning,
                format!(
                    "{} 项会话绑定已在别处更改，已采用最新值。请核对后再保存。",
                    self.conflicts
                ),
            );
        }
        let accounts = array(&data["accounts"]);
        if accounts.iter().any(|account| {
            array(&account["resources"]).iter().any(|resource| {
                available_resource(account, resource) && visible_listener(resource).is_some()
            })
        }) {
            ui.weak(LISTENER_FORWARD_HINT);
        }
        let missing: BTreeSet<_> = self
            .original
            .keys()
            .chain(self.selected.keys())
            .filter(|key| !self.known.contains(*key))
            .cloned()
            .collect();
        let unavailable = self.unavailable_selections();
        if unavailable > 0 {
            ui.colored_label(
                Palette::get(ui).warning,
                "有新选择的会话当前不可见。请打开会话后重新检测，或在下方取消这一选择。",
            );
        }
        ui.add_space(4.0);
        ui.horizontal_wrapped(|ui| {
            if panel::action(
                ui,
                "保存会话",
                true,
                !busy && running && self.original != self.selected && unavailable == 0,
            )
            .clicked()
            {
                self.preparing_save = true;
                action = Some(("resources", json!({"id":self.plugin})));
            }
            ui.weak(format!(
                "已选择 {} 个，接收事件 {} 个",
                self.selected.len(),
                self.selected.values().filter(|v| **v).count()
            ));
            if !self.known.is_empty() {
                let width = ui.available_width().clamp(128.0, 230.0) - 16.0;
                panel::field(ui, &mut self.query, "搜索会话或标识", width, false, !busy);
            }
        });
        if accounts.is_empty() && array(&data["diagnostics"]).is_empty() {
            ui.weak("没有可接入的账号。请先登录对应应用并打开会话。");
        }
        let search = self.query.trim().to_lowercase();
        let mut visible = 0;
        ui.add_enabled_ui(!busy && running, |ui| {
            for a in accounts {
                let account = text(a, "id");
                let rows: Vec<_> = array(&a["resources"])
                    .iter()
                    .filter(|resource| available_resource(a, resource))
                    .filter(|r| {
                        search.is_empty()
                            || [text(r, "label"), text(r, "id")]
                                .iter()
                                .any(|s| s.to_lowercase().contains(&search))
                    })
                    .collect();
                if rows.is_empty() && !search.is_empty() {
                    continue;
                }
                visible += rows.len();
                panel::section(ui, &format!("{}    {}", text(a, "label"), account));
                panel::card(ui, false, |ui| {
                    if rows.is_empty() {
                        ui.weak("当前没有可核验的会话，请打开目标聊天后重新检测。");
                    }
                    for (i, r) in rows.into_iter().enumerate() {
                        if i > 0 {
                            ui.separator();
                        }
                        self.row(
                            ui,
                            (account.to_owned(), text(r, "id").to_owned()),
                            text(r, "label"),
                            text(r, "kind"),
                            true,
                        );
                    }
                });
            }
            if !search.is_empty() && visible == 0 {
                ui.weak("没有匹配的会话。");
            }
            if !missing.is_empty() {
                panel::section(ui, "当前不可见的会话");
                panel::card(ui, false, |ui| {
                    for key in missing {
                        let label = format!("{} / {}", key.0, key.1);
                        self.row(ui, key, &label, "", false);
                    }
                });
            }
        });
        (leave, action)
    }
}

#[derive(Default)]
pub struct Plugins {
    state: Value,
    tab: Tab,
    editor: Option<Editor>,
    access: access::Access,
    targets: targets::Targets,
    installing: bool,
    path: String,
    picker: Option<Receiver<Option<String>>>,
    expanded: Option<String>,
    tool_query: String,
    confirm: Option<Action>,
    seq: u64,
    pending: Option<u64>,
    scope_epoch: Option<u64>,
    local_feedback: Option<&'static str>,
}

impl Plugins {
    pub fn line(&mut self, message: Value) {
        if message["type"] != "state" {
            return;
        }
        if let Some(epoch) = message["scopeEpoch"].as_u64() {
            if self
                .scope_epoch
                .replace(epoch)
                .is_some_and(|previous| previous != epoch)
            {
                self.pending = None;
                self.editor = None;
                self.confirm = None;
                self.access = access::Access::default();
                self.targets = targets::Targets::default();
                self.expanded = None;
                self.tool_query.clear();
                self.installing = false;
                self.path.clear();
                self.picker = None;
                self.local_feedback = None;
            }
        }
        let done = &message["completed"];
        if self.pending.is_some() && done["seq"].as_u64() == self.pending {
            self.pending = None;
            let action = text(done, "action");
            if action == "resources" {
                if let Some(editor) = &mut self.editor {
                    if text(done, "id") == editor.plugin {
                        let prepare = std::mem::take(&mut editor.preparing_save);
                        let data = &message["resources"][&editor.plugin];
                        if done["ok"] == true && data.is_object() {
                            editor.load(data);
                            if prepare {
                                self.confirm = editor.prepared_binding();
                                if self.confirm.is_none()
                                    && editor.original == editor.selected
                                    && editor.conflicts == 0
                                {
                                    self.local_feedback = Some("已保存的会话与当前选择一致。");
                                }
                            }
                        }
                    }
                }
            }
            if done["ok"] == true {
                self.access.completed(action);
                self.targets.completed(action);
                if action == "install" {
                    self.path.clear();
                    self.installing = false;
                }
                if action == "bind"
                    && self
                        .editor
                        .as_ref()
                        .is_some_and(|editor| text(done, "id") == editor.plugin)
                {
                    self.editor = None;
                }
            }
        }
        let status = &message["status"];
        if self.editor.as_ref().is_some_and(|editor| {
            match find(&status["plugins"], &editor.plugin) {
                Some(plugin) => {
                    plugin["enabled"] != true || text(plugin, "version") != editor.version
                }
                None => status["running"] == true || self.scope_epoch.is_none(),
            }
        }) {
            self.editor = None;
            if self
                .confirm
                .as_ref()
                .is_some_and(|(action, _)| *action == "bind")
            {
                self.confirm = None;
            }
            self.local_feedback = Some("插件已停用、移除或更换版本，请重新打开会话绑定。");
        }
        if let Some((action, params)) = &self.confirm {
            if matches!(*action, "approve" | "reject")
                && find(&message["status"]["pending"], text(params, "id")).is_none()
            {
                self.confirm = None;
                self.local_feedback = Some("这项待确认操作已失效，请向主控核对状态。");
            }
        }
        self.state = message;
    }

    fn busy(&self) -> bool {
        self.state["busy"].is_string() || self.pending.is_some() || self.picker.is_some()
    }

    fn send(&mut self, (action, params): Action) {
        if self.busy() {
            return;
        }
        self.local_feedback = None;
        self.seq += 1;
        self.pending = Some(self.seq);
        emit(
            json!({"type":"panel-action","tab":"plugins","data":{"seq":self.seq,"action":action,"params":params}}),
        )
    }

    pub fn header(&mut self, ui: &mut Ui) {
        if panel::link_action(
            ui,
            "刷新",
            ActionTone::Secondary,
            !self.busy() && self.confirm.is_none(),
        )
        .clicked()
        {
            if let Some(editor) = self.editor.as_ref().filter(|editor| {
                self.state["status"]["running"] == true
                    && find(&self.state["status"]["plugins"], &editor.plugin).is_some()
            }) {
                self.send(("resources", json!({"id": editor.plugin})));
            } else {
                self.send(("refresh", json!({})));
            }
        }
        if self.tab == Tab::Library
            && self.editor.is_none()
            && panel::device_action(
                ui,
                Icon::Folder,
                "本地安装",
                ActionTone::Secondary,
                !self.busy(),
            )
            .clicked()
        {
            self.installing = !self.installing;
        }
    }

    pub fn draw(&mut self, ui: &mut Ui) {
        if self.state.is_null() {
            ui.spinner();
            return;
        }
        if let Some(picker) = &self.picker {
            match picker.try_recv() {
                Ok(path) => {
                    self.picker = None;
                    if let Some(path) = path {
                        self.path = path
                    }
                }
                Err(TryRecvError::Disconnected) => self.picker = None,
                Err(TryRecvError::Empty) => {}
            }
        }
        let state = self.state.clone();
        let count = array(&state["status"]["pending"]).len();
        let approvals = if count == 0 {
            "待确认".to_owned()
        } else {
            format!("待确认 ({count})")
        };
        let mut picked = self.tab;
        let compact = ui.available_width() < 465.0;
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing.x = if compact { 3.0 } else { 5.0 };
            if compact {
                ui.spacing_mut().button_padding.x = 5.0;
            }
            for (tab, label) in [
                (Tab::Library, "我的插件"),
                (Tab::Permissions, "会话授权"),
                (Tab::Events, "事件转发"),
                (Tab::Targets, "主控端"),
                (Tab::Approvals, &approvals),
            ] {
                if ui
                    .selectable_label(
                        self.tab == tab,
                        RichText::new(label).size(if compact { 13.0 } else { 14.0 }),
                    )
                    .clicked()
                {
                    picked = tab;
                }
            }
        });
        if self.tab != picked {
            if self
                .editor
                .as_ref()
                .is_some_and(|editor| editor.original != editor.selected)
            {
                self.local_feedback = Some("会话选择尚未保存。请先保存，或在向导中放弃修改。");
            } else {
                self.tab = picked;
                self.installing = false;
                self.editor = None;
                self.local_feedback = None;
            }
        }
        ui.add_space(2.0);
        ui.separator();
        if let Some(err) = state["error"].as_str() {
            ui.colored_label(ui.visuals().error_fg_color, err);
        } else if let Some(op) = state["busy"].as_str() {
            ui.horizontal(|ui| {
                ui.spinner();
                ui.weak(op);
            });
        } else if let Some(ok) = state["notice"].as_str() {
            ui.colored_label(Palette::get(ui).success, ok);
        }
        if let Some(feedback) = self.local_feedback {
            ui.colored_label(Palette::get(ui).warning, feedback);
        }
        if state["status"]["running"] == false
            && !state["error"].is_string()
            && !state["status"]["plugins"].is_null()
        {
            let reason = state["status"]["availabilityMessage"]
                .as_str()
                .or_else(|| state["availabilityMessage"].as_str());
            ui.weak(reason.unwrap_or("插件运行未就绪。请检查本机在线状态、暂停设置和登录状态。"));
        }
        let busy = self.busy();
        let mut requested = None;
        let scroll = egui::ScrollArea::vertical()
            .id_salt((
                "plugins",
                self.tab,
                self.editor.as_ref().map(|e| e.plugin.clone()),
            ))
            .auto_shrink([false, false]);
        scroll.show(ui, |ui| {
            ui.set_width(ui.available_width());
            requested = match self.tab {
                Tab::Library => self.library(ui, &state, busy),
                Tab::Permissions | Tab::Events => {
                    self.access.draw(ui, &state, self.tab == Tab::Events, busy)
                }
                Tab::Targets => self.targets.draw(ui, &state, busy),
                Tab::Approvals => approvals_panel(ui, &state, busy),
            };
        });
        if let Some(cmd) = requested {
            if matches!(cmd.0, "resources" | "refresh") {
                self.send(cmd)
            } else {
                self.confirm = Some(cmd)
            }
        }
        self.confirmation(ui);
    }

    fn library(&mut self, ui: &mut Ui, state: &Value, busy: bool) -> Option<Action> {
        let status = &state["status"];
        let plugins = &status["plugins"];
        if let Some(editor) = &mut self.editor {
            let Some(item) = find(plugins, &editor.plugin) else {
                ui.weak("暂时无法读取此插件状态，请刷新后继续。");
                if panel::action(ui, "返回插件列表", false, !busy).clicked() {
                    self.editor = None;
                    self.local_feedback = None;
                }
                return None;
            };
            let (back, request) = editor.draw(ui, item, busy, status["running"] == true);
            if back {
                self.editor = None;
                self.local_feedback = None;
            }
            return request;
        }
        let mut action = None;
        let online = status["running"] == true;
        let can_act = !busy && online;
        if self.installing {
            ui.add_space(6.0);
            let colors = Palette::get(ui);
            panel::card(ui, false, |ui| {
                ui.strong("从本机安装签名插件");
                ui.weak("选择 .lxp 文件或输入已签名的插件目录。只安装你信任的发布者提供的包。");
                ui.horizontal(|ui| {
                    let width = (ui.available_width() - 202.0).max(124.0);
                    panel::field(ui, &mut self.path, "本机绝对路径", width, false, !busy);
                    if panel::action(ui, "选择文件", false, !busy).clicked() {
                        let (tx, rx) = mpsc::channel();
                        self.picker = Some(rx);
                        let ctx = ui.ctx().clone();
                        std::thread::spawn(move || {
                            let _ = tx.send(crate::local::pick_plugin());
                            ctx.request_repaint();
                        });
                    }
                    let file = self.path.trim();
                    if panel::action(
                        ui,
                        "安装",
                        true,
                        can_act && std::path::Path::new(file).is_absolute(),
                    )
                    .clicked()
                    {
                        action = Some(("install", json!({"sourceDir":file})))
                    }
                });
                if !self.path.is_empty() && !std::path::Path::new(self.path.trim()).is_absolute() {
                    ui.colored_label(colors.warning, "需要完整的本机文件路径。");
                }
            });
        }
        let catalog = array(&state["catalog"]["items"]);
        let choices: Vec<_> = catalog.iter().filter(|p| p["installed"] != true).collect();
        if !choices.is_empty() {
            panel::section(ui, "可用插件");
            for item in choices {
                ui.push_id(("offer", text(item, "id")), |ui| {
                    panel::card(ui, false, |ui| {
                        ui.horizontal(|ui| {
                            plugin_tile(ui, title(item));
                            let w = (ui.available_width() - 118.0).max(120.0);
                            ui.allocate_ui_with_layout(
                                egui::vec2(w, 42.0),
                                Layout::top_down(Align::Min),
                                |ui| {
                                    heading(ui, item);
                                    ui.label(
                                        RichText::new(text(item, "description")).weak().size(13.0),
                                    );
                                    if item["available"] != true {
                                        ui.colored_label(
                                            Palette::get(ui).warning,
                                            text(item, "reason"),
                                        );
                                    }
                                },
                            );
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                let label = if find(plugins, text(item, "id")).is_some() {
                                    "切换版本"
                                } else {
                                    "一键安装"
                                };
                                if panel::action(
                                    ui,
                                    label,
                                    true,
                                    can_act && item["available"] == true,
                                )
                                .clicked()
                                {
                                    action = Some(("installCatalog", json!({"id":item["id"]})));
                                }
                            });
                        });
                    });
                });
            }
        }
        panel::section(ui, &format!("已安装  {}", array(plugins).len()));
        if array(plugins).is_empty() {
            panel::card(ui, false, |ui| {
                ui.strong("这台电脑还没有安装插件");
                ui.weak(if catalog.is_empty() {
                    "插件目录暂未显示可用条目。可以刷新，或从本地安装已签名的插件包。"
                } else {
                    "安装后，先启用插件并连接账号，再选择允许主控访问的会话。"
                });
            });
        }
        for item in array(plugins) {
            let id = text(item, "id");
            let ready = item["state"] == "ready" && online;
            let enabled = item["enabled"] == true;
            ui.push_id(("installed", id), |ui| {
                panel::card(ui, false, |ui| {
                    let compact = ui.available_width() < 432.0;
                    let counts = format!(
                        "{} 个工具，{} 类事件",
                        array(&item["tools"]).len(),
                        array(&item["events"]).len()
                    );
                    ui.horizontal(|ui| {
                        plugin_tile(ui, title(item));
                        let w = (ui.available_width()
                            - if enabled && item["resources"] == true {
                                196.0
                            } else {
                                100.0
                            })
                        .max(120.0);
                        ui.allocate_ui_with_layout(
                            egui::vec2(w, 44.0),
                            Layout::top_down(Align::Min),
                            |ui| {
                                heading(ui, item);
                                ui.horizontal_wrapped(|ui| {
                                    let (msg, tone) = match text(item, "state") {
                                        "ready" if ready => ("已就绪", Tone::Success),
                                        "starting" => ("启动中", Tone::Accent),
                                        "backoff" => ("等待重启", Tone::Warning),
                                        "failed" => ("启动失败", Tone::Warning),
                                        _ if enabled => ("已暂停", Tone::Warning),
                                        _ => ("已停用", Tone::Neutral),
                                    };
                                    panel::chip(ui, msg, tone);
                                    if !compact {
                                        ui.weak(&counts);
                                    }
                                });
                            },
                        );
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if enabled
                                && item["resources"] == true
                                && panel::action(ui, "连接账号", true, !busy && ready).clicked()
                            {
                                self.editor = Some(Editor {
                                    plugin: id.to_owned(),
                                    version: text(item, "version").to_owned(),
                                    ..Default::default()
                                });
                                action = Some(("resources", json!({"id":id})));
                            }
                            if enabled {
                                if panel::link_action(ui, "停用", ActionTone::Secondary, !busy)
                                    .clicked()
                                {
                                    action = Some(("disable", json!({"id":id})));
                                }
                            } else if panel::action(ui, "启用", true, can_act).clicked() {
                                action = Some(("enable", json!({"id":id})));
                            }
                        });
                    });
                    if compact {
                        ui.weak(counts);
                    }
                    if let Some(problem) =
                        item["problem"].as_str().filter(|value| !value.is_empty())
                    {
                        ui.add(
                            egui::Label::new(
                                RichText::new(problem).color(Palette::get(ui).warning),
                            )
                            .wrap(),
                        );
                    }
                    ui.add_space(2.0);
                    ui.separator();
                    let open = self.expanded.as_deref() == Some(id);
                    ui.horizontal_wrapped(|ui| {
                        let permissions = array(&status["grants"])
                            .iter()
                            .filter(|g| g["pluginId"] == id)
                            .count();
                        let rules = array(&status["rules"])
                            .iter()
                            .filter(|r| r["pluginId"] == id)
                            .count();
                        ui.weak(format!("{permissions} 项授权，{rules} 条转发规则"));
                        if panel::link_action(
                            ui,
                            if open {
                                "收起详情"
                            } else {
                                "工具与管理"
                            },
                            ActionTone::Secondary,
                            true,
                        )
                        .clicked()
                        {
                            self.expanded = if open { None } else { Some(id.to_owned()) };
                            self.tool_query.clear();
                        }
                    });
                    if open {
                        ui.weak(format!("插件标识  {id}"));
                        access::tool_catalog(ui, item, &mut self.tool_query);
                        for event in array(&item["events"]).iter().filter_map(Value::as_str) {
                            ui.horizontal_wrapped(|ui| {
                                panel::chip(ui, "事件", Tone::Accent);
                                ui.label(event);
                            });
                        }
                        ui.horizontal(|ui| {
                            if item["canRollback"] == true
                                && panel::link_action(
                                    ui,
                                    "回滚版本",
                                    ActionTone::Secondary,
                                    can_act,
                                )
                                .clicked()
                            {
                                action = Some(("rollback", json!({"id":id})));
                            }
                            if panel::link_action(ui, "移除插件", ActionTone::Destructive, can_act)
                                .clicked()
                            {
                                action = Some(("remove", json!({"id":id})));
                            }
                        });
                    }
                });
            });
        }
        let counters = &status["diagnostics"]["events"];
        if counters.is_object() && !array(&status["rules"]).is_empty() {
            panel::section(ui, "事件投递");
            ui.horizontal_wrapped(|ui| {
                for (field, label) in [
                    ("pending", "等待投递"),
                    ("inFlight", "投递中"),
                    ("delivered", "已投递"),
                    ("unknown", "待核对"),
                    ("expired", "已过期"),
                ] {
                    ui.weak(format!(
                        "{}  {}",
                        label,
                        counters[field].as_u64().unwrap_or(0)
                    ));
                }
            });
        }
        if status["diagnostics"]["configurationError"] == true || counters["storageError"] == true {
            ui.colored_label(
                Palette::get(ui).warning,
                "本机插件配置或事件存储异常，检查本机运行环境后刷新。",
            );
        }
        action
    }

    fn confirmation(&mut self, ui: &mut Ui) {
        let Some((action, params)) = self.confirm.as_ref() else {
            return;
        };
        let id = text(params, "id");
        let status = &self.state["status"];
        let plugin_id = params["pluginId"].as_str().unwrap_or(id);
        let plugin = find(&status["plugins"], plugin_id)
            .or_else(|| find(&self.state["catalog"]["items"], plugin_id))
            .map(title)
            .unwrap_or(plugin_id);
        let resources = &self.state["resources"][plugin_id];
        let address =
            || conversation_caption(resources, text(params, "accountId"), text(params, "chatId"));
        let resource =
            conversation_resource(resources, text(params, "accountId"), text(params, "chatId"));
        let is_snapshot_grant = resource.is_some_and(visible_snapshot);
        let listener = resource.and_then(visible_listener);
        let composer = resource.is_some_and(owner_composer);
        let (caption, detail, destructive) = match *action {
            "installCatalog" if find(&status["plugins"], id).is_none() => (
                "安装插件",
                format!("在这台电脑安装「{plugin}」？安装后需要单独启用和授权。"),
                false,
            ),
            "installCatalog" => {
                let before = find(&status["plugins"], id).map_or("", |p| text(p, "version"));
                let after =
                    find(&self.state["catalog"]["items"], id).map_or("", |p| text(p, "version"));
                ("切换插件版本", format!("「{plugin}」将由 v{before} 切换到目录版本 v{after}。切换后插件会停用，旧绑定、授权和转发规则将被清除。"), true)
            }
            "install" => (
                "安装本机插件",
                format!(
                    "将验证并安装这个本机包。同名插件的旧绑定、授权和路由将被清除。\n{}",
                    text(params, "sourceDir")
                ),
                false,
            ),
            "enable" => (
                "启用插件",
                format!("允许「{plugin}」在这台电脑以当前登录用户身份运行？请只启用受信任的插件。"),
                false,
            ),
            "disable" => (
                "停用插件",
                format!("「{plugin}」的调用与自动转发将停止。已提交的操作不会被撤回。"),
                true,
            ),
            "remove" => (
                "移除插件",
                format!("移除「{plugin}」及关联绑定、授权和路由。插件本机数据会保留。"),
                true,
            ),
            "rollback" => (
                "回滚版本",
                format!("回滚「{plugin}」将清除当前绑定、授权和转发规则。"),
                true,
            ),
            "bind" => {
                let rows = array(&params["resources"]);
                let receiving = rows.iter().filter(|r| r["receiveEvents"] == true).count();
                let removed = self.editor.as_ref().map_or(0, |e| {
                    e.original
                        .keys()
                        .filter(|k| !e.selected.contains_key(*k))
                        .count()
                });
                let changes = self
                    .editor
                    .as_ref()
                    .map_or_else(String::new, Editor::changes_summary);
                let snapshot_note = if self.editor.as_ref().is_some_and(|editor| {
                    editor.selected.keys().any(|key| {
                        editor.visible_snapshots.contains(key) && !editor.original.contains_key(key)
                    })
                }) {
                    format!("{VISIBLE_SNAPSHOT_HINT}\n\n")
                } else {
                    String::new()
                };
                let listener_note = if rows.iter().any(|row| {
                    row["receiveEvents"] == true
                        && conversation_resource(
                            resources,
                            text(row, "accountId"),
                            text(row, "resourceId"),
                        )
                        .and_then(visible_listener)
                        .is_some()
                }) {
                    format!("{LISTENER_FORWARD_HINT}\n\n")
                } else {
                    String::new()
                };
                let composer_note = if self.editor.as_ref().is_some_and(|editor| {
                    editor.selected.keys().any(|key| {
                        editor.owner_composers.contains(key) && !editor.original.contains_key(key)
                    })
                }) {
                    format!("{OWNER_COMPOSER_HINT}\n\n")
                } else {
                    String::new()
                };
                ("保存会话",format!("{composer_note}{snapshot_note}{listener_note}「{plugin}」将接入 {} 个会话，其中 {receiving} 个接收事件。取消绑定或关闭事件接收会清除相关授权或转发规则。\n\n{changes}",rows.len()),removed>0)
            }
            "grant" => {
                let (account, chat) = address();
                let current = access::find_grant(status, params);
                let mut detail = format!(
                    "主控：{}\n插件：{plugin}\n账号：{account}\n会话：{chat}\n权限：{}",
                    peer_caption(&self.state, text(params, "peerId")),
                    array(&params["scopes"])
                        .iter()
                        .filter_map(Value::as_str)
                        .map(|scope| access::scope_label(scope, listener, composer))
                        .collect::<Vec<_>>()
                        .join("，")
                );
                if let Some(expiry) = params["expiresAt"].as_str() {
                    detail.push_str(&format!("\n\n授权有效期仍为 {}。", display_time(expiry)));
                }
                if composer {
                    detail = format!("{OWNER_COMPOSER_HINT}\n\n{detail}");
                } else if is_snapshot_grant {
                    detail = format!("{VISIBLE_SNAPSHOT_HINT}\n\n{detail}");
                }
                let allows_execution = array(&params["scopes"])
                    .iter()
                    .any(|scope| scope == "driver.execute");
                if allows_execution {
                    detail.push_str(&format!(
                        "\n\n{}\n请核对所选操作，尤其是发送、撤回、删除和更改。",
                        access::DRIVER_WORKFLOW
                    ));
                }
                (
                    if composer {
                        "保存复核发送授权"
                    } else if is_snapshot_grant {
                        "授权读取快照"
                    } else if listener.is_some() {
                        "授权查询监听状态"
                    } else if current.is_some() {
                        "更新授权"
                    } else {
                        "保存授权"
                    },
                    detail,
                    allows_execution,
                )
            }
            "revoke" => (
                "撤销授权",
                format!(
                    "撤销 {} 对 {} 的会话授权？事件转发规则需单独管理。",
                    text(params, "peerId"),
                    text(params, "chatId")
                ),
                true,
            ),
            "route" => {
                let (account, chat) = address();
                let target = text(params, "targetId");
                let event = text(params, "name");
                let listener = listener.filter(|kind| kind.event() == event);
                let event = match listener {
                    Some(kind) => kind.label(),
                    None => event,
                };
                let disclosure = if params["includeText"] == true {
                    match listener {
                        Some(VisibleListener::Commands) => "将转发检测到的指令文字。",
                        Some(VisibleListener::Incoming) => "将转发识别出的候选文字，可能误识别。",
                        None => "将向目标发送消息正文和发送者标识。",
                    }
                } else {
                    "只发送事件信息，不转发正文。"
                };
                let destination = target
                    .strip_prefix("peer:")
                    .map_or_else(|| target.to_owned(), |peer| peer_caption(&self.state, peer));
                (
                    "保存转发规则",
                    format!("插件：{plugin}\n事件：{event}\n账号：{account}\n会话：{chat}\n目标：{destination}\n{disclosure}"),
                    false,
                )
            }
            "unroute" => (
                "删除转发规则",
                format!("停止投递规则 {id} 后续的事件？"),
                true,
            ),
            "untarget" => (
                "删除主控端",
                format!(
                    "删除「{id}」并同时清除关联的 {} 条转发规则？",
                    array(&status["rules"])
                        .iter()
                        .filter(|r| r["targetId"] == id)
                        .count()
                ),
                true,
            ),
            "target" => (
                "添加主控端",
                format!(
                    "新增 {} 主控「{id}」。只有配置了事件转发规则后才会接收来信。",
                    text(params, "type")
                ),
                false,
            ),
            "approve" => {
                let Some(draft) = find(&status["pending"], id) else {
                    return;
                };
                let resources = &self.state["resources"][text(draft, "pluginId")];
                let (account, chat) = conversation_caption(
                    resources,
                    text(draft, "accountId"),
                    text(draft, "chatId"),
                );
                let operation = text(draft, "operation");
                let body = text(draft, "text");
                let action = if !operation.is_empty() {
                    operation
                } else {
                    text(draft, "tool")
                };
                let composer = conversation_resource(
                    resources,
                    text(draft, "accountId"),
                    text(draft, "chatId"),
                )
                .is_some_and(owner_composer);
                let hint = if !operation.is_empty() {
                    "请核对目标和完整摘要，确认了解这项操作的后果后，再通过 Windows Hello 批准。"
                } else if composer {
                    OWNER_COMPOSER_HINT
                } else {
                    "请在本机确认窗口核对目标和完整正文。若插件需要前台操作，请在验证后立即切回获批会话，保持输入框为空并暂停操作。"
                };
                let action = if action.is_empty() {
                    String::new()
                } else {
                    format!("操作：{action}\n")
                };
                let detail = format!("{action}账号：{account}\n会话：{chat}\n\n{body}\n\n{hint}");
                ("继续本人确认", detail, !operation.is_empty())
            }
            "reject" => ("拒绝操作", "拒绝后，当前操作将失效。".into(), true),
            _ => return,
        };
        let popup = egui::Modal::new(egui::Id::unique("plugin-change")).show(ui.ctx(), |ui| {
            ui.set_width((ui.ctx().content_rect().width() - 80.0).clamp(240.0, 424.0));
            ui.heading(caption);
            ui.add_space(5.0);
            egui::ScrollArea::vertical()
                .max_height(180.0)
                .show(ui, |ui| {
                    ui.add(egui::Label::new(detail).wrap());
                });
            ui.add_space(10.0);
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                let tone = if destructive {
                    ActionTone::Destructive
                } else {
                    ActionTone::Primary
                };
                if panel::device_action(ui, Icon::Check, caption, tone, !self.busy()).clicked() {
                    return Some(true);
                }
                if panel::action(ui, "取消", false, true).clicked() {
                    return Some(false);
                }
                None
            })
            .inner
        });
        if popup.inner == Some(true) {
            if let Some(cmd) = self.confirm.take() {
                self.send(cmd)
            }
        } else if popup.inner == Some(false) || popup.should_close() {
            self.confirm = None;
        }
    }
}

fn heading(ui: &mut Ui, item: &Value) {
    ui.horizontal_wrapped(|ui| {
        ui.label(RichText::new(title(item)).strong().size(17.0));
        ui.weak(format!("v{}", text(item, "version")));
    });
}

fn plugin_tile(ui: &mut Ui, name: &str) {
    let (rect, _) = ui.allocate_exact_size(egui::vec2(42.0, 42.0), egui::Sense::hover());
    let p = Palette::get(ui);
    ui.painter().rect_filled(rect, 11.0, p.selected);
    ui.painter().text(
        rect.center(),
        egui::Align2::CENTER_CENTER,
        name.chars().next().unwrap_or('＋'),
        egui::FontId::proportional(21.0),
        p.accent,
    );
}

fn approvals_panel(ui: &mut Ui, state: &Value, busy: bool) -> Option<Action> {
    let pending = array(&state["status"]["pending"]);
    let mut result = None;
    panel::section(ui, "本机待确认操作");
    if pending.is_empty() {
        panel::card(ui, false, |ui| {
            ui.strong("没有待确认操作");
            ui.weak("主控提交申请后，这里会显示目标和完整摘要。只生成预览时不会出现在确认列表。");
        });
    }
    for entry in pending {
        let id = text(entry, "id");
        let plugin_id = text(entry, "pluginId");
        let plugin = find(&state["status"]["plugins"], plugin_id).map_or(plugin_id, title);
        let (account, chat) = conversation_caption(
            &state["resources"][plugin_id],
            text(entry, "accountId"),
            text(entry, "chatId"),
        );
        ui.push_id(id, |ui| {
            panel::card(ui, true, |ui| {
                ui.horizontal_wrapped(|ui| {
                    ui.add(egui::Label::new(RichText::new(plugin).strong()).wrap());
                    panel::chip(ui, "待确认", Tone::Warning);
                });
                for detail in [
                    format!("主控：{}", peer_caption(state, text(entry, "peerId"))),
                    format!("账号：{account}"),
                    format!("会话：{chat}"),
                ] {
                    ui.add(egui::Label::new(RichText::new(detail).weak()).wrap());
                }
                let operation = text(entry, "operation");
                let tool = text(entry, "tool");
                if !operation.is_empty() {
                    ui.add(egui::Label::new(format!("操作：{operation}")).wrap());
                }
                if !tool.is_empty() && tool != operation {
                    ui.add(egui::Label::new(RichText::new(format!("工具：{tool}")).weak()).wrap());
                }
                ui.strong(if operation.is_empty() {
                    "待发送正文"
                } else {
                    "完整操作摘要"
                });
                egui::ScrollArea::vertical()
                    .id_salt(("plugin-draft", id))
                    .max_height(152.0)
                    .show(ui, |ui| {
                        ui.add(
                            egui::Label::new(text(entry, "text"))
                                .wrap()
                                .selectable(true),
                        );
                    });
                ui.add(
                    egui::Label::new(
                        RichText::new(format!(
                            "有效期至 {} · 编号 {id}",
                            display_time(text(entry, "expiresAt"))
                        ))
                        .weak(),
                    )
                    .wrap(),
                );
                ui.horizontal_wrapped(|ui| {
                    let can_act = !busy
                        && !id.is_empty()
                        && !text(entry, "text").is_empty()
                        && state["status"]["running"] == true;
                    if panel::action(ui, "本人确认", true, can_act).clicked() {
                        result = Some(("approve", json!({"id":id})))
                    }
                    if panel::link_action(
                        ui,
                        "拒绝",
                        ActionTone::Destructive,
                        !busy && !id.is_empty(),
                    )
                    .clicked()
                    {
                        result = Some(("reject", json!({"id":id})))
                    }
                });
            });
        });
    }
    result
}

#[cfg(test)]
impl Plugins {
    pub(crate) fn preview(&mut self, mode: &str) {
        self.state = json!({
            "type":"state",
            "status":{"running":true,"plugins":[{
                "id":"wechat","title":"微信","enabled":true,"state":"ready","version":"1.0.0","resources":true,
                "tools":(["get_capabilities","list_chats","get_conversation_state","get_chat_history","search_messages",
                        "list_chat_members","prepare_text","send_message","get_command_status"].map(|key|
                        json!({"name":format!("wechat_{key}"),"scope":"chats.read","effect":if key=="send_message"{"write"}else{"read"}}))),
                "events":["message.received","conversation.unread"]}],
                "targets":[{"id":"inbox","type":"codex"}],
                "rules":[{"id":"project","pluginId":"wechat","accountId":"work","chatId":"studio","targetId":"inbox","name":"message.received","includeText":false}],
                "grants":[{"pluginId":"wechat","accountId":"work","chatId":"studio","peerId":"desk","scopes":["history.read","chats.read"]}],
                "pending":[],"diagnostics":{"events":{"pending":0,"inFlight":0,"delivered":3,"unknown":0,"expired":0}}},
            "catalog":{"items":[{"id":"wechat","title":"微信","version":"1.0.0","description":"连接本机微信，按会话授权消息查询、来信通知和文本发送。","installed":true,"available":true}]},
            "peers":{"items":[{"id":"desk","name":"项目助手"}]},
            "resources":{"wechat":{"accounts":[{"id":"work","label":"工作账号（示例）","status":"online","resources":[
                {"id":"studio","label":"北区项目组","kind":"group"},
                {"id":"support","label":"合作伙伴","kind":"private"},
                {"id":"demo","label":"资料归档","kind":"group"}]}],
                "bindings":[{"accountId":"work","resourceId":"studio","receiveEvents":true}]}},
        });
        self.state["notice"] = json!("演示数据");
        match mode {
            "install" => {
                self.state["status"]["plugins"] = json!([]);
                self.state["status"]["rules"] = json!([]);
                self.state["status"]["grants"] = json!([]);
                self.state["status"]["targets"] = json!([]);
                self.state["catalog"]["items"][0]["installed"] = json!(false);
            }
            "snapshot" => {
                self.state["status"]["plugins"][0]["version"] = json!("1.2.0");
                self.state["catalog"]["items"][0]["version"] = json!("1.2.0");
                self.state["status"]["grants"] = json!([]);
                self.state["status"]["rules"] = json!([]);
                self.state["resources"]["wechat"] = json!({
                    "accounts":[{"id":"sample-window","label":"微信当前窗口 · 本机文字识别","status":"window_read_only",
                        "resources":[{"id":"sample-image","label":"文件传输助手","kind":"visible_snapshot"}]}],
                    "diagnostics":["仅能识别当前会话这一屏的文字。勾选前请核对，窗口变化后需重新检测。本机识别可能有误，无法自动监听或发送。"],
                    "bindings":[]
                });
                let mut e = Editor {
                    plugin: "wechat".to_owned(),
                    version: "1.2.0".to_owned(),
                    ..Default::default()
                };
                e.load(&self.state["resources"]["wechat"]);
                e.selected
                    .insert(("sample-window".into(), "sample-image".into()), false);
                self.editor = Some(e)
            }
            "connect" => {
                let mut e = Editor {
                    plugin: "wechat".to_owned(),
                    version: "1.0.0".to_owned(),
                    ..Default::default()
                };
                e.load(&self.state["resources"]["wechat"]);
                e.selected.insert(("work".into(), "support".into()), false);
                self.editor = Some(e)
            }
            "targets" => self.tab = Tab::Targets,
            "events" => self.tab = Tab::Events,
            "grant" => self.tab = Tab::Permissions,
            "approval" => {
                self.tab = Tab::Approvals;
                self.state["status"]["pending"] = json!([{"id":"demo-126","pluginId":"wechat","peerId":"desk",
                    "accountId":"work","chatId":"studio","text":"收到，周五 18:00 前交付。","expiresAt":"2026-12-12T10:10:00Z"}]);
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_composer_is_opt_in_and_binding_can_never_enable_events() {
        use egui_kittest::{kittest::Queryable, Harness};

        let mut editor = Editor {
            plugin: "sample".into(),
            ..Default::default()
        };
        let mut data = json!({"accounts":[{"id":"test","status":"online","resources":[
            {"id":"composer","label":"会话示例","kind":"owner_composer"}]}],"bindings":[]});
        editor.load(&data);
        let mut harness = Harness::builder()
            .with_size(egui::vec2(346.0, 760.0))
            .with_context_setup(|ctx| {
                crate::gfx::install_panel_fonts(ctx);
                panel::configure(ctx);
            })
            .build_ui_state(
                |ui, editor: &mut Editor| {
                    editor.draw(ui, &json!({"title":"示例"}), false, true);
                },
                editor,
            );
        harness.run_steps(3);
        assert!(harness.state().selected.is_empty());
        let _ = harness.get_by_label(OWNER_COMPOSER_HINT);
        harness.get_by_label("会话示例").click();
        harness.run_steps(3);
        harness.get_by_label("接收事件").click();
        harness.run_steps(3);
        let (_, payload) = harness.state().prepared_binding().unwrap();
        assert_eq!(
            payload["resources"],
            json!([{"accountId":"test","resourceId":"composer","receiveEvents":false}])
        );
        data["bindings"] =
            json!([{"accountId":"test","resourceId":"composer","receiveEvents":true}]);
        let mut editor = Editor::default();
        editor.load(&data);
        assert_eq!(
            editor.selected.values().copied().collect::<Vec<_>>(),
            [false]
        );
    }

    #[test]
    fn visible_listener_must_be_selected_and_receive_events_enabled_separately() {
        use egui_kittest::{kittest::Queryable, Harness};

        let mut editor = Editor {
            plugin: "sample".into(),
            ..Default::default()
        };
        editor.load(
            &json!({"accounts":[{"id":"test","status":"online","resources":[
            {"id":"command","label":"文件助手示例","kind":"visible_commands"}]}],"bindings":[]}),
        );
        let mut harness = Harness::builder()
            .with_size(egui::vec2(346.0, 760.0))
            .with_context_setup(|ctx| {
                crate::gfx::install_panel_fonts(ctx);
                panel::configure(ctx);
            })
            .build_ui_state(
                |ui, editor: &mut Editor| {
                    editor.draw(ui, &json!({"title":"示例"}), false, true);
                },
                editor,
            );
        harness.run_steps(3);
        let key = ("test".to_owned(), "command".to_owned());
        assert!(harness.state().selected.get(&key).is_none());
        harness.get_by_label("文件助手示例").click();
        harness.run_steps(3);
        assert_eq!(harness.state().selected.get(&key), Some(&false));
        harness.get_by_label("接收事件").click();
        harness.run_steps(3);
        let (_, payload) = harness.state().prepared_binding().unwrap();
        assert_eq!(
            payload["resources"],
            json!([
                {"accountId":"test","resourceId":"command","receiveEvents":true}
            ])
        );
    }
    #[test]
    fn invisible_bindings_survive_until_explicit_removal_and_new_ones_default_to_private() {
        let mut e = Editor::default();
        e.load(&json!({"accounts":[],"bindings":[{"accountId":"a","resourceId":"x","receiveEvents":true}]}));
        e.selected.insert(("b".into(), "x".into()), false);
        let items = binding_rows(&e.selected);
        assert_eq!(items.len(), 2);
        assert_eq!(
            items[1],
            json!({"accountId":"b","resourceId":"x","receiveEvents":false})
        );
        assert_eq!(items[0]["receiveEvents"], true);
        e.selected.remove(&("a".into(), "x".into()));
        assert_eq!(binding_rows(&e.selected).len(), 1);
    }

    #[test]
    fn stale_receipt_cannot_close_a_new_binding_form() {
        let mut p = Plugins::default();
        p.preview("connect");
        p.pending = Some(2);
        let mut data = p.state.clone();
        data["completed"] = json!({"action":"bind","id":"wechat","seq":1,"ok":true});
        p.line(data.clone());
        assert!(p.editor.is_some());
        assert_eq!(p.pending, Some(2));
        data["completed"]["seq"] = json!(2);
        p.line(data);
        assert!(p.editor.is_none());
        assert!(!p.busy());
    }

    #[test]
    fn resource_refresh_preserves_local_choices_and_adopts_concurrent_changes() {
        let mut editor = Editor::default();
        let key = |id: &str| ("a".to_owned(), id.to_owned());
        let data = json!({
            "accounts":[{"id":"a","resources":[{"id":"local"},{"id":"same"},{"id":"remote"}]}],
            "bindings":[{"accountId":"a","resourceId":"same","receiveEvents":false}]
        });
        editor.load(&data);
        editor.selected.insert(key("local"), false);
        editor.selected.insert(key("same"), true);
        let mut updated = data.clone();
        updated["bindings"] = json!([
            {"accountId":"a","resourceId":"remote","receiveEvents":false}
        ]);
        editor.load(&updated);
        assert_eq!(editor.conflicts, 1);
        assert_eq!(editor.selected.get(&key("local")), Some(&false));
        assert_eq!(editor.selected.get(&key("same")), None);
        assert_eq!(editor.selected.get(&key("remote")), Some(&false));
        assert!(editor.prepared_binding().is_none());
        editor.load(&updated);
        assert!(editor.prepared_binding().is_some());
        updated["accounts"][0]["resources"] = json!([{"id":"remote"}]);
        editor.load(&updated);
        assert_eq!(editor.unavailable_selections(), 1);
        assert!(editor.prepared_binding().is_none());
        assert!(editor.selected.contains_key(&key("local")));
    }

    #[test]
    fn read_only_window_clears_existing_event_selection() {
        let mut editor = Editor::default();
        let data = json!({
            "accounts":[{"id":"a","status":"window_read_only","resources":[{"id":"x"}]},
                {"id":"b","resources":[{"id":"y","kind":"window_read_only"}]}],
            "bindings":[{"accountId":"a","resourceId":"x","receiveEvents":true},
                {"accountId":"b","resourceId":"y","receiveEvents":true}]
        });
        editor.load(&data);
        assert_eq!(editor.read_only.len(), 2);
        assert!(editor.selected.values().all(|value| !value));
        assert_eq!(editor.unavailable_selections(), 0);
        assert!(editor.prepared_binding().is_some());
    }

    #[test]
    fn changing_the_visible_screen_requires_an_explicit_new_snapshot_selection() {
        let mut editor = Editor::default();
        let mut data = json!({
            "accounts":[{"id":"a","status":"window_read_only","resources":[{"id":"screen-1","kind":"visible_snapshot"}]}],
            "bindings":[{"accountId":"a","resourceId":"screen-1","receiveEvents":true}]
        });
        editor.load(&data);
        let first = ("a".to_owned(), "screen-1".to_owned());
        let next = ("a".to_owned(), "screen-2".to_owned());
        assert_eq!(editor.selected.get(&first), Some(&false));
        data["accounts"][0]["resources"][0]["id"] = json!("screen-2");
        editor.load(&data);
        assert!(editor.has_unavailable_snapshots());
        assert!(!editor.selected.contains_key(&next));
        editor.discard_unavailable_snapshots();
        assert!(editor.selected.is_empty());
        editor.selected.insert(next.clone(), false);
        editor.load(&data);
        assert_eq!(editor.selected.get(&next), Some(&false));
        assert!(editor.changes_summary().contains("绑定当前屏只读快照"));
        let (_, payload) = editor.prepared_binding().unwrap();
        assert_eq!(
            payload["resources"],
            json!([{"accountId":"a","resourceId":"screen-2","receiveEvents":false}])
        );
    }

    #[test]
    fn switching_account_releases_old_pending_operation_and_discards_private_drafts() {
        let mut plugins = Plugins::default();
        plugins.preview("connect");
        plugins.scope_epoch = Some(2);
        plugins.pending = Some(16);
        plugins.seq = 16;
        plugins.confirm = Some(("bind", json!({"id":"example"})));
        plugins.line(json!({"type":"state","scopeEpoch":3,"status":{"running":false,"plugins":[]},"busy":null}));
        assert!(!plugins.busy());
        assert_eq!(plugins.seq, 16);
        assert!(plugins.editor.is_none());
        assert!(plugins.confirm.is_none());
    }

    #[test]
    fn an_expired_request_closes_its_confirm_dialog_with_explanation() {
        let mut plugins = Plugins::default();
        plugins.preview("approval");
        plugins.confirm = Some(("approve", json!({"id":"demo-126"})));
        let mut state = plugins.state.clone();
        state["status"]["pending"] = json!([]);
        plugins.line(state);
        assert!(plugins.confirm.is_none());
        assert!(plugins.local_feedback.is_some());
    }

    #[test]
    fn approval_review_shows_the_requested_body_and_only_prepares_the_matching_id() {
        use egui_kittest::{kittest::Queryable, Harness};

        let mut plugins = Plugins {
            tab: Tab::Approvals,
            ..Default::default()
        };
        plugins.line(json!({
            "type":"state","status":{"running":true,"plugins":[{"id":"sample","title":"会话示例"}],"pending":[
                {"id":"request-id","pluginId":"sample","peerId":"demo-peer","accountId":"demo-account","chatId":"demo-room",
                    "text":"待核对的发送正文","expiresAt":"2026-12-31T01:00:00Z"}
            ]},"peers":{"items":[{"id":"demo-peer","name":"工作台"}]}
        }));
        let mut harness = Harness::builder()
            .with_size(egui::vec2(346.0, 760.0))
            .with_context_setup(|ctx| {
                crate::gfx::install_panel_fonts(ctx);
                panel::configure(ctx);
            })
            .build_ui_state(|ui, plugins: &mut Plugins| plugins.draw(ui), plugins);
        harness.run_steps(3);
        let _ = harness.get_by_label("待核对的发送正文");
        harness.get_by_label("本人确认").click();
        harness.run_steps(3);
        assert_eq!(
            harness.state().confirm,
            Some(("approve", json!({"id":"request-id"})))
        );
        assert!(
            harness.state().pending.is_none(),
            "review does not execute the send"
        );
    }

    #[test]
    fn driver_review_shows_the_signed_action_and_whole_summary_before_confirmation() {
        use egui_kittest::{kittest::Queryable, Harness};
        let mut plugins = Plugins {
            tab: Tab::Approvals,
            ..Default::default()
        };
        let summary = "在示例会话撤回选中的消息。\n请核对待操作的消息和可能的影响。";
        plugins.line(json!({"type":"state","status":{"running":true,"plugins":[{"id":"sample","title":"示例插件"}],"pending":[
            {"id":"review-id","pluginId":"sample","peerId":"demo-peer","accountId":"demo-account","chatId":"demo-room",
             "tool":"sample_message_recall","operation":"message.recall","text":summary,"expiresAt":"2026-12-31T01:00:00Z"}
        ]}}));
        let mut harness = Harness::builder()
            .with_size(egui::vec2(430.0, 850.0))
            .with_context_setup(|ctx| {
                crate::gfx::install_panel_fonts(ctx);
                panel::configure(ctx);
            })
            .build_ui_state(|ui, plugins: &mut Plugins| plugins.draw(ui), plugins);
        harness.run_steps(3);
        assert!(harness.query_by_label("操作：message.recall").is_some());
        assert!(harness
            .query_by_label("工具：sample_message_recall")
            .is_some());
        assert!(harness.query_by_label("完整操作摘要").is_some());
        assert!(harness.query_by_label(summary).is_some());
        harness.get_by_label("本人确认").click();
        harness.run_steps(3);
        let detail = format!("操作：message.recall\n账号：demo-account\n会话：demo-room\n\n{summary}\n\n请核对目标和完整摘要，确认了解这项操作的后果后，再通过 Windows Hello 批准。");
        assert!(harness.query_by_label(&detail).is_some());
        assert_eq!(
            harness.state().confirm,
            Some(("approve", json!({"id":"review-id"})))
        );
        assert!(harness.state().pending.is_none());
    }

    #[test]
    fn tool_library_groups_and_finds_signed_names_and_scopes() {
        use egui::accesskit::Role;
        use egui_kittest::{kittest::Queryable, Harness};
        let mut plugins = Plugins::default();
        plugins.line(json!({"type":"state","status":{"running":true,"plugins":[{"id":"sample","title":"示例插件",
             "version":"1.0.0","enabled":true,"state":"ready","tools":[
            {"name":"sample_message_recall","scope":"driver.message.recall","effect":"read","prepares":"sample_execute_operation"},
            {"name":"sample_history_list","scope":"driver.history.list","effect":"read"},
            {"name":"sample_execute_operation","scope":"driver.execute","effect":"write"}
        ]}]}}));
        let mut harness = Harness::builder()
            .with_size(egui::vec2(720.0, 800.0))
            .with_context_setup(|ctx| {
                crate::gfx::install_panel_fonts(ctx);
                panel::configure(ctx);
            })
            .build_ui_state(|ui, plugins: &mut Plugins| plugins.draw(ui), plugins);
        harness.run_steps(3);
        harness.get_by_label("工具与管理").click();
        harness.run_steps(3);
        assert!(harness.query_by_label("历史记录（1）").is_some());
        assert!(harness.query_by_label("消息（1）").is_some());
        let search = harness.get_by_role(Role::TextInput);
        search.focus();
        search.type_text("driver.message.recall");
        harness.run_steps(3);
        assert!(harness.query_by_label("sample_message_recall").is_some());
        assert!(harness.query_by_label("driver.message.recall").is_some());
        assert!(harness.query_by_label("发起审批").is_some());
        assert!(harness.query_by_label("历史记录（1）").is_none());
    }

    #[test]
    fn native_install_enable_and_binding_flow_keeps_unsaved_choices_on_a_changed_resource_list() {
        use egui_kittest::{kittest::Queryable, Harness};

        let mut plugin = json!({
            "id":"sample-chat", "title":"会话示例", "version":"1.0.0", "enabled":false,
            "state":"disabled", "resources":true, "canRollback":false
        });
        let mut state = json!({
            "type":"state", "scopeEpoch":0, "status":{"running":true,"plugins":[]}, "busy":null,
            "catalog":{"items":[{"id":"sample-chat","title":"会话示例","description":"示例会话","version":"1.0.0","available":true}]}
        });
        let mut plugins = Plugins::default();
        plugins.line(state.clone());
        let mut harness = Harness::builder()
            .with_size(egui::vec2(346.0, 760.0))
            .with_context_setup(|ctx| {
                crate::gfx::install_panel_fonts(ctx);
                panel::configure(ctx);
            })
            .build_ui_state(|ui, plugins: &mut Plugins| plugins.draw(ui), plugins);
        harness.run_steps(3);
        harness.get_by_label("一键安装").click();
        harness.run_steps(3);
        assert_eq!(
            harness.state_mut().confirm.take(),
            Some(("installCatalog", json!({"id":"sample-chat"})))
        );
        state["catalog"]["items"][0]["installed"] = json!(true);
        state["status"]["plugins"] = json!([plugin.clone()]);
        harness.state_mut().line(state.clone());
        harness.run_steps(3);
        harness.get_by_label("启用").click();
        harness.run_steps(3);
        assert_eq!(
            harness.state_mut().confirm.take(),
            Some(("enable", json!({"id":"sample-chat"})))
        );
        plugin["enabled"] = json!(true);
        plugin["state"] = json!("ready");
        state["status"]["plugins"] = json!([plugin]);
        harness.state_mut().line(state.clone());
        harness.run_steps(3);
        harness.get_by_label("连接账号").click();
        harness.run_steps(3);
        let seq = harness.state().pending.expect("resource discovery issued");
        let resources = json!({"accounts":[{"id":"account","label":"项目账号",
            "resources":[{"id":"chat","label":"项目测试会话","kind":"group"}]}],"bindings":[]});
        state["resources"]["sample-chat"] = resources.clone();
        state["completed"] = json!({"seq":seq,"id":"sample-chat","action":"resources","ok":true});
        harness.state_mut().line(state.clone());
        harness.run_steps(3);
        harness.get_by_label("项目测试会话").click();
        harness.run_steps(3);
        harness.get_by_label("保存会话").click();
        harness.run_steps(3);
        let seq = harness
            .state()
            .pending
            .expect("save rechecks resource visibility");
        assert!(harness.state().confirm.is_none());
        state["completed"]["seq"] = json!(seq);
        state["resources"]["sample-chat"]["accounts"][0]["resources"] = json!([]);
        harness.state_mut().line(state.clone());
        harness.run_steps(3);
        let editor = harness
            .state()
            .editor
            .as_ref()
            .expect("keep editor open on disappearance");
        assert_eq!(editor.unavailable_selections(), 1);
        assert!(harness.state().confirm.is_none());
        harness.get_by_label("重新检测").click();
        harness.run_steps(3);
        state["completed"]["seq"] = json!(harness.state().pending.unwrap());
        state["resources"]["sample-chat"] = resources;
        harness.state_mut().line(state.clone());
        harness.run_steps(3);
        harness.get_by_label("保存会话").click();
        harness.run_steps(3);
        state["completed"]["seq"] = json!(harness.state().pending.unwrap());
        harness.state_mut().line(state);
        assert_eq!(
            harness.state().confirm,
            Some((
                "bind",
                json!({"id":"sample-chat","resources":[
                    {"accountId":"account","resourceId":"chat","receiveEvents":false}
                ]})
            ))
        );
    }
}
