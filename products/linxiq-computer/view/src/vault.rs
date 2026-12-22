//! 保险箱 (vault-window.js; vault.js): the account's vault — a place only the person's computers open, where the
//! account notebook and the 做法库 are kept encrypted; the Server sees ciphertext only. Opening it for the account
//! shows a rescue code once; a computer opens it with the password (signing in does it by itself) or the rescue code.
//! The password typed here goes to vault.js and is not kept; an Agent cannot operate this window.
use crate::manage::{divider, feedback, line};
use crate::panel_style::{self as panel, ActionTone, Icon, Palette, Tone};
use crate::stream::emit;
use egui::{Align, Layout, RichText};
use serde_json::{json, Value};

#[derive(Default)]
pub struct Vault {
    state: Option<Value>,
    password: String,
    code: String,
    /// 用救援码打开: the rescue code field instead of the password.
    by_rescue: bool,
    /// The rescue code was copied (said beside the button).
    copied: bool,
    /// A new secret as typed: name, kind (KINDS), value, the hosts it may go to, allowed in commands, a note.
    secret_name: String,
    secret_kind: usize,
    secret_value: String,
    secret_fields: std::collections::BTreeMap<String, String>,
    secret_hosts: String,
    secret_command: bool,
    secret_note: String,
    /// The secret whose removal waits for a second click.
    confirm_secret: Option<String>,
    /// The KeePass file's password, twice, and the account password that says it is the person.
    export_password: String,
    export_again: String,
    export_account: String,
    /// The account password for confirming a local vault operation.
    approve_password: String,
    close_password: String,
    /// Closing: the person said they exported it (or need not).
    close_ready: bool,
    import_text: String,
    import_id: u64,
    import_rows: Vec<ImportRow>,
    policy_password: String,
    policy_choice: String,
    policy_override: Option<bool>,
}

#[derive(Default)]
struct ImportRow {
    include: bool,
    name: String,
    hosts: String,
    command: bool,
}

fn import_hosts(item: &Value) -> String {
    item["hosts"].as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join("、")
}

const KINDS: [(&str, &str); 11] = [("api-key", "API key"), ("token", "令牌"), ("password", "密码"), ("database", "数据库密码"),
    ("private-key", "私钥"), ("other", "其它"), ("website-login", "网站登录"), ("payment-card", "支付卡"),
    ("payment-password", "支付密码"), ("personal-info", "个人信息"), ("proxy", "代理")];

fn browser_secret_fields(kind: &str) -> &'static [(&'static str, &'static str)] {
    match kind {
        "website-login" | "proxy" => &[("username", "用户名"), ("password", "密码")],
        "payment-card" => &[("number", "卡号"), ("expiry", "有效期"), ("holder", "持卡人"), ("securityCode", "安全码")],
        "payment-password" => &[("password", "支付密码")],
        "personal-info" => &[("address", "地址"), ("phone", "手机号"), ("nationalId", "证件号")],
        _ => &[],
    }
}

impl Vault {
    pub fn line(&mut self, message: Value) {
        if message["type"] == "cleared" {
            match message["form"].as_str() {
                Some("secret") => {
                    self.secret_name.clear();
                    self.secret_value.clear();
                    self.secret_fields.clear();
                    self.secret_hosts.clear();
                    self.secret_note.clear();
                    self.secret_command = false;
                    self.secret_kind = 0;
                }
                Some("import") => {
                    self.import_text.clear();
                    self.import_rows.clear();
                    self.import_id = 0;
                }
                Some("policy") => self.policy_password.clear(),
                Some("password") => self.password.clear(),
                Some("rescue") => self.code.clear(),
                Some("approve") => self.approve_password.clear(),
                Some("close") => {
                    self.close_password.clear();
                    self.close_ready = false;
                }
                Some("export") => {
                    self.export_password.clear();
                    self.export_again.clear();
                    self.export_account.clear();
                }
                _ => {}
            }
        } else if message["type"] == "state" {
            if !message["rescueCode"].is_string() { self.copied = false; }
            if let Some(id) = message["importPreview"]["id"].as_u64() {
                if id != self.import_id {
                    self.import_id = id;
                    self.import_rows = message["importPreview"]["items"].as_array().into_iter().flatten()
                        .map(|row| ImportRow {
                            include: true,
                            name: row["name"].as_str().unwrap_or_default().into(),
                            hosts: import_hosts(row),
                            command: row["command"].as_bool().unwrap_or(true),
                        }).collect();
                }
            }
            self.state = Some(message);
        }
    }

    /// The look of a state (desktop.rs ui_preview).
    #[cfg(test)]
    pub fn preview_rescue(&mut self) { self.by_rescue = true; }

    pub fn draw(&mut self, ui: &mut egui::Ui) {
        let Some(state) = self.state.clone() else {
            ui.add_space(12.0);
            ui.spinner();
            return;
        };
        let colors = Palette::get(ui);
        let busy = state["busy"].is_string();
        let mut send: Option<Value> = None;
        ui.push_id("vault_page", |ui| {
            feedback(ui, &state);
            ui.label(RichText::new("账号里一块只有你自己的电脑打得开的地方：账号记事本和做法库放在这里，服务器只存加密后的内容，看不到里面是什么。新电脑用账号密码登录时会自动打开。").weak().size(12.0));

            if let Some(code) = state["rescueCode"].as_str() {
                panel::section(ui, "救援码 · 只显示这一次");
                panel::card(ui, true, |ui| {
                    ui.label(RichText::new("密码忘了、电脑也都不在手边时，只有它能打开保险箱。把它抄下来或存进密码管理器，放在别人拿不到的地方。丢了它又忘了密码，里面的东西就找不回来了，我们也打不开。").size(12.0));
                    ui.add_space(6.0);
                    ui.label(RichText::new(code).monospace().size(20.0).color(colors.ink).strong());
                    ui.add_space(6.0);
                    line(ui, 36.0, |ui| {
                        if panel::device_action(ui, Icon::Copy, if self.copied { "已复制" } else { "复制" }, ActionTone::Secondary, true).clicked() {
                            ui.ctx().copy_text(code.to_string());
                            self.copied = true;
                        }
                        if panel::device_action(ui, Icon::Check, "我已经存好了", ActionTone::Primary, !busy).clicked() { send = Some(json!({ "type": "saved" })); }
                    });
                });
            }

            match state["state"].as_str().unwrap_or("unavailable") {
                "off" if state["closedUnverified"] == true => {
                    panel::section(ui, "保险箱");
                    panel::card(ui, true, |ui| {
                        ui.label(RichText::new("服务器说这个账号的保险箱已经关了，但没有你电脑上的确认。为安全起见，这台电脑用密码登录时不会把密码原文发出去。").size(12.0));
                        ui.label(RichText::new("如果是你自己在别的电脑上关的（那台的灵栖可能太旧，没留下确认），点下面的按钮；否则先别点，可能是服务器出了问题。").weak().size(12.0));
                        line(ui, 40.0, |ui| {
                            if panel::device_action(ui, Icon::Check, "是我关的，这台电脑也忘掉它", ActionTone::Secondary, !busy).clicked() { send = Some(json!({ "type": "forgetClosed" })); }
                        });
                    });
                }
                "off" if state["canEnable"] == false => {
                    panel::section(ui, "开通");
                    panel::card(ui, false, |ui| { line(ui, 32.0, |ui| { ui.label(RichText::new("管理员账号的密码由服务器配置管理，不能开通保险箱。").weak()); }); });
                }
                "off" => {
                    panel::section(ui, "开通");
                    panel::card(ui, false, |ui| {
                        ui.label(RichText::new("开通后，这个账号登录时不再把密码原文发给服务器；旧版灵栖要先更新才能用密码登录。开通时会给你一个救援码，只显示一次。").size(12.0));
                        line(ui, 40.0, |ui| {
                            let enter = panel::field(ui, &mut self.password, "账号密码", 260.0, true, !busy).lost_focus() && ui.input(|input| input.key_pressed(egui::Key::Enter));
                            if (panel::device_action(ui, Icon::Shield, "开通保险箱", ActionTone::Primary, !busy && !self.password.is_empty()).clicked() || enter) && !self.password.is_empty() {
                                send = Some(json!({ "type": "enable", "password": self.password }));
                            }
                        });
                    });
                }
                "locked" => {
                    panel::section(ui, "在这台电脑上打开");
                    panel::card(ui, true, |ui| {
                        ui.label(RichText::new(if self.by_rescue { "输入开通时拿到的救援码（26 个字母和数字，大小写和横线都不要紧）。" } else { "输入账号密码。用密码登录的电脑会自动打开；用邮箱验证码或别的电脑确认登录时，要在这里输一次。" }).size(12.0));
                        line(ui, 40.0, |ui| {
                            if self.by_rescue {
                                panel::field(ui, &mut self.code, "救援码", 320.0, false, !busy);
                                if panel::device_action(ui, Icon::Check, "打开", ActionTone::Primary, !busy && !self.code.trim().is_empty()).clicked() { send = Some(json!({ "type": "rescue", "code": self.code.trim() })); }
                            } else {
                                let enter = panel::field(ui, &mut self.password, "账号密码", 260.0, true, !busy).lost_focus() && ui.input(|input| input.key_pressed(egui::Key::Enter));
                                if (panel::device_action(ui, Icon::Check, "打开", ActionTone::Primary, !busy && !self.password.is_empty()).clicked() || enter) && !self.password.is_empty() {
                                    send = Some(json!({ "type": "unlock", "password": self.password }));
                                }
                            }
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                if panel::link_action(ui, if self.by_rescue { "改用密码" } else { "用救援码打开" }, ActionTone::Secondary, !busy).clicked() { self.by_rescue = !self.by_rescue; }
                            });
                        });
                        if state["legacyPasskey"] == true {
                            ui.label(RichText::new("通行密钥入口已停用。请用救援码、密码或已经打开的另一台电脑；邮箱批准不能打开保险箱。").weak().size(12.0));
                        }
                    });
                    panel::section(ui, "从已打开的电脑接过来");
                    panel::card(ui, false, |ui| {
                        if let Some(code) = state["asked"]["code"].as_str() {
                            ui.label(RichText::new("已请求。到一台开着保险箱的电脑，打开灵栖设备窗口的「保险箱」页，那里会显示这台电脑和一串数字：和下面的一样再允许。允许后这里几秒内自动打开（10 分钟内有效）。").size(12.0));
                            ui.add_space(4.0);
                            ui.label(RichText::new(code).monospace().size(22.0).color(colors.ink).strong());
                        } else {
                            ui.label(RichText::new("也可以从已打开保险箱的电脑取回钥匙。在那台电脑上核对数字并输入账号密码，即可移交。").weak().size(12.0));
                        }
                        line(ui, 40.0, |ui| {
                            if panel::device_action(ui, Icon::Connect, if state["asked"].is_object() { "再请求一次" } else { "请求交过来" }, ActionTone::Secondary, !busy).clicked() { send = Some(json!({ "type": "handoffAsk" })); }
                            if let Some(code) = state["myCode"].as_str() { ui.label(RichText::new(format!("这台设备的核对码 {}", code)).weak().size(12.0)); }
                        });
                    });
                }
                "open" => {
                    line(ui, 34.0, |ui| {
                        panel::chip(ui, "已在这台电脑打开", Tone::Success);
                        ui.label(RichText::new(format!("{} 项 · 账号记事本和做法库已放进来", state["items"].as_u64().unwrap_or(0))).weak().size(13.0));
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if panel::link_action(ui, "刷新", ActionTone::Secondary, !busy).clicked() { send = Some(json!({ "type": "refresh" })); }
                        });
                    });
                    let rotation = state["rotation"].is_object();
                    if rotation {
                        panel::section(ui, "换一把新钥匙");
                        panel::card(ui, true, |ui| {
                            ui.label(RichText::new(format!("有 {} 台打开过保险箱的电脑被移除了。换一把新钥匙，它就打不开以后放进来的内容。输一次账号密码：会重新加密全部内容、出一个新的救援码，下面这些电脑会自己拿到新钥匙。", state["rotation"]["removed"].as_u64().unwrap_or(1))).size(12.0));
                            let names = |key: &str| -> Vec<String> { state["rotation"][key].as_array().cloned().unwrap_or_default().iter().filter_map(|item| item.as_str().map(str::to_string)).collect() };
                            let recipients = names("recipients");
                            if !recipients.is_empty() { ui.label(RichText::new(format!("新钥匙交给：{}", recipients.join("、"))).color(colors.ink).size(12.0)); }
                            let refused: Vec<String> = state["rotation"]["refused"].as_array().cloned().unwrap_or_default().iter().map(|item| format!("{}（{}）", item["name"].as_str().unwrap_or("未知电脑"),
                                if item["why"] == "removed" { "已移除" } else { "没法确认是你的电脑" })).collect();
                            if !refused.is_empty() { ui.label(RichText::new(format!("不交给：{}。如果上面那行里有你不认识或已经不用的电脑，先别换，去「设备与客户端」移除它。", refused.join("、"))).weak().size(12.0)); }
                            line(ui, 40.0, |ui| {
                                panel::field(ui, &mut self.password, "账号密码", 260.0, true, !busy);
                                if panel::device_action(ui, Icon::Shield, "换新钥匙", ActionTone::Primary, !busy && !self.password.is_empty()).clicked() { send = Some(json!({ "type": "rotate", "password": self.password })); }
                            });
                        });
                    }
                    let handoffs = state["handoffs"].as_array().cloned().unwrap_or_default();
                    if !handoffs.is_empty() {
                        panel::section(ui, "有电脑想打开保险箱");
                        panel::card(ui, true, |ui| {
                            ui.label(RichText::new("请先核对两台电脑上显示的数字。数字一致且你认识那台电脑时，输入账号密码即可移交钥匙。").size(12.0));
                            for ask in handoffs {
                                let id = ask["id"].as_str().unwrap_or("").to_string();
                                line(ui, 34.0, |ui| {
                                    ui.label(RichText::new(ask["name"].as_str().unwrap_or("电脑")).color(colors.ink).strong());
                                    ui.label(RichText::new(ask["code"].as_str().unwrap_or("")).monospace().size(16.0).color(colors.ink));
                                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                        if panel::link_action(ui, "拒绝", ActionTone::Destructive, !busy).clicked() { send = Some(json!({ "type": "handoffRefuse", "id": id })); }
                                    });
                                });
                                line(ui, 40.0, |ui| {
                                    panel::field(ui, &mut self.approve_password, "账号密码", 220.0, true, !busy);
                                    if panel::device_action(ui, Icon::Check, "允许", ActionTone::Primary, !busy && !self.approve_password.is_empty()).clicked() { send = Some(json!({ "type": "handoffApprove", "id": id, "password": self.approve_password })); }
                                });
                            }
                        });
                    }
                    let pending = state["devices"]["pending"].as_array().cloned().unwrap_or_default();
                    if !pending.is_empty() {
                        panel::section(ui, "待确认的设备");
                        panel::card(ui, true, |ui| {
                            ui.label(RichText::new("本人登录的自有电脑可以直接互连。以下设备需要另行确认，可能是身份发生变化或接入方式不同。请先核对设备和数字，不认识的设备请在「设备与客户端」移除。").size(12.0));
                            for device in pending {
                                let id = device["id"].as_str().unwrap_or("").to_string();
                                line(ui, 34.0, |ui| {
                                    ui.label(RichText::new(device["name"].as_str().unwrap_or("设备")).color(colors.ink).strong());
                                    let kind = if device["agent"] == true { "Agent" } else if device["role"] == "client" { "主控端" } else { "电脑" };
                                    ui.label(RichText::new(format!("{} · {}{}", kind, device["platform"].as_str().unwrap_or(""), if device["changed"] == true { " · 身份换过了" } else { "" })).weak().size(12.0));
                                    ui.label(RichText::new(device["code"].as_str().unwrap_or("")).monospace().color(colors.ink));
                                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                        if panel::device_action(ui, Icon::Check, "确认", ActionTone::Secondary, !busy).clicked() { send = Some(json!({ "type": "deviceConfirm", "id": id })); }
                                    });
                                });
                            }
                        });
                    }
                    if state["passwordLock"] == false && !rotation {
                        panel::section(ui, "重新上锁");
                        panel::card(ui, true, |ui| {
                            ui.label(RichText::new("账号密码在网页上或用邮箱改过：新电脑暂时只能用救援码打开。在这里输一次现在的密码，重新上锁以后新电脑登录就会自动打开。").size(12.0));
                            line(ui, 40.0, |ui| {
                                panel::field(ui, &mut self.password, "现在的账号密码", 260.0, true, !busy);
                                if panel::device_action(ui, Icon::Shield, "重新上锁", ActionTone::Primary, !busy && !self.password.is_empty()).clicked() { send = Some(json!({ "type": "relock", "password": self.password })); }
                            });
                        });
                    }
                    if let Some(proposals) = state["proposals"].as_array().filter(|items| !items.is_empty()) {
                        panel::section(ui, "待确认的密钥导入");
                        for proposal in proposals {
                            panel::card(ui, true, |ui| {
                                ui.label(RichText::new(format!("来自 {}", proposal["agent"].as_str().unwrap_or("Agent"))).strong());
                                let mut ready = true;
                                for item in proposal["items"].as_array().into_iter().flatten() {
                                    let source = &item["source"];
                                    let where_from = if source["kind"] == "env" {
                                        format!("环境变量 {}", source["var"].as_str().unwrap_or_default())
                                    } else {
                                        format!("{} 中的 {}", source["path"].as_str().unwrap_or_default(),
                                            source["field"].as_str().or_else(|| source["key"].as_str()).unwrap_or_default())
                                    };
                                    ready &= item["ready"] == true && (!import_hosts(item).is_empty() || item["command"] == true);
                                    let kind = item["kind"].as_str().unwrap_or("api-key");
                                    let kind_label = KINDS.iter().find(|(key, _)| *key == kind).map(|(_, label)| *label).unwrap_or("其它");
                                    line(ui, 26.0, |ui| {
                                        ui.label(format!("{} · {kind_label} · {}", item["name"].as_str().unwrap_or_default(),
                                            if item["ready"] == true { "来源已就绪" } else { "来源尚不可用" }));
                                        if item["command"] == true { panel::chip(ui, "允许在命令里用", Tone::Warning); }
                                    });
                                    let hosts_text = import_hosts(item);
                                    ui.label(RichText::new(if hosts_text.is_empty() {
                                        format!("{where_from} · 仅用于命令环境变量")
                                    } else {
                                        format!("{where_from} · 允许域名 {hosts_text}")
                                    }).weak());
                                }
                                line(ui, 40.0, |ui| {
                                    if panel::device_action(ui, Icon::Check, "确认导入", ActionTone::Primary, !busy && ready).clicked() {
                                        send = Some(json!({ "type": "importDecide", "id": proposal["id"], "approve": true }));
                                    }
                                    if panel::link_action(ui, "拒绝", ActionTone::Destructive, !busy).clicked() {
                                        send = Some(json!({ "type": "importDecide", "id": proposal["id"], "approve": false }));
                                    }
                                });
                            });
                        }
                    }
                    panel::section(ui, "秘密 · Agent 只能用，看不到");
                    ui.collapsing("批量导入", |ui| {
                        ui.label("从 .env 或 JSON 导入。保存前请核对每条配置允许访问的域名。");
                        ui.add_enabled(!busy, egui::TextEdit::multiline(&mut self.import_text)
                            .password(true).hint_text("粘贴配置").desired_rows(3).char_limit(512 * 1024));
                        line(ui, 40.0, |ui| {
                            if panel::device_action(ui, Icon::Check, "预览配置", ActionTone::Secondary, !busy && !self.import_text.trim().is_empty()).clicked() {
                                send = Some(json!({ "type": "importPreview", "text": self.import_text }));
                            }
                            if panel::device_action(ui, Icon::Folder, "选择本机文件", ActionTone::Secondary, !busy).clicked() {
                                send = Some(json!({ "type": "importFile" }));
                            }
                        });
                        if state["importPreview"]["id"].as_u64() == Some(self.import_id) {
                            for (index, row) in self.import_rows.iter_mut().enumerate() {
                                ui.push_id(index, |ui| {
                                    line(ui, 36.0, |ui| {
                                        ui.add_enabled(!busy, egui::Checkbox::new(&mut row.include, "导入"));
                                        panel::field(ui, &mut row.name, "名称", 150.0, false, !busy && row.include);
                                        panel::field(ui, &mut row.hosts, "允许域名（命令用可留空）", 220.0, false, !busy && row.include);
                                        ui.add_enabled(!busy && row.include, egui::Checkbox::new(&mut row.command, "允许在命令里用"));
                                    });
                                });
                            }
                            ui.label(RichText::new("勾选「允许在命令里用」后，可通过 link_secrets run 注入技能脚本环境变量（输出自动脱敏）。").weak());
                            line(ui, 40.0, |ui| {
                                let ready = self.import_rows.iter().any(|row| row.include) &&
                                    self.import_rows.iter().filter(|row| row.include).all(|row| !row.name.trim().is_empty() && (!row.hosts.trim().is_empty() || row.command));
                                if panel::device_action(ui, Icon::Check, "加密保存", ActionTone::Primary, !busy && ready).clicked() {
                                    let items: Vec<_> = self.import_rows.iter().map(|row| json!({ "name": row.name, "hosts": row.hosts, "command": row.command, "skip": !row.include })).collect();
                                    send = Some(json!({ "type": "secretSaveBatch", "id": self.import_id, "items": items }));
                                }
                                if panel::link_action(ui, "取消导入", ActionTone::Secondary, !busy).clicked() {
                                    send = Some(json!({ "type": "importCancel" }));
                                }
                            });
                        }
                    });
                    if state["approval"].is_object() {
                        ui.collapsing("Agent 使用审批", |ui| {
                            let allowed = state["approval"]["unattended"] == true;
                            ui.label(format!("当前默认 · {}", if allowed { "本人自有 Agent 可免逐次审批使用常规条目（请求及已放行的命令）" } else { "首次使用需确认（批准后持续生效，可随时收回）" }));
                            ui.label(RichText::new("仅适用于本人账号的自有 Agent 与常规 API 密钥/令牌（保留输出脱敏、域名限制与使用记录）。网站登录、支付和个人信息仍强制逐次确认。").weak());
                            let entries = state["secrets"].as_array().into_iter().flatten().filter(|item|
                                matches!(item["kind"].as_str(), Some("api-key" | "token" | "database" | "other")));
                            let selected = entries.clone().find(|item| item["id"].as_str() == Some(self.policy_choice.as_str()));
                            ui.add_enabled_ui(!busy, |ui| {
                                egui::ComboBox::from_id_salt("vault-policy-item").selected_text(selected.and_then(|item| item["name"].as_str()).unwrap_or("全局默认"))
                                    .show_ui(ui, |ui| {
                                        if ui.selectable_value(&mut self.policy_choice, String::new(), "全局默认").clicked() { self.policy_override = Some(allowed); }
                                        for item in entries {
                                            if ui.selectable_value(&mut self.policy_choice, item["id"].as_str().unwrap_or_default().to_string(),
                                                item["name"].as_str().unwrap_or_default()).clicked() {
                                                self.policy_override = item["unattended"].as_bool();
                                            }
                                        }
                                    });
                                if self.policy_choice.is_empty() && self.policy_override.is_none() { self.policy_override = Some(allowed); }
                                if !self.policy_choice.is_empty() { ui.radio_value(&mut self.policy_override, None, "跟随全局默认"); }
                                ui.radio_value(&mut self.policy_override, Some(false), "首次确认");
                                ui.radio_value(&mut self.policy_override, Some(true), "本人自有 Agent 使用时免逐次审批");
                            });
                            line(ui, 40.0, |ui| {
                                panel::field(ui, &mut self.policy_password, "账号密码", 200.0, true, !busy);
                                if panel::device_action(ui, Icon::Check, "保存审批设置", ActionTone::Secondary, !busy && !self.policy_password.is_empty()).clicked() {
                                    send = Some(json!({ "type": "secretApproval", "id": self.policy_choice, "unattended": self.policy_override, "password": self.policy_password }));
                                }
                            });
                        });
                    }
                    panel::card(ui, false, |ui| {
                        ui.label(RichText::new("机密保存在保险箱里。API 密钥和令牌可由灵栖代发请求，仅发给你允许的域名。网站登录、支付和个人信息的代填仍需确认。").weak().size(12.0));
                        let secrets = state["secrets"].as_array().cloned().unwrap_or_default();
                        if secrets.is_empty() { line(ui, 28.0, |ui| { ui.label(RichText::new("还没有。").weak()); }); }
                        for secret in &secrets {
                            let id = secret["id"].as_str().unwrap_or("").to_string();
                            line(ui, 32.0, |ui| {
                                ui.label(RichText::new(secret["name"].as_str().unwrap_or("")).color(colors.ink).strong());
                                let kind = secret["kind"].as_str().unwrap_or("other");
                                panel::chip(ui, KINDS.iter().find(|(key, _)| *key == kind).map_or("其它", |(_, label)| *label), Tone::Neutral);
                                let hosts: Vec<String> = secret["hosts"].as_array().cloned().unwrap_or_default().iter().filter_map(|host| host.as_str().map(str::to_string)).collect();
                                if !hosts.is_empty() { ui.label(RichText::new(format!("发给 {}", hosts.join("、"))).weak().size(12.0)); }
                                if secret["command"] == true { panel::chip(ui, "命令里可用", Tone::Warning); }
                                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                    if self.confirm_secret.as_deref() == Some(id.as_str()) {
                                        if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() { self.confirm_secret = None; }
                                        if panel::link_action(ui, "确认删除", ActionTone::Destructive, !busy).clicked() { send = Some(json!({ "type": "secretRemove", "id": id })); self.confirm_secret = None; }
                                    } else if panel::link_action(ui, "删除", ActionTone::Destructive, !busy).clicked() { self.confirm_secret = Some(id.clone()); }
                                });
                            });
                        }
                        divider(ui);
                        let previous_kind = self.secret_kind;
                        line(ui, 40.0, |ui| {
                            panel::field(ui, &mut self.secret_name, "名称，比如 openai", 170.0, false, !busy);
                            egui::ComboBox::new("secret_kind", "类别").selected_text(KINDS[self.secret_kind].1).show_ui(ui, |ui| {
                                for (index, (_, label)) in KINDS.iter().enumerate() { ui.selectable_value(&mut self.secret_kind, index, *label); }
                            });
                            if browser_secret_fields(KINDS[self.secret_kind].0).is_empty() {
                                panel::field(ui, &mut self.secret_value, "值（粘贴进来）", 260.0, true, !busy);
                            }
                        });
                        if previous_kind != self.secret_kind { self.secret_fields.clear(); self.secret_value.clear(); self.secret_command = false; }
                        let fields = browser_secret_fields(KINDS[self.secret_kind].0);
                        for (key, label) in fields {
                            line(ui, 36.0, |ui| {
                                ui.label(*label);
                                panel::field(ui, self.secret_fields.entry((*key).into()).or_default(), label, 260.0, true, !busy);
                            });
                        }
                        line(ui, 40.0, |ui| {
                            panel::field(ui, &mut self.secret_hosts, "允许的网站，比如 shop.example.test", 300.0, false, !busy);
                            if fields.is_empty() { ui.checkbox(&mut self.secret_command, "也允许在命令里用（命令能看到它）"); }
                        });
                        line(ui, 40.0, |ui| {
                            panel::field(ui, &mut self.secret_note, "备注（可不填）", 300.0, false, !busy);
                            let entered = self.secret_fields.iter().filter(|(_, value)| !value.is_empty()).collect::<std::collections::BTreeMap<_, _>>();
                            let has_value = if fields.is_empty() { !self.secret_value.is_empty() } else { !entered.is_empty() };
                            let ready = !self.secret_name.trim().is_empty() && has_value && (!self.secret_hosts.trim().is_empty() || self.secret_command);
                            if panel::device_action(ui, Icon::Check, "保存秘密", ActionTone::Primary, !busy && ready).clicked() {
                                send = Some(json!({ "type": "secretSave", "name": self.secret_name.trim(), "kind": KINDS[self.secret_kind].0, "value": self.secret_value, "fields": entered,
                                    "hosts": self.secret_hosts, "command": self.secret_command, "note": self.secret_note.trim() }));
                            }
                        });
                    });
                    let grants = state["grants"].as_array().cloned().unwrap_or_default();
                    if !grants.is_empty() {
                        panel::section(ui, "谁能用");
                        panel::card(ui, false, |ui| {
                            for grant in &grants {
                                let (secret, agent) = (grant["secret"].as_str().unwrap_or("").to_string(), grant["agent"].as_str().unwrap_or("").to_string());
                                line(ui, 30.0, |ui| {
                                    ui.label(RichText::new(format!("{} 可以使用「{}」", grant["label"].as_str().unwrap_or(&agent), grant["name"].as_str().unwrap_or(""))).color(colors.ink));
                                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                        if panel::link_action(ui, "收回", ActionTone::Destructive, !busy).clicked() { send = Some(json!({ "type": "grantRevoke", "secret": secret, "agent": agent })); }
                                    });
                                });
                            }
                        });
                    }
                    panel::section(ui, "导出 KeePass 文件");
                    panel::card(ui, false, |ui| {
                        ui.label(RichText::new("把秘密、账号记事本和做法库存成一个 KeePass 文件（KDBX 4）放进“下载”文件夹，用 KeePass、KeePassXC 等软件打开。给这个文件另设一个密码；文件里有秘密的原文，收好。输入账号密码核对本机钥匙后即可导出。").weak().size(12.0));
                        line(ui, 40.0, |ui| {
                            panel::field(ui, &mut self.export_password, "文件密码（至少 12 个字符）", 220.0, true, !busy);
                            panel::field(ui, &mut self.export_again, "再输一次", 160.0, true, !busy);
                        });
                        line(ui, 40.0, |ui| {
                            panel::field(ui, &mut self.export_account, "账号密码", 220.0, true, !busy);
                            let ready = self.export_password.chars().count() >= 12 && self.export_password == self.export_again && !self.export_account.is_empty();
                            if panel::device_action(ui, Icon::Folder, "导出", ActionTone::Secondary, !busy && ready).clicked() { send = Some(json!({ "type": "export", "password": self.export_password, "account": self.export_account })); }
                        });
                    });
                    panel::section(ui, "换救援码");
                    panel::card(ui, false, |ui| {
                        ui.label(RichText::new("觉得救援码可能被别人看到了，就换一个：旧的立刻作废。").weak().size(12.0));
                        line(ui, 40.0, |ui| {
                            if state["passwordLock"] != false && !rotation { panel::field(ui, &mut self.password, "账号密码", 260.0, true, !busy); }
                            if panel::device_action(ui, Icon::Check, "换一个救援码", ActionTone::Secondary, !busy && !self.password.is_empty()).clicked() { send = Some(json!({ "type": "rescueNew", "password": self.password })); }
                        });
                    });
                    if state["devices"]["confirmed"].is_u64() {
                        panel::section(ui, "设备清单");
                        panel::card(ui, false, |ui| {
                            line(ui, 32.0, |ui| { ui.label(RichText::new(format!("已单独确认 {} 台设备。本人登录的自有电脑无需在此重复确认。互连不会自动授予密码或密钥的使用权限。", state["devices"]["confirmed"].as_u64().unwrap_or(0))).weak().size(12.0)); });
                        });
                    }
                    let uses = state["uses"].as_array().cloned().unwrap_or_default();
                    if !uses.is_empty() {
                        panel::section(ui, "秘密的使用记录");
                        panel::card(ui, false, |ui| {
                            for (index, use_) in uses.iter().enumerate() {
                                if index > 0 { divider(ui); }
                                line(ui, 28.0, |ui| {
                                    let when = use_["at"].as_u64().map(crate::manage::ago).unwrap_or_default();
                                    let host = use_["host"].as_str().unwrap_or("");
                                    let what = match use_["mode"].as_str() {
                                        Some("run") => format!("命令：{}", use_["command"].as_str().unwrap_or("")),
                                        Some("payment") => format!("付款代填 {} · {host}", use_["amount"].as_str().unwrap_or("")),
                                        Some("fill") => format!("代填 {host}"),
                                        _ => format!("请求 {host}"),
                                    };
                                    ui.label(RichText::new(format!("{} · {}", use_["agent"].as_str().unwrap_or(""), use_["name"].as_str().unwrap_or(""))).color(colors.ink));
                                    ui.label(RichText::new(format!("{} · 在 {} · {}", what, use_["device"].as_str().unwrap_or(""), when)).weak().size(12.0));
                                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                        if use_["ok"] == true { panel::chip(ui, "用了", Tone::Success); } else { panel::chip(ui, "被拒", Tone::Warning); }
                                    });
                                });
                            }
                        });
                    }
                    panel::section(ui, "关闭保险箱");
                    panel::card(ui, false, |ui| {
                        ui.label(RichText::new("关闭后：登录换回账号密码；秘密会删掉（先导出一份）；账号记事本和做法库留在各台电脑上，照旧在电脑之间同步。别的电脑下次连上时自己忘掉钥匙。").weak().size(12.0));
                        line(ui, 40.0, |ui| {
                            panel::field(ui, &mut self.close_password, "账号密码", 220.0, true, !busy);
                            ui.checkbox(&mut self.close_ready, "已经导出了，或者不需要");
                            if panel::device_action(ui, Icon::Shield, "关闭保险箱", ActionTone::Destructive, !busy && self.close_ready && !self.close_password.is_empty()).clicked() { send = Some(json!({ "type": "close", "password": self.close_password })); }
                        });
                    });
                }
                _ => {
                    panel::card(ui, false, |ui| { line(ui, 32.0, |ui| { ui.label(RichText::new(state["reason"].as_str().unwrap_or("保险箱暂时不可用：灵栖还没连上服务器。")).weak()); }); });
                }
            }
            if state["guard"].is_object() {
                panel::section(ui, "这台 Mac 的小帮手");
                panel::card(ui, false, |ui| {
                    if state["guard"]["installed"] == true {
                        ui.label(RichText::new("已装：保险箱钥匙和秘密由一个以管理员身份运行的小帮手保管，这台 Mac 上的 Agent（哪怕能执行命令）只能用、拿不到。").weak().size(12.0));
                        line(ui, 40.0, |ui| {
                            if panel::link_action(ui, "卸载小帮手", ActionTone::Destructive, !busy).clicked() { send = Some(json!({ "type": "guardRemove" })); }
                        });
                    } else {
                        ui.label(RichText::new("在 Mac 上，灵栖和你的其它程序（包括 Agent）用同一个身份运行：能执行命令的 Agent 可以拿走保险箱钥匙。装一个以管理员身份运行的小帮手替你保管，以后 Agent 只能用、拿不到。要在 macOS 的窗口里输一次这台 Mac 的管理员密码。").weak().size(12.0));
                        line(ui, 40.0, |ui| {
                            if panel::device_action(ui, Icon::Shield, "安装小帮手", ActionTone::Secondary, !busy).clicked() { send = Some(json!({ "type": "guardInstall" })); }
                        });
                    }
                });
            }
        });
        if let Some(message) = send {
            emit(json!({ "type": "panel-action", "tab": "vault", "data": message }));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordinary_refresh_preserves_all_vault_forms() {
        let mut vault = Vault {
            secret_name: "配置".into(), secret_hosts: "api.example.com".into(), secret_note: "备注".into(),
            secret_command: true, password: "fixture".into(), approve_password: "approve".into(),
            close_password: "close".into(), export_password: "export".into(), ..Vault::default()
        };
        for message in [
            json!({"type": "state", "state": "open"}),
            json!({"type": "state", "state": "open", "busy": "saving"}),
            json!({"type": "state", "state": "open", "error": "failed"}),
            json!({"type": "state", "state": "open", "notice": "已保存 unrelated"}),
        ] { vault.line(message); }
        assert_eq!((&*vault.secret_name, &*vault.secret_hosts, &*vault.secret_note), ("配置", "api.example.com", "备注"));
        assert!(vault.secret_command);
        assert_eq!((&*vault.password, &*vault.approve_password, &*vault.close_password, &*vault.export_password),
            ("fixture", "approve", "close", "export"));
        vault.line(json!({"type": "cleared", "form": "secret"}));
        assert!(vault.secret_name.is_empty() && vault.secret_hosts.is_empty() && vault.secret_note.is_empty() && !vault.secret_command);
        assert_eq!(vault.password, "fixture");
        vault.line(json!({"type": "cleared", "form": "approve"}));
        assert!(vault.approve_password.is_empty());
        assert_eq!(vault.close_password, "close");
        vault.line(json!({"type": "cleared", "form": "close"}));
        assert!(vault.close_password.is_empty());
        assert_eq!(vault.export_password, "export");
    }

    #[test]
    fn import_preview_keeps_command_flag_across_refresh() {
        let mut vault = Vault::default();
        vault.line(json!({
            "type": "state",
            "state": "open",
            "importPreview": {
                "id": 7,
                "items": [{ "name": "mimo", "hosts": ["token-plan-cn.xiaomimimo.com"], "command": true }]
            }
        }));
        assert_eq!(vault.import_rows.len(), 1);
        assert!(vault.import_rows[0].command);
        vault.import_rows[0].command = false;
        vault.line(json!({
            "type": "state",
            "state": "open",
            "importPreview": {
                "id": 7,
                "items": [{ "name": "mimo", "hosts": ["token-plan-cn.xiaomimimo.com"], "command": true }]
            }
        }));
        assert!(!vault.import_rows[0].command);
        vault.line(json!({"type": "cleared", "form": "import"}));
        assert!(vault.import_rows.is_empty());
    }
}
