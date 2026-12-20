//! 添加电脑 (add-window.js): another computer into the account, by what the person wants of it: to connect to it, or only
//! that the AIs on it use the person's computers. One with a desktop takes the installer; one without, a command with a
//! code in it that is good for ten minutes and one computer.
use crate::manage::{divider, feedback, line};
use crate::panel_style::{self as panel, ActionTone, Icon, Palette, Tone};
use crate::stream::emit;
use egui::{Align, Layout, RichText};
use serde_json::{json, Value};

#[derive(Clone, Copy, Default, Eq, PartialEq)]
enum System { #[default] Linux, Windows, Mac }

#[derive(Default)]
pub struct Add {
    state: Option<Value>,
    /// Only the AIs on it: it does not come into the list of computers.
    agents: bool,
    /// The AIs on it may operate the others, too.
    control: bool,
    system: System,
    /// What the command on the page was asked for; none: not asked yet.
    asked: Option<(bool, bool)>,
}

impl Add {
    pub fn line(&mut self, message: Value) { if message["type"] == "state" { self.state = Some(message) } }

    #[cfg(test)]
    pub fn preview(&mut self, agents: bool, windows: bool) { self.agents = agents; if windows { self.system = System::Windows } self.asked = Some(self.wanted()) }

    fn wanted(&self) -> (bool, bool) { (!self.agents, self.agents || self.control) }

    /// Asks for a fresh code only after the person chooses to add a computer (never on opening the page).
    fn request(&mut self) {
        self.asked = Some(self.wanted());
        let (reach, control) = self.wanted();
        emit(json!({ "type": "panel-action", "tab": "add", "data": { "type": "make", "reach": reach, "control": control } }));
    }

    /// Returns the computer whose terminal the person wants, once it has come.
    pub fn draw(&mut self, ui: &mut egui::Ui) -> Option<String> {
        let Some(state) = self.state.clone() else {
            ui.add_space(12.0);
            ui.spinner();
            return None;
        };
        let colors = Palette::get(ui);
        let mut opened = None;
        ui.push_id("add_page", |ui| {
            feedback(ui, &json!({ "error": state["error"] }));
            panel::section(ui, "你想做什么");
            panel::card(ui, false, |ui| {
                for (agents, title, note) in [(false, "我想连这台电脑", "它会出现在设备列表里"), (true, "只让它上面的 AI 用我的电脑", "不进设备列表，适合临时的云端电脑")] {
                    if agents { divider(ui) }
                    line(ui, 44.0, |ui| {
                        if ui.radio(self.agents == agents, RichText::new(title).color(colors.ink).size(14.0)).clicked() { self.agents = agents }
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| { ui.add(egui::Label::new(RichText::new(note).weak().size(12.0)).truncate()); });
                    });
                }
            });
            ui.add_space(12.0);
            panel::section(ui, "那台电脑的系统");
            ui.horizontal(|ui| {
                for (system, name) in [(System::Linux, "Linux（服务器、WSL）"), (System::Windows, "Windows"), (System::Mac, "Mac")] {
                    if ui.selectable_label(self.system == system, RichText::new(name).size(14.0)).clicked() { self.system = system }
                }
            });
            ui.add_space(12.0);
            match (self.system, self.agents) {
                (System::Linux, _) => opened = self.linux(ui, &state, colors),
                (system, true) => {
                    panel::section(ui, "在那台电脑上运行");
                    let (key, place) = if system == System::Windows { ("agentWindows", "在 PowerShell 里粘贴运行。") } else { ("agentMac", "在“终端”里粘贴运行。") };
                    command(ui, state["commands"][key].as_str().unwrap_or(""), colors);
                    ui.add_space(6.0);
                    ui.add(egui::Label::new(RichText::new(format!("{place}装好后重启那台电脑上的 AI，它第一次用灵栖时会给你一个链接，你点“允许”就行。")).weak().size(12.0)).wrap());
                }
                _ => {
                    panel::section(ui, "装桌面版");
                    let site = state["site"].as_str().unwrap_or("");
                    panel::card(ui, false, |ui| {
                        line(ui, 40.0, |ui| {
                            ui.label(RichText::new("1. 在那台电脑上打开").color(colors.ink));
                            ui.label(RichText::new(site).monospace().color(colors.ink).size(13.0));
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| { panel::copy_action(ui, "复制", site, 13.0, colors.accent); });
                        });
                        divider(ui);
                        line(ui, 40.0, |ui| { ui.label(RichText::new("2. 下载灵栖，装好打开").color(colors.ink)); });
                        divider(ui);
                        line(ui, 40.0, |ui| { ui.label(RichText::new("3. 用你现在这个账号登录，它就出现在设备列表里").color(colors.ink)); });
                    });
                }
            }
        });
        opened
    }

    fn linux(&mut self, ui: &mut egui::Ui, state: &Value, colors: Palette) -> Option<String> {
        if !self.agents {
            ui.checkbox(&mut self.control, "它上面的 AI 也能操作我的其他电脑");
            ui.label(RichText::new("不勾的话，它上面的 AI 只能在 AI 公司里干活，碰不到你的其他电脑、账号记事本和保险箱。以后在网页的「权限」里能改。").weak().size(12.0));
            ui.add_space(12.0);
        }
        let mut opened = None;
        if let Some(name) = state["joined"]["name"].as_str() {
            panel::card(ui, false, |ui| {
                line(ui, 44.0, |ui| {
                    panel::chip(ui, "已加入", Tone::Success);
                    ui.add(egui::Label::new(RichText::new(name).color(colors.ink).strong()).truncate());
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if panel::device_action(ui, Icon::Terminal, "打开终端", ActionTone::Primary, true).clicked() { opened = state["joined"]["deviceId"].as_str().map(str::to_owned) }
                        if panel::link_action(ui, "再加一台", ActionTone::Secondary, true).clicked() { self.request() }
                    });
                });
            });
            if self.asked == Some(self.wanted()) { return opened }
        }
        let coded = state["coded"] != false;
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |at| at.as_millis() as u64);
        let left = state["made"]["expiresAt"].as_u64().unwrap_or(0).saturating_sub(now) / 1000;
        // A code is requested only when the person asks for one. Opening the page, or merely changing a choice, sends
        // no request and no confirmation email.
        if coded && self.asked != Some(self.wanted()) {
            panel::card(ui, false, |ui| {
                ui.add(egui::Label::new(RichText::new("确认上面的选择后生成一次性命令。灵栖会先发一封邮件给你确认。").weak().size(12.0)).wrap());
                ui.add_space(8.0);
                if panel::device_action(ui, Icon::Terminal, "生成加入命令", ActionTone::Primary, true).clicked() { self.request(); }
            });
            return opened;
        }
        panel::section(ui, "在那台电脑上运行");
        let made = state["made"]["command"].as_str();
        if state["busy"] == true || coded && made.is_none() && !state["error"].is_string() { ui.spinner(); return opened }
        if let Some(text) = if coded { made } else { state["commands"]["linux"].as_str() } {
            if coded && left == 0 {
                panel::card(ui, false, |ui| line(ui, 44.0, |ui| { ui.label(RichText::new("这条命令过期了").weak()); }));
            } else { command(ui, text, colors) }
        }
        ui.add_space(6.0);
        ui.horizontal(|ui| {
            let words = if !coded { "在那台电脑的终端里粘贴运行。它会显示确认码，到 设置 → 设备与客户端 → 批准设备加入 里输入。".to_owned() }
                else if left > 0 { format!("在那台电脑的终端里粘贴运行，装好就自动加入，不用再确认。只能用一次，还剩 {}:{:02}。", left / 60, left % 60) } else { String::new() };
            if coded {
                ui.with_layout(Layout::right_to_left(Align::TOP), |ui| {
                    if panel::link_action(ui, "换一条", ActionTone::Secondary, true).clicked() { self.request() }
                    ui.with_layout(Layout::left_to_right(Align::TOP), |ui| { ui.add(egui::Label::new(RichText::new(words).weak().size(12.0)).wrap()); });
                });
            } else { ui.add(egui::Label::new(RichText::new(words).weak().size(12.0)).wrap()); }
        });
        if left > 0 { ui.ctx().request_repaint_after(std::time::Duration::from_secs(1)) }
        opened
    }
}

/// A command to copy, whole, over as many lines as it takes.
fn command(ui: &mut egui::Ui, text: &str, colors: Palette) {
    panel::card(ui, false, |ui| {
        ui.add_space(4.0);
        ui.add(egui::Label::new(RichText::new(text).monospace().size(13.0).color(colors.ink)).wrap());
        ui.add_space(2.0);
        panel::copy_action(ui, "复制命令", text, 13.0, colors.accent);
    });
}
