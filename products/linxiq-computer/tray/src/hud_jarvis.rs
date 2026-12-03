//! Jarvis UI is hosted by WebView2 in the existing HUD HWND's composition tree.
//! COM callbacks enqueue events, so a browser call cannot re-enter a mutable HUD frame.
use super::{card_event, debug, wake, Ask};
use serde_json::{json, Value};
use std::{
    path::Path,
    rc::{Rc, Weak},
    sync::mpsc::{self, Receiver, Sender},
};
use webview2_com::{
    take_pwstr, CreateCoreWebView2CompositionControllerCompletedHandler,
    CreateCoreWebView2EnvironmentCompletedHandler, Microsoft::Web::WebView2::Win32::*,
    NewWindowRequestedEventHandler, ProcessFailedEventHandler, WebMessageReceivedEventHandler,
};
use windows::{
    core::{Error, Interface, Result, HSTRING, PCWSTR, PWSTR},
    Win32::{
        Foundation::{E_FAIL, HWND, RECT},
        Graphics::DirectComposition::*,
    },
};
use windows_sys::Win32::UI::WindowsAndMessaging::IsWindowVisible;

struct Browser {
    web: ICoreWebView2,
    controller: ICoreWebView2Controller,
    _composition: ICoreWebView2CompositionController,
    device: IDCompositionDesktopDevice,
    _target: IDCompositionTarget,
    _visual: IDCompositionVisual2,
}
impl Drop for Browser {
    fn drop(&mut self) {
        unsafe {
            let _ = self.controller.Close();
        }
    }
}

enum WebEvent {
    Attached(Browser),
    Failed(String),
    Page(Value),
}

fn notify(tx: &Sender<WebEvent>, event: WebEvent) {
    if tx.send(event).is_ok() {
        wake();
    }
}

fn task_node<'a>(node: &'a Value, id: &str) -> Option<&'a Value> {
    if node["id"].as_str() == Some(id) { return Some(node); }
    node["children"].as_array()?.iter().find_map(|child| task_node(child,id))
}

fn clipped_plate(rect: &Value, area: &Value) -> Option<crate::hud_layout::Plate> {
    let number = |value: &Value, key: &str| value[key].as_f64();
    let x = number(rect, "x")?;
    let y = number(rect, "y")?;
    let start_x = number(area, "x")?;
    let start_y = number(area, "y")?;
    let left = x.max(start_x);
    let top = y.max(start_y);
    let right = (x + number(rect, "w")?).min(start_x + number(area, "w")?);
    let bottom = (y + number(rect, "h")?).min(start_y + number(area, "h")?);
    (right > left && bottom > top).then_some(crate::hud_layout::Plate {
        x: left as f32, y: top as f32, w: (right-left) as f32, h: (bottom-top) as f32,
    })
}

pub struct JarvisHud {
    hwnd: HWND,
    _lifetime: Rc<()>,
    events: Receiver<WebEvent>,
    html: Receiver<Option<String>>,
    page: Option<String>,
    browser: Option<Browser>,
    sent: Option<Value>,
    bounds: Option<RECT>,
    navigated: bool,
    ready: bool,
    rail_painted: bool,
    task_epoch: String,
    task_buttons: Vec<(crate::hud_layout::Plate, super::OwnerAction)>,
    task_shown: Vec<String>,
    dashboard_epoch: String,
    dashboard_buttons: Vec<(crate::hud_layout::Plate, super::OwnerAction)>,
    dashboard_input: Option<Value>,
    painted: Option<(String, Value)>,
    failed: bool,
    card_painted: Option<(String, Value)>,
}

impl JarvisHud {
    pub fn new(hwnd: windows_sys::Win32::Foundation::HWND, home: &Path, ask: Ask) -> Self {
        let (page_tx, html) = mpsc::channel();
        let home = home.to_owned();
        std::thread::spawn(move || {
            let page = ask(&home, "hudPage", json!({})).and_then(|v| v.as_str().map(str::to_owned));
            if page_tx.send(page).is_ok() {
                wake();
            }
        });
        let lifetime = Rc::new(());
        let (tx, events) = mpsc::channel();
        let hwnd = HWND(hwnd);
        if let Err(e) = unsafe { Self::start(hwnd, Rc::downgrade(&lifetime), tx.clone()) } {
            notify(&tx, WebEvent::Failed(e.to_string()));
        }
        Self {
            hwnd,
            _lifetime: lifetime,
            events,
            html,
            page: None,
            browser: None,
            sent: None,
            bounds: None,
            navigated: false,
            ready: false,
            rail_painted: false, task_epoch:String::new(),task_buttons:Vec::new(),task_shown:Vec::new(),
            dashboard_epoch: String::new(), dashboard_buttons: Vec::new(), dashboard_input: None,
            painted: None,
            failed: false,
            card_painted: None,
        }
    }

    unsafe fn start(hwnd: HWND, lifetime: Weak<()>, tx: Sender<WebEvent>) -> Result<()> {
        let profile = std::env::var_os("LOCALAPPDATA").ok_or_else(|| Error::from(E_FAIL))?;
        let folder = std::path::PathBuf::from(profile)
            .join("Linxiq")
            .join("hud-webview");
        #[cfg(test)]
        let folder = std::env::var_os("LINXIQ_JARVIS_TEST_USER_DATA")
            .map(std::path::PathBuf::from)
            .unwrap_or(folder);
        let folder = HSTRING::from(folder.as_os_str());
        let started = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(
            move |result, environment| {
                if lifetime.upgrade().is_none() {
                    return Ok(());
                }
                let start_controller = || -> Result<()> {
                    result?;
                    let env = environment
                        .ok_or_else(|| Error::from(E_FAIL))?
                        .cast::<ICoreWebView2Environment3>()?;
                    let events = tx.clone();
                    let created = CreateCoreWebView2CompositionControllerCompletedHandler::create(
                        Box::new(move |result, composition| {
                            let attach = || -> Result<Option<Browser>> {
                                result?;
                                let composition = composition.ok_or_else(|| Error::from(E_FAIL))?;
                                let controller = composition.cast::<ICoreWebView2Controller>()?;
                                if lifetime.upgrade().is_none() {
                                    controller.Close()?;
                                    return Ok(None);
                                }
                                match Self::attach(hwnd, composition, controller.clone(), &events) {
                                    Ok(browser) => Ok(Some(browser)),
                                    Err(error) => {
                                        let _ = controller.Close();
                                        Err(error)
                                    }
                                }
                            };
                            match attach() {
                                Ok(Some(browser)) => notify(&events, WebEvent::Attached(browser)),
                                Err(error) => notify(&events, WebEvent::Failed(error.to_string())),
                                Ok(None) => {}
                            }
                            Ok(())
                        }),
                    );
                    env.CreateCoreWebView2CompositionController(hwnd, &created)
                };
                if let Err(error) = start_controller() {
                    notify(&tx, WebEvent::Failed(error.to_string()));
                }
                Ok(())
            },
        ));
        CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), &folder, None, &started)
    }

    unsafe fn attach(
        hwnd: HWND,
        composition: ICoreWebView2CompositionController,
        controller: ICoreWebView2Controller,
        tx: &Sender<WebEvent>,
    ) -> Result<Browser> {
        let web = controller.CoreWebView2()?;
        let device: IDCompositionDesktopDevice = DCompositionCreateDevice2(None)?;
        let target = device.CreateTargetForHwnd(hwnd, true)?;
        let visual = device.CreateVisual()?;
        target.SetRoot(&visual)?;
        composition.SetRootVisualTarget(&visual)?;
        controller.SetIsVisible(false)?;
        controller
            .cast::<ICoreWebView2Controller2>()?
            .SetDefaultBackgroundColor(COREWEBVIEW2_COLOR {
                A: 0,
                R: 0,
                G: 0,
                B: 0,
            })?;
        device.Commit()?;
        let settings = web.Settings()?;
        settings.SetAreDefaultContextMenusEnabled(false)?;
        settings.SetAreDevToolsEnabled(false)?;
        settings.SetAreHostObjectsAllowed(false)?;
        settings.SetIsZoomControlEnabled(false)?;
        let mut cookie = 0;
        web.add_NewWindowRequested(
            &NewWindowRequestedEventHandler::create(Box::new(|_, args| {
                if let Some(args) = args {
                    args.SetHandled(true)?;
                }
                Ok(())
            })),
            &mut cookie,
        )?;
        let failed = tx.clone();
        web.add_ProcessFailed(
            &ProcessFailedEventHandler::create(Box::new(move |_, _| {
                notify(&failed, WebEvent::Failed("WebView2 process stopped".into()));
                Ok(())
            })),
            &mut cookie,
        )?;
        let messages = tx.clone();
        web.add_WebMessageReceived(
            &WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut raw = PWSTR::null();
                args.TryGetWebMessageAsString(&mut raw)?;
                if let Ok(event) = serde_json::from_str::<Value>(&take_pwstr(raw)) {
                    notify(&messages, WebEvent::Page(event));
                }
                Ok(())
            })),
            &mut cookie,
        )?;
        Ok(Browser {
            web,
            controller,
            _composition: composition,
            device,
            _target: target,
            _visual: visual,
        })
    }

    fn receive(&mut self, event: Value, scene: Option<&Value>) {
        match event["event"].as_str() {
            Some("ready") => self.ready = true,
            Some("rail-painted") => self.rail_painted = scene.is_some(),
            Some("dashboard-layout") => {
                let Some(scene) = scene else { return };
                let Some(epoch) = scene["dashboard"]["epoch"].as_str() else { return };
                if event["epoch"].as_str() != Some(epoch) { return; }
                let Some(revision) = event["revision"].as_u64() else { return };
                self.dashboard_epoch = epoch.to_owned();
                self.dashboard_buttons.clear();
                for item in event["buttons"].as_array().into_iter().flatten().take(30) {
                    let Some(action) = item["action"].as_str() else { continue };
                    let fixed = matches!(action, "inspect:toggle" | "tab:overview" | "tab:conversations" | "tab:cards" | "tab:watchers" |
                        "page:up" | "page:down" | "mode:hud" | "mode:desktop");
                    let card = action.strip_prefix("card:").is_some_and(|id| {
                        scene["session"]["taskCards"].as_array().is_some_and(|cards| cards.iter().any(|card| card["instance"] == id))
                    });
                    if !fixed && !card { continue; }
                    if let Some(plate) = clipped_plate(&item["rect"], &scene["dashboard"]["inspector"]) {
                        self.dashboard_buttons.push((plate, super::OwnerAction {
                            method: "hudNavigate".into(), params: json!({"action":action,"revision":revision,"epoch":epoch}),
                        }));
                    }
                }
            }
            Some("tree-layout") => {
                let Some(scene) = scene.filter(|v| v["taskEpoch"] == event["epoch"] && v["perimeter"] == true && v["session"]["local"] != true) else { return };
                let Some(cards) = scene["session"]["taskCards"].as_array() else { return };
                self.task_buttons.clear();
                self.task_shown.retain(|t| cards.iter().any(|c| c["token"].as_str()==Some(t.as_str())));
                self.task_epoch = event["epoch"].as_str().unwrap_or_default().to_owned();
                for view in event["views"].as_array().into_iter().flatten().take(12) {
                    let Some(card) = cards.iter().find(|c| c["instance"]==view["instance"] && c["token"]==view["token"]) else { continue };
                    let Some(token) = card["token"].as_str() else {continue};
                    if !self.task_shown.iter().any(|t| t==token) {
                        self.task_shown.push(token.to_owned());
                        if let Some(g)=super::GLOBAL.get(){
                            let (ask,home,params)=(g.ask,g.home.clone(),json!({"instance":card["instance"],"token":token}));
                            std::thread::spawn(move||{ask(&home,"taskUiPaint",params);});
                        }
                    }
                    let slot = &scene["taskSlots"][card["tree"]["slot"].as_str().unwrap_or("panel")];
                    for item in view["items"].as_array().into_iter().flatten().take(97) {
                        let Some(id)=item["node"].as_str() else {continue};
                        let method = if id.is_empty() { "taskUiOpen" } else {
                            let Some(node)=task_node(&card["tree"]["root"],id) else {continue};
                            if node["props"]["disabled"]==true {continue}
                            match node["type"].as_str(){Some("button"|"checkbox")=>"taskUiAction",Some("input"|"select"|"clip")=>"taskUiOpen",_=>continue}
                        };
                        let Some(plate) = clipped_plate(&item["rect"], slot) else { continue };
                        self.task_buttons.push((plate,super::OwnerAction{method:method.into(),params:json!({"instance":card["instance"],"token":token,"node":id})}));
                    }
                }
            }
            Some("paint") => {
                let Some(token) = event["token"].as_str() else { return };
                let Some(scene) = scene.filter(|v| v["card"]["token"].as_str() == Some(token)) else { return };
                let (shown, planned) = (&event["confirmation"], &scene["confirmation"]);
                let matches = shown.is_null() && planned.is_null() || ["x", "y", "w", "h"].iter().all(|&key| {
                    shown[key].as_f64().zip(planned[key].as_f64()).is_some_and(|(x, y)| x == y)
                });
                if matches { self.painted = Some((token.to_owned(), planned.clone())); }
            }
            _ => {}
        }
    }

    pub fn update(&mut self, scene: Option<&Value>, size: (i32, i32)) {
        while let Ok(event) = self.events.try_recv() {
            match event {
                WebEvent::Attached(browser) => self.browser = Some(browser),
                WebEvent::Page(event) => self.receive(event, scene),
                WebEvent::Failed(message) => {
                    #[cfg(test)]
                    eprintln!("Jarvis HUD init: {message}");
                    debug(&format!("Jarvis HUD: {message}"));
                    self.failed = true;
                }
            }
        }
        if self.failed {
            return;
        }
        if !self.navigated && self.page.is_none() {
            if let Ok(page) = self.html.try_recv() {
                self.page = page;
                if self.page.is_none() {
                    #[cfg(test)]
                    eprintln!("Jarvis HUD page unavailable");
                    self.failed = true;
                    return;
                }
            }
        }
        if let Err(error) = unsafe { self.sync(scene, size) } {
            #[cfg(test)]
            eprintln!("Jarvis HUD sync: {error}");
            debug(&format!("Jarvis HUD: {error}"));
            self.failed = true;
        } else if unsafe { IsWindowVisible(self.hwnd.0) } != 0 {
            if let Some((token, bounds)) = self.painted.take() {
                card_event(&token, "shown");
                self.card_painted = Some((token, bounds));
            }
        }
    }

    unsafe fn sync(&mut self, scene: Option<&Value>, size: (i32, i32)) -> Result<()> {
        let Some(browser) = &self.browser else {
            return Ok(());
        };
        let Some(scene) = scene else {
            if self.bounds.take().is_some() {
                browser.controller.SetIsVisible(false)?;
                if self.ready {
                    browser
                        .web
                        .PostWebMessageAsJson(windows::core::w!("null"))?;
                }
            }
            self.painted = None;
            self.rail_painted = false;
            self.card_painted = None;
            self.task_buttons.clear();self.task_epoch.clear();self.task_shown.clear();
            self.dashboard_buttons.clear();
            self.dashboard_epoch.clear();
            self.dashboard_input = None;
            self.sent = None;
            return Ok(());
        };
        let bounds = RECT {
            left: 0,
            top: 0,
            right: size.0,
            bottom: size.1,
        };
        if self.bounds != Some(bounds) {
            browser.controller.SetBounds(bounds)?;
            browser.controller.SetIsVisible(true)?;
            browser.device.Commit()?;
            self.bounds = Some(bounds);
        }
        if !self.navigated {
            if let Some(html) = self.page.take() {
                browser.web.NavigateToString(&HSTRING::from(html))?;
                self.navigated = true;
            }
        }
        if self.ready && self.sent.as_ref() != Some(scene) {
            browser
                .web
                .PostWebMessageAsJson(&HSTRING::from(scene.to_string()))?;
            self.sent = Some(scene.clone());
        }
        Ok(())
    }

    pub(super) fn task_buttons(&self, scene:&Value) -> &[(crate::hud_layout::Plate,super::OwnerAction)] {
        if scene["taskEpoch"].as_str()==Some(self.task_epoch.as_str()) { &self.task_buttons } else { &[] }
    }
    pub(super) fn dashboard_buttons(&self, scene: &Value) -> &[(crate::hud_layout::Plate, super::OwnerAction)] {
        if scene["dashboard"]["epoch"].as_str() == Some(self.dashboard_epoch.as_str()) { &self.dashboard_buttons } else { &[] }
    }
    pub(super) fn navigate_dashboard(&self, params: &Value) {
        if !self.dashboard_buttons.iter().any(|(_, action)| action.params == *params) { return; }
        if let Some(browser) = &self.browser {
            let message = HSTRING::from(json!({"hudNavigation": params}).to_string());
            unsafe { let _ = browser.web.PostWebMessageAsJson(&message); }
        }
    }
    pub(super) fn dashboard_input(&mut self, available: bool, active: bool, exclusive: bool, pointer: Option<(f32, f32)>, wheel: i32) {
        if !self.ready || self.bounds.is_none() { return; }
        let state = json!({"available":available,"active":active,"exclusive":exclusive,"pointer":pointer});
        if wheel == 0 && self.dashboard_input.as_ref() == Some(&state) { return; }
        if let Some(browser) = &self.browser {
            let data = HSTRING::from(json!({"hudInput":state,"wheel":wheel}).to_string());
            if unsafe { browser.web.PostWebMessageAsJson(&data) }.is_ok() {
                self.dashboard_input = Some(state);
            }
        }
    }
    pub fn rail_painted(&self) -> bool {
        self.rail_painted
    }
    pub fn card_painted(&self, token: &str, bounds: &Value) -> bool {
        self.card_painted.as_ref().is_some_and(|(shown, area)| shown == token && area == bounds)
    }
    pub fn failed(&self) -> bool {
        self.failed
    }
}

#[cfg(test)]
#[path = "hud_jarvis_test.rs"]
mod tests;
