use base64::Engine;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::Mutex;
use tokio::task::JoinSet;

use crate::client::RelayClient;
use crate::config::PondPaths;

pub fn tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "pond_status",
            "description": "Check Pond relay status, default_browser_id, and all connected Chrome/Edge browsers (each tagged with is_default).",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
            "name": "pond_tabs",
            "description": "List, open, close, or adopt browser tabs managed by Pond. `open` opens a tab at `url`, waits for load, and optionally returns content immediately via `return` ('read'|'markdown'|'links'|'snapshot').",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "browser": { "type": "string", "description": "Optional target browser: exact browser_id or unambiguous name/alias (e.g. 'chrome', 'edge'). Omit to use Pond's default browser." },
                    "action": { "type": "string", "enum": ["list", "open", "close", "adopt", "group_close"] },
                    "session": { "type": "string" },
                    "url": { "type": "string" },
                    "tab_id": { "type": "integer" },
                    "new_tab": { "type": "boolean" },
                    "wait_until": { "type": "string", "enum": ["domcontentloaded", "load", "networkidle", "none"] },
                    "wait_for": { "type": "string" },
                    "wait_settle_ms": { "type": "integer" },
                    "return": { "type": "string", "enum": ["none", "read", "markdown", "links", "snapshot"] },
                    "scope": { "type": "string" },
                    "max_chars": { "type": "integer" },
                    "max_elements": { "type": "integer" }
                },
                "required": ["action"]
            }
        }),
        json!({
            "name": "pond_navigate",
            "description": "Navigate a session or tab to a URL and wait for readiness (domcontentloaded, load, networkidle, or commit). Supports one-hop `wait_for`, SPA `wait_settle_ms`, and inline `return` ('read'|'markdown'|'links'|'snapshot') to eliminate extra roundtrips.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "browser": { "type": "string", "description": "Optional target browser: exact browser_id or unambiguous name/alias (e.g. 'chrome', 'edge'). Omit to use Pond's default browser." },
                    "url": { "type": "string" },
                    "session": { "type": "string" },
                    "tab_id": { "type": "integer" },
                    "wait_until": { "type": "string", "enum": ["domcontentloaded", "load", "networkidle", "commit"] },
                    "wait_for": { "type": "string" },
                    "wait_settle_ms": { "type": "integer" },
                    "return": { "type": "string", "enum": ["none", "read", "markdown", "links", "snapshot"] },
                    "scope": { "type": "string" },
                    "max_chars": { "type": "integer" },
                    "max_elements": { "type": "integer" },
                    "viewport_only": { "type": "boolean" },
                    "timeout_ms": { "type": "integer" }
                },
                "required": ["url"]
            }
        }),
        json!({
            "name": "pond_snapshot",
            "description": "Return a compact @e1..@eN interactive outline of the active page (pierces open Shadow DOM and same-origin iframes). Defaults to ultra-compact text format (~10x fewer tokens than JSON).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "browser": { "type": "string", "description": "Optional target browser: exact browser_id or unambiguous name/alias (e.g. 'chrome', 'edge'). Omit to use Pond's default browser." },
                    "session": { "type": "string" },
                    "tab_id": { "type": "integer" },
                    "max_elements": { "type": "integer" },
                    "viewport_only": { "type": "boolean" },
                    "scope": { "type": "string" },
                    "format": { "type": "string", "enum": ["compact", "json"] }
                }
            }
        }),
        json!({
            "name": "pond_act",
            "description": "Perform browser interactions: click, fill, select, press (combos like Control+K), hover, scroll (supports inner containers, target, or top/bottom), wait (selector/text/url/condition/networkidle/settled/delay), eval, read (text/markdown/links), upload, back, forward, reload, dialog, batch (multi-step in 1 roundtrip), or fetch_many (parallel authenticated extraction across up to 16 URLs with auto tab cleanup).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "browser": { "type": "string", "description": "Optional target browser: exact browser_id or unambiguous name/alias (e.g. 'chrome', 'edge'). Omit to use Pond's default browser." },
                    "action": {
                        "type": "string",
                        "enum": [
                            "click", "fill", "select", "press", "hover", "scroll",
                            "wait", "eval", "read", "upload", "back", "forward", "reload", "dialog",
                            "batch", "fetch_many"
                        ]
                    },
                    "session": { "type": "string" },
                    "tab_id": { "type": "integer" },
                    "target": { "type": "string" },
                    "value": { "type": "string" },
                    "key": { "type": "string" },
                    "files": { "type": "array", "items": { "type": "string" } },
                    "urls": { "type": "array", "items": { "type": "string" } },
                    "concurrency": { "type": "integer" },
                    "wait_until": { "type": "string", "enum": ["domcontentloaded", "load", "networkidle", "commit"] },
                    "wait_for": { "type": "string" },
                    "wait_settle_ms": { "type": "integer" },
                    "scope": { "type": "string" },
                    "max_chars": { "type": "integer" },
                    "max_elements": { "type": "integer" },
                    "format": { "type": "string", "enum": ["text", "markdown", "links", "snapshot"] },
                    "direction": { "type": "string", "enum": ["up", "down", "top", "bottom"] },
                    "text": { "type": "string" },
                    "url": { "type": "string" },
                    "condition": { "type": "string" },
                    "state": { "type": "string", "enum": ["visible", "attached", "hidden", "detached", "networkidle", "settled"] },
                    "steps": { "type": "array", "items": { "type": "object" } },
                    "world": { "type": "string", "enum": ["isolated", "main"] },
                    "timeout_ms": { "type": "integer" },
                    "force": { "type": "boolean" },
                    "accept": { "type": "boolean" },
                    "prompt_text": { "type": "string" }
                },
                "required": ["action"]
            }
        }),
        json!({
            "name": "pond_screenshot",
            "description": "Capture a screenshot (png, jpeg, or webp) of the tab and optionally save to disk (never steals OS focus; pass allow_focus=true to briefly switch tab inside Chrome if background tab is suspended).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "browser": { "type": "string", "description": "Optional target browser: exact browser_id or unambiguous name/alias (e.g. 'chrome', 'edge'). Omit to use Pond's default browser." },
                    "session": { "type": "string" },
                    "tab_id": { "type": "integer" },
                    "full_page": { "type": "boolean" },
                    "allow_focus": { "type": "boolean" },
                    "format": { "type": "string", "enum": ["png", "jpeg", "webp"] },
                    "quality": { "type": "integer" },
                    "out_path": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "pond_handoff",
            "description": "Pause and show an interactive Continue card so the user can complete login/2FA/CAPTCHA.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "browser": { "type": "string", "description": "Optional target browser: exact browser_id or unambiguous name/alias (e.g. 'chrome', 'edge'). Omit to use Pond's default browser." },
                    "message": { "type": "string" },
                    "session": { "type": "string" },
                    "tab_id": { "type": "integer" },
                    "timeout_ms": { "type": "integer" }
                },
                "required": ["message"]
            }
        }),
    ]
}

#[cfg(test)]
pub async fn handle_rpc_line(
    line: &str,
    paths: &PondPaths,
    port: u16,
) -> Option<Value> {
    let client = RelayClient::new(paths, port).ok().map(Arc::new);
    handle_rpc_line_with_client(line, paths, port, client).await
}

async fn handle_rpc_line_with_client(
    line: &str,
    paths: &PondPaths,
    port: u16,
    shared_client: Option<Arc<RelayClient>>,
) -> Option<Value> {
    let req: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(e) => {
            return Some(json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32700, "message": format!("Parse error: {e}") }
            }));
        }
    };

    let id = req.get("id").cloned();
    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

    if method == "notifications/initialized" || id.is_none() {
        return None;
    }

    let req_id = id.unwrap_or(Value::Null);
    let resp = match method {
        "initialize" => {
            let requested = params
                .get("protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or("2024-11-05");
            let version = if requested == "2025-03-26" {
                "2025-03-26"
            } else {
                "2024-11-05"
            };
            json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": version,
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "pond", "version": env!("CARGO_PKG_VERSION") }
                }
            })
        }
        "ping" => json!({ "jsonrpc": "2.0", "id": req_id, "result": {} }),
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": { "tools": tool_definitions() }
        }),
        "tools/call" => {
            let tool_name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let tool_res = dispatch_tool(paths, port, shared_client, tool_name, args).await;
            json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": tool_res
            })
        }
        _ => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "error": { "code": -32601, "message": format!("Method not found: {method}") }
        }),
    };
    Some(resp)
}

async fn dispatch_tool(
    paths: &PondPaths,
    port: u16,
    shared_client: Option<Arc<RelayClient>>,
    name: &str,
    mut args: Value,
) -> Value {
    let client = match shared_client {
        Some(c) => c,
        None => match RelayClient::new(paths, port) {
            Ok(c) => Arc::new(c),
            Err(e) => return mcp_error(e),
        },
    };

    let browser = args
        .get("browser")
        .or_else(|| args.get("browser_id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(obj) = args.as_object_mut() {
        obj.remove("browser");
        obj.remove("browser_id");
    }

    match name {
        "pond_status" => match client.ensure_relay_running().await {
            Ok(st) => mcp_text(serde_json::to_string_pretty(&st).unwrap_or_default()),
            Err(e) => mcp_error(e),
        },
        "pond_tabs" => {
            let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("list");
            let method = match action {
                "list" => "tabs_list",
                "open" => "tabs_open",
                "close" => "tabs_close",
                "adopt" => "tabs_adopt",
                "group_close" => "tabs_group_close",
                other => return mcp_error(format!("Unsupported tabs action: {other}")),
            };
            let has_return = matches!(
                args.get("return").and_then(|v| v.as_str()),
                Some("read" | "markdown" | "links" | "snapshot")
            );
            let timeout = args.get("timeout_ms").and_then(|v| v.as_u64()).unwrap_or(45_000);
            if action == "open" && has_return {
                match client.call_cmd(browser, method, args, Some(timeout + 5_000)).await {
                    Ok(res) => mcp_text(format_nav_compound(&res)),
                    Err(e) => mcp_error(e),
                }
            } else {
                call_and_format(&client, browser, method, args, Some(timeout + 5_000)).await
            }
        }
        "pond_navigate" => {
            let timeout = args.get("timeout_ms").and_then(|v| v.as_u64()).unwrap_or(60_000);
            let has_return = matches!(
                args.get("return").and_then(|v| v.as_str()),
                Some("read" | "markdown" | "links" | "snapshot")
            );
            if has_return {
                match client.call_cmd(browser, "navigate", args, Some(timeout + 5_000)).await {
                    Ok(res) => mcp_text(format_nav_compound(&res)),
                    Err(e) => mcp_error(e),
                }
            } else {
                call_and_format(&client, browser, "navigate", args, Some(timeout + 5_000)).await
            }
        }
        "pond_snapshot" => {
            let want_json = args.get("format").and_then(|v| v.as_str()) == Some("json");
            match client.call_cmd(browser, "snapshot", args, Some(30_000)).await {
                Ok(res) => {
                    if want_json {
                        mcp_text(serde_json::to_string(&res).unwrap_or_default())
                    } else {
                        mcp_text(format_snapshot_compact(&res))
                    }
                }
                Err(e) => mcp_error(e),
            }
        }
        "pond_act" => {
            let action = args
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if !matches!(
                action.as_str(),
                "click"
                    | "fill"
                    | "select"
                    | "press"
                    | "hover"
                    | "scroll"
                    | "wait"
                    | "eval"
                    | "read"
                    | "upload"
                    | "back"
                    | "forward"
                    | "reload"
                    | "dialog"
                    | "batch"
                    | "fetch_many"
            ) {
                return mcp_error(format!("Unsupported action: {action}"));
            }
            let default_timeout = match action.as_str() {
                "fetch_many" => 120_000,
                "batch" => 60_000,
                _ => 30_000,
            };
            let timeout = args
                .get("timeout_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(default_timeout);
            let relay_timeout = if action == "fetch_many" {
                timeout.max(90_000) + 15_000
            } else {
                timeout + 5_000
            };
            if action == "read" {
                let is_links = args.get("format").and_then(|v| v.as_str()) == Some("links");
                match client.call_cmd(browser, "read", args, Some(relay_timeout)).await {
                    Ok(res) => {
                        if is_links {
                            mcp_text(serde_json::to_string(&res).unwrap_or_default())
                        } else {
                            mcp_text(format_read_compact(&res))
                        }
                    }
                    Err(e) => mcp_error(e),
                }
            } else if action == "fetch_many" {
                match client.call_cmd(browser, "fetch_many", args, Some(relay_timeout)).await {
                    Ok(res) => mcp_text(format_fetch_many_compact(&res)),
                    Err(e) => mcp_error(e),
                }
            } else {
                call_and_format(&client, browser, &action, args, Some(relay_timeout)).await
            }
        }
        "pond_screenshot" => {
            let out_path = args.get("out_path").and_then(|v| v.as_str()).map(PathBuf::from);
            let mime = match args.get("format").and_then(|v| v.as_str()) {
                Some("jpeg") => "image/jpeg",
                Some("webp") => "image/webp",
                _ => "image/png",
            };
            match client.call_cmd(browser, "screenshot", args, Some(30_000)).await {
                Ok(res) => {
                    let b64 = res.get("base64").and_then(|v| v.as_str()).unwrap_or("");
                    let actual_mime = res
                        .get("mimeType")
                        .and_then(|v| v.as_str())
                        .unwrap_or(mime);
                    let mut content = vec![json!({
                        "type": "image",
                        "data": b64,
                        "mimeType": actual_mime
                    })];
                    if let Some(p) = out_path {
                        if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64) {
                            if let Some(parent) = p.parent() {
                                let _ = std::fs::create_dir_all(parent);
                            }
                            if std::fs::write(&p, bytes).is_ok() {
                                content.push(json!({
                                    "type": "text",
                                    "text": format!("Saved screenshot to {}", p.display())
                                }));
                            }
                        }
                    }
                    json!({ "content": content, "isError": false })
                }
                Err(e) => mcp_error(e),
            }
        }
        "pond_handoff" => {
            let timeout = args.get("timeout_ms").and_then(|v| v.as_u64()).unwrap_or(600_000);
            call_and_format(&client, browser, "handoff", args, Some(timeout + 5_000)).await
        }
        other => mcp_error(format!("Unknown tool: {other}")),
    }
}

async fn call_and_format(
    client: &RelayClient,
    browser_id: Option<String>,
    method: &str,
    params: Value,
    timeout_ms: Option<u64>,
) -> Value {
    match client.call_cmd(browser_id, method, params, timeout_ms).await {
        Ok(res) => mcp_text(serde_json::to_string(&res).unwrap_or_default()),
        Err(e) => mcp_error(e),
    }
}

pub(crate) fn format_snapshot_compact(res: &Value) -> String {
    let url = res.get("url").and_then(|v| v.as_str()).unwrap_or("");
    let title = res.get("title").and_then(|v| v.as_str()).unwrap_or("");
    let lines = res.get("lines").and_then(|v| v.as_array());
    let truncated = res.get("truncated").and_then(|v| v.as_bool()).unwrap_or(false);
    let total = res.get("totalVisible").and_then(|v| v.as_u64());
    let remaining = res.get("remainingCandidates").and_then(|v| v.as_u64());

    let mut out = String::with_capacity(2048);
    out.push_str("URL: ");
    out.push_str(url);
    out.push('\n');
    if !title.is_empty() {
        out.push_str("Title: ");
        out.push_str(title);
        out.push('\n');
    }
    if let Some(arr) = lines {
        for line in arr {
            if let Some(s) = line.as_str() {
                out.push_str(s);
                out.push('\n');
            }
        }
        if truncated {
            if let Some(t) = total {
                out.push_str(&format!(
                    "[truncated: showing {} of {} visible; pass scope/viewport_only/max_elements to narrow]\n",
                    arr.len(),
                    t
                ));
            } else if let Some(rem) = remaining {
                out.push_str(&format!(
                    "[truncated: showing {} elements (~{} more candidates); pass scope/viewport_only/max_elements]\n",
                    arr.len(),
                    rem
                ));
            } else {
                out.push_str(&format!(
                    "[truncated: showing {} elements; pass scope/viewport_only/max_elements]\n",
                    arr.len()
                ));
            }
        }
    }
    out.trim_end().to_string()
}

pub(crate) fn format_read_compact(res: &Value) -> String {
    let url = res.get("url").and_then(|v| v.as_str()).unwrap_or("");
    let title = res.get("title").and_then(|v| v.as_str()).unwrap_or("");
    let text = res.get("text").and_then(|v| v.as_str()).unwrap_or("");
    let truncated = res.get("truncated").and_then(|v| v.as_bool()).unwrap_or(false);
    let total_len = res.get("length").and_then(|v| v.as_u64()).unwrap_or(0);

    let mut out = String::with_capacity(text.len() + 160);
    out.push_str("URL: ");
    out.push_str(url);
    out.push('\n');
    if !title.is_empty() {
        out.push_str("Title: ");
        out.push_str(title);
        out.push('\n');
    }
    out.push_str("---\n");
    out.push_str(text);
    if truncated {
        out.push_str(&format!(
            "\n[truncated: showing {} of {} chars; pass higher max_chars or scope]",
            text.chars().count(),
            total_len
        ));
    }
    out
}

pub(crate) fn format_nav_compound(res: &Value) -> String {
    let tab_id = res.get("tabId").and_then(|v| v.as_i64()).unwrap_or(0);
    if let Some(snap) = res.get("snapshot") {
        return format!("tabId: {tab_id}\n{}", format_snapshot_compact(snap));
    }
    if let Some(read) = res.get("read") {
        return format!("tabId: {tab_id}\n{}", format_read_compact(read));
    }
    serde_json::to_string(res).unwrap_or_default()
}

pub(crate) fn format_fetch_many_compact(res: &Value) -> String {
    let count = res.get("count").and_then(|v| v.as_u64()).unwrap_or(0);
    let ok_count = res.get("okCount").and_then(|v| v.as_u64()).unwrap_or(0);
    let mut out = format!("Fetched {ok_count}/{count} pages:\n");
    if let Some(items) = res.get("items").and_then(|v| v.as_array()) {
        for (i, item) in items.iter().enumerate() {
            let url = item.get("finalUrl").or_else(|| item.get("url")).and_then(|v| v.as_str()).unwrap_or("");
            let title = item.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let ms = item.get("durationMs").and_then(|v| v.as_u64()).unwrap_or(0);
            let ok = item.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
            out.push_str(&format!("\n=== [{}] {} ({url}) [{}ms] ===\n", i + 1, if title.is_empty() { "Page" } else { title }, ms));
            if !ok {
                let err = item.get("error").and_then(|v| v.as_str()).unwrap_or("Unknown error");
                out.push_str(&format!("ERROR: {err}\n"));
            } else if let Some(lines) = item.get("lines").and_then(|v| v.as_array()) {
                for l in lines {
                    if let Some(s) = l.as_str() {
                        out.push_str(s);
                        out.push('\n');
                    }
                }
            } else if let Some(text) = item.get("text").and_then(|v| v.as_str()) {
                out.push_str(text);
                out.push('\n');
            }
        }
    }
    out.trim_end().to_string()
}

fn mcp_text(text: String) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "isError": false })
}

fn mcp_error(msg: String) -> Value {
    json!({ "content": [{ "type": "text", "text": msg }], "isError": true })
}

pub async fn run_mcp_stdio(paths: PondPaths, port: u16) -> Result<(), String> {
    let stdin = tokio::io::stdin();
    let stdout = Arc::new(Mutex::new(tokio::io::stdout()));
    let shared_client = RelayClient::new(&paths, port).ok().map(Arc::new);
    let paths = Arc::new(paths);
    let mut lines = BufReader::new(stdin).lines();
    let mut tasks = JoinSet::new();

    while let Ok(Some(line)) = lines.next_line().await {
        // Reap completed RPC tasks continuously so long-lived MCP sessions never leak handles.
        while tasks.try_join_next().is_some() {}

        let trimmed = line.trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        let paths_cloned = Arc::clone(&paths);
        let client_cloned = shared_client.clone();
        let out_cloned = Arc::clone(&stdout);
        tasks.spawn(async move {
            if let Some(resp) =
                handle_rpc_line_with_client(&trimmed, &paths_cloned, port, client_cloned).await
            {
                if let Ok(encoded) = serde_json::to_string(&resp) {
                    let mut guard = out_cloned.lock().await;
                    let _ = guard.write_all(format!("{encoded}\n").as_bytes()).await;
                    let _ = guard.flush().await;
                }
            }
        });
    }
    while tasks.join_next().await.is_some() {}
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[tokio::test]
    async fn mcp_initialize_and_tools_list_are_pure_browser_bridge() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());

        let init_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": { "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": { "name": "test" } }
        });
        let init_resp = handle_rpc_line(&init_req.to_string(), &paths, 19816)
            .await
            .unwrap();
        assert_eq!(init_resp["result"]["serverInfo"]["name"], "pond");
        assert_eq!(init_resp["result"]["protocolVersion"], "2025-03-26");

        let notif = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        assert!(handle_rpc_line(&notif.to_string(), &paths, 19816).await.is_none());

        let list_req = json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" });
        let list_resp = handle_rpc_line(&list_req.to_string(), &paths, 19816)
            .await
            .unwrap();
        let tools = list_resp["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 7);
        assert!(tools.iter().any(|t| t["name"] == "pond_snapshot"));
        assert!(!tools.iter().any(|t| t["name"] == "pond_flow_generate"));
    }

    #[tokio::test]
    async fn mcp_rejects_unknown_method_and_parse_error() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());

        let bad = handle_rpc_line("{not valid json", &paths, 19816).await.unwrap();
        assert_eq!(bad["error"]["code"], -32700);

        let unknown = handle_rpc_line(
            &json!({"jsonrpc": "2.0", "id": 9, "method": "bogus/op"}).to_string(),
            &paths,
            19816,
        )
        .await
        .unwrap();
        assert_eq!(unknown["error"]["code"], -32601);
    }

    #[test]
    fn compact_snapshot_and_read_formatters_cut_bloat() {
        let snap = json!({
            "url": "https://example.com/app",
            "title": "Demo App",
            "lines": [
                "@e1 button \"Submit Order\"",
                "@e2 input \"Work Email\" value=\"a@b.com\""
            ],
            "elements": [
                { "ref": "@e1", "tag": "button", "role": "button", "label": "Submit Order", "disabled": false },
                { "ref": "@e2", "tag": "input", "role": "input", "label": "Work Email", "disabled": false }
            ],
            "truncated": true,
            "remainingCandidates": 42
        });
        let compact = format_snapshot_compact(&snap);
        let pretty_json = serde_json::to_string_pretty(&snap).unwrap();
        assert!(compact.contains("URL: https://example.com/app"));
        assert!(compact.contains("@e1 button \"Submit Order\""));
        assert!(compact.contains("~42 more candidates"));
        assert!(compact.len() * 2 < pretty_json.len());

        let read = json!({
            "url": "https://example.com/doc",
            "title": "Guide",
            "text": "Hello Pond",
            "length": 100,
            "truncated": true
        });
        let compact_read = format_read_compact(&read);
        assert!(compact_read.contains("URL: https://example.com/doc"));
        assert!(compact_read.contains("Hello Pond"));
        assert!(compact_read.contains("10 of 100 chars"));

        let nav_comp = format_nav_compound(&json!({
            "tabId": 77,
            "read": read
        }));
        assert!(nav_comp.starts_with("tabId: 77\nURL: https://example.com/doc"));

        let fetched = format_fetch_many_compact(&json!({
            "count": 2,
            "okCount": 1,
            "items": [
                { "url": "https://a.test", "title": "A", "ok": true, "durationMs": 42, "text": "Alpha" },
                { "url": "chrome://settings", "ok": false, "durationMs": 1, "error": "blocked" }
            ]
        }));
        assert!(fetched.contains("Fetched 1/2 pages:"));
        assert!(fetched.contains("=== [1] A (https://a.test) [42ms] ==="));
        assert!(fetched.contains("ERROR: blocked"));
    }

    #[tokio::test]
    async fn mcp_tool_call_handles_unknown_tool_and_missing_required_args_cleanly() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());

        let unknown_tool = handle_rpc_line(
            &json!({
                "jsonrpc": "2.0",
                "id": 21,
                "method": "tools/call",
                "params": { "name": "pond_nonexistent", "arguments": {} }
            })
            .to_string(),
            &paths,
            19816,
        )
        .await
        .unwrap();
        assert_eq!(unknown_tool["result"]["isError"], true);

        let bad_tabs_action = handle_rpc_line(
            &json!({
                "jsonrpc": "2.0",
                "id": 22,
                "method": "tools/call",
                "params": { "name": "pond_tabs", "arguments": { "action": "bogus_action" } }
            })
            .to_string(),
            &paths,
            19816,
        )
        .await
        .unwrap();
        assert_eq!(bad_tabs_action["result"]["isError"], true);

        // Notification without id must return None (no response)
        let notif = handle_rpc_line(
            &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }).to_string(),
            &paths,
            19816,
        )
        .await;
        assert!(notif.is_none());
    }

    #[test]
    fn mcp_action_tools_all_expose_first_class_browser_selector() {
        let tools = tool_definitions();
        for tool in tools {
            let name = tool["name"].as_str().unwrap_or("");
            if name == "pond_status" {
                continue;
            }
            let props = tool["inputSchema"]["properties"].as_object().unwrap();
            assert!(
                props.contains_key("browser"),
                "MCP tool {name} must expose optional `browser` selector"
            );
        }
    }
}
