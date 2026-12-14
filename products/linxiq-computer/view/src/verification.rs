use serde_json::{json, Value};

#[derive(Default)]
pub struct Verification {
    request: Value,
    code: String,
    sent: bool,
    error: bool,
}

impl Verification {
    pub fn visible(&self) -> bool { self.request["id"].is_string() }

    pub fn update(&mut self, request: &Value) -> bool {
        let changed = self.request["id"] != request["id"];
        if changed {
            self.code.clear();
            self.sent = false;
            self.error = false;
        }
        self.request = request.clone();
        changed && self.visible()
    }

    pub fn failed(&mut self, message: &Value) {
        if self.visible() && self.request["id"] == message["id"] {
            self.sent = false;
            self.error = true;
        }
    }

    pub fn draw(&mut self, ui: &mut egui::Ui) {
        let Some(id) = self.request["id"].as_str() else { return };
        ui.strong("需要验证码");
        ui.label(self.request["reason"].as_str().unwrap_or(""));
        ui.label(egui::RichText::new(self.request["url"].as_str().unwrap_or("")).weak());
        if self.request["windowElsewhere"] == true { ui.label("也可以在调度中心找到 Agent 浏览器窗口"); }
        let input = ui.add_enabled(!self.sent, egui::TextEdit::singleline(&mut self.code)
            .id(egui::Id::new(("browser-verification", id))).password(true).char_limit(32).hint_text("验证码"));
        let submit = ui.add_enabled(!self.sent && !self.code.trim().is_empty(), egui::Button::new("填写并继续"))
            .clicked() || input.lost_focus() && ui.input(|input| input.key_pressed(egui::Key::Enter));
        if submit && !self.sent && !self.code.trim().is_empty() {
            self.sent = true;
            self.error = false;
            crate::stream::emit(json!({ "type": "verification-answer", "id": id, "value": std::mem::take(&mut self.code) }));
        }
        if self.sent { ui.label("正在填写…"); }
        if self.error { ui.label("未填入，请核对目标页面后重试"); }
    }
}
