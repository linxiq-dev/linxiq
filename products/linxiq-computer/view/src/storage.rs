//! 存储 on the home page beside 设备 and 服务 (storage-window.js, storage/index.js):
//! disk pool composition & capacity, local storage contribution (on/off, directory, quota),
//! and compact multi-device contribution controls.
use crate::manage::{divider, feedback};
use crate::panel_style::{self as panel, ActionTone, Icon, Palette, Tone};
use crate::stream::emit;
use egui::{Align, Color32, Layout, Rect, RichText, Vec2};
use serde_json::{json, Value};
use std::collections::BTreeSet;

const GB: u64 = 1024 * 1024 * 1024;
const MB: u64 = 1024 * 1024;

pub struct Storage {
    state: Option<Value>,
    editing_node: Option<String>,
    edit_enabled: bool,
    edit_mode: String,
    edit_quota_gb: String,
    edit_projects: Vec<String>,
    edit_extra_project: String,
    edit_store_dir: String,
}

impl Default for Storage {
    fn default() -> Self {
        Self {
            state: None,
            editing_node: None,
            edit_enabled: true,
            edit_mode: "cache".into(),
            edit_quota_gb: "20".into(),
            edit_projects: Vec::new(),
            edit_extra_project: String::new(),
            edit_store_dir: String::new(),
        }
    }
}

fn human_bytes(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB_F: f64 = 1024.0 * 1024.0;
    const GB_F: f64 = 1024.0 * 1024.0 * 1024.0;
    const TB_F: f64 = 1024.0 * 1024.0 * 1024.0 * 1024.0;
    let b = bytes as f64;
    if bytes == 0 {
        "0 B".into()
    } else if b < KB {
        format!("{bytes} B")
    } else if b < MB_F {
        format!("{:.1} KB", b / KB)
    } else if b < GB_F {
        format!("{:.1} MB", b / MB_F)
    } else if b < TB_F {
        let g = b / GB_F;
        if (g - g.round()).abs() < 0.01 {
            format!("{} GB", g.round() as u64)
        } else {
            format!("{g:.1} GB")
        }
    } else {
        format!("{:.2} TB", b / TB_F)
    }
}

fn format_gb_input(bytes: u64) -> String {
    if bytes == 0 {
        return "20".into();
    }
    let s = format!("{:.2}", bytes as f64 / GB as f64);
    s.trim_end_matches('0').trim_end_matches('.').to_owned()
}

fn parse_gb(text: &str) -> Option<u64> {
    let v: f64 = text.trim().parse().ok()?;
    if !v.is_finite() || v <= 0.0 {
        return None;
    }
    Some((v * GB as f64).round() as u64)
}

fn is_providing(mode: &str) -> bool {
    matches!(mode, "cache" | "projects" | "backup")
}

fn mode_short(mode: &str) -> (&'static str, Tone) {
    match mode {
        "cache" => ("自动缓存", Tone::Accent),
        "projects" => ("常驻项目", Tone::Success),
        "backup" => ("全量备份", Tone::Success),
        "on-demand" => ("未提供", Tone::Neutral),
        _ => ("待同步", Tone::Neutral),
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
        _ => "未知".into(),
    }
}

fn live_projects(items: &[Value]) -> Vec<String> {
    let mut set = BTreeSet::new();
    for item in items {
        if !item["deletedAt"].is_null() {
            continue;
        }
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

fn segment_color(index: usize, dark: bool) -> Color32 {
    const LIGHT: [Color32; 6] = [
        Color32::from_rgb(36, 83, 206),
        Color32::from_rgb(19, 116, 70),
        Color32::from_rgb(124, 58, 237),
        Color32::from_rgb(2, 132, 199),
        Color32::from_rgb(217, 119, 6),
        Color32::from_rgb(219, 39, 119),
    ];
    const DARK: [Color32; 6] = [
        Color32::from_rgb(110, 158, 255),
        Color32::from_rgb(98, 206, 154),
        Color32::from_rgb(176, 138, 255),
        Color32::from_rgb(86, 194, 245),
        Color32::from_rgb(245, 185, 92),
        Color32::from_rgb(244, 132, 184),
    ];
    if dark {
        DARK[index % DARK.len()]
    } else {
        LIGHT[index % LIGHT.len()]
    }
}

struct Segment {
    label: String,
    quota: u64,
    used: u64,
    color: Color32,
}

fn draw_composition_bar(ui: &mut egui::Ui, segments: &[Segment], total_quota: u64) {
    let colors = Palette::get(ui);
    let height = 10.0;
    let width = ui.available_width().max(120.0);
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, height), egui::Sense::hover());
    let painter = ui.painter();
    painter.rect_filled(rect, 5.0, colors.control);
    if total_quota == 0 || segments.is_empty() {
        return;
    }
    let gap = if segments.len() > 1 { 2.0 } else { 0.0 };
    let usable = (width - gap * (segments.len().saturating_sub(1) as f32)).max(1.0);
    let mut x = rect.left();
    for (idx, seg) in segments.iter().enumerate() {
        let ratio = (seg.quota as f64 / total_quota as f64) as f32;
        let seg_w = if idx + 1 == segments.len() {
            (rect.right() - x).max(4.0)
        } else {
            (usable * ratio).max(4.0).min(rect.right() - x)
        };
        let seg_rect = Rect::from_min_size(egui::pos2(x, rect.top()), Vec2::new(seg_w, height));
        painter.rect_filled(seg_rect, 4.0, seg.color);
        x += seg_w + gap;
    }
}

fn provider_warning(state: &str) -> Option<&'static str> {
    match state {
        "disabled" => Some("Finder 同步未开启：请在系统设置「登录项与扩展」中启用"),
        "unavailable" => Some("Finder 同步暂不可用"),
        _ => None,
    }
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

    #[cfg(test)]
    pub fn preview_edit_self(&mut self) {
        let Some(state) = self.state.clone() else { return };
        let id = state["device"].as_str().unwrap_or("").to_owned();
        if !id.is_empty() {
            self.begin_edit(&id, &state["settings"], Some(true));
        }
    }

    fn begin_edit(&mut self, dev_id: &str, src: &Value, force_enable: Option<bool>) {
        if force_enable.is_none() && self.editing_node.as_deref() == Some(dev_id) {
            self.editing_node = None;
            return;
        }
        let current_mode = src["mode"].as_str().unwrap_or("cache");
        let enabled = force_enable.unwrap_or_else(|| is_providing(current_mode));
        self.edit_enabled = enabled;
        self.edit_mode = if is_providing(current_mode) {
            current_mode.to_owned()
        } else {
            "cache".into()
        };
        let cache = src["cacheBytes"].as_u64().unwrap_or(20 * GB);
        self.edit_quota_gb = format_gb_input(if cache > 0 { cache } else { 20 * GB });
        self.edit_projects = src["projects"]
            .as_array()
            .map(|arr| arr.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect())
            .unwrap_or_default();
        self.edit_extra_project.clear();
        self.edit_store_dir = src["storeDir"].as_str().unwrap_or("").to_owned();
        self.editing_node = Some(dev_id.to_owned());
    }

    fn build_save_payload(&self, dev_id: &str, is_self: bool, prev_light: u64) -> Value {
        if !self.edit_enabled {
            let mut payload = json!({
                "type": "configure",
                "device": dev_id,
                "mode": "on-demand",
                "lightBytes": 0,
                "projects": Vec::<String>::new(),
            });
            if is_self {
                payload["storeDir"] = json!(self.edit_store_dir.trim());
            }
            return payload;
        }
        let cache_bytes = parse_gb(&self.edit_quota_gb).unwrap_or(20 * GB);
        let light_bytes = if prev_light > 0 { prev_light } else { MB };
        let mut payload = json!({
            "type": "configure",
            "device": dev_id,
            "mode": self.edit_mode,
            "cacheBytes": cache_bytes,
            "lightBytes": light_bytes,
            "projects": if self.edit_mode == "projects" { self.edit_projects.clone() } else { Vec::<String>::new() },
        });
        if is_self {
            payload["storeDir"] = json!(self.edit_store_dir.trim());
        }
        payload
    }

    pub fn draw(&mut self, ui: &mut egui::Ui) {
        let Some(state) = self.state.clone() else {
            ui.add_space(12.0);
            ui.spinner();
            return;
        };
        let colors = Palette::get(ui);
        let dark = ui.visuals().dark_mode;
        let busy = state["busy"].is_string();
        let mut send: Option<Value> = None;

        ui.push_id("storage_page", |ui| {
            feedback(ui, &state);
            if state["available"] != true {
                panel::card(ui, false, |ui| {
                    ui.label(RichText::new("请先登录账号并保持在线。").weak());
                });
                return;
            }
            if state["loading"] == true {
                ui.add_space(12.0);
                ui.horizontal(|ui| {
                    ui.spinner();
                    ui.weak("正在同步…");
                });
                return;
            }

            let items = state["items"].as_array().cloned().unwrap_or_default();
            let nodes = state["nodes"].as_array().cloned().unwrap_or_default();
            let plans = state["plans"].as_array().cloned().unwrap_or_default();
            let projects = live_projects(&items);
            let live_count = items.iter().filter(|e| e["deletedAt"].is_null()).count();
            let self_device = state["device"].as_str().unwrap_or("");
            let settings = &state["settings"];
            let local_mode = settings["mode"].as_str().unwrap_or("cache");
            let local_used = state["stats"]["usedBytes"].as_u64().unwrap_or(0);
            let local_quota = settings["cacheBytes"].as_u64().unwrap_or(0);
            let local_light = settings["lightBytes"].as_u64().unwrap_or(MB);
            let local_root = settings["root"].as_str().unwrap_or("");
            let local_store_dir = settings["storeDir"].as_str().unwrap_or("");
            let local_headless = state["headless"] == true;
            let local_platform = state["platform"].as_str().unwrap_or("");
            let tier = state["tier"].as_str().unwrap_or("bridge");

            let self_node = nodes.iter().find(|n| n["device"].as_str() == Some(self_device));
            let self_name = self_node
                .and_then(|n| n["name"].as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("本机");
            let other_nodes: Vec<&Value> = nodes
                .iter()
                .filter(|n| n["device"].as_str() != Some(self_device))
                .collect();

            // Build disk pool composition segments from all contributing nodes + persistent cloud tier if enabled.
            let mut segments: Vec<Segment> = Vec::new();
            let mut total_quota: u64 = 0;
            let mut total_used: u64 = 0;
            let mut provider_online: usize = 0;
            let mut provider_total: usize = 0;

            if is_providing(local_mode) && local_quota > 0 {
                provider_total += 1;
                provider_online += 1;
                total_quota = total_quota.saturating_add(local_quota);
                total_used = total_used.saturating_add(local_used);
                segments.push(Segment {
                    label: self_name.to_owned(),
                    quota: local_quota,
                    used: local_used,
                    color: segment_color(0, dark),
                });
            }
            for node in &other_nodes {
                let mode = node["mode"].as_str().unwrap_or("");
                let quota = node["cacheBytes"].as_u64().unwrap_or(0);
                if is_providing(mode) && quota > 0 {
                    provider_total += 1;
                    if node["online"] == true {
                        provider_online += 1;
                    }
                    let used = node["usedBytes"].as_u64().unwrap_or(0);
                    total_quota = total_quota.saturating_add(quota);
                    total_used = total_used.saturating_add(used);
                    let name = node["name"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| node["device"].as_str().unwrap_or("设备"));
                    let idx = segments.len();
                    segments.push(Segment {
                        label: name.to_owned(),
                        quota,
                        used,
                        color: segment_color(idx, dark),
                    });
                }
            }
            if matches!(tier, "paid" | "byo") {
                if let Some(plan) = plans.iter().find(|p| p["id"] == tier) {
                    let quota = plan["quotaBytes"].as_u64().unwrap_or(0);
                    let used = plan["used"].as_u64().unwrap_or(0);
                    if quota > 0 {
                        total_quota = total_quota.saturating_add(quota);
                        total_used = total_used.saturating_add(used);
                        let idx = segments.len();
                        segments.push(Segment {
                            label: if tier == "byo" { "自带存储桶".into() } else { "云端持久盘".into() },
                            quota,
                            used,
                            color: segment_color(idx, dark),
                        });
                    }
                }
            }

            // 1. Disk composition & total capacity card
            panel::card(ui, false, |ui| {
                ui.horizontal_wrapped(|ui| {
                    ui.label(
                        RichText::new(format!("总容量 {}", human_bytes(total_quota)))
                            .color(colors.ink)
                            .strong()
                            .size(16.0),
                    );
                    ui.label(
                        RichText::new(format!("已用 {} · {} 个文件", human_bytes(total_used), live_count))
                            .weak()
                            .size(13.0),
                    );
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if provider_total > 0 {
                            panel::chip(
                                ui,
                                &format!("{provider_online}/{provider_total} 盘在线"),
                                if provider_online > 0 { Tone::Success } else { Tone::Neutral },
                            );
                        }
                        if tier == "paid" {
                            panel::chip(ui, "云端持久盘", Tone::Accent);
                        } else if tier == "byo" {
                            panel::chip(ui, "自带存储桶", Tone::Accent);
                        }
                    });
                });
                ui.add_space(8.0);
                draw_composition_bar(ui, &segments, total_quota);
                ui.add_space(8.0);
                if segments.is_empty() {
                    ui.label(RichText::new("尚未配置供盘设备").weak().size(12.0));
                } else {
                    ui.horizontal_wrapped(|ui| {
                        ui.spacing_mut().item_spacing.x = 12.0;
                        for seg in &segments {
                            ui.horizontal(|ui| {
                                ui.spacing_mut().item_spacing.x = 5.0;
                                panel::dot(ui, seg.color);
                                ui.label(
                                    RichText::new(format!(
                                        "{}  {}（已用 {}）",
                                        seg.label,
                                        human_bytes(seg.quota),
                                        human_bytes(seg.used)
                                    ))
                                    .size(12.0)
                                    .color(colors.ink),
                                );
                            });
                        }
                    });
                }
                if let Some(warn) = state["provider"].as_str().and_then(provider_warning) {
                    ui.add_space(4.0);
                    ui.colored_label(colors.warning, warn);
                }
                if let Some(err) = state["storageError"].as_str().filter(|s| !s.is_empty()) {
                    ui.add_space(4.0);
                    ui.colored_label(colors.warning, err);
                }
            });

            ui.add_space(12.0);
            panel::section(ui, "本机存储");

            // 2. Local device card: providing or not, directory, capacity
            let local_providing = is_providing(local_mode);
            let local_dir = if !local_store_dir.is_empty() {
                local_store_dir
            } else if !local_root.is_empty() {
                local_root
            } else {
                "默认目录"
            };
            let (local_mode_label, local_mode_tone) = mode_short(local_mode);
            let local_projects: Vec<String> = settings["projects"]
                .as_array()
                .map(|arr| arr.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect())
                .unwrap_or_default();

            panel::card(ui, true, |ui| {
                ui.horizontal_top(|ui| {
                    let icon = if local_headless || local_platform == "linux" { Icon::Server } else { Icon::Computer };
                    panel::tile(ui, icon, true);
                    ui.vertical(|ui| {
                        ui.horizontal_wrapped(|ui| {
                            ui.label(RichText::new(self_name).color(colors.ink).strong().size(15.0));
                            panel::chip(ui, "本机", Tone::Accent);
                            panel::chip(ui, &platform_label(local_platform, local_headless), Tone::Neutral);
                            panel::chip(
                                ui,
                                if local_providing { local_mode_label } else { "不提供存储" },
                                if local_providing { local_mode_tone } else { Tone::Neutral },
                            );
                        });
                        ui.add_space(4.0);
                        if local_providing {
                            ui.horizontal_wrapped(|ui| {
                                ui.label(RichText::new("目录").weak().size(12.0));
                                ui.label(RichText::new(local_dir).color(colors.ink).size(12.5));
                            });
                            ui.horizontal_wrapped(|ui| {
                                ui.label(RichText::new("容量").weak().size(12.0));
                                ui.label(
                                    RichText::new(format!("{} / {}", human_bytes(local_used), human_bytes(local_quota)))
                                        .color(colors.ink)
                                        .strong()
                                        .size(12.5),
                                );
                                if !local_projects.is_empty() {
                                    for p in &local_projects {
                                        panel::chip(ui, p, Tone::Success);
                                    }
                                }
                            });
                        } else {
                            ui.label(RichText::new("仅按需读写，未占用本机容量").weak().size(12.0));
                        }
                    });
                    ui.with_layout(Layout::right_to_left(Align::Min), |ui| {
                        let editing = self.editing_node.as_deref() == Some(self_device);
                        if panel::link_action(ui, if editing { "收起" } else { "配置" }, ActionTone::Primary, !busy).clicked() {
                            self.begin_edit(self_device, settings, None);
                        }
                    });
                });

                if self.editing_node.as_deref() == Some(self_device) {
                    self.draw_editor(ui, self_device, true, local_light, &projects, busy, &mut send);
                }
            });

            // 3. Other devices
            if !other_nodes.is_empty() {
                ui.add_space(12.0);
                panel::section(ui, &format!("其他设备 · {}", other_nodes.len()));
                panel::card(ui, false, |ui| {
                    for (idx, node) in other_nodes.iter().enumerate() {
                        if idx > 0 {
                            divider(ui);
                        }
                        let dev_id = node["device"].as_str().unwrap_or("");
                        let name = node["name"].as_str().filter(|s| !s.is_empty()).unwrap_or(dev_id);
                        let online = node["online"] == true;
                        let headless = node["headless"] == true;
                        let platform = platform_label(node["platform"].as_str().unwrap_or(""), headless);
                        let mode = node["mode"].as_str().unwrap_or("");
                        let providing = is_providing(mode);
                        let (m_text, m_tone) = mode_short(mode);
                        let used = node["usedBytes"].as_u64().unwrap_or(0);
                        let quota = node["cacheBytes"].as_u64().unwrap_or(0);
                        let light = node["lightBytes"].as_u64().unwrap_or(MB);
                        let store_dir = node["storeDir"].as_str().unwrap_or("");
                        let root = node["root"].as_str().unwrap_or("");
                        let dir = if !store_dir.is_empty() { store_dir } else { root };

                        ui.horizontal_top(|ui| {
                            let icon = if headless || node["platform"] == "linux" { Icon::Server } else { Icon::Computer };
                            panel::tile(ui, icon, online);
                            ui.vertical(|ui| {
                                ui.horizontal_wrapped(|ui| {
                                    ui.label(RichText::new(name).color(colors.ink).strong().size(14.0));
                                    panel::chip(ui, &platform, Tone::Neutral);
                                    panel::chip(ui, if providing { m_text } else { "不提供" }, if providing { m_tone } else { Tone::Neutral });
                                    panel::presence(ui, online, "离线");
                                });
                                if providing {
                                    let detail = if !dir.is_empty() {
                                        format!("{} / {} · {}", human_bytes(used), human_bytes(quota), dir)
                                    } else {
                                        format!("{} / {}", human_bytes(used), human_bytes(quota))
                                    };
                                    ui.label(RichText::new(detail).weak().size(12.0));
                                } else {
                                    ui.label(RichText::new("按需使用").weak().size(12.0));
                                }
                            });
                            ui.with_layout(Layout::right_to_left(Align::Min), |ui| {
                                let editing = self.editing_node.as_deref() == Some(dev_id);
                                if panel::link_action(ui, if editing { "收起" } else { "配置" }, ActionTone::Primary, !busy && online).clicked() {
                                    self.begin_edit(dev_id, node, None);
                                }
                            });
                        });

                        if self.editing_node.as_deref() == Some(dev_id) {
                            self.draw_editor(ui, dev_id, false, light, &projects, busy, &mut send);
                        }
                    }
                });
            }
        });

        if let Some(message) = send {
            self.emit_action(message);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn draw_editor(
        &mut self,
        ui: &mut egui::Ui,
        dev_id: &str,
        is_self: bool,
        prev_light: u64,
        projects: &[String],
        busy: bool,
        send: &mut Option<Value>,
    ) {
        divider(ui);
        ui.add_space(4.0);
        ui.horizontal_wrapped(|ui| {
            ui.label(RichText::new("提供存储").strong().size(13.0));
            if ui.selectable_label(self.edit_enabled, "开启").clicked() {
                self.edit_enabled = true;
            }
            if ui.selectable_label(!self.edit_enabled, "关闭").clicked() {
                self.edit_enabled = false;
            }
        });

        if self.edit_enabled {
            ui.add_space(4.0);
            ui.horizontal_wrapped(|ui| {
                ui.label(RichText::new("模式").weak().size(12.5));
                for (id, label) in [
                    ("cache", "自动缓存"),
                    ("projects", "常驻项目"),
                    ("backup", "全量备份"),
                ] {
                    if ui.selectable_label(self.edit_mode == id, label).clicked() {
                        self.edit_mode = id.to_owned();
                    }
                }
            });

            ui.add_space(4.0);
            ui.horizontal_wrapped(|ui| {
                ui.label(RichText::new("容量").weak().size(12.5));
                for preset in ["2", "20", "100", "500"] {
                    if ui.selectable_label(self.edit_quota_gb.trim() == preset, format!("{preset} GB")).clicked() {
                        self.edit_quota_gb = preset.to_owned();
                    }
                }
                panel::field(ui, &mut self.edit_quota_gb, "GB", 68.0, false, !busy);
                ui.label(RichText::new("GB").weak().size(12.0));
            });

            if self.edit_mode == "projects" {
                ui.add_space(4.0);
                ui.horizontal_wrapped(|ui| {
                    ui.label(RichText::new("项目").weak().size(12.5));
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
                    panel::field(ui, &mut self.edit_extra_project, "项目名", 110.0, false, !busy);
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
                    ui.label(RichText::new("目录").weak().size(12.5));
                    panel::field(ui, &mut self.edit_store_dir, "留空使用默认目录", 320.0, false, !busy);
                });
            }
        }

        ui.add_space(6.0);
        let valid = !self.edit_enabled || parse_gb(&self.edit_quota_gb).is_some();
        ui.horizontal(|ui| {
            if panel::device_action(ui, Icon::Check, "保存", ActionTone::Primary, !busy && valid).clicked() {
                *send = Some(self.build_save_payload(dev_id, is_self, prev_light));
                self.editing_node = None;
            }
            if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() {
                self.editing_node = None;
            }
        });
    }
}
