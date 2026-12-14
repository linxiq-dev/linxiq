//! 部署公钥 (ssh-window.js, ssh-deploy.js): put one of the account's computers' SSH public key on a server with the
//! server's user name and password, typed here once. The password goes to that computer over the end-to-end link and
//! is never kept. Afterwards that computer's own ssh, git, rsync and scp reach the server without a password, without
//! linxiq. A server that takes no password gets the key by hand: the page shows it to copy.
use crate::manage::{feedback, line};
use crate::panel_style::{self as panel, ActionTone, Icon, Palette, Tone};
use crate::stream::emit;
use egui::{Align, Layout, RichText};
use serde_json::{json, Value};

pub struct Ssh {
    state: Option<Value>,
    device: String,
    host: String,
    port: String,
    user: String,
    password: String,
    name: String,
    /// The Agent's request already copied into the fields (its id): a later state does not overwrite the person's edits.
    filled: Option<String>,
}

impl Default for Ssh {
    fn default() -> Self {
        Ssh { state: None, device: String::new(), host: String::new(), port: "22".into(), user: String::new(), password: String::new(), name: String::new(), filled: None }
    }
}

impl Ssh {
    pub fn line(&mut self, message: Value) {
        if message["type"] != "state" { return }
        let prefill = &message["prefill"];
        if let Some(id) = prefill["request"].as_str() {
            if self.filled.as_deref() != Some(id) {
                self.filled = Some(id.to_owned());
                self.device = prefill["device"].as_str().unwrap_or("").to_owned();
                self.host = prefill["host"].as_str().unwrap_or("").to_owned();
                self.port = prefill["port"].as_u64().map_or("22".into(), |port| port.to_string());
                self.user = prefill["user"].as_str().unwrap_or("").to_owned();
                self.name = prefill["name"].as_str().unwrap_or("").to_owned();
                self.password.clear();
            }
        }
        // The computer chosen first: this one.
        if self.device.is_empty() {
            if let Some(own) = message["computers"].as_array().and_then(|list| list.iter().find(|item| item["self"] == true)) {
                self.device = own["deviceId"].as_str().unwrap_or("").to_owned();
            }
        }
        self.state = Some(message);
    }

    /// Opened from a computer's row: that computer chosen.
    pub fn select(&mut self, device: &str) {
        self.device = device.to_owned();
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
        let computers = state["computers"].as_array().cloned().unwrap_or_default();
        let chosen = computers.iter().find(|item| item["deviceId"].as_str() == Some(self.device.as_str())).cloned();
        let chosen_name = chosen.as_ref().and_then(|item| item["name"].as_str()).unwrap_or("选择电脑").to_owned();
        ui.push_id("ssh_page", |ui| {
            feedback(ui, &state);
            ui.label(RichText::new("把一台电脑的 SSH 公钥加到服务器上：输一次服务器的用户名和密码，之后这台电脑用自己的 ssh、git、rsync 就能免密登录，不再经过灵栖。密码只送到那台电脑用一次，不保存。").weak().size(12.0));

            let prefill = &state["prefill"];
            if prefill["request"].is_string() {
                panel::card(ui, true, |ui| {
                    line(ui, 36.0, |ui| {
                        panel::tile(ui, Icon::Agent, true);
                        ui.vertical(|ui| {
                            ui.label(RichText::new(format!("{} 想把 {} 的公钥部署到 {}@{}", prefill["by"].as_str().unwrap_or("Agent"), prefill["deviceName"].as_str().unwrap_or(""),
                                prefill["user"].as_str().unwrap_or(""), prefill["host"].as_str().unwrap_or(""))).color(colors.ink).strong());
                            if let Some(reason) = prefill["reason"].as_str().filter(|reason| !reason.is_empty()) {
                                ui.label(RichText::new(format!("Agent 说的理由：{reason}")).weak().size(12.0));
                            }
                            ui.label(RichText::new("核对下面的地址和用户名，输入密码后部署；不想部署就不用理它。").weak().size(12.0));
                        });
                    });
                });
            }

            panel::section(ui, "部署");
            panel::card(ui, false, |ui| {
                line(ui, 40.0, |ui| {
                    egui::ComboBox::new("ssh_device", "要部署的电脑").selected_text(chosen_name.clone()).show_ui(ui, |ui| {
                        for item in &computers {
                            let id = item["deviceId"].as_str().unwrap_or("").to_owned();
                            let label = format!("{}{}", item["name"].as_str().unwrap_or(&id), if item["self"] == true { "（本机）" } else { "" });
                            ui.selectable_value(&mut self.device, id, label);
                        }
                    });
                });
                line(ui, 40.0, |ui| {
                    panel::field(ui, &mut self.host, "服务器地址，比如 203.0.113.10", 220.0, false, !busy);
                    panel::field(ui, &mut self.port, "端口", 60.0, false, !busy);
                    panel::field(ui, &mut self.user, "用户名，比如 root", 140.0, false, !busy);
                });
                line(ui, 40.0, |ui| {
                    panel::field(ui, &mut self.password, "服务器的密码（只用这一次）", 220.0, true, !busy);
                    panel::field(ui, &mut self.name, "名称（可选，之后 ssh 名称 就能连）", 220.0, false, !busy);
                });
                line(ui, 40.0, |ui| {
                    let port_ok = self.port.trim().parse::<u16>().is_ok_and(|port| port > 0);
                    let ready = !self.device.is_empty() && !self.host.trim().is_empty() && !self.user.trim().is_empty() && !self.password.is_empty() && port_ok;
                    if panel::device_action(ui, Icon::Connect, "部署公钥", ActionTone::Primary, ready && !busy).clicked() {
                        let password = std::mem::take(&mut self.password);
                        send = Some(json!({ "type": "deploy", "device": self.device, "host": self.host.trim(), "port": self.port.trim().parse::<u16>().unwrap_or(22),
                            "user": self.user.trim(), "password": password, "name": self.name.trim(), "request": self.filled }));
                    }
                    if panel::link_action(ui, "查看这台电脑的公钥", ActionTone::Secondary, !self.device.is_empty() && !busy).clicked() {
                        send = Some(json!({ "type": "publicKey", "device": self.device }));
                    }
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if panel::link_action(ui, "刷新", ActionTone::Secondary, !busy).clicked() { send = Some(json!({ "type": "refresh" })); }
                    });
                });
                ui.label(RichText::new("服务器要是 Linux 或 macOS。服务器不让用密码登录（云服务器常见）的话，点“查看这台电脑的公钥”，复制后自己加到服务器的 ~/.ssh/authorized_keys 里。").weak().size(12.0));
            });

            if let Some(key) = state["publicKey"]["publicKey"].as_str() {
                panel::section(ui, &format!("{} 的公钥", state["publicKey"]["name"].as_str().unwrap_or("")));
                panel::card(ui, false, |ui| {
                    ui.add(egui::Label::new(RichText::new(key).monospace().size(12.0).color(colors.ink)).wrap());
                    panel::copy_action(ui, "复制公钥", key, 13.0, colors.accent);
                });
            }

            let result = &state["result"];
            if result["device"].is_string() {
                panel::section(ui, "结果");
                panel::card(ui, false, |ui| {
                    line(ui, 30.0, |ui| {
                        panel::chip(ui, if result["added"] == true { "已加上" } else { "原来就有" }, Tone::Success);
                        ui.label(RichText::new(format!("{} → {}@{}", result["name"].as_str().unwrap_or(""), result["user"].as_str().unwrap_or(""), result["host"].as_str().unwrap_or(""))).color(colors.ink));
                    });
                    if let Some(fingerprint) = result["fingerprint"].as_str() {
                        ui.label(RichText::new(format!("服务器的主机指纹 {fingerprint}，已写进那台电脑的 known_hosts")).weak().size(12.0));
                    }
                    if let Some(name) = result["config"].as_str() {
                        ui.label(RichText::new(format!("在那台电脑上 ssh {name} 就能连")).weak().size(12.0));
                    }
                    let tried = if result["verified"] == true { "已用钥匙试连成功".to_owned() } else { result["note"].as_str().unwrap_or("没有试连").to_owned() };
                    ui.label(RichText::new(tried).weak().size(12.0));
                    if result["made"] == true {
                        ui.label(RichText::new("那台电脑原来没有 SSH 钥匙，这次生成了一把（~/.ssh/id_ed25519）。").weak().size(12.0));
                    }
                });
            }
        });
        if let Some(message) = send {
            emit(json!({ "type": "panel-action", "tab": "ssh", "data": message }));
        }
    }
}
