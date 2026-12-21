//! 服务 on the home page beside 设备 (services-window.js, services.js): the account's web services as cards, as the
//! web workbench shows them — those of this computer and of its others, then those shared with it — publishing one
//! from this computer (its own or a LAN address, with a page and its parameters), opening, sharing, pausing, removing.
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
    /// The form publishes a command (an MCP server that speaks only stdio) instead of an address.
    command: bool,
    /// The publish form, opened by 发布服务 (always shown while there is nothing published).
    form: bool,
    /// The service whose removal waits for a second click.
    confirm: Option<String>,
    /// The card whose sharing is open.
    expanded: Option<String>,
    selected_organization: Option<(String, String)>,
}

const PROTOCOLS: [(&str, &str); 3] = [("http2", "HTTP/2（推荐）"), ("auto", "自动（先试 QUIC）"), ("quic", "QUIC")];
const CARD_MIN_WIDTH: f32 = 300.0;
const GAP: f32 = 12.0;

/// The status chip: 在线, 正在连接, 应用未响应…
fn status(value: &str) -> (&'static str, Tone) {
    match value {
        "online" => ("在线", Tone::Success),
        "connecting" | "starting" => ("正在连接", Tone::Accent),
        "app-down" => ("应用未响应", Tone::Warning),
        "offline" => ("电脑离线", Tone::Neutral),
        "paused" => ("已暂停", Tone::Neutral),
        "disabled" => ("已停用", Tone::Warning),
        _ => ("发布中", Tone::Neutral),
    }
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}

fn host_of(url: &str) -> &str {
    url.trim_start_matches("https://").split('/').next().unwrap_or("")
}

/// One card: a service of the account (from its workbench), with this computer's own copy when it publishes it here.
struct Card {
    /// The workbench's record (id, grants, shares, organizations), when the Remote gave one.
    owned: Option<Value>,
    /// This computer's record (key, target, entry), when it publishes the service.
    local: Option<Value>,
}

impl Card {
    fn get(&self, key: &str) -> &Value {
        let owned = self.owned.as_ref().map(|value| &value[key]).filter(|value| !value.is_null());
        owned.or_else(|| self.local.as_ref().map(|value| &value[key])).unwrap_or(&Value::Null)
    }
    fn id(&self) -> String {
        self.owned.as_ref().and_then(|value| value["id"].as_str()).map(str::to_owned)
            .or_else(|| self.local.as_ref().map(|value| format!("local:{}", text(value, "key"))))
            .unwrap_or_default()
    }
}

/// Cards side by side, as many as fit at `CARD_MIN_WIDTH` each; one under the other in a narrow window. Each card has
/// a cell of its own width (what it holds wraps inside it), and a row is as tall as its tallest card.
fn grid<T>(ui: &mut egui::Ui, salt: &str, items: &[T], mut draw: impl FnMut(&mut egui::Ui, &T)) {
    let width = ui.available_width();
    let columns = (((width + GAP) / (CARD_MIN_WIDTH + GAP)).floor() as usize).max(1);
    let card_width = ((width - GAP * (columns as f32 - 1.0)) / columns as f32).floor();
    for (row_index, row) in items.chunks(columns).enumerate() {
        let top = ui.cursor().min;
        let mut height: f32 = 0.0;
        for (column, item) in row.iter().enumerate() {
            let cell = egui::Rect::from_min_size(egui::pos2(top.x + column as f32 * (card_width + GAP), top.y), egui::vec2(card_width, 100_000.0));
            let mut child = ui.new_child(egui::UiBuilder::new().id_salt((salt, row_index, column)).max_rect(cell).layout(Layout::top_down(Align::Min)));
            child.set_width(card_width);
            draw(&mut child, item);
            height = height.max(child.min_rect().height());
        }
        ui.allocate_space(egui::vec2(width, height));
        ui.add_space(GAP);
    }
}

/// In a row of actions that wraps: a new line before `label` when it no longer fits (link_action and copy_action are
/// drawn in a scope of their own, which egui's own wrapping cannot measure). `extra` is the room beside the text.
fn room(ui: &mut egui::Ui, label: &str, extra: f32) {
    let width = ui.painter().layout_no_wrap(label.to_owned(), egui::FontId::proportional(13.0), egui::Color32::WHITE).size().x + extra;
    if width > ui.available_size_before_wrap().x {
        ui.end_row();
    }
}
/// link_action in a row that wraps.
fn action(ui: &mut egui::Ui, label: &str, tone: ActionTone, enabled: bool) -> egui::Response {
    room(ui, label, 20.0);
    panel::link_action(ui, label, tone, enabled)
}
/// copy_action in a row that wraps.
fn copy(ui: &mut egui::Ui, label: &str, text: &str, ink: egui::Color32) {
    room(ui, label, 40.0);
    panel::copy_action(ui, label, text, 13.0, ink);
}

/// A dropdown's name for screen readers, without a label beside it.
fn named(response: &egui::Response, name: &str) {
    response.widget_info(|| egui::WidgetInfo::labeled(egui::Role::ComboBox, true, name));
}

impl Services {
    pub fn line(&mut self, message: Value) {
        if message["type"] == "state" {
            self.state = Some(message);
        }
    }

    /// 发布服务 beside the tabs: opens or closes the form.
    pub fn toggle_form(&mut self) {
        self.form = !self.form;
    }

    /// For the look previews: the publish form open on a stdio MCP command.
    #[cfg(test)]
    pub fn preview_command(&mut self) {
        self.form = true;
        self.command = true;
        self.name = "文件系统".to_owned();
        self.address = "npx -y @modelcontextprotocol/server-filesystem ~/Documents".to_owned();
    }

    /// For the look previews: a card's sharing open, the publish form open.
    #[cfg(test)]
    pub fn preview_open(&mut self, card: &str, form: bool) {
        self.expanded = Some(card.to_owned());
        self.form = form;
    }

    pub fn available(&self) -> bool {
        self.state.as_ref().is_none_or(|state| state["available"] != false)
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
            if !available {
                panel::card(ui, false, |ui| {
                    ui.label(RichText::new("这台电脑还没有登录灵栖账号，或者它连接的灵栖服务器没有开通服务工作台。").weak());
                });
                return;
            }
            let account = &state["accountServices"];
            let locals = state["items"].as_array().cloned().unwrap_or_default();
            let cards = self.cards(account, &locals);
            if self.form || cards.is_empty() {
                self.publish_form(ui, busy, &mut send);
            }
            if let (Some(label), Some(value)) = (state["issued"]["label"].as_str(), state["issued"]["value"].as_str()) {
                panel::card(ui, true, |ui| {
                    ui.label(RichText::new(format!("{label}（只显示这一次）")).strong());
                    ui.label(RichText::new(value).color(colors.ink));
                    ui.horizontal_wrapped(|ui| {
                        panel::copy_action(ui, "复制", value, 13.0, colors.accent);
                        if panel::link_action(ui, "完成", ActionTone::Secondary, true).clicked() {
                            send = Some(json!({ "type": "hide-issued" }));
                        }
                    });
                });
                ui.add_space(4.0);
            }

            line(ui, 30.0, |ui| {
                ui.label(RichText::new(format!("我的服务 · {}", cards.len())).weak().size(12.0).strong());
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if panel::link_action(ui, "刷新", ActionTone::Secondary, !busy).clicked() {
                        send = Some(json!({ "type": "refresh" }));
                    }
                    if let Some(url) = state["workbench"].as_str() {
                        if panel::link_action(ui, "网页工作台", ActionTone::Secondary, true).on_hover_text(url).clicked() {
                            send = Some(json!({ "type": "open", "url": url }));
                        }
                    }
                });
            });
            if cards.is_empty() {
                ui.label(RichText::new("还没有服务。在上面填名称和地址，发布这台电脑上的网页应用。").weak());
            }
            let organizations = account["organizations"].as_array().cloned().unwrap_or_default();
            grid(ui, "owned", &cards, |ui, card| self.card(ui, card, &organizations, account, busy, &mut send));

            let shared = account["shared"].as_array().cloned().unwrap_or_default();
            if !shared.is_empty() {
                ui.add_space(4.0);
                ui.label(RichText::new(format!("分享给我的 · {}", shared.len())).weak().size(12.0).strong());
                ui.add_space(6.0);
                grid(ui, "shared", &shared, |ui, service| Self::shared_card(ui, service, &mut send));
            }
            if let Some(error) = state["shareError"].as_str() {
                ui.label(RichText::new(error).weak());
            }
            self.tunnel(ui, &state["tunnel"], busy, &mut send);
        });
        if let Some(message) = send {
            // A publish that worked clears the form (the state that follows says so).
            if message["type"] == "publish" {
                self.name.clear();
                self.address.clear();
                self.form = false;
            }
            emit(json!({ "type": "panel-action", "tab": "workbench", "data": message }));
        }
    }

    /// The account's services, this computer's first; a service published here but not (yet) in the workbench too.
    fn cards(&self, account: &Value, locals: &[Value]) -> Vec<Card> {
        let owned = account["owned"].as_array().cloned().unwrap_or_default();
        let mut cards: Vec<Card> = owned.into_iter().map(|service| {
            let host = text(&service, "host").to_owned();
            let local = locals.iter().find(|item| !host.is_empty() && host_of(text(item, "url")) == host).cloned();
            Card { owned: Some(service), local }
        }).collect();
        for item in locals {
            let host = host_of(text(item, "url"));
            if host.is_empty() || !cards.iter().any(|card| card.local.as_ref().is_some_and(|local| host_of(text(local, "url")) == host)) {
                cards.push(Card { owned: None, local: Some(item.clone()) });
            }
        }
        cards.sort_by_key(|card| card.local.is_none());
        cards
    }

    fn publish_form(&mut self, ui: &mut egui::Ui, busy: bool, send: &mut Option<Value>) {
        panel::card(ui, true, |ui| {
            ui.horizontal(|ui| {
                ui.label(RichText::new("发布这台电脑上的").strong());
                ui.selectable_value(&mut self.command, false, "网页应用");
                ui.selectable_value(&mut self.command, true, "MCP 服务（stdio 命令）");
            });
            ui.add_space(4.0);
            let command = self.command;
            let width = ui.available_width();
            let wide = width > 620.0;
            let (name_width, address_width) = if wide { (170.0, width - 170.0 - 120.0) } else { (width - 8.0, width - 8.0) };
            let ready = !self.name.trim().is_empty() && !self.address.trim().is_empty();
            let mut publish = false;
            let mut fields = |ui: &mut egui::Ui| {
                panel::field(ui, &mut self.name, "名称，比如 OpenGame", name_width, false, !busy);
                let hint = if command { "命令，比如 npx -y @modelcontextprotocol/server-filesystem ~/Documents" } else { "地址，比如 http://localhost:3000/app?tab=1" };
                let field = panel::field(ui, &mut self.address, hint, address_width, false, !busy);
                field.lost_focus() && ui.input(|input| input.key_pressed(egui::Key::Enter))
            };
            if wide {
                line(ui, 40.0, |ui| {
                    let enter = fields(ui);
                    publish = (panel::device_action(ui, Icon::Check, "发布", ActionTone::Primary, !busy && ready).clicked() || enter) && ready;
                });
            } else {
                let enter = ui.vertical(|ui| fields(ui)).inner;
                ui.add_space(6.0);
                publish = (panel::device_action(ui, Icon::Check, "发布", ActionTone::Primary, !busy && ready).clicked() || enter) && ready;
            }
            if publish {
                let (name, value) = (self.name.trim(), self.address.trim());
                *send = Some(if command { json!({ "type": "publish", "name": name, "command": value }) } else { json!({ "type": "publish", "name": name, "url": value }) });
            }
            if command {
                ui.label(RichText::new("填在终端里启动它的那行命令。灵栖先试运行一次，确认它按 MCP 回答，再发布成一个地址：MCP 客户端直接填这个地址（远程 MCP），账号里的电脑也可以用 linxiq service mcp。每个连接会在这台电脑上以你的身份运行一份这条命令。").weak().size(12.0));
            } else {
                ui.label(RichText::new("可以填这台电脑（localhost、127.0.0.1）或局域网里的地址，带上路径和参数时，打开服务就落到那一页。应用如果把本机来的访问当成自己人（免登录、管理接口），经灵栖进来的访客也会被当成本机。").weak().size(12.0));
            }
        });
        ui.add_space(6.0);
    }

    fn card(&mut self, ui: &mut egui::Ui, card: &Card, organizations: &[Value], account: &Value, busy: bool, send: &mut Option<Value>) {
        let colors = Palette::get(ui);
        let id = card.id();
        let url = card.get("url").as_str().map(str::to_owned);
        let auto_url = card.get("openUrl").as_str();
        let state = card.get("status").as_str().unwrap_or("").to_owned();
        let openable = url.is_some() && !matches!(state.as_str(), "paused" | "disabled" | "offline");
        panel::card(ui, false, |ui| {
            ui.horizontal_top(|ui| {
                panel::tile(ui, Icon::Browser, state == "online");
                ui.vertical(|ui| {
                    ui.spacing_mut().item_spacing.y = 3.0;
                    ui.horizontal_wrapped(|ui| {
                        ui.label(RichText::new(card.get("name").as_str().unwrap_or("")).color(colors.ink).size(15.0).strong());
                        let (label, tone) = status(&state);
                        panel::chip(ui, label, tone);
                        if card.local.is_some() {
                            panel::chip(ui, "本机", Tone::Accent);
                        }
                    });
                    if auto_url.is_none() {
                        if let Some(url) = &url {
                            ui.label(RichText::new(host_of(url)).color(colors.accent).size(12.5)).on_hover_text(url);
                        }
                    }
                });
            });
            ui.add_space(6.0);
            let target = card.get("target").as_str().unwrap_or("");
            let entry = card.get("entry").as_str().unwrap_or("");
            let device = card.owned.as_ref().map_or("这台电脑", |owned| text(owned, "device"));
            if auto_url.is_some() {
                ui.label(RichText::new(format!("运行电脑 · {device}")).weak().size(12.0));
            } else if target.starts_with("stdio://") {
                // A stdio MCP server: its command is known only on the computer that publishes it.
                let command = card.local.as_ref().and_then(|local| local["command"].as_str());
                let line = command.map_or_else(|| format!("{device} → MCP 服务（stdio 命令）"), |command| format!("{device} → MCP 命令：{command}"));
                ui.label(RichText::new(line).weak().size(12.0));
            } else {
                ui.label(RichText::new(format!("{device} → {}{entry}", target.trim_start_matches("http://").trim_start_matches("https://"))).weak().size(12.0));
            }
            if let Some(owned) = &card.owned {
                let grants = owned["grants"].as_array().map_or(0, Vec::len);
                let shares = owned["shares"].as_array().map_or(0, Vec::len);
                let orgs = owned["organizations"].as_array().map_or(0, Vec::len);
                let mut who = if orgs > 0 { format!("{orgs} 个组织 · {grants} 位个人访问者") } else if grants > 0 { format!("{grants} 位访问者") } else { "仅自己能打开".to_owned() };
                if shares > 0 {
                    who.push_str(&format!(" · {shares} 个有效分享"));
                }
                ui.label(RichText::new(who).weak().size(12.0));
                // Who called it lately (services-window.js callsView): 最近调用 · 7 天内 128 次请求, then a line per caller.
                if let Some(summary) = owned["recentCalls"]["summary"].as_str() {
                    ui.label(RichText::new(summary).weak().size(12.0));
                    ui.indent("recent_calls", |ui| {
                        ui.spacing_mut().item_spacing.y = 2.0;
                        for caller in owned["recentCalls"]["callers"].as_array().into_iter().flatten().filter_map(Value::as_str) {
                            ui.label(RichText::new(caller).color(colors.muted).size(12.0));
                        }
                    });
                }
            }
            match (card.get("by")["kind"].as_str(), card.get("by")["name"].as_str()) {
                (Some("agent"), Some(name)) => { ui.label(RichText::new(format!("由 {name} 发布")).weak().size(12.0)); }
                (Some("cli"), _) => { ui.label(RichText::new("用命令行发布").weak().size(12.0)); }
                _ => {}
            }
            if state == "app-down" {
                if let Some(error) = card.get("error").as_str() {
                    ui.label(RichText::new(error).color(colors.warning).size(12.0));
                }
            }
            ui.add_space(4.0);
            divider(ui);
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing.x = 2.0;
                if let Some(url) = &url {
                    if action(ui, "打开", ActionTone::Primary, openable).clicked() {
                        *send = Some(json!({ "type": "open", "url": url }));
                    }
                    copy(ui, "复制地址", auto_url.unwrap_or(url), colors.muted);
                }
                if card.owned.is_some() {
                    let open = self.expanded.as_deref() == Some(id.as_str());
                    if action(ui, if open { "收起分享" } else { "分享" }, ActionTone::Secondary, true).clicked() {
                        self.expanded = if open { None } else { Some(id.clone()) };
                    }
                }
                let paused = card.get("paused") == true || state == "paused";
                let pause = match (&card.local, &card.owned) {
                    (Some(local), _) => Some(json!({ "type": "pause", "key": text(local, "key"), "paused": !paused })),
                    (None, Some(owned)) => Some(json!({ "type": "remote-pause", "id": text(owned, "id"), "paused": !paused })),
                    _ => None,
                };
                if let Some(message) = pause.filter(|_| state != "disabled") {
                    if action(ui, if paused { "恢复" } else { "暂停" }, ActionTone::Secondary, !busy).clicked() {
                        *send = Some(message);
                    }
                }
                if self.confirm.as_deref() == Some(id.as_str()) {
                    if action(ui, "确认移除", ActionTone::Destructive, !busy).clicked() {
                        *send = Some(match (&card.local, &card.owned) {
                            (Some(local), _) => json!({ "type": "remove", "key": text(local, "key") }),
                            (None, Some(owned)) => json!({ "type": "remote-remove", "id": text(owned, "id") }),
                            _ => Value::Null,
                        });
                        self.confirm = None;
                    }
                    if action(ui, "取消", ActionTone::Secondary, true).clicked() {
                        self.confirm = None;
                    }
                } else if action(ui, "移除", ActionTone::Destructive, !busy).clicked() {
                    self.confirm = Some(id.clone());
                }
            });
            if let (Some(owned), true) = (&card.owned, self.expanded.as_deref() == Some(id.as_str())) {
                divider(ui);
                self.sharing(ui, owned, organizations, account, busy, send);
            }
        });
    }

    /// One service's sharing: organizations and personal links, codes and visitors.
    fn sharing(&mut self, ui: &mut egui::Ui, service: &Value, organizations: &[Value], account: &Value, busy: bool, send: &mut Option<Value>) {
        let Some(id) = service["id"].as_str() else { return };
        // The account's own Mac or Windows computers share and revoke (the Server checks that too).
        let supported = account["canManage"] == true;
        let grants = service["organizations"].as_array().map(Vec::as_slice).unwrap_or_default();
        for grant in grants {
            line(ui, 28.0, |ui| {
                ui.label(format!("组织 · {}", grant["name"].as_str().unwrap_or("")));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if panel::link_action(ui, "撤销", ActionTone::Destructive, !busy && supported).clicked() {
                        *send = Some(json!({ "type": "revoke-organization", "serviceId": id, "organizationId": grant["id"] }));
                    }
                });
            });
        }
        for (section, field) in [("shares", "id"), ("grants", "userId")] {
            for personal in service[section].as_array().into_iter().flatten() {
                line(ui, 28.0, |ui| {
                    let label = if section == "grants" { personal["email"].as_str().unwrap_or("个人访问者") }
                        else if personal["kind"] == "link" { "有效分享链接" } else { "有效授权码" };
                    ui.label(label);
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if panel::link_action(ui, "撤销", ActionTone::Destructive, !busy && supported).clicked() {
                            *send = Some(json!({ "type": "revoke-personal", "serviceId": id, "section": section, "id": personal[field] }));
                        }
                    });
                });
            }
        }
        if !supported || service["disabled"] == true {
            return;
        }
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing.x = 2.0;
            for (kind, label) in [("link", "生成分享链接（1 人 · 7 天）"), ("code", "生成一次性授权码")] {
                if action(ui, label, ActionTone::Primary, !busy).clicked() {
                    *send = Some(json!({ "type": "issue-personal", "serviceId": id, "kind": kind }));
                }
            }
        });
        let choices: Vec<&Value> = organizations.iter().filter(|org| !grants.iter().any(|grant| grant["id"] == org["id"])).collect();
        if choices.is_empty() {
            return;
        }
        let selected = self.selected_organization.as_ref().filter(|(service_id, _)| service_id == id)
            .map(|(_, org_id)| org_id.clone()).unwrap_or_default();
        let label = choices.iter().find(|org| org["id"] == selected.as_str()).and_then(|org| org["name"].as_str()).unwrap_or("选择组织");
        ui.horizontal_wrapped(|ui| {
            let combo = egui::ComboBox::from_id_salt(("service_org", id)).selected_text(label).show_ui(ui, |ui| {
                for org in &choices {
                    let Some(org_id) = org["id"].as_str() else { continue };
                    if ui.selectable_label(selected == org_id, org["name"].as_str().unwrap_or("")).clicked() {
                        self.selected_organization = Some((id.to_string(), org_id.to_string()));
                    }
                }
            });
            named(&combo.response, "共享给组织");
            if !selected.is_empty() && panel::link_action(ui, "共享给组织成员", ActionTone::Primary, !busy).clicked() {
                *send = Some(json!({ "type": "share-organization", "serviceId": id, "organizationId": selected }));
            }
        });
    }

    /// A service someone shared with this account.
    fn shared_card(ui: &mut egui::Ui, service: &Value, send: &mut Option<Value>) {
        let colors = Palette::get(ui);
        let state = text(service, "status");
        let auto_url = service["openUrl"].as_str();
        panel::card(ui, false, |ui| {
            ui.horizontal_top(|ui| {
                panel::tile(ui, Icon::Browser, state == "online");
                ui.vertical(|ui| {
                    ui.spacing_mut().item_spacing.y = 3.0;
                    ui.horizontal_wrapped(|ui| {
                        ui.label(RichText::new(text(service, "name")).color(colors.ink).size(15.0).strong());
                        let (label, tone) = status(state);
                        panel::chip(ui, label, tone);
                    });
                    if auto_url.is_none() {
                        if let Some(url) = service["url"].as_str() {
                            ui.label(RichText::new(host_of(url)).color(colors.accent).size(12.5)).on_hover_text(url);
                        }
                    }
                });
            });
            ui.add_space(6.0);
            ui.label(RichText::new(format!("{} 分享 · {}", text(service, "owner"), text(service, "device"))).weak().size(12.0));
            if let Some(orgs) = service["organizations"].as_array().filter(|orgs| !orgs.is_empty()) {
                let names: Vec<&str> = orgs.iter().filter_map(|org| org["name"].as_str()).collect();
                ui.label(RichText::new(format!("经组织：{}", names.join("、"))).weak().size(12.0));
            }
            ui.add_space(4.0);
            divider(ui);
            if let Some(url) = service["url"].as_str() {
                let openable = !matches!(state, "paused" | "disabled" | "offline");
                ui.horizontal_wrapped(|ui| {
                    if action(ui, "打开", ActionTone::Primary, openable).clicked() {
                        *send = Some(json!({ "type": "open", "url": url }));
                    }
                    copy(ui, "复制地址", auto_url.unwrap_or(url), colors.muted);
                });
            }
        });
    }

    /// The tunnel: how it connects, and the choice of protocol.
    fn tunnel(&mut self, ui: &mut egui::Ui, tunnel: &Value, busy: bool, send: &mut Option<Value>) {
        ui.add_space(6.0);
        let current = tunnel["protocol"].as_str().unwrap_or("http2").to_string();
        let mut chosen = current.clone();
        line(ui, 34.0, |ui| {
            let connected = &tunnel["connected"];
            let state = if tunnel["running"] != true { "隧道：没有本机服务时不运行".to_string() }
                else if tunnel["connections"].as_u64().unwrap_or(0) > 0 {
                    format!("隧道：已连接 {} 条 · {} · {}", tunnel["connections"], connected["protocol"].as_str().unwrap_or("?"), connected["location"].as_str().unwrap_or("?"))
                } else { "隧道：正在连接…".to_string() };
            ui.label(RichText::new(state).weak().size(12.0));
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                let label = PROTOCOLS.iter().find(|(key, _)| *key == chosen).map_or(chosen.clone(), |(_, label)| label.to_string());
                ui.add_enabled_ui(!busy, |ui| {
                    let combo = egui::ComboBox::from_id_salt("service_protocol").selected_text(label).show_ui(ui, |ui| {
                        for (key, label) in PROTOCOLS { ui.selectable_value(&mut chosen, key.to_string(), label); }
                    });
                    named(&combo.response, "隧道协议");
                    combo.response.on_hover_text("HTTP/2 走 TCP，在国内网络上通常更稳；QUIC 走 UDP，常被限速、空闲时容易断开。改了立即重连，已打开的页面会断一下。");
                });
            });
        });
        if chosen != current {
            *send = Some(json!({ "type": "protocol", "protocol": chosen }));
        }
    }
}
