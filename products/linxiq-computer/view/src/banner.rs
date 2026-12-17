//! A small window above the others while someone is let in from outside the account (remote assistance): who asks
//! to connect, to allow or refuse, and who assists now, to end it. The runtime starts it while there is something to
//! show and closes its stdin when there is not.
//!
//!   stdin   { "type": "state", "request"?: { "id", "controller", "permissions", "source", "expiresAt" },
//!             "sessions": [{ "grantId", "controller", "permissions", "endsAt", "helpers"? }],
//!             "ask"?: { "id", "title", "detail", "note"? } }   what those who assist want more; note: only to be read
//!   stdout  { "type": "ready" } · { "type": "decide", "requestId", "allow" } · { "type": "allow", "id", "allow" } · { "type": "end", "grantId"? }
use crate::assist::{ends, who};
use crate::gfx::{self, Blank, Gfx};
use crate::manage::{line, now_ms, rights, text};
use crate::panel_style::{self as panel, ActionTone, Icon, Palette};
use crate::stream::emit;
use crate::{read_stdin, winit, Event};
use egui::{Align, Layout, RichText, Ui};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};
use winit::application::ApplicationHandler;
use winit::dpi::{LogicalPosition, LogicalSize};
use winit::event::{StartCause, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoopProxy};
use winit::window::{Window, WindowId, WindowLevel};

const WIDTH: f64 = 380.0;

pub struct Banner {
    gfx: Option<Gfx>,
    state: Value,
    /// The request answered here (its buttons stay off until the runtime moves on).
    answered: Option<String>,
    /// The assistance whose 结束 waits for a second click.
    confirm: Option<String>,
    wake_at: Option<Instant>,
    verification: crate::verification::Verification,
}

impl Banner {
    pub fn new(proxy: EventLoopProxy<Event>) -> Self {
        read_stdin(proxy, false);
        Self::model()
    }

    fn model() -> Self {
        Self { gfx: None, state: Value::Null, answered: None, confirm: None, wake_at: None, verification: Default::default() }
    }

    fn line(&mut self, message: Value) {
        if message["type"] == "verification-error" {
            self.verification.failed(&message);
            if let Some(gfx) = &self.gfx { gfx.window.request_redraw(); }
            return;
        }
        if message["type"] != "state" {
            return;
        }
        let asked = message["request"]["id"].as_str().map(str::to_owned);
        let wanted = message["ask"]["id"].as_str();
        let new_request = asked.is_some() && asked != self.state["request"]["id"].as_str().map(str::to_owned) || wanted.is_some() && wanted != self.state["ask"]["id"].as_str();
        if self.answered.is_some() && self.answered != asked && self.answered.as_deref() != wanted {
            self.answered = None;
        }
        let verifying = self.verification.update(&message["verification"]);
        self.state = message;
        if let Some(gfx) = &self.gfx {
            let _ = gfx.window.request_inner_size(LogicalSize::new(WIDTH, self.height()));
            if new_request || verifying {
                // Someone asks to connect: bring the banner forward so the person here sees it.
                gfx.window.set_minimized(false);
                gfx.window.focus_window();
            }
            gfx.window.request_redraw();
        }
    }

    fn height(&self) -> f64 {
        let sessions = self.state["sessions"].as_array().map_or(0, Vec::len) as f64;
        let request = if self.state["request"].is_object() { 132.0 } else { 0.0 };
        let ask = if self.state["ask"].is_object() { 150.0 } else { 0.0 };
        (request + ask + if sessions > 0.0 { 46.0 + sessions * 50.0 + if sessions > 1.0 { 34.0 } else { 0.0 } } else { 0.0 }).max(90.0)
            + 16.0 + if self.verification.visible() { 126.0 } else { 0.0 }
    }

    fn draw(&mut self, ui: &mut Ui) {
        let colors = Palette::get(ui);
        ui.painter().rect_filled(ui.ctx().content_rect(), 0.0, ui.visuals().panel_fill);
        egui::Frame::new().inner_margin(egui::Margin::symmetric(16, 12)).show(ui, |ui| {
            if self.verification.visible() { self.verification.draw(ui); }
            let state = self.state.clone();
            let request = &state["request"];
            if request.is_object() {
                let id = text(request, "id").to_owned();
                let open = self.answered.as_deref() != Some(id.as_str());
                line(ui, 34.0, |ui| {
                    panel::tile(ui, Icon::Connect, true);
                    ui.add(egui::Label::new(RichText::new(format!("{} 请求连接", who(&request["controller"])))
                        .color(colors.ink).size(14.0).strong()).truncate());
                });
                ui.label(RichText::new(format!("可以：{}　·　{}", rights(&request["permissions"]),
                    if request["source"] == "invite" { "一次性协助码" } else { "设备码和临时密码" })).weak().size(12.0));
                ui.add_space(4.0);
                line(ui, 36.0, |ui| {
                    if panel::device_action(ui, Icon::Check, "允许", ActionTone::Primary, open).clicked() {
                        self.answered = Some(id.clone());
                        emit(json!({ "type": "decide", "requestId": id, "allow": true }));
                    }
                    if panel::device_action(ui, Icon::Close, "拒绝", ActionTone::Secondary, open).clicked() {
                        self.answered = Some(id.clone());
                        emit(json!({ "type": "decide", "requestId": id, "allow": false }));
                    }
                    let left = request["expiresAt"].as_u64().unwrap_or(0).saturating_sub(now_ms()) / 1000;
                    ui.label(RichText::new(if open { format!("{left} 秒后自动拒绝") } else { "已回复".into() }).weak().size(12.0));
                });
                self.wake_at = Some(Instant::now() + Duration::from_millis(500));
            }
            let ask = &state["ask"];
            if ask.is_object() {
                let id = text(ask, "id").to_owned();
                let note = ask["note"] == true;
                let open = self.answered.as_deref() != Some(id.as_str()) || note;
                ui.add(egui::Label::new(RichText::new(text(ask, "title")).color(colors.ink).size(14.0).strong()).wrap());
                ui.add_space(2.0);
                ui.add(egui::Label::new(RichText::new(text(ask, "detail")).weak().size(12.0)).wrap());
                ui.add_space(6.0);
                line(ui, 36.0, |ui| {
                    let mut say = |allow: bool| { self.answered = Some(id.clone()); emit(json!({ "type": "allow", "id": id, "allow": allow })); };
                    if note { if panel::device_action(ui, Icon::Check, "知道了", ActionTone::Secondary, true).clicked() { say(false) } }
                    else {
                        if panel::device_action(ui, Icon::Check, "允许", ActionTone::Primary, open).clicked() { say(true) }
                        if panel::device_action(ui, Icon::Close, "不允许", ActionTone::Secondary, open).clicked() { say(false) }
                    }
                });
            }
            let sessions = state["sessions"].as_array().cloned().unwrap_or_default();
            if !sessions.is_empty() {
                if request.is_object() || ask.is_object() {
                    ui.add_space(6.0);
                    ui.separator();
                }
                line(ui, 28.0, |ui| {
                    panel::dot(ui, colors.warning);
                    ui.label(RichText::new("正在被远程协助").color(colors.ink).size(14.0).strong());
                });
                for session in &sessions {
                    let grant = text(session, "grantId").to_owned();
                    line(ui, 46.0, |ui| {
                        let width = (ui.available_width() - 96.0).max(80.0);
                        ui.allocate_ui_with_layout(egui::vec2(width, 40.0), Layout::top_down(Align::Min), |ui| {
                            ui.set_width(width);
                            ui.add(egui::Label::new(RichText::new(session["helpers"].as_str().map_or_else(|| who(&session["controller"]), str::to_owned)).color(colors.ink).size(13.0)).truncate());
                            ui.add(egui::Label::new(RichText::new(format!("{} · {}", rights(&session["permissions"]), ends(session["endsAt"].as_u64())))
                                .weak().size(12.0)).truncate());
                        });
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            let confirming = self.confirm.as_deref() == Some(grant.as_str());
                            if panel::device_action(ui, Icon::Close, if confirming { "确认结束" } else { "结束" },
                                if confirming { ActionTone::Destructive } else { ActionTone::Secondary }, true).clicked()
                            {
                                if confirming {
                                    self.confirm = None;
                                    emit(json!({ "type": "end", "grantId": grant }));
                                } else {
                                    self.confirm = Some(grant.clone());
                                }
                            }
                        });
                    });
                }
                if sessions.len() > 1 && panel::link_action(ui, "全部结束", ActionTone::Destructive, true).clicked() {
                    emit(json!({ "type": "end" }));
                }
            }
        });
    }
}

impl ApplicationHandler<Event> for Banner {
    fn resumed(&mut self, event_loop: &ActiveEventLoop) {
        if self.gfx.is_some() {
            return;
        }
        let ctx = egui::Context::default();
        gfx::install_panel_fonts(&ctx);
        panel::configure(&ctx);
        let mut attributes = Window::default_attributes()
            .with_title("灵栖 · 远程协助")
            .with_window_icon(gfx::window_icon())
            .with_inner_size(LogicalSize::new(WIDTH, self.height()))
            .with_resizable(false)
            .with_window_level(WindowLevel::AlwaysOnTop);
        // The top right of the main screen, out of the way of what the helper works on.
        if let Some(monitor) = event_loop.primary_monitor().or_else(|| event_loop.available_monitors().next()) {
            let scale = monitor.scale_factor();
            let size = monitor.size().to_logical::<f64>(scale);
            let origin = monitor.position().to_logical::<f64>(scale);
            attributes = attributes.with_position(LogicalPosition::new(origin.x + size.width - WIDTH - 24.0, origin.y + 48.0));
        }
        match event_loop.create_window(attributes).map_err(anyhow::Error::from).and_then(|window| Gfx::new(Arc::new(window), ctx, false)) {
            Ok(gfx) => {
                gfx.window.request_redraw();
                self.gfx = Some(gfx);
                emit(json!({ "type": "ready" }));
            }
            Err(error) => {
                eprintln!("assist banner: {error:#}");
                event_loop.exit();
            }
        }
    }

    fn new_events(&mut self, _: &ActiveEventLoop, cause: StartCause) {
        if matches!(cause, StartCause::ResumeTimeReached { .. }) {
            self.wake_at = None;
            if let Some(gfx) = &self.gfx {
                gfx.window.request_redraw();
            }
        }
    }

    fn about_to_wait(&mut self, event_loop: &ActiveEventLoop) {
        event_loop.set_control_flow(self.wake_at.map_or(ControlFlow::Wait, ControlFlow::WaitUntil));
    }

    fn window_event(&mut self, event_loop: &ActiveEventLoop, _: WindowId, event: WindowEvent) {
        let Some(gfx) = &mut self.gfx else { return };
        gfx.on_event(&event);
        match event {
            // Closing it ends nothing: the runtime shows it again while there is something to show.
            WindowEvent::CloseRequested => event_loop.exit(),
            WindowEvent::Resized(size) => {
                gfx.resize(size.width, size.height);
                gfx.window.request_redraw();
            }
            WindowEvent::Focused(true) | WindowEvent::ThemeChanged(_) => gfx.window.request_redraw(),
            WindowEvent::RedrawRequested => {
                let Some(mut gfx) = self.gfx.take() else { return };
                self.wake_at = None;
                let repaint = gfx.render(&mut Blank, |ui| self.draw(ui));
                gfx.follow(repaint);
                // egui asks for no repaint with a delay too long to add to an instant.
                if let Some(at) = repaint.filter(|delay| !delay.is_zero()).and_then(|delay| Instant::now().checked_add(delay)) {
                    self.wake_at = Some(self.wake_at.map_or(at, |wake| wake.min(at)));
                }
                self.gfx = Some(gfx);
            }
            _ => {}
        }
    }

    fn user_event(&mut self, event_loop: &ActiveEventLoop, event: Event) {
        match event {
            Event::Line(message) => self.line(message),
            Event::StdinClosed => event_loop.exit(),
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_banner_asks_and_names_who_assists() {
        let now = now_ms();
        let mut banner = Banner::model();
        banner.line(json!({ "type": "state",
            "request": { "id": "r", "controller": { "name": "MacBook", "kind": "person", "guest": true }, "permissions": { "mode": "view" }, "source": "password", "expiresAt": now + 25_000 },
            "sessions": [{ "grantId": "g", "controller": { "name": "TOWER-PC-claude-code", "kind": "agent", "guest": false },
                "permissions": { "mode": "control", "files": true, "commands": true }, "endsAt": now + 60 * 60_000 }] }));
        let ctx = egui::Context::default();
        let mut output = ctx.run_ui(egui::RawInput { screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, egui::vec2(380.0, 320.0))), ..Default::default() },
            |ui| banner.draw(ui));
        output.textures_delta.clear();
        let texts: Vec<String> = output.shapes.iter().filter_map(|clipped| match &clipped.shape {
            egui::epaint::Shape::Text(text) => Some(text.galley.text().to_owned()),
            _ => None,
        }).collect();
        for expected in ["MacBook（未登录） 请求连接", "允许", "拒绝", "秒后自动拒绝", "正在被远程协助", "TOWER-PC-claude-code（AI）", "结束"] {
            assert!(texts.iter().any(|text| text.contains(expected)), "{expected} missing in {texts:?}");
        }
        assert!(banner.height() > 200.0);
    }

    /// `LINXIQ_UI_PREVIEW=<folder> cargo test banner_preview -- --ignored`: how it asks.
    #[test]
    #[ignore = "writes images for reviewing the look; set LINXIQ_UI_PREVIEW"]
    fn banner_preview() {
        let Some(folder) = std::env::var_os("LINXIQ_UI_PREVIEW") else { return };
        let session = json!({ "grantId": "g", "controller": { "name": "MacBook", "kind": "person", "guest": false }, "permissions": { "mode": "control", "files": true }, "endsAt": now_ms() + 110 * 60_000, "helpers": "王工、Claude Code" });
        for (name, ask) in [("ask", json!({ "id": "a", "title": "王工的 AI（Claude Code）想一起操作这台电脑", "detail": "能看屏幕、动鼠标键盘、在屏幕上画。来自 MacBook-claude-code，只在这次协助里有效" })),
            ("terminal", json!({ "id": "a", "title": "王工想打开这台电脑的终端", "detail": "能用命令改这台电脑上的东西。来自 MacBook，只在这次协助里有效" })),
            ("note", json!({ "id": "a", "title": "这次没能加上", "detail": "请打开灵栖的“远程协助”，把“AI 操作”勾上，再把新的临时密码发给对方", "note": true })), ("working", Value::Null)] {
            let mut banner = Banner::model();
            banner.line(json!({ "type": "state", "sessions": [session], "ask": ask }));
            let mut ready = false;
            let mut harness = egui_kittest::Harness::builder().with_size(egui::vec2(WIDTH as f32, banner.height() as f32)).with_pixels_per_point(2.0).wgpu().build_ui(move |ui| {
                if !ready { gfx::install_panel_fonts(ui.ctx()); ui.ctx().set_theme(egui::Theme::Light); panel::configure(ui.ctx()); ready = true; return; }
                banner.draw(ui)
            });
            harness.run_steps(4);
            harness.render().expect("render").save(std::path::Path::new(&folder).join(format!("banner-{name}.png"))).expect("save");
        }
    }

    #[test]
    fn what_an_agent_wants_more_is_asked_by_name() {
        let mut banner = Banner::model();
        let session = json!({ "grantId": "g", "controller": { "name": "MacBook", "kind": "person", "guest": false }, "permissions": { "mode": "control", "files": true }, "endsAt": now_ms() + 60_000, "helpers": "王工、Claude Code" });
        let mut texts = |ask: Value| {
            banner.line(json!({ "type": "state", "sessions": [session], "ask": ask }));
            let mut output = egui::Context::default().run_ui(egui::RawInput { screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, egui::vec2(380.0, banner.height() as f32))), ..Default::default() }, |ui| banner.draw(ui));
            output.textures_delta.clear();
            output.shapes.iter().filter_map(|clipped| match &clipped.shape { egui::epaint::Shape::Text(text) => Some(text.galley.text().replace('\n', "")), _ => None }).collect::<Vec<_>>().join("|")
        };
        let asked = texts(json!({ "id": "a", "title": "王工的 AI（Claude Code）想一起操作这台电脑", "detail": "来自 MacBook" }));
        for expected in ["王工的 AI（Claude Code）想一起操作这台电脑", "来自 MacBook", "不允许", "王工、Claude Code", "结束"] { assert!(asked.contains(expected), "{expected} missing in {asked}") }
        let noted = texts(json!({ "id": "a", "title": "这次没能加上", "detail": "请打开", "note": true }));
        assert!(noted.contains("知道了") && !noted.contains("不允许"), "{noted}");
    }
}
