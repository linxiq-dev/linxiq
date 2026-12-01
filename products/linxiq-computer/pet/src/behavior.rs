//! 小糯米's behaviour, independent of how she is drawn (the Windows window in native.rs; the macOS page has the same
//! state machine in page/pet.js): poses and the transition clips between them, what she does on her own, and what
//! she does when patted, poked, dragged, dropped or told something. The window feeds it the time and the person's
//! input and draws what it says: which frame of which clip, the bubble, the steps of a walk.
//!
//! Directions: every frame is drawn as it was made, never mirrored (her two sides differ). Which way she goes is only
//! which clip plays: `_R` clips face and move to the right of the screen, `_L` to the left; `dir` 1 is right, -1 left;
//! she appears where she stood last time and leaves by running off the screen.
//!
//! Every clip starts and ends in a base pose; poses change only through transition clips (stand↔sit↔lie, stand↔walk,
//! fall→stand, empty↔stand), so any two actions join without a jump. One task runs at a time; a new one cancels it
//! (an urgent one at once, any other after a transition clip in progress, so the pose stays right).
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

/// How big she is: her frames scaled by this (logical pixels).
pub const SIZES: [(&str, f64); 3] = [("s", 0.36), ("m", 0.45), ("l", 0.56)];
/// Where her head starts in a frame, per pose (pixels of the original frames): the bubble goes above it.
pub fn head_top(pose: &str) -> f64 {
    match pose { "sit" => 211.0, "lie" => 334.0, "lift" => 51.0, "fall" => 60.0, _ => 140.0 }
}
/// The empty strip under her feet in a frame (pixels of the original frames): meta.h − 714.
pub const FEET: f64 = 714.0;
/// Walking and running are one continuous take each, a way each (her left and right sides differ: her hair clip):
/// she turns from the front, steps on the spot, stops and turns back. A stretch in the middle repeats (Clip::cycle)
/// for as long as she goes on; each frame says how far the window moves as it comes on (Clip::moves, measured from
/// the foot on the ground: it stays put on the screen, no sliding).
fn stride_clip(dir: i32, run: bool) -> &'static str {
    match (dir > 0, run) { (true, false) => "walk_R", (false, false) => "walk_L", (true, true) => "run_R", (false, true) => "run_L" }
}
/// Falling (C2) her feet are at this row of the frame; landing (C3) touches the ground at LAND_FRAME, feet at
/// LAND_FEET, the body the same shape as falling, 148 rows lower. So the window falls until her falling feet are
/// where C3's touchdown has them (LAND_FEET − FALL_FEET under the ground line), then shows C3 from LAND_FRAME with the
/// window on the ground: nothing moves on the screen at the switch. (C3 from its first frame held her 9 frames in the
/// air above the ground, then dropped her: she seemed to hang.)
pub const FALL_FEET: f64 = 592.0;
pub const LAND_FEET: f64 = 740.0;
pub const LAND_FRAME: usize = 13;

/// Every clip of her frames (clips.json), for steps that name one.
const CLIP_IDS: &[&str] = &[
    "A1", "A2", "A3", "A9", "B6", "B7", "B8", "B9", "C1", "C2", "C3", "D1", "D13", "D2", "D3", "D4", "D7",
    "E1", "E2", "E6", "F1", "F2", "F3", "F6", "G1", "G2", "H1", "I1", "I2",
    "walk_R", "walk_L", "run_R", "run_L",
];
const IDLE: [(&str, &str); 5] = [("stand", "A1"), ("sit", "A9"), ("lie", "F3"), ("lift", "C1"), ("fall", "C2")];
/// The clip she plays most in a pose (standing, sitting or lying still): its frames are worth keeping.
pub fn idle_clip(pose: &str) -> &'static str { IDLE.iter().find(|(p, _)| *p == pose).map(|(_, c)| *c).unwrap_or("A1") }
const EDGES: [(&str, &str, &str); 6] = [
    ("stand", "sit", "B6"), ("sit", "stand", "B7"), ("sit", "lie", "B8"), ("lie", "sit", "B9"), ("fall", "stand", "C3"), ("lift", "stand", "C3"),
];

const LINES: [(&str, &[&str]); 14] = [
    ("hello", &["你好呀，我是小糯米～", "嘿嘿，我来陪你啦～", "今天也要开开心心哦！"]),
    ("back", &["你回来啦～", "等你好久啦！"]),
    ("pat", &["嘿嘿～好舒服", "再摸摸嘛～", "头发要被揉乱啦～"]),
    ("poke", &["呀！吓我一跳", "戳我干嘛啦～", "哼，不理你了", "嘿嘿，好痒～"]),
    ("talk", &["今天做了什么呀？", "我刚刚在想糯米团子是什么味道…", "工作辛苦啦，要记得休息哦", "你听，窗外好像有小鸟～", "我会一直在这里陪着你的！", "要不要一起发会儿呆？"]),
    ("dance", &["啦啦啦～", "一起跳嘛！"]),
    ("water", &["喝口水吧～", "记得喝水哦，咕嘟咕嘟～"]),
    ("move", &["坐太久啦，起来活动一下吧～", "伸个懒腰，休息一下眼睛～"]),
    ("sleepy", &["好困呀…", "呼…有点想睡了"]),
    ("sleep", &["晚安…zzz"]),
    ("wake", &["唔…我醒啦", "刚刚做了个好梦～"]),
    ("drag", &["哇啊，放我下来～", "好高好高！"]),
    ("land", &["稳稳落地！", "呼，吓死我了～"]),
    ("bye", &["拜拜，下次见～", "我先去休息啦～"]),
];

#[derive(Clone, Debug)]
pub struct Clip {
    pub start: String,
    pub end: String,
    pub looping: bool,
    pub frames: usize,
    pub fps: f64,
    /// A continuous take with a stretch that can repeat: after frame cycle.1 − 1 comes cycle.0 again (frame cycle.1
    /// looks like cycle.0), for as long as she goes on; then cycle.1 and the rest. She may also leave the stretch
    /// early, from cycle.0 or any of `exits` (frames that look like cycle.1, a step apart) straight to cycle.1: so she
    /// goes about as far as she means to, a step more or less.
    pub cycle: Option<(usize, usize)>,
    pub exits: Vec<usize>,
    /// How far the window moves as each frame comes on, in pixels of the original frames, signed (root motion).
    pub moves: Vec<f64>,
}

impl Clip {
    fn move_at(&self, frame: usize) -> f64 { self.moves.get(frame).copied().unwrap_or(0.0) }
    fn span(&self, from: usize, to: usize) -> f64 { (from..to).map(|i| self.move_at(i).abs()).sum() }
    /// How far she goes (original-frame pixels): before the cycle, after it.
    fn start_distance(&self) -> f64 { self.cycle.map(|(a, _)| self.span(1, a + 1)).unwrap_or_else(|| self.span(1, self.frames)) }
    fn end_distance(&self) -> f64 { self.cycle.map(|(_, b)| self.span(b, self.frames)).unwrap_or(0.0) }
}

/// clips.json: { w, h, clips: { id: { start, end, loop, n, fps, cycle?: [a, b], exits?: [i…], move?: [px…] } } }.
pub struct Meta {
    pub w: f64,
    pub h: f64,
    pub clips: HashMap<String, Clip>,
}

impl Meta {
    pub fn parse(value: &Value) -> Option<Meta> {
        let clips = value["clips"].as_object()?.iter().filter_map(|(id, clip)| {
            let frames = clip["n"].as_u64()? as usize;
            if frames == 0 { return None }
            let cycle = clip["cycle"].as_array().and_then(|c| Some((c.first()?.as_u64()? as usize, c.get(1)?.as_u64()? as usize)))
                .filter(|(a, b)| a < b && *b < frames);
            Some((id.clone(), Clip {
                start: clip["start"].as_str()?.to_string(), end: clip["end"].as_str()?.to_string(),
                looping: clip["loop"].as_bool() == Some(true), frames, fps: clip["fps"].as_f64().filter(|f| *f > 0.0).unwrap_or(12.0),
                exits: clip["exits"].as_array().map(|e| e.iter().filter_map(|v| v.as_u64().map(|v| v as usize)).collect()).unwrap_or_default(),
                cycle, moves: clip["move"].as_array().map(|m| m.iter().map(|v| v.as_f64().unwrap_or(0.0)).collect()).unwrap_or_default(),
            }))
        }).collect::<HashMap<_, _>>();
        Some(Meta { w: value["w"].as_f64()?, h: value["h"].as_f64()?, clips })
    }
}

/// What the window does for her, after an event or a tick.
#[derive(Debug)]
pub enum Effect {
    /// Show this frame.
    Frame { clip: String, index: usize },
    /// She moves along by `dx` (logical pixels; root motion of the frame coming on). The window stops at the screen's
    /// edges and says so (Pet::walked); `free`: she goes on past an edge (leaving), the window staying at
    /// the edge and cutting off what is past it (and saying when she is all gone: Pet::gone).
    Move { dx: f64, free: bool },
    /// Nothing of her (she left the screen, waving goodbye).
    Clear,
    Say { text: String, ms: u64 },
    Hush,
    /// Her size changed (cfg.size): the window is made again for it.
    Resize,
    /// Settings for the runtime to keep (size, reminders).
    Save(Value),
    /// She said goodbye from her own menu, or was asked to go: the window closes.
    Quit,
}

enum Step {
    Play { clip: &'static str, loops: u32 },
    /// Play a clip once from one of its frames on.
    PlayFrom { clip: &'static str, from: usize },
    /// Play a clip until the task is cancelled.
    Forever(&'static str),
    Pose(&'static str),
    SetPose(&'static str),
    Say(String, u64),
    Hush,
    /// Her idle clip for the pose, again and again, until this moment.
    IdleUntil(Instant),
    Idle(u64, u64),
    Decide,
    /// Walk (or run) a stretch: which way (None: she picks), how far (logical pixels; None: she picks).
    Walk { dir: Option<i32>, run: bool, far: Option<f64> },
    /// Play a walking clip: its cycle repeats while she goes on (Pet::cycle_choice).
    Stride(&'static str),
    /// Run off the screen, to the left (-1) or right (1) (None: the nearer edge), until she is gone.
    Leave(Option<i32>),
    WalkDone,
    SitMaybeLie,
    Sleeping(bool),
    Clear,
    Wait(Instant),
    WaitMs(u64),
    Quit,
}

struct Playing {
    clip: String,
    index: usize,
    loops_left: u32,
    next_at: Instant,
}

pub struct Walking {
    pub dir: i32,
    /// How much further she means to go (logical pixels).
    remain: f64,
    /// She reached the edge of the screen.
    blocked: bool,
    /// She may go past the screen's edges (leaving): see Effect::Move.
    pub free: bool,
    /// Leaving: she goes on until she is gone.
    leave: bool,
}

/// Debugging her clips (the debug panel, pet/debug-panel.mjs): she does only what she is told, at a speed, paused or
/// frame by frame, and nothing on her own.
pub struct Debug {
    pub paused: bool,
    pub rate: f64,
}

/// Her settings, as the runtime keeps them (settings.pet.prefs).
pub struct Config {
    pub size: String,
    pub remind_water: bool,
    pub remind_move: bool,
}

pub struct Pet {
    pub meta: Meta,
    pub cfg: Config,
    pub pose: &'static str,
    pub sleeping: bool,
    pub dragging: bool,
    pub walking: Option<Walking>,
    pub task: &'static str,
    /// Room to walk on each side (logical pixels), from the window.
    pub room: (f64, f64),
    pub debug: Option<Debug>,
    /// Why the last walk (entrance, leaving) did not happen, for the debug panel.
    note: Option<String>,
    /// The frame on screen (clip and index), for stepping through it.
    shown: Option<(String, usize)>,
    playing: Option<Playing>,
    queue: VecDeque<Step>,
    /// A task waiting for the transition clip in progress.
    pending: Option<(&'static str, Vec<Step>)>,
    last_interact: Instant,
    clicks: Vec<Instant>,
    last_water: Instant,
    last_move: Instant,
    last_remind_check: Instant,
    rng: u64,
    out: Vec<Effect>,
}

fn pose_of(name: &str) -> &'static str {
    ["stand", "sit", "lie", "walk", "lift", "fall", "empty"].into_iter().find(|p| *p == name).unwrap_or("stand")
}

impl Pet {
    pub fn new(meta: Meta, prefs: &Value, now: Instant) -> Pet {
        let size = prefs["size"].as_str().filter(|s| SIZES.iter().any(|(k, _)| k == s)).unwrap_or("m").to_string();
        let seed = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(7) | 1;
        let mut pet = Pet {
            meta, cfg: Config { size, remind_water: prefs["remindWater"].as_bool() != Some(false), remind_move: prefs["remindMove"].as_bool() != Some(false) },
            pose: "empty", sleeping: false, dragging: false, walking: None, task: "", room: (1000.0, 1000.0), debug: None, note: None, shown: None,
            playing: None, queue: VecDeque::new(), pending: None, last_interact: now, clicks: Vec::new(),
            last_water: now, last_move: now, last_remind_check: now, rng: seed, out: Vec::new(),
        };
        // Her entrance: she is there (where she stood last time), says hello and waves.
        let hello = pet.pick("hello");
        pet.run("enter", vec![Step::SetPose("stand"), Step::Say(hello, 3200), Step::Play { clip: "D7", loops: 1 }], false, now);
        pet
    }

    pub fn scale(&self) -> f64 { SIZES.iter().find(|(k, _)| *k == self.cfg.size).map(|(_, s)| *s).unwrap_or(0.45) }

    fn random(&mut self) -> f64 {
        self.rng ^= self.rng << 13; self.rng ^= self.rng >> 7; self.rng ^= self.rng << 17;
        (self.rng >> 11) as f64 / (1u64 << 53) as f64
    }
    fn between(&mut self, a: f64, b: f64) -> f64 { a + self.random() * (b - a) }
    pub fn pick(&mut self, kind: &str) -> String {
        let lines = LINES.iter().find(|(k, _)| *k == kind).map(|(_, l)| *l).unwrap_or(&["…"]);
        lines[((self.random() * lines.len() as f64) as usize).min(lines.len() - 1)].to_string()
    }
    fn weighted<T: Copy>(&mut self, list: &[(f64, T)]) -> T {
        let total: f64 = list.iter().map(|(w, _)| *w).sum();
        let mut r = self.random() * total;
        for (w, item) in list { r -= w; if r <= 0.0 { return *item } }
        list[0].1
    }
    fn idle_minutes(&self, now: Instant) -> f64 { now.duration_since(self.last_interact).as_secs_f64() / 60.0 }
    fn touch(&mut self, now: Instant) { self.last_interact = now; }

    /// The transition clips from one pose to another (shortest), or None when there is no way.
    fn path(&self, from: &str, to: &str) -> Option<Vec<&'static str>> {
        if from == to { return Some(Vec::new()) }
        let mut previous: HashMap<&str, (&str, &'static str)> = HashMap::new();
        let mut queue = VecDeque::from([from]);
        let mut seen = vec![from];
        while let Some(pose) = queue.pop_front() {
            for (a, b, clip) in EDGES { if a != pose || seen.contains(&b) { continue }
                seen.push(b); previous.insert(b, (a, clip));
                if b == to {
                    let mut out = Vec::new(); let mut at = b;
                    while let Some((p, c)) = previous.get(at) { out.insert(0, *c); at = p; }
                    return Some(out);
                }
                queue.push_back(b);
            }
        }
        None
    }

    /// A clip that must not be cut short: from one pose to another, or a walk (it ends facing the front again).
    fn is_transition(&self, clip: &str) -> bool { self.meta.clips.get(clip).map(|c| c.start != c.end || c.cycle.is_some()).unwrap_or(false) }

    /// Start a task (cancelling the one running); `urgent` interrupts even a transition clip.
    fn run(&mut self, name: &'static str, steps: Vec<Step>, urgent: bool, now: Instant) {
        self.task = name;
        self.note = None;
        self.queue.clear();
        let transitioning = self.playing.as_ref().map(|p| self.is_transition(&p.clip)).unwrap_or(false);
        if !urgent && transitioning {
            // Walking: she stops at the end of this cycle (not going all the way), then does it. Not while leaving.
            if let Some(walking) = &mut self.walking { if !walking.leave { walking.remain = 0.0 } }
            self.pending = Some((name, steps));
            return;
        }
        if urgent { self.walking = None }
        self.pending = None;
        if let Some(playing) = self.playing.take() {
            // A transition cut short counts as done: she is in its end pose.
            if let Some(clip) = self.meta.clips.get(&playing.clip) { if clip.start != clip.end { self.pose = pose_of(&clip.end) } }
        }
        self.queue.extend(steps);
        self.advance(now);
    }

    fn auto_steps(&mut self) -> Vec<Step> {
        if self.sleeping { return vec![Step::Pose("lie"), Step::Forever("F3")] }
        vec![Step::Pose("stand"), Step::Idle(7000, 15000), Step::Decide]
    }

    /// What she does next on her own.
    fn decide(&mut self, now: Instant) -> Vec<Step> {
        let idle = self.idle_minutes(now);
        if idle > 25.0 {
            self.sleeping = true;
            return vec![Step::Say(self.pick("sleep"), 3200), Step::Pose("lie"), Step::Forever("F3")];
        }
        let mut steps = if idle > 10.0 && self.random() < 0.5 {
            vec![Step::Say(self.pick("sleepy"), 3200), Step::Play { clip: "F2", loops: 2 }]
        } else {
            #[derive(Clone, Copy)]
            enum Act { Clip(&'static str, u32), Walk, Run, Sit, Dance, Talk }
            let act = self.weighted(&[
                (3.0, Act::Clip("A2", 1)), (2.0, Act::Clip("A3", 2)), (1.0, Act::Clip("E6", 1)), (1.0, Act::Clip("D13", 1)),
                (1.0, Act::Clip("F6", 1)), (if idle > 5.0 { 2.0 } else { 0.6 }, Act::Clip("F1", 1)), (2.4, Act::Walk), (0.6, Act::Run),
                (1.5, Act::Sit), (0.5, Act::Dance), (1.0, Act::Talk),
            ]);
            match act {
                Act::Clip(clip, loops) => vec![Step::Play { clip, loops }],
                Act::Walk => vec![Step::Walk { dir: None, run: false, far: None }],
                Act::Run => vec![Step::Walk { dir: None, run: true, far: None }],
                Act::Sit => vec![Step::Pose("sit"), Step::Idle(8000, 20000), Step::SitMaybeLie, Step::Pose("stand")],
                Act::Dance => self.dance(2),
                Act::Talk => self.talk("talk"),
            }
        };
        steps.extend([Step::Pose("stand"), Step::Idle(7000, 15000), Step::Decide]);
        steps
    }

    fn dance(&mut self, loops: u32) -> Vec<Step> { vec![Step::Pose("stand"), Step::Say(self.pick("dance"), 3200), Step::Play { clip: "H1", loops }] }
    fn talk(&mut self, kind: &str) -> Vec<Step> {
        let text = self.pick(kind);
        let chars = text.chars().count() as u64;
        let clip = if self.random() < 0.5 { "I1" } else { "I2" };
        vec![Step::Pose("stand"), Step::Say(text, 1200 + chars * 260), Step::Play { clip, loops: if chars > 10 { 2 } else { 1 } }]
    }

    fn start_clip(&mut self, clip: &str, loops: u32, now: Instant) -> bool { self.start_clip_at(clip, 0, loops, now) }

    fn start_clip_at(&mut self, clip: &str, from: usize, loops: u32, now: Instant) -> bool {
        let Some(info) = self.meta.clips.get(clip) else { return false };
        let fps = info.fps * self.rate();
        let index = from.min(info.frames - 1);
        self.playing = Some(Playing { clip: clip.to_string(), index, loops_left: loops.max(1), next_at: now + Duration::from_secs_f64(1.0 / fps) });
        self.shown = Some((clip.to_string(), index));
        self.out.push(Effect::Frame { clip: clip.to_string(), index });
        true
    }

    /// Run the task's steps until one plays a clip (or waits), or the task is done (then she goes on on her own).
    fn advance(&mut self, now: Instant) {
        for _ in 0..64 {
            if self.playing.is_some() { return }
            // The task is done: she goes on on her own (while debugging she holds still on the last frame).
            let Some(step) = self.queue.pop_front() else {
                if self.debug.is_some() { self.task = "debug"; return }
                self.task = "auto";
                let steps = self.auto_steps(); self.queue.extend(steps);
                continue;
            };
            match step {
                Step::Play { clip, loops } => { self.start_clip(clip, loops, now); }
                Step::PlayFrom { clip, from } => { self.start_clip_at(clip, from, 1, now); }
                Step::Forever(clip) => { if self.start_clip(clip, 1, now) { self.queue.push_front(Step::Forever(clip)) } }
                Step::Pose(target) => match self.path(self.pose, target) {
                    Some(clips) => for clip in clips.into_iter().rev() { self.queue.push_front(Step::Play { clip, loops: 1 }) },
                    None => self.pose = target,
                },
                Step::SetPose(pose) => self.pose = pose,
                Step::Say(text, ms) => self.out.push(Effect::Say { text, ms }),
                Step::Hush => self.out.push(Effect::Hush),
                Step::Idle(a, b) => { let ms = self.between(a as f64, b as f64) as u64; self.queue.push_front(Step::IdleUntil(now + Duration::from_millis(ms))) }
                Step::IdleUntil(until) => if now < until {
                    let clip = IDLE.iter().find(|(p, _)| *p == self.pose).map(|(_, c)| *c).unwrap_or("A1");
                    self.queue.push_front(Step::IdleUntil(until));
                    self.start_clip(clip, 1, now);
                },
                Step::Decide => { let steps = self.decide(now); for step in steps.into_iter().rev() { self.queue.push_front(step) } }
                Step::Walk { dir, run, far } => {
                    // The least she goes is turning, a few steps and turning back: only where there is room for it.
                    let s = self.scale();
                    let least = |pet: &Pet, d: i32| pet.meta.clips.get(stride_clip(d, run)).map(|c| (c.start_distance() + c.end_distance()) * s);
                    let fits = |pet: &Pet, d: i32| least(pet, d).map(|need| (if d > 0 { pet.room.1 } else { pet.room.0 }) > need).unwrap_or(false);
                    let first = dir.unwrap_or_else(|| if self.random() < 0.5 { 1 } else { -1 });
                    let dir = if fits(self, first) { Some(first) } else if dir.is_none() && fits(self, -first) { Some(-first) } else { None };
                    if dir.is_none() {
                        let clip = stride_clip(first, run);
                        let room = if first > 0 { self.room.1 } else { self.room.0 };
                        self.note = Some(match least(self, first) {
                            None => format!("没有 {clip} 的动作帧"),
                            Some(need) => format!("{}边地方不够：至少要 {need:.0} 点，只有 {room:.0} 点", if first > 0 { "右" } else { "左" }),
                        });
                    }
                    if let Some(dir) = dir {
                        let remain = far.unwrap_or_else(|| if run { self.between(300.0, 900.0) } else { self.between(160.0, 520.0) });
                        for step in [Step::Pose("stand"), Step::Stride(stride_clip(dir, run)), Step::WalkDone].into_iter().rev() { self.queue.push_front(step) }
                        self.walking = Some(Walking { dir, remain, blocked: false, free: false, leave: false });
                    }
                }
                Step::Stride(clip) => { self.start_clip(clip, 1, now); }
                Step::Leave(dir) => {
                    let dir = dir.unwrap_or(if self.room.0 < self.room.1 { -1 } else { 1 });
                    let clip = stride_clip(dir, true);
                    if !self.meta.clips.contains_key(clip) { self.note = Some(format!("没有 {clip} 的动作帧")) }
                    if self.meta.clips.contains_key(clip) {
                        self.walking = Some(Walking { dir, remain: f64::INFINITY, blocked: false, free: true, leave: true });
                        for step in [Step::Pose("stand"), Step::Stride(clip), Step::WalkDone].into_iter().rev() { self.queue.push_front(step) }
                    }
                }
                Step::WalkDone => self.walking = None,
                Step::SitMaybeLie => if self.idle_minutes(now) > 8.0 && self.random() < 0.5 {
                    let wake = self.pick("wake");
                    for step in [Step::Pose("lie"), Step::Idle(10000, 25000), Step::Say(wake, 3200), Step::Pose("sit")].into_iter().rev() { self.queue.push_front(step) }
                },
                Step::Sleeping(on) => self.sleeping = on,
                Step::Clear => { self.out.push(Effect::Clear) }
                Step::WaitMs(ms) => self.queue.push_front(Step::Wait(now + Duration::from_millis(ms))),
                Step::Wait(until) => if now < until { self.queue.push_front(Step::Wait(until)); return },
                Step::Quit => { self.out.push(Effect::Quit); self.queue.clear(); return }
            }
        }
    }

    fn rate(&self) -> f64 { self.debug.as_ref().map(|d| d.rate).filter(|r| *r > 0.0).unwrap_or(1.0) }
    fn paused(&self) -> bool { self.debug.as_ref().map(|d| d.paused).unwrap_or(false) }

    /// The next moment something is due (a frame, a wait), for the window's timer (nothing while paused).
    pub fn next_due(&self) -> Option<Instant> {
        if self.paused() { return None }
        if let Some(playing) = &self.playing { return Some(playing.next_at) }
        if let Some(Step::Wait(until)) = self.queue.front() { return Some(*until) }
        None
    }

    /// Time passes: frames advance, clips end, the next steps run, reminders come. Returns what to draw or do.
    pub fn tick(&mut self, now: Instant) -> Vec<Effect> {
        if self.paused() {
            // Paused (debugging): nothing moves.
        } else if self.playing.as_ref().map(|p| now >= p.next_at).unwrap_or(false) {
            self.next_frame(now);
        } else if matches!(self.queue.front(), Some(Step::Wait(until)) if now >= *until) {
            self.queue.pop_front();
            self.advance(now);
        }
        // Reminders: water every 40 minutes, a stretch every 60 (not while she sleeps or is busy; made up for later).
        if now.duration_since(self.last_remind_check) >= Duration::from_secs(20) {
            self.last_remind_check = now;
            if !self.dragging && self.task == "auto" && !self.sleeping && self.debug.is_none() {
                if self.cfg.remind_water && now.duration_since(self.last_water) > Duration::from_secs(40 * 60) { self.last_water = now; self.remind("water", now) }
                else if self.cfg.remind_move && now.duration_since(self.last_move) > Duration::from_secs(60 * 60) { self.last_move = now; self.remind("move", now) }
            }
        }
        std::mem::take(&mut self.out)
    }

    /// The clip on screen goes on a frame: round its cycle again or on, to its end (then the next steps run).
    fn next_frame(&mut self, now: Instant) {
        let Some(playing) = self.playing.as_ref() else { return };
        let clip = self.meta.clips.get(&playing.clip).cloned();
        let fps = clip.as_ref().map(|c| c.fps).unwrap_or(12.0) * self.rate();
        let step = Duration::from_secs_f64(1.0 / fps);
        // Behind by more than a frame (a busy moment): go on from now rather than racing to catch up.
        let next_at = if now - playing.next_at > step { now + step } else { playing.next_at + step };
        let (frames, looping) = clip.as_ref().map(|c| (c.frames, c.looping)).unwrap_or((1, false));
        let mut index = playing.index + 1;
        // Which frame's root motion this step takes: going round the cycle again, cycle.0 comes on where cycle.1
        // would have (they look alike), so it moves as cycle.1 does.
        let mut motion = index;
        // Leaving it early, cycle.1 comes on where that frame would have.
        if let Some(c) = &clip {
            if let (Some((a, b)), Some(go_on)) = (c.cycle, self.cycle_choice(c, index)) {
                if index == b && go_on { index = a; motion = b } else if index != b && !go_on { index = b }
            }
        }
        let Some(playing) = self.playing.as_mut() else { return };
        playing.next_at = next_at;
        let mut finished = false;
        if index >= frames {
            if looping && playing.loops_left > 1 { playing.loops_left -= 1; index = 0; motion = 0 }
            else { finished = true }
        }
        if finished {
            // It stops on its last frame; she is in its end pose.
            self.playing = None;
            if let Some(clip) = clip { self.pose = pose_of(&clip.end) }
            if let Some((task, steps)) = self.pending.take() { self.task = task; self.queue.clear(); self.queue.extend(steps); self.walking = None }
            self.advance(now);
        } else {
            playing.index = index;
            let name = playing.clip.clone();
            if let Some(clip) = &clip { self.root_motion(clip, motion) }
            self.shown = Some((name.clone(), index));
            self.out.push(Effect::Frame { clip: name, index });
        }
    }

    /// The window moves her as a frame comes on (its root motion).
    fn root_motion(&mut self, clip: &Clip, frame: usize) {
        let dx = clip.move_at(frame);
        if dx == 0.0 { return }
        let free = self.walking.as_ref().map(|w| w.free).unwrap_or(false);
        self.out.push(Effect::Move { dx: dx * self.scale(), free });
    }

    /// Coming to frame `at` of a walking clip: at cycle.1, round again? At cycle.0 or an exit, go on in the cycle
    /// (or leave it for cycle.1)? Leaving the screen: round until she is gone. Walking: on while there is more than the
    /// stopping and half the way to the next such frame to go, and room ahead for that and the stopping. None when
    /// `at` is no such frame, or she is not walking (a clip played while debugging: straight through, as taken).
    fn cycle_choice(&self, clip: &Clip, at: usize) -> Option<bool> {
        let (a, b) = clip.cycle?;
        let is_exit = at == a || clip.exits.contains(&at);
        if at != b && !is_exit { return None }
        let walking = self.walking.as_ref()?;
        if walking.leave { return Some(true) }
        if walking.blocked { return Some(false) }
        let from = if at == b { a } else { at };
        let next = clip.exits.iter().copied().filter(|e| *e > from && *e < b).min().unwrap_or(b);
        let s = self.scale();
        let (step, stop) = (clip.span(from + 1, next + 1) * s, clip.end_distance() * s);
        let ahead = if walking.dir > 0 { self.room.1 } else { self.room.0 };
        Some(walking.remain > stop + step * 0.5 && (walking.free || ahead > step + stop))
    }

    fn remind(&mut self, kind: &str, now: Instant) {
        self.sleeping = false;
        let text = self.pick(kind);
        let clip = if kind == "water" { "G1" } else { "G2" };
        self.run("remind", vec![Step::Pose("stand"), Step::Say(text, 5000), Step::Play { clip, loops: 1 }], false, now);
    }

    /// The window moved her (Effect::Move) this far (logical pixels), and whether she reached the screen's edge.
    pub fn walked(&mut self, distance: f64, blocked: bool) {
        if let Some(walking) = &mut self.walking { walking.remain -= distance.abs(); if blocked { walking.blocked = true } }
    }
    /// Leaving, she is past the screen's edge, all of her: the rest of her task goes on without the rest of the run.
    pub fn gone(&mut self, now: Instant) -> Vec<Effect> {
        if self.walking.as_ref().map(|w| w.leave).unwrap_or(false) {
            self.walking = None;
            self.playing = None;
            self.pose = "empty";
            self.advance(now);
        }
        std::mem::take(&mut self.out)
    }
    /// Whether she may be past the screen's edges now (leaving); otherwise the window brings her back.
    pub fn past_edges(&self) -> bool { self.walking.as_ref().map(|w| w.free).unwrap_or(false) }

    // ── The person ────────────────────────────────────────────────────────────────────────────────────────────

    /// A click on her at (x, y) of her frame, in original-frame pixels.
    pub fn click(&mut self, _x: f64, y: f64, now: Instant) -> Vec<Effect> {
        self.touch(now);
        self.clicks.retain(|at| now.duration_since(*at) < Duration::from_secs(3));
        self.clicks.push(now);
        if self.sleeping || self.pose == "lie" {
            self.sleeping = false;
            let wake = self.pick("wake");
            self.run("wake", vec![Step::Say(wake, 3200), Step::Pose("stand"), Step::Play { clip: "F6", loops: 1 }], false, now);
        } else if self.pose == "sit" {
            let poke = self.pick("poke");
            self.run("poke-sit", vec![Step::Say(poke, 3200), Step::Play { clip: "A9", loops: 1 }], false, now);
        } else {
            let mut steps = vec![Step::Pose("stand")];
            if self.clicks.len() >= 4 {
                self.clicks.clear();
                steps.extend([Step::Say("哼！再戳我就生气啦".into(), 3200), Step::Play { clip: "D3", loops: 1 }]);
            } else if y < head_top("stand") + 280.0 {
                let pat = self.pick("pat");
                steps.extend([Step::Say(pat, 3200), Step::Play { clip: "D2", loops: 1 }]);
            } else {
                let clip = self.weighted(&[(3.0, "D1"), (2.0, "D4"), (1.5, "E2"), (1.5, "E1"), (1.0, "D3")]);
                let poke = self.pick("poke");
                steps.extend([Step::Say(poke, 3200), Step::Play { clip, loops: 1 }]);
            }
            self.run("poke", steps, false, now);
        }
        std::mem::take(&mut self.out)
    }

    pub fn double_click(&mut self, now: Instant) -> Vec<Effect> {
        self.touch(now);
        let hello = self.pick("hello");
        self.run("greet", vec![Step::Sleeping(false), Step::Pose("stand"), Step::Say(hello, 3200), Step::Play { clip: "D7", loops: 1 }], false, now);
        std::mem::take(&mut self.out)
    }

    /// Picked up: she dangles until let go.
    pub fn drag_start(&mut self, now: Instant) -> Vec<Effect> {
        self.touch(now);
        self.dragging = true; self.sleeping = false; self.walking = None;
        let text = self.pick("drag");
        self.run("drag", vec![Step::SetPose("lift"), Step::Say(text, 2000), Step::Forever("C1")], true, now);
        std::mem::take(&mut self.out)
    }
    pub fn drag_end(&mut self) { self.dragging = false; }

    pub fn falling(&mut self, now: Instant) -> Vec<Effect> {
        self.run("fall", vec![Step::SetPose("fall"), Step::Forever("C2")], true, now);
        std::mem::take(&mut self.out)
    }
    /// On the ground again, after a fall from `height` (logical pixels). The window fell to LAND_FEET − FALL_FEET under
    /// the ground line and is put back on it: C3 goes on from its touchdown frame.
    pub fn landed(&mut self, height: f64, now: Instant) -> Vec<Effect> {
        if self.pose != "lift" && self.pose != "fall" { return Vec::new() }
        let mut steps = vec![Step::SetPose("fall"), Step::PlayFrom { clip: "C3", from: LAND_FRAME }];
        if height > 80.0 { let land = self.pick("land"); steps.push(Step::Say(land, 3200)) }
        self.run("land", steps, true, now);
        std::mem::take(&mut self.out)
    }

    /// The runtime has her say something (an Agent operates this computer, …): a bubble, and she talks if she stands.
    pub fn say(&mut self, text: &str, ms: Option<u64>, now: Instant) -> Vec<Effect> {
        let text: String = text.chars().take(80).collect();
        if text.is_empty() { return Vec::new() }
        let chars = text.chars().count() as u64;
        self.out.push(Effect::Say { text, ms: ms.unwrap_or(1500 + chars * 220) });
        if !self.dragging && !self.sleeping && self.pose == "stand" && self.task == "auto" {
            self.run("say", vec![Step::Play { clip: "I1", loops: 1 }], false, now);
        }
        std::mem::take(&mut self.out)
    }

    /// A command: from her menu, or the runtime's act (greet · talk · dance · walk · sit-toggle · sleep-toggle · bye).
    pub fn command(&mut self, command: &str, now: Instant) -> Vec<Effect> {
        self.touch(now);
        if let Some(size) = command.strip_prefix("size:") {
            if SIZES.iter().any(|(k, _)| *k == size) {
                self.cfg.size = size.to_string();
                self.out.push(Effect::Save(serde_json::json!({ "size": size })));
                self.out.push(Effect::Resize);
            }
            return std::mem::take(&mut self.out);
        }
        match command {
            "greet" => return self.double_click(now),
            "talk" => { let steps = self.talk("talk"); self.run("talk", steps, false, now) }
            "dance" => { let steps = self.dance(3); self.run("dance", steps, false, now) }
            "walk" => self.run("walk", vec![Step::Walk { dir: None, run: false, far: None }], false, now),
            "run" => self.run("walk", vec![Step::Walk { dir: None, run: true, far: None }], false, now),
            "sit-toggle" => {
                let steps = if self.pose == "sit" { vec![Step::Sleeping(false), Step::Pose("stand")] } else { vec![Step::Sleeping(false), Step::Pose("sit"), Step::Forever("A9")] };
                self.run("sit", steps, false, now)
            }
            "sleep-toggle" => {
                if self.sleeping || self.pose == "lie" { return self.click(0.0, 1000.0, now) }
                self.sleeping = true;
                let text = self.pick("sleep");
                self.run("sleep", vec![Step::Say(text, 3200), Step::Pose("lie"), Step::Forever("F3")], false, now)
            }
            "remind-water" => { self.cfg.remind_water = !self.cfg.remind_water; self.out.push(Effect::Save(serde_json::json!({ "remindWater": self.cfg.remind_water }))) }
            "remind-move" => { self.cfg.remind_move = !self.cfg.remind_move; self.out.push(Effect::Save(serde_json::json!({ "remindMove": self.cfg.remind_move }))) }
            "bye" => {
                let text = self.pick("bye");
                // She waves and runs off the screen (to the nearer edge).
                self.run("bye", vec![Step::Sleeping(false), Step::Pose("stand"), Step::Say(text, 2500), Step::Play { clip: "D7", loops: 1 },
                    Step::Hush, Step::Leave(None), Step::Clear, Step::WaitMs(300), Step::Quit], true, now)
            }
            _ => {}
        }
        std::mem::take(&mut self.out)
    }

    // ── Debugging (the debug panel) ─────────────────────────────────────────────────────────────────────────────

    /// Play a clip: by the transition clips to its first pose (or straight, `raw`), once or until told otherwise.
    pub fn debug_play(&mut self, clip: &str, looping: bool, raw: bool, now: Instant) -> Vec<Effect> {
        let Some((name, info)) = self.meta.clips.get_key_value(clip).map(|(k, v)| (k.clone(), v.clone())) else { return Vec::new() };
        let debug = self.debug.get_or_insert(Debug { paused: false, rate: 1.0 });
        debug.paused = false;
        self.walking = None; self.sleeping = false;
        // A clip of the fixed table (the steps take 'static names): the clip's own name from the table.
        let Some(id) = CLIP_IDS.iter().copied().find(|id| *id == name) else {
            return Vec::new();
        };
        let start = pose_of(&info.start);
        let mut steps = vec![if raw { Step::SetPose(start) } else { Step::Pose(start) }];
        steps.push(if looping { Step::Forever(id) } else { Step::Play { clip: id, loops: 1 } });
        self.run("debug", steps, true, now);
        std::mem::take(&mut self.out)
    }

    pub fn debug_pause(&mut self, paused: bool, now: Instant) -> Vec<Effect> {
        let debug = self.debug.get_or_insert(Debug { paused: false, rate: 1.0 });
        debug.paused = paused;
        // Going on: the next frame a frame's time from now, not at once for all the paused time.
        if !paused {
            let rate = self.rate();
            if let Some(playing) = &mut self.playing {
                let fps = self.meta.clips.get(&playing.clip).map(|c| c.fps).unwrap_or(12.0) * rate;
                playing.next_at = now + Duration::from_secs_f64(1.0 / fps);
            }
        }
        std::mem::take(&mut self.out)
    }

    /// One frame on or back (pausing first), within the clip on screen.
    pub fn debug_step(&mut self, delta: i64, now: Instant) -> Vec<Effect> {
        self.debug.get_or_insert(Debug { paused: true, rate: 1.0 }).paused = true;
        let Some((clip, index)) = self.shown.clone() else { return Vec::new() };
        let frames = self.meta.clips.get(&clip).map(|c| c.frames).unwrap_or(1) as i64;
        let index = (index as i64 + delta).rem_euclid(frames) as usize;
        match &mut self.playing {
            Some(playing) if playing.clip == clip => playing.index = index,
            _ => self.playing = Some(Playing { clip: clip.clone(), index, loops_left: 1, next_at: now }),
        }
        self.shown = Some((clip.clone(), index));
        self.out.push(Effect::Frame { clip, index });
        std::mem::take(&mut self.out)
    }

    /// Walk (or run) a stretch one way (1 right, -1 left): turning, stepping and turning back, the window moving.
    pub fn debug_walk(&mut self, dir: i32, run: bool, far: Option<f64>, now: Instant) -> Vec<Effect> {
        self.debug.get_or_insert(Debug { paused: false, rate: 1.0 }).paused = false;
        self.run("debug", vec![Step::Walk { dir: Some(if dir < 0 { -1 } else { 1 }), run, far }], true, now);
        std::mem::take(&mut self.out)
    }

    /// Run off the screen one way (she is gone then: the panel's "back to the middle" brings her back).
    pub fn debug_leave(&mut self, dir: i32, now: Instant) -> Vec<Effect> {
        self.debug.get_or_insert(Debug { paused: false, rate: 1.0 }).paused = false;
        let dir = if dir < 0 { -1 } else { 1 };
        if !self.meta.clips.contains_key(stride_clip(dir, true)) {
            self.note = Some(format!("没有 {} 的动作帧", stride_clip(dir, true)));
            return std::mem::take(&mut self.out);
        }
        self.run("debug", vec![Step::Pose("stand"), Step::Leave(Some(dir)), Step::Clear], true, now);
        std::mem::take(&mut self.out)
    }

    /// Back in the middle of the screen (the window moved her): standing, shown again (after leaving, too).
    pub fn debug_home(&mut self, now: Instant) -> Vec<Effect> {
        self.debug.get_or_insert(Debug { paused: false, rate: 1.0 }).paused = false;
        self.run("debug", vec![Step::SetPose("stand"), Step::Play { clip: idle_clip("stand"), loops: 1 }], true, now);
        std::mem::take(&mut self.out)
    }

    pub fn debug_rate(&mut self, rate: f64) { self.debug.get_or_insert(Debug { paused: false, rate: 1.0 }).rate = rate.clamp(0.05, 4.0); }

    /// Done debugging: she goes on on her own.
    pub fn debug_off(&mut self, now: Instant) -> Vec<Effect> {
        self.debug = None;
        self.run("auto", Vec::new(), true, now);
        std::mem::take(&mut self.out)
    }

    /// For the menu and for troubleshooting.
    pub fn state(&self) -> Value {
        serde_json::json!({ "pose": self.pose, "task": self.task, "clip": self.playing.as_ref().map(|p| p.clip.clone()),
            "frame": self.playing.as_ref().map(|p| p.index), "sleeping": self.sleeping, "size": self.cfg.size,
            "remindWater": self.cfg.remind_water, "remindMove": self.cfg.remind_move,
            "frames": self.shown.as_ref().and_then(|(c, _)| self.meta.clips.get(c)).map(|c| c.frames),
            "shown": self.shown.as_ref().map(|(c, i)| json!([c, i])),
            "debug": self.debug.as_ref().map(|d| json!({ "paused": d.paused, "rate": d.rate })), "note": self.note })
    }
}
