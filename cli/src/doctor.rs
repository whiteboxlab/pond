use serde_json::{json, Value};
use std::net::TcpStream;
use std::path::PathBuf;
use std::time::Duration;

use crate::client::RelayClient;
use crate::config::{load_or_create_relay_token, PairedStore, PondPaths, StoreHealth};
use crate::installer::{
    inspect_agent_mcp_entry, is_windows_relay_task_installed, AgentTarget, RELAY_TASK_NAME,
};

pub struct DoctorSummary {
    pub report: Value,
    pub store_health: StoreHealth,
    pub dir_ok: bool,
    pub token_ok: bool,
    pub port_listening: bool,
    pub relay_healthy: bool,
    pub paired_count: usize,
    pub connected_count: usize,
    pub task_registered: bool,
}

impl DoctorSummary {
    pub fn exit_code(&self) -> i32 {
        let store_ok = !matches!(self.store_health, StoreHealth::Corrupted { .. });
        if self.dir_ok
            && self.token_ok
            && store_ok
            && self.relay_healthy
            && self.connected_count > 0
        {
            0
        } else {
            1
        }
    }
}

pub async fn collect_doctor_summary(paths: &PondPaths, port: u16) -> DoctorSummary {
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

    let live = match RelayClient::new(paths, port) {
        Ok(client) => client.status().await.ok(),
        Err(_) => None,
    };
    let relay_healthy = live.is_some();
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
        "relay_healthy": relay_healthy,
        "paired_browsers": paired_count,
        "connected_browsers": connected_count,
        "windows_task_registered": task_registered,
        "mcp_clients": clients
    });

    DoctorSummary {
        report,
        store_health,
        dir_ok,
        token_ok,
        port_listening,
        relay_healthy,
        paired_count,
        connected_count,
        task_registered,
    }
}

pub async fn run_doctor(paths: &PondPaths, port: u16, json_out: bool) -> Result<i32, String> {
    let summary = collect_doctor_summary(paths, port).await;

    if json_out {
        println!(
            "{}",
            serde_json::to_string_pretty(&summary.report).unwrap_or_default()
        );
    } else {
        println!(
            "Pond Doctor v{} ({})",
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS
        );
        println!(
            "  Home dir      : {} [{}]",
            paths.home_dir.display(),
            if summary.dir_ok { "OK" } else { "ERR" }
        );
        println!(
            "  Relay token   : {}",
            if summary.token_ok { "OK" } else { "ERR" }
        );
        match &summary.store_health {
            StoreHealth::Empty => println!("  Paired store  : EMPTY (not paired yet)"),
            StoreHealth::Healthy { backup_present, .. } => println!(
                "  Paired store  : OK (backup: {})",
                if *backup_present {
                    "READY"
                } else {
                    "WILL SEED ON START"
                }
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
            if summary.relay_healthy {
                "ONLINE"
            } else if summary.port_listening {
                "PORT IN USE BY OTHER PROCESS OR TOKEN MISMATCH"
            } else {
                "OFFLINE"
            }
        );
        println!(
            "  Browsers      : {} connected / {} paired",
            summary.connected_count, summary.paired_count
        );
        #[cfg(windows)]
        println!(
            "  Relay task    : {} [{}]",
            RELAY_TASK_NAME,
            if summary.task_registered {
                "REGISTERED"
            } else {
                "NOT REGISTERED"
            }
        );
        println!("  MCP clients   :");
        for item in summary.report["mcp_clients"]
            .as_array()
            .into_iter()
            .flatten()
        {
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

    Ok(summary.exit_code())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{backup_path_for, now_rfc3339_utc, random_hex, PairedBrowser};
    use std::fs;
    use tempfile::TempDir;

    #[tokio::test]
    async fn doctor_reports_empty_healthy_recoverable_and_corrupted_store_states() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());
        // Use an unbound ephemeral-ish high port so relay is offline and test stays deterministic.
        let unused_port = 1u16;

        // 1. Empty state
        let s_empty = collect_doctor_summary(&paths, unused_port).await;
        assert_eq!(s_empty.report["paired_store_status"], "empty");
        assert_eq!(s_empty.paired_count, 0);
        assert_eq!(s_empty.exit_code(), 1);

        // 2. Healthy state with backup
        let mut store = PairedStore::default();
        let now = now_rfc3339_utc();
        store.upsert(PairedBrowser {
            browser_id: "br-doc01".to_string(),
            browser_name: "Google Chrome".to_string(),
            shared_secret: random_hex(32),
            paired_at: now.clone(),
            last_seen_at: now,
            extension_version: "0.2.2".to_string(),
        });
        store.save(&paths.paired_browsers_path).unwrap();

        let s_healthy = collect_doctor_summary(&paths, unused_port).await;
        assert_eq!(s_healthy.report["paired_store_status"], "healthy");
        assert_eq!(s_healthy.report["paired_store_backup_ready"], true);
        assert_eq!(s_healthy.paired_count, 1);

        // 3. Zero-filled primary with valid backup -> recoverable_from_backup
        fs::write(&paths.paired_browsers_path, vec![0u8; 347]).unwrap();
        let s_rec = collect_doctor_summary(&paths, unused_port).await;
        assert_eq!(s_rec.report["paired_store_status"], "recoverable_from_backup");
        assert_eq!(s_rec.paired_count, 1);
        assert!(s_rec.report["paired_store_error"]
            .as_str()
            .unwrap_or("")
            .contains("zero-filled"));

        // 4. Primary corrupted and backup deleted -> corrupted
        fs::remove_file(backup_path_for(&paths.paired_browsers_path)).unwrap();
        let s_bad = collect_doctor_summary(&paths, unused_port).await;
        assert_eq!(s_bad.report["paired_store_status"], "corrupted");
        assert_eq!(s_bad.paired_count, 0);
        assert_eq!(s_bad.exit_code(), 1);
    }
}
