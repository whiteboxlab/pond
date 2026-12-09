use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rand::RngCore;

pub const MAX_CORRUPT_ARCHIVES: usize = 3;

static ATOMIC_REPLACE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn random_suffix_hex(num_bytes: usize) -> String {
    let mut buf = vec![0u8; num_bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

fn unix_millis_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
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
    let retry_delays_ms = [5u64, 10, 20, 40, 60, 80, 100, 150, 200, 250];

    for (attempt, delay_ms) in std::iter::once(0u64).chain(retry_delays_ms).enumerate() {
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

/// Crash-safe atomic write: stages content in a sibling temp file, flushes data to disk via
/// `sync_all()` (`FlushFileBuffers` / `fsync`) before closing, then atomically replaces `path`
/// with write-through semantics and bounded Windows sharing-violation retries.
/// Never falls back to truncating the live file in place.
pub fn write_file_atomic(path: &Path, content: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let pid = std::process::id();
    let base_name = path.file_name().and_then(|s| s.to_str()).unwrap_or("pond");
    let mut staged = None;
    for _ in 0..8 {
        let candidate =
            path.with_file_name(format!(".{base_name}.{pid}-{}.tmp", random_suffix_hex(4)));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => {
                staged = Some((candidate, file));
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    let (tmp_path, mut file) = staged.ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "failed to allocate temp staging file",
        )
    })?;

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
        return Err(err);
    }

    let replace_res = {
        let _guard = ATOMIC_REPLACE_LOCK
            .get_or_init(|| Mutex::new(()))
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        replace_file_atomic_os(&tmp_path, path)
    };
    if let Err(err) = replace_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(())
}

/// Read a file while absorbing transient Windows NTFS rename/antivirus sharing windows
/// (`ERROR_ACCESS_DENIED`, `ERROR_SHARING_VIOLATION`, `ERROR_LOCK_VIOLATION`, or a brief
/// `NotFound` gap while a sibling `.bak` or staging `.tmp` indicates an in-flight replacement).
pub fn read_file_resilient(path: &Path) -> std::io::Result<Vec<u8>> {
    #[cfg(windows)]
    {
        const ERROR_FILE_NOT_FOUND: i32 = 2;
        const ERROR_ACCESS_DENIED: i32 = 5;
        const ERROR_SHARING_VIOLATION: i32 = 32;
        const ERROR_LOCK_VIOLATION: i32 = 33;

        let retry_delays_ms = [5u64, 10, 20, 40, 80, 120];
        let bak_path = backup_path_for(path);
        for (attempt, delay_ms) in std::iter::once(0u64).chain(retry_delays_ms).enumerate() {
            if delay_ms > 0 {
                thread::sleep(Duration::from_millis(delay_ms));
            }
            match fs::read(path) {
                Ok(bytes) => return Ok(bytes),
                Err(err) => {
                    let code = err.raw_os_error();
                    let transient_lock = matches!(
                        code,
                        Some(ERROR_ACCESS_DENIED | ERROR_SHARING_VIOLATION | ERROR_LOCK_VIOLATION)
                    );
                    let transient_replace_gap = code == Some(ERROR_FILE_NOT_FOUND)
                        && (path.is_file() || bak_path.is_file() || has_sibling_staging_tmp(path));
                    if (!transient_lock && !transient_replace_gap)
                        || attempt == retry_delays_ms.len()
                    {
                        return Err(err);
                    }
                }
            }
        }
        fs::read(path)
    }
    #[cfg(not(windows))]
    {
        fs::read(path)
    }
}

#[cfg(windows)]
fn has_sibling_staging_tmp(path: &Path) -> bool {
    let (Some(parent), Some(base)) = (path.parent(), path.file_name().and_then(|n| n.to_str()))
    else {
        return false;
    };
    let prefix = format!(".{base}.");
    fs::read_dir(parent)
        .ok()
        .map(|entries| {
            entries.flatten().any(|e| {
                e.file_name()
                    .to_str()
                    .is_some_and(|n| n.starts_with(&prefix) && n.ends_with(".tmp"))
            })
        })
        .unwrap_or(false)
}

/// Write a critical state file with a crash-safe mirrored `.bak` backup:
/// 1. If the existing primary passes `is_valid_existing`, mirror it to `.bak` first so an abrupt
///    power loss mid-write always leaves a valid previous copy on disk.
/// 2. Atomically write + flush the new content to the primary file.
/// 3. Atomically mirror the new content to `.bak` so both copies hold the latest state.
pub fn write_durable_with_backup<F>(
    path: &Path,
    new_content: &str,
    is_valid_existing: F,
) -> std::io::Result<()>
where
    F: FnOnce(&[u8]) -> bool,
{
    let bak_path = backup_path_for(path);
    if path.is_file() {
        if let Ok(existing_bytes) = read_file_resilient(path) {
            if is_valid_existing(&existing_bytes) {
                if let Ok(existing_str) = std::str::from_utf8(&existing_bytes) {
                    let _ = write_file_atomic(&bak_path, existing_str);
                }
            }
        }
    }
    write_file_atomic(path, new_content)?;
    let _ = write_file_atomic(&bak_path, new_content);
    Ok(())
}

/// Ensure `.bak` holds `expected_content`, writing only when absent or out-of-sync.
pub fn ensure_backup_synced(path: &Path, expected_content: &str) {
    let bak_path = backup_path_for(path);
    let already_matches = read_file_resilient(&bak_path)
        .ok()
        .and_then(|b| String::from_utf8(b).ok())
        .map(|s| s == expected_content)
        .unwrap_or(false);
    if !already_matches {
        let _ = write_file_atomic(&bak_path, expected_content);
    }
}

/// Move a corrupted file aside to `<name>.corrupt.<millis>-<rand>` and prune older archives.
pub fn quarantine_corrupt_file(path: &Path) -> Option<PathBuf> {
    if !path.is_file() {
        return None;
    }
    let parent = path.parent()?;
    let base_name = path.file_name()?.to_str()?;
    let prefix = format!("{base_name}.corrupt.");
    let target = parent.join(format!(
        "{prefix}{}-{}",
        unix_millis_now(),
        random_suffix_hex(2)
    ));
    if fs::rename(path, &target).is_err() {
        return None;
    }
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tempfile::TempDir;

    #[test]
    fn write_file_atomic_leaves_no_tmp_files_on_success_or_error() {
        let dir = TempDir::new().unwrap();
        let target = dir.path().join("state.json");
        write_file_atomic(&target, "{\"ok\":true}\n").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "{\"ok\":true}\n");

        let leftover_tmp = fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .count();
        assert_eq!(leftover_tmp, 0);

        // Replacing an existing directory must fail cleanly and clean up its temp staging file
        let subdir = dir.path().join("blocked_dir");
        fs::create_dir(&subdir).unwrap();
        assert!(write_file_atomic(&subdir, "should fail").is_err());
        let leftover_after_err = fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .count();
        assert_eq!(leftover_after_err, 0);
    }

    #[test]
    fn write_durable_with_backup_never_copies_corrupt_primary_into_healthy_backup() {
        let dir = TempDir::new().unwrap();
        let primary = dir.path().join("state.json");
        let bak = backup_path_for(&primary);

        write_durable_with_backup(&primary, "{\"v\":1}\n", |b| {
            std::str::from_utf8(b).is_ok_and(|s| s.contains("\"v\":"))
        })
        .unwrap();
        assert_eq!(fs::read_to_string(&bak).unwrap(), "{\"v\":1}\n");

        // Corrupt primary with NUL bytes, then perform a write whose validator rejects corrupt bytes
        fs::write(&primary, vec![0u8; 64]).unwrap();
        let mut saw_invalid = false;
        write_durable_with_backup(&primary, "{\"v\":2}\n", |b| {
            let valid = !b.contains(&0) && std::str::from_utf8(b).is_ok_and(|s| s.contains("\"v\":"));
            if !valid {
                saw_invalid = true;
            }
            valid
        })
        .unwrap();
        assert!(saw_invalid);
        assert_eq!(fs::read_to_string(&primary).unwrap(), "{\"v\":2}\n");
        assert_eq!(fs::read_to_string(&bak).unwrap(), "{\"v\":2}\n");
    }

    #[test]
    fn high_contention_8_threads_atomic_writes_never_corrupt_or_drop_file() {
        let dir = TempDir::new().unwrap();
        let target = Arc::new(dir.path().join("hot.json"));
        write_file_atomic(&target, "{\"writer\":0,\"iter\":0}\n").unwrap();

        let mut writers = Vec::new();
        for w in 0..8usize {
            let p = Arc::clone(&target);
            writers.push(thread::spawn(move || {
                for iter in 0..25usize {
                    let payload = format!("{{\"writer\":{w},\"iter\":{iter}}}\n");
                    write_file_atomic(&p, &payload).unwrap();
                }
            }));
        }

        let p_read = Arc::clone(&target);
        let reader = thread::spawn(move || {
            for _ in 0..200 {
                let bytes = read_file_resilient(&p_read).unwrap();
                assert!(!bytes.is_empty(), "reader saw 0-byte file under contention");
                assert!(!bytes.contains(&0), "reader saw NUL bytes under contention");
                let v: serde_json::Value =
                    serde_json::from_slice(&bytes).expect("reader saw partial/corrupt JSON");
                assert!(v["writer"].is_u64() && v["iter"].is_u64());
            }
        });

        for h in writers {
            h.join().unwrap();
        }
        reader.join().unwrap();
    }
}
