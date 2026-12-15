<p align="center">
  <img src="extension/public/icons/icon-128.png" width="72" height="72" alt="Pond icon" />
</p>

<h1 align="center">Pond</h1>

<p align="center">
  <strong>Local AI Agent browser MCP server: automate your real logged-in Chrome &amp; Edge from Claude Code, Codex, Antigravity &amp; WorkBuddy</strong><br/>
  Single-binary Rust relay + Concurrent stdio MCP server + Pure-CDP MV3 Extension (no re-login, zero focus steal, human handoff)
</p>

<p align="center">
  <a href="README.md">中文文档</a> |
  <a href="#quick-start">Quick Start</a> |
  <a href="#architecture">Architecture</a> |
  <a href="#security--verification">Security</a> |
  <a href="docs/privacy-policy.md">Privacy Policy</a> |
  <a href="SECURITY.md">Security Policy</a>
</p>

---

## Why Pond

Connecting local AI agents (Claude Code, Codex, Antigravity, WorkBuddy) to automate websites in your daily browser usually hits two walls:

- **Isolated headless browsers (Playwright, etc.)** start clean with no sessions, forcing repeated logins, SSO, and 2FA on internal dashboards and tools.
- **Built-in remote debugging switches** (especially since Chrome 136 restricted remote debugging on the default profile) reset on browser restart or require clicking repetitive authorization dialogs.

Pond bridges your existing Chrome or Edge session cleanly: pair the extension once using an 8-character local code, and the extension stays authenticated to your local Rust relay over `127.0.0.1` via HMAC-SHA256. Agent tabs live neatly inside a collapsible **Pond** tab group, and whenever a page needs login, 2FA, or CAPTCHA, Pond pauses and displays an inline handoff card so you can step in and resume with one click.

> **Platform status**: Currently built and thoroughly verified for **Windows (Chrome / Edge)** with native Task Scheduler integration (zero PowerShell hidden-window or VBS wrappers). macOS / Linux background daemon support is on the roadmap; foreground `pond serve` works manually.

---

## Comparison

| Capability | Pond | Playwright MCP | Chrome DevTools MCP |
| --- | --- | --- | --- |
| Reuse daily logins & cookies | Yes, directly in your daily browser | Isolated clean profile | Requires manual debugging toggle |
| Persist across restarts | One-time 8-char pair code + HMAC | No auth needed (no logins) | Must re-enable / re-approve |
| Extension permission surface | Pure CDP (no `scripting` / `webNavigation`) | N/A | Requires debug flags |
| Complex DOM support | Open Shadow DOM + nested same-origin `iframe` | Full | Low-level debug focus |
| Human-in-the-loop handoff | Built-in Shadow DOM overlay + desktop alert | DIY | None built-in |
| Runtime footprint | Single Rust binary (zero Node/Python runtime) | Node + bundled browser | Node + debug port |

---

## Architecture

![Pond Architecture](docs/assets/pond-architecture.png)

Key engineering choices:

1. **Zero cloud relay or telemetry**: The local HTTP/WebSocket relay binds exclusively to `127.0.0.1:19816`.
2. **Pure Chrome DevTools Protocol (MV3)**: Drops `chrome.scripting` and `webNavigation` completely. Snapshots, trusted inputs, file uploads (`DOM.setFileInputFiles`), and non-blocking JS dialog handling (`Page.handleJavaScriptDialog`) run cleanly over CDP 1.3 isolated worlds, with `chrome.storage.session` recovery across Service Worker idle cycles.
3. **Built-in safety guards**: Dual-read coordinate stability + `elementFromPoint` occlusion checks prevent misclicks on modals or sticky bars; password inputs are masked as `[masked]`; user-adopted tabs are detached—never closed—on release.

---

## Extension Console & Popup (Light / Dark, EN / ZH)

The UI auto-detects browser language and lets you switch between English / Chinese and Light / Dark / System themes at any time.

| Console (Light / English) | Console (Dark / Chinese) |
| :---: | :---: |
| ![Pond Console Light](docs/assets/console-light.png) | ![Pond Console Dark](docs/assets/console-dark-zh.png) |

| Popup (Light) | Popup (Dark) |
| :---: | :---: |
| <img src="docs/assets/popup-light.png" width="320" alt="Pond popup light" /> | <img src="docs/assets/popup-dark.png" width="320" alt="Pond popup dark" /> |

---

## Quick Start (Zero Runtime Dependencies)

> **Want your AI agent to install Pond for you?** Hand [docs/ai-install.md](docs/ai-install.md) to **Claude Code, Codex, Antigravity, or WorkBuddy** and ask it to install Pond — it downloads prebuilt artifacts with zero compilation and hands you a ready-to-paste pairing code.

### 1. One-Command Install (`pond.exe` + Browser Extension on Windows)

**Option A: Prebuilt GitHub Release (verifies SHA256, extracts extension automatically; no Rust, Node, or VC++ redistributable needed)**

```powershell
irm https://raw.githubusercontent.com/whiteboxlab/pond/main/scripts/install.ps1 | iex
```

Installs the statically linked `pond.exe` to `%LOCALAPPDATA%\Pond\pond.exe` (added to `PATH`) and unpacks the extension to `%LOCALAPPDATA%\Pond\extension\`.

**Option B: Build from source**

```powershell
cargo build --release --manifest-path cli\Cargo.toml
cd extension && pnpm install && pnpm run build && pnpm run pack:store && cd ..
.\scripts\install.ps1 -LocalBinary .\cli\target\release\pond.exe -LocalExtensionZip .\release\pond-extension-store.zip
```

### 2. Load the Browser Extension

> Chrome Web Store and Microsoft Edge Add-ons listings are pending submission. Until published, load the folder already extracted in Step 1:

1. Open `chrome://extensions` (or `edge://extensions`) and enable **Developer mode**.
2. Click **Load unpacked** and select `%LOCALAPPDATA%\Pond\extension`.

### 3. Configure AI Clients & Pair Once

```powershell
# Write MCP entries and register native Task Scheduler job `PondRelay`
pond install --agent antigravity codex

# For WorkBuddy, Windsurf, Cline, or any generic MCP client:
pond install --print-mcp

# Print an 8-character pairing code and paste it into the Pond extension popup
pond pair

# Verify paths, token, relay health, paired browser, and MCP entries
pond doctor
```

Supported `--agent` targets: `antigravity`, `codex`, `claude`, `cursor`, or `all`. Run `pond uninstall` to revert MCP entries and unregister the relay task.

---

## MCP Tools & CLI

Pond exposes 7 focused browser tools over concurrent stdio MCP:

- `pond_status`: Check relay health and connected browsers
- `pond_tabs`: List, open, close, adopt an existing tab, or close a session group
- `pond_navigate`: Navigate and wait for DOM or load readiness
- `pond_snapshot`: Return a compact `@e1..@eN` outline piercing open Shadow DOM and nested same-origin iframes (`viewport_only`, `scope`, password masking)
- `pond_act`: Execute `click`, `fill`, `select`, `press` (supports combos like `Control+K`), `hover`, `scroll`, `wait`, `eval`, `read`, `upload`, `back`, `forward`, `reload`, and `dialog`
- `pond_screenshot`: Capture viewport or full-page PNG (never steals OS window focus by default; pass `allow_focus=true` to briefly wake a suspended background tab inside Chrome and restore)
- `pond_handoff`: Pause and display an interactive in-page Continue card for login/2FA/CAPTCHA

CLI examples:

```powershell
pond status
pond doctor
pond open https://vite.dev --session docs
pond snapshot --session docs --viewport-only
pond click @e3 --session docs
pond fill "input[type=search]" "environment api" --session docs
pond press Enter --session docs
pond read --session docs --max-chars 4000
pond select "#region" "China" --session demo
pond upload "input[type=file]" .\report.pdf --session demo
pond dialog --accept true --prompt-text "WhiteBox" --session demo
pond screenshot --out .\shot.png --full-page --session docs
pond handoff "Complete login then click Continue" --session demo
```

---

## Security & Verification

- **Loopback-only**: HTTP and WebSocket servers listen strictly on `127.0.0.1`.
- **CSRF & Bearer protection**: Every `/api/*` endpoint enforces a 256-bit local Bearer token (`~/.pond/relay.token`) and rejects requests carrying an `Origin` header (`403 Forbidden`).
- **Authenticated WebSocket**: `/ws` rejects non-extension origins and performs per-connection challenge-response HMAC-SHA256 authentication.
- **Internal scheme blocklist**: Explicitly blocks `chrome://`, `chrome-extension://`, `edge://`, `devtools://`, `file://`, `view-source:`, and `about:config`.
- **Windows SmartScreen & reproducible builds**:
  - Release binaries are compiled publicly on GitHub-hosted runners via [.github/workflows/release.yml](.github/workflows/release.yml) with `SHA256SUMS.txt` and GitHub Build Provenance Attestations.
  - Because independent MIT releases are not yet signed with a paid EV certificate, Windows SmartScreen may show an "Unknown publisher" warning on first run. Verify with `Get-FileHash -Algorithm SHA256 pond.exe` against `SHA256SUMS.txt`, or compile locally from source.
  - Background relay registration invokes `pond.exe serve --background` directly without `powershell -WindowStyle Hidden` or `.vbs` scripts.

See [SECURITY.md](SECURITY.md) and [Privacy Policy](docs/privacy-policy.md) for details.

---

## Development & E2E Test Suites

```powershell
# 1. Rust unit tests, strict Clippy, and release build
cargo test --manifest-path cli\Cargo.toml
cargo clippy --manifest-path cli\Cargo.toml --all-targets -- -D warnings
cargo build --release --manifest-path cli\Cargo.toml

# 2. Extension typecheck, unit tests, build, and store zip (Node 22+ & pnpm 10+)
cd extension
pnpm install
pnpm run typecheck && pnpm test
pnpm run build && pnpm run pack:store

# 3. Live end-to-end regression suites (requires running relay + paired extension)
cd ..
node tests\e2e\run_local_suite.mjs      # 20 deterministic local fixture scenarios
node tests\e2e\run_realworld_suite.mjs  # 12 real public website regression matrix
```

---

## Companion Skills

- **[whiteboxlab/google-flow-skill](https://github.com/whiteboxlab/google-flow-skill)**: Automate Google Flow via Pond (0-credit Nano Banana 3 2K/4K/8K transparent generation & in-place editing, Omni 1.2 Flash video, and multi-account switching).

---

## License

[MIT](LICENSE) — WhiteBox (`whiteboxlab`)
