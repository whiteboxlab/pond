# Changelog

All notable changes to Pond are documented in this file.

## [0.2.2] - 2026-12-10

### Fixed
- **Crash-safe persistence & automatic `.bak` self-healing (eliminates Windows shutdown zero-filled state files)**:
  - Hardened `write_file_atomic` in `cli/src/config.rs` to flush every temporary file via `File::sync_all()` (`FlushFileBuffers` / `fsync`) before closing, replace targets with Win32 `MoveFileExW(..., MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)` plus bounded sharing-violation retries, and **never** fall back to truncating live files in place.
  - Added mirrored `.bak` backups and automatic self-healing for both `paired_browsers.json` and `relay.token`: zero-filled (all `0x00`), 0-byte truncated, half-written, or missing primary files automatically quarantine the damaged file (`.corrupt.*`, bounded to 3 archives) and restore from `.bak` on startup or auth without losing pairings.
  - Upgraded `PairedStore.browsers` to deterministic `BTreeMap` ordering and upgraded MCP config edits in `cli/src/installer.rs` to use crash-safe atomic writes.
  - Updated `pond doctor` to inspect primary + backup health and report `healthy` / `recoverable_from_backup` / `corrupted` accurately instead of masking corruption as `0 paired`.
- **Zero-write steady state for paired credentials & serialized store locking**:
  - Eliminated disk rewrites of `paired_browsers.json` on routine WebSocket reconnects, Service Worker wakes, heartbeats, disconnects, and command traffic; `last_seen_at` stays live in memory and disk writes occur only on explicit pairing, revocation, or actual `browser_name` / `extension_version` changes.
  - Serialized all paired-store mutations under a relay mutex, verified disk persistence before sending `pair_ok`, immediately disconnected live sockets upon `/api/pair/revoke`, and listened for Windows shutdown/logoff/close signals alongside `Ctrl+C` / `SIGTERM`.
  - When a store is corrupted with no valid backup, relay returns a distinct corruption `auth_err` (never `"Browser is not paired"`) so the extension preserves its stored credentials.
- **Resilient extension startup & auto-reconnect state machine**:
  - Extracted `extension/src/background/relay-client.ts` with concurrent connect coalescing, strict stale-socket event isolation, `HANDSHAKE_TIMEOUT_MS` stalled-connect recovery, backoff reset strictly after `auth_ok`/`pair_ok` (not raw TCP open), credential preservation on relay storage errors, top-level `KEEPALIVE_ALARM` guarantee, and popup wake-up probing.

## [0.2.1] - 2026-12-06

### Fixed
- **Zero OS focus stealing during automation**:
  - Intercept un-prevented `<a target="_blank">` anchor clicks at `window` bubble phase in `page-runtime.ts` (`POND_RT_VERSION = 3`) so Chromium never spawns a focus-stealing `NEW_FOREGROUND_TAB`; Pond opens the child URL silently via `chrome.tabs.create({ active: false })` inside the collapsed group while fully preserving page-level `e.preventDefault()`.
  - Always attempt silent `Page.captureScreenshot` (plus silent repaint nudge) before falling back to `allow_focus` tab switching, eliminating unnecessary tab activation and group expansion when background screenshots already succeed silently.
  - Seed per-window `lastNonPondActiveTabByWindow` on startup hydration and restore the user's tab (only when actually displaced) after native JS `alert`/`confirm`/`prompt` dialogs or un-intercepted `window.open()` popups.
- **Zero accidental Pond tab-group expansion under heavy concurrency**:
  - Spawn new agent tabs directly adjacent to the Pond group (`resolvePreferredTabPlacement` with explicit `windowId` & `index`), coalesce concurrent tab creations into a single `chrome.tabs.group({ tabIds: batch })` call, and apply `{ title, color, collapsed: true }` atomically in one `chrome.tabGroups.update` call before any `keepGroupFirst` move.
  - Serialize all group mutations (`placeInGroup`, `keepGroupFirst`, `recount`, `collapse`) per window via `runGroupOp`, re-verify collapse after `tabGroups.move`, and guard against spontaneous Chromium re-expansion during Pond's programmatic window via `chrome.tabGroups.onUpdated` without interfering with manual user clicks.
- **Orphaned Pond tab recovery & live diagnostics**:
  - Re-adopt tabs left inside `Pond` groups across extension reloads into `tabsById` during hydration so `tabs_list` stays accurate and idle recycling prevents unbounded tab accumulation.
  - Include read-only `groups` (`collapsed`, `tabCount`) and `windows` (`focused`, `state`, `alwaysOnTop`) metadata in `tabs_list` responses, plus immediate recount sync after `fetch_many` and `tabs_group_close`.

## [0.2.0] - 2026-12-05

### Performance
- **Eliminated 600 ms compositor warmup & 220 ms post-click sleeps**: Replaced per-action `Page.captureScreenshot` warmup with cached per-tab `compositorState` tracking plus fused 1-shot click/hover delivery probes and `chrome.tabs.onCreated` event waiters, speeding up real form/click flows by **5×–14×**.
- **Compiled-once in-page DOM runtime (`window.__pondRt`)**: Injected once per isolated execution context (~40 B per subsequent CDP call instead of re-sending 12 KB JS), with `MutationObserver` + `takeRecords()` cached Shadow DOM / iframe discovery, main-document fast path, `maxElements` early exit, zero-reflow text extraction, and settled-box zero-wait stability tracking.
- **High-throughput Rust relay, client & lean MCP output**: Optimistic direct `POST /api/cmd` (removes redundant `GET /api/status` roundtrip), `TCP_NODELAY` on both client and relay (`NoDelayTcpListener`), lock-free `AtomicU64` browser activity updates, 15 s ping / 45 s liveness eviction with instant in-flight command fail-fast on WS disconnect, bounded `JoinSet` task reaping in MCP stdio, and compact text formatting for `pond_snapshot` & `pond_act(read)` (**~7.2× smaller MCP payloads**).

### Added
- **One-hop compound `navigate` & `tabs_open`**: Optional `wait_until="networkidle"`, `wait_for`, `wait_settle_ms` (DOM-quiet SPA readiness), and inline `return` (`read` | `markdown` | `links` | `snapshot`) eliminate 2–3 extra LLM roundtrips per page.
- **Multi-step `batch` & parallel `fetch_many`**: Execute up to 50 sequential actions in one roundtrip (`batch`) or extract up to 16 authenticated pages concurrently with automatic tab pool cleanup (`fetch_many`).
- **Richer `read`, `scroll`, `wait`, & `screenshot`**: `read` supports `markdown` and `links` formats; `scroll` auto-detects SPA inner scroll containers and `top`/`bottom`/`target`; `wait` supports pure delay, `text`, `url`, `condition`, and `state` (`visible`|`attached`|`hidden`|`detached`|`networkidle`|`settled`); `screenshot` supports `jpeg` & `webp` quality options.

### Fixed
- **Innermost `text=` & `:has-text()` ranking**: Prevents matching outer wrapper `<div>` elements instead of the real inner button/link.
- **Honest `tabs_open`**: Opening a URL on an existing session now opens a real tab at that URL and waits for load instead of returning a stale tab with a spoofed URL.
- **Snapshot & form accuracy**: Resolves `<label for>` and wrapping `<label>`, annotates `aria-checked`/`aria-expanded`/`aria-selected`/`required`, filters `sr-only` 1×1 ghosts, recovers detached `@eN` refs on same-URL re-mounts, verifies `fill` with React/Vue-compatible prototype-setter fallback, respects `e.preventDefault()` on `target="_blank"` links, fails loudly on missing explicit `read` `scope`, and clearly reports Chrome Web Store debugger restrictions.

## [0.1.1] - 2026-11-30

### Improved
- **Tab group UX & background tab protection**:
  - Keep the Pond tab group pinned at the far left of the tab strip (immediately after pinned tabs) and display live tab counts (`Pond N`).
  - Automatically collapse the Pond tab group whenever focus leaves it (unless a tab is actively waiting on human `handoff`), expand on `handoff`, and settle back after resuming.
  - Mark agent-created tabs `autoDiscardable: false`, skip grouping popup windows, respect user-claimed tabs (pinned or dragged out of the group), block additional internal URL schemes (`chrome-untrusted://`, `chrome-search://`, `filesystem:`), and guard against oversized WebSocket payloads (>32 MB).
- **Windows background relay & Task Scheduler reliability**:
  - Register `PondRelay` via current-user scoped `Register-ScheduledTask` (`-AtLogOn -User`, `-RunLevel Limited`, battery-safe, unlimited execution time `PT0S`) so `pond install` / `pond relay install` works without Administrator elevation.
  - Protect the user's primary `PondRelay` task when running `pond --home <sandbox> uninstall`.
  - Prefer starting the registered `PondRelay` task on default Windows installs (immune to parent Job Object termination), falling back to native Win32 `CreateProcessW` with `bInheritHandles = FALSE`, `CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB`.

## [0.1.0] - 2026-11-26

### Added
- **Rust single-binary CLI, local relay & concurrent stdio MCP server** (`pond.exe`):
  - Loopback HTTP/WebSocket relay (`127.0.0.1:19816`) with Bearer token auth, CSRF `Origin` guard, and HMAC-SHA256 extension challenge-response handshake.
  - Concurrent JSON-RPC stdio MCP server (`pond_status`, `pond_tabs`, `pond_navigate`, `pond_snapshot`, `pond_act`, `pond_screenshot`, `pond_handoff`).
  - Automatic client setup for Antigravity, Codex, Claude Code, and Cursor (`pond install` / `pond uninstall`).
  - Native Windows Task Scheduler registration without PowerShell/VBS wrappers (`--background` console detach) and `pond doctor` environment diagnostics.
- **Pure-CDP Manifest V3 Chrome/Edge extension**:
  - Zero `chrome.scripting` or `webNavigation` permissions; unified isolated-world CDP execution with `chrome.storage.session` Service Worker sleep recovery.
  - Shadow DOM & same-origin nested `iframe` piercing `@e1..@eN` snapshots (`viewport_only`, `scope`, password masking, stale-ref detection).
  - Stable dual-read click targeting with occlusion guard, non-blocking native JS `alert`/`confirm`/`prompt` handling (`dialog`), `target="_blank"` child tab tracking, local file `upload`, `select`, `read`, `hover`, `scroll`, modifier key combos (`Control+K`), Blob download capture, and Shadow DOM human handoff banner.
  - Bilingual (Chinese / English) Popup and Console UI with light/dark/system themes and live tab/activity monitoring.
- **Reproducible E2E regression suite (`tests/e2e/`)**:
  - 20-scenario local deterministic fixture suite + 12-site real-world regression matrix.
