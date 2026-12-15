<p align="center">
  <img src="extension/public/icons/icon-128.png" width="72" height="72" alt="Pond icon" />
</p>

<h1 align="center">Pond</h1>

<p align="center">
  <strong>本地 Agent 浏览器 MCP：让 Claude Code、Codex、Antigravity、WorkBuddy 自动操作你已登录的日常 Chrome / Edge</strong><br/>
  Local AI Agent browser MCP server — automate your real logged-in Chrome &amp; Edge with zero re-login, zero focus steal, and instant human handoff
</p>

<p align="center">
  <a href="README.en.md">English README</a> |
  <a href="#快速上手">快速上手</a> |
  <a href="#工作原理与架构">工作原理</a> |
  <a href="#安全模型与验证">安全与校验</a> |
  <a href="docs/privacy-policy.md">隐私政策</a> |
  <a href="SECURITY.md">安全披露</a>
</p>

---

## 为什么做 Pond

如果你让本地 AI Agent（Claude Code、Codex、Antigravity、WorkBuddy 等）自动操作日常浏览器，通常会卡在两件事上：

- **独立无头浏览器（Playwright 等）**：每次都是空白环境，内部后台、文档系统、登录态和二次验证全都要重登一遍。
- **浏览器自带远程调试**：Chrome 136 之后限制了默认个人目录直接开调试端口，临时开关在重启浏览器后失效，每次连接还要手点弹窗。

Pond 换了一条更轻的路径：用一个单文件 Rust 中继（`pond.exe`）和一个纯 Chrome DevTools Protocol 的 MV3 扩展，通过一次性 8 位配对码完成本机 HMAC-SHA256 绑定。配对一次后，重启浏览器也会自动重连；AI 新开的页面自动收进可折叠的 **Pond** 标签组，遇到登录、二次验证或人机校验时，页面右上角弹出交接卡片，等你手动处理完点击继续。

> **平台说明**：当前版本聚焦把 **Windows（Chrome / Edge）** 打磨到生产可用（原生计划任务直启，不经 PowerShell 隐藏脚本或 VBS 包装）。macOS / Linux 后台守护适配列在后续路线图，现阶段可通过 `pond serve` 前台方式运行。

---

## 和同类方案的区别

| 维度 | Pond | Playwright MCP | Chrome DevTools MCP |
| --- | --- | --- | --- |
| 复用日常登录态 | 原生复用日常 Chrome / Edge | 独立空白 Profile | 需手动开启临时调试开关 |
| 重启免重复授权 | 一次 8 位配对码 + HMAC 持久重连 | 无需授权但无登录态 | 重启浏览器后需重新确认 |
| 扩展权限面 | 纯 CDP（无 `scripting` / `webNavigation`） | 无需扩展 | 需命令行调试参数 |
| 复杂 DOM 穿透 | Open Shadow DOM + 同源嵌套 `iframe` | 原生支持 | 偏底层调试视图 |
| 人工接管体验 | 页面内 Shadow DOM 悬浮交接卡片 + 通知 | 需自行编排 | 无内置交接卡片 |
| 部署体量 | 单文件 Rust 二进制（零 Node/Python 运行时） | 依赖 Node + 独立浏览器 | 依赖 Node + 调试端口 |

---

## 工作原理与架构

![Pond 架构图](docs/assets/pond-architecture.zh-CN.png)

核心设计要点：

1. **零云端中转**：HTTP / WebSocket 中继只绑定 `127.0.0.1:19816`，不连接任何远程服务器，不收集遥测数据。
2. **纯 CDP 隔离世界执行**：扩展彻底去掉了 `chrome.scripting` 与 `webNavigation` 权限，统一通过 CDP 1.3 的 `Page.createIsolatedWorld`、`Input.*`、`DOM.setFileInputFiles` 与 `Page.handleJavaScriptDialog` 完成快照、点击、输入、上传与防弹窗卡死，并通过 `chrome.storage.session` 在 MV3 Service Worker 休眠唤醒后无损恢复托管状态。
3. **防误操作保护**：点击前做双读位置稳定性确认与 `elementFromPoint` 遮挡检查（被弹窗/吸顶栏遮挡时拒绝静默误点）；密码框值在快照中自动脱敏为 `[masked]`；手动接管的个人标签页断开时只解除调试，永不自动关闭。

---

## 扩展界面（亮色 / 深色，中英双语）

扩展自动跟随浏览器语言，也支持在控制台一键切换中文 / English 与浅色 / 深色 / 跟随系统外观。

| 控制台（深色 / 中文） | 控制台（浅色 / English） |
| :---: | :---: |
| ![Pond 中文深色控制台](docs/assets/console-dark-zh.png) | ![Pond 英文浅色控制台](docs/assets/console-light.png) |

| 扩展弹窗（浅色） | 扩展弹窗（深色） |
| :---: | :---: |
| <img src="docs/assets/popup-light.png" width="320" alt="Pond popup light" /> | <img src="docs/assets/popup-dark.png" width="320" alt="Pond popup dark" /> |

---

## 快速上手（零运行库依赖）

> **懒得敲命令？直接让你的 AI Agent 帮你装**：把 [AI 自动化安装指南](docs/ai-install.md) 丢给 **Claude Code / Codex / Antigravity / WorkBuddy**，说「帮我安装并配置 Pond」即可（AI 会自动拉取预编译包、解压扩展、写 MCP 配置并吐出 8 位配对码，全程不编译源码）。

### 1. 一条命令同时安装 `pond.exe` 与浏览器扩展（Windows）

**方式 A：从 GitHub Releases 一键安装（自动校验 SHA256 并解压扩展，无需 Rust / Node / VC++ 运行库）**

```powershell
irm https://raw.githubusercontent.com/whiteboxlab/pond/main/scripts/install.ps1 | iex
```

执行后会自动落盘到 `%LOCALAPPDATA%\Pond\pond.exe`（加入 PATH）与 `%LOCALAPPDATA%\Pond\extension\`。

**方式 B：直接从源码编译**

```powershell
cargo build --release --manifest-path cli\Cargo.toml
cd extension && pnpm install && pnpm run build && pnpm run pack:store && cd ..
.\scripts\install.ps1 -LocalBinary .\cli\target\release\pond.exe -LocalExtensionZip .\release\pond-extension-store.zip
```

### 2. 加载浏览器扩展

> 扩展正在准备提交 Chrome Web Store 与 Edge 外接加载商店；上架前直接加载第 1 步已自动解压好的目录即可：

1. 打开 `chrome://extensions`（或 `edge://extensions`），开启右上角「开发者模式」。
2. 点击「加载已解压的扩展程序」，选择 `%LOCALAPPDATA%\Pond\extension`。

### 3. 接入 AI 客户端并完成一次配对

```powershell
# 写入 MCP 配置并注册原生后台计划任务 PondRelay（不经 PowerShell 包装）
pond install --agent antigravity codex

# WorkBuddy / Windsurf / Cline 等通用 MCP 客户端可打印标准 JSON 配置：
pond install --print-mcp

# 生成 8 位一次性配对码，粘贴进浏览器右上角 Pond 扩展弹窗
pond pair

# 一键体检端口、令牌、扩展连接与各客户端 MCP 配置
pond doctor
```

`pond install --agent` 支持：`antigravity`（`~/.gemini/config/mcp_config.json`）、`codex`（`~/.codex/config.toml`）、`claude`（`~/.claude.json`）、`cursor`（`~/.cursor/mcp.json`）或 `all`。需要清理配置和后台任务时执行 `pond uninstall`。

---

## MCP 工具与常用 CLI

作为并发 stdio MCP 服务端运行时，Pond 暴露 7 个聚焦的通用浏览器工具：

- `pond_status`：查看本机中继与在线浏览器扩展状态
- `pond_tabs`：列举、新建、关闭、接管个人标签页或清理整组会话标签
- `pond_navigate`：打开网页并等待 DOM / 资源就绪
- `pond_snapshot`：提取带 `@e1..@eN` 编号的精简交互树（支持 `viewport_only`、`scope`，穿透 Open Shadow DOM 与同源嵌套 `iframe`，自动遮蔽密码框）
- `pond_act`：执行 `click`、`fill`、`select`、`press`（支持 `Control+K` 等组合键）、`hover`、`scroll`、`wait`、`eval`、`read`（智能提取主正文）、`upload`（本地文件直传）、`back`、`forward`、`reload`、`dialog`（预设 `alert/confirm/prompt` 应答）
- `pond_screenshot`：截取当前视口或整页 PNG（默认严格不抢占系统窗口焦点；后台折叠页休眠时可显式传 `allow_focus=true` 瞬切唤醒并还原）
- `pond_handoff`：暂停自动化，在页面弹出交接卡片等待人工完成登录或验证码

常用命令行示例：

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
pond handoff "请完成登录后点击继续" --session demo
```

---

## 安全模型与验证

- **仅监听本机回环**：HTTP 与 WebSocket 只绑定 `127.0.0.1`。
- **HTTP 防跨站与令牌保护**：所有 `/api/*` 请求强制校验 `~/.pond/relay.token`（256-bit 随机 Bearer 令牌），并拒绝任何携带 `Origin` 头的请求（返回 `403`）。
- **WebSocket 双向鉴权**：`/ws` 只接受 `chrome-extension://` 与 `extension://` 来源，连接后走随机 Nonce 的 HMAC-SHA256 挑战应答。
- **协议黑名单**：显式禁止访问 `chrome://`、`chrome-extension://`、`edge://`、`devtools://`、`file://`、`view-source:` 与 `about:config`。
- **关于 Windows SmartScreen 与杀软提示**：
  - 所有 Release 二进制均由本仓库公开的 [GitHub Actions 工作流](.github/workflows/release.yml) 在云端构建并附带 `SHA256SUMS.txt` 与 GitHub Artifact Build Provenance 溯源证明，绝不上传私下编译产物。
  - 在未购置商业 EV 代码签名证书前，Windows SmartScreen 首次运行未签名 `.exe` 时可能弹出「未知发布者」提示。可通过 `Get-FileHash -Algorithm SHA256 pond.exe` 核对 `SHA256SUMS.txt`，或直接用 Rust 源码自行编译。
  - 后台自启任务已彻底去除 `powershell -WindowStyle Hidden` 与 `.vbs` 包装，改为由 Windows 计划任务直接调用 `pond.exe serve --background`，从源头避免误报链条。

详见 [SECURITY.md](SECURITY.md) 与 [隐私政策](docs/privacy-policy.md)。

---

## 本地构建与自动化回归测试

```powershell
# 1. Rust 核心单测、Clippy 严格检查与发布构建
cargo test --manifest-path cli\Cargo.toml
cargo clippy --manifest-path cli\Cargo.toml --all-targets -- -D warnings
cargo build --release --manifest-path cli\Cargo.toml

# 2. 扩展类型检查、单元测试、构建与商店 zip 打包（Node 22+ & pnpm 10+）
cd extension
pnpm install
pnpm run typecheck && pnpm test
pnpm run build && pnpm run pack:store

# 3. 端到端真机回归套件（需本机中继在线且扩展已配对）
cd ..
node tests\e2e\run_local_suite.mjs      # 20 项本地离线确定性高难场景
node tests\e2e\run_realworld_suite.mjs  # 12 个真实公开站点回归矩阵
```

仓库内置的两层 E2E 套件覆盖：表单与中文/特殊字符、受控组件覆盖、contenteditable 富文本、两层嵌套 Shadow DOM、两层嵌套同源 `iframe`、遮挡防误点、延迟漂移目标稳定点击、CDP 本地文件上传、悬停菜单、组合键、`alert/confirm/prompt` 非阻塞处理、`target="_blank"` 子标签追踪、Blob 下载捕获、跨页 `@eN` 过期拦截、后台折叠标签截图、401/403 安全边界与 5 会话并发隔离。

---

## 配套上层 Skill

- **[whiteboxlab/google-flow-skill](https://github.com/whiteboxlab/google-flow-skill)**：基于 Pond 自动化操控 Google Flow（0 积分 Nano Banana 3 2K/4K/8K 透明出图与原位改图 + Omni 1.2 Flash 视频生成 + 多账号自由切换）。

---

## 开源协议

[MIT](LICENSE) — WhiteBox (`whiteboxlab`)
