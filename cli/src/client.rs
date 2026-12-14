use reqwest::Client;
use serde_json::Value;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::config::{load_or_create_relay_token, PondPaths};
use crate::protocol::{
    CommandRequest, CommandResponse, PairDefaultRequest, PairDefaultResponse, PairListResponse,
    PairRevokeRequest, PairStartResponse, StatusResponse,
};

const POND_TASK_NAME: &str = "PondRelay";

pub fn quote_windows_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.chars().any(|c| matches!(c, ' ' | '\t' | '"' | '\n' | '\r')) {
        return arg.to_string();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

pub fn build_windows_command_line(exe: &std::path::Path, args: &[String]) -> String {
    let mut parts = Vec::with_capacity(args.len() + 1);
    parts.push(quote_windows_arg(&exe.to_string_lossy()));
    for a in args {
        parts.push(quote_windows_arg(a));
    }
    parts.join(" ")
}

#[cfg(windows)]
mod win_spawn {
    use super::build_windows_command_line;
    use std::ffi::{c_void, OsStr};
    use std::mem::size_of;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::ptr;

    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const STARTF_USESHOWWINDOW: u32 = 0x0000_0001;
    const SW_HIDE: u16 = 0;

    #[repr(C)]
    pub(super) struct StartupInfoW {
        cb: u32,
        lp_reserved: *mut u16,
        lp_desktop: *mut u16,
        lp_title: *mut u16,
        dw_x: u32,
        dw_y: u32,
        dw_x_size: u32,
        dw_y_size: u32,
        dw_x_count_chars: u32,
        dw_y_count_chars: u32,
        dw_fill_attribute: u32,
        dw_flags: u32,
        w_show_window: u16,
        cb_reserved2: u16,
        lp_reserved2: *mut u8,
        h_std_input: isize,
        h_std_output: isize,
        h_std_error: isize,
    }

    #[repr(C)]
    pub(super) struct ProcessInformation {
        h_process: isize,
        h_thread: isize,
        dw_process_id: u32,
        dw_thread_id: u32,
    }

    extern "system" {
        fn CreateProcessW(
            lp_application_name: *const u16,
            lp_command_line: *mut u16,
            lp_process_attributes: *const c_void,
            lp_thread_attributes: *const c_void,
            b_inherit_handles: i32,
            dw_creation_flags: u32,
            lp_environment: *const c_void,
            lp_current_directory: *const u16,
            lp_startup_info: *mut StartupInfoW,
            lp_process_information: *mut ProcessInformation,
        ) -> i32;
        fn CloseHandle(h_object: isize) -> i32;
    }

    fn to_wide_null(s: &OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    fn try_create_process(app_w: &[u16], cmd_line: &str, flags: u32) -> bool {
        let mut cmd_w: Vec<u16> = OsStr::new(cmd_line)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut si = StartupInfoW {
            cb: size_of::<StartupInfoW>() as u32,
            lp_reserved: ptr::null_mut(),
            lp_desktop: ptr::null_mut(),
            lp_title: ptr::null_mut(),
            dw_x: 0,
            dw_y: 0,
            dw_x_size: 0,
            dw_y_size: 0,
            dw_x_count_chars: 0,
            dw_y_count_chars: 0,
            dw_fill_attribute: 0,
            dw_flags: STARTF_USESHOWWINDOW,
            w_show_window: SW_HIDE,
            cb_reserved2: 0,
            lp_reserved2: ptr::null_mut(),
            h_std_input: 0,
            h_std_output: 0,
            h_std_error: 0,
        };
        let mut pi = ProcessInformation {
            h_process: 0,
            h_thread: 0,
            dw_process_id: 0,
            dw_thread_id: 0,
        };
        // bInheritHandles = FALSE avoids leaking caller stdout/stderr pipes into the daemon.
        // CREATE_NO_WINDOW (without mutually exclusive DETACHED_PROCESS) prevents any console flash.
        let ok = unsafe {
            CreateProcessW(
                app_w.as_ptr(),
                cmd_w.as_mut_ptr(),
                ptr::null(),
                ptr::null(),
                0,
                flags,
                ptr::null(),
                ptr::null(),
                &mut si,
                &mut pi,
            )
        };
        if ok != 0 {
            unsafe {
                if pi.h_process != 0 {
                    let _ = CloseHandle(pi.h_process);
                }
                if pi.h_thread != 0 {
                    let _ = CloseHandle(pi.h_thread);
                }
            }
            true
        } else {
            false
        }
    }

    pub(super) fn spawn_detached_relay(exe: &Path, args: &[String]) -> bool {
        let app_w = to_wide_null(exe.as_os_str());
        let cmd_line = build_windows_command_line(exe, args);
        let base_flags = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP;
        if try_create_process(&app_w, &cmd_line, base_flags | CREATE_BREAKAWAY_FROM_JOB) {
            return true;
        }
        try_create_process(&app_w, &cmd_line, base_flags)
    }
}

pub struct RelayClient {
    http: Client,
    base_url: String,
    token: String,
    port: u16,
    home_dir: PathBuf,
}

impl RelayClient {
    pub fn new(paths: &PondPaths, port: u16) -> Result<Self, String> {
        let token = load_or_create_relay_token(paths).map_err(|e| e.to_string())?;
        let http = Client::builder()
            .no_proxy()
            .tcp_nodelay(true)
            .pool_max_idle_per_host(16)
            .timeout(Duration::from_secs(620))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self {
            http,
            base_url: format!("http://127.0.0.1:{port}"),
            token,
            port,
            home_dir: paths.home_dir.clone(),
        })
    }

    pub async fn status(&self) -> Result<StatusResponse, String> {
        let resp = self
            .http
            .get(format!("{}/api/status", self.base_url))
            .bearer_auth(&self.token)
            .timeout(Duration::from_millis(1200))
            .send()
            .await
            .map_err(|e| format!("Relay unreachable at {}: {e}", self.base_url))?;
        if !resp.status().is_success() {
            return Err(format!("Relay status HTTP {}", resp.status()));
        }
        resp.json::<StatusResponse>().await.map_err(|e| e.to_string())
    }

    pub async fn ensure_relay_running(&self) -> Result<StatusResponse, String> {
        if let Ok(st) = self.status().await {
            return Ok(st);
        }

        #[cfg(windows)]
        {
            let is_default_home = dirs::home_dir()
                .map(|h| h.join(".pond") == self.home_dir)
                .unwrap_or(false);
            if is_default_home && self.port == crate::config::DEFAULT_RELAY_PORT {
                let task_started = Command::new("schtasks")
                    .args(["/Run", "/TN", POND_TASK_NAME])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);
                if task_started {
                    let task_deadline = Instant::now() + Duration::from_secs(3);
                    while Instant::now() < task_deadline {
                        tokio::time::sleep(Duration::from_millis(150)).await;
                        if let Ok(st) = self.status().await {
                            return Ok(st);
                        }
                    }
                }
            }
        }

        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        #[cfg(windows)]
        let spawned = {
            let args = vec![
                "--home".to_string(),
                self.home_dir.to_string_lossy().to_string(),
                "serve".to_string(),
                "--port".to_string(),
                self.port.to_string(),
                "--background".to_string(),
            ];
            win_spawn::spawn_detached_relay(&exe, &args)
        };
        #[cfg(not(windows))]
        let spawned = {
            let mut cmd = Command::new(exe);
            cmd.arg("--home")
                .arg(&self.home_dir)
                .args(["serve", "--port", &self.port.to_string(), "--background"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            cmd.spawn().is_ok()
        };

        if !spawned {
            return Err("Failed to spawn pond relay process".to_string());
        }

        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(150)).await;
            if let Ok(st) = self.status().await {
                return Ok(st);
            }
        }
        Err(format!("Timed out waiting for Pond relay on {}", self.base_url))
    }

    pub async fn start_pair(&self) -> Result<PairStartResponse, String> {
        self.ensure_relay_running().await?;
        let resp = self
            .http
            .post(format!("{}/api/pair/start", self.base_url))
            .bearer_auth(&self.token)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("pair/start failed: HTTP {}", resp.status()));
        }
        resp.json().await.map_err(|e| e.to_string())
    }

    pub async fn list_paired(&self) -> Result<PairListResponse, String> {
        self.ensure_relay_running().await?;
        let resp = self
            .http
            .get(format!("{}/api/pair/list", self.base_url))
            .bearer_auth(&self.token)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("pair/list failed: HTTP {}", resp.status()));
        }
        resp.json().await.map_err(|e| e.to_string())
    }

    pub async fn set_default_pair(&self, selector: &str) -> Result<PairDefaultResponse, String> {
        self.ensure_relay_running().await?;
        let resp = self
            .http
            .post(format!("{}/api/pair/default", self.base_url))
            .bearer_auth(&self.token)
            .json(&PairDefaultRequest {
                browser_id: selector.to_string(),
            })
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(format!("pair/default failed (HTTP {status}): {text}"));
        }
        resp.json().await.map_err(|e| e.to_string())
    }

    pub async fn revoke_pair(&self, browser_id: &str) -> Result<bool, String> {
        self.ensure_relay_running().await?;
        let resp = self
            .http
            .post(format!("{}/api/pair/revoke", self.base_url))
            .bearer_auth(&self.token)
            .json(&PairRevokeRequest {
                browser_id: browser_id.to_string(),
            })
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let val: Value = resp.json().await.map_err(|e| e.to_string())?;
        Ok(val.get("revoked").and_then(|v| v.as_bool()).unwrap_or(false))
    }

    pub async fn shutdown(&self) -> Result<(), String> {
        let resp = self
            .http
            .post(format!("{}/api/shutdown", self.base_url))
            .bearer_auth(&self.token)
            .timeout(Duration::from_secs(3))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("shutdown HTTP {}", resp.status()));
        }
        Ok(())
    }

    pub async fn call_cmd(
        &self,
        browser_id: Option<String>,
        method: &str,
        params: Value,
        timeout_ms: Option<u64>,
    ) -> Result<Value, String> {
        let payload = CommandRequest {
            browser_id,
            method: method.to_string(),
            params,
            timeout_ms,
        };
        let url = format!("{}/api/cmd", self.base_url);

        // Optimistic fast path: POST directly without an extra GET /api/status roundtrip.
        // Only start the local relay and retry once if the TCP connection fails.
        let resp = match self
            .http
            .post(&url)
            .bearer_auth(&self.token)
            .json(&payload)
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) if e.is_connect() => {
                self.ensure_relay_running().await?;
                self.http
                    .post(&url)
                    .bearer_auth(&self.token)
                    .json(&payload)
                    .send()
                    .await
                    .map_err(|retry_err| format!("Relay request error: {retry_err}"))?
            }
            Err(e) => return Err(format!("Relay request error: {e}")),
        };

        let status = resp.status();
        let body = resp.text().await.map_err(|e| e.to_string())?;
        let parsed: CommandResponse = serde_json::from_str(&body)
            .map_err(|e| format!("Relay HTTP {status} invalid response ({e}): {}", &body[..body.len().min(200)]))?;
        if !parsed.ok {
            return Err(parsed.error.unwrap_or_else(|| "Unknown browser error".to_string()));
        }
        Ok(parsed.result.unwrap_or(Value::Null))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn windows_arg_quoting_handles_spaces_quotes_and_trailing_backslashes() {
        assert_eq!(quote_windows_arg("serve"), "serve");
        assert_eq!(
            quote_windows_arg(r"C:\Program Files\Pond\pond.exe"),
            "\"C:\\Program Files\\Pond\\pond.exe\""
        );
        assert_eq!(
            quote_windows_arg(r"C:\dir with space\"),
            "\"C:\\dir with space\\\\\""
        );
        assert_eq!(quote_windows_arg(r#"a"b"#), r#""a\"b""#);

        let cmd = build_windows_command_line(
            Path::new(r"C:\Program Files\Pond\pond.exe"),
            &[
                "--home".to_string(),
                r"C:\Users\demo user\.pond".to_string(),
                "serve".to_string(),
                "--port".to_string(),
                "19816".to_string(),
                "--background".to_string(),
            ],
        );
        assert_eq!(
            cmd,
            "\"C:\\Program Files\\Pond\\pond.exe\" --home \"C:\\Users\\demo user\\.pond\" serve --port 19816 --background"
        );
    }

    #[cfg(all(windows, target_pointer_width = "64"))]
    #[test]
    fn win32_startupinfo_and_process_info_abi_sizes_match_x64() {
        assert_eq!(std::mem::size_of::<win_spawn::StartupInfoW>(), 104);
        assert_eq!(std::mem::size_of::<win_spawn::ProcessInformation>(), 24);
    }
}
