use crate::panel_style::{self as panel, ActionTone, Icon, Palette};
use egui::{Align, ComboBox, Label, Layout, RichText, Ui};
use serde_json::{json, Value};

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Kind {
    #[default]
    Codex,
    WorkMcp,
    WorkspaceAgent,
}

impl Kind {
    const OPTIONS: [Self; 3] = [Self::Codex, Self::WorkMcp, Self::WorkspaceAgent];

    fn wire_name(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::WorkMcp => "mcp-events",
            Self::WorkspaceAgent => "workspace-agent",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Codex => "Codex",
            Self::WorkMcp => "Work MCP",
            Self::WorkspaceAgent => "工作区 Agent",
        }
    }

    fn from_wire(value: &str) -> Option<Self> {
        Self::OPTIONS
            .into_iter()
            .find(|kind| kind.wire_name() == value)
    }
}

#[derive(Default)]
pub(super) struct Targets {
    adding: bool,
    kind: Kind,
    id: String,
    thread_id: String,
    port: String,
    work_token_env: String,
    agent_id: String,
    workspace_token_env: String,
}

impl Targets {
    pub(super) fn draw(
        &mut self,
        ui: &mut Ui,
        state: &Value,
        busy: bool,
    ) -> Option<(&'static str, Value)> {
        let targets = array(&state["status"]["targets"]);
        let rules = array(&state["status"]["rules"]);
        let open_form = ui
            .horizontal(|ui| {
                ui.label(RichText::new("已配置主控端").strong());
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    !self.adding && panel::action(ui, "新增主控端", true, !busy).clicked()
                })
                .inner
            })
            .inner;
        if open_form {
            self.adding = true;
        }
        let requested = if self.adding {
            self.form(ui, targets, busy)
        } else {
            None
        };

        panel::card(ui, false, |ui| {
            let mut any = false;
            let mut remove = None;
            for target in targets {
                let Some(id) = target["id"].as_str().filter(|id| valid_id(id, 64)) else {
                    continue;
                };
                if any {
                    ui.separator();
                }
                any = true;
                let kind = target["type"].as_str().unwrap_or_default();
                let linked = linked_rules(rules, id);
                if ui
                    .push_id(id, |ui| target_row(ui, id, kind, linked, busy))
                    .inner
                {
                    remove = Some(("untarget", json!({ "id": id })));
                }
            }
            if !any {
                ui.weak("暂无主控端。添加后可在事件转发中选用。");
            }
            requested.or(remove)
        })
    }

    pub(super) fn completed(&mut self, action: &str) {
        if action == "target" {
            *self = Self::default();
        }
    }

    fn form(&mut self, ui: &mut Ui, known: &[Value], busy: bool) -> Option<(&'static str, Value)> {
        let (cancel, create) = panel::card(ui, false, |ui| {
            ui.add_enabled_ui(!busy, |ui| {
                if ui.available_width() >= 420.0 {
                    ui.columns(2, |columns| {
                        text_field(
                            &mut columns[0],
                            "目标标识",
                            &mut self.id,
                            "例如 codex-local",
                        );
                        kind_field(&mut columns[1], &mut self.kind);
                    });
                } else {
                    text_field(ui, "目标标识", &mut self.id, "例如 codex-local");
                    kind_field(ui, &mut self.kind);
                }

                match self.kind {
                    Kind::Codex => {
                        text_field(
                            ui,
                            "线程 ID（可选）",
                            &mut self.thread_id,
                            "现有 Codex 线程 ID",
                        );
                        ui.weak("留空时会为每个来源会话自动创建专用线程。");
                    }
                    Kind::WorkMcp => {
                        text_field(ui, "本机监听端口", &mut self.port, "例如 8920");
                        text_field(
                            ui,
                            "密钥环境变量名",
                            &mut self.work_token_env,
                            "LINXIQ_WORK_TOKEN",
                        );
                        ui.weak("仅监听本机。密钥从此环境变量读取。");
                    }
                    Kind::WorkspaceAgent => {
                        text_field(ui, "工作区 Agent ID", &mut self.agent_id, "agtch_…");
                        text_field(
                            ui,
                            "密钥环境变量名",
                            &mut self.workspace_token_env,
                            "LINXIQ_WORKSPACE_TOKEN",
                        );
                        ui.weak("使用已发布 Agent 的 API 触发 ID。密钥从此环境变量读取。");
                    }
                }
            });

            let validated = self.params(known);
            if let Err(reason) = validated.as_ref() {
                let color = Palette::get(ui).muted;
                ui.add(Label::new(RichText::new(*reason).small().color(color)).wrap());
            }
            ui.horizontal_wrapped(|ui| {
                let create = panel::action(ui, "添加", true, !busy && validated.is_ok());
                let cancel = panel::action(ui, "取消", false, !busy).clicked();
                (cancel, create.clicked().then(|| validated.ok()).flatten())
            })
            .inner
        });
        if cancel {
            *self = Self::default();
        }
        create.map(|params| ("target", params))
    }

    fn params(&self, known: &[Value]) -> Result<Value, &'static str> {
        let id = self.id.trim();
        if !valid_id(id, 64) {
            return Err("目标标识需为 1–64 位字母、数字、短横线或下划线。");
        }
        if known.iter().any(|target| target["id"].as_str() == Some(id)) {
            return Err("该目标标识已存在。");
        }
        let kind = self.kind.wire_name();
        match self.kind {
            Kind::Codex => match self.thread_id.trim() {
                "" => Ok(json!({ "id": id, "type": kind })),
                thread_id if valid_id(thread_id, 256) => {
                    Ok(json!({ "id": id, "type": kind, "threadId": thread_id }))
                }
                _ => Err("请输入有效的 Codex 线程 ID。"),
            },
            Kind::WorkMcp => {
                let port = self.port.trim();
                let port = port
                    .parse::<u16>()
                    .ok()
                    .filter(|value| {
                        *value >= 1024 && port.bytes().all(|byte| byte.is_ascii_digit())
                    })
                    .ok_or("请输入 1024–65535 范围内的整数端口。")?;
                let env = self.work_token_env.trim();
                if !valid_token_env(env) {
                    return Err("请输入以 LINXIQ_ 开头的环境变量名。");
                }
                Ok(json!({ "id": id, "type": kind, "port": port, "tokenEnv": env }))
            }
            Kind::WorkspaceAgent => {
                let agent_id = self.agent_id.trim();
                if !agent_id
                    .strip_prefix("agtch_")
                    .is_some_and(|value| valid_id(value, 200))
                {
                    return Err("请输入以 agtch_ 开头的 API 触发 ID。");
                }
                let env = self.workspace_token_env.trim();
                if !valid_token_env(env) {
                    return Err("请输入以 LINXIQ_ 开头的环境变量名。");
                }
                Ok(json!({ "id": id, "type": kind, "agentId": agent_id, "tokenEnv": env }))
            }
        }
    }
}

fn text_field(ui: &mut Ui, label: &str, value: &mut String, hint: &str) {
    let label = ui.label(label);
    let width = ui.available_width();
    panel::field(ui, value, hint, width, false, true).labelled_by(label.id);
}

fn kind_field(ui: &mut Ui, selected: &mut Kind) {
    let label = ui.label("主控类型");
    let width = ui.available_width();
    ComboBox::from_id_salt("plugin-target-kind")
        .selected_text(selected.label())
        .width(width)
        .wrap()
        .show_ui(ui, |ui| {
            for kind in Kind::OPTIONS {
                ui.selectable_value(selected, kind, kind.label());
            }
        })
        .response
        .labelled_by(label.id);
}

fn target_row(ui: &mut Ui, id: &str, kind: &str, linked: usize, busy: bool) -> bool {
    let supported = Kind::from_wire(kind);
    let (label, icon) = match supported {
        Some(Kind::Codex) => ("Codex", Icon::Agent),
        Some(Kind::WorkMcp) => ("Work MCP", Icon::Connect),
        Some(Kind::WorkspaceAgent) => ("工作区 Agent", Icon::Browser),
        None => match kind {
            "dsh" => ("DSH", Icon::Agent),
            "webhook" => ("Webhook", Icon::Connect),
            "" => ("其他类型", Icon::Computer),
            other => (other, Icon::Computer),
        },
    };
    let mut detail = format!("{label} · {linked} 条关联规则");
    if supported.is_none() {
        detail.push_str(" · 由本机配置管理");
    }
    let labels = |ui: &mut Ui| {
        ui.add(
            Label::new(RichText::new(id).strong())
                .wrap()
                .selectable(true),
        )
        .on_hover_text(id);
        ui.add(Label::new(RichText::new(detail.as_str()).small().weak()).wrap());
    };
    let delete = |ui: &mut Ui| {
        supported.is_some()
            && panel::link_action(ui, "删除", ActionTone::Destructive, !busy)
                .on_hover_text(if linked == 0 {
                    "删除此主控端".to_owned()
                } else {
                    format!("删除此主控端，同时删除关联的 {linked} 条转发规则")
                })
                .clicked()
    };
    if ui.available_width() < 360.0 || supported.is_none() {
        return ui
            .horizontal_top(|ui| {
                panel::tile(ui, icon, false);
                ui.vertical(|ui| {
                    labels(ui);
                    delete(ui)
                })
                .inner
            })
            .inner;
    }

    ui.horizontal(|ui| {
        panel::tile(ui, icon, false);
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            let clicked = delete(ui);
            ui.with_layout(Layout::top_down(Align::Min), labels);
            clicked
        })
        .inner
    })
    .inner
}

fn array(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn linked_rules(rules: &[Value], id: &str) -> usize {
    rules
        .iter()
        .filter(|rule| rule["targetId"].as_str() == Some(id))
        .count()
}

fn valid_id(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn valid_token_env(value: &str) -> bool {
    value.strip_prefix("LINXIQ_").is_some_and(|name| {
        !name.is_empty()
            && name.len() <= 86
            && name
                .bytes()
                .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_')
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_creates_a_new_thread_when_blank() {
        let mut form = Targets {
            id: "codex-local".into(),
            ..Targets::default()
        };
        assert_eq!(
            form.params(&[]),
            Ok(json!({ "id": "codex-local", "type": "codex" }))
        );
        form.thread_id = " 019e1a01-a814-7343-84dc-bd2274a01e6e ".into();
        assert_eq!(
            form.params(&[]).unwrap()["threadId"],
            "019e1a01-a814-7343-84dc-bd2274a01e6e"
        );
        form.thread_id = "C:\\private\\thread".into();
        assert!(form.params(&[]).is_err());
    }

    #[test]
    fn work_and_workspace_use_distinct_env_fields_and_exact_payloads() {
        let mut form = Targets {
            id: "sink".into(),
            kind: Kind::WorkMcp,
            port: "8920".into(),
            work_token_env: "LINXIQ_WORK_TOKEN".into(),
            agent_id: "agtch_sample-7".into(),
            workspace_token_env: "LINXIQ_AGENT_TOKEN".into(),
            ..Targets::default()
        };
        assert_eq!(
            form.params(&[]),
            Ok(json!({
                "id": "sink", "type": "mcp-events", "port": 8920, "tokenEnv": "LINXIQ_WORK_TOKEN",
            }))
        );
        form.port = "65536".into();
        assert!(form.params(&[]).is_err());
        form.kind = Kind::WorkspaceAgent;
        assert_eq!(
            form.params(&[]),
            Ok(json!({
                "id": "sink", "type": "workspace-agent", "agentId": "agtch_sample-7", "tokenEnv": "LINXIQ_AGENT_TOKEN",
            }))
        );
        form.workspace_token_env = "sk-example-raw-token".into();
        assert!(form.params(&[]).is_err());
    }

    #[test]
    fn duplicate_targets_and_exact_rule_counts() {
        let form = Targets {
            id: "sink".into(),
            ..Targets::default()
        };
        assert!(form
            .params(array(&json!([{ "id": "sink", "type": "dsh" }])))
            .is_err());
        let rules =
            json!([{ "targetId": "sink" }, { "targetId": "sink2" }, { "targetId": "sink" }]);
        assert_eq!(linked_rules(array(&rules), "sink"), 2);
    }
}
