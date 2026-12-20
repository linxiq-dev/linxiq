//! Native Plugin Center: pure plugin lifecycle manager + generic host for plugin-provided settings pages.
use crate::panel_style::{self as panel, ActionTone, Icon, Palette, Tone};
use crate::stream::emit;
use egui::{Align, ComboBox, Layout, RichText, Ui};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::time::{Duration, Instant};

type Action = (&'static str, Value);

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
fn chip_tone(name: &str) -> Tone {
    match name {
        "success" => Tone::Success,
        "accent" => Tone::Accent,
        "warning" => Tone::Warning,
        _ => Tone::Neutral,
    }
}
fn action_tone(name: &str) -> ActionTone {
    match name {
        "primary" => ActionTone::Primary,
        "destructive" => ActionTone::Destructive,
        _ => ActionTone::Secondary,
    }
}

#[derive(Default)]
struct OpenSettings {
    plugin: String,
    version: String,
    drafts: BTreeMap<String, String>,
    poll_at: Option<Instant>,
}

#[derive(Default)]
pub struct Plugins {
    state: Value,
    open_settings: Option<OpenSettings>,
    installing: bool,
    path: String,
    picker: Option<Receiver<Option<String>>>,
    expanded: Option<String>,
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
                self.open_settings = None;
                self.confirm = None;
                self.expanded = None;
                self.installing = false;
                self.path.clear();
                self.picker = None;
                self.local_feedback = None;
            }
        }
        let done = &message["completed"];
        if self.pending.is_some() && done["seq"].as_u64() == self.pending {
            self.pending = None;
            if done["ok"] == true && text(done, "action") == "install" {
                self.path.clear();
                self.installing = false;
            }
            if done["ok"] == true && matches!(text(done, "action"), "settingsGet" | "settingsSet") {
                if let Some(open) = &mut self.open_settings {
                    open.drafts.clear();
                }
            }
            if matches!(text(done, "action"), "settingsGet" | "settingsPoll" | "settingsSet") {
                if let Some(open) = &mut self.open_settings {
                    open.poll_at = (done["ok"] == true
                        && text(done, "id") == open.plugin
                        && message["settings"][&open.plugin]["refreshPending"] == true)
                        .then(|| Instant::now() + Duration::from_secs(1));
                }
            }
        }
        let status = &message["status"];
        if self.open_settings.as_ref().is_some_and(|open| {
            match find(&status["plugins"], &open.plugin) {
                Some(plugin) => {
                    plugin["enabled"] != true || text(plugin, "version") != open.version
                }
                None => status["running"] == true || self.scope_epoch.is_none(),
            }
        }) {
            self.open_settings = None;
            self.local_feedback = Some("插件已停用、移除或更换版本，已返回插件列表。");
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
        );
    }

    fn needs_confirmation(&self, (action, params): &Action) -> bool {
        match *action {
            "remove" | "rollback" => true,
            // A newer version of the same publisher keeps everything: one click.
            "installCatalog" => {
                let id = text(params, "id");
                find(&self.state["status"]["plugins"], id).is_some()
                    && find(&self.state["catalog"]["items"], id)
                        .is_none_or(|item| item["update"] != true)
            }
            _ => false,
        }
    }

    fn dispatch(&mut self, cmd: Action) {
        if self.needs_confirmation(&cmd) {
            self.confirm = Some(cmd);
        } else {
            self.send(cmd);
        }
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
            if let Some(open) = self.open_settings.as_ref().filter(|open| {
                self.state["status"]["running"] == true
                    && find(&self.state["status"]["plugins"], &open.plugin).is_some()
            }) {
                self.send(("settingsGet", json!({"id": open.plugin})));
            } else {
                self.send(("refresh", json!({})));
            }
        }
        if self.open_settings.is_none()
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
                        self.path = path;
                    }
                }
                Err(TryRecvError::Disconnected) => self.picker = None,
                Err(TryRecvError::Empty) => {}
            }
        }
        let state = self.state.clone();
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
        let reason = state["status"]["availabilityMessage"].as_str()
            .or_else(|| state["availabilityMessage"].as_str()).filter(|s| !s.is_empty());
        if let Some(reason) = reason {
            ui.colored_label(Palette::get(ui).warning, reason);
        } else if state["status"]["running"] == false && !state["error"].is_string() && !state["busy"].is_string() {
            ui.weak("插件服务未就绪。请确认当前电脑已登录且连接正常，并检查「本机接入」是否暂停。恢复后点「刷新」。");
        }
        let busy = self.busy();
        let scroll = egui::ScrollArea::vertical()
            .id_salt((
                "plugins",
                self.open_settings.as_ref().map(|open| open.plugin.clone()),
            ))
            .auto_shrink([false, false]);
        let requested = scroll
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                if self.open_settings.is_some() {
                    self.draw_plugin_settings(ui, &state, busy)
                } else {
                    self.draw_manager(ui, &state, busy)
                }
            })
            .inner;
        if let Some(cmd) = requested {
            self.dispatch(cmd);
        }
        if !self.busy() && self.confirm.is_none() {
            if let Some(open) = &mut self.open_settings {
                if let Some(poll_at) = open.poll_at {
                    if let Some(remaining) = poll_at.checked_duration_since(Instant::now()) {
                        ui.ctx().request_repaint_after(remaining);
                    } else {
                        open.poll_at = None;
                        let poll = ("settingsPoll", json!({"id": open.plugin}));
                        self.send(poll);
                    }
                }
            }
        }
        self.confirmation(ui);
    }

    fn draw_plugin_settings(&mut self, ui: &mut Ui, state: &Value, busy: bool) -> Option<Action> {
        let Some(open) = self.open_settings.as_mut() else {
            return None;
        };
        let plugin_id = open.plugin.clone();
        let Some(plugin) = find(&state["status"]["plugins"], &plugin_id) else {
            ui.weak("暂时无法读取此插件状态，请返回刷新。");
            if panel::action(ui, "返回插件列表", false, !busy).clicked() {
                self.open_settings = None;
                self.local_feedback = None;
            }
            return None;
        };
        let running = state["status"]["running"] == true && plugin["state"] == "ready";
        let page = &state["settings"][&plugin_id];
        let mut back = false;
        let mut action: Option<Action> = None;

        ui.horizontal_wrapped(|ui| {
            if panel::device_action(ui, Icon::Back, "返回", ActionTone::Secondary, !busy).clicked()
            {
                back = true;
            }
            let page_title = text(page, "title");
            let heading_text = if page_title.is_empty() {
                format!("{}设置", title(plugin))
            } else {
                page_title.to_owned()
            };
            ui.label(RichText::new(heading_text).strong().size(16.0));
            if page.is_object() {
                for btn in array(&page["actions"]) {
                    let act_id = text(btn, "id");
                    let label = text(btn, "label");
                    if act_id.is_empty() || label.is_empty() {
                        continue;
                    }
                    let enabled = !busy && running && btn["disabled"] != true;
                    if panel::link_action(ui, label, action_tone(text(btn, "tone")), enabled)
                        .clicked()
                    {
                        action = Some((
                            "settingsSet",
                            json!({ "id": plugin_id, "change": { "action": act_id } }),
                        ));
                    }
                }
            } else if panel::link_action(ui, "重新读取", ActionTone::Secondary, !busy && running)
                .clicked()
            {
                action = Some(("settingsGet", json!({ "id": plugin_id })));
            }
        });
        if back {
            self.open_settings = None;
            self.local_feedback = None;
            return None;
        }
        ui.add_space(4.0);
        if !page.is_object() {
            if busy {
                ui.horizontal(|ui| {
                    ui.spinner();
                    ui.weak("正在加载插件配置…");
                });
            } else {
                ui.weak("未能加载插件配置，请点「重新读取」。");
            }
            return action;
        }
        let subtitle = text(page, "subtitle");
        if !subtitle.is_empty() {
            ui.add(egui::Label::new(RichText::new(subtitle).weak().size(13.0)).wrap());
        }
        let page_warning = text(page, "warning");
        if !page_warning.is_empty() {
            ui.add(
                egui::Label::new(RichText::new(page_warning).color(Palette::get(ui).warning))
                    .wrap(),
            );
        }
        let page_notice = text(page, "notice");
        if !page_notice.is_empty() {
            ui.add(
                egui::Label::new(RichText::new(page_notice).color(Palette::get(ui).success)).wrap(),
            );
        }

        let sections = array(&page["sections"]);
        if sections.is_empty() {
            panel::card(ui, false, |ui| {
                ui.weak("该插件当前没有需要配置的选项。");
            });
            return action;
        }

        ui.add_enabled_ui(!busy && running, |ui| {
            for (s_idx, section) in sections.iter().enumerate() {
                panel::section(ui, text(section, "title"));
                let sec_desc = text(section, "description");
                if !sec_desc.is_empty() {
                    ui.add(
                        egui::Label::new(RichText::new(sec_desc).weak().size(12.0)).wrap(),
                    );
                }
                let items = array(&section["items"]);
                panel::card(ui, false, |ui| {
                    if items.is_empty() {
                        let empty = text(section, "empty");
                        ui.weak(if empty.is_empty() {
                            "暂无可配置项。"
                        } else {
                            empty
                        });
                        return;
                    }
                    for (i_idx, item) in items.iter().enumerate() {
                        if i_idx > 0 {
                            ui.separator();
                        }
                        if let Some(cmd) =
                            draw_settings_item(ui, &plugin_id, item, &mut open.drafts, (s_idx, i_idx))
                        {
                            action = Some(cmd);
                        }
                    }
                });
            }
        });
        action
    }

    fn draw_manager(&mut self, ui: &mut Ui, state: &Value, busy: bool) -> Option<Action> {
        let status = &state["status"];
        let plugins = &status["plugins"];
        let mut action = None;
        let online = status["running"] == true;
        let can_act = !busy && online && status["availabilityMessage"].as_str().is_none_or(str::is_empty);

        if self.installing {
            ui.add_space(4.0);
            let colors = Palette::get(ui);
            panel::card(ui, false, |ui| {
                ui.strong("从本机安装签名插件");
                ui.weak("选择 .lxp 文件或已签名的插件目录。");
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
                        action = Some(("install", json!({"sourceDir": file})));
                    }
                });
                if !self.path.is_empty() && !std::path::Path::new(self.path.trim()).is_absolute() {
                    ui.colored_label(colors.warning, "需要完整的本机文件路径。");
                }
            });
        }

        let catalog = array(&state["catalog"]["items"]);
        if let Some(notice) = state["catalog"]["notice"].as_str() {
            ui.weak(notice);
        }
        let choices: Vec<_> = catalog
            .iter()
            .filter(|p| p["installed"] != true && p["update"] != true)
            .collect();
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
                                            item["reason"].as_str().filter(|s| !s.is_empty())
                                                .unwrap_or("当前电脑无法安装此版本，请检查系统兼容性和客户端更新。"),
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
                                    action = Some(("installCatalog", json!({"id": item["id"]})));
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
                ui.strong("还没有安装插件");
                ui.weak("安装并启用后，账号里允许「使用插件」的 Agent 就能用它。在插件的「设置」里选择它能用哪些内容。");
            });
        }

        for item in array(plugins) {
            let id = text(item, "id");
            let ready = item["state"] == "ready" && online;
            let enabled = item["enabled"] == true;
            let has_settings = item["settings"] == true;
            let newer = find(&state["catalog"]["items"], id).filter(|offer| offer["update"] == true);
            ui.push_id(("installed", id), |ui| {
                panel::card(ui, false, |ui| {
                    ui.horizontal(|ui| {
                        plugin_tile(ui, title(item));
                        let right_reserve = if enabled && has_settings { 160.0 } else { 100.0 }
                            + if newer.is_some() { 64.0 } else { 0.0 };
                        let w = (ui.available_width() - right_reserve).max(110.0);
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
                                    if let Some(offer) = newer {
                                        panel::chip(
                                            ui,
                                            &format!("有新版 v{}", text(offer, "version")),
                                            Tone::Accent,
                                        );
                                    }
                                });
                            },
                        );
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if enabled {
                                if has_settings
                                    && panel::action(ui, "设置", true, !busy && ready).clicked()
                                {
                                    self.open_settings = Some(OpenSettings {
                                        plugin: id.to_owned(),
                                        version: text(item, "version").to_owned(),
                                        drafts: BTreeMap::new(),
                                        poll_at: None,
                                    });
                                    action = Some(("settingsGet", json!({"id": id})));
                                }
                                if panel::link_action(ui, "停用", ActionTone::Secondary, !busy)
                                    .clicked()
                                {
                                    action = Some(("disable", json!({"id": id})));
                                }
                            } else if panel::action(ui, "启用", true, can_act).clicked() {
                                action = Some(("enable", json!({"id": id})));
                            }
                            if newer.is_some()
                                && panel::link_action(ui, "更新", ActionTone::Primary, can_act)
                                    .clicked()
                            {
                                action = Some(("installCatalog", json!({"id": id})));
                            }
                        });
                    });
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
                        if panel::link_action(
                            ui,
                            if open { "收起管理" } else { "更多管理" },
                            ActionTone::Secondary,
                            true,
                        )
                        .clicked()
                        {
                            self.expanded = if open { None } else { Some(id.to_owned()) };
                        }
                    });
                    if open {
                        let log = state["logs"][id].as_str();
                        ui.horizontal_wrapped(|ui| {
                            let label = if log.is_some() { "刷新日志" } else { "运行日志" };
                            if panel::link_action(ui, label, ActionTone::Secondary, !busy).clicked() {
                                action = Some(("logs", json!({"id": id})));
                            }
                            if item["canRollback"] == true
                                && panel::link_action(
                                    ui,
                                    "回滚版本",
                                    ActionTone::Secondary,
                                    can_act,
                                )
                                .clicked()
                            {
                                action = Some(("rollback", json!({"id": id})));
                            }
                            if panel::link_action(ui, "移除插件", ActionTone::Destructive, can_act)
                                .clicked()
                            {
                                action = Some(("remove", json!({"id": id})));
                            }
                        });
                        if let Some(log) = log {
                            draw_log(ui, log);
                        }
                    }
                });
            });
        }

        let counters = &status["diagnostics"]["events"];
        if status["diagnostics"]["configurationError"] == true || counters["storageError"] == true {
            ui.colored_label(
                Palette::get(ui).warning,
                "本机插件配置或事件存储异常，请检查本机运行环境后刷新。",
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
        let (caption, detail) = match *action {
            "installCatalog" => {
                let before = find(&status["plugins"], id).map_or("", |p| text(p, "version"));
                let after =
                    find(&self.state["catalog"]["items"], id).map_or("", |p| text(p, "version"));
                (
                    "切换插件版本",
                    format!("「{plugin}」将由 v{before} 切换到 v{after}。如果不是同一个发布者，插件会先停用，原来的设置和授权也会清除。"),
                )
            }
            "remove" => (
                "移除插件",
                format!("移除「{plugin}」？插件私有数据目录会保留。"),
            ),
            "rollback" => (
                "回滚版本",
                format!("将「{plugin}」回滚到上一已签名版本？"),
            ),
            _ => return,
        };
        let popup = egui::Modal::new(egui::Id::unique("plugin-change")).show(ui.ctx(), |ui| {
            ui.set_width((ui.ctx().content_rect().width() - 80.0).clamp(240.0, 400.0));
            ui.heading(caption);
            ui.add_space(5.0);
            ui.add(egui::Label::new(detail).wrap());
            ui.add_space(10.0);
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if panel::device_action(
                    ui,
                    Icon::Check,
                    caption,
                    ActionTone::Destructive,
                    !self.busy(),
                )
                .clicked()
                {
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
                self.send(cmd);
            }
        } else if popup.inner == Some(false) || popup.should_close() {
            self.confirm = None;
        }
    }
}

fn draw_settings_item(
    ui: &mut Ui,
    plugin_id: &str,
    item: &Value,
    drafts: &mut BTreeMap<String, String>,
    salt: (usize, usize),
) -> Option<Action> {
    let kind = text(item, "kind");
    let key = text(item, "key");
    let label = text(item, "label");
    let description = text(item, "description");
    let badge = text(item, "badge");
    let badge_tone = chip_tone(text(item, "badgeTone"));
    let disabled = item["disabled"] == true;
    let mut action = None;

    ui.push_id(("settings-item", salt, key), |ui| {
        match kind {
            "toggle" => {
                let checked = item["value"] == true;
                ui.horizontal(|ui| {
                    let w = (ui.available_width() - 56.0).max(120.0);
                    ui.allocate_ui_with_layout(
                        egui::vec2(w, 0.0),
                        Layout::top_down(Align::Min),
                        |ui| {
                            ui.horizontal_wrapped(|ui| {
                                ui.label(RichText::new(label).strong().size(13.5));
                                if !badge.is_empty() {
                                    panel::chip(ui, badge, badge_tone);
                                }
                            });
                            if !description.is_empty() {
                                ui.add(
                                    egui::Label::new(
                                        RichText::new(description).weak().size(12.0),
                                    )
                                    .wrap(),
                                );
                            }
                        },
                    );
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if panel::toggle(ui, checked, !disabled && !key.is_empty(), label).clicked()
                        {
                            action = Some((
                                "settingsSet",
                                json!({ "id": plugin_id, "change": { "key": key, "value": !checked } }),
                            ));
                        }
                    });
                });
            }
            "select" => {
                let current = text(item, "value");
                let options = array(&item["options"]);
                let selected_label = options
                    .iter()
                    .find(|opt| text(opt, "value") == current)
                    .map_or(current, |opt| text(opt, "label"));
                let mut label_id = None;
                ui.horizontal_wrapped(|ui| {
                    label_id = Some(ui.label(RichText::new(label).strong().size(13.5)).id);
                    if !badge.is_empty() {
                        panel::chip(ui, badge, badge_tone);
                    }
                });
                if !description.is_empty() {
                    ui.add(
                        egui::Label::new(RichText::new(description).weak().size(12.0)).wrap(),
                    );
                }
                let width = ui.available_width().clamp(160.0, 360.0);
                ui.add_enabled_ui(!disabled && !key.is_empty(), |ui| {
                    let response = ComboBox::from_id_salt(("settings-select", salt, key))
                        .selected_text(if selected_label.is_empty() {
                            "请选择"
                        } else {
                            selected_label
                        })
                        .width(width)
                        .wrap()
                        .show_ui(ui, |ui| {
                            for opt in options {
                                let opt_val = text(opt, "value");
                                let opt_label = text(opt, "label");
                                if ui
                                    .add(
                                        egui::Button::selectable(current == opt_val, opt_label)
                                            .wrap(),
                                    )
                                    .clicked()
                                    && current != opt_val
                                {
                                    action = Some((
                                        "settingsSet",
                                        json!({ "id": plugin_id, "change": { "key": key, "value": opt_val } }),
                                    ));
                                    ui.close();
                                }
                            }
                        })
                        .response;
                    if let Some(id) = label_id {
                        response.labelled_by(id);
                    }
                });
            }
            "button" => {
                let act = text(item, "action");
                let tone = action_tone(text(item, "tone"));
                ui.horizontal(|ui| {
                    let w = (ui.available_width() - 120.0).max(120.0);
                    ui.allocate_ui_with_layout(
                        egui::vec2(w, 0.0),
                        Layout::top_down(Align::Min),
                        |ui| {
                            ui.label(RichText::new(label).strong().size(13.5));
                            if !description.is_empty() {
                                ui.add(
                                    egui::Label::new(
                                        RichText::new(description).weak().size(12.0),
                                    )
                                    .wrap(),
                                );
                            }
                        },
                    );
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        let btn_text = if badge.is_empty() { label } else { badge };
                        if panel::link_action(ui, btn_text, tone, !disabled && !act.is_empty())
                            .clicked()
                        {
                            let mut change = json!({ "action": act });
                            if !key.is_empty() {
                                change["key"] = Value::String(key.to_owned());
                            }
                            action = Some(("settingsSet", json!({ "id": plugin_id, "change": change })));
                        }
                    });
                });
            }
            "text" | "number" => {
                let current = text(item, "value");
                let placeholder = text(item, "placeholder");
                let draft = drafts
                    .entry(key.to_owned())
                    .or_insert_with(|| current.to_owned());
                let label_id = ui.label(RichText::new(label).strong().size(13.5)).id;
                if !description.is_empty() {
                    ui.add(
                        egui::Label::new(RichText::new(description).weak().size(12.0)).wrap(),
                    );
                }
                ui.horizontal(|ui| {
                    let width = (ui.available_width() - 84.0).clamp(120.0, 280.0);
                    panel::field(ui, draft, placeholder, width, false, !disabled)
                        .labelled_by(label_id);
                    let dirty = draft.as_str() != current;
                    if panel::action(ui, "保存", true, !disabled && dirty && !key.is_empty())
                        .clicked()
                    {
                        let value = if kind == "number" {
                            draft
                                .trim()
                                .parse::<i64>()
                                .map(Value::from)
                                .unwrap_or_else(|_| Value::String(draft.clone()))
                        } else {
                            Value::String(draft.clone())
                        };
                        action = Some((
                            "settingsSet",
                            json!({ "id": plugin_id, "change": { "key": key, "value": value } }),
                        ));
                    }
                });
            }
            _ => {
                ui.horizontal_wrapped(|ui| {
                    ui.label(RichText::new(label).strong().size(13.5));
                    if !badge.is_empty() {
                        panel::chip(ui, badge, badge_tone);
                    }
                });
                if !description.is_empty() {
                    ui.add(
                        egui::Label::new(RichText::new(description).weak().size(12.0)).wrap(),
                    );
                }
            }
        }
    });
    action
}

/// The newest lines a plugin wrote, kept on this computer only.
fn draw_log(ui: &mut Ui, log: &str) {
    if log.is_empty() {
        ui.weak("还没有记录。");
        return;
    }
    ui.weak("只保存在这台电脑上，不会发给 Agent。");
    egui::ScrollArea::both()
        .id_salt("plugin-log")
        .max_height(200.0)
        .auto_shrink([false, true])
        .stick_to_bottom(true)
        .show(ui, |ui| {
            ui.add(
                egui::Label::new(RichText::new(log).monospace().size(11.5))
                    .wrap_mode(egui::TextWrapMode::Extend)
                    .selectable(true),
            );
        });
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

#[cfg(test)]
impl Plugins {
    pub(crate) fn preview(&mut self, mode: &str) {
        self.state = json!({
            "type": "state",
            "status": {
                "running": true,
                "plugins": [{
                    "id": "connector",
                    "title": "桌面连接器",
                    "enabled": true,
                    "state": "ready",
                    "version": "1.6.0",
                    "settings": true,
                    "resources": true,
                    "tools": [],
                    "events": ["message.received"]
                }],
                "targets": [],
                "diagnostics": {}
            },
            "catalog": {
                "items": [{
                    "id": "connector",
                    "title": "桌面连接器",
                    "version": "1.6.0",
                    "description": "本机应用接入插件，提供实例绑定、能力开关与事件路由。",
                    "installed": true,
                    "available": true
                }]
            },
            "peers": {
                "items": [
                    {"id": "agent-1", "name": "DESK-PC 上的 Antigravity"},
                    {"id": "agent-2", "name": "DESK-PC 上的 Codex"}
                ]
            },
            "settings": {
                "connector": {
                    "title": "连接器设置",
                    "subtitle": "绑定本机应用实例、开关能力并选择接收事件的 Agent。",
                    "actions": [{"id": "refresh", "label": "重新检测", "tone": "secondary"}],
                    "sections": [
                        {
                            "id": "instances",
                            "title": "本机实例",
                            "items": [{
                                "kind": "toggle",
                                "key": "instance:account:demo",
                                "label": "本机实例 · demo",
                                "description": "已登录 · 已就绪",
                                "badge": "已就绪",
                                "badgeTone": "success",
                                "value": true
                            }]
                        },
                        {
                            "id": "capabilities",
                            "title": "能力开关",
                            "items": [
                                {"kind": "toggle", "key": "capability:read", "label": "读取内容", "description": "允许读取会话与历史内容", "value": true},
                                {"kind": "toggle", "key": "capability:write", "label": "执行写入与操作", "description": "允许 Agent 执行发送与操作，关闭时仅只读", "value": true},
                                {"kind": "toggle", "key": "capability:events", "label": "接收事件推送", "description": "收到新事件时自动路由到下方指定的 Agent", "value": false}
                            ]
                        },
                        {
                            "id": "routing",
                            "title": "事件路由",
                            "items": [{
                                "kind": "select",
                                "key": "route:default_agent",
                                "label": "路由到 Agent",
                                "description": "开启事件推送后，新事件将自动交给该 Agent",
                                "value": "peer:agent-1",
                                "options": [
                                    {"value": "", "label": "不自动转发"},
                                    {"value": "peer:agent-1", "label": "DESK-PC 上的 Antigravity"},
                                    {"value": "peer:agent-2", "label": "DESK-PC 上的 Codex"}
                                ]
                            }]
                        },
                        {
                            "id": "writers",
                            "title": "可以执行写操作的 Agent",
                            "description": "同意过一次就一直有效。插件标明每次都要确认的操作不在此列，仍会每次问你。",
                            "items": [{"kind": "button", "key": "agent-2", "action": "linxiq:revoke", "label": "DESK-PC 上的 Codex", "description": "2026-12-14 同意", "badge": "收回", "tone": "destructive"}]
                        }
                    ]
                }
            }
        });
        match mode {
            "install" => {
                self.state["status"]["plugins"] = json!([]);
                self.state["catalog"]["items"][0]["installed"] = json!(false);
            }
            "update" => {
                self.state["catalog"]["items"][0]["version"] = json!("1.7.0");
                self.state["catalog"]["items"][0]["installed"] = json!(false);
                self.state["catalog"]["items"][0]["update"] = json!(true);
                self.state["logs"] = json!({"connector": "2026-12-14 16:00:00 [灵栖] 启动 v1.6.0\n2026-12-14 16:00:00 [灵栖] 已就绪\n2026-12-14 16:00:03 window found, reading the account"});
                self.expanded = Some("connector".into());
            }
            "connect" | "settings" => {
                self.open_settings = Some(OpenSettings {
                    plugin: "connector".into(),
                    version: "1.6.0".into(),
                    drafts: BTreeMap::new(),
                    poll_at: None,
                });
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn background_settings_poll_preserves_drafts_and_stops_after_detection() {
        let mut plugins = Plugins::default();
        plugins.preview("settings");
        let mut state = plugins.state.clone();
        state["settings"]["connector"]["refreshPending"] = json!(true);
        state["completed"] = json!({"seq": 1, "id": "connector", "action": "settingsGet", "ok": true});
        plugins.pending = Some(1);
        plugins.line(state.clone());
        let open = plugins.open_settings.as_mut().unwrap();
        assert!(open.poll_at.is_some());
        open.drafts.insert("draft".into(), "unsaved text".into());

        state["settings"]["connector"]["refreshPending"] = json!(false);
        state["completed"] = json!({"seq": 2, "id": "connector", "action": "settingsPoll", "ok": true});
        plugins.pending = Some(2);
        plugins.line(state);
        let open = plugins.open_settings.unwrap();
        assert!(open.poll_at.is_none());
        assert_eq!(open.drafts["draft"], "unsaved text");
    }

    #[test]
    fn manager_installs_enables_and_opens_plugin_provided_settings_without_extra_modals() {
        use egui_kittest::{kittest::Queryable, Harness};

        let mut plugin = json!({
            "id": "sample", "title": "示例插件", "version": "1.0.0", "enabled": false,
            "state": "disabled", "settings": true, "canRollback": false
        });
        let mut state = json!({
            "type": "state", "scopeEpoch": 0, "status": {"running": true, "plugins": []}, "busy": null,
            "catalog": {"items": [{"id": "sample", "title": "示例插件", "description": "演示插件", "version": "1.0.0", "available": true}]}
        });
        let mut plugins = Plugins::default();
        plugins.line(state.clone());
        let mut harness = Harness::builder()
            .with_size(egui::vec2(520.0, 720.0))
            .with_context_setup(|ctx| {
                crate::gfx::install_panel_fonts(ctx);
                panel::configure(ctx);
            })
            .build_ui_state(|ui, plugins: &mut Plugins| plugins.draw(ui), plugins);
        harness.run_steps(3);
        harness.get_by_label("一键安装").click();
        harness.run_steps(3);
        assert!(harness.state().confirm.is_none());
        let seq = harness.state().pending.expect("install sent");
        state["catalog"]["items"][0]["installed"] = json!(true);
        state["status"]["plugins"] = json!([plugin.clone()]);
        state["completed"] = json!({"seq": seq, "id": "sample", "action": "installCatalog", "ok": true});
        harness.state_mut().line(state.clone());
        harness.run_steps(3);

        harness.get_by_label("启用").click();
        harness.run_steps(3);
        assert!(harness.state().confirm.is_none());
        let seq = harness.state().pending.expect("enable sent");
        plugin["enabled"] = json!(true);
        plugin["state"] = json!("ready");
        state["status"]["plugins"] = json!([plugin]);
        state["completed"] = json!({"seq": seq, "id": "sample", "action": "enable", "ok": true});
        harness.state_mut().line(state.clone());
        harness.run_steps(3);

        harness.get_by_label("设置").click();
        harness.run_steps(3);
        let seq = harness.state().pending.expect("settingsGet sent");
        state["settings"] = json!({
            "sample": {
                "title": "示例插件设置",
                "actions": [{"id": "refresh", "label": "重新检测", "tone": "secondary"}],
                "sections": [{
                    "id": "caps",
                    "title": "能力开关",
                    "items": [{"kind": "toggle", "key": "cap:write", "label": "允许写入", "value": false}]
                }]
            }
        });
        state["completed"] = json!({"seq": seq, "id": "sample", "action": "settingsGet", "ok": true});
        harness.state_mut().line(state.clone());
        harness.run_steps(3);
        assert!(harness.query_by_label("示例插件设置").is_some());
        harness
            .get_by_role_and_label(egui::accesskit::Role::CheckBox, "允许写入")
            .click();
        harness.run_steps(3);
        assert_eq!(harness.state().pending, Some(seq + 1));
    }

    #[test]
    fn a_newer_version_updates_with_one_click_and_the_log_opens_in_the_card() {
        use egui_kittest::{kittest::Queryable, Harness};

        let mut plugins = Plugins::default();
        plugins.preview("update");
        plugins.state["logs"] = json!({});
        let mut harness = Harness::builder()
            .with_size(egui::vec2(560.0, 720.0))
            .with_context_setup(|ctx| {
                crate::gfx::install_panel_fonts(ctx);
                panel::configure(ctx);
            })
            .build_ui_state(|ui, plugins: &mut Plugins| plugins.draw(ui), plugins);
        harness.run_steps(3);
        assert!(harness.query_by_label("可用插件").is_none());
        assert!(harness.query_by_label("更新").is_some());
        harness.get_by_label("运行日志").click();
        harness.run_steps(3);
        assert_eq!(harness.state().pending, Some(1));
        let mut next = harness.state().state.clone();
        next["logs"] = json!({"connector": "a line of the plugin"});
        next["completed"] = json!({"seq": 1, "id": "connector", "action": "logs", "ok": true});
        harness.state_mut().line(next.clone());
        harness.run_steps(3);
        assert!(harness.query_by_label("a line of the plugin").is_some());
        harness.get_by_label("更新").click();
        harness.run_steps(3);
        assert!(harness.state().confirm.is_none());
        assert_eq!(harness.state().pending, Some(2));

        // Another publisher's, or an older one, is asked about first.
        let mut plugins = Plugins::default();
        plugins.state = next;
        plugins.state["catalog"]["items"][0]["update"] = json!(false);
        plugins.dispatch(("installCatalog", json!({"id": "connector"})));
        assert!(plugins.confirm.is_some());
    }

    #[test]
    fn switching_account_closes_open_settings_and_clears_pending_state() {
        let mut plugins = Plugins::default();
        plugins.preview("settings");
        plugins.scope_epoch = Some(2);
        plugins.pending = Some(9);
        plugins.confirm = Some(("remove", json!({"id": "connector"})));
        plugins.line(json!({"type": "state", "scopeEpoch": 3, "status": {"running": false, "plugins": []}, "busy": null}));
        assert!(!plugins.busy());
        assert!(plugins.open_settings.is_none());
        assert!(plugins.confirm.is_none());
    }

    #[test]
    fn disabling_or_removing_plugin_exits_its_settings_page() {
        let mut plugins = Plugins::default();
        plugins.preview("settings");
        assert!(plugins.open_settings.is_some());
        let mut next = plugins.state.clone();
        next["status"]["plugins"][0]["enabled"] = json!(false);
        plugins.line(next);
        assert!(plugins.open_settings.is_none());
        assert!(plugins.local_feedback.is_some());
    }
}
