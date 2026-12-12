# TG installer for Windows
#
#   irm https://raw.githubusercontent.com/felipewenderwq/tg/main/install.ps1 | iex
#
# Optional environment variables:
#   TG_REPO    GitHub "owner/repo" to install from (default below)
#   TG_BRANCH  branch or tag (default: main)
#   TG_SOURCE  anything `npm install -g` accepts (a local folder, a tarball URL...)
#
# Uninstall:  npm uninstall -g tg-terminal

& {
    $ErrorActionPreference = 'Stop'
    $DefaultRepo = 'felipewenderwq/tg'

    $repo   = if ($env:TG_REPO)   { $env:TG_REPO }   else { $DefaultRepo }
    $branch = if ($env:TG_BRANCH) { $env:TG_BRANCH } else { 'main' }
    $source = if ($env:TG_SOURCE) { $env:TG_SOURCE } else { "https://github.com/$repo/archive/refs/heads/$branch.tar.gz" }

    function Say($text, $color = 'Gray') { Write-Host $text -ForegroundColor $color }
    function Step($text) { Write-Host '  > ' -ForegroundColor DarkYellow -NoNewline; Write-Host $text }
    function Refresh-Path {
        $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
        $user = [Environment]::GetEnvironmentVariable('Path', 'User')
        $env:Path = "$machine;$user"
    }
    function Get-NodeMajor {
        $node = Get-Command node.exe -ErrorAction SilentlyContinue
        if (-not $node) { return 0 }
        try { return [int](((& node.exe -v) -replace '^v', '').Split('.')[0]) } catch { return 0 }
    }

    Say ''
    Say '  tg' 'DarkYellow'
    Say '  terminal manager for AI coding agents' 'DarkGray'
    Say ''

    if ($env:OS -ne 'Windows_NT') { throw 'TG runs on Windows only.' }
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }

    # ---- Node.js 20+
    $major = Get-NodeMajor
    if ($major -ge 20) {
        Step "Node.js $(& node.exe -v) found"
    } else {
        if ($major -gt 0) { Step "Node.js $(& node.exe -v) is too old (20+ needed)" } else { Step 'Node.js not found' }
        if (-not (Get-Command winget.exe -ErrorAction SilentlyContinue)) {
            throw 'Please install Node.js 20 or newer from https://nodejs.org and run this installer again.'
        }
        Step 'Installing Node.js LTS with winget (you may see a permission prompt)...'
        & winget.exe install --id OpenJS.NodeJS.LTS -e --silent --accept-source-agreements --accept-package-agreements | Out-Host
        Refresh-Path
        if ((Get-NodeMajor) -lt 20) {
            throw 'Node.js was installed but is not visible yet. Open a new terminal and run the installer again.'
        }
        Step "Node.js $(& node.exe -v) installed"
    }

    # ---- TG
    Step "Installing TG from $source"
    # npm.cmd (not npm.ps1) so a restrictive execution policy can't get in the way
    & npm.cmd install -g $source --no-fund --no-audit --loglevel=error | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "npm install failed (exit code $LASTEXITCODE)." }

    $prefix = (& npm.cmd prefix -g).Trim()
    # PowerShell would pick tg.ps1, which is blocked when scripts are disabled; tg.cmd always works
    Remove-Item -LiteralPath (Join-Path $prefix 'tg.ps1') -Force -ErrorAction SilentlyContinue
    if (($env:Path -split ';') -notcontains $prefix) { $env:Path = "$env:Path;$prefix" }

    $version = (& (Join-Path $prefix 'tg.cmd') --version).Trim()
    Say ''
    Say "  TG $version installed." 'Green'
    Say ''
    Write-Host '  Run ' -NoNewline
    Write-Host 'tg' -ForegroundColor White -NoNewline
    Write-Host ' in any folder, then start claude, codex, gemini...'
    Say '  Press F1 inside TG for shortcuts.' 'DarkGray'
    if (-not (Get-Command wt.exe -ErrorAction SilentlyContinue)) {
        Say '  Tip: TG looks best in Windows Terminal (winget install Microsoft.WindowsTerminal).' 'DarkGray'
    }
    Say ''
}
