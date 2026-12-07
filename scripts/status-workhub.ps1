param(
    [string]$InstanceId = "default",
    [int]$PaperclipPort = 3100,
    [int]$PgPort = 54329,
    [int]$WorkHubPort = 3210,
    [string]$DbPath = "",
    [string]$PaperclipDataDir = ""
)

$baseDir = Split-Path -Parent $PSScriptRoot
if (-not $DbPath) { $DbPath = Join-Path $baseDir "data\workhub.sqlite" }
if (-not $PaperclipDataDir) { $PaperclipDataDir = Join-Path $baseDir "data\paperclip-home" }

$pc = $null
$wh = $null
try { $pc = Invoke-RestMethod -Uri "http://127.0.0.1:$PaperclipPort/api/health" -TimeoutSec 2 } catch {}
try { $wh = Invoke-RestMethod -Uri "http://127.0.0.1:$WorkHubPort/v1/health" -TimeoutSec 2 } catch {}

$ports = @(Get-NetTCPConnection -LocalPort $WorkHubPort, $PaperclipPort, $PgPort -State Listen -ErrorAction SilentlyContinue |
    Select-Object LocalAddress, LocalPort, OwningProcess)

$whMetaPath = Join-Path (Split-Path -Parent $DbPath) "workhub-instance-$InstanceId.json"
$pcMetaPath = Join-Path $PaperclipDataDir "paperclip-instance.json"
$whMeta = if (Test-Path -LiteralPath $whMetaPath) { try { Get-Content -Raw -Encoding UTF8 -LiteralPath $whMetaPath | ConvertFrom-Json } catch { $null } } else { $null }
$pcMeta = if (Test-Path -LiteralPath $pcMetaPath) { try { Get-Content -Raw -Encoding UTF8 -LiteralPath $pcMetaPath | ConvertFrom-Json } catch { $null } } else { $null }

[pscustomobject]@{
    instanceId = $InstanceId
    paperclipStatus = if ($pc) { $pc.status } else { "stopped" }
    paperclipVersion = if ($pc) { $pc.version } else { $null }
    workhubStatus = if ($wh) { $wh.status } else { "stopped" }
    workhubVersion = if ($wh) { $wh.version } else { $null }
    managedMode = if ($wh) { $wh.managedMode } else { "disabled" }
    recordedWorkHubPid = if ($whMeta) { $whMeta.workhubPid } else { $null }
    recordedPaperclipRootPid = if ($pcMeta) { $pcMeta.rootPid } else { $null }
    usesExternalDatabaseUrl = if ($pcMeta) { $pcMeta.usesExternalDatabaseUrl } else { $false }
    listeningPorts = @($ports)
} | ConvertTo-Json -Depth 4
