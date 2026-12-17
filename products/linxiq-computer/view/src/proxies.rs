//! 代理池与 Mihomo 多端口网关页面 (proxies-window.js; proxy-pool.js + mihomo-gateway.js):
//! 账号级共享代理池（经保险箱端到端加密同步）与本机按需常驻 Mihomo 租约端口管理。
use crate::manage::{divider, feedback, line};
use crate::panel_style::{self as panel, ActionTone, Icon, Palette, Tone};
use crate::stream::emit;
use egui::{Align, Layout, RichText};
use serde_json::{json, Value};

pub struct Proxies {
    state: Option<Value>,
    name: String,
    bucket: String,
    kind: String,
    url: String,
    content: String,
    front_proxy: String,
    confirm_source: Option<String>,
}

impl Default for Proxies {
    fn default() -> Self {
        Self {
            state: None,
            name: String::new(),
            bucket: "residential".into(),
            kind: "subscription".into(),
            url: String::new(),
            content: String::new(),
            front_proxy: String::new(),
            confirm_source: None,
        }
    }
}

impl Proxies {
    pub fn line(&mut self, message: Value) {
        if message["type"] == "state" {
            if !message["busy"].is_string()
                && !message["error"].is_string()
                && message["notice"].as_str().is_some_and(|t| t.starts_with("已添加"))
            {
                self.name.clear();
                self.url.clear();
                self.content.clear();
                self.front_proxy.clear();
            }
            self.state = Some(message);
        }
    }

    pub fn draw(&mut self, ui: &mut egui::Ui) {
        let Some(state) = self.state.clone() else {
            ui.add_space(12.0);
            ui.spinner();
            return;
        };
        let colors = Palette::get(ui);
        let busy = state["busy"].is_string();
        let mut send: Option<Value> = None;

        ui.push_id("proxies_page", |ui| {
            feedback(ui, &state);
            ui.label(
                RichText::new("账号级共享代理池与本机按需 Mihomo 多端口网关：配置在所有已登录设备上加密同步，Agent 与浏览器只领用本地回环端口，看不到上游密码。")
                    .weak()
                    .size(12.0),
            );
            ui.add_space(4.0);

            let gw = &state["gateway"];
            let sources = state["sources"].as_array().cloned().unwrap_or_default();
            let nodes = state["nodes"].as_array().cloned().unwrap_or_default();
            let leases = gw["leases"].as_array().cloned().unwrap_or_default();
            let running = gw["running"].as_bool() == Some(true);

            line(ui, 30.0, |ui| {
                if running {
                    panel::chip(ui, &format!("Mihomo 运行中 · {} 个活跃端口", leases.len()), Tone::Success);
                } else {
                    panel::chip(ui, "Mihomo 待命（0 活跃租约 · 0 内存）", Tone::Neutral);
                }
                ui.label(RichText::new(format!("{} 个代理源 · {} 个节点", sources.len(), nodes.len())).weak().size(12.5));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if panel::link_action(ui, "刷新", ActionTone::Secondary, !busy).clicked() {
                        send = Some(json!({ "type": "refresh" }));
                    }
                    if !sources.is_empty() && panel::link_action(ui, "全部同步", ActionTone::Primary, !busy).clicked() {
                        send = Some(json!({ "type": "sync-source" }));
                    }
                });
            });

            self.draw_add_source(ui, busy, &mut send);
            self.draw_leases(ui, &colors, &leases, busy, &mut send);
            self.draw_sources(ui, &colors, &sources, busy, &mut send);
            self.draw_nodes(ui, &colors, &nodes);
        });

        if let Some(message) = send {
            emit(json!({ "type": "panel-action", "tab": "proxies", "data": message }));
        }
    }

    fn draw_add_source(&mut self, ui: &mut egui::Ui, busy: bool, send: &mut Option<Value>) {
        panel::section(ui, "添加代理源");
        panel::card(ui, false, |ui| {
            ui.horizontal_wrapped(|ui| {
                panel::field(ui, &mut self.name, "名称（如 日本家宽 / 主力机场）", 210.0, false, !busy);
                ui.label(RichText::new("分组：").weak().size(12.0));
                for (val, label) in [("residential", "家宽/住宅"), ("airport", "机场订阅"), ("custom", "自定义")] {
                    ui.selectable_value(&mut self.bucket, val.to_string(), label);
                }
            });
            ui.horizontal_wrapped(|ui| {
                ui.label(RichText::new("类型：").weak().size(12.0));
                for (val, label) in [
                    ("subscription", "订阅链接"),
                    ("uri-list", "节点列表"),
                    ("sticky-template", "家宽动态模板"),
                ] {
                    ui.selectable_value(&mut self.kind, val.to_string(), label);
                }
            });
            if self.kind == "uri-list" {
                ui.add_enabled(
                    !busy,
                    egui::TextEdit::multiline(&mut self.content)
                        .desired_rows(3)
                        .desired_width(f32::INFINITY)
                        .hint_text("每行一条 vless:// / trojan:// / vmess:// / ss:// / socks5:// / http:// 或 Clash YAML"),
                );
            } else {
                let hint = if self.kind == "sticky-template" {
                    "动态家宽模板，如 http://user-country-jp-session-{session}:pass@host:port"
                } else {
                    "Clash YAML 或 Base64 订阅地址（https://...）"
                };
                panel::field(ui, &mut self.url, hint, 420.0, false, !busy);
            }
            ui.horizontal_wrapped(|ui| {
                panel::field(ui, &mut self.front_proxy, "前置链式代理（可选，如 socks5://127.0.0.1:7890）", 300.0, false, !busy);
                let ready = !busy
                    && !self.name.trim().is_empty()
                    && ((self.kind == "uri-list" && !self.content.trim().is_empty()) || !self.url.trim().is_empty());
                if panel::device_action(ui, Icon::Connect, "添加并同步", ActionTone::Primary, ready).clicked() {
                    *send = Some(json!({
                        "type": "add-source",
                        "source": {
                            "name": self.name.trim(),
                            "bucket": self.bucket,
                            "kind": self.kind,
                            "url": self.url.trim(),
                            "content": self.content.trim(),
                            "frontProxy": self.front_proxy.trim(),
                        }
                    }));
                }
            });
        });
    }

    fn draw_leases(&self, ui: &mut egui::Ui, colors: &Palette, leases: &[Value], busy: bool, send: &mut Option<Value>) {
        if leases.is_empty() {
            return;
        }
        panel::section(ui, "当前活跃租约端口");
        panel::card(ui, false, |ui| {
            for (idx, lease) in leases.iter().enumerate() {
                if idx > 0 {
                    divider(ui);
                }
                let lid = lease["leaseId"].as_str().unwrap_or("").to_string();
                let owner = lease["ownerId"].as_str().unwrap_or("");
                let port = lease["port"].as_u64().unwrap_or(0);
                let ip = lease["exitIp"].as_str().unwrap_or("未探测");
                let country = lease["country"].as_str().unwrap_or("");
                let tz = lease["timezone"].as_str().unwrap_or("");
                line(ui, 36.0, |ui| {
                    ui.label(RichText::new(format!("127.0.0.1:{port}")).monospace().color(colors.ink).strong());
                    panel::chip(ui, owner, Tone::Neutral);
                    ui.label(RichText::new(format!("{ip} · {country} · {tz}")).weak().size(12.0));
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if panel::link_action(ui, "释放", ActionTone::Destructive, !busy).clicked() {
                            *send = Some(json!({ "type": "release-lease", "leaseId": lid }));
                        }
                        if panel::link_action(ui, "热切 IP", ActionTone::Primary, !busy).clicked() {
                            *send = Some(json!({ "type": "rebind-lease", "leaseId": lid, "sameCountry": true }));
                        }
                    });
                });
            }
        });
    }

    fn draw_sources(&mut self, ui: &mut egui::Ui, colors: &Palette, sources: &[Value], busy: bool, send: &mut Option<Value>) {
        panel::section(ui, "已配置的代理源");
        panel::card(ui, false, |ui| {
            if sources.is_empty() {
                line(ui, 32.0, |ui| {
                    ui.label(RichText::new("还没有代理源，在上方添加一条订阅或家宽节点列表。").weak());
                });
                return;
            }
            for (idx, src) in sources.iter().enumerate() {
                if idx > 0 {
                    divider(ui);
                }
                let id = src["id"].as_str().unwrap_or("").to_string();
                let name = src["name"].as_str().unwrap_or("");
                let bucket = match src["bucket"].as_str() {
                    Some("residential") => "家宽",
                    Some("custom") => "自定义",
                    _ => "机场",
                };
                let count = src["nodeCount"].as_u64().unwrap_or(0);
                let err = src["lastError"].as_str().unwrap_or("");
                line(ui, 38.0, |ui| {
                    ui.label(RichText::new(name).color(colors.ink).strong());
                    panel::chip(ui, &format!("{bucket} · {count} 个节点"), if err.is_empty() { Tone::Neutral } else { Tone::Warning });
                    if !err.is_empty() {
                        ui.label(RichText::new(err).color(ui.visuals().error_fg_color).size(12.0));
                    } else if let Some(masked) = src["maskedUrl"].as_str().filter(|s| !s.is_empty()) {
                        ui.label(RichText::new(masked).weak().size(11.5));
                    }
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if self.confirm_source.as_deref() == Some(id.as_str()) {
                            if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() {
                                self.confirm_source = None;
                            }
                            if panel::link_action(ui, "确认删除", ActionTone::Destructive, !busy).clicked() {
                                *send = Some(json!({ "type": "remove-source", "id": id }));
                                self.confirm_source = None;
                            }
                        } else {
                            if panel::link_action(ui, "删除", ActionTone::Destructive, !busy).clicked() {
                                self.confirm_source = Some(id.clone());
                            }
                            if panel::link_action(ui, "同步", ActionTone::Secondary, !busy).clicked() {
                                *send = Some(json!({ "type": "sync-source", "id": id }));
                            }
                        }
                    });
                });
            }
        });
    }

    fn draw_nodes(&self, ui: &mut egui::Ui, colors: &Palette, nodes: &[Value]) {
        if nodes.is_empty() {
            return;
        }
        panel::section(ui, &format!("节点列表（显示前 {} 条，共 {} 条）", nodes.len().min(30), nodes.len()));
        panel::card(ui, false, |ui| {
            for (idx, node) in nodes.iter().take(30).enumerate() {
                if idx > 0 {
                    divider(ui);
                }
                let name = node["name"].as_str().unwrap_or("");
                let country = node["country"].as_str().unwrap_or("");
                let exit_ip = node["exitIp"].as_str().unwrap_or("");
                let risk = node["ipRisk"].as_str().unwrap_or("unknown");
                let drift = node["hasIpv6Drift"].as_bool() == Some(true);
                let latency = node["latencyMs"].as_u64();
                line(ui, 32.0, |ui| {
                    ui.label(RichText::new(name).color(colors.ink));
                    if !country.is_empty() {
                        panel::chip(ui, country, Tone::Neutral);
                    }
                    match risk {
                        "residential" => { panel::chip(ui, "家宽", Tone::Success); }
                        "datacenter" => { panel::chip(ui, "机房", Tone::Warning); }
                        _ => {}
                    }
                    if drift {
                        panel::chip(ui, "IPv6 漂移", Tone::Warning);
                    }
                    if !exit_ip.is_empty() {
                        ui.label(RichText::new(exit_ip).monospace().weak().size(12.0));
                    }
                    if let Some(ms) = latency {
                        ui.label(RichText::new(format!("{ms}ms")).weak().size(11.5));
                    }
                });
            }
        });
    }
}
