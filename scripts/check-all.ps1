$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

$repoRoot = Split-Path -Parent $PSScriptRoot
Write-Host "=== [1/4] Rust unit tests (--locked) & Clippy (-D warnings) ===" -ForegroundColor Cyan
Push-Location (Join-Path $repoRoot 'cli')
try {
    cargo test --locked
    cargo clippy --all-targets -- -D warnings
} finally {
    Pop-Location
}

Write-Host "=== [2/4] Extension Typecheck, Vitest, Build & Store Pack ===" -ForegroundColor Cyan
Push-Location (Join-Path $repoRoot 'extension')
try {
    npm run typecheck
    npm test
    npm run build
    npm run pack:store
} finally {
    Pop-Location
}

Write-Host "=== [3/4] Local path & secret hygiene scan ===" -ForegroundColor Cyan
$tracked = git -C $repoRoot ls-files
$leaks = $tracked |
    Where-Object { $_ -ne 'scripts/check-all.ps1' -and $_ -match '\.(rs|ts|js|mjs|json|md|ps1|py|yml|yaml|toml)$' } |
    ForEach-Object {
        Select-String -Path (Join-Path $repoRoot $_) -Pattern 'C:\\Users\\(?!<|demo|O''Brien|YourName|user\b)[A-Za-z0-9._-]+\\|127\.0\.0\.1:7897'
    }
if ($leaks) {
    $leaks | ForEach-Object { Write-Error "Hardcoded personal path/proxy hit: $($_.Path):$($_.LineNumber): $($_.Line)" }
    exit 1
}

Write-Host "=== [4/4] All checks PASSED ===" -ForegroundColor Green