use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;

use bytes::Bytes;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, Mutex};
use webrtc::api::setting_engine::SettingEngine;
use webrtc::api::APIBuilder;
use webrtc::data_channel::data_channel_init::RTCDataChannelInit;
use webrtc::data_channel::data_channel_message::DataChannelMessage;
use webrtc::data_channel::data_channel_state::RTCDataChannelState;
use webrtc::data_channel::RTCDataChannel;
use webrtc::ice::network_type::NetworkType;
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;

const FRAME_JSON: u8 = 0x01;
const FRAME_BIN: u8 = 0x02;
const MAX_FRAME_LEN: usize = 4 * 1024 * 1024;
const DC_LOW_WATER: usize = 256 * 1024;

fn is_allowed_interface(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower == "lo" || (lower.starts_with("lo") && lower[2..].chars().all(|c| c.is_ascii_digit())) {
        return false;
    }
    const BLOCKED: &[&str] = &[
        "vethernet",
        "hyper-v",
        "wsl",
        "vmware",
        "vbox",
        "virtualbox",
        "docker",
        "br-",
        "veth",
        "clash",
        "mihomo",
        "npcap",
        "teredo",
        "isatap",
        "bluetooth",
        "awdl",
        "llw",
    ];
    if BLOCKED.iter().any(|pat| lower.contains(pat)) || name.contains("蓝牙") {
        return false;
    }
    true
}

#[derive(Deserialize)]
#[serde(tag = "t")]
enum InMsg {
    #[serde(rename = "ping")]
    Ping { req: u64 },
    #[serde(rename = "create")]
    Create {
        req: u64,
        peer: String,
        #[serde(default, rename = "iceServers")]
        ice_servers: Vec<String>,
        offer: String,
    },
    #[serde(rename = "create_offer")]
    CreateOffer {
        req: u64,
        peer: String,
        #[serde(default, rename = "iceServers")]
        ice_servers: Vec<String>,
        label: String,
        #[serde(default)]
        protocol: String,
    },
    #[serde(rename = "set_answer")]
    SetAnswer {
        req: u64,
        peer: String,
        answer: String,
    },
    #[serde(rename = "cand")]
    Candidate { peer: String, candidate: String },
    #[serde(rename = "dc.text")]
    DcText { dc: u32, text: String },
    #[serde(rename = "dc.close")]
    DcClose { dc: u32 },
    #[serde(rename = "close")]
    Close { peer: String },
}

#[derive(Serialize)]
#[serde(tag = "t")]
enum OutMsg {
    #[serde(rename = "ready")]
    Ready { version: u32 },
    #[serde(rename = "pong")]
    Pong { req: u64, version: u32 },
    #[serde(rename = "answer")]
    Answer { req: u64, peer: String, sdp: String },
    #[serde(rename = "offer")]
    Offer { req: u64, peer: String, sdp: String },
    #[serde(rename = "ack")]
    Ack { req: u64 },
    #[serde(rename = "ice")]
    Ice { peer: String, candidate: String },
    #[serde(rename = "state")]
    State { peer: String, state: String },
    #[serde(rename = "dc.open")]
    DcOpen {
        peer: String,
        dc: u32,
        label: String,
        protocol: String,
    },
    #[serde(rename = "dc.text")]
    DcText { peer: String, dc: u32, text: String },
    #[serde(rename = "dc.close")]
    DcClose { peer: String, dc: u32 },
    #[serde(rename = "dc.buffered")]
    DcBuffered { peer: String, dc: u32, amount: usize },
    #[serde(rename = "err")]
    Err {
        #[serde(skip_serializing_if = "Option::is_none")]
        req: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        peer: Option<String>,
        message: String,
    },
}

enum OutFrame {
    Json(OutMsg),
    Bin { dc: u32, data: Bytes },
}

enum DcWriteCmd {
    Text(String),
    Bin(Bytes),
    Close,
}

struct PeerSlot {
    pc: Arc<RTCPeerConnection>,
    dc_ids: Vec<u32>,
}

struct WorkerState {
    peers: Mutex<HashMap<String, PeerSlot>>,
    dc_txs: Mutex<HashMap<u32, mpsc::Sender<DcWriteCmd>>>,
    next_dc: AtomicU32,
    out_tx: mpsc::Sender<OutFrame>,
}

impl WorkerState {
    fn send_json(&self, msg: OutMsg) {
        let _ = self.out_tx.try_send(OutFrame::Json(msg));
    }

    async fn send_json_async(&self, msg: OutMsg) {
        let _ = self.out_tx.send(OutFrame::Json(msg)).await;
    }

    async fn close_peer(&self, peer_id: &str) {
        let slot = self.peers.lock().await.remove(peer_id);
        if let Some(slot) = slot {
            {
                let mut txs = self.dc_txs.lock().await;
                for dc_id in slot.dc_ids {
                    if let Some(tx) = txs.remove(&dc_id) {
                        let _ = tx.try_send(DcWriteCmd::Close);
                    }
                }
            }
            let _ = slot.pc.close().await;
        }
    }
}

fn state_label(st: RTCPeerConnectionState) -> &'static str {
    match st {
        RTCPeerConnectionState::New => "new",
        RTCPeerConnectionState::Connecting => "connecting",
        RTCPeerConnectionState::Connected => "connected",
        RTCPeerConnectionState::Disconnected => "disconnected",
        RTCPeerConnectionState::Failed => "failed",
        RTCPeerConnectionState::Closed => "closed",
        RTCPeerConnectionState::Unspecified => "unspecified",
    }
}

async fn dc_write_loop(
    state: Arc<WorkerState>,
    peer_id: String,
    dc_id: u32,
    channel: Arc<RTCDataChannel>,
    mut rx: mpsc::Receiver<DcWriteCmd>,
) {
    let mut was_high = false;
    while let Some(cmd) = rx.recv().await {
        match cmd {
            DcWriteCmd::Text(text) => {
                if let Err(err) = channel.send_text(text).await {
                    eprintln!("dc {dc_id} send_text error: {err}");
                    break;
                }
            }
            DcWriteCmd::Bin(data) => {
                if let Err(err) = channel.send(&data).await {
                    eprintln!("dc {dc_id} send bin error: {err}");
                    break;
                }
            }
            DcWriteCmd::Close => {
                let _ = channel.close().await;
                break;
            }
        }
        let amount = channel.buffered_amount().await;
        if amount > DC_LOW_WATER {
            was_high = true;
            state.send_json(OutMsg::DcBuffered {
                peer: peer_id.clone(),
                dc: dc_id,
                amount,
            });
        } else if was_high {
            was_high = false;
            state.send_json(OutMsg::DcBuffered {
                peer: peer_id.clone(),
                dc: dc_id,
                amount,
            });
        }
    }
    state.dc_txs.lock().await.remove(&dc_id);
}

async fn attach_dc_handlers(state: Arc<WorkerState>, pid: String, dc: Arc<RTCDataChannel>) {
    let dc_id = state.next_dc.fetch_add(1, Ordering::Relaxed);
    let label = dc.label().to_string();
    let protocol = dc.protocol().to_string();
    dc.set_buffered_amount_low_threshold(DC_LOW_WATER).await;

    // Dedicated per-DataChannel FIFO writer preserves strict head -> chunks -> end ordering.
    let (dc_tx, dc_rx) = mpsc::channel::<DcWriteCmd>(256);
    state.dc_txs.lock().await.insert(dc_id, dc_tx);
    if let Some(slot) = state.peers.lock().await.get_mut(&pid) {
        slot.dc_ids.push(dc_id);
    }
    tokio::spawn(dc_write_loop(
        state.clone(),
        pid.clone(),
        dc_id,
        dc.clone(),
        dc_rx,
    ));

    let opened_emitted = Arc::new(AtomicBool::new(false));
    {
        let st2 = state.clone();
        let pid2 = pid.clone();
        let label2 = label.clone();
        let proto2 = protocol.clone();
        let emitted = opened_emitted.clone();
        dc.on_open(Box::new(move || {
            let st2 = st2.clone();
            let pid2 = pid2.clone();
            let label2 = label2.clone();
            let proto2 = proto2.clone();
            let emitted = emitted.clone();
            Box::pin(async move {
                if !emitted.swap(true, Ordering::SeqCst) {
                    st2.send_json_async(OutMsg::DcOpen {
                        peer: pid2,
                        dc: dc_id,
                        label: label2,
                        protocol: proto2,
                    })
                    .await;
                }
            })
        }));
    }

    {
        let st2 = state.clone();
        let pid2 = pid.clone();
        let label2 = label.clone();
        let proto2 = protocol.clone();
        let emitted = opened_emitted.clone();
        dc.on_message(Box::new(move |msg: DataChannelMessage| {
            let st2 = st2.clone();
            let pid2 = pid2.clone();
            let label2 = label2.clone();
            let proto2 = proto2.clone();
            let emitted = emitted.clone();
            Box::pin(async move {
                if !emitted.swap(true, Ordering::SeqCst) {
                    st2.send_json_async(OutMsg::DcOpen {
                        peer: pid2.clone(),
                        dc: dc_id,
                        label: label2,
                        protocol: proto2,
                    })
                    .await;
                }
                if msg.is_string {
                    if let Ok(text) = String::from_utf8(msg.data.to_vec()) {
                        st2.send_json_async(OutMsg::DcText {
                            peer: pid2,
                            dc: dc_id,
                            text,
                        })
                        .await;
                    }
                } else {
                    let _ = st2
                        .out_tx
                        .send(OutFrame::Bin {
                            dc: dc_id,
                            data: msg.data,
                        })
                        .await;
                }
            })
        }));
    }

    // Incoming DCEP DataChannels are frequently already Open when on_data_channel fires!
    if dc.ready_state() == RTCDataChannelState::Open && !opened_emitted.swap(true, Ordering::SeqCst) {
        state
            .send_json_async(OutMsg::DcOpen {
                peer: pid.clone(),
                dc: dc_id,
                label: label.clone(),
                protocol: protocol.clone(),
            })
            .await;
    }

    {
        let st2 = state.clone();
        let pid2 = pid.clone();
        let dc_ref = dc.clone();
        dc.on_buffered_amount_low(Box::new(move || {
            let st2 = st2.clone();
            let pid2 = pid2.clone();
            let dc_ref = dc_ref.clone();
            Box::pin(async move {
                let amount = dc_ref.buffered_amount().await;
                st2.send_json_async(OutMsg::DcBuffered {
                    peer: pid2,
                    dc: dc_id,
                    amount,
                })
                .await;
            })
        }))
        .await;
    }

    {
        let st2 = state.clone();
        let pid2 = pid.clone();
        dc.on_close(Box::new(move || {
            let st2 = st2.clone();
            let pid2 = pid2.clone();
            Box::pin(async move {
                st2.dc_txs.lock().await.remove(&dc_id);
                st2.send_json_async(OutMsg::DcClose {
                    peer: pid2,
                    dc: dc_id,
                })
                .await;
            })
        }));
    }
}

async fn new_configured_pc(ice_servers: Vec<String>) -> Result<Arc<RTCPeerConnection>, webrtc::Error> {
    let mut setting = SettingEngine::default();
    setting.set_network_types(vec![NetworkType::Udp4]);
    setting.set_interface_filter(Box::new(|name| is_allowed_interface(&name)));
    let api = APIBuilder::new().with_setting_engine(setting).build();

    let mut cfg = RTCConfiguration::default();
    if !ice_servers.is_empty() {
        cfg.ice_servers = vec![RTCIceServer {
            urls: ice_servers,
            ..Default::default()
        }];
    }
    Ok(Arc::new(api.new_peer_connection(cfg).await?))
}

async fn handle_create(
    state: Arc<WorkerState>,
    req: u64,
    peer_id: String,
    ice_servers: Vec<String>,
    offer_sdp: String,
) {
    let pc = match new_configured_pc(ice_servers).await {
        Ok(pc) => pc,
        Err(err) => {
            state
                .send_json_async(OutMsg::Err {
                    req: Some(req),
                    peer: Some(peer_id),
                    message: format!("new_peer_connection: {err}"),
                })
                .await;
            return;
        }
    };

    state.close_peer(&peer_id).await;
    state.peers.lock().await.insert(
        peer_id.clone(),
        PeerSlot {
            pc: pc.clone(),
            dc_ids: Vec::new(),
        },
    );

    {
        let st = state.clone();
        let pid = peer_id.clone();
        pc.on_ice_candidate(Box::new(move |cand| {
            let st = st.clone();
            let pid = pid.clone();
            Box::pin(async move {
                if let Some(c) = cand {
                    if let Ok(init) = c.to_json() {
                        if !init.candidate.is_empty() {
                            st.send_json_async(OutMsg::Ice {
                                peer: pid,
                                candidate: init.candidate,
                            })
                            .await;
                        }
                    }
                }
            })
        }));
    }

    {
        let st = state.clone();
        let pid = peer_id.clone();
        pc.on_peer_connection_state_change(Box::new(move |s: RTCPeerConnectionState| {
            let st = st.clone();
            let pid = pid.clone();
            Box::pin(async move {
                let label = state_label(s).to_string();
                st.send_json_async(OutMsg::State {
                    peer: pid.clone(),
                    state: label,
                })
                .await;
                if matches!(
                    s,
                    RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed
                ) {
                    st.close_peer(&pid).await;
                }
            })
        }));
    }

    {
        let st = state.clone();
        let pid = peer_id.clone();
        pc.on_data_channel(Box::new(move |dc: Arc<RTCDataChannel>| {
            let st = st.clone();
            let pid = pid.clone();
            Box::pin(async move {
                attach_dc_handlers(st, pid, dc).await;
            })
        }));
    }

    let offer = match RTCSessionDescription::offer(offer_sdp) {
        Ok(o) => o,
        Err(err) => {
            state.close_peer(&peer_id).await;
            state
                .send_json_async(OutMsg::Err {
                    req: Some(req),
                    peer: Some(peer_id),
                    message: format!("invalid offer: {err}"),
                })
                .await;
            return;
        }
    };

    if let Err(err) = pc.set_remote_description(offer).await {
        state.close_peer(&peer_id).await;
        state
            .send_json_async(OutMsg::Err {
                req: Some(req),
                peer: Some(peer_id),
                message: format!("set_remote_description: {err}"),
            })
            .await;
        return;
    }

    let answer = match pc.create_answer(None).await {
        Ok(a) => a,
        Err(err) => {
            state.close_peer(&peer_id).await;
            state
                .send_json_async(OutMsg::Err {
                    req: Some(req),
                    peer: Some(peer_id),
                    message: format!("create_answer: {err}"),
                })
                .await;
            return;
        }
    };

    let sdp = answer.sdp.clone();
    if let Err(err) = pc.set_local_description(answer).await {
        state.close_peer(&peer_id).await;
        state
            .send_json_async(OutMsg::Err {
                req: Some(req),
                peer: Some(peer_id),
                message: format!("set_local_description: {err}"),
            })
            .await;
        return;
    }

    let final_sdp = pc.local_description().await.map(|d| d.sdp).unwrap_or(sdp);

    state
        .send_json_async(OutMsg::Answer {
            req,
            peer: peer_id,
            sdp: final_sdp,
        })
        .await;
}

async fn handle_create_offer(
    state: Arc<WorkerState>,
    req: u64,
    peer_id: String,
    ice_servers: Vec<String>,
    label: String,
    protocol: String,
) {
    let pc = match new_configured_pc(ice_servers).await {
        Ok(pc) => pc,
        Err(err) => {
            state
                .send_json_async(OutMsg::Err {
                    req: Some(req),
                    peer: Some(peer_id),
                    message: format!("new_peer_connection: {err}"),
                })
                .await;
            return;
        }
    };

    state.close_peer(&peer_id).await;
    state.peers.lock().await.insert(
        peer_id.clone(),
        PeerSlot {
            pc: pc.clone(),
            dc_ids: Vec::new(),
        },
    );

    {
        let st = state.clone();
        let pid = peer_id.clone();
        pc.on_ice_candidate(Box::new(move |cand| {
            let st = st.clone();
            let pid = pid.clone();
            Box::pin(async move {
                if let Some(c) = cand {
                    if let Ok(init) = c.to_json() {
                        if !init.candidate.is_empty() {
                            st.send_json_async(OutMsg::Ice {
                                peer: pid,
                                candidate: init.candidate,
                            })
                            .await;
                        }
                    }
                }
            })
        }));
    }

    {
        let st = state.clone();
        let pid = peer_id.clone();
        pc.on_peer_connection_state_change(Box::new(move |s: RTCPeerConnectionState| {
            let st = st.clone();
            let pid = pid.clone();
            Box::pin(async move {
                let st_label = state_label(s).to_string();
                st.send_json_async(OutMsg::State {
                    peer: pid.clone(),
                    state: st_label,
                })
                .await;
                if matches!(
                    s,
                    RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed
                ) {
                    st.close_peer(&pid).await;
                }
            })
        }));
    }

    let dc_init = RTCDataChannelInit {
        ordered: Some(true),
        protocol: if protocol.is_empty() {
            None
        } else {
            Some(protocol)
        },
        ..Default::default()
    };
    let dc = match pc.create_data_channel(&label, Some(dc_init)).await {
        Ok(dc) => dc,
        Err(err) => {
            state.close_peer(&peer_id).await;
            state
                .send_json_async(OutMsg::Err {
                    req: Some(req),
                    peer: Some(peer_id),
                    message: format!("create_data_channel: {err}"),
                })
                .await;
            return;
        }
    };
    attach_dc_handlers(state.clone(), peer_id.clone(), dc).await;

    let offer = match pc.create_offer(None).await {
        Ok(o) => o,
        Err(err) => {
            state.close_peer(&peer_id).await;
            state
                .send_json_async(OutMsg::Err {
                    req: Some(req),
                    peer: Some(peer_id),
                    message: format!("create_offer: {err}"),
                })
                .await;
            return;
        }
    };
    let sdp = offer.sdp.clone();
    if let Err(err) = pc.set_local_description(offer).await {
        state.close_peer(&peer_id).await;
        state
            .send_json_async(OutMsg::Err {
                req: Some(req),
                peer: Some(peer_id),
                message: format!("set_local_description: {err}"),
            })
            .await;
        return;
    }
    let final_sdp = pc.local_description().await.map(|d| d.sdp).unwrap_or(sdp);
    state
        .send_json_async(OutMsg::Offer {
            req,
            peer: peer_id,
            sdp: final_sdp,
        })
        .await;
}

async fn handle_set_answer(state: Arc<WorkerState>, req: u64, peer_id: String, answer_sdp: String) {
    let pc = state.peers.lock().await.get(&peer_id).map(|s| s.pc.clone());
    let Some(pc) = pc else {
        state
            .send_json_async(OutMsg::Err {
                req: Some(req),
                peer: Some(peer_id),
                message: "peer not found".to_string(),
            })
            .await;
        return;
    };
    let answer = match RTCSessionDescription::answer(answer_sdp) {
        Ok(a) => a,
        Err(err) => {
            state
                .send_json_async(OutMsg::Err {
                    req: Some(req),
                    peer: Some(peer_id),
                    message: format!("invalid answer: {err}"),
                })
                .await;
            return;
        }
    };
    if let Err(err) = pc.set_remote_description(answer).await {
        state
            .send_json_async(OutMsg::Err {
                req: Some(req),
                peer: Some(peer_id),
                message: format!("set_remote_description: {err}"),
            })
            .await;
        return;
    }
    state.send_json_async(OutMsg::Ack { req }).await;
}

async fn write_loop(mut rx: mpsc::Receiver<OutFrame>) {
    let mut stdout = tokio::io::stdout();
    while let Some(frame) = rx.recv().await {
        let res = match frame {
            OutFrame::Json(msg) => match serde_json::to_vec(&msg) {
                Ok(json_bytes) => {
                    let total = (1 + json_bytes.len()) as u32;
                    let mut hdr = [0u8; 5];
                    hdr[0..4].copy_from_slice(&total.to_be_bytes());
                    hdr[4] = FRAME_JSON;
                    if stdout.write_all(&hdr).await.is_ok()
                        && stdout.write_all(&json_bytes).await.is_ok()
                    {
                        stdout.flush().await
                    } else {
                        break;
                    }
                }
                Err(_) => Ok(()),
            },
            OutFrame::Bin { dc, data } => {
                let total = (1 + 4 + data.len()) as u32;
                let mut hdr = [0u8; 9];
                hdr[0..4].copy_from_slice(&total.to_be_bytes());
                hdr[4] = FRAME_BIN;
                hdr[5..9].copy_from_slice(&dc.to_be_bytes());
                if stdout.write_all(&hdr).await.is_ok() && stdout.write_all(&data).await.is_ok() {
                    stdout.flush().await
                } else {
                    break;
                }
            }
        };
        if res.is_err() {
            break;
        }
    }
}

#[tokio::main]
async fn main() {
    let (out_tx, out_rx) = mpsc::channel::<OutFrame>(512);
    let writer = tokio::spawn(write_loop(out_rx));

    let state = Arc::new(WorkerState {
        peers: Mutex::new(HashMap::new()),
        dc_txs: Mutex::new(HashMap::new()),
        next_dc: AtomicU32::new(1),
        out_tx,
    });

    state.send_json(OutMsg::Ready { version: 1 });

    let mut stdin = tokio::io::stdin();
    let mut len_buf = [0u8; 4];

    loop {
        if stdin.read_exact(&mut len_buf).await.is_err() {
            break;
        }
        let frame_len = u32::from_be_bytes(len_buf) as usize;
        if frame_len == 0 || frame_len > MAX_FRAME_LEN {
            break;
        }
        let mut body = vec![0u8; frame_len];
        if stdin.read_exact(&mut body).await.is_err() {
            break;
        }
        let kind = body[0];
        let payload = &body[1..];

        match kind {
            FRAME_JSON => {
                let msg: InMsg = match serde_json::from_slice(payload) {
                    Ok(m) => m,
                    Err(err) => {
                        state.send_json(OutMsg::Err {
                            req: None,
                            peer: None,
                            message: format!("bad json: {err}"),
                        });
                        continue;
                    }
                };
                match msg {
                    InMsg::Ping { req } => {
                        state.send_json_async(OutMsg::Pong { req, version: 1 }).await;
                    }
                    InMsg::Create {
                        req,
                        peer,
                        ice_servers,
                        offer,
                    } => {
                        let st = state.clone();
                        tokio::spawn(async move {
                            handle_create(st, req, peer, ice_servers, offer).await;
                        });
                    }
                    InMsg::CreateOffer {
                        req,
                        peer,
                        ice_servers,
                        label,
                        protocol,
                    } => {
                        let st = state.clone();
                        tokio::spawn(async move {
                            handle_create_offer(st, req, peer, ice_servers, label, protocol).await;
                        });
                    }
                    InMsg::SetAnswer { req, peer, answer } => {
                        let st = state.clone();
                        tokio::spawn(async move {
                            handle_set_answer(st, req, peer, answer).await;
                        });
                    }
                    InMsg::Candidate { peer, candidate } => {
                        let pc = state.peers.lock().await.get(&peer).map(|s| s.pc.clone());
                        if let Some(pc) = pc {
                            tokio::spawn(async move {
                                let _ = pc
                                    .add_ice_candidate(RTCIceCandidateInit {
                                        candidate,
                                        sdp_mid: Some("0".to_string()),
                                        sdp_mline_index: Some(0),
                                        username_fragment: None,
                                    })
                                    .await;
                            });
                        }
                    }
                    InMsg::DcText { dc, text } => {
                        let tx = state.dc_txs.lock().await.get(&dc).cloned();
                        if let Some(tx) = tx {
                            let _ = tx.send(DcWriteCmd::Text(text)).await;
                        }
                    }
                    InMsg::DcClose { dc } => {
                        let tx = state.dc_txs.lock().await.remove(&dc);
                        if let Some(tx) = tx {
                            let _ = tx.send(DcWriteCmd::Close).await;
                        }
                    }
                    InMsg::Close { peer } => {
                        let st = state.clone();
                        tokio::spawn(async move {
                            st.close_peer(&peer).await;
                        });
                    }
                }
            }
            FRAME_BIN => {
                if payload.len() < 4 {
                    continue;
                }
                let dc_id = u32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]);
                let data = Bytes::copy_from_slice(&payload[4..]);
                let tx = state.dc_txs.lock().await.get(&dc_id).cloned();
                if let Some(tx) = tx {
                    let _ = tx.send(DcWriteCmd::Bin(data)).await;
                }
            }
            _ => {}
        }
    }

    let peers: Vec<String> = state.peers.lock().await.keys().cloned().collect();
    for pid in peers {
        state.close_peer(&pid).await;
    }
    drop(state);
    let _ = writer.await;
}
