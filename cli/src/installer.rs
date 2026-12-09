use clap::ValueEnum;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use toml_edit::{Array, DocumentMut, Item, Table};

use crate::config::PondPaths;
use crate::storage::write_file_atomic;

pub const RELAY_TASK_NAME: &str = "PondRelay";

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum AgentTarget {
    Antigravity,
    Codex,
    Claude,
    Cursor,
    All,
}

impl AgentTarget {
    pub fn expand(self) -> Vec<AgentTarget> {
        match self {
            AgentTarget::All => vec![
                AgentTarget::Antigravity,
                AgentTarget::Codex,
                AgentTarget::Claude,
                AgentTarget::Cursor,
            ],
            other => vec![other],
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            AgentTarget::Antigravity => "antigravity",
            AgentTarget::Codex => "codex",
            AgentTarget::Claude => "claude",
            AgentTarget::Cursor => "cursor",
            AgentTarget::All => "all",
        }
    }
}

pub fn agent_config_path(target: AgentTarget) -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or_else(|| "Cannot resolve home directory".to_string())?;
    Ok(match target {
        AgentTarget::Antigravity => home.join(".gemini").join("config").join("mcp_config.json"),
        AgentTarget::Codex => home.join(".codex").join("config.toml"),
        AgentTarget::Claude => home.join(".claude.json"),
        AgentTarget::Cursor => home.join(".cursor").join("mcp.json"),
        AgentTarget::All => return Err("Use expand() before resolving config path".to_string()),
    })
}

pub fn inspect_agent_mcp_entry(target: AgentTarget) -> (PathBuf, bool, Option<String>) {
    let Ok(path) = agent_config_path(target) else {
        return (PathBuf::new(), false, None);
    };
    if !path.is_file() {
        return (path, false, None);
    }
    let Ok(raw) = fs::read_to_string(&path) else {
        return (path, false, None);
    };
    match target {
        AgentTarget::Codex => {
            if let Ok(doc) = raw.parse::<DocumentMut>() {
                let cmd = doc
                    .get("mcp_servers")
                    .and_then(|v| v.as_table())
                    .and_then(|t| t.get("pond"))
                    .and_then(|v| v.as_table())
                    .and_then(|t| t.get("command"))
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let configured = cmd.is_some();
                return (path, configured, cmd);
            }
            (path, false, None)
        }
        AgentTarget::Antigravity | AgentTarget::Claude | AgentTarget::Cursor => {
            if let Ok(root) = serde_json::from_str::<Value>(&raw) {
                let cmd = root
                    .get("mcpServers")
                    .and_then(|v| v.as_object())
                    .and_then(|m| m.get("pond"))
                    .and_then(|v| v.get("command"))
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let configured = cmd.is_some();
                return (path, configured, cmd);
            }
            (path, false, None)
        }
        AgentTarget::All => (path, false, None),
    }
}

pub fn upsert_json_mcp(
    path: &Path,
    exe_path: &Path,
    port: u16,
    custom_pond_home: Option<&str>,
) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut root: Value = if path.is_file() {
        let raw = fs::read_to_string(path).map_err(|e| e.to_string())?;
        if raw.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(&raw).map_err(|e| format!("Invalid JSON in {}: {e}", path.display()))?
        }
    } else {
        json!({})
    };

    let obj = root
        .as_object_mut()
        .ok_or_else(|| format!("Expected JSON object in {}", path.display()))?;
    let servers = obj
        .entry("mcpServers")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| format!("mcpServers is not an object in {}", path.display()))?;

    let mut entry = json!({
        "command": exe_path.to_string_lossy(),
        "args": ["mcp", "--port", port.to_string()]
    });
    if let Some(home) = custom_pond_home.map(str::trim).filter(|s| !s.is_empty()) {
        entry["env"] = json!({ "POND_HOME": home });
    }
    servers.insert("pond".to_string(), entry);

    let formatted = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
    write_file_atomic(path, &format!("{formatted}\n")).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn remove_json_mcp(path: &Path) -> Result<bool, String> {
    if !path.is_file() {
        return Ok(false);
    }
    let raw = fs::read_to_string(path).map_err(|e| e.to_string())?;
    if raw.trim().is_empty() {
        return Ok(false);
    }
    let mut root: Value =
        serde_json::from_str(&raw).map_err(|e| format!("Invalid JSON in {}: {e}", path.display()))?;
    let removed = root
        .get_mut("mcpServers")
        .and_then(|v| v.as_object_mut())
        .and_then(|map| map.remove("pond"))
        .is_some();
    if removed {
        let formatted = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
        write_file_atomic(path, &format!("{formatted}\n")).map_err(|e| e.to_string())?;
    }
    Ok(removed)
}

pub fn upsert_codex_toml(
    path: &Path,
    exe_path: &Path,
    port: u16,
    custom_pond_home: Option<&str>,
) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let raw = if path.is_file() {
        fs::read_to_string(path).map_err(|e| e.to_string())?
    } else {
        String::new()
    };
    let mut doc: DocumentMut = raw
        .parse()
        .map_err(|e| format!("Invalid TOML in {}: {e}", path.display()))?;

    if !doc.contains_key("mcp_servers") {
        doc["mcp_servers"] = Item::Table(Table::new());
    }
    let mcp_servers = doc["mcp_servers"]
        .as_table_mut()
        .ok_or_else(|| format!("mcp_servers is not a TOML table in {}", path.display()))?;

    let mut pond_tbl = Table::new();
    pond_tbl["command"] = toml_edit::value(exe_path.to_string_lossy().to_string());
    let mut args = Array::new();
    args.push("mcp");
    args.push("--port");
    args.push(port.to_string());
    pond_tbl["args"] = toml_edit::value(args);
    if let Some(home) = custom_pond_home.map(str::trim).filter(|s| !s.is_empty()) {
        let mut env_tbl = Table::new();
        env_tbl["POND_HOME"] = toml_edit::value(home);
        pond_tbl["env"] = Item::Table(env_tbl);
    }
    mcp_servers["pond"] = Item::Table(pond_tbl);

    write_file_atomic(path, &doc.to_string()).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn remove_codex_toml(path: &Path) -> Result<bool, String> {
    if !path.is_file() {
        return Ok(false);
    }
    let raw = fs::read_to_string(path).map_err(|e| e.to_string())?;
    let mut doc: DocumentMut = raw
        .parse()
        .map_err(|e| format!("Invalid TOML in {}: {e}", path.display()))?;
    let removed = doc
        .get_mut("mcp_servers")
        .and_then(|item| item.as_table_mut())
        .and_then(|tbl| tbl.remove("pond"))
        .is_some();
    if removed {
        write_file_atomic(path, &doc.to_string()).map_err(|e| e.to_string())?;
    }
    Ok(removed)
}

pub fn install_for_targets(
    targets: &[AgentTarget],
    exe_path: &Path,
    port: u16,
    custom_home: Option<&str>,
) -> Result<Vec<String>, String> {
    let mut updated = Vec::new();
    for &target in targets {
        for sub in target.expand() {
            let cfg_path = agent_config_path(sub)?;
            match sub {
                AgentTarget::Codex => {
                    upsert_codex_toml(&cfg_path, exe_path, port, custom_home)?
                }
                AgentTarget::Antigravity | AgentTarget::Claude | AgentTarget::Cursor => {
                    upsert_json_mcp(&cfg_path, exe_path, port, custom_home)?;
                }
                AgentTarget::All => {}
            }
            updated.push(format!("{}: {}", sub.display_name(), cfg_path.display()));
        }
    }
    Ok(updated)
}

pub fn uninstall_for_targets(targets: &[AgentTarget]) -> Result<Vec<String>, String> {
    let mut removed_list = Vec::new();
    for &target in targets {
        for sub in target.expand() {
            let cfg_path = agent_config_path(sub)?;
            let changed = match sub {
                AgentTarget::Codex => remove_codex_toml(&cfg_path)?,
                AgentTarget::Antigravity | AgentTarget::Claude | AgentTarget::Cursor => {
                    remove_json_mcp(&cfg_path)?
                }
                AgentTarget::All => false,
            };
            if changed {
                removed_list.push(format!("{}: {}", sub.display_name(), cfg_path.display()));
            }
        }
    }
    Ok(removed_list)
}

pub fn legacy_vbs_launcher_path(paths: &PondPaths) -> PathBuf {
    paths.home_dir.join("pond-relay.vbs")
}

/// Build direct `pond.exe` command arguments for Windows Task Scheduler without
/// wrapping through `powershell.exe -WindowStyle Hidden` or `.vbs` scripts.
pub fn render_direct_relay_args(port: u16, custom_pond_home: Option<&str>) -> String {
    let mut parts = Vec::new();
    if let Some(home) = custom_pond_home.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("--home \"{}\"", home.replace('"', "")));
    }
    parts.push(format!("serve --port {port} --background"));
    parts.join(" ")
}

fn ps_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

/// Build the one-shot PowerShell registration command that creates a user-scoped
/// Windows Scheduled Task directly invoking `pond.exe` (no wrapper script on disk),
/// runnable without Administrator elevation, without battery interruption, and with
/// unlimited execution duration (`PT0S`).
pub fn render_windows_task_register_script(
    exe_path: &Path,
    port: u16,
    custom_home: Option<&str>,
) -> String {
    let exe_q = ps_single_quote(&exe_path.to_string_lossy());
    let args_q = ps_single_quote(&render_direct_relay_args(port, custom_home));
    let task_q = ps_single_quote(RELAY_TASK_NAME);
    format!(
        "$ErrorActionPreference='Stop'; \
         $user = if ($env:USERDOMAIN) {{ \"$env:USERDOMAIN\\$env:USERNAME\" }} else {{ $env:USERNAME }}; \
         $action = New-ScheduledTaskAction -Execute {exe_q} -Argument {args_q}; \
         $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user; \
         $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited; \
         $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero); \
         Register-ScheduledTask -TaskName {task_q} -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null"
    )
}

#[cfg(windows)]
fn resolve_powershell_exe() -> PathBuf {
    if let Ok(sys_root) = std::env::var("SystemRoot") {
        let candidate = PathBuf::from(sys_root)
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        if candidate.is_file() {
            return candidate;
        }
    }
    PathBuf::from("powershell.exe")
}

#[cfg(windows)]
pub fn is_windows_relay_task_installed() -> bool {
    Command::new("schtasks")
        .args(["/Query", "/TN", RELAY_TASK_NAME])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(not(windows))]
pub fn is_windows_relay_task_installed() -> bool {
    false
}

#[cfg(windows)]
pub fn install_windows_relay_task(
    paths: &PondPaths,
    exe_path: &Path,
    port: u16,
    custom_home: Option<&str>,
) -> Result<(), String> {
    paths.ensure_dir().map_err(|e| e.to_string())?;
    let _ = fs::remove_file(legacy_vbs_launcher_path(paths));

    let script = render_windows_task_register_script(exe_path, port, custom_home);
    let ps_exe = resolve_powershell_exe();
    let out = Command::new(&ps_exe)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            &script,
        ])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("Failed to invoke PowerShell for task registration: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        return Err(format!("Register-ScheduledTask failed: {detail}"));
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn install_windows_relay_task(
    _paths: &PondPaths,
    _exe_path: &Path,
    _port: u16,
    _custom_home: Option<&str>,
) -> Result<(), String> {
    Err(
        "Automatic background service installation is currently supported on Windows only. \
         On macOS/Linux, run `pond serve` directly or manage it with launchd/systemd."
            .to_string(),
    )
}

#[cfg(windows)]
pub fn start_windows_relay_task() -> Result<(), String> {
    let status = Command::new("schtasks")
        .args(["/Run", "/TN", RELAY_TASK_NAME])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|e| e.to_string())?;
    if !status.success() {
        return Err(format!("schtasks /Run failed for {RELAY_TASK_NAME}"));
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn start_windows_relay_task() -> Result<(), String> {
    Err("Scheduled task start is only available on Windows.".to_string())
}

#[cfg(windows)]
pub fn uninstall_windows_relay_task(
    paths: &PondPaths,
    custom_home: Option<&str>,
) -> Result<bool, String> {
    let _ = fs::remove_file(legacy_vbs_launcher_path(paths));
    if let Some(home) = custom_home.map(str::trim).filter(|s| !s.is_empty()) {
        // Protect the user's primary PondRelay task when running uninstall against an isolated --home sandbox.
        let ps_exe = resolve_powershell_exe();
        let task_q = ps_single_quote(RELAY_TASK_NAME);
        let probe = Command::new(&ps_exe)
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                &format!(
                    "$t = Get-ScheduledTask -TaskName {task_q} -ErrorAction SilentlyContinue; \
                     if ($t) {{ ($t.Actions | ForEach-Object {{ $_.Arguments }}) -join ' ' }}"
                ),
            ])
            .stdin(Stdio::null())
            .output();
        if let Ok(out) = probe {
            let args_text = String::from_utf8_lossy(&out.stdout).to_lowercase();
            if !args_text.contains(&home.to_lowercase()) {
                return Ok(false);
            }
        } else {
            return Ok(false);
        }
    }

    let deleted = Command::new("schtasks")
        .args(["/Delete", "/F", "/TN", RELAY_TASK_NAME])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if !deleted {
        let ps_exe = resolve_powershell_exe();
        let task_q = ps_single_quote(RELAY_TASK_NAME);
        let _ = Command::new(&ps_exe)
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                &format!(
                    "Unregister-ScheduledTask -TaskName {task_q} -Confirm:$false -ErrorAction SilentlyContinue"
                ),
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    Ok(true)
}

#[cfg(not(windows))]
pub fn uninstall_windows_relay_task(
    _paths: &PondPaths,
    _custom_home: Option<&str>,
) -> Result<bool, String> {
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn json_mcp_upsert_and_remove_preserves_siblings() {
        let dir = TempDir::new().unwrap();
        let cfg = dir.path().join("mcp_config.json");
        fs::write(&cfg, r#"{"mcpServers":{"other":{"command":"echo"}}}"#).unwrap();

        let exe = PathBuf::from(r"C:\Tools\pond.exe");
        upsert_json_mcp(&cfg, &exe, 19816, Some(r"D:\custom-pond")).unwrap();

        let parsed: Value = serde_json::from_str(&fs::read_to_string(&cfg).unwrap()).unwrap();
        assert_eq!(parsed["mcpServers"]["other"]["command"], "echo");
        assert_eq!(parsed["mcpServers"]["pond"]["command"], r"C:\Tools\pond.exe");
        assert_eq!(parsed["mcpServers"]["pond"]["args"][0], "mcp");
        assert_eq!(parsed["mcpServers"]["pond"]["env"]["POND_HOME"], r"D:\custom-pond");

        assert!(remove_json_mcp(&cfg).unwrap());
        let after: Value = serde_json::from_str(&fs::read_to_string(&cfg).unwrap()).unwrap();
        assert!(after["mcpServers"].get("pond").is_none());
        assert_eq!(after["mcpServers"]["other"]["command"], "echo");
    }

    #[test]
    fn codex_toml_upsert_and_remove_preserves_comments_and_other_tables() {
        let dir = TempDir::new().unwrap();
        let cfg = dir.path().join("config.toml");
        let original = "# keep this comment\nmodel = \"gpt-test\"\n\n[mcp_servers.node_repl]\ncommand = \"node\"\n";
        fs::write(&cfg, original).unwrap();

        let exe = PathBuf::from(r"C:\Tools\pond.exe");
        upsert_codex_toml(&cfg, &exe, 19816, Some(r"D:\custom-pond")).unwrap();

        let content = fs::read_to_string(&cfg).unwrap();
        assert!(content.contains("# keep this comment"));
        assert!(content.contains("[mcp_servers.node_repl]"));
        assert!(content.contains("[mcp_servers.pond]"));
        assert!(content.contains("POND_HOME"));

        assert!(remove_codex_toml(&cfg).unwrap());
        let after = fs::read_to_string(&cfg).unwrap();
        assert!(after.contains("# keep this comment"));
        assert!(after.contains("[mcp_servers.node_repl]"));
        assert!(!after.contains("[mcp_servers.pond]"));
    }

    #[test]
    fn direct_relay_args_avoid_powershell_or_vbs() {
        let plain = render_direct_relay_args(19816, None);
        assert_eq!(plain, "serve --port 19816 --background");
        assert!(!plain.to_lowercase().contains("powershell"));

        let custom = render_direct_relay_args(19900, Some(r"D:\data\pond"));
        assert_eq!(custom, "--home \"D:\\data\\pond\" serve --port 19900 --background");
    }

    #[test]
    fn windows_task_script_uses_current_user_limited_unlimited_settings() {
        let script = render_windows_task_register_script(
            Path::new(r"C:\Users\O'Brien\Pond\pond.exe"),
            19816,
            None,
        );
        assert!(script.contains("New-ScheduledTaskTrigger -AtLogOn -User $user"));
        assert!(script.contains("-RunLevel Limited"));
        assert!(script.contains("-AllowStartIfOnBatteries"));
        assert!(script.contains("-DontStopIfGoingOnBatteries"));
        assert!(script.contains("([TimeSpan]::Zero)"));
        assert!(script.contains(r"'C:\Users\O''Brien\Pond\pond.exe'"));
    }

    #[test]
    fn invalid_existing_json_or_toml_is_not_clobbered_on_upsert() {
        let dir = TempDir::new().unwrap();
        let exe = PathBuf::from(r"C:\Tools\pond.exe");

        let bad_json = dir.path().join("mcp_config.json");
        fs::write(&bad_json, "{ invalid json").unwrap();
        assert!(upsert_json_mcp(&bad_json, &exe, 19816, None).is_err());
        assert_eq!(fs::read_to_string(&bad_json).unwrap(), "{ invalid json");

        let bad_toml = dir.path().join("config.toml");
        fs::write(&bad_toml, "[[[ broken toml").unwrap();
        assert!(upsert_codex_toml(&bad_toml, &exe, 19816, None).is_err());
        assert_eq!(fs::read_to_string(&bad_toml).unwrap(), "[[[ broken toml");
    }
}
