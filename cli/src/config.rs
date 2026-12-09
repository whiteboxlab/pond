use hmac::{Hmac, Mac};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use thiserror::Error;

pub const DEFAULT_RELAY_PORT: u16 = 19816;
const MAX_CORRUPT_ARCHIVES: usize = 3;

type HmacSha256 = Hmac<Sha256>;

/// Format current UTC timestamp as RFC 3339 (`YYYY-MM-DDTHH:MM:SSZ`) without external crates.
pub fn now_rfc3339_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    format_unix_secs_rfc3339(secs)
}

pub fn now_unix_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

pub fn format_unix_secs_rfc3339(unix_secs: u64) -> String {
    let days = (unix_secs / 86_400) as i64;
    let sod = unix_secs % 86_400;
    let hour = sod / 3_600;
    let min = (sod % 3_600) / 60;
    let sec = sod % 60;
    // Howard Hinnant's civil_from_days algorithm (exact proleptic Gregorian calendar)
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}Z")
}

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("failed to resolve home directory")]
    NoHomeDir,
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("corrupted state file {path}: {reason}")]
    Corrupted { path: PathBuf, reason: String },
}

#[derive(Debug, Clone)]
pub struct PondPaths {
    pub home_dir: PathBuf,
    pub relay_token_path: PathBuf,
    pub paired_browsers_path: PathBuf,
}

impl PondPaths {
    pub fn from_home(home_dir: PathBuf) -> Self {
        Self {
            relay_token_path: home_dir.join("relay.token"),
            paired_browsers_path: home_dir.join("paired_browsers.json"),
            home_dir,
        }
    }

    pub fn resolve() -> Result<Self, ConfigError> {
        if let Ok(custom) = std::env::var("POND_HOME") {
            let trimmed = custom.trim();
            if !trimmed.is_empty() {
                return Ok(Self::from_home(PathBuf::from(trimmed)));
            }
        }
        let base = dirs::home_dir().ok_or(ConfigError::NoHomeDir)?;
        Ok(Self::from_home(base.join(".pond")))
    }

    pub fn ensure_dir(&self) -> Result<(), ConfigError> {
        fs::create_dir_all(&self.home_dir)?;
        Ok(())
    }
}

pub fn resolve_relay_port(override_port: Option<u16>) -> u16 {
    if let Some(p) = override_port {
        return p;
    }
    if let Ok(raw) = std::env::var("POND_PORT") {
        if let Ok(parsed) = raw.trim().parse::<u16>() {
            if parsed > 0 {
                return parsed;
            }
        }
    }
    DEFAULT_RELAY_PORT
}

pub fn random_hex(num_bytes: usize) -> String {
    let mut buf = vec![0u8; num_bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

pub fn backup_path_for(path: &Path) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(".bak");
    PathBuf::from(os)
}

#[cfg(windows)]
fn replace_file_atomic_os(tmp_path: &Path, dst_path: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;

    const MOVEFILE_REPLACE_EXISTING: u32 = 0x0000_0001;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x0000_0008;
    const ERROR_ACCESS_DENIED: i32 = 5;
    const ERROR_SHARING_VIOLATION: i32 = 32;
    const ERROR_LOCK_VIOLATION: i32 = 33;

    extern "system" {
        fn MoveFileExW(
            lp_existing_file_name: *const u16,
            lp_new_file_name: *const u16,
            dw_flags: u32,
        ) -> i32;
    }

    let src_w: Vec<u16> = tmp_path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let dst_w: Vec<u16> = dst_path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let flags = MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH;
    let retry_delays_ms = [5u64, 10, 20, 40, 60, 80, 100, 150];

    for (attempt, delay_ms) in std::iter::once(0u64)
        .chain(retry_delays_ms)
        .enumerate()
    {
        if delay_ms > 0 {
            thread::sleep(Duration::from_millis(delay_ms));
        }
        let ok = unsafe { MoveFileExW(src_w.as_ptr(), dst_w.as_ptr(), flags) };
        if ok != 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        let retryable = matches!(
            err.raw_os_error(),
            Some(ERROR_ACCESS_DENIED | ERROR_SHARING_VIOLATION | ERROR_LOCK_VIOLATION)
        );
        if !retryable || attempt == retry_delays_ms.len() {
            return Err(err);
        }
    }
    Err(std::io::Error::other("MoveFileExW exhausted retries"))
}

#[cfg(not(windows))]
fn replace_file_atomic_os(tmp_path: &Path, dst_path: &Path) -> std::io::Result<()> {
    fs::rename(tmp_path, dst_path)?;
    if let Some(parent) = dst_path.parent() {
        if let Ok(dir) = fs::File::open(parent) {
            let _ = dir.sync_all();
        }
    }
    Ok(())
}

/// Crash-safe atomic write: writes to a sibling temporary file, calls `sync_all()`
/// (`FlushFileBuffers` / `fsync`) before closing, then atomically replaces the target
/// with write-through semantics and bounded Windows sharing-violation retries.
/// Never falls back to truncating the live target file in place.
pub fn write_file_atomic(path: &Path, content: &str) -> Result<(), ConfigError> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let pid = std::process::id();
    let base_name = path.file_name().and_then(|s| s.to_str()).unwrap_or("pond");
    let mut tmp_path = None;
    let mut file = None;
    for _ in 0..8 {
        let candidate = path.with_file_name(format!(".{base_name}.{pid}-{}.tmp", random_hex(4)));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(f) => {
                tmp_path = Some(candidate);
                file = Some(f);
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(ConfigError::Io(e)),
        }
    }
    let tmp_path = tmp_path
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::AlreadyExists, "failed to allocate temp file"))?;
    let mut file = file.expect("temp file handle must be present");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600));
    }

    let write_res = (|| -> std::io::Result<()> {
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
        Ok(())
    })();
    drop(file);

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(ConfigError::Io(err));
    }

    if let Err(err) = replace_file_atomic_os(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(ConfigError::Io(err));
    }
    Ok(())
}

/// Write a critical state file with a crash-safe mirrored `.bak` backup:
/// 1. If the existing primary file passes `is_valid_existing`, persist it to `.bak` first
///    so a power loss mid-update always leaves a valid previous copy on disk.
/// 2. Atomically write + flush the new content to the primary file.
/// 3. Atomically mirror the new content to `.bak` so both copies hold the latest state.
pub fn write_durable_with_backup<F>(
    path: &Path,
    new_content: &str,
    is_valid_existing: F,
) -> Result<(), ConfigError>
where
    F: Fn(&[u8]) -> bool,
{
    let bak_path = backup_path_for(path);
    if path.is_file() {
        if let Ok(existing_bytes) = fs::read(path) {
            if is_valid_existing(&existing_bytes) {
                if let Ok(existing_str) = std::str::from_utf8(&existing_bytes) {
                    let _ = write_file_atomic(&bak_path, existing_str);
                }
            }
        }
    }
    write_file_atomic(path, new_content)?;
    // Best-effort mirror to `.bak` after primary succeeds so even a subsequent corruption
    // of the primary can recover the newest state.
    let _ = write_file_atomic(&bak_path, new_content);
    Ok(())
}

/// Move a corrupted file aside to `<name>.corrupt.<millis>` for diagnostics and prune old copies.
pub fn quarantine_corrupt_file(path: &Path) -> Option<PathBuf> {
    if !path.is_file() {
        return None;
    }
    let parent = path.parent()?;
    let base_name = path.file_name()?.to_str()?;
    let prefix = format!("{base_name}.corrupt.");
    let target = parent.join(format!("{prefix}{}-{}", now_unix_millis(), random_hex(2)));
    if fs::rename(path, &target).is_err() {
        return None;
    }
    // Prune older quarantine snapshots so disk usage stays bounded.
    if let Ok(entries) = fs::read_dir(parent) {
        let mut archives: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with(&prefix))
            })
            .collect();
        archives.sort();
        if archives.len() > MAX_CORRUPT_ARCHIVES {
            let remove_count = archives.len() - MAX_CORRUPT_ARCHIVES;
            for old in archives.into_iter().take(remove_count) {
                let _ = fs::remove_file(old);
            }
        }
    }
    Some(target)
}

/// Remove orphaned `.tmp` staging files left behind by an abrupt crash or power loss.
pub fn cleanup_stale_temp_files(home_dir: &Path) {
    let Ok(entries) = fs::read_dir(home_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.starts_with('.') && name.ends_with(".tmp") && path.is_file() {
            let _ = fs::remove_file(&path);
        }
    }
}

pub fn is_valid_relay_token(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.len() >= 32
        && trimmed.len() <= 256
        && trimmed.bytes().all(|b| b.is_ascii_hexdigit())
}

fn parse_relay_token_bytes(bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() || bytes.contains(&0) {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    let trimmed = text.trim();
    if is_valid_relay_token(trimmed) {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn ensure_backup_synced(path: &Path, expected_content: &str) {
    let bak_path = backup_path_for(path);
    let already_matches = fs::read_to_string(&bak_path)
        .map(|s| s == expected_content)
        .unwrap_or(false);
    if !already_matches {
        let _ = write_file_atomic(&bak_path, expected_content);
    }
}

pub fn load_or_create_relay_token(paths: &PondPaths) -> Result<String, ConfigError> {
    paths.ensure_dir()?;
    let primary = &paths.relay_token_path;
    let backup = backup_path_for(primary);

    if primary.is_file() {
        if let Ok(bytes) = fs::read(primary) {
            if let Some(token) = parse_relay_token_bytes(&bytes) {
                ensure_backup_synced(primary, &format!("{token}\n"));
                return Ok(token);
            }
        }
        // Primary exists but is corrupted (e.g. NUL-filled after power loss).
        if backup.is_file() {
            if let Ok(bak_bytes) = fs::read(&backup) {
                if let Some(token) = parse_relay_token_bytes(&bak_bytes) {
                    let _ = quarantine_corrupt_file(primary);
                    let content = format!("{token}\n");
                    let _ = write_file_atomic(primary, &content);
                    return Ok(token);
                }
            }
        }
        let _ = quarantine_corrupt_file(primary);
    } else if backup.is_file() {
        if let Ok(bak_bytes) = fs::read(&backup) {
            if let Some(token) = parse_relay_token_bytes(&bak_bytes) {
                let content = format!("{token}\n");
                write_file_atomic(primary, &content)?;
                return Ok(token);
            }
        }
    }

    let token = random_hex(32);
    let content = format!("{token}\n");
    write_durable_with_backup(primary, &content, |b| parse_relay_token_bytes(b).is_some())?;
    Ok(token)
}

pub fn compute_hmac_hex(secret_hex: &str, message: &str) -> Option<String> {
    let key_bytes = hex::decode(secret_hex.trim()).ok()?;
    let mut mac = HmacSha256::new_from_slice(&key_bytes).ok()?;
    mac.update(message.as_bytes());
    Some(hex::encode(mac.finalize().into_bytes()))
}

pub fn verify_hmac_hex(secret_hex: &str, message: &str, provided_hex: &str) -> bool {
    let Some(expected) = compute_hmac_hex(secret_hex, message) else {
        return false;
    };
    constant_time_eq(expected.as_bytes(), provided_hex.trim().to_ascii_lowercase().as_bytes())
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairedBrowser {
    pub browser_id: String,
    pub browser_name: String,
    pub shared_secret: String,
    pub paired_at: String,
    pub last_seen_at: String,
    pub extension_version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PublicPairedBrowser {
    pub browser_id: String,
    pub browser_name: String,
    pub paired_at: String,
    pub last_seen_at: String,
    pub extension_version: String,
}

impl From<&PairedBrowser> for PublicPairedBrowser {
    fn from(item: &PairedBrowser) -> Self {
        Self {
            browser_id: item.browser_id.clone(),
            browser_name: item.browser_name.clone(),
            paired_at: item.paired_at.clone(),
            last_seen_at: item.last_seen_at.clone(),
            extension_version: item.extension_version.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StoreLoadOutcome {
    /// Primary file existed and loaded cleanly (or neither primary nor backup existed yet).
    Clean,
    /// Primary file was missing or corrupted and was automatically restored from `.bak`.
    RecoveredFromBackup {
        quarantined_path: Option<PathBuf>,
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StoreHealth {
    Empty,
    Healthy {
        paired_count: usize,
        backup_present: bool,
    },
    RecoverableFromBackup {
        paired_count: usize,
        primary_error: String,
    },
    Corrupted {
        primary_error: String,
    },
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairedStore {
    pub browsers: BTreeMap<String, PairedBrowser>,
}

fn describe_corrupt_bytes(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return "0-byte truncated file".to_string();
    }
    if bytes.iter().all(|&b| b == 0) {
        return format!("{}-byte zero-filled file (all 0x00)", bytes.len());
    }
    if bytes.contains(&0) {
        let nul_count = bytes.iter().filter(|&&b| b == 0).count();
        return format!(
            "{}-byte file containing {nul_count} NUL byte(s)",
            bytes.len()
        );
    }
    match std::str::from_utf8(bytes) {
        Ok(text) => match serde_json::from_str::<PairedStore>(text) {
            Ok(_) => "invalid browser credential schema".to_string(),
            Err(e) => format!("invalid JSON: {e}"),
        },
        Err(e) => format!("invalid UTF-8: {e}"),
    }
}

fn parse_valid_paired_store_bytes(bytes: &[u8]) -> Result<PairedStore, String> {
    if bytes.is_empty() || bytes.contains(&0) {
        return Err(describe_corrupt_bytes(bytes));
    }
    let text = std::str::from_utf8(bytes).map_err(|e| format!("invalid UTF-8: {e}"))?;
    if text.trim().is_empty() {
        return Err("whitespace-only truncated file".to_string());
    }
    let store: PairedStore =
        serde_json::from_str(text).map_err(|e| format!("invalid JSON: {e}"))?;
    for (key, rec) in &store.browsers {
        if key.trim().is_empty() || rec.browser_id.trim().is_empty() {
            return Err("paired browser record missing browser_id".to_string());
        }
        if !is_valid_relay_token(&rec.shared_secret) {
            return Err(format!(
                "paired browser '{}' has invalid shared_secret",
                rec.browser_id
            ));
        }
    }
    Ok(store)
}

fn read_valid_paired_store(path: &Path) -> Result<PairedStore, String> {
    let bytes = fs::read(path).map_err(|e| format!("read failed: {e}"))?;
    parse_valid_paired_store_bytes(&bytes)
}

impl PairedStore {
    /// Inspect on-disk health of `paired_browsers.json` and its `.bak` without mutating files.
    pub fn inspect(path: &Path) -> StoreHealth {
        let backup = backup_path_for(path);
        let primary_exists = path.is_file();
        let backup_exists = backup.is_file();

        if !primary_exists && !backup_exists {
            return StoreHealth::Empty;
        }
        if primary_exists {
            match read_valid_paired_store(path) {
                Ok(store) => {
                    let bak_ok = backup_exists && read_valid_paired_store(&backup).is_ok();
                    return StoreHealth::Healthy {
                        paired_count: store.browsers.len(),
                        backup_present: bak_ok,
                    };
                }
                Err(primary_error) => {
                    if backup_exists {
                        if let Ok(bak_store) = read_valid_paired_store(&backup) {
                            return StoreHealth::RecoverableFromBackup {
                                paired_count: bak_store.browsers.len(),
                                primary_error,
                            };
                        }
                    }
                    return StoreHealth::Corrupted { primary_error };
                }
            }
        }
        // Primary missing, backup exists
        match read_valid_paired_store(&backup) {
            Ok(bak_store) => StoreHealth::RecoverableFromBackup {
                paired_count: bak_store.browsers.len(),
                primary_error: "primary file missing".to_string(),
            },
            Err(bak_err) => StoreHealth::Corrupted {
                primary_error: format!("primary missing and backup invalid: {bak_err}"),
            },
        }
    }

    /// Load the paired store with automatic `.bak` self-healing and corrupt-file quarantine.
    /// Returns `Err(ConfigError::Corrupted)` if the primary file is corrupted and no valid
    /// backup exists, so callers never mistake disk corruption for an intentionally empty store.
    pub fn load_with_recovery(path: &Path) -> Result<(Self, StoreLoadOutcome), ConfigError> {
        let backup = backup_path_for(path);
        let primary_exists = path.is_file();
        let backup_exists = backup.is_file();

        if !primary_exists && !backup_exists {
            return Ok((Self::default(), StoreLoadOutcome::Clean));
        }

        if primary_exists {
            match read_valid_paired_store(path) {
                Ok(store) => {
                    // Ensure legacy installations without `.bak` immediately get a backup mirror.
                    if let Ok(canonical) = serde_json::to_string_pretty(&store) {
                        ensure_backup_synced(path, &format!("{canonical}\n"));
                    }
                    return Ok((store, StoreLoadOutcome::Clean));
                }
                Err(primary_err) => {
                    if backup_exists {
                        if let Ok(bak_store) = read_valid_paired_store(&backup) {
                            let quarantined_path = quarantine_corrupt_file(path);
                            if let Ok(canonical) = serde_json::to_string_pretty(&bak_store) {
                                let _ = write_file_atomic(path, &format!("{canonical}\n"));
                            }
                            return Ok((
                                bak_store,
                                StoreLoadOutcome::RecoveredFromBackup {
                                    quarantined_path,
                                    reason: primary_err,
                                },
                            ));
                        }
                    }
                    return Err(ConfigError::Corrupted {
                        path: path.to_path_buf(),
                        reason: primary_err,
                    });
                }
            }
        }

        // Primary missing, try backup
        match read_valid_paired_store(&backup) {
            Ok(bak_store) => {
                if let Ok(canonical) = serde_json::to_string_pretty(&bak_store) {
                    let _ = write_file_atomic(path, &format!("{canonical}\n"));
                }
                Ok((
                    bak_store,
                    StoreLoadOutcome::RecoveredFromBackup {
                        quarantined_path: None,
                        reason: "primary file missing".to_string(),
                    },
                ))
            }
            Err(bak_err) => Err(ConfigError::Corrupted {
                path: backup,
                reason: format!("primary missing and backup invalid: {bak_err}"),
            }),
        }
    }

    pub fn load(path: &Path) -> Result<Self, ConfigError> {
        let (store, _) = Self::load_with_recovery(path)?;
        Ok(store)
    }

    pub fn save(&self, path: &Path) -> Result<(), ConfigError> {
        let raw = format!("{}\n", serde_json::to_string_pretty(self)?);
        write_durable_with_backup(path, &raw, |b| parse_valid_paired_store_bytes(b).is_ok())
    }

    pub fn upsert(&mut self, record: PairedBrowser) {
        self.browsers.insert(record.browser_id.clone(), record);
    }

    pub fn revoke(&mut self, browser_id: &str) -> bool {
        self.browsers.remove(browser_id).is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn sample_browser(id: &str, version: &str) -> PairedBrowser {
        let now = now_rfc3339_utc();
        PairedBrowser {
            browser_id: id.to_string(),
            browser_name: "Google Chrome".to_string(),
            shared_secret: random_hex(32),
            paired_at: now.clone(),
            last_seen_at: now,
            extension_version: version.to_string(),
        }
    }

    #[test]
    fn token_creation_is_persistent_and_creates_backup() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());
        let t1 = load_or_create_relay_token(&paths).unwrap();
        let t2 = load_or_create_relay_token(&paths).unwrap();
        assert_eq!(t1.len(), 64);
        assert_eq!(t1, t2);
        assert!(backup_path_for(&paths.relay_token_path).is_file());
    }

    #[test]
    fn relay_token_recovers_from_zero_filled_corruption() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());
        let original = load_or_create_relay_token(&paths).unwrap();

        // Simulate NTFS crash turning relay.token into 65 NUL bytes
        fs::write(&paths.relay_token_path, vec![0u8; 65]).unwrap();

        let recovered = load_or_create_relay_token(&paths).unwrap();
        assert_eq!(recovered, original);
        // Primary should also be self-healed on disk
        let repaired = fs::read_to_string(&paths.relay_token_path).unwrap();
        assert_eq!(repaired.trim(), original);
    }

    #[test]
    fn relay_token_regenerates_when_both_primary_and_backup_are_zeroed() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());
        let _ = load_or_create_relay_token(&paths).unwrap();

        fs::write(&paths.relay_token_path, vec![0u8; 65]).unwrap();
        fs::write(backup_path_for(&paths.relay_token_path), vec![0u8; 65]).unwrap();

        let fresh = load_or_create_relay_token(&paths).unwrap();
        assert!(is_valid_relay_token(&fresh));
        assert_eq!(fresh.len(), 64);
    }

    #[test]
    fn hmac_verify_validates_and_rejects_tamper() {
        let secret = random_hex(32);
        let nonce = "abc123nonce";
        let sig = compute_hmac_hex(&secret, nonce).unwrap();
        assert!(verify_hmac_hex(&secret, nonce, &sig));
        assert!(!verify_hmac_hex(&secret, "other", &sig));
        assert!(!verify_hmac_hex(&secret, nonce, "deadbeef"));
    }

    #[test]
    fn paired_store_roundtrip_and_revoke() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("paired_browsers.json");
        let mut store = PairedStore::load(&path).unwrap();
        assert!(store.browsers.is_empty());

        assert_eq!(format_unix_secs_rfc3339(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_unix_secs_rfc3339(1_700_000_000), "2023-11-14T22:13:20Z");
        store.upsert(sample_browser("br-test1", "0.2.2"));
        store.save(&path).unwrap();
        assert!(backup_path_for(&path).is_file());

        let mut loaded = PairedStore::load(&path).unwrap();
        assert_eq!(loaded.browsers.len(), 1);
        assert!(loaded.revoke("br-test1"));
        assert!(!loaded.revoke("br-test1"));
    }

    #[test]
    fn paired_store_recovers_from_347_byte_zero_filled_primary_via_backup() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("paired_browsers.json");
        let mut store = PairedStore::default();
        let rec = sample_browser("br-9c72d2a9b28a", "0.2.1");
        store.upsert(rec.clone());
        store.save(&path).unwrap();

        // Reproduce exact production failure: 347 bytes of 0x00
        fs::write(&path, vec![0u8; 347]).unwrap();
        assert!(matches!(
            PairedStore::inspect(&path),
            StoreHealth::RecoverableFromBackup { paired_count: 1, .. }
        ));

        let (recovered, outcome) = PairedStore::load_with_recovery(&path).unwrap();
        assert_eq!(recovered.browsers.get("br-9c72d2a9b28a"), Some(&rec));
        match outcome {
            StoreLoadOutcome::RecoveredFromBackup { quarantined_path, reason } => {
                assert!(reason.contains("zero-filled"), "unexpected reason: {reason}");
                assert!(quarantined_path.as_ref().is_some_and(|p| p.is_file()));
            }
            other => panic!("expected backup recovery, got {other:?}"),
        }

        // Primary file must now be healthy again on disk
        assert!(matches!(
            PairedStore::inspect(&path),
            StoreHealth::Healthy { paired_count: 1, backup_present: true }
        ));
    }

    #[test]
    fn paired_store_recovers_from_zero_byte_truncated_and_partial_json_primary() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("paired_browsers.json");
        let mut store = PairedStore::default();
        let rec = sample_browser("br-trunc01", "0.2.2");
        store.upsert(rec.clone());
        store.save(&path).unwrap();

        // Case 1: 0-byte truncation (must NOT silently return empty store!)
        fs::write(&path, b"").unwrap();
        let (recovered, outcome) = PairedStore::load_with_recovery(&path).unwrap();
        assert_eq!(recovered.browsers.len(), 1);
        assert!(matches!(outcome, StoreLoadOutcome::RecoveredFromBackup { .. }));

        // Case 2: half-written JSON
        fs::write(&path, r#"{"browsers":{"br-trunc01":{"browser_id":"br-"#).unwrap();
        let (recovered2, outcome2) = PairedStore::load_with_recovery(&path).unwrap();
        assert_eq!(recovered2.browsers.get("br-trunc01"), Some(&rec));
        assert!(matches!(outcome2, StoreLoadOutcome::RecoveredFromBackup { .. }));

        // Case 3: primary deleted completely while backup survives
        fs::remove_file(&path).unwrap();
        let (recovered3, outcome3) = PairedStore::load_with_recovery(&path).unwrap();
        assert_eq!(recovered3.browsers.get("br-trunc01"), Some(&rec));
        assert!(matches!(outcome3, StoreLoadOutcome::RecoveredFromBackup { .. }));
        assert!(path.is_file());
    }

    #[test]
    fn paired_store_reports_corrupted_instead_of_empty_when_no_valid_backup_exists() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("paired_browsers.json");
        fs::write(&path, vec![0u8; 347]).unwrap();

        assert!(matches!(
            PairedStore::inspect(&path),
            StoreHealth::Corrupted { .. }
        ));
        let err = PairedStore::load_with_recovery(&path).unwrap_err();
        assert!(matches!(err, ConfigError::Corrupted { .. }));
    }

    #[test]
    fn legacy_primary_without_backup_seeds_backup_on_first_load() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("paired_browsers.json");
        let mut store = PairedStore::default();
        store.upsert(sample_browser("br-legacy", "0.2.0"));
        // Simulate pre-v0.2.2 install: only primary exists, no .bak
        fs::write(&path, serde_json::to_string_pretty(&store).unwrap()).unwrap();
        assert!(!backup_path_for(&path).is_file());

        let (loaded, outcome) = PairedStore::load_with_recovery(&path).unwrap();
        assert_eq!(loaded.browsers.len(), 1);
        assert_eq!(outcome, StoreLoadOutcome::Clean);
        assert!(backup_path_for(&path).is_file());
    }

    #[test]
    fn cleanup_stale_temp_files_removes_only_dot_tmp_files() {
        let dir = TempDir::new().unwrap();
        let stale = dir.path().join(".paired_browsers.json.1234-abcd.tmp");
        let keep = dir.path().join("paired_browsers.json");
        fs::write(&stale, "partial").unwrap();
        fs::write(&keep, r#"{"browsers":{}}"#).unwrap();

        cleanup_stale_temp_files(dir.path());
        assert!(!stale.exists());
        assert!(keep.exists());
    }

    #[test]
    fn corrupt_quarantine_prunes_to_max_archives() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("paired_browsers.json");
        for i in 0..6u8 {
            fs::write(&path, vec![i; 16]).unwrap();
            let q = quarantine_corrupt_file(&path);
            assert!(q.is_some());
            thread::sleep(Duration::from_millis(2));
        }
        let corrupt_files: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_str()
                    .is_some_and(|n| n.starts_with("paired_browsers.json.corrupt."))
            })
            .collect();
        assert!(
            corrupt_files.len() <= MAX_CORRUPT_ARCHIVES,
            "expected <= {MAX_CORRUPT_ARCHIVES} quarantined copies, got {}",
            corrupt_files.len()
        );
    }

    #[test]
    fn concurrent_atomic_writes_never_corrupt_or_zero_store() {
        use std::sync::Arc;
        let dir = TempDir::new().unwrap();
        let path = Arc::new(dir.path().join("paired_browsers.json"));

        let mut initial = PairedStore::default();
        initial.upsert(sample_browser("br-seed", "0.2.2"));
        initial.save(&path).unwrap();

        let mut writers = Vec::new();
        for tid in 0..4usize {
            let p = Arc::clone(&path);
            writers.push(thread::spawn(move || {
                for iter in 0..15usize {
                    let mut st = PairedStore::default();
                    st.upsert(sample_browser("br-seed", "0.2.2"));
                    st.upsert(sample_browser(&format!("br-w{tid}-{iter}"), "0.2.2"));
                    st.save(&p).unwrap();
                }
            }));
        }
        let p_read = Arc::clone(&path);
        let reader = thread::spawn(move || {
            for _ in 0..80 {
                let res = PairedStore::load_with_recovery(&p_read);
                assert!(res.is_ok(), "concurrent reader saw corrupted store: {res:?}");
                let (loaded, _) = res.unwrap();
                assert!(loaded.browsers.contains_key("br-seed"));
                thread::sleep(Duration::from_millis(1));
            }
        });

        for w in writers {
            w.join().unwrap();
        }
        reader.join().unwrap();

        assert!(matches!(
            PairedStore::inspect(&path),
            StoreHealth::Healthy { backup_present: true, .. }
        ));
    }
}
