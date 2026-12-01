//! The account window (`linxiq-view signin`): sign in, sign up, reset a forgotten password, or see
//! the signed-in account and sign out. It only collects what the person types; the runtime
//! (account-window.js) talks to the Remote server and signs this computer in.
//!
//!   stdin   { "type": "init", "signedIn", "account"?, "server", "name", "methods": { "signup", "passwordReset" }, "page"?: "signup" | "reset" }
//!           { "type": "sent", "resendAfterSeconds" }   { "type": "error", "message" }   { "type": "done", "text" }
//!           { "type": "focus" }
//!   stdout  { "type": "login", "account", "password", "server"?, "name"? }
//!           { "type": "code", "purpose": "signup" | "reset", "email", "server"? }
//!           { "type": "signup", "email", "password", "code" | "invite", "server"?, "name"? }
//!           { "type": "reset", "email", "code", "password", "server"?, "name"? }
//!           { "type": "logout" }
use crate::gfx::{self, Draw, Gfx};
use crate::stream::emit;
use crate::{window, winit, Event};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use winit::application::ApplicationHandler;
use winit::dpi::LogicalSize;
use winit::event::WindowEvent;
use winit::event_loop::{ActiveEventLoop, EventLoopProxy};
use winit::window::WindowId;

#[derive(Clone, Copy, PartialEq)]
enum Page { Login, Signup, Reset, Account }

struct Blank;
impl Draw for Blank {}

pub struct SignIn {
    gfx: Option<Gfx>,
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
    more: bool,
    open_signup: bool,
    reset_enabled: bool,
    busy: bool,
    error: Option<String>,
    notice: Option<String>,
    resend_at: Option<Instant>,
    close_at: Option<Instant>,
    height: f32,
    /// The title last set (set only on a change).
    title: &'static str,
}

impl SignIn {
    pub fn new(proxy: EventLoopProxy<Event>) -> Self {
        crate::read_stdin(proxy.clone());
        // A second a tick: the code countdown and closing after success.
        std::thread::spawn(move || loop { std::thread::sleep(Duration::from_millis(500)); if proxy.send_event(Event::Tick).is_err() { return } });
        SignIn { gfx: None, ready: false, page: Page::Login, account: String::new(), email: String::new(), password: String::new(), password2: String::new(),
            code: String::new(), invite: String::new(), server: String::new(), default_server: String::new(), name: String::new(), more: false,
            open_signup: false, reset_enabled: false, busy: false, error: None, notice: None, resend_at: None, close_at: None, height: 0.0, title: "" }
    }

    fn line(&mut self, m: Value) {
        match m["type"].as_str() {
            Some("init") => {
                self.ready = true;
                self.server = m["server"].as_str().unwrap_or_default().to_string();
                self.default_server = self.server.clone();
                self.name = m["name"].as_str().unwrap_or_default().to_string();
                self.open_signup = m["methods"]["signup"].as_str() == Some("email-code+password");
                self.reset_enabled = m["methods"]["passwordReset"].as_bool() == Some(true);
                if m["signedIn"].as_bool() == Some(true) { self.page = Page::Account; self.account = m["account"].as_str().unwrap_or_default().to_string() }
                else if m["page"].as_str() == Some("signup") { self.page = Page::Signup }
                else if m["page"].as_str() == Some("reset") && self.reset_enabled { self.page = Page::Reset }
            }
            Some("sent") => { self.busy = false; self.error = None; self.notice = Some("验证码已发送，请查收邮件".into()); self.resend_at = Some(Instant::now() + Duration::from_secs(m["resendAfterSeconds"].as_u64().unwrap_or(60))) }
            Some("error") => { self.busy = false; self.notice = None; self.error = m["message"].as_str().map(str::to_string) }
            Some("done") => { self.busy = false; self.error = None; self.notice = m["text"].as_str().map(str::to_string); self.close_at = Some(Instant::now() + Duration::from_millis(1200)) }
            Some("focus") => if let Some(gfx) = &self.gfx { gfx.window.focus_window() },
            _ => {}
        }
        self.redraw();
    }

    fn redraw(&self) { if let Some(gfx) = &self.gfx { gfx.window.request_redraw() } }

    fn go(&mut self, page: Page) { self.page = page; self.error = None; self.notice = None; self.password.clear(); self.password2.clear(); self.code.clear() }

    /// The optional server and device name, sent only when changed from what the runtime proposed.
    fn extra(&self, mut message: Value) -> Value {
        if self.server.trim() != self.default_server { message["server"] = json!(self.server.trim()) }
        if !self.name.trim().is_empty() { message["name"] = json!(self.name.trim()) }
        message
    }

    fn submit(&mut self) {
        let email = self.email.trim().to_string();
        let check = |ok: bool, text: &str, this: &mut Self| { if !ok { this.error = Some(text.into()) } ok };
        let message = match self.page {
            Page::Login => {
                if !check(!email.is_empty() && !self.password.is_empty(), "请输入邮箱和密码", self) { return }
                json!({ "type": "login", "account": email, "password": self.password })
            }
            Page::Signup | Page::Reset => {
                let code_ok = if self.page == Page::Signup && !self.open_signup { !self.invite.trim().is_empty() } else { self.code.trim().len() == 6 };
                if !check(email.contains('@'), "请输入有效的邮箱", self) || !check(code_ok, if self.open_signup || self.page == Page::Reset { "请输入 6 位验证码" } else { "请输入邀请码" }, self)
                    || !check(self.password.chars().count() >= 12, "密码至少 12 位", self) || !check(self.password == self.password2, "两次输入的密码不一致", self) { return }
                match self.page {
                    Page::Signup if self.open_signup => json!({ "type": "signup", "email": email, "code": self.code.trim(), "password": self.password }),
                    Page::Signup => json!({ "type": "signup", "email": email, "invite": self.invite.trim().to_uppercase(), "password": self.password }),
                    _ => json!({ "type": "reset", "email": email, "code": self.code.trim(), "password": self.password }),
                }
            }
            Page::Account => json!({ "type": "logout" }),
        };
        self.busy = true; self.error = None; self.notice = None;
        emit(if self.page == Page::Account { message } else { self.extra(message) });
    }

    fn send_code(&mut self) {
        let email = self.email.trim().to_string();
        if !email.contains('@') { self.error = Some("请先输入有效的邮箱".into()); return }
        self.busy = true; self.error = None;
        let purpose = if self.page == Page::Signup { "signup" } else { "reset" };
        let mut message = json!({ "type": "code", "purpose": purpose, "email": email });
        if self.server.trim() != self.default_server { message["server"] = json!(self.server.trim()) }
        emit(message);
    }

    fn render(&mut self) {
        // The renderer is taken out while it draws, so the form can borrow the rest of the window's state.
        let Some(mut gfx) = self.gfx.take() else { return };
        let mut action: Option<&'static str> = None;
        let mut go: Option<Page> = None;
        let wait = self.resend_at.map(|at| at.saturating_duration_since(Instant::now()).as_secs()).filter(|s| *s > 0);
        let mut height = 0.0f32;
        let state = &mut *self;
        let repaint = gfx.render(&mut Blank, |ui| {
            ui.painter().rect_filled(ui.ctx().content_rect(), 0.0, ui.visuals().panel_fill);
            let shown = egui::Frame::new().inner_margin(egui::Margin::symmetric(32, 28)).show(ui, |ui| {
                let width = ui.available_width();
                let field = |ui: &mut egui::Ui, text: &mut String, hint: &str, password: bool| {
                    ui.add_enabled(!state.busy, egui::TextEdit::singleline(text).hint_text(hint).password(password).desired_width(width).margin(egui::Margin::symmetric(8, 7)))
                };
                ui.vertical_centered(|ui| {
                    ui.add_space(4.0);
                    ui.label(egui::RichText::new("灵栖 linxiq").size(22.0).strong());
                    let subtitle = match state.page { Page::Login => "登录你的 linxiq 账号", Page::Signup => "注册 linxiq 账号", Page::Reset => "重设密码", Page::Account => "这台电脑已登录" };
                    ui.label(egui::RichText::new(subtitle).weak());
                });
                ui.add_space(18.0);
                if !state.ready { ui.vertical_centered(|ui| ui.spinner()); return }
                match state.page {
                    Page::Account => {
                        ui.vertical_centered(|ui| { ui.label(egui::RichText::new(&state.account).size(16.0)); ui.label(egui::RichText::new(&state.server).weak().small()); });
                        ui.add_space(18.0);
                        ui.label(egui::RichText::new("退出后这台电脑会从账号里移除，其他电脑和 Agent 将不能再访问它。").weak());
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
                                    ui.add_enabled(!state.busy, egui::TextEdit::singleline(&mut state.code).hint_text("6 位验证码").desired_width(width - button - 8.0).margin(egui::Margin::symmetric(8, 7)));
                                    let label = wait.map(|s| format!("{s} 秒后重发")).unwrap_or_else(|| "发送验证码".into());
                                    if ui.add_enabled(!state.busy && wait.is_none(), egui::Button::new(label).min_size(egui::vec2(button, 30.0))).clicked() { action = Some("code") }
                                });
                            }
                            ui.add_space(8.0);
                        }
                        field(ui, &mut state.password, if page == Page::Login { "密码" } else { "设置密码（至少 12 位）" }, true);
                        if page != Page::Login { ui.add_space(8.0); field(ui, &mut state.password2, "再次输入密码", true); }
                    }
                }
                ui.add_space(14.0);
                if let Some(error) = &state.error { ui.colored_label(egui::Color32::from_rgb(220, 70, 60), error); ui.add_space(6.0); }
                else if let Some(notice) = &state.notice { ui.colored_label(egui::Color32::from_rgb(52, 160, 80), notice); ui.add_space(6.0); }
                let label = match state.page { Page::Login => "登录", Page::Signup => "注册并登录", Page::Reset => "重设密码并登录", Page::Account => "退出登录" };
                let button = egui::Button::new(egui::RichText::new(if state.busy { "请稍候…" } else { label }).size(15.0)).min_size(egui::vec2(width, 36.0));
                let button = if state.page == Page::Account { button } else { button.fill(egui::Color32::from_rgb(38, 110, 235)) };
                if ui.add_enabled(!state.busy && state.close_at.is_none(), button).clicked() { action = Some("submit") }
                if state.page != Page::Account && ui.input(|i| i.key_pressed(egui::Key::Enter)) && !state.busy { action = Some("submit") }
                ui.add_space(12.0);
                match state.page {
                    Page::Login => { ui.horizontal(|ui| {
                        if ui.link("注册账号").clicked() { go = Some(Page::Signup) }
                        if state.reset_enabled { ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| if ui.link("忘记密码？").clicked() { go = Some(Page::Reset) }); }
                    }); }
                    Page::Signup | Page::Reset => { if ui.link("已有账号，返回登录").clicked() { go = Some(Page::Login) } }
                    Page::Account => {}
                }
                if state.page != Page::Account {
                    ui.add_space(10.0);
                    egui::CollapsingHeader::new(egui::RichText::new("更多设置").weak()).id_salt("more").default_open(state.more).show(ui, |ui| {
                        ui.label(egui::RichText::new("Remote 服务器").weak().small());
                        field(ui, &mut state.server, "https://…", false);
                        ui.label(egui::RichText::new("这台电脑在账号里的名称").weak().small());
                        field(ui, &mut state.name, "设备名称", false);
                    });
                }
            });
            height = shown.response.rect.height();
        });
        // The window fits its page (sign-in, sign-up, the account) instead of a fixed height.
        if height > 0.0 && (height - self.height).abs() > 2.0 {
            self.height = height;
            let _ = gfx.window.request_inner_size(LogicalSize::new(400.0, height as f64));
        }
        let title = if self.page == Page::Account { "账号 · 灵栖 linxiq" } else { "登录 · 灵栖 linxiq" };
        if title != self.title { self.title = title; gfx.window.set_title(title) }
        gfx.follow(repaint);
        self.gfx = Some(gfx);
        if let Some(page) = go { self.go(page) }
        match action { Some("submit") => self.submit(), Some("code") => self.send_code(), _ => {} }
        if action.is_some() || go.is_some() { self.redraw() }
    }
}

impl ApplicationHandler<Event> for SignIn {
    fn resumed(&mut self, event_loop: &ActiveEventLoop) {
        if self.gfx.is_some() { return }
        let ctx = egui::Context::default();
        gfx::install_fonts(&ctx);
        ctx.options_mut(|o| o.theme_preference = egui::ThemePreference::System);
        ctx.all_styles_mut(|style| { style.visuals.text_cursor.blink = false; style.spacing.button_padding = egui::vec2(10.0, 6.0) });
        let window = window(event_loop, "登录 · 灵栖 linxiq", LogicalSize::new(400.0, 420.0));
        window.set_resizable(false);
        window.set_enabled_buttons(winit::window::WindowButtons::CLOSE | winit::window::WindowButtons::MINIMIZE);
        window.focus_window();
        match Gfx::new(window, ctx, false) {
            // The runtime answers the tray only now: a window that cannot start makes the tray open a console sign-in.
            Ok(gfx) => { self.gfx = Some(gfx); emit(json!({ "type": "ready" })) }
            Err(error) => { eprintln!("graphics: {error:#}"); event_loop.exit() }
        }
    }

    fn window_event(&mut self, event_loop: &ActiveEventLoop, _: WindowId, event: WindowEvent) {
        let Some(gfx) = &mut self.gfx else { return };
        gfx.on_event(&event);
        match &event {
            WindowEvent::CloseRequested => { emit(json!({ "type": "closed" })); event_loop.exit() }
            WindowEvent::Resized(size) => { gfx.resize(size.width, size.height); gfx.window.request_redraw() }
            WindowEvent::RedrawRequested => self.render(),
            _ => {}
        }
    }

    fn user_event(&mut self, event_loop: &ActiveEventLoop, event: Event) {
        match event {
            Event::Line(message) => self.line(message),
            Event::StdinClosed => event_loop.exit(),
            Event::Tick => {
                if self.close_at.is_some_and(|at| Instant::now() >= at) { emit(json!({ "type": "closed" })); event_loop.exit(); return }
                if self.resend_at.is_some() { self.redraw() }
            }
            _ => {}
        }
    }
}
