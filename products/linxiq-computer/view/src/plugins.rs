//! Local-only page in the existing device window. No browser, URL or HTTP listener.
mod access;
mod targets;

use crate::panel_style::{self as panel, ActionTone, Icon, Palette, Tone};
use crate::stream::emit;
use egui::{Align, Layout, RichText, Ui};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::mpsc::{self, Receiver, TryRecvError};

type Action = (&'static str, Value);
type Bindings = BTreeMap<(String, String), bool>;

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
    original: Bindings,
    selected: Bindings,
    query: String,
    loaded: bool,
}
impl Editor {
    fn load(&mut self, data: &Value) {
        self.original = array(&data["bindings"])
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
            .collect();
        self.selected = self.original.clone();
        self.loaded = true;
    }
    fn row(&mut self, ui: &mut Ui, key: (String, String), name: &str, kind: &str, available: bool) {
        let mut bound = self.selected.contains_key(&key);
        let token = key.clone();
        ui.push_id(token, |ui| {
            ui.horizontal(|ui| {
                let colors = Palette::get(ui);
                let caption = match kind {
                    "group" => "群聊",
                    "private" => "私聊",
                    "visible" => "临时",
                    "filehelper" => "文件传输",
                    "official" => "公众号",
                    _ if !available => "当前不可见",
                    _ => "",
                };
                let mut receive = self.selected.get(&key).copied().unwrap_or(false);
                let w = (ui.available_width() - 116.0).max(120.0);
                ui.allocate_ui_with_layout(
                    egui::vec2(w, 32.0),
                    Layout::left_to_right(Align::Center),
                    |ui| {
                        if ui
                            .checkbox(&mut bound, "")
                            .on_hover_text("允许使用这个会话")
                            .changed()
                        {
                            if bound {
                                self.selected.insert(key.clone(), false);
                                receive = false;
                            } else {
                                self.selected.remove(&key);
                                receive = false;
                            }
                        }
                        let label = if name.is_empty() { &key.1 } else { name };
                        let label_width = (ui.available_width()
                            - if caption.is_empty() { 6.0 } else { 94.0 })
                        .max(80.0);
                        ui.allocate_ui_with_layout(
                            egui::vec2(label_width, 22.0),
                            Layout::left_to_right(Align::Center),
                            |ui| {
                                let resp = ui
                                    .add(
                                        egui::Label::new(RichText::new(label).color(colors.ink))
                                            .truncate()
                                            .sense(egui::Sense::click()),
                                    )
                                    .on_hover_text(format!("{label}\n{}", key.1));
                                if resp.clicked() {
                                    bound = !bound;
                                    if bound {
                                        self.selected.insert(key.clone(), false);
                                        receive = false;
                                    } else {
                                        self.selected.remove(&key);
                                    }
                                }
                            },
                        );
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
                    },
                );
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if ui
                        .add_enabled(
                            bound && (available || receive),
                            egui::Checkbox::new(&mut receive, "接收事件"),
                        )
                        .changed()
                        && bound
                    {
                        self.selected.insert(key.clone(), receive);
                    }
                });
            });
        });
    }
    fn draw(
        &mut self,
        ui: &mut Ui,
        data: &Value,
        plugin: &Value,
        busy: bool,
    ) -> (bool, Option<Action>) {
        let mut leave = false;
        let mut action = None;
        ui.horizontal_wrapped(|ui| {
            if panel::device_action(ui, Icon::Back, "返回", ActionTone::Secondary, !busy).clicked()
            {
                leave = true
            }
            ui.strong(format!("连接账号  /  {}", title(plugin)));
            if panel::link_action(
                ui,
                "重新检测",
                ActionTone::Secondary,
                !busy && self.selected == self.original,
            )
            .clicked()
            {
                action = Some(("resources", json!({"id":self.plugin})));
            }
        });
        ui.add_space(5.0);
        ui.weak("只勾选希望接入的会话。接收事件默认关闭，转发目标和正文权限另行设置。");
        for issue in array(&data["diagnostics"]).iter().filter_map(Value::as_str) {
            ui.colored_label(Palette::get(ui).warning, issue);
        }
        if !self.loaded {
            if busy {
                ui.spinner();
            } else {
                ui.weak("未能获取会话，请重新检测。");
            }
            return (leave, action);
        }
        let accounts = array(&data["accounts"]);
        let known: BTreeSet<_> = accounts
            .iter()
            .flat_map(|a| {
                array(&a["resources"])
                    .iter()
                    .map(move |r| (text(a, "id").to_owned(), text(r, "id").to_owned()))
            })
            .collect();
        let missing: Vec<_> = self
            .original
            .keys()
            .filter(|k| !known.contains(*k))
            .cloned()
            .collect();
        ui.add_space(4.0);
        ui.horizontal_wrapped(|ui| {
            if panel::action(
                ui,
                "保存会话",
                true,
                !busy && self.original != self.selected,
            )
            .clicked()
            {
                action = Some((
                    "bind",
                    json!({"id":self.plugin,"resources":binding_rows(&self.selected)}),
                ));
            }
            ui.weak(format!(
                "已选择 {} 个，接收事件 {} 个",
                self.selected.len(),
                self.selected.values().filter(|v| **v).count()
            ));
            if !known.is_empty() {
                let width = ui.available_width().clamp(128.0, 230.0) - 16.0;
                panel::field(ui, &mut self.query, "搜索会话或标识", width, false, !busy);
            }
        });
        if accounts.is_empty() && array(&data["diagnostics"]).is_empty() {
            ui.weak("没有可接入的账号。请先登录对应应用并打开会话。");
        }
        let search = self.query.trim().to_lowercase();
        let mut visible = 0;
        ui.add_enabled_ui(!busy, |ui| {
            for a in accounts {
                let account = text(a, "id");
                let rows: Vec<_> = array(&a["resources"])
                    .iter()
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
                panel::section(ui, "已绑定、当前不可见的会话");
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
    confirm: Option<Action>,
    seq: u64,
    pending: Option<u64>,
}

impl Plugins {
    pub fn line(&mut self, message: Value) {
        if message["type"] != "state" {
            return;
        }
        let done = &message["completed"];
        if self.pending.is_some() && done["seq"].as_u64() == self.pending {
            self.pending = None;
            let action = text(done, "action");
            if done["ok"] == true {
                self.access.completed(action);
                self.targets.completed(action);
                if action == "install" {
                    self.path.clear();
                    self.installing = false;
                }
                if action == "bind" {
                    self.editor = None;
                }
                if action == "resources" {
                    if let Some(editor) = &mut self.editor {
                        if text(done, "id") == editor.plugin {
                            let data = &message["resources"][&editor.plugin];
                            if data.is_object() {
                                editor.load(data);
                            }
                        }
                    }
                }
            }
        }
        if self.editor.as_ref().is_some_and(|e| {
            !find(&message["status"]["plugins"], &e.plugin).is_some_and(|p| p["enabled"] == true)
        }) {
            self.editor = None;
        }
        if let Some((action, params)) = &self.confirm {
            if matches!(*action, "approve" | "reject")
                && find(&message["status"]["pending"], text(params, "id")).is_none()
            {
                self.confirm = None;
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
            self.send(("refresh", json!({})));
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
                    .selectable_label(self.tab == tab, RichText::new(label).size(if compact { 13.0 } else { 14.0 }))
                    .clicked()
                {
                    picked = tab;
                }
            }
        });
        if self.tab != picked {
            self.tab = picked;
            self.installing = false;
            self.editor = None;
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
        if state["status"]["running"] == false
            && !state["error"].is_string()
            && !state["status"]["plugins"].is_null()
        {
            ui.weak("插件运行未就绪。请检查本机在线状态、暂停设置和登录状态。");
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
            let item = find(plugins, &editor.plugin)?;
            let data = &state["resources"][&editor.plugin];
            let (back, request) = editor.draw(ui, data, item, busy);
            if back {
                self.editor = None;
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
                                    "更新"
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
                    "当前客户端没有随附插件。可以从本地安装已签名的插件包。"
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
                        }
                    });
                    if open {
                        ui.weak(format!("插件标识  {id}"));
                        for tool in array(&item["tools"]) {
                            ui.horizontal_wrapped(|ui| {
                                if tool["effect"] == "write" {
                                    panel::chip(ui, "写入", Tone::Warning);
                                } else {
                                    panel::chip(ui, "读取", Tone::Neutral);
                                }
                                ui.label(text(tool, "name"));
                                ui.weak(text(tool, "scope"));
                            });
                        }
                        for event in array(&item["events"]).iter().filter_map(Value::as_str) {
                            ui.horizontal_wrapped(|ui| {
                                panel::chip(ui, "事件", Tone::Accent);
                                ui.label(event);
                            });
                        }
                        ui.horizontal(|ui| {
                            if panel::link_action(ui, "回滚版本", ActionTone::Secondary, can_act)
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
        let plugin = find(&status["plugins"], id)
            .or_else(|| find(&self.state["catalog"]["items"], id))
            .map(title)
            .unwrap_or(id);
        let (caption, detail, destructive) = match *action {
            "installCatalog" if find(&status["plugins"], id).is_none() => (
                "安装插件",
                format!("在这台电脑安装「{plugin}」？安装后需要单独启用和授权。"),
                false,
            ),
            "installCatalog" => (
                "更新插件",
                format!("更新「{plugin}」将停用当前版本并清除旧绑定、授权和转发规则。"),
                true,
            ),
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
                ("保存会话",format!("「{plugin}」将接入 {} 个会话，其中 {receiving} 个接收事件。取消绑定 {removed} 个会话。取消绑定或关闭事件接收会移除不再适用的授权或转发规则。",rows.len()),removed>0)
            }
            "grant" => (
                "保存授权",
                format!(
                    "主控：{}\n插件：{}\n账号：{}\n会话：{}\n权限：{}",
                    text(params, "peerId"),
                    text(params, "pluginId"),
                    text(params, "accountId"),
                    text(params, "chatId"),
                    array(&params["scopes"])
                        .iter()
                        .filter_map(Value::as_str)
                        .map(access::scope_name)
                        .collect::<Vec<_>>()
                        .join("，")
                ),
                false,
            ),
            "revoke" => (
                "撤销授权",
                format!(
                    "撤销 {} 对 {} 的会话授权？事件转发规则需单独管理。",
                    text(params, "peerId"),
                    text(params, "chatId")
                ),
                true,
            ),
            "route" => (
                "保存转发规则",
                format!(
                    "事件：{}\n来源：{} / {}\n目标：{}\n{}",
                    text(params, "name"),
                    text(params, "accountId"),
                    text(params, "chatId"),
                    text(params, "targetId"),
                    if params["includeText"] == true {
                        "将向目标发送消息正文和发送者标识。"
                    } else {
                        "只发送事件信息，不转发正文。"
                    }
                ),
                false,
            ),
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
            "approve" => (
                "继续本人确认",
                "请在本机安全确认窗口核对目标和完整正文，完成身份验证后才会提交这一次操作。".into(),
                false,
            ),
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
            ui.weak("主控请求发送时，先在这里核对完整正文和目标。");
        });
    }
    for entry in pending {
        let id = text(entry, "id");
        ui.push_id(id, |ui| {
            panel::card(ui, true, |ui| {
                ui.horizontal_wrapped(|ui| {
                    ui.strong(format!(
                        "{}  /  {}",
                        text(entry, "pluginId"),
                        text(entry, "chatId")
                    ));
                    panel::chip(ui, "待确认", Tone::Warning);
                });
                ui.weak(format!(
                    "发起端 {}    账号 {}",
                    text(entry, "peerId"),
                    text(entry, "accountId")
                ));
                ui.add(egui::Label::new(text(entry, "text")).wrap());
                ui.weak(format!(
                    "有效期至 {}    编号 {id}",
                    text(entry, "expiresAt")
                ));
                ui.horizontal(|ui| {
                    let can_act = !busy && state["status"]["running"] == true;
                    if panel::action(ui, "本人确认", true, can_act).clicked() {
                        result = Some(("approve", json!({"id":id})))
                    }
                    if panel::link_action(ui, "拒绝", ActionTone::Destructive, !busy).clicked() {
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
            "connect" => {
                let mut e = Editor {
                    plugin: "wechat".to_owned(),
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
}
