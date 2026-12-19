# 停止后台启动的 qwenwork-codex-proxy
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$pidFile = Join-Path $Root '.proxy.pid'

if (-not (Test-Path $pidFile)) {
  Write-Host 'no .proxy.pid found: proxy was not started in background mode, or it already stopped.' -ForegroundColor Yellow
  exit 0
}

$id = (Get-Content $pidFile -Raw).Trim()
$proc = Get-Process -Id $id -ErrorAction SilentlyContinue
if ($proc) {
  Stop-Process -Id $id -Force
  Write-Host ('proxy stopped, PID ' + $id) -ForegroundColor Green
}
else {
  Write-Host ('process ' + $id + ' is already gone') -ForegroundColor Yellow
}
Remove-Item $pidFile -Force -ErrorAction SilentlyContinue