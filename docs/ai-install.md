# AI Agent 自动化安装指南 / AI-Assisted Installation Guide

把这篇文档的链接（或原文）发给 **Claude Code、Codex、Antigravity、WorkBuddy** 等任意本地 AI Agent，说一句「帮我安装并配置 Pond」，Agent 按下方流程即可零依赖装完。

---

## 给 AI Agent 的执行规程（必读）

1. **不要编译源码，不要安装 Rust / Node / pnpm / Python**
   Pond 的 GitHub Release 已附带静态链接的 Windows 单文件（`pond-windows-x64.exe`，零运行库依赖）和预打包浏览器扩展（`pond-extension.zip`），直接走官方 PowerShell 脚本即可。
2. **禁止在 Agent 终端里阻塞运行前台常驻进程或默认等待配对**
   - 不要直接在前台执行 `pond serve`（会一直挂起）；
   - 不要运行不带参数的 `pond pair`（默认会阻塞等待 180 秒直到终端超时）；**务必使用 `pond pair --wait 0 --json`**，立刻拿到 8 位配对码并返回给用户。
3. **尊重浏览器安全边界**
   Chrome / Edge 不允许命令行静默安装未上架扩展。你负责把文件下载解压、写好 MCP 配置、拉起中继并拿到配对码；最后一步把扩展路径和 8 位配对码一起交给用户，让用户在浏览器里点两下即可。

---

## 标准 4 步执行流程（Windows PowerShell）

### 第 1 步：一站式下载并校验二进制 + 解压扩展（零依赖）

```powershell
irm https://raw.githubusercontent.com/whiteboxlab/pond/main/scripts/install.ps1 | iex
```

> 若用户处于代理环境且直连 GitHub 慢，可下载脚本后附带 `-Proxy http://127.0.0.1:<端口>` 运行；若用户已手工下载 Release 压缩包，可传 `-LocalBinary <pond.exe路径> -LocalExtensionZip <pond-extension.zip路径>`。

执行完会自动完成：
- 下载并核对 `SHA256SUMS.txt`；
- 将 `pond.exe` 安装到 `%LOCALAPPDATA%\Pond\pond.exe` 并加入用户 `PATH`；
- 将浏览器扩展自动解压到 `%LOCALAPPDATA%\Pond\extension\`。

### 第 2 步：接入对应的 AI 客户端 MCP + 注册后台守护中继

根据用户当前使用的客户端执行对应命令：

- **Antigravity / Codex / Claude Code**（自动无损写入配置文件并注册 Windows 计划任务 `PondRelay`）：
  ```powershell
  & "$env:LOCALAPPDATA\Pond\pond.exe" install --agent antigravity codex
  # 可选值：antigravity | codex | claude | cursor | all
  ```
- **WorkBuddy / Windsurf / Cline / Cherry Studio 或其他通用 MCP 客户端**：
  1. 先注册并启动后台中继：
     ```powershell
     & "$env:LOCALAPPDATA\Pond\pond.exe" relay install; & "$env:LOCALAPPDATA\Pond\pond.exe" relay start
     ```
  2. 打印标准 MCP 配置 JSON，写入该客户端对应的 MCP 配置文件或提示用户粘贴到设置页：
     ```powershell
     & "$env:LOCALAPPDATA\Pond\pond.exe" install --print-mcp
     ```

### 第 3 步：非阻塞生成 8 位配对码

```powershell
& "$env:LOCALAPPDATA\Pond\pond.exe" pair --wait 0 --json
```

读取返回 JSON 中的 `code`（例如 `K7M9-P4X2`，有效期 10 分钟）。

### 第 4 步：把这两行清晰发给用户完成最后 10 秒操作

回复用户时直接附带：
1. **加载扩展目录**：打开 `chrome://extensions`（或 `edge://extensions`），开启右上角「开发者模式」，点击「加载已解压的扩展程序」，选择 `%LOCALAPPDATA%\Pond\extension`。
2. **输入配对码**：点击浏览器右上角 Pond 图标，粘贴上面生成的 8 位配对码并点「配对连接」。

用户反馈「连上了」后，运行自检确认全绿并提醒用户重载/重启一次 AI 客户端使 MCP 工具生效：

```powershell
& "$env:LOCALAPPDATA\Pond\pond.exe" doctor --json
```

---

## 配套推荐 Skill（按需安装）

若用户需要让 AI Agent 零积分自动操控 Google Flow（Nano Banana 3 生图/修图/透明抠图与 Omni 1.2 Flash 视频），可在完成上述 Pond 配对后继续安装：

- **[whiteboxlab/google-flow-skill](https://github.com/whiteboxlab/google-flow-skill)**（安装说明见其 `docs/ai-install.md`）

---

## 卸载与回滚

```powershell
& "$env:LOCALAPPDATA\Pond\pond.exe" uninstall --agent all
```

随后删除 `%LOCALAPPDATA%\Pond` 与 `%USERPROFILE%\.pond` 并在 `chrome://extensions` 移除 Pond 扩展即可彻底清理。
