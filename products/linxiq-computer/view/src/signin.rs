//! Device pairing and sign-out inside the device panel. Account authentication takes place in the browser.
use crate::stream::emit;
use serde_json::{json, Value};

pub struct SignIn {
    ready: bool,
    signed_in: bool,
    account: String,
    server: String,
    default_server: String,
    server_editable: bool,
    name: String,
    joining: bool,
    code: Option<String>,
    busy: bool,
    error: Option<String>,
    notice: Option<String>,
}

impl SignIn {
    pub fn new() -> Self {
        Self {
            ready: false,
            signed_in: false,
            account: String::new(),
            server: String::new(),
            default_server: String::new(),
            server_editable: true,
            name: String::new(),
            joining: false,
            code: None,
            busy: false,
            error: None,
            notice: None,
        }
    }

    pub fn line(&mut self, m: Value) {
        match m["type"].as_str() {
            Some("init") => {
                self.ready = true;
                self.signed_in = m["signedIn"] == true;
                self.account = m["account"].as_str().unwrap_or_default().to_string();
                self.server = m["server"].as_str().unwrap_or_default().to_string();
                self.default_server = self.server.clone();
                self.server_editable = m["serverEditable"] != false;
                self.name = m["name"].as_str().unwrap_or_default().to_string();
                self.busy = m["busy"] == true;
                self.joining = m["joining"] == true;
                self.code = m["code"].as_str().map(str::to_string);
                self.error = None;
                self.notice = None;
            }
            Some("joining") => {
                self.busy = true;
                self.joining = true;
                self.code = m["code"].as_str().map(str::to_string);
            }
            Some("error" | "done") => {
                self.busy = false;
                self.joining = false;
                self.code = None;
                self.error = m["message"].as_str().map(str::to_string);
                self.notice = m["text"].as_str().map(str::to_string);
            }
            _ => {}
        }
    }

    fn submit(&mut self) {
        self.busy = true;
        self.error = None;
        self.notice = None;
        if self.signed_in {
            send(json!({ "type": "logout" }));
        } else {
            self.joining = true;
            let mut message = json!({ "type": "login-browser", "name": self.name.trim() });
            if self.server_editable && self.server.trim() != self.default_server {
                message["server"] = json!(self.server.trim());
            }
            send(message);
        }
    }

    pub fn draw(&mut self, ui: &mut egui::Ui) {
        let mut submit = false;
        ui.push_id("account_form", |ui| {
            if !self.ready {
                ui.vertical_centered(|ui| ui.spinner());
                return;
            }
            let width = ui.available_width().min(392.0);
            ui.add_space(4.0);
            if self.signed_in {
                ui.label(egui::RichText::new("这台电脑已登录").weak());
                ui.add_space(18.0);
                ui.label(egui::RichText::new(&self.account).size(16.0));
                ui.label(egui::RichText::new(&self.server).weak().small());
                ui.add_space(18.0);
                ui.label(egui::RichText::new("退出后这台电脑会从账号里移除，其他电脑和 Agent 将不能再访问它。").weak());
            } else {
                ui.label(egui::RichText::new("把这台电脑加入灵栖账号").weak());
                ui.add_space(10.0);
                ui.label("请在浏览器中登录或注册账号，核对配对码并选择权限，再按邮件提示确认。邮件确认前，这台电脑不会加入账号。");
            }
            ui.add_space(14.0);
            if let Some(error) = &self.error {
                ui.colored_label(egui::Color32::from_rgb(220, 70, 60), error);
                ui.add_space(6.0);
            } else if let Some(notice) = &self.notice {
                ui.colored_label(egui::Color32::from_rgb(52, 160, 80), notice);
                ui.add_space(6.0);
            }
            if self.joining {
                if let Some(code) = &self.code {
                    ui.label(egui::RichText::new(format!("配对码：{code}")).monospace().size(18.0));
                    ui.label("正在等待网页授权和邮件确认…");
                } else {
                    ui.label("正在创建配对请求…");
                }
                if ui.link("取消配对").clicked() {
                    send(json!({ "type": "cancel-join" }));
                }
            } else {
                let label = if self.busy {
                    "请稍候…"
                } else if self.signed_in {
                    "退出登录"
                } else {
                    "在浏览器中授权登录"
                };
                let button = egui::Button::new(egui::RichText::new(label).size(15.0))
                    .min_size(egui::vec2(width, 36.0));
                let button = if self.signed_in {
                    button
                } else {
                    button.fill(egui::Color32::from_rgb(38, 110, 235))
                };
                submit = ui.add_enabled(!self.busy, button).clicked();
            }
            if !self.signed_in {
                ui.add_space(10.0);
                egui::CollapsingHeader::new(egui::RichText::new("更多设置").weak())
                    .id_salt("more")
                    .show(ui, |ui| {
                        let field = |ui: &mut egui::Ui, text: &mut String, hint, enabled| {
                            ui.add_enabled(
                                enabled,
                                egui::TextEdit::singleline(text)
                                    .hint_text(hint)
                                    .desired_width(width)
                                    .margin(egui::Margin::symmetric(8, 7)),
                            );
                        };
                        ui.label(egui::RichText::new("Remote 服务器").weak().small());
                        field(ui, &mut self.server, "https://…", !self.busy && self.server_editable);
                        ui.label(egui::RichText::new("这台电脑在账号里的名称").weak().small());
                        field(ui, &mut self.name, "设备名称", !self.busy);
                    });
            }
        });
        if submit {
            self.submit();
        }
    }
}

fn send(message: Value) {
    emit(json!({ "type": "panel-action", "tab": "account", "data": message }));
}
