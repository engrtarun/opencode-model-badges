# model-badges one-line installer (Windows PowerShell 5.1+ / PowerShell 7+)
# Usage:
#   irm https://raw.githubusercontent.com/engrtarun/opencode-model-badges/main/install.ps1 | iex
# Override with MODEL_BADGES_REPO / MODEL_BADGES_DIR environment variables.
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$Repo = if ($env:MODEL_BADGES_REPO) { $env:MODEL_BADGES_REPO } else { "https://raw.githubusercontent.com/engrtarun/opencode-model-badges/main" }
$Repo = $Repo.TrimEnd("/")
$Dir = if ($env:MODEL_BADGES_DIR) { $env:MODEL_BADGES_DIR } else { Join-Path $env:USERPROFILE ".config\opencode\plugins\model-badges" }
$Files = @("index.ts", "lib.ts", "autobg.ts", "config.ts", "tui.tsx", "tui-runtime.ts", "package.json")
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
foreach ($File in $Files) {
  $Target = Join-Path $Dir $File
  Invoke-WebRequest -UseBasicParsing -Uri "$Repo/$File" -OutFile $Target
  Write-Host "  $File"
}
Write-Host ""
Write-Host "Installed model-badges to $Dir"
Write-Host "Reload OpenCode: restart it, or touch opencode.jsonc:"
Write-Host '  (Get-Item "$env:USERPROFILE\.config\opencode\opencode.jsonc").LastWriteTime = Get-Date'
Write-Host "Fallback engine (optional): copy fallback.ts to $env:USERPROFILE\.config\opencode\plugins\ and see README."
Write-Host "TUI companion is included (tui.tsx + tui-runtime.ts) and loads automatically with the server part."
Write-Host "Config + hot reload (optional): $env:USERPROFILE\.config\opencode\model-badges.json (see README)."
