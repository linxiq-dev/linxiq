//! 共享存储 on the home page beside 设备 and 服务 (storage-window.js, storage/index.js):
//! native file browser (projects, search, upload, download, pin, move, trash/restore),
//! multi-device storage & disk contribution management (including Linux headless hosts),
//! short-lived project grants, and cloud storage plan selection.
use crate::manage::{divider, feedback, line};
use crate::panel_style::{self as panel, ActionTone, Icon, Palette, Tone};
use crate::stream::emit;
use egui::{Align, Layout, RichText};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::path::Path;
use std::sync::mpsc;

#[derive(Clone, Copy, Default, Eq, PartialEq)]
enum Section {
    #[default]
    Files,
    Nodes,
    Grants,
    Plans,
}

pub struct Storage {
    state: Option<Value>,
    section: Section,
    // Files section
    trash: bool,
    project_filter: String,
    search: String,
    upload_remote: String,
    upload_local: String,
    picker: Option<mpsc::Receiver<Option<String>>>,
    moving_path: Option<String>,
    moving_to: String,
    confirm_delete: Option<String>,
    // Nodes / disk contribution editor
    editing_node: Option<String>,
    edit_mode: String,
    edit_quota_gb: String,
    edit_light_mb: String,
    edit_projects: Vec<String>,
    edit_extra_project: String,
    edit_root: String,
    edit_store_dir: String,
    edit_dir_sync: bool,
    // Grants form
    grant_name: String,
    grant_project: String,
    grant_prefix: String,
    grant_write: bool,
    grant_mb: String,
    grant_minutes: String,
}

impl Default for Storage {
    fn default() -> Self {
        Self {
            state: None,
            section: Section::Files,
            trash: false,
            project_filter: String::new(),
            search: String::new(),
            upload_remote: String::new(),
            upload_local: String::new(),
            picker: None,
            moving_path: None,
            moving_to: String::new(),
            confirm_delete: None,
            editing_node: None,
            edit_mode: "cache".into(),
            edit_quota_gb: "2".into(),
            edit_light_mb: "1".into(),
            edit_projects: Vec::new(),
            edit_extra_project: String::new(),
            edit_root: String::new(),
            edit_store_dir: String::new(),
            edit_dir_sync: true,
            grant_name: String::new(),
            grant_project: String::new(),
            grant_prefix: String::new(),
            grant_write: false,
            grant_mb: "100".into(),
            grant_minutes: "30".into(),
        }
    }
}

fn human_bytes(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = 1024.0 * 1024.0;
    const GB: f64 = 1024.0 * 1024.0 * 1024.0;
    let b = bytes as f64;
    if bytes == 0 {
        "0 B".into()
    } else if b < KB {
        format!("{bytes} B")
    } else if b < MB {
        format!("{:.1} KB", b / KB)
    } else if b < GB {
        format!("{:.1} MB", b / MB)
    } else {
        format!("{:.2} GB", b / GB)
    }
}

fn mode_badge(mode: &str) -> (&'static str, Tone) {
    match mode {
        "on-demand" => ("按需使用", Tone::Neutral),
        "cache" => ("缓存池", Tone::Accent),
        "projects" => ("常驻项目", Tone::Success),
        "backup" => ("全量备份", Tone::Success),
        _ => ("默认同步", Tone::Neutral),
    }
}

fn tier_name(tier: &str) -> &'static str {
    match tier {
        "paid" => "付费持久云盘",
        "byo" => "自带存储桶",
        _ => "免费按需中转",
    }
}

fn platform_label(platform: &str, headless: bool) -> String {
    match (platform, headless) {
        ("win32", _) => "Windows".into(),
        ("darwin", _) => "macOS".into(),
        ("linux", true) => "Linux 无头".into(),
        ("linux", false) => "Linux".into(),
        (other, true) if !other.is_empty() => format!("{other} 无头"),
        (other, _) if !other.is_empty() => other.to_owned(),
        _ => "未知系统".into(),
    }
}

fn provider_hint(state: &str) -> Option<(&'static str, Tone)> {
    match state {
        "ready" => Some(("Finder 已启用按需下载", Tone::Success)),
        "starting" => Some(("正在连接 Finder…", Tone::Accent)),
        "disabled" => Some(("Finder 同步未启用：请在系统设置的「登录项与扩展」中开启「灵栖共享存储」", Tone::Warning)),
        "unavailable" => Some(("Finder 暂时无法连接：普通同步目录仍可使用", Tone::Warning)),
        _ => None,
    }
}

fn all_projects(items: &[Value]) -> Vec<String> {
    let mut set = BTreeSet::new();
    for item in items {
        if let Some(path) = item["path"].as_str() {
            if let Some((proj, _)) = path.split_once('/') {
                if !proj.is_empty() {
                    set.insert(proj.to_owned());
                }
            }
        }
    }
    set.into_iter().collect()
}

fn parse_mb(text: &str) -> Option<u64> {
    let v: f64 = text.trim().parse().ok()?;
    if !v.is_finite() || v < 0.0 {
        return None;
    }
    Some((v * 1024.0 * 1024.0).round() as u64)
}

fn parse_gb(text: &str) -> Option<u64> {
    let v: f64 = text.trim().parse().ok()?;
    if !v.is_finite() || v < 0.0 {
        return None;
    }
    Some((v * 1024.0 * 1024.0 * 1024.0).round() as u64)
}

impl Storage {
    pub fn line(&mut self, message: Value) {
        if message["type"] == "state" {
            self.state = Some(message);
        }
    }

    pub fn can_open(&self) -> bool {
        self.state.as_ref().is_some_and(|s| s["canOpen"] == true && s["available"] == true)
    }

    pub fn busy(&self) -> bool {
        self.state.as_ref().is_some_and(|s| s["busy"].is_string())
    }

    pub fn emit_action(&self, data: Value) {
        emit(json!({ "type": "panel-action", "tab": "storage", "data": data }));
    }

    fn poll_picker(&mut self, ctx: &egui::Context) {
        let Some(rx) = &self.picker else { return };
        match rx.try_recv() {
            Ok(Some(path)) => {
                if self.upload_remote.trim().is_empty() {
                    if let Some(name) = Path::new(&path).file_name().and_then(|n| n.to_str()) {
                        let proj = if !self.project_filter.is_empty() {
                            self.project_filter.as_str()
                        } else {
                            "默认项目"
                        };
                        self.upload_remote = format!("{proj}/{name}");
                    }
                }
                self.upload_local = path;
                self.picker = None;
                ctx.request_repaint();
            }
            Ok(None) | Err(mpsc::TryRecvError::Disconnected) => {
                self.picker = None;
            }
            Err(mpsc::TryRecvError::Empty) => {
                ctx.request_repaint_after(std::time::Duration::from_millis(120));
            }
        }
    }

    fn start_file_picker(&mut self) {
        if self.picker.is_some() {
            return;
        }
        let (tx, rx) = mpsc::channel();
        self.picker = Some(rx);
        std::thread::spawn(move || {
            let picked = crate::local::pick_files().into_iter().next();
            let _ = tx.send(picked);
        });
    }

    fn begin_edit_node(&mut self, node: &Value, is_self: bool, local_settings: &Value) {
        let id = node["device"].as_str().unwrap_or("").to_owned();
        if self.editing_node.as_deref() == Some(id.as_str()) {
            self.editing_node = None;
            return;
        }
        let src = if is_self { local_settings } else { node };
        self.edit_mode = src["mode"].as_str().unwrap_or("cache").to_owned();
        let cache = src["cacheBytes"].as_u64().unwrap_or(2 * 1024 * 1024 * 1024);
        let light = src["lightBytes"].as_u64().unwrap_or(if self.edit_mode == "on-demand" { 0 } else { 1024 * 1024 });
        self.edit_quota_gb = format!("{:.2}", cache as f64 / (1024.0 * 1024.0 * 1024.0))
            .trim_end_matches('0')
            .trim_end_matches('.')
            .to_owned();
        self.edit_light_mb = format!("{:.1}", light as f64 / (1024.0 * 1024.0))
            .trim_end_matches('0')
            .trim_end_matches('.')
            .to_owned();
        self.edit_projects = src["projects"]
            .as_array()
            .map(|arr| arr.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect())
            .unwrap_or_default();
        self.edit_extra_project.clear();
        self.edit_root = if src["defaultRoot"] == true {
            String::new()
        } else {
            src["root"].as_str().unwrap_or("").to_owned()
        };
        self.edit_store_dir = src["storeDir"].as_str().unwrap_or("").to_owned();
        self.edit_dir_sync = src["dirSync"].as_bool().unwrap_or(true);
        self.editing_node = Some(id);
    }

    pub fn draw(&mut self, ui: &mut egui::Ui) {
        self.poll_picker(ui.ctx());
        let Some(state) = self.state.clone() else {
            ui.add_space(12.0);
            ui.spinner();
            return;
        };
        let colors = Palette::get(ui);
        let busy = state["busy"].is_string();
        let mut send: Option<Value> = None;

        ui.push_id("storage_page", |ui| {
            feedback(ui, &state);
            if state["available"] != true {
                panel::card(ui, false, |ui| {
                    ui.label(RichText::new("请先登录个人灵栖账号并保持连接，以使用跨设备共享存储。").weak());
                });
                return;
            }
            if state["loading"] == true {
                ui.add_space(12.0);
                ui.horizontal(|ui| {
                    ui.spinner();
                    ui.weak("正在同步共享存储清单…");
                });
                return;
            }

            let items = state["items"].as_array().cloned().unwrap_or_default();
            let nodes = state["nodes"].as_array().cloned().unwrap_or_default();
            let grants = state["grants"].as_array().cloned().unwrap_or_default();
            let projects = all_projects(&items);
            let live_count = items.iter().filter(|e| e["deletedAt"].is_null()).count();
            let self_device = state["device"].as_str().unwrap_or("");
            let settings = &state["settings"];
            let mode = settings["mode"].as_str().unwrap_or("cache");
            let (mode_text, mode_tone) = mode_badge(mode);
            let used = state["stats"]["usedBytes"].as_u64().unwrap_or(0);
            let quota = settings["cacheBytes"].as_u64().unwrap_or(0);
            let tier = state["tier"].as_str().unwrap_or("bridge");

            // Summary banner card
            panel::card(ui, false, |ui| {
                ui.horizontal_wrapped(|ui| {
                    panel::chip(ui, &format!("本机：{mode_text}"), mode_tone);
                    panel::chip(ui, tier_name(tier), Tone::Neutral);
                    panel::chip(ui, &format!("{live_count} 个文件 · {} 个项目", projects.len()), Tone::Neutral);
                    panel::chip(ui, &format!("对象池 {} / {}", human_bytes(used), human_bytes(quota)), Tone::Neutral);
                    if !nodes.is_empty() {
                        let online_n = nodes.iter().filter(|n| n["online"] == true).count();
                        panel::chip(ui, &format!("设备节点 {online_n}/{} 在线", nodes.len()), if online_n > 0 { Tone::Success } else { Tone::Neutral });
                    }
                });
                if let Some((hint, tone)) = state["provider"].as_str().and_then(provider_hint) {
                    ui.add_space(4.0);
                    panel::chip(ui, hint, tone);
                }
                if let Some(err) = state["storageError"].as_str().filter(|s| !s.is_empty()) {
                    ui.add_space(4.0);
                    ui.colored_label(colors.warning, err);
                }
            });

            ui.add_space(10.0);
            // Sub-section selector pills
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing.x = 6.0;
                for (sec, label) in [
                    (Section::Files, format!("文件与项目（{live_count}）")),
                    (Section::Nodes, format!("设备与供盘（{}）", nodes.len())),
                    (Section::Grants, format!("项目授权（{}）", grants.len())),
                    (Section::Plans, "云端方案".to_owned()),
                ] {
                    if ui.selectable_label(self.section == sec, label).clicked() {
                        self.section = sec;
                    }
                }
            });
            ui.add_space(8.0);

            match self.section {
                Section::Files => self.draw_files(ui, &items, &projects, self_device, busy, &mut send),
                Section::Nodes => self.draw_nodes(ui, &nodes, &projects, self_device, settings, used, busy, &mut send),
                Section::Grants => self.draw_grants(ui, &state, &grants, &projects, busy, &mut send),
                Section::Plans => self.draw_plans(ui, &state, busy, &mut send),
            }
        });

        if let Some(message) = send {
            self.emit_action(message);
        }
    }

    fn draw_files(&mut self, ui: &mut egui::Ui, items: &[Value], projects: &[String], self_device: &str, busy: bool, send: &mut Option<Value>) {
        let colors = Palette::get(ui);

        // Upload card
        panel::card(ui, false, |ui| {
            ui.label(RichText::new("添加或更新文件").strong().size(13.0));
            ui.add_space(4.0);
            ui.horizontal_wrapped(|ui| {
                panel::field(ui, &mut self.upload_remote, "目标路径，如 项目名/文档.md", 240.0, false, !busy);
                if panel::link_action(ui, if self.upload_local.is_empty() { "选择本机文件" } else { "重新选择" }, ActionTone::Secondary, !busy && self.picker.is_none()).clicked() {
                    self.start_file_picker();
                }
                let can_upload = !busy && !self.upload_local.trim().is_empty() && self.upload_remote.trim().contains('/');
                if panel::device_action(ui, Icon::Plus, "上传", ActionTone::Primary, can_upload).clicked() {
                    *send = Some(json!({
                        "type": "upload",
                        "local": self.upload_local.trim(),
                        "path": self.upload_remote.trim(),
                    }));
                    self.upload_local.clear();
                    self.upload_remote.clear();
                }
            });
            if !self.upload_local.is_empty() {
                ui.label(RichText::new(format!("已选本机文件：{}", self.upload_local)).weak().size(12.0));
            }
        });

        ui.add_space(8.0);
        // Filter bar
        ui.horizontal_wrapped(|ui| {
            if ui.selectable_label(!self.trash, "活跃文件").clicked() {
                self.trash = false;
            }
            if ui.selectable_label(self.trash, "回收站 · 30 天").clicked() {
                self.trash = true;
            }
            ui.separator();
            if ui.selectable_label(self.project_filter.is_empty(), "全部项目").clicked() {
                self.project_filter.clear();
            }
            for proj in projects {
                if ui.selectable_label(self.project_filter == *proj, proj).clicked() {
                    self.project_filter = proj.clone();
                }
            }
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                panel::field(ui, &mut self.search, "搜索文件名…", 180.0, false, true);
            });
        });

        ui.add_space(6.0);
        let q = self.search.trim().to_lowercase();
        let filtered: Vec<&Value> = items
            .iter()
            .filter(|e| {
                let is_deleted = !e["deletedAt"].is_null();
                if is_deleted != self.trash {
                    return false;
                }
                let path = e["path"].as_str().unwrap_or("");
                if !self.project_filter.is_empty() && !path.starts_with(&format!("{}/", self.project_filter)) {
                    return false;
                }
                q.is_empty() || path.to_lowercase().contains(&q)
            })
            .collect();

        panel::card(ui, false, |ui| {
            if filtered.is_empty() {
                ui.label(RichText::new(if self.trash { "回收站为空。" } else { "当前筛选下没有文件。你可以在上方直接上传，或往本机共享目录放入文件。" }).weak());
                return;
            }
            for (idx, item) in filtered.iter().enumerate() {
                if idx > 0 {
                    divider(ui);
                }
                let path = item["path"].as_str().unwrap_or("").to_owned();
                let size = item["size"].as_u64().unwrap_or(0);
                let rev = item["rev"].as_u64().unwrap_or(0);
                let pins = item["pin"].as_array();
                let replicas = item["replicas"].as_array();
                let pinned = pins.is_some_and(|arr| arr.iter().any(|v| v == self_device));
                let local_replica = replicas.is_some_and(|arr| arr.iter().any(|v| v == self_device));
                let cloud_replica = replicas.is_some_and(|arr| arr.iter().any(|v| v.as_str().is_some_and(|s| s.starts_with("cloud:"))));
                let replica_count = replicas.map_or(0, Vec::len);

                ui.horizontal_wrapped(|ui| {
                    ui.label(RichText::new(&path).color(colors.ink).strong());
                    ui.label(RichText::new(human_bytes(size)).weak().size(12.0));
                    if self.trash {
                        panel::chip(ui, "回收站", Tone::Warning);
                    } else if pinned {
                        panel::chip(ui, "本机常驻", Tone::Success);
                    } else if local_replica {
                        panel::chip(ui, "本机可用", Tone::Accent);
                    } else if cloud_replica {
                        panel::chip(ui, "云端可用", Tone::Neutral);
                    } else {
                        panel::chip(ui, "按需获取", Tone::Neutral);
                    }
                    ui.label(RichText::new(format!("v{rev} · {replica_count} 副本")).weak().size(11.0));
                });

                ui.horizontal_wrapped(|ui| {
                    if self.trash {
                        if panel::link_action(ui, "恢复", ActionTone::Primary, !busy).clicked() {
                            *send = Some(json!({ "type": "edit", "action": "restore", "path": path, "baseRev": rev }));
                        }
                    } else {
                        if panel::link_action(ui, "下载", ActionTone::Primary, !busy).clicked() {
                            *send = Some(json!({ "type": "download", "path": path }));
                        }
                        if panel::link_action(ui, if pinned { "取消常驻" } else { "常驻本机" }, ActionTone::Secondary, !busy).clicked() {
                            *send = Some(json!({ "type": "edit", "action": if pinned { "unpin" } else { "pin" }, "path": path, "baseRev": rev }));
                        }
                        if panel::link_action(ui, "移动", ActionTone::Secondary, !busy).clicked() {
                            if self.moving_path.as_deref() == Some(path.as_str()) {
                                self.moving_path = None;
                            } else {
                                self.moving_path = Some(path.clone());
                                self.moving_to = path.clone();
                            }
                        }
                        if self.confirm_delete.as_deref() == Some(path.as_str()) {
                            if panel::link_action(ui, "确认移入回收站", ActionTone::Destructive, !busy).clicked() {
                                *send = Some(json!({ "type": "edit", "action": "delete", "path": path, "baseRev": rev }));
                                self.confirm_delete = None;
                            }
                            if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() {
                                self.confirm_delete = None;
                            }
                        } else if panel::link_action(ui, "移入回收站", ActionTone::Destructive, !busy).clicked() {
                            self.confirm_delete = Some(path.clone());
                        }
                    }
                });

                if self.moving_path.as_deref() == Some(path.as_str()) {
                    ui.add_space(4.0);
                    ui.horizontal_wrapped(|ui| {
                        panel::field(ui, &mut self.moving_to, "新路径（项目/文件名）", 260.0, false, !busy);
                        let valid = !busy && self.moving_to.trim().contains('/') && self.moving_to.trim() != path;
                        if panel::link_action(ui, "确认移动", ActionTone::Primary, valid).clicked() {
                            *send = Some(json!({ "type": "edit", "action": "move", "path": path, "baseRev": rev, "to": self.moving_to.trim() }));
                            self.moving_path = None;
                        }
                        if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() {
                            self.moving_path = None;
                        }
                    });
                }
            }
        });
    }

    #[allow(clippy::too_many_arguments)]
    fn draw_nodes(&mut self, ui: &mut egui::Ui, nodes: &[Value], projects: &[String], self_device: &str, local_settings: &Value, local_used: u64, busy: bool, send: &mut Option<Value>) {
        let colors = Palette::get(ui);
        panel::card(ui, false, |ui| {
            ui.label(RichText::new("多设备存储与供盘策略").strong());
            ui.label(RichText::new("「按需使用」只浏览目录清单、读取时才拉取，适合 Linux 无头主机与小容量电脑；「缓存池 / 常驻项目 / 全量备份」让有空余硬盘的设备主动供盘并向其他电脑直连传输。").weak().size(12.0));
        });
        ui.add_space(8.0);

        if nodes.is_empty() {
            panel::card(ui, false, |ui| {
                ui.label(RichText::new("尚未收到设备节点信息，点击右上角「刷新」同步账号下的设备列表。").weak());
            });
            return;
        }

        for node in nodes {
            let dev_id = node["device"].as_str().unwrap_or("");
            let is_self = dev_id == self_device;
            let name = node["name"].as_str().filter(|s| !s.is_empty()).unwrap_or(dev_id);
            let online = node["online"] == true || is_self;
            let headless = node["headless"] == true;
            let platform = platform_label(node["platform"].as_str().unwrap_or(""), headless);
            let mode = if is_self {
                local_settings["mode"].as_str().unwrap_or("cache")
            } else {
                node["mode"].as_str().unwrap_or("")
            };
            let (mode_text, mode_tone) = if mode.is_empty() { ("待上报", Tone::Neutral) } else { mode_badge(mode) };
            let used = if is_self { local_used } else { node["usedBytes"].as_u64().unwrap_or(0) };
            let quota = if is_self {
                local_settings["cacheBytes"].as_u64().unwrap_or(0)
            } else {
                node["cacheBytes"].as_u64().unwrap_or(0)
            };
            let root = if is_self {
                local_settings["root"].as_str().unwrap_or("")
            } else {
                node["root"].as_str().unwrap_or("")
            };
            let store_dir = if is_self {
                local_settings["storeDir"].as_str().unwrap_or("")
            } else {
                node["storeDir"].as_str().unwrap_or("")
            };
            let node_projects: Vec<String> = (if is_self { local_settings } else { node })["projects"]
                .as_array()
                .map(|arr| arr.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect())
                .unwrap_or_default();

            panel::card(ui, is_self, |ui| {
                ui.horizontal_top(|ui| {
                    let icon = if headless || node["platform"] == "linux" { Icon::Server } else { Icon::Computer };
                    panel::tile(ui, icon, online);
                    ui.vertical(|ui| {
                        ui.horizontal_wrapped(|ui| {
                            ui.label(RichText::new(name).color(colors.ink).strong().size(15.0));
                            if is_self {
                                panel::chip(ui, "本机", Tone::Accent);
                            }
                            panel::chip(ui, &platform, Tone::Neutral);
                            panel::chip(ui, mode_text, mode_tone);
                            panel::presence(ui, online, "离线");
                        });
                        ui.add_space(2.0);
                        ui.horizontal_wrapped(|ui| {
                            ui.label(RichText::new(format!("对象池已用 {} / 配额 {}", human_bytes(used), human_bytes(quota))).weak().size(12.0));
                            if !store_dir.is_empty() {
                                ui.label(RichText::new(format!("· 对象池目录：{store_dir}")).weak().size(12.0));
                            } else if !root.is_empty() {
                                ui.label(RichText::new(format!("· 同步目录：{root}")).weak().size(12.0));
                            }
                        });
                        if !node_projects.is_empty() {
                            ui.horizontal_wrapped(|ui| {
                                ui.label(RichText::new("常驻项目：").weak().size(12.0));
                                for p in &node_projects {
                                    panel::chip(ui, p, Tone::Success);
                                }
                            });
                        }
                        if let Some(err) = node["error"].as_str().filter(|s| !s.is_empty()) {
                            ui.colored_label(colors.warning, err);
                        }
                    });
                    ui.with_layout(Layout::right_to_left(Align::Min), |ui| {
                        let editing = self.editing_node.as_deref() == Some(dev_id);
                        if panel::link_action(ui, if editing { "收起" } else { "配置供盘" }, ActionTone::Primary, !busy && online).clicked() {
                            self.begin_edit_node(node, is_self, local_settings);
                        }
                    });
                });

                if self.editing_node.as_deref() == Some(dev_id) {
                    divider(ui);
                    ui.add_space(4.0);
                    ui.horizontal_wrapped(|ui| {
                        ui.label(RichText::new("设备角色：").strong().size(13.0));
                        for (id, label) in [
                            ("on-demand", "按需使用（不自动拉全量）"),
                            ("cache", "缓存池"),
                            ("projects", "常驻项目"),
                            ("backup", "全量备份节点"),
                        ] {
                            if ui.selectable_label(self.edit_mode == id, label).clicked() {
                                self.edit_mode = id.to_owned();
                                if id == "on-demand" {
                                    self.edit_light_mb = "0".into();
                                }
                            }
                        }
                    });
                    ui.add_space(4.0);
                    ui.horizontal_wrapped(|ui| {
                        ui.label("容量上限（GB）");
                        panel::field(ui, &mut self.edit_quota_gb, "例如 2 / 50 / 200", 90.0, false, !busy);
                        if self.edit_mode != "on-demand" {
                            ui.add_space(8.0);
                            ui.label("自动同步小文件（MB）");
                            panel::field(ui, &mut self.edit_light_mb, "例如 0 或 1", 70.0, false, !busy);
                        }
                    });
                    if self.edit_mode == "projects" || self.edit_mode == "cache" {
                        ui.add_space(4.0);
                        ui.label(RichText::new("常驻项目（所选项目在本机持续保留副本）：").weak().size(12.0));
                        ui.horizontal_wrapped(|ui| {
                            let mut combined: BTreeSet<String> = projects.iter().cloned().collect();
                            for p in &self.edit_projects {
                                combined.insert(p.clone());
                            }
                            for proj in combined {
                                let mut checked = self.edit_projects.contains(&proj);
                                if ui.checkbox(&mut checked, &proj).changed() {
                                    if checked {
                                        if !self.edit_projects.contains(&proj) {
                                            self.edit_projects.push(proj);
                                        }
                                    } else {
                                        self.edit_projects.retain(|x| x != &proj);
                                    }
                                }
                            }
                        });
                        ui.horizontal(|ui| {
                            panel::field(ui, &mut self.edit_extra_project, "添加新项目名", 160.0, false, !busy);
                            let name = self.edit_extra_project.trim().to_owned();
                            if panel::link_action(ui, "添加", ActionTone::Secondary, !busy && !name.is_empty() && !name.contains('/')).clicked() {
                                if !self.edit_projects.contains(&name) {
                                    self.edit_projects.push(name);
                                }
                                self.edit_extra_project.clear();
                            }
                        });
                    }
                    if is_self {
                        ui.add_space(4.0);
                        ui.horizontal_wrapped(|ui| {
                            ui.label("本机同步目录");
                            panel::field(ui, &mut self.edit_root, "留空保持默认共享目录（更换时请选择空目录）", 320.0, false, !busy);
                        });
                        ui.horizontal_wrapped(|ui| {
                            ui.label("独立对象池目录");
                            panel::field(ui, &mut self.edit_store_dir, "可选大盘路径，留空使用默认对象池", 320.0, false, !busy);
                        });
                    } else {
                        ui.label(RichText::new("提示：出于安全边界，远端设备仅调整角色、配额与常驻项目；更换磁盘路径请在目标设备本机运行 linxiq storage disk set。").weak().size(12.0));
                    }
                    ui.add_space(6.0);
                    let valid_quota = parse_gb(&self.edit_quota_gb).is_some();
                    let valid_light = self.edit_mode == "on-demand" || parse_mb(&self.edit_light_mb).is_some();
                    ui.horizontal(|ui| {
                        if panel::device_action(ui, Icon::Check, "保存供盘配置", ActionTone::Primary, !busy && valid_quota && valid_light).clicked() {
                            let cache_bytes = parse_gb(&self.edit_quota_gb).unwrap_or(2 * 1024 * 1024 * 1024);
                            let light_bytes = if self.edit_mode == "on-demand" {
                                0
                            } else {
                                parse_mb(&self.edit_light_mb).unwrap_or(1024 * 1024)
                            };
                            let mut payload = json!({
                                "type": "configure",
                                "device": dev_id,
                                "mode": self.edit_mode,
                                "cacheBytes": cache_bytes,
                                "lightBytes": light_bytes,
                                "projects": if self.edit_mode == "on-demand" { Vec::<String>::new() } else { self.edit_projects.clone() },
                            });
                            if is_self {
                                if !self.edit_root.trim().is_empty() {
                                    payload["root"] = json!(self.edit_root.trim());
                                }
                                payload["storeDir"] = json!(self.edit_store_dir.trim());
                            }
                            *send = Some(payload);
                            self.editing_node = None;
                        }
                        if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() {
                            self.editing_node = None;
                        }
                    });
                }
            });
            ui.add_space(8.0);
        }
    }

    fn draw_grants(&mut self, ui: &mut egui::Ui, state: &Value, grants: &[Value], projects: &[String], busy: bool, send: &mut Option<Value>) {
        let colors = Palette::get(ui);
        if let Some(token) = state["issued"]["token"].as_str() {
            let name = state["issued"]["name"].as_str().unwrap_or("外部使用者");
            panel::card(ui, true, |ui| {
                ui.label(RichText::new(format!("已为「{name}」生成短期项目授权（仅显示这一次）")).strong());
                ui.label(RichText::new(token).monospace().color(colors.ink));
                ui.horizontal(|ui| {
                    panel::copy_action(ui, "复制令牌", token, 13.0, colors.accent);
                    if panel::link_action(ui, "完成", ActionTone::Secondary, true).clicked() {
                        *send = Some(json!({ "type": "hide-issued" }));
                    }
                });
            });
            ui.add_space(8.0);
        }

        panel::card(ui, false, |ui| {
            ui.label(RichText::new("签发短期项目授权（如 Muse / 外部 Agent）").strong());
            ui.add_space(6.0);
            ui.horizontal_wrapped(|ui| {
                panel::field(ui, &mut self.grant_name, "使用者名称，如 Muse", 150.0, false, !busy);
                panel::field(ui, &mut self.grant_project, "项目名（不含 /）", 150.0, false, !busy);
                panel::field(ui, &mut self.grant_prefix, "子目录（留空为整个项目）", 180.0, false, !busy);
            });
            if !projects.is_empty() {
                ui.horizontal_wrapped(|ui| {
                    ui.label(RichText::new("快速选择项目：").weak().size(12.0));
                    for proj in projects {
                        if ui.selectable_label(self.grant_project == *proj, proj).clicked() {
                            self.grant_project = proj.clone();
                        }
                    }
                });
            }
            ui.add_space(4.0);
            ui.horizontal_wrapped(|ui| {
                ui.checkbox(&mut self.grant_write, "允许写入");
                ui.label("累计额度（MB）");
                panel::field(ui, &mut self.grant_mb, "100", 70.0, false, !busy);
                ui.label("有效期（分钟，最长 1440）");
                panel::field(ui, &mut self.grant_minutes, "30", 60.0, false, !busy);
                let ok = !busy
                    && !self.grant_name.trim().is_empty()
                    && !self.grant_project.trim().is_empty()
                    && !self.grant_project.contains('/')
                    && parse_mb(&self.grant_mb).is_some_and(|v| v > 0)
                    && self.grant_minutes.trim().parse::<u64>().is_ok_and(|m| (1..=1440).contains(&m));
                if panel::device_action(ui, Icon::Ticket, "生成短期授权", ActionTone::Primary, ok).clicked() {
                    *send = Some(json!({
                        "type": "grant",
                        "name": self.grant_name.trim(),
                        "workspaceId": self.grant_project.trim(),
                        "prefix": self.grant_prefix.trim(),
                        "write": self.grant_write,
                        "maxBytes": parse_mb(&self.grant_mb).unwrap_or(100 * 1024 * 1024),
                        "minutes": self.grant_minutes.trim().parse::<u64>().unwrap_or(30),
                    }));
                }
            });
        });

        ui.add_space(8.0);
        panel::section(ui, &format!("已生效授权 · {}", grants.len()));
        panel::card(ui, false, |ui| {
            if grants.is_empty() {
                ui.label(RichText::new("当前没有有效的短期项目授权。").weak());
                return;
            }
            for (idx, g) in grants.iter().enumerate() {
                if idx > 0 {
                    divider(ui);
                }
                let id = g["id"].as_str().unwrap_or("").to_owned();
                let name = g["name"].as_str().unwrap_or("");
                let prefixes: Vec<&str> = g["allowedPrefixes"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
                let write = g["write"] == true;
                let used = g["used"].as_u64().unwrap_or(0);
                let max_bytes = g["maxBytes"].as_u64().unwrap_or(0);
                line(ui, 36.0, |ui| {
                    ui.horizontal_wrapped(|ui| {
                        ui.label(RichText::new(name).strong().color(colors.ink));
                        panel::chip(ui, if write { "读写" } else { "只读" }, if write { Tone::Accent } else { Tone::Neutral });
                        ui.label(RichText::new(prefixes.join("、")).weak().size(12.0));
                        ui.label(RichText::new(format!("{} / {}", human_bytes(used), human_bytes(max_bytes))).weak().size(12.0));
                    });
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if panel::link_action(ui, "撤销", ActionTone::Destructive, !busy).clicked() {
                            *send = Some(json!({ "type": "revoke", "id": id }));
                        }
                    });
                });
            }
        });
    }

    fn draw_plans(&mut self, ui: &mut egui::Ui, state: &Value, busy: bool, send: &mut Option<Value>) {
        let colors = Palette::get(ui);
        let active_tier = state["tier"].as_str().unwrap_or("bridge");
        let plans = state["plans"].as_array().cloned().unwrap_or_default();

        panel::card(ui, false, |ui| {
            ui.label(RichText::new("云端中转与持久化方案").strong());
            ui.label(RichText::new("默认免费按需中转只在跨网/离线取件时临时上传，冷文件按期自动回收；切换到付费持久云盘或自带存储桶后，已写入文件会自动同步至云端持久保存。").weak().size(12.0));
        });
        ui.add_space(8.0);

        for (id, title, desc) in [
            ("bridge", "免费按需中转", "同局域网/P2P 优先直连，跨网或源设备休眠时走私有中转桶按需桥接。"),
            ("paid", "付费持久云盘", "账号专属云端持久副本，所有设备离线时依然可随时访问。"),
            ("byo", "自带存储桶（R2 / OSS / COS / S3）", "接入你自己的对象存储桶作为账号持久副本。"),
        ] {
            let plan = plans.iter().find(|p| p["id"] == id);
            let current = active_tier == id;
            let selectable = id == "bridge" || plan.is_some();
            panel::card(ui, current, |ui| {
                line(ui, 40.0, |ui| {
                    ui.vertical(|ui| {
                        ui.horizontal_wrapped(|ui| {
                            ui.label(RichText::new(title).strong().color(colors.ink));
                            if current {
                                panel::chip(ui, "当前使用", Tone::Success);
                            } else if !selectable {
                                panel::chip(ui, "未开通", Tone::Neutral);
                            }
                        });
                        ui.label(RichText::new(desc).weak().size(12.0));
                        if let Some(p) = plan {
                            let used = p["used"].as_u64().unwrap_or(0);
                            let quota = p["quotaBytes"].as_u64().unwrap_or(0);
                            let cold = p["coldDays"].as_u64();
                            let detail = match cold {
                                Some(days) => format!("云端已用 {} / {} · 冷对象 {} 天自动清理", human_bytes(used), human_bytes(quota), days),
                                None => format!("云端已用 {} / {}", human_bytes(used), human_bytes(quota)),
                            };
                            ui.label(RichText::new(detail).weak().size(12.0));
                        }
                    });
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if !current && selectable && panel::link_action(ui, "切换至此方案", ActionTone::Primary, !busy).clicked() {
                            *send = Some(json!({ "type": "configure", "tier": id }));
                        }
                    });
                });
            });
            ui.add_space(8.0);
        }
    }
}
