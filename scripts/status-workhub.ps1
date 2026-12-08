param(
    [string]$InstanceId = "default",
    [int]$PaperclipPort = 3100,
    [int]$PgPort = 54329,
    [int]$WorkHubPort = 3210,
    [string]$DbPath = "",
    [string]$PaperclipDataDir = ""
)

. (Join-Path $PSScriptRoot "instance-lifecycle.ps1")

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
$whMeta = Read-InstanceMetadata -Path $whMetaPath
$pcMeta = Read-InstanceMetadata -Path $pcMetaPath

$whLifecycle = if ($whMeta -and $whMeta.lifecycleState) { [string]$whMeta.lifecycleState } elseif ($wh) { "RUNNING" } else { "STOPPED" }
$pcLifecycle = if ($pcMeta -and $pcMeta.lifecycleState) { [string]$pcMeta.lifecycleState } elseif ($pc) { "RUNNING" } else { "STOPPED" }

[pscustomobject]@{
    instanceId = $InstanceId
    paperclipStatus = if ($pc) { $pc.status } else { "stopped" }
    paperclipLifecycleState = $pcLifecycle
    paperclipVersion = if ($pc) { $pc.version } else { $null }
    paperclipLaunchToken = if ($pcMeta) { $pcMeta.launchToken } else { $null }
    workhubStatus = if ($wh) { $wh.status } else { "stopped" }
    workhubLifecycleState = $whLifecycle
    workhubVersion = if ($wh) { $wh.version } else { $null }
    workhubLaunchToken = if ($whMeta) { $whMeta.launchToken } else { $null }
    managedMode = if ($wh) { $wh.managedMode } else { "disabled" }
    recordedWorkHubPid = if ($whMeta) { $whMeta.workhubPid } else { $null }
    recordedPaperclipRootPid = if ($pcMeta) { $pcMeta.rootPid } else { $null }
    usesExternalDatabaseUrl = if ($pcMeta) { [bool]$pcMeta.usesExternalDatabaseUrl } else { $false }
    paperclipFailureReason = if ($pcMeta -and ($pcLifecycle -in @("FAILED", "DEGRADED"))) { $pcMeta.failureReason } else { $null }
    workhubFailureReason = if ($whMeta -and ($whLifecycle -in @("FAILED", "DEGRADED"))) { $whMeta.failureReason } else { $null }
    remediationHint = if ($whMeta -and $whMeta.remediationHint -and ($whLifecycle -in @("FAILED", "DEGRADED"))) {
        $whMeta.remediationHint
    } elseif ($pcMeta -and $pcMeta.remediationHint -and ($pcLifecycle -in @("FAILED", "DEGRADED"))) {
        $pcMeta.remediationHint
    } else {
        $null
    }
    listeningPorts = @($ports)
} | ConvertTo-Json -Depth 5
