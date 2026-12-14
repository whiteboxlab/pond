use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::PublicPairedBrowser;

const PAIR_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

pub fn generate_pairing_code() -> String {
    let mut rng = rand::thread_rng();
    let mut out = String::with_capacity(9);
    for idx in 0..8 {
        if idx == 4 {
            out.push('-');
        }
        let pick = rng.gen_range(0..PAIR_ALPHABET.len());
        out.push(PAIR_ALPHABET[pick] as char);
    }
    out
}

pub fn normalize_pairing_code(raw: &str) -> String {
    raw.trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect::<String>()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RelayToExt {
    Challenge {
        nonce: String,
    },
    PairOk {
        browser_id: String,
        shared_secret: String,
    },
    PairErr {
        reason: String,
    },
    AuthOk {
        browser_id: String,
    },
    AuthErr {
        reason: String,
    },
    Ping {
        ts: i64,
    },
    Cmd {
        id: String,
        method: String,
        params: Value,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ExtToRelay {
    PairRequest {
        code: String,
        browser_name: String,
        extension_version: String,
    },
    Auth {
        browser_id: String,
        hmac: String,
        browser_name: String,
        extension_version: String,
    },
    Pong {
        ts: i64,
    },
    CmdResult {
        id: String,
        ok: bool,
        result: Option<Value>,
        error: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectedBrowserInfo {
    pub browser_id: String,
    pub browser_name: String,
    pub extension_version: String,
    pub connected_at: String,
    #[serde(default)]
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StatusResponse {
    pub relay_running: bool,
    pub version: String,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_browser_id: Option<String>,
    pub browsers: Vec<ConnectedBrowserInfo>,
    pub pending_pair: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommandRequest {
    pub browser_id: Option<String>,
    pub method: String,
    #[serde(default)]
    pub params: Value,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommandResponse {
    pub ok: bool,
    pub result: Option<Value>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairStartResponse {
    pub code: String,
    pub expires_in_secs: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairListResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_browser_id: Option<String>,
    pub browsers: Vec<PublicPairedBrowser>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairRevokeRequest {
    pub browser_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairDefaultRequest {
    pub browser_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairDefaultResponse {
    pub default_browser_id: String,
    pub browser_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActivityEntry {
    pub time: String,
    pub method: String,
    pub browser_id: String,
    pub ok: bool,
    pub duration_ms: u64,
    pub detail: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_code_matches_format_and_excludes_ambiguous_chars() {
        for _ in 0..30 {
            let code = generate_pairing_code();
            assert_eq!(code.len(), 9);
            assert_eq!(&code[4..5], "-");
            for ch in code.chars().filter(|c| *c != '-') {
                assert!(!matches!(ch, '0' | 'O' | '1' | 'I'));
                assert!(ch.is_ascii_uppercase() || ch.is_ascii_digit());
            }
        }
    }

    #[test]
    fn normalize_pairing_code_strips_hyphens_and_uppercases() {
        assert_eq!(normalize_pairing_code("ab23-cd45"), "AB23CD45");
        assert_eq!(normalize_pairing_code("  ab23 cd45 "), "AB23CD45");
    }
}
