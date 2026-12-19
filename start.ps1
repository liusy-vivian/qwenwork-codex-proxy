# 一键启动 qwenwork-codex-proxy
#   start.bat                后台启动（默认），已登录则直接起服务
#   start.bat -Foreground    前台运行，看得到日志，Ctrl+C 结束
#   start.bat -NoLogin       没登录也不自动登录
#   start.bat -Port 8788     换端口
#   start.bat -Site intl     用国际版账号
[CmdletBinding()]
param(
  [switch]$Foreground,
  [switch]$NoLogin,
  [string]$Site,
  [int]$Port
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

function Write-Step([string]$m) { Write-Host ("==> " + $m) -ForegroundColor Cyan }
function Write-Ok([string]$m) { Write-Host ("OK  " + $m) -ForegroundColor Green }
function Write-Note([string]$m) { Write-Host ("!   " + $m) -ForegroundColor Yellow }

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host 'node not found. Install Node.js 24+ and add it to PATH.' -ForegroundColor Red
  exit 1
}

$cfg = $null
$cfgPath = Join-Path $Root 'config.json'
if (Test-Path $cfgPath) {
  try { $cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json }
  catch { Write-Note ("config.json parse failed, using defaults: " + $_.Exception.Message) }
}

$key = $env:QW_PROXY_KEY
if (-not $key) { $key = $cfg.key }
if (-not $key) { $key = 'sk-qwenwork-local' }

$portNum = $Port
if (-not $portNum) {
  if ($env:QW_PORT) { $portNum = [int]$env:QW_PORT }
  elseif ($cfg.port) { $portNum = [int]$cfg.port }
  else { $portNum = 8787 }
}

$siteName = $Site
if (-not $siteName) {
  if ($env:QW_SITE) { $siteName = $env:QW_SITE }
  elseif ($cfg.site) { $siteName = $cfg.site }
  else { $siteName = 'cn' }
}

$credFile = $env:QW_CREDENTIAL_FILE
if (-not $credFile) { $credFile = $cfg.credentialFile }
if (-not $credFile) {
  $credName = 'qwenwork-desktop.json'
  if ($siteName -eq 'intl') { $credName = 'qwenwork-global.json' }
  $credFile = Join-Path $HOME ('.dsh\' + $credName)
}

$baseUrl = 'http://127.0.0.1:' + $portNum + '/v1'
$healthUrl = 'http://127.0.0.1:' + $portNum + '/health'

function Get-Health {
  try { return Invoke-RestMethod -Uri $healthUrl -TimeoutSec 3 } catch { return $null }
}

$health = Get-Health
if ($health) {
  if ($health.logged_in) {
    Write-Ok ('already running, logged in, models=' + $health.models)
    Write-Host ('Base URL : ' + $baseUrl)
    Write-Host ('API Key  : ' + $key)
    exit 0
  }
  Write-Note ('port ' + $portNum + ' already has an instance, but it is not logged in. Run: node server.mjs login')
  exit 1
}

$conn = Get-NetTCPConnection -LocalPort $portNum -State Listen -ErrorAction SilentlyContinue
if ($conn) {
  Write-Host ('port ' + $portNum + ' is in use by another program. Try: start.bat -Port 8788') -ForegroundColor Red
  exit 1
}

if (Test-Path $credFile) {
  Write-Ok ('logged in: ' + $credFile)
}
elseif ($NoLogin) {
  Write-Note ('not logged in (missing ' + $credFile + '), skipped because of -NoLogin')
}
else {
  Write-Step 'not logged in yet, starting browser authorization'
  & node (Join-Path $Root 'server.mjs') login --site $siteName
  if ($LASTEXITCODE -ne 0) {
    Write-Host 'login failed' -ForegroundColor Red
    exit 1
  }
}

$env:QW_PROXY_KEY = $key
$env:QW_PORT = [string]$portNum
$env:QW_SITE = $siteName

if ($Foreground) {
  Write-Step 'starting in foreground (Ctrl+C to stop)'
  & node (Join-Path $Root 'server.mjs')
  exit $LASTEXITCODE
}

$logDir = Join-Path $Root 'logs'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir | Out-Null }
$outLog = Join-Path $logDir 'proxy.out.log'
$errLog = Join-Path $logDir 'proxy.err.log'

$proc = Start-Process -FilePath 'node' -ArgumentList @((Join-Path $Root 'server.mjs')) -WorkingDirectory $Root -WindowStyle Hidden -PassThru -RedirectStandardOutput $outLog -RedirectStandardError $errLog
[System.IO.File]::WriteAllText((Join-Path $Root '.proxy.pid'), [string]$proc.Id)

$up = $false
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Milliseconds 500
  $h = Get-Health
  if ($h) { $up = $true; $health = $h; break }
}

if (-not $up) {
  Write-Host 'failed to start, recent log:' -ForegroundColor Red
  if (Test-Path $errLog) { Get-Content $errLog -Tail 30 }
  exit 1
}

Write-Ok ('proxy started, PID ' + $proc.Id)
Write-Host ''
Write-Host ('  Base URL : ' + $baseUrl)
Write-Host ('  API Key  : ' + $key)
Write-Host ('  Site     : ' + $siteName)
Write-Host ('  LoggedIn : ' + $health.logged_in + '   Models: ' + $health.models)
Write-Host ('  Log file : ' + $errLog)
Write-Host ''
Write-Host 'cc-switch: add a Codex provider with the Base URL and API Key above, format = OpenAI Responses.'
Write-Host 'stop: stop.bat     foreground: start.bat -Foreground'