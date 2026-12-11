//! Account forms inside the device panel. Authentication stays in the owner runtime.
use crate::stream::emit;
use serde_json::{json, Value};
use std::time::{Duration, Instant};

#[derive(Clone, Copy, PartialEq)]
enum Page {
    Login,
    Signup,
    Reset,
    Account,
}

pub struct SignIn {
    ready: bool,
    page: Page,
    account: String,
    email: String,
    password: String,
    password2: String,
    code: String,
    invite: String,
    server: String,
    default_server: String,
    name: String,
    open_signup: bool,
    reset_enabled: bool,
    browser_login: bool,
    /// Remote commands and files on this computer, chosen once at login (ticked by default).
    remote: bool,
    /// Register this computer's approval key at a password login (Touch ID, Windows Hello): ticked by default where
    /// the computer has one (the runtime says protectAvailable).
    protect: bool,
    protect_available: bool,
    joining: bool,
    busy: bool,
    error: Option<String>,
    notice: Option<String>,
    resend_at: Option<Instant>,
}

impl SignIn {
    pub fn new() -> Self {
        SignIn {
            ready: false,
            page: Page::Login,
            account: String::new(),
            email: String::new(),
            password: String::new(),
            password2: String::new(),
            code: String::new(),
            invite: String::new(),
            server: String::new(),
            default_server: String::new(),
            name: String::new(),
            open_signup: false,
            reset_enabled: false,
            browser_login: false,
            remote: true,
            protect: true,
            protect_available: false,
            joining: false,
            busy: false,
            error: None,
            notice: None,
            resend_at: None,
        }
    }

    pub fn line(&mut self, m: Value) {
        match m["type"].as_str() {
            Some("init") => {
                self.ready = true;
                self.busy = m["busy"] == true;
                self.password.clear();
                self.password2.clear();
                self.code.clear();
                self.invite.clear();
                self.page = Page::Login;
                self.server = m["server"].as_str().unwrap_or_default().to_string();
                self.default_server = self.server.clone();
                self.name = m["name"].as_str().unwrap_or_default().to_string();
                self.open_signup = m["methods"]["signup"].as_str() == Some("email-code+password");
                self.reset_enabled = m["methods"]["passwordReset"].as_bool() == Some(true);
                self.browser_login = m["methods"]["approvals"] == true;
                self.protect_available = m["protectAvailable"] == true;
                if m["signedIn"].as_bool() == Some(true) {
                    self.page = Page::Account;
                    self.account = m["account"].as_str().unwrap_or_default().to_string()
                } else if m["page"].as_str() == Some("signup") {
                    self.page = Page::Signup
                } else if m["page"].as_str() == Some("reset") && self.reset_enabled {
                    self.page = Page::Reset
                }
            }
            Some("sent") => {
                self.busy = false;
                self.error = None;
                self.notice = Some("验证码已发送，请查收邮件".into());
                self.resend_at = Some(
                    Instant::now()
                        + Duration::from_secs(m["resendAfterSeconds"].as_u64().unwrap_or(60)),
                )
            }
            Some("joining") => {
                self.joining = true;
                self.notice = m["text"].as_str().map(str::to_string);
            }
            Some("error") => {
                self.busy = false;
                self.joining = false;
                self.notice = None;
                self.error = m["message"].as_str().map(str::to_string)
            }
            Some("done") => {
                self.busy = false;
                self.joining = false;
                self.error = None;
                self.notice = m["text"].as_str().map(str::to_string)
            }
            _ => {}
        }
    }

    fn go(&mut self, page: Page) {
        self.page = page;
        self.error = None;
        self.notice = None;
        self.password.clear();
        self.password2.clear();
        self.code.clear()
    }

    /// The optional server and device name, sent only when changed from what the runtime proposed.
    fn extra(&self, mut message: Value) -> Value {
        if self.server.trim() != self.default_server {
            message["server"] = json!(self.server.trim())
        }
        if !self.name.trim().is_empty() {
            message["name"] = json!(self.name.trim())
        }
        message["remote"] = json!(self.remote);
        message["protect"] = json!(self.protect && self.protect_available);
        message
    }

    fn submit(&mut self) {
        let email = self.email.trim().to_string();
        let check = |ok: bool, text: &str, this: &mut Self| {
            if !ok {
                this.error = Some(text.into())
            }
            ok
        };
        let message = match self.page {
            Page::Login => {
                if !check(
                    !email.is_empty() && !self.password.is_empty(),
                    "请输入邮箱和密码",
                    self,
                ) {
                    return;
                }
                json!({ "type": "login", "account": email, "password": self.password })
            }
            Page::Signup | Page::Reset => {
                let code_ok = if self.page == Page::Signup && !self.open_signup {
                    !self.invite.trim().is_empty()
                } else {
                    self.code.trim().len() == 6
                };
                if !check(email.contains('@'), "请输入有效的邮箱", self)
                    || !check(
                        code_ok,
                        if self.open_signup || self.page == Page::Reset {
                            "请输入 6 位验证码"
                        } else {
                            "请输入邀请码"
                        },
                        self,
                    )
                    || !check(self.password.chars().count() >= 12, "密码至少 12 位", self)
                    || !check(
                        self.password == self.password2,
                        "两次输入的密码不一致",
                        self,
                    )
                {
                    return;
                }
                match self.page {
                    Page::Signup if self.open_signup => {
                        json!({ "type": "signup", "email": email, "code": self.code.trim(), "password": self.password })
                    }
                    Page::Signup => {
                        json!({ "type": "signup", "email": email, "invite": self.invite.trim().to_uppercase(), "password": self.password })
                    }
                    _ => {
                        json!({ "type": "reset", "email": email, "code": self.code.trim(), "password": self.password })
                    }
                }
            }
            Page::Account => json!({ "type": "logout" }),
        };
        self.busy = true;
        self.error = None;
        self.notice = None;
        send(if self.page == Page::Account {
            message
        } else {
            self.extra(message)
        });
    }

    fn send_code(&mut self) {
        let email = self.email.trim().to_string();
        if !email.contains('@') {
            self.error = Some("请先输入有效的邮箱".into());
            return;
        }
        self.busy = true;
        self.error = None;
        let purpose = if self.page == Page::Signup {
            "signup"
        } else {
            "reset"
        };
        let mut message = json!({ "type": "code", "purpose": purpose, "email": email });
        if self.server.trim() != self.default_server {
            message["server"] = json!(self.server.trim())
        }
        send(message);
    }

    pub fn draw(&mut self, ui: &mut egui::Ui) {
        let mut action: Option<&'static str> = None;
        let mut go: Option<Page> = None;
        let wait = self
            .resend_at
            .map(|at| at.saturating_duration_since(Instant::now()).as_secs())
            .filter(|s| *s > 0);
        if wait.is_some() {
            ui.ctx().request_repaint_after(Duration::from_millis(500));
        }
        let state = &mut *self;
        ui.push_id("account_form", |ui| {
            let width = ui.available_width().min(392.0);
            let field = |ui: &mut egui::Ui, text: &mut String, hint: &str, password: bool| {
                ui.add_enabled(
                    !state.busy,
                    egui::TextEdit::singleline(text)
                        .hint_text(hint)
                        .password(password)
                        .desired_width(width)
                        .margin(egui::Margin::symmetric(8, 7)),
                )
            };
            ui.vertical(|ui| {
                ui.add_space(4.0);
                let subtitle = match state.page {
                    Page::Login => "登录你的 linxiq 账号",
                    Page::Signup => "注册 linxiq 账号",
                    Page::Reset => "重设密码",
                    Page::Account => "这台电脑已登录",
                };
                ui.label(egui::RichText::new(subtitle).weak());
            });
            ui.add_space(18.0);
            if !state.ready {
                ui.vertical_centered(|ui| ui.spinner());
                return;
            }
            match state.page {
                Page::Account => {
                    ui.vertical(|ui| {
                        ui.label(egui::RichText::new(&state.account).size(16.0));
                        ui.label(egui::RichText::new(&state.server).weak().small());
                    });
                    ui.add_space(18.0);
                    ui.label(
                        egui::RichText::new(
                            "退出后这台电脑会从账号里移除，其他电脑和 Agent 将不能再访问它。",
                        )
                        .weak(),
                    );
                }
                page => {
                    field(ui, &mut state.email, "邮箱", false);
                    ui.add_space(8.0);
                    if page != Page::Login {
                        if page == Page::Signup && !state.open_signup {
                            field(ui, &mut state.invite, "邀请码", false);
                        } else {
                            ui.horizontal(|ui| {
                                let button = 104.0;
                                ui.add_enabled(
                                    !state.busy,
                                    egui::TextEdit::singleline(&mut state.code)
                                        .hint_text("6 位验证码")
                                        .desired_width(width - button - 8.0)
                                        .margin(egui::Margin::symmetric(8, 7)),
                                );
                                let label = wait
                                    .map(|s| format!("{s} 秒后重发"))
                                    .unwrap_or_else(|| "发送验证码".into());
                                if ui
                                    .add_enabled(
                                        !state.busy && wait.is_none(),
                                        egui::Button::new(label).min_size(egui::vec2(button, 30.0)),
                                    )
                                    .clicked()
                                {
                                    action = Some("code")
                                }
                            });
                        }
                        ui.add_space(8.0);
                    }
                    field(
                        ui,
                        &mut state.password,
                        if page == Page::Login {
                            "密码"
                        } else {
                            "设置密码（至少 12 位）"
                        },
                        true,
                    );
                    if page != Page::Login {
                        ui.add_space(8.0);
                        field(ui, &mut state.password2, "再次输入密码", true);
                    }
                }
            }
            if state.page != Page::Account {
                ui.add_space(10.0);
                ui.checkbox(&mut state.remote, "允许远程命令和文件访问");
                ui.label(
                    egui::RichText::new("你的其他设备和 Agent 能用这台电脑的终端和文件，之后可在设置里改")
                        .weak()
                        .small(),
                );
                if state.protect_available && state.page == Page::Login {
                    ui.add_space(6.0);
                    let label = if cfg!(target_os = "macos") { "用触控 ID 保护账号（这台电脑登记为确认设备）" } else { "用 Windows Hello 保护账号（这台电脑登记为确认设备）" };
                    ui.checkbox(&mut state.protect, label);
                    ui.label(
                        egui::RichText::new("分享、邀请、放宽安全策略这些要你本人确认的操作，会在这里弹确认；登录后马上弹一次完成登记")
                            .weak()
                            .small(),
                    );
                }
            }
            ui.add_space(14.0);
            if let Some(error) = &state.error {
                ui.colored_label(egui::Color32::from_rgb(220, 70, 60), error);
                ui.add_space(6.0);
            } else if let Some(notice) = &state.notice {
                ui.colored_label(egui::Color32::from_rgb(52, 160, 80), notice);
                ui.add_space(6.0);
            }
            let label = match state.page {
                Page::Login => "登录",
                Page::Signup => "注册并登录",
                Page::Reset => "重设密码并登录",
                Page::Account => "退出登录",
            };
            let button = egui::Button::new(
                egui::RichText::new(if state.busy { "请稍候…" } else { label }).size(15.0),
            )
            .min_size(egui::vec2(width, 36.0));
            let button = if state.page == Page::Account {
                button
            } else {
                button.fill(egui::Color32::from_rgb(38, 110, 235))
            };
            if ui.add_enabled(!state.busy, button).clicked() {
                action = Some("submit")
            }
            if state.page == Page::Login && state.browser_login {
                if state.joining {
                    if ui.link("取消授权登录").clicked() { action = Some("cancel-join"); }
                } else if ui.add_enabled(!state.busy, egui::Button::new("通过网页授权登录")).clicked() {
                    action = Some("login-browser");
                }
            }
            if state.page != Page::Account
                && ui.input(|i| i.key_pressed(egui::Key::Enter))
                && !state.busy
            {
                action = Some("submit")
            }
            ui.add_space(12.0);
            match state.page {
                Page::Login => {
                    ui.horizontal(|ui| {
                        if ui.link("注册账号").clicked() {
                            go = Some(Page::Signup)
                        }
                        if state.reset_enabled {
                            ui.with_layout(
                                egui::Layout::right_to_left(egui::Align::Center),
                                |ui| {
                                    if ui.link("忘记密码？").clicked() {
                                        go = Some(Page::Reset)
                                    }
                                },
                            );
                        }
                    });
                }
                Page::Signup | Page::Reset => {
                    if ui.link("已有账号，返回登录").clicked() {
                        go = Some(Page::Login)
                    }
                }
                Page::Account => {}
            }
            if state.page != Page::Account {
                ui.add_space(10.0);
                egui::CollapsingHeader::new(egui::RichText::new("更多设置").weak())
                    .id_salt("more")
                    .show(ui, |ui| {
                        ui.label(egui::RichText::new("Remote 服务器").weak().small());
                        field(ui, &mut state.server, "https://…", false);
                        ui.label(egui::RichText::new("这台电脑在账号里的名称").weak().small());
                        field(ui, &mut state.name, "设备名称", false);
                    });
            }
        });
        if let Some(page) = go {
            self.go(page)
        }
        match action {
            Some("submit") => self.submit(),
            Some("code") => self.send_code(),
            Some("login-browser") => {
                self.busy = true;
                self.joining = true;
                self.password.clear();
                self.error = None;
                send(self.extra(json!({ "type": "login-browser" })));
            }
            Some("cancel-join") => send(json!({ "type": "cancel-join" })),
            _ => {}
        }
    }
}

fn send(message: Value) {
    emit(json!({ "type": "panel-action", "tab": "account", "data": message }));
}
