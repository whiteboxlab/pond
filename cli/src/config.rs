use hmac::{Hmac, Mac};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use thiserror::Error;

pub use crate::storage::{
    backup_path_for, cleanup_stale_temp_files, ensure_backup_synced, quarantine_corrupt_file,
    read_file_resilient, write_durable_with_backup, write_file_atomic,
};

pub const DEFAULT_RELAY_PORT: u16 = 19816;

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

pub fn load_or_create_relay_token(paths: &PondPaths) -> Result<String, ConfigError> {
    paths.ensure_dir()?;
    let primary = &paths.relay_token_path;
    let backup = backup_path_for(primary);

    if primary.is_file() {
        if let Ok(bytes) = read_file_resilient(primary) {
            if let Some(token) = parse_relay_token_bytes(&bytes) {
                ensure_backup_synced(primary, &format!("{token}\n"));
                return Ok(token);
            }
        }
        if backup.is_file() {
            if let Ok(bak_bytes) = read_file_resilient(&backup) {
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
        if let Ok(bak_bytes) = read_file_resilient(&backup) {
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
    #[serde(default)]
    pub is_default: bool,
}

impl From<&PairedBrowser> for PublicPairedBrowser {
    fn from(item: &PairedBrowser) -> Self {
        Self {
            browser_id: item.browser_id.clone(),
            browser_name: item.browser_name.clone(),
            paired_at: item.paired_at.clone(),
            last_seen_at: item.last_seen_at.clone(),
            extension_version: item.extension_version.clone(),
            is_default: false,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_browser_id: Option<String>,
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
    let bytes = read_file_resilient(path).map_err(|e| format!("read failed: {e}"))?;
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
        write_durable_with_backup(path, &raw, |b| parse_valid_paired_store_bytes(b).is_ok())?;
        Ok(())
    }

    pub fn effective_default_browser_id(&self) -> Option<String> {
        if let Some(id) = self.default_browser_id.as_deref() {
            if self.browsers.contains_key(id) {
                return Some(id.to_string());
            }
        }
        self.browsers
            .values()
            .min_by(|a, b| {
                a.paired_at
                    .cmp(&b.paired_at)
                    .then_with(|| a.browser_id.cmp(&b.browser_id))
            })
            .map(|b| b.browser_id.clone())
    }

    pub fn resolve_selector(&self, selector: &str) -> Result<String, String> {
        let query = selector.trim();
        if query.is_empty() {
            return Err("Browser selector cannot be empty".to_string());
        }
        if self.browsers.contains_key(query) {
            return Ok(query.to_string());
        }
        let needle = query.to_ascii_lowercase();
        let exact_name: Vec<&PairedBrowser> = self
            .browsers
            .values()
            .filter(|b| b.browser_name.to_ascii_lowercase() == needle)
            .collect();
        if exact_name.len() == 1 {
            return Ok(exact_name[0].browser_id.clone());
        }
        let partial: Vec<&PairedBrowser> = self
            .browsers
            .values()
            .filter(|b| {
                b.browser_name.to_ascii_lowercase().contains(&needle)
                    || b.browser_id.to_ascii_lowercase().starts_with(&needle)
            })
            .collect();
        match partial.len() {
            1 => Ok(partial[0].browser_id.clone()),
            0 => {
                let avail: Vec<String> = self
                    .browsers
                    .values()
                    .map(|b| format!("{} [{}]", b.browser_name, b.browser_id))
                    .collect();
                Err(format!(
                    "No paired browser matches '{query}' (paired: {}).",
                    if avail.is_empty() {
                        "none".to_string()
                    } else {
                        avail.join(", ")
                    }
                ))
            }
            _ => {
                let matches: Vec<String> = partial
                    .iter()
                    .map(|b| format!("{} [{}]", b.browser_name, b.browser_id))
                    .collect();
                Err(format!(
                    "Browser selector '{query}' is ambiguous (matches: {}). Pass an exact browser_id.",
                    matches.join(", ")
                ))
            }
        }
    }

    pub fn set_default(&mut self, selector: &str) -> Result<String, String> {
        let resolved = self.resolve_selector(selector)?;
        self.default_browser_id = Some(resolved.clone());
        Ok(resolved)
    }

    pub fn upsert(&mut self, record: PairedBrowser) {
        let id = record.browser_id.clone();
        self.browsers.insert(id, record);
        let default_valid = self
            .default_browser_id
            .as_deref()
            .map(|def| self.browsers.contains_key(def))
            .unwrap_or(false);
        if !default_valid {
            self.default_browser_id = self.effective_default_browser_id();
        }
    }

    pub fn revoke(&mut self, browser_id: &str) -> bool {
        let removed = self.browsers.remove(browser_id).is_some();
        if removed && self.default_browser_id.as_deref() == Some(browser_id) {
            self.default_browser_id = self.effective_default_browser_id();
        }
        removed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::MAX_CORRUPT_ARCHIVES;
    use std::thread;
    use std::time::Duration;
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

    #[test]
    fn byte_by_byte_truncation_fuzz_recovers_100_percent_from_backup() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("paired_browsers.json");
        let mut store = PairedStore::default();
        store.upsert(sample_browser("br-alpha", "0.2.2"));
        store.upsert(sample_browser("br-beta", "0.2.2"));
        store.upsert(sample_browser("br-gamma", "0.2.2"));
        store.save(&path).unwrap();

        let original_bytes = fs::read(&path).unwrap();
        let trimmed_len = original_bytes
            .iter()
            .rposition(|&b| !b.is_ascii_whitespace())
            .expect("non-empty JSON")
            + 1;
        assert!(trimmed_len > 200);

        // Truncate at EVERY single byte offset before the closing '}' and prove 100% lossless recovery
        for cut in 0..trimmed_len {
            fs::write(&path, &original_bytes[..cut]).unwrap();
            let (recovered, outcome) = PairedStore::load_with_recovery(&path)
                .unwrap_or_else(|e| panic!("failed to recover truncation at byte {cut}: {e}"));
            assert_eq!(
                recovered, store,
                "recovered store diverged at truncation offset {cut}"
            );
            assert!(
                matches!(outcome, StoreLoadOutcome::RecoveredFromBackup { .. }),
                "expected backup recovery at offset {cut}, got {outcome:?}"
            );
        }
    }

    #[test]
    fn single_nul_and_bitflip_injection_at_head_mid_tail_recovers_from_backup() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("paired_browsers.json");
        let mut store = PairedStore::default();
        store.upsert(sample_browser("br-bitflip", "0.2.2"));
        store.save(&path).unwrap();
        let original = fs::read(&path).unwrap();

        for pos in [0usize, original.len() / 2, original.len() - 1] {
            let mut nul_injected = original.clone();
            nul_injected[pos] = 0x00;
            fs::write(&path, &nul_injected).unwrap();
            let (rec1, out1) = PairedStore::load_with_recovery(&path).unwrap();
            assert_eq!(rec1, store);
            assert!(matches!(out1, StoreLoadOutcome::RecoveredFromBackup { .. }));

            let mut invalid_utf8 = original.clone();
            invalid_utf8[pos] = 0xFF;
            fs::write(&path, &invalid_utf8).unwrap();
            let (rec2, out2) = PairedStore::load_with_recovery(&path).unwrap();
            assert_eq!(rec2, store);
            assert!(matches!(out2, StoreLoadOutcome::RecoveredFromBackup { .. }));
        }
    }

    #[test]
    fn malformed_schema_json_is_rejected_and_healed_from_backup() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("paired_browsers.json");
        let mut store = PairedStore::default();
        store.upsert(sample_browser("br-schema", "0.2.2"));
        store.save(&path).unwrap();

        let malformed_payloads = [
            "[]",
            "null",
            "\"hello\"",
            "{\"browsers\":{\"\":{\"browser_id\":\"\",\"browser_name\":\"Chrome\",\"shared_secret\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"paired_at\":\"2026-01-01T00:00:00Z\",\"last_seen_at\":\"2026-01-01T00:00:00Z\",\"extension_version\":\"0.2.2\"}}}",
            "{\"browsers\":{\"br-bad\":{\"browser_id\":\"br-bad\",\"browser_name\":\"Chrome\",\"shared_secret\":\"short\",\"paired_at\":\"2026-01-01T00:00:00Z\",\"last_seen_at\":\"2026-01-01T00:00:00Z\",\"extension_version\":\"0.2.2\"}}}",
            "{\"browsers\":{\"br-bad\":{\"browser_id\":\"br-bad\",\"browser_name\":\"Chrome\",\"shared_secret\":\"zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz\",\"paired_at\":\"2026-01-01T00:00:00Z\",\"last_seen_at\":\"2026-01-01T00:00:00Z\",\"extension_version\":\"0.2.2\"}}}",
        ];

        for payload in malformed_payloads {
            fs::write(&path, payload).unwrap();
            let (recovered, outcome) = PairedStore::load_with_recovery(&path).unwrap();
            assert_eq!(recovered, store);
            assert!(matches!(outcome, StoreLoadOutcome::RecoveredFromBackup { .. }));
        }
    }

    #[test]
    fn multi_browser_btreemap_loads_are_deterministic_and_zero_write() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("paired_browsers.json");
        let bak = backup_path_for(&path);
        let mut store = PairedStore::default();
        for id in ["br-z9", "br-a1", "br-m5", "br-c3", "br-k7"] {
            store.upsert(sample_browser(id, "0.2.2"));
        }
        store.save(&path).unwrap();

        let primary_bytes = fs::read(&path).unwrap();
        let bak_bytes = fs::read(&bak).unwrap();
        assert_eq!(primary_bytes, bak_bytes);
        let bak_mtime_before = fs::metadata(&bak).unwrap().modified().unwrap();
        thread::sleep(Duration::from_millis(50));

        for _ in 0..10 {
            let (loaded, outcome) = PairedStore::load_with_recovery(&path).unwrap();
            assert_eq!(outcome, StoreLoadOutcome::Clean);
            assert_eq!(loaded.browsers.len(), 5);
        }
        let bak_mtime_after = fs::metadata(&bak).unwrap().modified().unwrap();
        assert_eq!(bak_mtime_before, bak_mtime_after);
    }

    #[test]
    fn relay_token_rejects_malformed_variants_and_recovers_from_backup() {
        let dir = TempDir::new().unwrap();
        let paths = PondPaths::from_home(dir.path().to_path_buf());
        let original = load_or_create_relay_token(&paths).unwrap();

        let bad_payloads: Vec<Vec<u8>> = vec![
            b"".to_vec(),
            b"   \n\t ".to_vec(),
            b"too-short-hex".to_vec(),
            format!("{}z\n", "a".repeat(63)).into_bytes(),
            format!("{}\0{}\n", &original[..16], &original[16..]).into_bytes(),
            vec![0xFFu8; 64],
        ];
        for bad in bad_payloads {
            fs::write(&paths.relay_token_path, &bad).unwrap();
            let recovered = load_or_create_relay_token(&paths).unwrap();
            assert_eq!(recovered, original);
        }
    }

    #[test]
    fn constant_time_eq_handles_boundaries() {
        assert!(constant_time_eq(b"", b""));
        assert!(constant_time_eq(b"abcdef", b"abcdef"));
        assert!(!constant_time_eq(b"abcdef", b"abcdee"));
        assert!(!constant_time_eq(b"abcdef", b"abcde"));
    }
}
