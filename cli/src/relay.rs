use axum::{
    body::Body,
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    http::{header, Request, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use futures_util::{SinkExt, StreamExt};
use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot, Mutex, RwLock};
use tokio::task::JoinHandle;

use crate::config::{
    backup_path_for, cleanup_stale_temp_files, constant_time_eq, load_or_create_relay_token,
    now_rfc3339_utc, now_unix_millis, quarantine_corrupt_file, random_hex, verify_hmac_hex,
    ConfigError, PairedBrowser, PairedStore, PondPaths, PublicPairedBrowser, StoreLoadOutcome,
};
use crate::protocol::{
    generate_pairing_code, normalize_pairing_code, ActivityEntry, CommandRequest, CommandResponse,
    ConnectedBrowserInfo, ExtToRelay, PairDefaultRequest, PairDefaultResponse, PairListResponse,
    PairRevokeRequest, PairStartResponse, RelayToExt, StatusResponse,
};

const MAX_PAIR_ATTEMPTS: u32 = 5;
const PAIR_TTL_SECS: u64 = 600;
const ACTIVITY_CAP: usize = 100;
const WS_PING_INTERVAL_SECS: u64 = 15;
const WS_LIVENESS_TIMEOUT_SECS: u64 = 45;
const WS_MAX_FRAME_BYTES: usize = 34 * 1024 * 1024;

struct NoDelayTcpListener(TcpListener);

impl axum::serve::Listener for NoDelayTcpListener {
    type Io = TcpStream;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        loop {
            match self.0.accept().await {
                Ok((stream, addr)) => {
                    let _ = stream.set_nodelay(true);
                    return (stream, addr);
                }
                Err(_) => {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            }
        }
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        self.0.local_addr()
    }
}

struct PendingPair {
    code: String,
    expires_at: Instant,
    failed_attempts: u32,
}

struct ConnectedBrowser {
    conn_id: String,
    info: ConnectedBrowserInfo,
    last_active_ms: AtomicU64,
    tx: mpsc::UnboundedSender<RelayToExt>,
    disconnect_tx: Option<oneshot::Sender<()>>,
}

struct BrowserSessionMeta {
    browser_id: String,
    conn_id: String,
    browser_name: String,
    extension_version: String,
    connected_at: String,
    last_active_ms: u64,
}

struct PendingCommand {
    conn_id: String,
    tx: oneshot::Sender<CommandResponse>,
}

type SharedRelay = Arc<RelayInnerState>;

struct RelayInnerState {
    relay_token: String,
    paths: PondPaths,
    boot_at: Instant,
    cmd_seq: AtomicU64,
    port: RwLock<u16>,
    pending_pair: RwLock<Option<PendingPair>>,
    paired_store_lock: Mutex<()>,
    default_browser_id: RwLock<Option<String>>,
    live_last_seen: RwLock<HashMap<String, String>>,
    browsers: RwLock<HashMap<String, ConnectedBrowser>>,
    pending_cmds: RwLock<HashMap<String, PendingCommand>>,
    activity_log: RwLock<VecDeque<ActivityEntry>>,
    shutdown_tx: RwLock<Option<oneshot::Sender<()>>>,
}

impl RelayInnerState {
    fn elapsed_ms(&self) -> u64 {
        self.boot_at.elapsed().as_millis() as u64
    }

    fn next_cmd_id(&self) -> String {
        let seq = self.cmd_seq.fetch_add(1, Ordering::Relaxed) + 1;
        format!("c-{seq}")
    }

    async fn fail_pending_for_conn(&self, conn_id: &str, reason: &str) {
        let mut pending = self.pending_cmds.write().await;
        let dead_keys: Vec<String> = pending
            .iter()
            .filter(|(_, entry)| entry.conn_id == conn_id)
            .map(|(k, _)| k.clone())
            .collect();
        for key in dead_keys {
            if let Some(entry) = pending.remove(&key) {
                let _ = entry.tx.send(CommandResponse {
                    ok: false,
                    result: None,
                    error: Some(reason.to_string()),
                });
            }
        }
    }

    async fn register_connected_browser(
        &self,
        meta: BrowserSessionMeta,
        out_tx: &mpsc::UnboundedSender<RelayToExt>,
        disconnect_tx: oneshot::Sender<()>,
    ) {
        self.live_last_seen
            .write()
            .await
            .insert(meta.browser_id.clone(), meta.connected_at.clone());
        self.browsers.write().await.insert(
            meta.browser_id.clone(),
            ConnectedBrowser {
                conn_id: meta.conn_id,
                info: ConnectedBrowserInfo {
                    browser_id: meta.browser_id,
                    browser_name: meta.browser_name,
                    extension_version: meta.extension_version,
                    connected_at: meta.connected_at,
                    is_default: false,
                },
                last_active_ms: AtomicU64::new(meta.last_active_ms),
                tx: out_tx.clone(),
                disconnect_tx: Some(disconnect_tx),
            },
        );
    }

    async fn push_activity(&self, entry: ActivityEntry) {
        let mut log = self.activity_log.write().await;
        if log.len() >= ACTIVITY_CAP {
            log.pop_front();
        }
        log.push_back(entry);
    }
}

fn build_router(state: SharedRelay) -> Router {
    let api = Router::new()
        .route("/status", get(handle_status))
        .route("/logs", get(handle_logs))
        .route("/pair/start", post(handle_pair_start))
        .route("/pair/list", get(handle_pair_list))
        .route("/pair/default", post(handle_pair_default))
        .route("/pair/revoke", post(handle_pair_revoke))
        .route("/cmd", post(handle_cmd))
        .route("/shutdown", post(handle_shutdown))
        .layer(middleware::from_fn_with_state(state.clone(), api_auth_guard));

    Router::new()
        .route("/ws", get(handle_ws_upgrade))
        .nest("/api", api)
        .with_state(state)
}

async fn api_auth_guard(
    State(state): State<SharedRelay>,
    req: Request<Body>,
    next: Next,
) -> Response {
    if req.headers().contains_key(header::ORIGIN) {
        return (StatusCode::FORBIDDEN, "Cross-origin requests are not allowed").into_response();
    }

    let auth = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let provided = auth.strip_prefix("Bearer ").unwrap_or("");
    if !constant_time_eq(state.relay_token.as_bytes(), provided.as_bytes()) {
        return (StatusCode::UNAUTHORIZED, "Invalid or missing bearer token").into_response();
    }

    next.run(req).await
}

async fn handle_status(State(state): State<SharedRelay>) -> Json<StatusResponse> {
    let port = *state.port.read().await;
    let default_browser_id = state.default_browser_id.read().await.clone();
    let browsers_map = state.browsers.read().await;
    let mut browsers: Vec<ConnectedBrowserInfo> = browsers_map
        .values()
        .map(|b| {
            let mut info = b.info.clone();
            info.is_default = default_browser_id.as_deref() == Some(info.browser_id.as_str());
            info
        })
        .collect();
    browsers.sort_by(|a, b| {
        b.is_default
            .cmp(&a.is_default)
            .then_with(|| a.browser_id.cmp(&b.browser_id))
    });

    let mut pending = state.pending_pair.write().await;
    if let Some(p) = pending.as_ref() {
        if Instant::now() > p.expires_at {
            *pending = None;
        }
    }
    let pending_pair = pending.is_some();

    Json(StatusResponse {
        relay_running: true,
        version: env!("CARGO_PKG_VERSION").to_string(),
        port,
        default_browser_id,
        browsers,
        pending_pair,
    })
}

async fn handle_logs(State(state): State<SharedRelay>) -> Json<Vec<ActivityEntry>> {
    let log = state.activity_log.read().await;
    Json(log.iter().cloned().collect())
}

async fn handle_pair_start(State(state): State<SharedRelay>) -> Json<PairStartResponse> {
    let code = generate_pairing_code();
    let expires_at = Instant::now() + Duration::from_secs(PAIR_TTL_SECS);
    *state.pending_pair.write().await = Some(PendingPair {
        code: code.clone(),
        expires_at,
        failed_attempts: 0,
    });
    Json(PairStartResponse {
        code,
        expires_in_secs: PAIR_TTL_SECS,
    })
}

async fn handle_pair_list(
    State(state): State<SharedRelay>,
) -> Result<Json<PairListResponse>, (StatusCode, String)> {
    let store = {
        let _guard = state.paired_store_lock.lock().await;
        PairedStore::load(&state.paths.paired_browsers_path)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    };
    let default_browser_id = store.effective_default_browser_id();
    let live_seen = state.live_last_seen.read().await;
    let browsers = store
        .browsers
        .values()
        .map(|rec| {
            let mut item = PublicPairedBrowser::from(rec);
            item.is_default = default_browser_id.as_deref() == Some(rec.browser_id.as_str());
            if let Some(live_ts) = live_seen.get(&rec.browser_id) {
                if live_ts > &item.last_seen_at {
                    item.last_seen_at = live_ts.clone();
                }
            }
            item
        })
        .collect();
    Ok(Json(PairListResponse {
        default_browser_id,
        browsers,
    }))
}

async fn handle_pair_default(
    State(state): State<SharedRelay>,
    Json(req): Json<PairDefaultRequest>,
) -> Result<Json<PairDefaultResponse>, (StatusCode, String)> {
    let (resolved_id, browser_name) = {
        let _guard = state.paired_store_lock.lock().await;
        let mut store = PairedStore::load(&state.paths.paired_browsers_path)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let resolved = store
            .set_default(&req.browser_id)
            .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
        let name = store
            .browsers
            .get(&resolved)
            .map(|b| b.browser_name.clone())
            .unwrap_or_default();
        store
            .save(&state.paths.paired_browsers_path)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        (resolved, name)
    };
    *state.default_browser_id.write().await = Some(resolved_id.clone());
    Ok(Json(PairDefaultResponse {
        default_browser_id: resolved_id,
        browser_name,
    }))
}

async fn handle_pair_revoke(
    State(state): State<SharedRelay>,
    Json(req): Json<PairRevokeRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let (removed, next_default) = {
        let _guard = state.paired_store_lock.lock().await;
        let mut store = PairedStore::load(&state.paths.paired_browsers_path)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let removed = store.revoke(&req.browser_id);
        let next_default = store.effective_default_browser_id();
        if removed {
            store
                .save(&state.paths.paired_browsers_path)
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        }
        (removed, next_default)
    };
    if removed {
        *state.default_browser_id.write().await = next_default;
    }
    state.live_last_seen.write().await.remove(&req.browser_id);
    if let Some(mut existing) = state.browsers.write().await.remove(&req.browser_id) {
        if let Some(kick) = existing.disconnect_tx.take() {
            let _ = kick.send(());
        }
    }
    Ok(Json(serde_json::json!({ "revoked": removed })))
}

async fn handle_shutdown(State(state): State<SharedRelay>) -> Json<serde_json::Value> {
    if let Some(tx) = state.shutdown_tx.write().await.take() {
        let _ = tx.send(());
    }
    Json(serde_json::json!({ "stopping": true }))
}

fn resolve_connected_browser<'a>(
    browsers: &'a HashMap<String, ConnectedBrowser>,
    default_browser_id: Option<&str>,
    requested: Option<&str>,
) -> Result<(String, &'a ConnectedBrowser), String> {
    if browsers.is_empty() {
        return Err(
            "No Pond browser extension is connected. Open Chrome/Edge with Pond extension enabled and paired."
                .to_string(),
        );
    }

    if let Some(selector) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(b) = browsers.get(selector) {
            return Ok((selector.to_string(), b));
        }
        let needle = selector.to_ascii_lowercase();
        let exact_name: Vec<(&String, &ConnectedBrowser)> = browsers
            .iter()
            .filter(|(_, b)| b.info.browser_name.to_ascii_lowercase() == needle)
            .collect();
        if exact_name.len() == 1 {
            return Ok((exact_name[0].0.clone(), exact_name[0].1));
        }
        let mut partial: Vec<(&String, &ConnectedBrowser)> = browsers
            .iter()
            .filter(|(id, b)| {
                b.info.browser_name.to_ascii_lowercase().contains(&needle)
                    || id.to_ascii_lowercase().starts_with(&needle)
            })
            .collect();
        partial.sort_by(|a, b| a.0.cmp(b.0));
        return match partial.len() {
            1 => Ok((partial[0].0.clone(), partial[0].1)),
            0 => {
                let mut connected: Vec<String> = browsers
                    .values()
                    .map(|b| format!("{} [{}]", b.info.browser_name, b.info.browser_id))
                    .collect();
                connected.sort();
                Err(format!(
                    "Requested browser '{selector}' is not connected (connected: {}).",
                    connected.join(", ")
                ))
            }
            _ => {
                let matches: Vec<String> = partial
                    .iter()
                    .map(|(_, b)| format!("{} [{}]", b.info.browser_name, b.info.browser_id))
                    .collect();
                Err(format!(
                    "Requested browser '{selector}' is ambiguous (matches: {}). Pass an exact browser_id.",
                    matches.join(", ")
                ))
            }
        };
    }

    if let Some(def_id) = default_browser_id {
        if let Some(b) = browsers.get(def_id) {
            return Ok((def_id.to_string(), b));
        }
    }

    let picked = browsers
        .iter()
        .min_by(|(id_a, a), (id_b, b)| {
            a.info
                .connected_at
                .cmp(&b.info.connected_at)
                .then_with(|| id_a.cmp(id_b))
        })
        .map(|(id, b)| (id.clone(), b))
        .expect("non-empty browsers map");
    Ok(picked)
}

async fn handle_cmd(
    State(state): State<SharedRelay>,
    Json(req): Json<CommandRequest>,
) -> (StatusCode, Json<CommandResponse>) {
    let started = Instant::now();
    let default_browser_id = state.default_browser_id.read().await.clone();
    let (browser_id, conn_id, tx) = {
        let browsers = state.browsers.read().await;
        match resolve_connected_browser(
            &browsers,
            default_browser_id.as_deref(),
            req.browser_id.as_deref(),
        ) {
            Ok((id, b)) => {
                b.last_active_ms
                    .store(state.elapsed_ms(), Ordering::Relaxed);
                (id, b.conn_id.clone(), b.tx.clone())
            }
            Err(err) => {
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(CommandResponse {
                        ok: false,
                        result: None,
                        error: Some(err),
                    }),
                )
            }
        }
    };

    let cmd_id = state.next_cmd_id();
    let (resp_tx, resp_rx) = oneshot::channel();
    state.pending_cmds.write().await.insert(
        cmd_id.clone(),
        PendingCommand {
            conn_id,
            tx: resp_tx,
        },
    );

    if tx
        .send(RelayToExt::Cmd {
            id: cmd_id.clone(),
            method: req.method.clone(),
            params: req.params,
        })
        .is_err()
    {
        state.pending_cmds.write().await.remove(&cmd_id);
        return (
            StatusCode::BAD_GATEWAY,
            Json(CommandResponse {
                ok: false,
                result: None,
                error: Some("Failed to deliver command to browser extension".to_string()),
            }),
        );
    }

    let timeout_ms = req.timeout_ms.unwrap_or(60_000).clamp(500, 600_000);
    let outcome = match tokio::time::timeout(Duration::from_millis(timeout_ms), resp_rx).await {
        Ok(Ok(res)) => res,
        Ok(Err(_)) => CommandResponse {
            ok: false,
            result: None,
            error: Some("Browser extension disconnected while executing command".to_string()),
        },
        Err(_) => {
            state.pending_cmds.write().await.remove(&cmd_id);
            CommandResponse {
                ok: false,
                result: None,
                error: Some(format!("Command '{}' timed out after {} ms", req.method, timeout_ms)),
            }
        }
    };

    state
        .push_activity(ActivityEntry {
            time: now_rfc3339_utc(),
            method: req.method,
            browser_id,
            ok: outcome.ok,
            duration_ms: started.elapsed().as_millis() as u64,
            detail: outcome.error.clone(),
        })
        .await;

    (StatusCode::OK, Json(outcome))
}

async fn handle_ws_upgrade(
    State(state): State<SharedRelay>,
    req_headers: axum::http::HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if let Some(origin) = req_headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        let lower = origin.to_ascii_lowercase();
        if !lower.starts_with("chrome-extension://") && !lower.starts_with("extension://") {
            return (StatusCode::FORBIDDEN, "Origin not permitted for relay WebSocket").into_response();
        }
    }

    ws.max_message_size(WS_MAX_FRAME_BYTES)
        .max_frame_size(WS_MAX_FRAME_BYTES)
        .on_upgrade(move |socket| handle_ws_connection(state, socket))
}

async fn handle_ws_connection(state: SharedRelay, socket: WebSocket) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<RelayToExt>();

    let writer = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            let Ok(text) = serde_json::to_string(&msg) else {
                continue;
            };
            if ws_tx.send(Message::Text(text.into())).await.is_err() {
                break;
            }
        }
    });

    let conn_id = random_hex(8);
    let nonce = random_hex(24);
    let _ = out_tx.send(RelayToExt::Challenge {
        nonce: nonce.clone(),
    });

    let (disconnect_tx, mut disconnect_rx) = oneshot::channel::<()>();
    let authed_browser_id = match tokio::time::timeout(
        Duration::from_secs(15),
        authenticate_first_frame(&state, &conn_id, &nonce, &out_tx, disconnect_tx, &mut ws_rx),
    )
    .await
    {
        Ok(Some(id)) => id,
        _ => {
            // Drop sender first so queued PairErr/AuthErr frames flush to the socket cleanly.
            drop(out_tx);
            let _ = tokio::time::timeout(Duration::from_secs(1), writer).await;
            return;
        }
    };

    let mut ping_interval = tokio::time::interval(Duration::from_secs(WS_PING_INTERVAL_SECS));
    ping_interval.tick().await;
    let mut last_rx = Instant::now();

    loop {
        tokio::select! {
            _ = &mut disconnect_rx => {
                break;
            }
            _ = ping_interval.tick() => {
                if last_rx.elapsed() > Duration::from_secs(WS_LIVENESS_TIMEOUT_SECS) {
                    break;
                }
                if out_tx.send(RelayToExt::Ping { ts: now_unix_millis() }).is_err() {
                    break;
                }
            }
            incoming = ws_rx.next() => {
                match incoming {
                    Some(Ok(Message::Text(txt))) => {
                        last_rx = Instant::now();
                        if let Ok(parsed) = serde_json::from_str::<ExtToRelay>(&txt) {
                            match parsed {
                                ExtToRelay::CmdResult { id, ok, result, error } => {
                                    if let Some(waiter) = state.pending_cmds.write().await.remove(&id) {
                                        let _ = waiter.tx.send(CommandResponse { ok, result, error });
                                    }
                                }
                                ExtToRelay::Pong { .. } => {}
                                _ => {}
                            }
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {
                        last_rx = Instant::now();
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }

    {
        let mut browsers = state.browsers.write().await;
        if browsers
            .get(&authed_browser_id)
            .is_some_and(|b| b.conn_id == conn_id)
        {
            browsers.remove(&authed_browser_id);
        }
    }
    state
        .fail_pending_for_conn(
            &conn_id,
            "Browser extension disconnected while executing command",
        )
        .await;
    writer.abort();
}

async fn authenticate_first_frame(
    state: &SharedRelay,
    conn_id: &str,
    nonce: &str,
    out_tx: &mpsc::UnboundedSender<RelayToExt>,
    disconnect_tx: oneshot::Sender<()>,
    ws_rx: &mut futures_util::stream::SplitStream<WebSocket>,
) -> Option<String> {
    let Some(Ok(Message::Text(txt))) = ws_rx.next().await else {
        return None;
    };
    let parsed = serde_json::from_str::<ExtToRelay>(&txt).ok()?;

    match parsed {
        ExtToRelay::PairRequest {
            code,
            browser_name,
            extension_version,
        } => {
            let clean_code = normalize_pairing_code(&code);
            let mut pending_guard = state.pending_pair.write().await;
            let Some(pending) = pending_guard.as_mut() else {
                let _ = out_tx.send(RelayToExt::PairErr {
                    reason: "No active pairing request. Run `pond pair` first.".to_string(),
                });
                return None;
            };
            if Instant::now() > pending.expires_at {
                *pending_guard = None;
                let _ = out_tx.send(RelayToExt::PairErr {
                    reason: "Pairing code expired. Run `pond pair` again.".to_string(),
                });
                return None;
            }
            let expected = normalize_pairing_code(&pending.code);
            if !constant_time_eq(expected.as_bytes(), clean_code.as_bytes()) {
                pending.failed_attempts += 1;
                if pending.failed_attempts >= MAX_PAIR_ATTEMPTS {
                    *pending_guard = None;
                }
                let _ = out_tx.send(RelayToExt::PairErr {
                    reason: "Invalid pairing code".to_string(),
                });
                return None;
            }
            *pending_guard = None;
            drop(pending_guard);

            let browser_id = format!("br-{}", random_hex(6));
            let shared_secret = random_hex(32);
            let now_str = now_rfc3339_utc();
            let now_ms = state.elapsed_ms();

            {
                let _guard = state.paired_store_lock.lock().await;
                let mut store = match PairedStore::load_with_recovery(&state.paths.paired_browsers_path) {
                    Ok((loaded, _)) => loaded,
                    Err(ConfigError::Corrupted { reason, .. }) => {
                        eprintln!(
                            "Pond relay: quarantining corrupted paired store before re-pairing ({reason})"
                        );
                        let _ = quarantine_corrupt_file(&state.paths.paired_browsers_path);
                        let _ = quarantine_corrupt_file(&backup_path_for(&state.paths.paired_browsers_path));
                        PairedStore::default()
                    }
                    Err(err) => {
                        let _ = out_tx.send(RelayToExt::PairErr {
                            reason: format!("Failed to read local paired store: {err}"),
                        });
                        return None;
                    }
                };
                store.upsert(PairedBrowser {
                    browser_id: browser_id.clone(),
                    browser_name: browser_name.clone(),
                    shared_secret: shared_secret.clone(),
                    paired_at: now_str.clone(),
                    last_seen_at: now_str.clone(),
                    extension_version: extension_version.clone(),
                });
                if let Err(err) = store.save(&state.paths.paired_browsers_path) {
                    let _ = out_tx.send(RelayToExt::PairErr {
                        reason: format!("Failed to persist paired credentials: {err}"),
                    });
                    return None;
                }
                *state.default_browser_id.write().await = store.effective_default_browser_id();
            }

            let _ = out_tx.send(RelayToExt::PairOk {
                browser_id: browser_id.clone(),
                shared_secret,
            });
            state
                .register_connected_browser(
                    BrowserSessionMeta {
                        browser_id: browser_id.clone(),
                        conn_id: conn_id.to_string(),
                        browser_name,
                        extension_version,
                        connected_at: now_str,
                        last_active_ms: now_ms,
                    },
                    out_tx,
                    disconnect_tx,
                )
                .await;
            Some(browser_id)
        }
        ExtToRelay::Auth {
            browser_id,
            hmac,
            browser_name,
            extension_version,
        } => {
            let now_str = now_rfc3339_utc();
            let now_ms = state.elapsed_ms();

            {
                let _guard = state.paired_store_lock.lock().await;
                let mut store = match PairedStore::load_with_recovery(&state.paths.paired_browsers_path) {
                    Ok((loaded, StoreLoadOutcome::RecoveredFromBackup { reason, .. })) => {
                        eprintln!(
                            "Pond relay: automatically recovered paired_browsers.json from backup ({reason})"
                        );
                        loaded
                    }
                    Ok((loaded, StoreLoadOutcome::Clean)) => loaded,
                    Err(ConfigError::Corrupted { reason, .. }) => {
                        // Never emit "not paired" on storage corruption so the extension
                        // preserves its local credentials until the store is repaired.
                        let _ = out_tx.send(RelayToExt::AuthErr {
                            reason: format!(
                                "Local paired browser store is corrupted ({reason}). Run `pond doctor` or `pond pair` to repair."
                            ),
                        });
                        return None;
                    }
                    Err(err) => {
                        let _ = out_tx.send(RelayToExt::AuthErr {
                            reason: format!("Temporary error loading paired browser store: {err}"),
                        });
                        return None;
                    }
                };
                let record = match store.browsers.get_mut(&browser_id) {
                    Some(rec) => rec,
                    None => {
                        let _ = out_tx.send(RelayToExt::AuthErr {
                            reason: "Browser is not paired".to_string(),
                        });
                        return None;
                    }
                };
                if !verify_hmac_hex(&record.shared_secret, nonce, &hmac) {
                    let _ = out_tx.send(RelayToExt::AuthErr {
                        reason: "HMAC signature mismatch".to_string(),
                    });
                    return None;
                }
                // Avoid rewriting paired_browsers.json on routine reconnects/wakes/reboots.
                // Only persist when identity metadata (browser name or extension version) actually changed.
                let metadata_changed = record.browser_name != browser_name
                    || record.extension_version != extension_version;
                if metadata_changed {
                    record.last_seen_at = now_str.clone();
                    record.browser_name = browser_name.clone();
                    record.extension_version = extension_version.clone();
                    if let Err(err) = store.save(&state.paths.paired_browsers_path) {
                        eprintln!(
                            "Pond relay warning: failed to update paired browser metadata on disk: {err}"
                        );
                    }
                }
            }

            let _ = out_tx.send(RelayToExt::AuthOk {
                browser_id: browser_id.clone(),
            });
            state
                .register_connected_browser(
                    BrowserSessionMeta {
                        browser_id: browser_id.clone(),
                        conn_id: conn_id.to_string(),
                        browser_name,
                        extension_version,
                        connected_at: now_str,
                        last_active_ms: now_ms,
                    },
                    out_tx,
                    disconnect_tx,
                )
                .await;
            Some(browser_id)
        }
        _ => None,
    }
}

pub async fn start_relay_server(
    paths: PondPaths,
    port: u16,
) -> Result<(SocketAddr, oneshot::Sender<()>, JoinHandle<()>), String> {
    let relay_token = load_or_create_relay_token(&paths).map_err(|e| e.to_string())?;
    cleanup_stale_temp_files(&paths.home_dir);
    let initial_default_browser = match PairedStore::load_with_recovery(&paths.paired_browsers_path) {
        Ok((store, StoreLoadOutcome::RecoveredFromBackup { reason, .. })) => {
            eprintln!("Pond relay startup: recovered paired_browsers.json from backup ({reason})");
            store.effective_default_browser_id()
        }
        Ok((store, StoreLoadOutcome::Clean)) => store.effective_default_browser_id(),
        Err(err) => {
            eprintln!("Pond relay startup warning: {err}");
            None
        }
    };

    let listener = TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|e| format!("Failed to bind 127.0.0.1:{port}: {e}"))?;
    let addr = listener.local_addr().map_err(|e| e.to_string())?;
    let (shutdown_tx, shutdown_rx) = oneshot::channel();
    let (ext_shutdown_tx, mut ext_shutdown_rx) = oneshot::channel();

    let state = Arc::new(RelayInnerState {
        relay_token,
        paths,
        boot_at: Instant::now(),
        cmd_seq: AtomicU64::new(0),
        port: RwLock::new(addr.port()),
        pending_pair: RwLock::new(None),
        paired_store_lock: Mutex::new(()),
        default_browser_id: RwLock::new(initial_default_browser),
        live_last_seen: RwLock::new(HashMap::new()),
        browsers: RwLock::new(HashMap::new()),
        pending_cmds: RwLock::new(HashMap::new()),
        activity_log: RwLock::new(VecDeque::with_capacity(ACTIVITY_CAP)),
        shutdown_tx: RwLock::new(Some(ext_shutdown_tx)),
    });

    let app = build_router(state);
    let nodelay_listener = NoDelayTcpListener(listener);
    let handle = tokio::spawn(async move {
        let server = axum::serve(nodelay_listener, app).with_graceful_shutdown(async move {
            tokio::select! {
                _ = shutdown_rx => {}
                _ = &mut ext_shutdown_rx => {}
            }
        });
        let _ = server.await;
    });

    Ok((addr, shutdown_tx, handle))
}

async fn wait_for_termination_signal() {
    #[cfg(windows)]
    {
        let mut close_sig = tokio::signal::windows::ctrl_close().ok();
        let mut logoff_sig = tokio::signal::windows::ctrl_logoff().ok();
        let mut shutdown_sig = tokio::signal::windows::ctrl_shutdown().ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = async {
                if let Some(ref mut s) = close_sig {
                    let _ = s.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
            _ = async {
                if let Some(ref mut s) = logoff_sig {
                    let _ = s.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
            _ = async {
                if let Some(ref mut s) = shutdown_sig {
                    let _ = s.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
        }
    }
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut term = signal(SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = async {
                if let Some(ref mut s) = term {
                    let _ = s.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
        }
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

pub async fn run_serve(paths: PondPaths, port: u16) -> Result<(), String> {
    let (addr, shutdown_tx, handle) = start_relay_server(paths, port).await?;
    eprintln!("Pond relay listening on http://{addr}");
    tokio::select! {
        _ = handle => {}
        _ = wait_for_termination_signal() => {
            let _ = shutdown_tx.send(());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::compute_hmac_hex;
    use futures_util::{SinkExt, StreamExt};
    use tempfile::TempDir;
    use tokio_tungstenite::connect_async;

    #[tokio::test]
    async fn relay_pair_auth_cmd_and_security_roundtrip() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());
        let (addr, shutdown_tx, handle) = start_relay_server(paths.clone(), 0).await.unwrap();
        let token = load_or_create_relay_token(&paths).unwrap();
        let base_http = format!("http://{addr}");
        let http = reqwest::Client::builder().no_proxy().build().unwrap();

        // 1. Unauthorized without bearer token
        let unauth = http.get(format!("{base_http}/api/status")).send().await.unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        // 2. Rejects Origin header (CSRF guard)
        let csrf = http
            .get(format!("{base_http}/api/status"))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header(header::ORIGIN, "https://evil.example")
            .send()
            .await
            .unwrap();
        assert_eq!(csrf.status(), StatusCode::FORBIDDEN);

        // 3. Start pairing
        let pair_resp: PairStartResponse = http
            .post(format!("{base_http}/api/pair/start"))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();

        // 4. Connect WS and pair
        let (ws, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
        let (mut ws_tx, mut ws_rx) = ws.split();
        let chal = ws_rx.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(matches!(serde_json::from_str::<RelayToExt>(&chal).unwrap(), RelayToExt::Challenge { .. }));

        let pair_req = ExtToRelay::PairRequest {
            code: pair_resp.code.clone(),
            browser_name: "Test Chrome".to_string(),
            extension_version: "0.1.0".to_string(),
        };
        ws_tx
            .send(tokio_tungstenite::tungstenite::Message::Text(
                serde_json::to_string(&pair_req).unwrap().into(),
            ))
            .await
            .unwrap();

        let pair_ok_txt = ws_rx.next().await.unwrap().unwrap().into_text().unwrap();
        let (browser_id, shared_secret) = match serde_json::from_str::<RelayToExt>(&pair_ok_txt).unwrap() {
            RelayToExt::PairOk {
                browser_id,
                shared_secret,
            } => (browser_id, shared_secret),
            other => panic!("expected PairOk, got {other:?}"),
        };
        drop(ws_tx);
        drop(ws_rx);
        tokio::time::sleep(Duration::from_millis(50)).await;

        // 5. Reconnect with HMAC auth
        let (ws2, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
        let (mut ws2_tx, mut ws2_rx) = ws2.split();
        let chal2_txt = ws2_rx.next().await.unwrap().unwrap().into_text().unwrap();
        let nonce2 = match serde_json::from_str::<RelayToExt>(&chal2_txt).unwrap() {
            RelayToExt::Challenge { nonce } => nonce,
            other => panic!("expected Challenge, got {other:?}"),
        };
        let sig = compute_hmac_hex(&shared_secret, &nonce2).unwrap();
        ws2_tx
            .send(tokio_tungstenite::tungstenite::Message::Text(
                serde_json::to_string(&ExtToRelay::Auth {
                    browser_id: browser_id.clone(),
                    hmac: sig,
                    browser_name: "Test Chrome".to_string(),
                    extension_version: "0.1.0".to_string(),
                })
                .unwrap()
                .into(),
            ))
            .await
            .unwrap();
        let auth_ok = ws2_rx.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(matches!(serde_json::from_str::<RelayToExt>(&auth_ok).unwrap(), RelayToExt::AuthOk { .. }));

        // 6. Send HTTP /api/cmd and answer via WS
        let responder = tokio::spawn(async move {
            let cmd_txt = ws2_rx.next().await.unwrap().unwrap().into_text().unwrap();
            if let RelayToExt::Cmd { id, method, .. } = serde_json::from_str::<RelayToExt>(&cmd_txt).unwrap() {
                assert_eq!(method, "snapshot");
                let res = ExtToRelay::CmdResult {
                    id,
                    ok: true,
                    result: Some(serde_json::json!({ "lines": ["@e1 button \"Go\""] })),
                    error: None,
                };
                ws2_tx
                    .send(tokio_tungstenite::tungstenite::Message::Text(
                        serde_json::to_string(&res).unwrap().into(),
                    ))
                    .await
                    .unwrap();
            }
        });

        let cmd_resp: CommandResponse = http
            .post(format!("{base_http}/api/cmd"))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .json(&CommandRequest {
                browser_id: None,
                method: "snapshot".to_string(),
                params: serde_json::json!({}),
                timeout_ms: Some(5000),
            })
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(cmd_resp.ok);
        assert_eq!(
            cmd_resp.result.unwrap()["lines"][0],
            serde_json::json!("@e1 button \"Go\"")
        );

        let _ = responder.await;
        let _ = shutdown_tx.send(());
        let _ = handle.await;
    }

    #[tokio::test]
    async fn stale_disconnect_does_not_evict_reconnected_browser() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());
        let (addr, shutdown_tx, handle) = start_relay_server(paths.clone(), 0).await.unwrap();
        let token = load_or_create_relay_token(&paths).unwrap();
        let base_http = format!("http://{addr}");
        let http = reqwest::Client::builder().no_proxy().build().unwrap();

        let pair_resp: PairStartResponse = http
            .post(format!("{base_http}/api/pair/start"))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();

        let (ws1, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
        let (mut tx1, mut rx1) = ws1.split();
        let _ = rx1.next().await.unwrap().unwrap();
        tx1.send(tokio_tungstenite::tungstenite::Message::Text(
            serde_json::to_string(&ExtToRelay::PairRequest {
                code: pair_resp.code,
                browser_name: "Chrome".to_string(),
                extension_version: "0.1.0".to_string(),
            })
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();
        let pair_ok_txt = rx1.next().await.unwrap().unwrap().into_text().unwrap();
        let (browser_id, secret) = match serde_json::from_str::<RelayToExt>(&pair_ok_txt).unwrap() {
            RelayToExt::PairOk {
                browser_id,
                shared_secret,
            } => (browser_id, shared_secret),
            other => panic!("unexpected: {other:?}"),
        };

        // Reconnect with same browser_id BEFORE dropping ws1
        let (ws2, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
        let (mut tx2, mut rx2) = ws2.split();
        let chal2 = rx2.next().await.unwrap().unwrap().into_text().unwrap();
        let nonce2 = match serde_json::from_str::<RelayToExt>(&chal2).unwrap() {
            RelayToExt::Challenge { nonce } => nonce,
            other => panic!("unexpected: {other:?}"),
        };
        let sig = compute_hmac_hex(&secret, &nonce2).unwrap();
        tx2.send(tokio_tungstenite::tungstenite::Message::Text(
            serde_json::to_string(&ExtToRelay::Auth {
                browser_id: browser_id.clone(),
                hmac: sig,
                browser_name: "Chrome".to_string(),
                extension_version: "0.1.0".to_string(),
            })
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();
        let auth_ok = rx2.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(matches!(serde_json::from_str::<RelayToExt>(&auth_ok).unwrap(), RelayToExt::AuthOk { .. }));

        // Drop stale ws1 and verify ws2 remains registered
        drop(tx1);
        drop(rx1);
        tokio::time::sleep(Duration::from_millis(80)).await;

        let st: StatusResponse = http
            .get(format!("{base_http}/api/status"))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(st.browsers.len(), 1);
        assert_eq!(st.browsers[0].browser_id, browser_id);

        drop(tx2);
        drop(rx2);
        let _ = shutdown_tx.send(());
        let _ = handle.await;
    }

    #[tokio::test]
    async fn invalid_pairing_code_flushes_pair_err_before_closing() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());
        let (addr, shutdown_tx, handle) = start_relay_server(paths.clone(), 0).await.unwrap();
        let token = load_or_create_relay_token(&paths).unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();

        let _pair_resp: PairStartResponse = http
            .post(format!("http://{addr}/api/pair/start"))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();

        let (ws, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
        let (mut tx, mut rx) = ws.split();
        let _ = rx.next().await.unwrap().unwrap();
        tx.send(tokio_tungstenite::tungstenite::Message::Text(
            serde_json::to_string(&ExtToRelay::PairRequest {
                code: "WRONG-000".to_string(),
                browser_name: "Chrome".to_string(),
                extension_version: "0.1.0".to_string(),
            })
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();

        let reply = rx.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(matches!(
            serde_json::from_str::<RelayToExt>(&reply).unwrap(),
            RelayToExt::PairErr { .. }
        ));

        let _ = shutdown_tx.send(());
        let _ = handle.await;
    }

    #[tokio::test]
    async fn ws_disconnect_fails_in_flight_commands_immediately() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());
        let (addr, shutdown_tx, handle) = start_relay_server(paths.clone(), 0).await.unwrap();
        let token = load_or_create_relay_token(&paths).unwrap();
        let base_http = format!("http://{addr}");
        let http = reqwest::Client::builder().no_proxy().build().unwrap();

        let pair_resp: PairStartResponse = http
            .post(format!("{base_http}/api/pair/start"))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();

        let (ws, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
        let (mut ws_tx, mut ws_rx) = ws.split();
        let _ = ws_rx.next().await.unwrap().unwrap();
        ws_tx
            .send(tokio_tungstenite::tungstenite::Message::Text(
                serde_json::to_string(&ExtToRelay::PairRequest {
                    code: pair_resp.code,
                    browser_name: "Chrome".to_string(),
                    extension_version: "0.2.0".to_string(),
                })
                .unwrap()
                .into(),
            ))
            .await
            .unwrap();
        let _ = ws_rx.next().await.unwrap().unwrap();

        // Drop WS right after receiving the command without replying
        let dropper = tokio::spawn(async move {
            let _ = ws_rx.next().await;
            drop(ws_tx);
            drop(ws_rx);
        });

        let t0 = Instant::now();
        let resp: CommandResponse = http
            .post(format!("{base_http}/api/cmd"))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .json(&CommandRequest {
                browser_id: None,
                method: "wait".to_string(),
                params: serde_json::json!({ "target": "#never" }),
                timeout_ms: Some(15_000),
            })
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let elapsed = t0.elapsed();
        assert!(!resp.ok);
        assert!(
            resp.error
                .unwrap_or_default()
                .to_ascii_lowercase()
                .contains("disconnected")
        );
        assert!(
            elapsed < Duration::from_secs(2),
            "expected immediate fail-fast on disconnect, took {elapsed:?}"
        );

        let _ = dropper.await;
        let _ = shutdown_tx.send(());
        let _ = handle.await;
    }

    async fn pair_test_browser(
        addr: SocketAddr,
        token: &str,
        http: &reqwest::Client,
        name: &str,
        version: &str,
    ) -> (
        String,
        String,
        futures_util::stream::SplitSink<
            tokio_tungstenite::WebSocketStream<
                tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
            >,
            tokio_tungstenite::tungstenite::Message,
        >,
        futures_util::stream::SplitStream<
            tokio_tungstenite::WebSocketStream<
                tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
            >,
        >,
    ) {
        let pair_resp: PairStartResponse = http
            .post(format!("http://{addr}/api/pair/start"))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let (ws, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
        let (mut tx, mut rx) = ws.split();
        let _ = rx.next().await.unwrap().unwrap();
        tx.send(tokio_tungstenite::tungstenite::Message::Text(
            serde_json::to_string(&ExtToRelay::PairRequest {
                code: pair_resp.code,
                browser_name: name.to_string(),
                extension_version: version.to_string(),
            })
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();
        let pair_ok_txt = rx.next().await.unwrap().unwrap().into_text().unwrap();
        let (browser_id, secret) = match serde_json::from_str::<RelayToExt>(&pair_ok_txt).unwrap() {
            RelayToExt::PairOk {
                browser_id,
                shared_secret,
            } => (browser_id, shared_secret),
            other => panic!("expected PairOk, got {other:?}"),
        };
        (browser_id, secret, tx, rx)
    }

    async fn auth_test_browser(
        addr: SocketAddr,
        browser_id: &str,
        secret: &str,
        name: &str,
        version: &str,
    ) -> (
        RelayToExt,
        futures_util::stream::SplitSink<
            tokio_tungstenite::WebSocketStream<
                tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
            >,
            tokio_tungstenite::tungstenite::Message,
        >,
        futures_util::stream::SplitStream<
            tokio_tungstenite::WebSocketStream<
                tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
            >,
        >,
    ) {
        let (ws, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
        let (mut tx, mut rx) = ws.split();
        let chal = rx.next().await.unwrap().unwrap().into_text().unwrap();
        let nonce = match serde_json::from_str::<RelayToExt>(&chal).unwrap() {
            RelayToExt::Challenge { nonce } => nonce,
            other => panic!("expected Challenge, got {other:?}"),
        };
        let sig = compute_hmac_hex(secret, &nonce).unwrap();
        tx.send(tokio_tungstenite::tungstenite::Message::Text(
            serde_json::to_string(&ExtToRelay::Auth {
                browser_id: browser_id.to_string(),
                hmac: sig,
                browser_name: name.to_string(),
                extension_version: version.to_string(),
            })
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();
        let reply_txt = rx.next().await.unwrap().unwrap().into_text().unwrap();
        let reply = serde_json::from_str::<RelayToExt>(&reply_txt).unwrap();
        (reply, tx, rx)
    }

    #[tokio::test]
    async fn routine_auth_reconnect_does_not_rewrite_paired_store_until_metadata_changes() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());
        let (addr, shutdown_tx, handle) = start_relay_server(paths.clone(), 0).await.unwrap();
        let token = load_or_create_relay_token(&paths).unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();

        let (browser_id, secret, tx1, rx1) =
            pair_test_browser(addr, &token, &http, "Google Chrome", "0.2.2").await;
        drop(tx1);
        drop(rx1);
        tokio::time::sleep(Duration::from_millis(50)).await;

        let before_bytes = std::fs::read(&paths.paired_browsers_path).unwrap();
        let before_mtime = std::fs::metadata(&paths.paired_browsers_path)
            .unwrap()
            .modified()
            .unwrap();
        // Wait so any inadvertent rewrite would produce a strictly newer timestamp / last_seen_at
        tokio::time::sleep(Duration::from_millis(1100)).await;

        // Routine reconnect with unchanged browser_name & extension_version -> ZERO disk writes
        let (reply, tx2, rx2) =
            auth_test_browser(addr, &browser_id, &secret, "Google Chrome", "0.2.2").await;
        assert!(matches!(reply, RelayToExt::AuthOk { .. }));
        let after_bytes = std::fs::read(&paths.paired_browsers_path).unwrap();
        let after_mtime = std::fs::metadata(&paths.paired_browsers_path)
            .unwrap()
            .modified()
            .unwrap();
        assert_eq!(after_bytes, before_bytes);
        assert_eq!(after_mtime, before_mtime);

        // /api/pair/list should still reflect live in-memory last_seen_at without touching disk
        let list_resp: PairListResponse = http
            .get(format!("http://{addr}/api/pair/list"))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(list_resp.browsers.len(), 1);
        assert_eq!(list_resp.browsers[0].extension_version, "0.2.2");
        drop(tx2);
        drop(rx2);

        // Upgrade extension_version -> SHOULD persist updated metadata to disk
        let (reply3, tx3, rx3) =
            auth_test_browser(addr, &browser_id, &secret, "Google Chrome", "0.2.3").await;
        assert!(matches!(reply3, RelayToExt::AuthOk { .. }));
        let updated_store = PairedStore::load(&paths.paired_browsers_path).unwrap();
        assert_eq!(
            updated_store.browsers.get(&browser_id).unwrap().extension_version,
            "0.2.3"
        );

        drop(tx3);
        drop(rx3);
        let _ = shutdown_tx.send(());
        let _ = handle.await;
    }

    #[tokio::test]
    async fn relay_auto_recovers_from_347_byte_zeroed_store_across_restart() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());
        let http = reqwest::Client::builder().no_proxy().build().unwrap();

        // Boot 1: pair normally
        let (addr1, shutdown1, handle1) = start_relay_server(paths.clone(), 0).await.unwrap();
        let token = load_or_create_relay_token(&paths).unwrap();
        let (browser_id, secret, tx1, rx1) =
            pair_test_browser(addr1, &token, &http, "Google Chrome", "0.2.2").await;
        drop(tx1);
        drop(rx1);
        let _ = shutdown1.send(());
        let _ = handle1.await;

        // Simulate abrupt Windows shutdown leaving 347 bytes of 0x00 in paired_browsers.json
        std::fs::write(&paths.paired_browsers_path, vec![0u8; 347]).unwrap();

        // Boot 2: relay should self-heal from .bak and accept the extension's existing secret
        let (addr2, shutdown2, handle2) = start_relay_server(paths.clone(), 0).await.unwrap();
        let (reply, tx2, rx2) =
            auth_test_browser(addr2, &browser_id, &secret, "Google Chrome", "0.2.2").await;
        assert!(
            matches!(reply, RelayToExt::AuthOk { .. }),
            "expected automatic recovery + AuthOk, got {reply:?}"
        );

        drop(tx2);
        drop(rx2);
        let _ = shutdown2.send(());
        let _ = handle2.await;
    }

    #[tokio::test]
    async fn corrupted_store_without_backup_does_not_emit_not_paired_and_allows_repair_via_pair() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());
        std::fs::create_dir_all(&paths.home_dir).unwrap();
        // Corrupted primary with NO backup
        std::fs::write(&paths.paired_browsers_path, vec![0u8; 347]).unwrap();

        let (addr, shutdown_tx, handle) = start_relay_server(paths.clone(), 0).await.unwrap();
        let token = load_or_create_relay_token(&paths).unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();

        let (reply, _tx, _rx) = auth_test_browser(
            addr,
            "br-existing",
            &random_hex(32),
            "Google Chrome",
            "0.2.2",
        )
        .await;
        match reply {
            RelayToExt::AuthErr { reason } => {
                let lower = reason.to_ascii_lowercase();
                assert!(lower.contains("corrupt"), "expected corruption notice, got: {reason}");
                assert!(
                    !lower.contains("not paired"),
                    "must NOT emit 'not paired' on disk corruption: {reason}"
                );
            }
            other => panic!("expected AuthErr on corrupted store, got {other:?}"),
        }

        // Re-pairing explicitly quarantines the corrupt file and restores a healthy store + backup
        let (new_id, _secret, tx2, rx2) =
            pair_test_browser(addr, &token, &http, "Google Chrome", "0.2.2").await;
        let healed = PairedStore::load(&paths.paired_browsers_path).unwrap();
        assert!(healed.browsers.contains_key(&new_id));
        assert!(backup_path_for(&paths.paired_browsers_path).is_file());

        drop(tx2);
        drop(rx2);
        let _ = shutdown_tx.send(());
        let _ = handle.await;
    }

    #[tokio::test]
    async fn revoke_immediately_disconnects_online_browser_and_blocks_reauth() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());
        let (addr, shutdown_tx, handle) = start_relay_server(paths.clone(), 0).await.unwrap();
        let token = load_or_create_relay_token(&paths).unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();

        let (browser_id, secret, _tx, mut rx) =
            pair_test_browser(addr, &token, &http, "Google Chrome", "0.2.2").await;

        let revoke_resp: serde_json::Value = http
            .post(format!("http://{addr}/api/pair/revoke"))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .json(&PairRevokeRequest {
                browser_id: browser_id.clone(),
            })
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(revoke_resp["revoked"], serde_json::json!(true));

        // Existing WS should terminate promptly after revocation
        let closed = tokio::time::timeout(Duration::from_secs(2), rx.next()).await;
        assert!(
            matches!(closed, Ok(None) | Ok(Some(Ok(tokio_tungstenite::tungstenite::Message::Close(_)))) | Ok(Some(Err(_)))),
            "expected revoked WS to close immediately, got {closed:?}"
        );

        // Re-auth attempt should explicitly report "Browser is not paired"
        let (reply, _tx2, _rx2) =
            auth_test_browser(addr, &browser_id, &secret, "Google Chrome", "0.2.2").await;
        match reply {
            RelayToExt::AuthErr { reason } => {
                assert!(reason.to_ascii_lowercase().contains("not paired"));
            }
            other => panic!("expected AuthErr(not paired), got {other:?}"),
        }

        let _ = shutdown_tx.send(());
        let _ = handle.await;
    }

    #[tokio::test]
    async fn pairing_brute_force_5_wrong_codes_invalidates_pending_code() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());
        let (addr, shutdown_tx, handle) = start_relay_server(paths.clone(), 0).await.unwrap();
        let token = load_or_create_relay_token(&paths).unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();

        let pair_resp: PairStartResponse = http
            .post(format!("http://{addr}/api/pair/start"))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();

        for _ in 0..MAX_PAIR_ATTEMPTS {
            let (ws, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
            let (mut tx, mut rx) = ws.split();
            let _ = rx.next().await.unwrap().unwrap();
            tx.send(tokio_tungstenite::tungstenite::Message::Text(
                serde_json::to_string(&ExtToRelay::PairRequest {
                    code: "ZZZZ-ZZZZ".to_string(),
                    browser_name: "Chrome".to_string(),
                    extension_version: "0.2.2".to_string(),
                })
                .unwrap()
                .into(),
            ))
            .await
            .unwrap();
            let reply = rx.next().await.unwrap().unwrap().into_text().unwrap();
            assert!(matches!(
                serde_json::from_str::<RelayToExt>(&reply).unwrap(),
                RelayToExt::PairErr { .. }
            ));
        }

        // 6th attempt using the previously valid code must now fail because pending_pair was wiped
        let (ws, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
        let (mut tx, mut rx) = ws.split();
        let _ = rx.next().await.unwrap().unwrap();
        tx.send(tokio_tungstenite::tungstenite::Message::Text(
            serde_json::to_string(&ExtToRelay::PairRequest {
                code: pair_resp.code,
                browser_name: "Chrome".to_string(),
                extension_version: "0.2.2".to_string(),
            })
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();
        let reply = rx.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(matches!(
            serde_json::from_str::<RelayToExt>(&reply).unwrap(),
            RelayToExt::PairErr { .. }
        ));

        let _ = shutdown_tx.send(());
        let _ = handle.await;
    }

    #[tokio::test]
    async fn ws_rejects_untrusted_http_origins_with_403() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());
        let (addr, shutdown_tx, handle) = start_relay_server(paths, 0).await.unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();

        for evil_origin in ["https://evil.example", "http://127.0.0.1:3000", "null"] {
            let resp = http
                .get(format!("http://{addr}/ws"))
                .header(header::ORIGIN, evil_origin)
                .header(header::CONNECTION, "Upgrade")
                .header(header::UPGRADE, "websocket")
                .header("Sec-WebSocket-Version", "13")
                .header("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
                .send()
                .await
                .unwrap();
            assert_eq!(
                resp.status(),
                StatusCode::FORBIDDEN,
                "Origin '{evil_origin}' should be rejected with 403"
            );
        }

        let _ = shutdown_tx.send(());
        let _ = handle.await;
    }

    #[tokio::test]
    async fn hell_loop_5_restarts_with_alternating_corruption_and_stale_tmp_files() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());
        let http = reqwest::Client::builder().no_proxy().build().unwrap();

        // Initial pair
        let (addr0, sd0, h0) = start_relay_server(paths.clone(), 0).await.unwrap();
        let token = load_or_create_relay_token(&paths).unwrap();
        let (browser_id, secret, tx0, rx0) =
            pair_test_browser(addr0, &token, &http, "Google Chrome", "0.2.2").await;
        drop(tx0);
        drop(rx0);
        let _ = sd0.send(());
        let _ = h0.await;

        let bak_path = backup_path_for(&paths.paired_browsers_path);
        for round in 0..5usize {
            // Plant orphan temp files on every cycle
            std::fs::write(
                paths.home_dir.join(format!(".paired_browsers.json.crash-{round}.tmp")),
                "partial-crash-garbage",
            )
            .unwrap();

            match round {
                0 => std::fs::write(&paths.paired_browsers_path, vec![0u8; 347]).unwrap(),
                1 => std::fs::write(&paths.paired_browsers_path, b"").unwrap(),
                2 => std::fs::remove_file(&paths.paired_browsers_path).unwrap(),
                3 => std::fs::write(&bak_path, vec![0u8; 200]).unwrap(),
                _ => std::fs::write(&paths.paired_browsers_path, "{\"browsers\":{\"half").unwrap(),
            }

            let (addr, sd, h) = start_relay_server(paths.clone(), 0).await.unwrap();
            let (reply, tx, rx) =
                auth_test_browser(addr, &browser_id, &secret, "Google Chrome", "0.2.2").await;
            assert!(
                matches!(reply, RelayToExt::AuthOk { .. }),
                "hell loop round {round} failed: {reply:?}"
            );

            // Stale .tmp files must be swept on startup
            let tmp_left = std::fs::read_dir(&paths.home_dir)
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
                .count();
            assert_eq!(tmp_left, 0, "stale .tmp leaked in round {round}");

            drop(tx);
            drop(rx);
            let _ = sd.send(());
            let _ = h.await;
        }
    }

    #[tokio::test]
    async fn concurrent_20_ws_auth_and_pair_list_storm_zero_corruption_zero_rewrite() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());
        let (addr, shutdown_tx, handle) = start_relay_server(paths.clone(), 0).await.unwrap();
        let token = load_or_create_relay_token(&paths).unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();

        let (browser_id, secret, tx0, rx0) =
            pair_test_browser(addr, &token, &http, "Google Chrome", "0.2.2").await;
        drop(tx0);
        drop(rx0);
        tokio::time::sleep(Duration::from_millis(50)).await;

        let before_bytes = std::fs::read(&paths.paired_browsers_path).unwrap();
        let mut tasks = Vec::new();
        for _ in 0..20 {
            let bid = browser_id.clone();
            let sec = secret.clone();
            tasks.push(tokio::spawn(async move {
                let (reply, tx, rx) =
                    auth_test_browser(addr, &bid, &sec, "Google Chrome", "0.2.2").await;
                assert!(matches!(reply, RelayToExt::AuthOk { .. }));
                drop(tx);
                drop(rx);
            }));
        }
        for _ in 0..10 {
            let client = http.clone();
            let tok = token.clone();
            tasks.push(tokio::spawn(async move {
                let res: PairListResponse = client
                    .get(format!("http://{addr}/api/pair/list"))
                    .header(header::AUTHORIZATION, format!("Bearer {tok}"))
                    .send()
                    .await
                    .unwrap()
                    .json()
                    .await
                    .unwrap();
                assert_eq!(res.browsers.len(), 1);
            }));
        }
        for t in tasks {
            t.await.unwrap();
        }
        assert_eq!(std::fs::read(&paths.paired_browsers_path).unwrap(), before_bytes);

        let _ = shutdown_tx.send(());
        let _ = handle.await;
    }

    #[tokio::test]
    async fn disconnect_fails_5_concurrent_in_flight_commands_immediately() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());
        let (addr, shutdown_tx, handle) = start_relay_server(paths.clone(), 0).await.unwrap();
        let token = load_or_create_relay_token(&paths).unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();

        let (_bid, _sec, ws_tx, mut ws_rx) =
            pair_test_browser(addr, &token, &http, "Chrome", "0.2.2").await;

        let dropper = tokio::spawn(async move {
            // Receive first command then drop socket while all 5 are in flight
            let _ = ws_rx.next().await;
            tokio::time::sleep(Duration::from_millis(40)).await;
            drop(ws_tx);
            drop(ws_rx);
        });

        let t0 = Instant::now();
        let mut reqs = Vec::new();
        for i in 0..5 {
            let client = http.clone();
            let tok = token.clone();
            reqs.push(tokio::spawn(async move {
                client
                    .post(format!("http://{addr}/api/cmd"))
                    .header(header::AUTHORIZATION, format!("Bearer {tok}"))
                    .json(&CommandRequest {
                        browser_id: None,
                        method: "wait".to_string(),
                        params: serde_json::json!({ "target": format!("#never-{i}") }),
                        timeout_ms: Some(15_000),
                    })
                    .send()
                    .await
                    .unwrap()
                    .json::<CommandResponse>()
                    .await
                    .unwrap()
            }));
        }

        for r in reqs {
            let resp = r.await.unwrap();
            assert!(!resp.ok);
        }
        assert!(
            t0.elapsed() < Duration::from_secs(2),
            "5 concurrent commands should fail fast on disconnect, took {:?}",
            t0.elapsed()
        );

        let _ = dropper.await;
        let _ = shutdown_tx.send(());
        let _ = handle.await;
    }

    #[tokio::test]
    async fn multi_browser_selection_preserves_default_and_never_falls_back_on_explicit_target() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());
        let (addr, shutdown_tx, handle) = start_relay_server(paths.clone(), 0).await.unwrap();
        let token = load_or_create_relay_token(&paths).unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();

        let (chrome_id, _chrome_sec, mut chrome_tx, mut chrome_rx) =
            pair_test_browser(addr, &token, &http, "Google Chrome", "0.2.2").await;
        let (edge_id, _edge_sec, mut edge_tx, mut edge_rx) =
            pair_test_browser(addr, &token, &http, "Microsoft Edge", "0.2.2").await;

        // Echo browser tag back on every command
        let c_task = tokio::spawn(async move {
            while let Some(Ok(tokio_tungstenite::tungstenite::Message::Text(txt))) = chrome_rx.next().await {
                if let Ok(RelayToExt::Cmd { id, params, .. }) = serde_json::from_str::<RelayToExt>(&txt) {
                    let reply = ExtToRelay::CmdResult {
                        id,
                        ok: true,
                        result: Some(serde_json::json!({ "from": "chrome", "params": params })),
                        error: None,
                    };
                    let _ = chrome_tx
                        .send(tokio_tungstenite::tungstenite::Message::Text(
                            serde_json::to_string(&reply).unwrap().into(),
                        ))
                        .await;
                }
            }
        });
        let e_task = tokio::spawn(async move {
            while let Some(Ok(tokio_tungstenite::tungstenite::Message::Text(txt))) = edge_rx.next().await {
                if let Ok(RelayToExt::Cmd { id, params, .. }) = serde_json::from_str::<RelayToExt>(&txt) {
                    let reply = ExtToRelay::CmdResult {
                        id,
                        ok: true,
                        result: Some(serde_json::json!({ "from": "edge", "params": params })),
                        error: None,
                    };
                    let _ = edge_tx
                        .send(tokio_tungstenite::tungstenite::Message::Text(
                            serde_json::to_string(&reply).unwrap().into(),
                        ))
                        .await;
                }
            }
        });

        // 1. Explicit alias "edge" routes strictly to Edge
        let edge_res: CommandResponse = http
            .post(format!("http://{addr}/api/cmd"))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .json(&CommandRequest {
                browser_id: Some("edge".to_string()),
                method: "tabs_list".to_string(),
                params: serde_json::json!({}),
                timeout_ms: Some(5_000),
            })
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(edge_res.ok);
        assert_eq!(edge_res.result.unwrap()["from"], "edge");

        // 2. Unspecified browser_id MUST still route to default (Chrome), never ping-ponging to Edge!
        let default_res: CommandResponse = http
            .post(format!("http://{addr}/api/cmd"))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .json(&CommandRequest {
                browser_id: None,
                method: "tabs_list".to_string(),
                params: serde_json::json!({}),
                timeout_ms: Some(5_000),
            })
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(default_res.ok);
        assert_eq!(default_res.result.unwrap()["from"], "chrome");

        // 3. Status reports default_browser_id == chrome_id and is_default flags accurately
        let st: StatusResponse = http
            .get(format!("http://{addr}/api/status"))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(st.default_browser_id.as_deref(), Some(chrome_id.as_str()));
        assert!(st.browsers.iter().any(|b| b.browser_id == chrome_id && b.is_default));
        assert!(st.browsers.iter().any(|b| b.browser_id == edge_id && !b.is_default));

        // 4. Switch default via /api/pair/default using friendly alias "edge"
        let sw: PairDefaultResponse = http
            .post(format!("http://{addr}/api/pair/default"))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .json(&PairDefaultRequest {
                browser_id: "edge".to_string(),
            })
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(sw.default_browser_id, edge_id);

        let after_sw: CommandResponse = http
            .post(format!("http://{addr}/api/cmd"))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .json(&CommandRequest {
                browser_id: None,
                method: "tabs_list".to_string(),
                params: serde_json::json!({}),
                timeout_ms: Some(5_000),
            })
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(after_sw.ok);
        assert_eq!(after_sw.result.unwrap()["from"], "edge");

        // 5. Explicit request for an offline browser MUST fail loudly (never fall back to Chrome/Edge)
        let missing: CommandResponse = http
            .post(format!("http://{addr}/api/cmd"))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .json(&CommandRequest {
                browser_id: Some("brave".to_string()),
                method: "tabs_list".to_string(),
                params: serde_json::json!({}),
                timeout_ms: Some(5_000),
            })
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(!missing.ok);
        assert!(
            missing.error.unwrap_or_default().contains("not connected"),
            "missing browser must report explicit error"
        );

        // 6. MCP tools/call with browser: "edge" routes strictly to Edge and strips "browser" from extension params
        let mcp_edge = crate::mcp::handle_rpc_line(
            &serde_json::json!({
                "jsonrpc": "2.0",
                "id": 99,
                "method": "tools/call",
                "params": {
                    "name": "pond_tabs",
                    "arguments": { "browser": "edge", "action": "list" }
                }
            })
            .to_string(),
            &paths,
            addr.port(),
        )
        .await
        .unwrap();
        assert_eq!(mcp_edge["result"]["isError"], false);
        let mcp_body: serde_json::Value =
            serde_json::from_str(mcp_edge["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        assert_eq!(mcp_body["from"], "edge");
        assert!(mcp_body["params"].get("browser").is_none());

        c_task.abort();
        e_task.abort();
        let _ = shutdown_tx.send(());
        let _ = handle.await;
    }
}
