//! The service workbench on this computer (services-window.js, services.js): its web services published through
//! Cloudflare, and the account's services that can be shared with organizations.
use crate::manage::{divider, feedback, line};
use crate::panel_style::{self as panel, ActionTone, Icon, Palette, Tone};
use crate::stream::emit;
use egui::{Align, Layout, RichText};
use serde_json::{json, Value};

#[derive(Default)]
pub struct Services {
    state: Option<Value>,
    name: String,
    address: String,
    /// The service whose removal waits for a second click.
    confirm: Option<String>,
    selected_organization: Option<(String, String)>,
}

const PROTOCOLS: [(&str, &str); 3] = [("http2", "HTTP/2（推荐）"), ("auto", "自动（先试 QUIC）"), ("quic", "QUIC")];

/// The status chip: 在线, 正在连接, 应用未响应…
fn status(value: &str) -> (&'static str, Tone) {
    match value {
        "online" => ("在线", Tone::Success),
        "connecting" => ("正在连接", Tone::Accent),
        "app-down" => ("应用未响应", Tone::Warning),
        "paused" => ("已暂停", Tone::Neutral),
        "disabled" => ("已停用", Tone::Warning),
        _ => ("发布中", Tone::Neutral),
    }
}

impl Services {
    pub fn line(&mut self, message: Value) {
        if message["type"] == "state" {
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
        let available = state["available"] != false;
        let mut send: Option<Value> = None;
        ui.push_id("services_page", |ui| {
            feedback(ui, &state);
            let items = state["items"].as_array().cloned().unwrap_or_default();
            line(ui, 30.0, |ui| {
                ui.label(RichText::new(format!("{} 个服务", items.len())).weak().size(13.0));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if panel::link_action(ui, "刷新", ActionTone::Secondary, !busy).clicked() { send = Some(json!({ "type": "refresh" })); }
                    if let Some(url) = state["workbench"].as_str() {
                        if panel::link_action(ui, "网页工作台", ActionTone::Primary, true).on_hover_text(url).clicked() { send = Some(json!({ "type": "open", "url": url })); }
                    }
                });
            });
            let hint = if available {
                "发布后，登录灵栖即可打开你的服务。"
            } else {
                "这台电脑还没有登录灵栖账号，或者它连接的灵栖服务器没有开通服务工作台。"
            };
            ui.label(RichText::new(hint).weak().size(12.0));

            panel::section(ui, "本机发布的服务");
            panel::card(ui, false, |ui| {
                if items.is_empty() {
                    line(ui, 32.0, |ui| { ui.label(RichText::new("还没有。在下面填名称和本机地址发布一个。").weak()); });
                }
                for (index, item) in items.iter().enumerate() {
                    if index > 0 { divider(ui); }
                    let key = item["key"].as_str().unwrap_or("").to_string();
                    ui.add_space(6.0);
                    ui.horizontal_top(|ui| {
                        panel::tile(ui, Icon::Browser, item["status"] == "online");
                        ui.vertical(|ui| {
                            ui.horizontal(|ui| {
                                ui.label(RichText::new(item["name"].as_str().unwrap_or("")).color(colors.ink).strong());
                                let (text, tone) = status(item["status"].as_str().unwrap_or(""));
                                panel::chip(ui, text, tone);
                            });
                            if let Some(url) = item["url"].as_str() {
                                let host = url.trim_start_matches("https://").trim_end_matches('/');
                                ui.label(RichText::new(host).color(colors.accent).size(12.5)).on_hover_text(url);
                            }
                            let target = item["target"].as_str().unwrap_or("");
                            let by = match (item["by"]["kind"].as_str(), item["by"]["name"].as_str()) {
                                (Some("agent"), Some(name)) => format!(" · 由 {name} 发布"),
                                (Some("cli"), _) => " · 用命令行发布".to_string(),
                                _ => String::new(),
                            };
                            let detail = match item["error"].as_str() { Some(error) => format!("→ {target}（{error}）{by}"), None => format!("→ {target}{by}") };
                            ui.label(RichText::new(detail).weak().size(12.0));
                            ui.horizontal(|ui| {
                                if let Some(url) = item["url"].as_str() {
                                    if panel::link_action(ui, "打开", ActionTone::Primary, true).clicked() { send = Some(json!({ "type": "open", "url": url })); }
                                    panel::copy_action(ui, "复制地址", url, 13.0, colors.muted);
                                }
                                if self.confirm.as_deref() == Some(key.as_str()) {
                                    if panel::link_action(ui, "确认移除", ActionTone::Destructive, !busy).clicked() {
                                        send = Some(json!({ "type": "remove", "key": key }));
                                        self.confirm = None;
                                    }
                                    if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() { self.confirm = None; }
                                } else if panel::link_action(ui, "移除", ActionTone::Destructive, !busy).clicked() {
                                    self.confirm = Some(key.clone());
                                }
                            });
                        });
                    });
                    ui.add_space(4.0);
                }
            });

            panel::section(ui, "发布一个服务");
            panel::card(ui, false, |ui| {
                // Side by side where there is room, one under the other in a narrow window.
                let width = ui.available_width();
                let wide = width > 620.0;
                let (name_width, address_width) = if wide { (160.0, width - 160.0 - 140.0) } else { (width - 8.0, width - 8.0) };
                let mut publish = false;
                let ready = !self.name.trim().is_empty() && !self.address.trim().is_empty();
                let mut fields = |ui: &mut egui::Ui| {
                    panel::field(ui, &mut self.name, "名称，比如 OpenGame", name_width, false, available && !busy);
                    panel::field(ui, &mut self.address, "本机地址，比如 http://127.0.0.1:3000", address_width, false, available && !busy);
                };
                if wide {
                    line(ui, 40.0, |ui| {
                        fields(ui);
                        publish = panel::device_action(ui, Icon::Check, "发布", ActionTone::Primary, available && !busy && ready).clicked();
                    });
                } else {
                    ui.vertical(|ui| { fields(ui); });
                    ui.add_space(6.0);
                    publish = panel::device_action(ui, Icon::Check, "发布", ActionTone::Primary, available && !busy && ready).clicked();
                }
                if publish { send = Some(json!({ "type": "publish", "name": self.name.trim(), "url": self.address.trim() })); }
                ui.label(RichText::new("只能发布这台电脑（127.0.0.1、localhost）或局域网里的地址。注意：应用如果把来自本机的访问当成自己人（免登录、管理接口），经灵栖进来的访客也会被它当成本机。").weak().size(12.0));
            });

            if let Some(error) = state["shareError"].as_str() {
                ui.label(RichText::new(error).weak());
            }
            if state["accountServices"].is_object() {
                if let (Some(label), Some(value)) = (state["issued"]["label"].as_str(), state["issued"]["value"].as_str()) {
                    panel::card(ui, false, |ui| {
                        ui.label(RichText::new(label).strong());
                        ui.label(value);
                        ui.horizontal_wrapped(|ui| {
                            panel::copy_action(ui, "复制", value, 13.0, colors.accent);
                            if panel::link_action(ui, "完成", ActionTone::Secondary, true).clicked() {
                                send = Some(json!({ "type": "hide-issued" }));
                            }
                        });
                    });
                }
                self.sharing(ui, &state["accountServices"], busy, &mut send);
            }

            panel::section(ui, "隧道");
            panel::card(ui, false, |ui| {
                let tunnel = &state["tunnel"];
                let current = tunnel["protocol"].as_str().unwrap_or("http2").to_string();
                let mut chosen = current.clone();
                line(ui, 40.0, |ui| {
                    let label = PROTOCOLS.iter().find(|(key, _)| *key == chosen).map_or(chosen.clone(), |(_, label)| label.to_string());
                    ui.add_enabled_ui(!busy, |ui| {
                        egui::ComboBox::new("service_protocol", "连接方式").selected_text(label).show_ui(ui, |ui| {
                            for (key, label) in PROTOCOLS { ui.selectable_value(&mut chosen, key.to_string(), label); }
                        });
                    });
                    let connected = &tunnel["connected"];
                    let text = if tunnel["running"] != true { "没有服务时不运行".to_string() }
                        else if tunnel["connections"].as_u64().unwrap_or(0) > 0 {
                            format!("已连接 {} 条 · {} · {}", tunnel["connections"], connected["protocol"].as_str().unwrap_or("?"), connected["location"].as_str().unwrap_or("?"))
                        } else { "正在连接…".to_string() };
                    ui.label(RichText::new(text).weak().size(12.5));
                });
                ui.label(RichText::new("HTTP/2 走 TCP，在国内网络上通常更稳；QUIC 走 UDP，常被限速、空闲时容易断开。改了立即重连，已打开的页面会断一下。").weak().size(12.0));
                if chosen != current { send = Some(json!({ "type": "protocol", "protocol": chosen })); }
            });
        });
        if let Some(message) = send {
            // A publish that worked clears the form (the state that follows says so).
            if message["type"] == "publish" { self.name.clear(); self.address.clear(); }
            emit(json!({ "type": "panel-action", "tab": "services", "data": message }));
        }
    }

    fn sharing(&mut self, ui: &mut egui::Ui, state: &Value, busy: bool, send: &mut Option<Value>) {
        let owned = state["owned"].as_array().map(Vec::as_slice).unwrap_or_default();
        let shared = state["shared"].as_array().map(Vec::as_slice).unwrap_or_default();
        let organizations = state["organizations"].as_array().map(Vec::as_slice).unwrap_or_default();
        let approval = &state["approval"];
        // With 安全增强 off anyone of the account's computers shares; on, a registered one (it confirms with its key).
        let registered = approval["protected"] != true || approval["registered"] == true;
        if !owned.is_empty() {
            panel::section(ui, "分享与管理");
            panel::card(ui, false, |ui| {
                if !registered {
                    ui.label(RichText::new("安全增强已打开，这台电脑还没登记：在设置的「安全增强」里登记后才能发起共享。").weak());
                }
                for (index, service) in owned.iter().enumerate() {
                    let Some(id) = service["id"].as_str() else { continue };
                    if index > 0 { divider(ui); }
                    ui.label(RichText::new(service["name"].as_str().unwrap_or("")).strong());
                    let grants = service["organizations"].as_array().map(Vec::as_slice).unwrap_or_default();
                    for grant in grants {
                        ui.horizontal_wrapped(|ui| {
                            ui.label(grant["name"].as_str().unwrap_or(""));
                            if panel::link_action(ui, "撤销共享", ActionTone::Destructive, !busy && state["platformSupportsApproval"] == true).clicked() {
                                *send = Some(json!({ "type": "revoke-organization", "serviceId": id, "organizationId": grant["id"] }));
                            }
                        });
                    }
                    for (section, field) in [("shares", "id"), ("grants", "userId")] {
                        for personal in service[section].as_array().into_iter().flatten() {
                            ui.horizontal_wrapped(|ui| {
                                let label = if section == "grants" { personal["email"].as_str().unwrap_or("个人访问者") }
                                    else if personal["kind"] == "link" { "有效分享链接" } else { "有效授权码" };
                                ui.label(label);
                                if panel::link_action(ui, "撤销", ActionTone::Destructive, !busy && state["platformSupportsApproval"] == true).clicked() {
                                    *send = Some(json!({ "type": "revoke-personal", "serviceId": id, "section": section, "id": personal[field] }));
                                }
                            });
                        }
                    }
                    if registered && service["disabled"] != true {
                        ui.horizontal_wrapped(|ui| {
                            for (kind, text) in [("link", "分享链接 · 1 人 / 7 天"), ("code", "一次性授权码")] {
                                if panel::link_action(ui, text, ActionTone::Secondary, !busy).clicked() {
                                    *send = Some(json!({ "type": "issue-personal", "serviceId": id, "kind": kind }));
                                }
                            }
                        });
                    }
                    if registered && !organizations.is_empty() && service["disabled"] != true {
                        let selected = self.selected_organization.as_ref().filter(|(service_id, _)| service_id == id)
                            .map(|(_, org_id)| org_id.clone()).unwrap_or_default();
                        let label = organizations.iter().find(|org| org["id"] == selected.as_str())
                            .and_then(|org| org["name"].as_str()).unwrap_or("选择组织");
                        ui.horizontal_wrapped(|ui| {
                            egui::ComboBox::from_id_salt(("service_org", id)).selected_text(label).show_ui(ui, |ui| {
                                for org in organizations {
                                    let Some(org_id) = org["id"].as_str() else { continue };
                                    if grants.iter().any(|grant| grant["id"] == org_id) { continue; }
                                    if ui.selectable_label(selected == org_id, org["name"].as_str().unwrap_or("")).clicked() {
                                        self.selected_organization = Some((id.to_string(), org_id.to_string()));
                                    }
                                }
                            });
                            if let Some((service_id, org_id)) = &self.selected_organization {
                                if service_id == id && !grants.iter().any(|grant| grant["id"] == org_id.as_str())
                                    && panel::link_action(ui, "共享给成员", ActionTone::Primary, !busy).clicked() {
                                    *send = Some(json!({ "type": "share-organization", "serviceId": id, "organizationId": org_id }));
                                }
                            }
                        });
                    }
                }
            });
        }
        if !shared.is_empty() {
            panel::section(ui, "分享给我的");
            panel::card(ui, false, |ui| {
                for (index, service) in shared.iter().enumerate() {
                    if index > 0 { divider(ui); }
                    ui.horizontal_wrapped(|ui| {
                        ui.label(RichText::new(service["name"].as_str().unwrap_or("")).strong());
                        if let Some(orgs) = service["organizations"].as_array() {
                            for org in orgs { ui.label(RichText::new(org["name"].as_str().unwrap_or("")).weak()); }
                        }
                        if let Some(url) = service["url"].as_str() {
                            if panel::link_action(ui, "打开", ActionTone::Primary, true).clicked() {
                                *send = Some(json!({ "type": "open", "url": url }));
                            }
                        }
                    });
                }
            });
        }
    }
}
