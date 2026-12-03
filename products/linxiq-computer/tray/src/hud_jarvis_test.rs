//! Exercise Chromium's actual DOM, the Windows composition controller and its input coordinates in
//! an off-screen test window. Run this ignored test on its own with a built HUD page.
use super::*;
use crate::hud::{
    graphics::{GraphicsRuntime, Surface},
    clear_hits, hit_proc, show_hits, Button, Global, HitMap, Model, GLOBAL,
};
use crate::hud_layout::{Plate, Rail};
use windows_sys::Win32::{Foundation::{HWND as NativeWindow, RECT as NativeRect}, Graphics::Gdi::{CreateRectRgn, DeleteObject, GetWindowRgn, PtInRegion}};
use std::{
    ptr::{null, null_mut},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use webview2_com::ExecuteScriptCompletedHandler;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

static HEARD: OnceLock<Sender<Value>> = OnceLock::new();

fn ask(home: &Path, method: &str, params: Value) -> Option<Value> {
    match method {
        "hudPage" => std::env::var_os("LINXIQ_JARVIS_TEST_PAGE")
            .and_then(|p| std::fs::read_to_string(p).ok())
            .map(Value::String)
            .or_else(|| crate::ask(home, method, params)),
        "interrupt" | "handback" => {
            HEARD
                .get()?
                .send(
                    json!({"action":method,"id":params["id"],"revision":params["revision"]}),
                )
                .ok()?;
            Some(json!({"accepted":true}))
        }
        "taskUiPaint" | "taskUiAction" | "taskUiOpen" => {
            HEARD.get()?.send(json!({"method":method,"payload":params})).ok()?;
            Some(json!({"accepted":true}))
        }
        "hudCard" => {
            HEARD.get()?.send(params).ok()?;
            Some(json!({"accepted":true}))
        }
        _ => None,
    }
}

fn until<T>(view: &mut JarvisHud, scene: &Value, mut ready: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(18);
    loop {
        unsafe {
            let mut message: MSG = std::mem::zeroed();
            while PeekMessageW(&mut message, null_mut(), 0, 0, PM_REMOVE) != 0 {
                TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
        view.update(Some(scene), (648, 216));
        assert!(!view.failed());
        if let Some(result) = ready() {
            return result;
        }
        assert!(
            Instant::now() < deadline,
            "Timed out waiting for the test WebView2"
        );
        std::thread::sleep(Duration::from_millis(8));
    }
}

unsafe fn button_position(view: &mut JarvisHud, scene: &Value, selector: &str, label: &str) -> (i32, i32, f32) {
    let deadline = Instant::now() + Duration::from_secs(7);
    let pos = loop {
        let script = format!("(()=>{{const matches=[...document.querySelectorAll('{}')].filter(b=>b.textContent.trim()==='{}');if(matches.length!==1)return null;const r=matches[0].getBoundingClientRect();return {{x:(r.x+r.width/2)*devicePixelRatio,y:(r.y+r.height/2)*devicePixelRatio,scale:devicePixelRatio}};}})()",selector,label);
        let pos = evaluate(view, scene, &script);
        if pos.is_object() { break pos; }
        assert!(Instant::now() < deadline, "visible button {label}");
    };
    (
        pos["x"].as_f64().unwrap().round() as i32,
        pos["y"].as_f64().unwrap().round() as i32,
        pos["scale"].as_f64().unwrap() as f32,
    )
}

unsafe fn evaluate(view: &mut JarvisHud, scene: &Value, script: &str) -> Value {
    let (sender, responses) = mpsc::channel();
    view.browser.as_ref().unwrap().web.ExecuteScript(
        &HSTRING::from(script),
        &ExecuteScriptCompletedHandler::create(Box::new(move |result, text| {
            result?;
            let _ = sender.send(text);
            Ok(())
        })),
    ).unwrap();
    serde_json::from_str(&until(view, scene, || responses.try_recv().ok())).unwrap()
}

unsafe fn native_click(window: NativeWindow, x: i32, y: i32) {
    let point = (x | (y << 16)) as isize;
    hit_proc(window, WM_LBUTTONDOWN, 1, point);
    hit_proc(window, WM_LBUTTONUP, 0, point);
}

#[test]
#[ignore = "requires a Windows desktop and the packaged HUD; run alone"]
fn composed_jarvis_button_dispatches_through_webview_mouse_input() {
    let home = std::env::var_os("ProgramData")
        .map(std::path::PathBuf::from)
        .unwrap()
        .join("linxiq");
    let (sender, events) = mpsc::channel();
    assert!(HEARD.set(sender).is_ok());
    assert!(GLOBAL
        .set(Global {
            model: Mutex::new(Model::default()),
            home: home.clone(),
            ask,
            pressed: Mutex::new(None)
        })
        .is_ok());
    let bounds = NativeRect { left:-30000, top:-30000, right:-29352, bottom:-29784 };
    let mut rail = Rail::new(500.0, 1);
    rail.perimeter = true;
    rail.card = Some(Plate { x:82.0,y:4.0,w:484.0,h:152.0 });
    let confirmation = rail.confirmation_button().unwrap();
    let area = |p: Plate| json!({"x":p.x,"y":p.y,"w":p.w,"h":p.h});
    let mut scene = json!({
        "perimeter":true,
        "owner":{"badge":"远控中", "status":{"x":5,"y":167,"w":200,"h":42},"buttons":[],"hint":"测试"},
        "panel":area(rail.card.unwrap()),
        "confirmation":area(confirmation),
        "card":{"token":"fixture", "type":"jarvis.confirm", "origin":"Codex", "title":"测试确认", "detail":"仅用于独立窗口验收", "answered": false}
    });
    unsafe {
        let com = windows::Win32::System::Com::CoInitializeEx(
            None,
            windows::Win32::System::Com::COINIT_APARTMENTTHREADED,
        );
        let _graphics = GraphicsRuntime::start().expect("GDI+");
        let window = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            crate::hud::wide("STATIC").as_ptr(),
            null(),
            WS_POPUP,
            -30000,
            -30000,
            648,
            216,
            null_mut(),
            null_mut(),
            null_mut(),
            null(),
        );
        assert!(!window.is_null());
        let mut pixels = Surface::new(648, 216, 1.0).unwrap();
        pixels.clear();
        pixels.web_backdrop(Plate {
            x: 0.0,
            y: 0.0,
            w: 648.0,
            h: 216.0,
        });
        assert!(pixels.present(window, -30000, -30000, 255));
        ShowWindow(window, SW_SHOWNOACTIVATE);
        let mut view = JarvisHud::new(window, &home, ask);
        let shown = until(&mut view, &scene, || events.try_recv().ok());
        assert_eq!(shown["action"], "shown");

        let input = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            crate::hud::wide("STATIC").as_ptr(), null(), WS_POPUP,
            bounds.left, bounds.top, 1, 1, null_mut(), null_mut(), null_mut(), null(),
        );
        assert!(!input.is_null());
        assert_ne!(SetLayeredWindowAttributes(input, 0, 1, LWA_ALPHA), 0);
        assert!(view.card_painted("fixture", &scene["confirmation"]));
        let (x, y, scale) = button_position(&mut view, &scene, "[data-card] button", "继续");
        let mut hits = HitMap::for_model(bounds, scale, &rail, &Model::default());
        hits.confirmation(confirmation, "fixture");
        show_hits(input, hits);
        let region = CreateRectRgn(0, 0, 0, 0);
        assert_ne!(GetWindowRgn(input, region), 0);
        assert_eq!(PtInRegion(region, x, y), 1);
        assert_eq!(PtInRegion(region, (150.0*scale) as i32, (40.0*scale) as i32), 0);
        DeleteObject(region);
        native_click(input, x, y);
        let clicked = until(&mut view, &scene, || events.try_recv().ok());
        assert_eq!(
            clicked,
            json!({"action":"continue", "token":"fixture", "renderer":"jarvis-ui"})
        );
        scene["card"] = Value::Null;
        scene["confirmation"] = Value::Null;
        scene["session"] = json!({"device":"测试电脑","master":"测试主控","help":{"id":"fixture-help","revision":2,"phase":"pending","reason":"核对测试目录"}});
        let cell = Plate { x:78.0, y:162.0, w:120.0, h:38.0 };
        rail.buttons = vec![cell];
        rail.progress = Some(Plate { x:10.0,y:165.0,w:60.0,h:38.0 });
        for (method, label, phase, revision) in [("interrupt","接管","pending",2),("handback","交还给 AI","claimed",3)] {
            let help = json!({"id":"fixture-help","revision":revision,"phase":phase,"side":if phase=="claimed" { "target" } else { "" },"reason":"核对测试目录"});
            scene["session"]["help"] = help.clone();
            scene["owner"]["buttons"] = json!([{"action":method,"label":label,"enabled":true,"rect":{"x":cell.x,"y":cell.y,"w":cell.w,"h":cell.h}}]);
            let model = Model {
                context: json!({"help":help}),
                buttons: vec![Button { action:method.into(),label:label.into(),enabled:true }],
                ..Default::default()
            };
            view.update(Some(&scene), (648,216));
            let (x, y, scale) = button_position(&mut view, &scene, "button", label);
            show_hits(input, HitMap::for_model(bounds, scale, &rail, &model));
            let region = CreateRectRgn(0, 0, 0, 0);
            assert_ne!(GetWindowRgn(input, region), 0);
            assert_eq!(PtInRegion(region,x,y), 1);
            for (left,top) in [(3.0,3.0),(300.0,7.0),(150.0,40.0),(32.0,181.0),(300.0,170.0)] {
                assert_eq!(PtInRegion(region,(left*scale) as i32,(top*scale) as i32),0);
            }
            DeleteObject(region);
            native_click(input, x, y);
            let result = until(&mut view,&scene,|| events.try_recv().ok());
            assert_eq!(result,json!({"action":method,"id":"fixture-help","revision":revision}));
            println!("WebView2 + owner input: {result}");
        }
        assert_eq!(evaluate(&mut view, &scene, "document.querySelector('.handoff button') === null"), true);
        let animated = evaluate(&mut view, &scene, "(()=>{const s=getComputedStyle(document.querySelector('.edge-frame'));return [s.animationName,s.animationDuration,s.pointerEvents]})()");
        assert_eq!(animated, json!(["hud-edge-breathe","3.2s","none"]));
        assert_eq!(evaluate(&mut view, &scene, "(()=>{const r=document.querySelector('.edge-frame').getBoundingClientRect();return r.top===0 && r.bottom===innerHeight})()"), true);
        let shell = evaluate(&mut view, &scene, "(()=>{const frame=document.querySelector('.edge-frame .j-hud-frame');const bar=document.querySelector('.session-header');return [frame.querySelectorAll('.j-hf-corner').length,!!frame.querySelector('.j-hud-bar-bot'),getComputedStyle(bar.querySelector('.j-d')).animationName,getComputedStyle(bar.querySelector('.j-tick-row')).order,bar.querySelectorAll('.j-waveform').length];})()");
        assert_eq!(shell, json!([4,true,"j-dot-march","-1",0]));
        println!("Jarvis frame and left lamps and ticks active without waveform");
        println!("WebView2 edge: {animated} reaches the viewport bottom; Win32 region: header, frame, panels, progress and empty space pass through");
        scene["session"]["help"] = Value::Null;
        scene["conversationPanel"] = json!({"x":300,"y":4,"w":340,"h":206});
        scene["session"]["conversations"] = json!([
            {"id":"photo","deviceId":"master","master":"MacBook","agent":"Codex","title":"旅行素材整理",
             "goal":"按拍摄日期归档照片","activities":[{"mode":"keyboard","app":"文件资源管理器"}]},
            {"id":"delivery","deviceId":"master","master":"MacBook","agent":"Codex","title":"交付包验收",
             "goal":"检查交付文件是否齐全","activities":[{"mode":"background","app":"Edge 浏览器"}],"plannedApps":["微信"]}
        ]);
        scene["session"]["taskCards"]=json!([{"id":"review","instance":"sample","token":"t1","fields":{"all":false},"used":[],"tree":{"title":"同名照片","slot":"panel","root":{"id":"choices","type":"row","props":{},"children":[
            {"id":"all","type":"checkbox","props":{"label":"全部","value":false}},
            {"id":"keep","type":"button","props":{"label":"保留两份","action":"keep"}}
        ]}}}]);
        scene["taskSlots"]=json!({"panel":{"x":0,"y":0,"w":275,"h":135}});
        scene["taskEpoch"]=json!("fixture-task-layout");
        let receipt=until(&mut view,&scene,||events.try_recv().ok());
        assert_eq!(receipt["method"],"taskUiPaint");
        let panel = evaluate(&mut view, &scene, "(()=>{const p=document.querySelector('.conversation-panel');const scan=p.querySelector('.j-hfc-alpha .j-hfc-scan-h');return {passive:getComputedStyle(p).pointerEvents,scan:getComputedStyle(scan).animationName,rows:[...p.querySelectorAll('.conversation-row')].map(row=>row.children.length),text:p.textContent};})()");
        assert_eq!(panel["passive"], "none");
        assert_eq!(panel["scan"], "j-scan-v");
        assert_eq!(panel["rows"], json!([2,2]));
        let panel_text = panel["text"].as_str().unwrap();
        assert!(panel_text.contains("键鼠操作") && panel_text.contains("后台操作") && panel_text.contains("Edge 浏览器") && panel_text.contains("微信"));
        let (cx,cy,factor)=button_position(&mut view,&scene,"[data-task-node] button","保留两份");
        let mut hits=HitMap::for_model(bounds,factor,&rail,&Model::default());
        for (plate,action) in view.task_buttons(&scene) {
            hits.buttons.push(crate::hud::HitButton{plate:*plate,action:action.clone(),rounded:true});
        }
        assert!(hits.at(cx,cy).is_some_and(|a|a.params["node"]=="keep"));
        assert!(hits.at((400.0*factor) as i32, (66.0*factor) as i32).is_none());
        println!("Jarvis conversation panel renders two passive rows with keyboard and background apps");
        show_hits(input,hits);
        native_click(input,cx,cy);
        let decision=until(&mut view,&scene,||events.try_recv().ok());
        assert_eq!(decision["method"],"taskUiAction");assert_eq!(decision["payload"]["node"],"keep");
        scene["session"]["conversations"] = json!([]);
        scene["session"]["watchers"] = json!([
            {"deviceId":"mac","source":"desktop","name":"MacBook","mode":"view"},
            {"deviceId":"mac","source":"desktop","name":"MacBook","mode":"view"}
        ]);
        let read_watchers = "(()=>{const p=document.querySelector('.conversation-watchers');return p&&{passive:getComputedStyle(p).pointerEvents,text:p.textContent,rows:p.querySelectorAll('.conversation-viewer').length,heading:document.querySelector('.conversation-panel-heading strong').textContent};})()";
        let deadline = Instant::now() + Duration::from_secs(5);
        let watchers = loop {
            let value = evaluate(&mut view, &scene, read_watchers);
            if !value.is_null() { break value; }
            assert!(Instant::now() < deadline, "view-only scene did not render");
        };
        assert_eq!(watchers["passive"], "none");
        assert_eq!(watchers["heading"], "远程查看");
        assert_eq!(watchers["rows"], 1);
        let watcher_text = watchers["text"].as_str().unwrap();
        assert!(watcher_text.contains("MacBook") && watcher_text.contains("2 个会话") && watcher_text.contains("仅查看"));
        println!("Jarvis view-only badge shows who watches and remains mouse transparent");
        scene["work"] = json!({"x":0,"y":0,"w":648,"h":216});
        scene["dashboard"] = json!({
            "epoch":"dashboard-test",
            "inspector":{"x":150,"y":12,"w":450,"h":197}
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        let toggle = loop {
            if let Some((_, action)) = view.dashboard_buttons(&scene).iter().find(|(_, action)| action.params["action"] == "inspect:toggle") {
                break action.params.clone();
            }
            assert!(Instant::now() < deadline, "compact dashboard did not publish its button");
            evaluate(&mut view,&scene,"!!document.querySelector('.dashboard-top')");
        };
        assert_eq!(evaluate(&mut view,&scene,"!!document.querySelector('.dashboard-content')"),false);
        view.dashboard_input(true,true,true,Some((350.0,85.0)),0);
        view.navigate_dashboard(&toggle);
        let deadline = Instant::now() + Duration::from_secs(5);
        let navigation = loop {
            if let Some((_, action)) = view.dashboard_buttons(&scene).iter().find(|(_, action)| action.params["action"] == "tab:watchers") {
                break action.params.clone();
            }
            assert!(Instant::now() < deadline, "dashboard buttons did not become available");
            evaluate(&mut view, &scene, "!!document.querySelector('.dashboard-inspector')");
        };
        view.navigate_dashboard(&navigation);
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let details = evaluate(&mut view, &scene,
                "(()=>{const root=document.querySelector('.dashboard-inspector');return [root.querySelector('h3').textContent,root.querySelector('.dashboard-content').textContent,document.querySelector('.dashboard-pointer').hidden];})()");
            if details[0] == "操作 HUD" && details[1].as_str().is_some_and(|text| text.contains("MacBook") && text.contains("仅查看会话")) {
                assert_eq!(details[2], false);
                break;
            }
            assert!(Instant::now() < deadline, "HUD cursor or viewer tab did not render");
        }
        view.dashboard_input(true,false,false,None,0);
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let details = evaluate(&mut view, &scene,
                "[document.querySelector('[data-dashboard-action=\"mode:hud\"] button')?.textContent,document.querySelector('.dashboard-pointer').hidden]");
            if details[0] == "切到 HUD" {
                assert_eq!(details[1], true);
                break;
            }
            assert!(Instant::now() < deadline, "local desktop mode was not restored");
        }
        println!("Jarvis dashboard routes native navigation in HUD mode and restores desktop mode");
        scene["taskEpoch"]=json!("new-layout");
        assert!(view.task_buttons(&scene).is_empty());
        println!("Task UI measured button and stale layout rejection: {decision}");
        clear_hits(input);
        DestroyWindow(input);
        println!("WebView2 confirmation: {clicked}");
        view.update(None, (648, 216));
        assert!(view.bounds.is_none());
        drop(view);
        DestroyWindow(window);
        if com.is_ok() {
            windows::Win32::System::Com::CoUninitialize();
        }
    }
}
