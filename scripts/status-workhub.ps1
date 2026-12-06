param(
    [int]$PaperclipPort = 3100,
    [int]$WorkHubPort = 3210
)

$pc = $null
$wh = $null
try { $pc = Invoke-RestMethod -Uri "http://127.0.0.1:$PaperclipPort/api/health" -TimeoutSec 2 } catch {}
try { $wh = Invoke-RestMethod -Uri "http://127.0.0.1:$WorkHubPort/v1/health" -TimeoutSec 2 } catch {}

$ports = Get-NetTCPConnection -LocalPort $WorkHubPort, $PaperclipPort, 54329 -State Listen -ErrorAction SilentlyContinue |
    Select-Object LocalAddress, LocalPort, OwningProcess

[pscustomobject]@{
    paperclipStatus = if ($pc) { $pc.status } else { "stopped" }
    paperclipVersion = if ($pc) { $pc.version } else { $null }
    workhubStatus = if ($wh) { $wh.status } else { "stopped" }
    workhubVersion = if ($wh) { $wh.version } else { $null }
    managedMode = if ($wh) { $wh.managedMode } else { "disabled" }
    listeningPorts = @($ports)
} | ConvertTo-Json -Depth 4
