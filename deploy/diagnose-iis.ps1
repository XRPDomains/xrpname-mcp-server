<#
.SYNOPSIS
  Read-only check of why https://xrpdomains.xyz/mcp is not reaching the
  Node MCP server. Changes nothing. Run in an elevated PowerShell on the server.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\diagnose-iis.ps1
  powershell -ExecutionPolicy Bypass -File .\diagnose-iis.ps1 -SiteName "xrpdomains.xyz"
#>
param(
  [string]$Domain = 'xrpdomains.xyz',
  [string]$SiteName = ''
)
Import-Module WebAdministration -ErrorAction Stop
function H($t) { Write-Host "`n=== $t ===" -ForegroundColor Cyan }

H 'IIS modules (need RewriteModule + ApplicationRequestRouting)'
Get-WebGlobalModule | Where-Object { $_.Name -match 'Rewrite|ApplicationRequestRouting' } |
  Format-Table Name, Image -AutoSize

H 'ARR Server Proxy (must be True)'
Get-WebConfigurationProperty -PSPath 'MACHINE/WEBROOT/APPHOST' -Filter 'system.webServer/proxy' -Name enabled |
  Select-Object -ExpandProperty Value

H 'Site + bindings'
$site = if ($SiteName) { Get-Website -Name $SiteName } else {
  Get-Website | Where-Object { $_.Bindings.Collection.bindingInformation -match [regex]::Escape($Domain) } | Select-Object -First 1
}
if (-not $site) { Write-Host "No site bound to $Domain — pass -SiteName" -ForegroundColor Red; return }
$site | Format-List Name, State, PhysicalPath
$site.Bindings.Collection | Format-Table protocol, bindingInformation -AutoSize

H 'MCP rule in the site web.config'
$root = [Environment]::ExpandEnvironmentVariables($site.PhysicalPath)
$wc = Join-Path $root 'web.config'
if (Test-Path $wc) {
  $hit = Select-String -Path $wc -Pattern 'MCP-ReverseProxy' -Context 0,3
  if ($hit) { $hit } else { Write-Host "MCP-ReverseProxy NOT found in $wc" -ForegroundColor Red }
} else { Write-Host "web.config not found at $wc" -ForegroundColor Red }
Get-WebConfiguration -PSPath "IIS:\Sites\$($site.Name)" -Filter 'system.webServer/rewrite/rules/rule' |
  Select-Object name, stopProcessing, @{n='match';e={$_.match.url}}, @{n='action';e={$_.action.url}} |
  Format-Table -AutoSize

H 'Node on port 3000'
Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue |
  Format-Table LocalAddress, LocalPort, OwningProcess -AutoSize
foreach ($u in 'http://127.0.0.1:3000/mcp/health', 'http://[::1]:3000/mcp/health') {
  try { $r = Invoke-WebRequest $u -UseBasicParsing -TimeoutSec 5; "$u -> $($r.StatusCode)" }
  catch { "$u -> FAIL: $($_.Exception.Message)" }
}

H 'Through IIS locally (bypasses Cloudflare)'
& curl.exe -s -k -o NUL -w "https://$Domain/mcp/health via 127.0.0.1 -> HTTP %{http_code}`n" `
  --resolve "${Domain}:443:127.0.0.1" "https://$Domain/mcp/health"

H 'Latest IIS log lines for /mcp (status substatus win32)'
$logDir = Join-Path ([Environment]::ExpandEnvironmentVariables($site.logFile.directory)) "W3SVC$($site.Id)"
$log = Get-ChildItem $logDir -Filter *.log -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($log) { Select-String -Path $log.FullName -Pattern ' /mcp' | Select-Object -Last 8 | ForEach-Object { $_.Line } }
else { Write-Host "No log found in $logDir" }
