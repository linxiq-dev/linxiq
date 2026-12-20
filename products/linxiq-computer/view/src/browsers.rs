//! Installed browser profiles and the linxiq extension in each, inside the device panel; and the Agent browsers
//! (agent-browsers.js): browser profiles of their own that linxiq keeps for Agents, which the person creates, opens
//! (to sign in) and removes here.
use crate::manage::{divider, feedback, line};
use crate::panel_style::{self as panel, ActionTone, Icon, Palette, Tone};
use crate::stream::emit;
use egui::{Align, Layout, RichText};
use serde_json::{json, Value};

pub struct Browsers {
    state: Option<Value>,
    /// The name typed for a new Agent browser.
    name: String,
    /// Brand for new Agent browser: "default" (Edge/Chrome) or "fingerprint".
    create_brand: String,
    /// Network mode for new Agent browser: "system" or "pool".
    create_net_mode: String,
    create_country: String,
    create_headless: bool,
    create_keepalive: bool,
    create_keepalive_url: String,
    /// The Agent browser whose removal waits for a second click.
    confirm: Option<String>,
    network_id: Option<String>,
    network_mode: String,
    network_url: String,
    network_item: String,
    network_country: String,
}

impl Default for Browsers {
    fn default() -> Self {
        Self {
            state: None,
            name: String::new(),
            create_brand: "default".into(),
            create_net_mode: "system".into(),
            create_country: String::new(),
            create_headless: false,
            create_keepalive: false,
            create_keepalive_url: String::new(),
            confirm: None,
            network_id: None,
            network_mode: String::new(),
            network_url: String::new(),
            network_item: String::new(),
            network_country: String::new(),
        }
    }
}

impl Browsers {
    pub fn line(&mut self, message: Value) {
        if message["type"] == "state" {
            if self.state.as_ref().is_some_and(|old| old["busy"].is_string()) && !message["busy"].is_string() && !message["error"].is_string()
                && message["notice"].as_str() == Some(format!("已新建 Agent·{}", self.name.trim()).as_str()) {
                self.name.clear();
            }
            self.state = Some(message);
        }
    }

    pub fn draw(&mut self, ui: &mut egui::Ui) {
        let mut send: Option<Value> = None;
        let Some(state) = self.state.as_ref() else {
            ui.add_space(12.0);
            ui.spinner();
            return;
        };
        let state = &state.clone();
        let colors = Palette::get(ui);
        let busy = state["busy"].is_string();
        ui.push_id("browsers_page", |ui| {
            feedback(ui, state);
            let browsers = state["browsers"].as_array().cloned().unwrap_or_default();
            let shipped = state["shipped"].as_str().unwrap_or("");
            let profiles = browsers.iter().map(|b| b["profiles"].as_array().map_or(0, Vec::len)).sum::<usize>();
            line(ui, 30.0, |ui| {
                ui.label(RichText::new(format!("{profiles} 个浏览器用户 · 扩展 {shipped}")).weak().size(13.0));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if panel::link_action(ui, "刷新", ActionTone::Secondary, !busy).clicked() { send = Some(json!({ "type": "refresh" })); }
                });
            });
            ui.add_space(4.0);
            panel::card(ui, false, |ui| {
                if browsers.is_empty() { ui.label(RichText::new("没有找到 Chrome、Edge 等 Chromium 内核的浏览器").weak()); }
                let mut first = true;
                for browser in &browsers {
                    for profile in browser["profiles"].as_array().cloned().unwrap_or_default() {
                        if !first { divider(ui); }
                        first = false;
                        let connected = profile["connected"].as_bool() == Some(true);
                        let installed = profile["installed"].as_bool() == Some(true);
                        let ours = profile["byLinxiq"].as_bool() == Some(true);
                        let version = profile["version"].as_str().unwrap_or("");
                        line(ui, 40.0, |ui| {
                            panel::tile(ui, Icon::Browser, connected);
                            ui.label(RichText::new(browser["name"].as_str().unwrap_or("")).color(colors.ink).strong());
                            ui.label(RichText::new(profile["name"].as_str().unwrap_or("")).weak());
                            match (connected, installed, ours) {
                                (true, _, _) => panel::chip(ui, &format!("已接入 · 扩展 {version}"), Tone::Success),
                                (false, true, true) => panel::chip(ui, "已安装 · 浏览器没在运行", Tone::Neutral),
                                (false, true, false) => panel::chip(ui, "旧版扩展，需要重新安装", Tone::Warning),
                                _ => panel::chip(ui, "未安装", Tone::Neutral),
                            };
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                let current = connected && version == shipped;
                                let clicked = if current {
                                    panel::link_action(ui, "重新安装", ActionTone::Secondary, !busy).clicked()
                                } else {
                                    let label = if installed && ours { "更新" } else { "安装" };
                                    panel::device_action(ui, Icon::Browser, label, ActionTone::Primary, !busy).clicked()
                                };
                                if clicked {
                                    send = Some(json!({ "type": "install", "brand": browser["brand"], "profile": profile["dir"], "profileName": profile["name"] }));
                                }
                            });
                        });
                    }
                }
            });
            self.agent_browsers(ui, state, busy, &mut send);
        });
        if let Some(message) = send {
            emit(json!({ "type": "panel-action", "tab": "browsers", "data": message }));
        }
    }

    /// The Agent browsers: each with 打开 and 删除 (a second click confirms, its sign-ins go with it), and a new one.
    fn agent_browsers(&mut self, ui: &mut egui::Ui, state: &Value, busy: bool, send: &mut Option<Value>) {
        let colors = Palette::get(ui);
        panel::section(ui, "Agent 专用浏览器");
        ui.label(RichText::new("各自独立的登录，每个 Agent 在里面开自己的窗口。删除会连同里面的登录一起删掉。").weak().size(12.0));
        ui.add_space(4.0);
        let kernel = state["fingerprintKernel"].as_str();
        let agents = state["agentBrowsers"].as_array().cloned().unwrap_or_default();
        panel::card(ui, false, |ui| {
            if agents.is_empty() {
                line(ui, 32.0, |ui| { ui.label(RichText::new("还没有。Agent 需要时会新建，你也可以在下面新建。").weak()); });
            }
            for agent in &agents {
                let id = agent["id"].as_str().unwrap_or("").to_string();
                let running = agent["running"].as_bool() == Some(true);
                let brand = match agent["brand"].as_str() {
                    Some("chrome") => "Chrome",
                    Some("fingerprint") => "指纹内核",
                    _ => "Edge",
                };
                let is_headless = agent["display"].as_str() == Some("headless");
                let is_pool = agent["network"]["mode"].as_str() == Some("pool");
                let is_keepalive = agent["keepalive"]["enabled"].as_bool() == Some(true);
                line(ui, 40.0, |ui| {
                    panel::tile(ui, Icon::Browser, running);
                    ui.label(RichText::new(agent["name"].as_str().unwrap_or("")).color(colors.ink).strong());
                    if running { panel::chip(ui, &format!("{brand} · 运行中"), Tone::Success); } else { panel::chip(ui, &format!("{brand} · 未运行"), Tone::Neutral); }
                    if is_headless { panel::chip(ui, "后台", Tone::Neutral); }
                    if is_keepalive { panel::chip(ui, "保活", Tone::Success); }
                    let missing = !running && agent["brand"] == "fingerprint" && matches!(kernel, Some("manual" | "download"));
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if self.confirm.as_deref() == Some(id.as_str()) {
                            if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() { self.confirm = None; }
                            if panel::link_action(ui, "确认删除（登录一起删掉）", ActionTone::Destructive, !busy).clicked() {
                                *send = Some(json!({ "type": "agent-remove", "name": id }));
                                self.confirm = None;
                            }
                        } else {
                            if panel::link_action(ui, "删除", ActionTone::Destructive, !busy && !running).clicked() { self.confirm = Some(id.clone()); }
                            if running {
                                if panel::link_action(ui, "关停省内存", ActionTone::Secondary, !busy).clicked() {
                                    *send = Some(json!({ "type": "agent-stop", "name": id }));
                                }
                                if is_pool && panel::link_action(ui, "热切 IP", ActionTone::Secondary, !busy).clicked() {
                                    *send = Some(json!({ "type": "agent-switch-ip", "name": id, "sameCountry": true }));
                                }
                            }
                            if panel::link_action(ui, "打开", ActionTone::Primary, !busy && !missing).clicked() {
                                *send = Some(json!({ "type": "agent-open", "name": id }));
                            }
                            if panel::link_action(ui, "网络", ActionTone::Secondary, !busy).clicked() {
                                self.network_id = Some(id.clone());
                                self.network_mode = agent["network"]["mode"].as_str().unwrap_or("system").into();
                                self.network_url = agent["network"]["url"].as_str().unwrap_or("").into();
                                self.network_item = agent["network"]["secret"].as_str().unwrap_or("").into();
                                self.network_country = agent["network"]["country"].as_str().unwrap_or("").into();
                            }
                        }
                    });
                });
                if let Some(ip) = agent["exit"]["ip"].as_str() {
                    ui.label(RichText::new(format!("出口 {ip} · {}", agent["exit"]["region"].as_str().unwrap_or("地区未知"))).weak().size(12.0));
                }
                if self.network_id.as_deref() == Some(id.as_str()) {
                    ui.push_id(("network", &id), |ui| {
                        ui.horizontal_wrapped(|ui| {
                            for (value, label) in [("system", "跟随系统"), ("direct", "直连"), ("proxy", "单条代理"), ("pool", "代理池")] {
                                ui.selectable_value(&mut self.network_mode, value.to_string(), label);
                            }
                        });
                        if self.network_mode == "proxy" {
                            ui.horizontal_wrapped(|ui| {
                                panel::field(ui, &mut self.network_url, "代理地址（http:// 或 socks5://）", 240.0, false, !busy);
                                panel::field(ui, &mut self.network_item, "保险箱代理条目（可选）", 180.0, false, !busy);
                            });
                        } else if self.network_mode == "pool" {
                            ui.horizontal_wrapped(|ui| {
                                panel::field(ui, &mut self.network_country, "目标国家代码（可选，如 JP / TW / US）", 220.0, false, !busy);
                            });
                        }
                        ui.horizontal(|ui| {
                            if panel::link_action(ui, "取消", ActionTone::Secondary, !busy).clicked() { self.network_id = None; }
                            if panel::link_action(ui, "保存网络设置", ActionTone::Primary, !busy).clicked() {
                                let net = if self.network_mode == "pool" {
                                    json!({ "mode": "pool", "country": self.network_country.trim().to_uppercase(), "preferResidential": true })
                                } else {
                                    json!({ "mode": self.network_mode, "url": self.network_url.trim(), "secret": self.network_item.trim() })
                                };
                                *send = Some(json!({ "type": "agent-network", "name": id, "network": net }));
                                self.network_id = None;
                            }
                        });
                    });
                }
                if let Some(signins) = agent["signins"].as_array() {
                    for signin in signins {
                        let Some(site) = signin["site"].as_str() else { continue; };
                        ui.horizontal_wrapped(|ui| {
                            ui.label(RichText::new(site).weak().size(12.0));
                            let label = if signin["revoking"] == true { "重试清除" } else { "收回登录" };
                            if panel::link_action(ui, label, ActionTone::Destructive, !busy).clicked() {
                                *send = Some(json!({ "type": "agent-revoke-signin", "name": id, "site": site }));
                            }
                        });
                    }
                }
                if !running && agent["brand"] == "fingerprint" && matches!(kernel, Some("manual" | "download")) {
                    ui.colored_label(colors.warning, "未找到这台电脑上的独立浏览器内核。请由管理员检查安装，刷新后再打开。原有资料已保留。");
                }
                divider(ui);
            }
            line(ui, 40.0, |ui| {
                panel::field(ui, &mut self.name, "新的名称，比如 小红书", 200.0, false, !busy);
                let name = self.name.trim().to_string();
                let independent = self.create_brand == "fingerprint";
                let ready = !independent || kernel != Some("manual");
                let create = if independent && kernel == Some("download") { "下载内核并新建" } else { "新建" };
                if panel::device_action(ui, Icon::Browser, create, ActionTone::Primary, !busy && ready && !name.is_empty()).clicked() {
                    let mut payload = json!({ "type": "agent-create", "name": name });
                    if self.create_brand == "fingerprint" {
                        payload["brand"] = json!("fingerprint");
                        if self.create_headless { payload["display"] = json!("headless"); }
                    }
                    if self.create_net_mode == "pool" {
                        payload["network"] = json!({ "mode": "pool", "country": self.create_country.trim().to_uppercase(), "preferResidential": true });
                    }
                    if self.create_keepalive {
                        payload["keepalive"] = json!({ "enabled": true, "url": self.create_keepalive_url.trim(), "minIntervalSec": 600, "maxIntervalSec": 1200 });
                    }
                    *send = Some(payload);
                }
            });
            ui.horizontal_wrapped(|ui| {
                ui.label(RichText::new("内核：").weak().size(12.0));
                ui.selectable_value(&mut self.create_brand, "default".to_string(), "日常默认");
                ui.selectable_value(&mut self.create_brand, "fingerprint".to_string(), "独立指纹");
                ui.add_space(8.0);
                ui.label(RichText::new("网络：").weak().size(12.0));
                ui.selectable_value(&mut self.create_net_mode, "system".to_string(), "系统默认");
                ui.selectable_value(&mut self.create_net_mode, "pool".to_string(), "代理池");
                if self.create_net_mode == "pool" {
                    panel::field(ui, &mut self.create_country, "国家(如TW)", 90.0, false, !busy);
                }
                if self.create_brand == "fingerprint" {
                    ui.checkbox(&mut self.create_headless, "后台无窗口省内存");
                }
                ui.checkbox(&mut self.create_keepalive, "随机保活");
                if self.create_keepalive {
                    panel::field(ui, &mut self.create_keepalive_url, "保活网址（如 https://muse.ai）", 180.0, false, !busy);
                }
            });
            if self.create_brand == "fingerprint" {
                match kernel {
                    Some("present") => { ui.weak("已发现独立浏览器内核。新建仅保存配置，打开时才启动。"); }
                    Some("download") => { ui.weak("这台电脑尚未安装内核。点击「下载内核并新建」后联网下载并校验，也可改选「日常默认」。"); }
                    Some("manual") => { ui.colored_label(colors.warning, "这台电脑缺少独立内核，当前平台不支持自动安装。请让管理员准备好后刷新，或改选「日常默认」。"); }
                    _ => { ui.weak("内核状态待核对。请刷新浏览器列表。"); }
                }
            }
        });
    }
}
