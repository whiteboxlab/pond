mod client;
mod config;
mod installer;
mod mcp;
mod protocol;
mod relay;

use base64::Engine;
use clap::{Parser, Subcommand};
use serde_json::{json, Value};
use std::fs;
use std::net::TcpStream;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use client::RelayClient;
use config::{
    load_or_create_relay_token, resolve_relay_port, PairedStore, PondPaths, StoreHealth,
};
use installer::{
    inspect_agent_mcp_entry, install_for_targets, install_windows_relay_task,
    is_windows_relay_task_installed, start_windows_relay_task, uninstall_for_targets,
    uninstall_windows_relay_task, AgentTarget,
};

#[cfg(windows)]
extern "system" {
    fn FreeConsole() -> i32;
}

#[derive(Parser)]
#[command(name = "pond", version, about = "Pond — Local-first pure-CDP AI browser bridge (CLI & MCP)")]
struct Cli {
    #[arg(long, global = true, help = "Override Pond data directory (defaults to POND_HOME or ~/.pond)")]
    home: Option<PathBuf>,

    #[arg(long, global = true, help = "Override local relay port (default 19816)")]
    port: Option<u16>,

    #[arg(long, global = true, help = "Target specific paired browser id")]
    browser: Option<String>,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Start the local Pond HTTP/WebSocket relay
    Serve {
        /// Detach console window on Windows when started from Task Scheduler
        #[arg(long)]
        background: bool,
    },
    /// Run the Pond stdio MCP server
    Mcp,
    /// Check relay status and connected browser extensions
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Run full local diagnostics (paths, token, relay, paired browsers, MCP configs, task)
    Doctor {
        #[arg(long)]
        json: bool,
    },
    /// Pair a browser extension or manage paired browsers
    Pair {
        #[arg(long, default_value_t = 180)]
        wait: u64,
        #[arg(long)]
        list: bool,
        #[arg(long)]
        revoke: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Manage background Windows Scheduled Task relay
    Relay {
        #[command(subcommand)]
        action: RelayAction,
    },
    /// Install Pond MCP config into AI clients and register background relay task
    Install {
        #[arg(long, value_enum, num_args = 1.., default_values_t = [AgentTarget::Antigravity])]
        agent: Vec<AgentTarget>,
        #[arg(long)]
        no_task: bool,
        /// Print a generic MCP server JSON snippet (for WorkBuddy, Windsurf, Cline, Cherry Studio, etc.) without writing files
        #[arg(long)]
        print_mcp: bool,
    },
    /// Remove Pond MCP config from AI clients and unregister background relay task
    Uninstall {
        #[arg(long, value_enum, num_args = 1.., default_values_t = [AgentTarget::All])]
        agent: Vec<AgentTarget>,
    },
    /// Open a URL in a Pond session tab
    Open {
        url: String,
        #[arg(long, default_value = "default")]
        session: String,
        #[arg(long, default_value = "domcontentloaded")]
        wait_until: String,
        #[arg(long)]
        wait_for: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Manage session and adopted tabs
    Tabs {
        #[command(subcommand)]
        action: TabsAction,
    },
    /// Print compact @e1..@eN interactive element snapshot
    Snapshot {
        #[arg(long, default_value = "default")]
        session: String,
        #[arg(long)]
        tab: Option<i64>,
        #[arg(long, default_value_t = 120)]
        max_elements: usize,
        #[arg(long)]
        viewport_only: bool,
        #[arg(long)]
        scope: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Extract readable text, markdown, or links from main/article content of the page
    Read {
        #[arg(long)]
        scope: Option<String>,
        #[arg(long, default_value_t = 8000)]
        max_chars: usize,
        #[arg(long, default_value = "text")]
        format: String,
        #[arg(long, default_value = "default")]
        session: String,
        #[arg(long)]
        tab: Option<i64>,
        #[arg(long)]
        json: bool,
    },
    /// Select an option inside a native <select> element by value or label
    Select {
        target: String,
        value: String,
        #[arg(long, default_value = "default")]
        session: String,
        #[arg(long)]
        tab: Option<i64>,
    },
    /// Attach local file(s) to an <input type="file"> element
    Upload {
        target: String,
        #[arg(required = true)]
        files: Vec<String>,
        #[arg(long, default_value = "default")]
        session: String,
        #[arg(long)]
        tab: Option<i64>,
    },
    /// Navigate back in session tab history
    Back {
        #[arg(long, default_value = "default")]
        session: String,
        #[arg(long)]
        tab: Option<i64>,
    },
    /// Navigate forward in session tab history
    Forward {
        #[arg(long, default_value = "default")]
        session: String,
        #[arg(long)]
        tab: Option<i64>,
    },
    /// Reload the active session tab
    Reload {
        #[arg(long)]
        force: bool,
        #[arg(long, default_value = "default")]
        session: String,
        #[arg(long)]
        tab: Option<i64>,
    },
    /// Click an element (@eN, CSS selector, or text=...)
    Click {
        target: String,
        #[arg(long, default_value = "default")]
        session: String,
        #[arg(long)]
        tab: Option<i64>,
        #[arg(long)]
        force: bool,
    },
    /// Fill text into an input, textarea, or contenteditable field
    Fill {
        target: String,
        value: String,
        #[arg(long, default_value = "default")]
        session: String,
        #[arg(long)]
        tab: Option<i64>,
    },
    /// Press a keyboard key or combo (Enter, Escape, Control+K, etc.)
    Press {
        key: String,
        #[arg(long, default_value = "default")]
        session: String,
        #[arg(long)]
        tab: Option<i64>,
    },
    /// Configure handling of the next JS alert/confirm/prompt dialog or read the last one
    Dialog {
        #[arg(long)]
        accept: Option<bool>,
        #[arg(long)]
        prompt_text: Option<String>,
        #[arg(long, default_value = "default")]
        session: String,
        #[arg(long)]
        tab: Option<i64>,
        #[arg(long)]
        json: bool,
    },
    /// Wait for a selector to become visible
    Wait {
        target: String,
        #[arg(long, default_value_t = 15)]
        timeout: u64,
        #[arg(long, default_value = "default")]
        session: String,
        #[arg(long)]
        tab: Option<i64>,
    },
    /// Evaluate a JavaScript expression in the active tab
    Eval {
        expr: String,
        #[arg(long)]
        main_world: bool,
        #[arg(long, default_value = "default")]
        session: String,
        #[arg(long)]
        tab: Option<i64>,
        #[arg(long)]
        json: bool,
    },
    /// Capture a PNG/JPEG/WebP screenshot to disk
    Screenshot {
        #[arg(long)]
        out: PathBuf,
        #[arg(long)]
        full_page: bool,
        #[arg(long, help = "Allow briefly activating the tab inside Chrome if background compositor is suspended")]
        allow_focus: bool,
        #[arg(long, default_value = "png")]
        format: String,
        #[arg(long)]
        quality: Option<u8>,
        #[arg(long, default_value = "default")]
        session: String,
        #[arg(long)]
        tab: Option<i64>,
    },
    /// Pause and ask the user to complete login/CAPTCHA/2FA in-browser
    Handoff {
        message: String,
        #[arg(long, default_value_t = 600)]
        timeout: u64,
        #[arg(long, default_value = "default")]
        session: String,
        #[arg(long)]
        tab: Option<i64>,
    },
}

#[derive(Subcommand)]
enum RelayAction {
    Install,
    Start,
    Stop,
    Status,
}

#[derive(Subcommand)]
enum TabsAction {
    List {
        #[arg(long)]
        session: Option<String>,
        #[arg(long)]
        json: bool,
    },
    Close {
        #[arg(long)]
        tab: i64,
    },
    Adopt {
        #[arg(long)]
        tab: i64,
        #[arg(long, default_value = "default")]
        session: String,
    },
    GroupClose {
        #[arg(long, default_value = "default")]
        session: String,
    },
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    let custom_home = cli
        .home
        .as_ref()
        .map(|p| p.to_string_lossy().to_string())
        .or_else(|| {
            std::env::var("POND_HOME")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        });

    let paths = match &cli.home {
        Some(dir) => PondPaths::from_home(dir.clone()),
        None => match PondPaths::resolve() {
            Ok(p) => p,
            Err(e) => {
                eprintln!("ERROR: {e}");
                std::process::exit(1);
            }
        },
    };
    let port = resolve_relay_port(cli.port);

    let exit_code = match run_cli(cli, paths, custom_home, port).await {
        Ok(code) => code,
        Err(err) => {
            eprintln!("ERROR: {err}");
            if err.contains("AUTH_REQUIRED") {
                2
            } else {
                1
            }
        }
    };
    std::process::exit(exit_code);
}

async fn run_cli(
    cli: Cli,
    paths: PondPaths,
    custom_home: Option<String>,
    port: u16,
) -> Result<i32, String> {
    let browser_id = cli.browser;

    match cli.command {
        Commands::Serve { background } => {
            #[cfg(windows)]
            if background {
                unsafe {
                    let _ = FreeConsole();
                }
            }
            let _ = background;
            relay::run_serve(paths, port).await?;
            Ok(0)
        }
        Commands::Mcp => {
            mcp::run_mcp_stdio(paths, port).await?;
            Ok(0)
        }
        Commands::Doctor { json } => {
            run_doctor(&paths, port, json).await
        }
        Commands::Status { json } => {
            let client = RelayClient::new(&paths, port)?;
            let st = match client.status().await {
                Ok(s) => s,
                Err(_) => {
                    if json {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&json!({
                                "relay_running": false,
                                "port": port,
                                "browsers": []
                            }))
                            .unwrap()
                        );
                    } else {
                        println!("Pond relay: offline (127.0.0.1:{port})");
                    }
                    return Ok(4);
                }
            };
            if json {
                println!("{}", serde_json::to_string_pretty(&st).map_err(|e| e.to_string())?);
            } else {
                println!(
                    "Pond relay: running on 127.0.0.1:{} (v{}) | Connected browsers: {}",
                    st.port,
                    st.version,
                    st.browsers.len()
                );
                for b in &st.browsers {
                    println!("  - {} ({}, v{})", b.browser_name, b.browser_id, b.extension_version);
                }
            }
            Ok(0)
        }
        Commands::Pair {
            wait,
            list,
            revoke,
            json,
        } => {
            let client = RelayClient::new(&paths, port)?;
            if list {
                let res = client.list_paired().await?;
                if json {
                    println!("{}", serde_json::to_string_pretty(&res).map_err(|e| e.to_string())?);
                } else if res.browsers.is_empty() {
                    println!("No paired browsers yet.");
                } else {
                    for b in res.browsers {
                        println!(
                            "{}  {} (v{}, last seen {})",
                            b.browser_id, b.browser_name, b.extension_version, b.last_seen_at
                        );
                    }
                }
                return Ok(0);
            }
            if let Some(id) = revoke {
                let removed = client.revoke_pair(&id).await?;
                if json {
                    println!("{}", json!({ "browser_id": id, "revoked": removed }));
                } else {
                    println!("Revoked {id}: {removed}");
                }
                return Ok(if removed { 0 } else { 1 });
            }

            let started = client.start_pair().await?;
            if json && wait == 0 {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "code": started.code,
                        "expires_in_secs": started.expires_in_secs,
                        "port": port
                    }))
                    .unwrap_or_default()
                );
                return Ok(0);
            }
            println!("Pond pairing code (valid {}s): {}", started.expires_in_secs, started.code);
            println!("Open the Pond Chrome/Edge extension popup and paste this code.");

            if wait == 0 {
                return Ok(0);
            }
            let deadline = Instant::now() + Duration::from_secs(wait);
            let before_ids: Vec<String> = client
                .status()
                .await?
                .browsers
                .into_iter()
                .map(|b| b.browser_id)
                .collect();

            while Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(800)).await;
                if let Ok(st) = client.status().await {
                    if !st.pending_pair {
                        for b in &st.browsers {
                            if !before_ids.contains(&b.browser_id) || !st.browsers.is_empty() {
                                if json {
                                    println!("{}", serde_json::to_string_pretty(&b).unwrap_or_default());
                                } else {
                                    println!("Paired and connected: {} ({})", b.browser_name, b.browser_id);
                                }
                                return Ok(0);
                            }
                        }
                    }
                }
            }
            Err(format!("Timed out after {wait}s waiting for extension pairing"))
        }
        Commands::Relay { action } => {
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            match action {
                RelayAction::Install => {
                    install_windows_relay_task(&paths, &exe, port, custom_home.as_deref())?;
                    println!("Installed Windows Scheduled Task '{}'.", installer::RELAY_TASK_NAME);
                    Ok(0)
                }
                RelayAction::Start => {
                    let client = RelayClient::new(&paths, port)?;
                    let st = client.ensure_relay_running().await?;
                    println!("Pond relay running on 127.0.0.1:{}", st.port);
                    Ok(0)
                }
                RelayAction::Stop => {
                    let client = RelayClient::new(&paths, port)?;
                    client.shutdown().await?;
                    println!("Pond relay stopped.");
                    Ok(0)
                }
                RelayAction::Status => {
                    let client = RelayClient::new(&paths, port)?;
                    let st = client.status().await?;
                    println!("{}", serde_json::to_string_pretty(&st).map_err(|e| e.to_string())?);
                    Ok(0)
                }
            }
        }
        Commands::Install {
            agent,
            no_task,
            print_mcp,
        } => {
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            if print_mcp {
                let mut entry = json!({
                    "command": exe.to_string_lossy(),
                    "args": ["mcp", "--port", port.to_string()]
                });
                if let Some(ref home) = custom_home {
                    entry["env"] = json!({ "POND_HOME": home });
                }
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({ "mcpServers": { "pond": entry } }))
                        .unwrap_or_default()
                );
                return Ok(0);
            }
            let updated = install_for_targets(&agent, &exe, port, custom_home.as_deref())?;
            for line in updated {
                println!("Configured {line}");
            }
            if !no_task {
                install_windows_relay_task(&paths, &exe, port, custom_home.as_deref())?;
                let _ = start_windows_relay_task();
                println!("Registered & started Scheduled Task '{}'.", installer::RELAY_TASK_NAME);
            }
            Ok(0)
        }
        Commands::Uninstall { agent } => {
            let client = RelayClient::new(&paths, port)?;
            let _ = client.shutdown().await;
            let removed = uninstall_for_targets(&agent)?;
            for line in removed {
                println!("Removed Pond entry from {line}");
            }
            if uninstall_windows_relay_task(&paths, custom_home.as_deref())? {
                println!("Uninstalled Pond relay task.");
            } else {
                println!("Skipped removing PondRelay task (owned by a different Pond home).");
            }
            Ok(0)
        }
        Commands::Open {
            url,
            session,
            wait_until,
            wait_for,
            json,
        } => {
            let client = RelayClient::new(&paths, port)?;
            let res = client
                .call_cmd(
                    browser_id,
                    "navigate",
                    json!({
                        "session": session,
                        "url": url,
                        "wait_until": wait_until,
                        "wait_for": wait_for
                    }),
                    Some(60_000),
                )
                .await?;
            print_result(&res, json);
            Ok(0)
        }
        Commands::Tabs { action } => {
            let client = RelayClient::new(&paths, port)?;
            match action {
                TabsAction::List { session, json } => {
                    let res = client
                        .call_cmd(browser_id, "tabs_list", json!({ "session": session }), Some(15_000))
                        .await?;
                    print_result(&res, json);
                }
                TabsAction::Close { tab } => {
                    let res = client
                        .call_cmd(browser_id, "tabs_close", json!({ "tab_id": tab }), Some(15_000))
                        .await?;
                    print_result(&res, false);
                }
                TabsAction::Adopt { tab, session } => {
                    let res = client
                        .call_cmd(
                            browser_id,
                            "tabs_adopt",
                            json!({ "tab_id": tab, "session": session }),
                            Some(15_000),
                        )
                        .await?;
                    print_result(&res, false);
                }
                TabsAction::GroupClose { session } => {
                    let res = client
                        .call_cmd(
                            browser_id,
                            "tabs_group_close",
                            json!({ "session": session }),
                            Some(15_000),
                        )
                        .await?;
                    print_result(&res, false);
                }
            }
            Ok(0)
        }
        Commands::Snapshot {
            session,
            tab,
            max_elements,
            viewport_only,
            scope,
            json,
        } => {
            let client = RelayClient::new(&paths, port)?;
            let res = client
                .call_cmd(
                    browser_id,
                    "snapshot",
                    json!({
                        "session": session,
                        "tab_id": tab,
                        "max_elements": max_elements,
                        "viewport_only": viewport_only,
                        "scope": scope
                    }),
                    Some(30_000),
                )
                .await?;
            if json {
                print_result(&res, true);
            } else {
                if let Some(url) = res.get("url").and_then(|v| v.as_str()) {
                    println!("URL: {url}");
                }
                if let Some(lines) = res.get("lines").and_then(|v| v.as_array()) {
                    for line in lines {
                        if let Some(s) = line.as_str() {
                            println!("{s}");
                        }
                    }
                }
            }
            Ok(0)
        }
        Commands::Read {
            scope,
            max_chars,
            format,
            session,
            tab,
            json,
        } => {
            let client = RelayClient::new(&paths, port)?;
            let res = client
                .call_cmd(
                    browser_id,
                    "read",
                    json!({ "session": session, "tab_id": tab, "scope": scope, "max_chars": max_chars, "format": format }),
                    Some(20_000),
                )
                .await?;
            if json || format == "links" {
                print_result(&res, true);
            } else if let Some(text) = res.get("text").and_then(|v| v.as_str()) {
                println!("{text}");
            }
            Ok(0)
        }
        Commands::Select {
            target,
            value,
            session,
            tab,
        } => {
            let client = RelayClient::new(&paths, port)?;
            let res = client
                .call_cmd(
                    browser_id,
                    "select",
                    json!({ "session": session, "tab_id": tab, "target": target, "value": value }),
                    Some(20_000),
                )
                .await?;
            print_result(&res, false);
            Ok(0)
        }
        Commands::Upload {
            target,
            files,
            session,
            tab,
        } => {
            let client = RelayClient::new(&paths, port)?;
            let res = client
                .call_cmd(
                    browser_id,
                    "upload",
                    json!({ "session": session, "tab_id": tab, "target": target, "files": files }),
                    Some(20_000),
                )
                .await?;
            print_result(&res, false);
            Ok(0)
        }
        Commands::Back { session, tab } => {
            let client = RelayClient::new(&paths, port)?;
            let res = client
                .call_cmd(browser_id, "back", json!({ "session": session, "tab_id": tab }), Some(25_000))
                .await?;
            print_result(&res, false);
            Ok(0)
        }
        Commands::Forward { session, tab } => {
            let client = RelayClient::new(&paths, port)?;
            let res = client
                .call_cmd(browser_id, "forward", json!({ "session": session, "tab_id": tab }), Some(25_000))
                .await?;
            print_result(&res, false);
            Ok(0)
        }
        Commands::Reload { force, session, tab } => {
            let client = RelayClient::new(&paths, port)?;
            let res = client
                .call_cmd(
                    browser_id,
                    "reload",
                    json!({ "session": session, "tab_id": tab, "force": force }),
                    Some(25_000),
                )
                .await?;
            print_result(&res, false);
            Ok(0)
        }
        Commands::Click {
            target,
            session,
            tab,
            force,
        } => {
            let client = RelayClient::new(&paths, port)?;
            let res = client
                .call_cmd(
                    browser_id,
                    "click",
                    json!({ "session": session, "tab_id": tab, "target": target, "force": force }),
                    Some(30_000),
                )
                .await?;
            print_result(&res, false);
            Ok(0)
        }
        Commands::Fill {
            target,
            value,
            session,
            tab,
        } => {
            let client = RelayClient::new(&paths, port)?;
            let res = client
                .call_cmd(
                    browser_id,
                    "fill",
                    json!({ "session": session, "tab_id": tab, "target": target, "value": value }),
                    Some(30_000),
                )
                .await?;
            print_result(&res, false);
            Ok(0)
        }
        Commands::Press { key, session, tab } => {
            let client = RelayClient::new(&paths, port)?;
            let res = client
                .call_cmd(
                    browser_id,
                    "press",
                    json!({ "session": session, "tab_id": tab, "key": key }),
                    Some(15_000),
                )
                .await?;
            print_result(&res, false);
            Ok(0)
        }
        Commands::Dialog {
            accept,
            prompt_text,
            session,
            tab,
            json,
        } => {
            let client = RelayClient::new(&paths, port)?;
            let res = client
                .call_cmd(
                    browser_id,
                    "dialog",
                    json!({
                        "session": session,
                        "tab_id": tab,
                        "accept": accept,
                        "prompt_text": prompt_text
                    }),
                    Some(15_000),
                )
                .await?;
            print_result(&res, json);
            Ok(0)
        }
        Commands::Wait {
            target,
            timeout,
            session,
            tab,
        } => {
            let client = RelayClient::new(&paths, port)?;
            let timeout_ms = timeout * 1000;
            let res = client
                .call_cmd(
                    browser_id,
                    "wait",
                    json!({ "session": session, "tab_id": tab, "target": target, "timeout_ms": timeout_ms }),
                    Some(timeout_ms + 5_000),
                )
                .await?;
            print_result(&res, false);
            Ok(0)
        }
        Commands::Eval {
            expr,
            main_world,
            session,
            tab,
            json,
        } => {
            let client = RelayClient::new(&paths, port)?;
            let res = client
                .call_cmd(
                    browser_id,
                    "eval",
                    json!({
                        "session": session,
                        "tab_id": tab,
                        "value": expr,
                        "world": if main_world { "main" } else { "isolated" }
                    }),
                    Some(30_000),
                )
                .await?;
            print_result(&res, json);
            Ok(0)
        }
        Commands::Screenshot {
            out,
            full_page,
            allow_focus,
            format,
            quality,
            session,
            tab,
        } => {
            let client = RelayClient::new(&paths, port)?;
            let res = client
                .call_cmd(
                    browser_id,
                    "screenshot",
                    json!({
                        "session": session,
                        "tab_id": tab,
                        "full_page": full_page,
                        "allow_focus": allow_focus,
                        "format": format,
                        "quality": quality
                    }),
                    Some(30_000),
                )
                .await?;
            let b64 = res
                .get("base64")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing base64 screenshot payload".to_string())?;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(b64)
                .map_err(|e| e.to_string())?;
            if let Some(parent) = out.parent() {
                if !parent.as_os_str().is_empty() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
            }
            fs::write(&out, &bytes).map_err(|e| e.to_string())?;
            println!("Saved screenshot ({} bytes) to {}", bytes.len(), out.display());
            Ok(0)
        }
        Commands::Handoff {
            message,
            timeout,
            session,
            tab,
        } => {
            let client = RelayClient::new(&paths, port)?;
            let timeout_ms = timeout * 1000;
            let res = client
                .call_cmd(
                    browser_id,
                    "handoff",
                    json!({ "session": session, "tab_id": tab, "message": message, "timeout_ms": timeout_ms }),
                    Some(timeout_ms + 5_000),
                )
                .await?;
            print_result(&res, false);
            Ok(0)
        }
    }
}

async fn run_doctor(paths: &PondPaths, port: u16, json_out: bool) -> Result<i32, String> {
    let exe = std::env::current_exe().ok();
    let dir_ok = paths.ensure_dir().is_ok();
    let token_ok = load_or_create_relay_token(paths).is_ok();
    let store_health = PairedStore::inspect(&paths.paired_browsers_path);
    let (paired_count, store_status, store_backup_ready, store_error) = match &store_health {
        StoreHealth::Empty => (0, "empty", false, None),
        StoreHealth::Healthy {
            paired_count,
            backup_present,
        } => (*paired_count, "healthy", *backup_present, None),
        StoreHealth::RecoverableFromBackup {
            paired_count,
            primary_error,
        } => (
            *paired_count,
            "recoverable_from_backup",
            true,
            Some(primary_error.clone()),
        ),
        StoreHealth::Corrupted { primary_error } => {
            (0, "corrupted", false, Some(primary_error.clone()))
        }
    };
    let port_listening = TcpStream::connect_timeout(
        &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
        Duration::from_millis(300),
    )
    .is_ok();

    let relay_status = RelayClient::new(paths, port).ok();
    let live = match relay_status {
        Some(ref c) => c.status().await.ok(),
        None => None,
    };
    let connected_count = live.as_ref().map(|s| s.browsers.len()).unwrap_or(0);
    let task_registered = is_windows_relay_task_installed();

    let mut clients = Vec::new();
    for target in AgentTarget::All.expand() {
        let (cfg_path, configured, cmd) = inspect_agent_mcp_entry(target);
        let cmd_exists = cmd
            .as_ref()
            .map(|c| PathBuf::from(c).is_file())
            .unwrap_or(false);
        clients.push(json!({
            "agent": target.display_name(),
            "config_path": cfg_path.to_string_lossy(),
            "configured": configured,
            "command": cmd,
            "command_exists": cmd_exists
        }));
    }

    let report = json!({
        "version": env!("CARGO_PKG_VERSION"),
        "platform": std::env::consts::OS,
        "executable": exe.as_ref().map(|p| p.to_string_lossy().to_string()),
        "pond_home": paths.home_dir.to_string_lossy(),
        "pond_home_writable": dir_ok,
        "relay_token_ready": token_ok,
        "paired_store_status": store_status,
        "paired_store_backup_ready": store_backup_ready,
        "paired_store_error": store_error,
        "port": port,
        "port_listening": port_listening,
        "relay_healthy": live.is_some(),
        "paired_browsers": paired_count,
        "connected_browsers": connected_count,
        "windows_task_registered": task_registered,
        "mcp_clients": clients
    });

    if json_out {
        println!("{}", serde_json::to_string_pretty(&report).unwrap_or_default());
    } else {
        println!("Pond Doctor v{} ({})", env!("CARGO_PKG_VERSION"), std::env::consts::OS);
        println!("  Home dir      : {} [{}]", paths.home_dir.display(), if dir_ok { "OK" } else { "ERR" });
        println!("  Relay token   : {}", if token_ok { "OK" } else { "ERR" });
        match &store_health {
            StoreHealth::Empty => println!("  Paired store  : EMPTY (not paired yet)"),
            StoreHealth::Healthy { backup_present, .. } => println!(
                "  Paired store  : OK (backup: {})",
                if *backup_present { "READY" } else { "WILL SEED ON START" }
            ),
            StoreHealth::RecoverableFromBackup { primary_error, .. } => println!(
                "  Paired store  : RECOVERABLE FROM BACKUP (primary damaged: {primary_error})"
            ),
            StoreHealth::Corrupted { primary_error } => println!(
                "  Paired store  : CORRUPTED ({primary_error}) — run `pond pair` to re-pair"
            ),
        }
        println!(
            "  Local relay   : 127.0.0.1:{port} [{}]",
            if live.is_some() {
                "ONLINE"
            } else if port_listening {
                "PORT IN USE BY OTHER PROCESS OR TOKEN MISMATCH"
            } else {
                "OFFLINE"
            }
        );
        println!("  Browsers      : {connected_count} connected / {paired_count} paired");
        #[cfg(windows)]
        println!(
            "  Relay task    : {} [{}]",
            installer::RELAY_TASK_NAME,
            if task_registered { "REGISTERED" } else { "NOT REGISTERED" }
        );
        println!("  MCP clients   :");
        for item in report["mcp_clients"].as_array().into_iter().flatten() {
            let name = item["agent"].as_str().unwrap_or("");
            let cfgd = item["configured"].as_bool().unwrap_or(false);
            let exists = item["command_exists"].as_bool().unwrap_or(false);
            let state = if !cfgd {
                "not configured"
            } else if exists {
                "configured (OK)"
            } else {
                "configured (BINARY MISSING)"
            };
            println!("    - {name:<12}: {state}");
        }
    }

    let store_ok = !matches!(store_health, StoreHealth::Corrupted { .. });
    Ok(if dir_ok && token_ok && store_ok && live.is_some() && connected_count > 0 {
        0
    } else {
        1
    })
}

fn print_result(val: &Value, json: bool) {
    if json {
        println!("{}", serde_json::to_string_pretty(val).unwrap_or_default());
    } else {
        println!("{}", serde_json::to_string(val).unwrap_or_default());
    }
}
