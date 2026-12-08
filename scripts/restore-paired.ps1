param(
    [Parameter(Mandatory = $true)][string]$BackupDir,
    [Parameter(Mandatory = $true)][string]$TargetDb,
    [Parameter(Mandatory = $true)][string]$TargetDataDir,
    [string]$InstanceId = "",
    [int]$PaperclipPort = 3112,
    [int]$WorkHubPort = 3232,
    [int]$PgPort = 54329,
    [string]$PgUrl = "",
    [string]$Username = "owner",
    [string]$PasswordFile = $env:WORKHUB_OWNER_PASSWORD_FILE,
    [int]$PaperclipTimeoutSeconds = 120,
    [switch]$SkipStart
)

$ErrorActionPreference = "Stop"
$baseDir = Split-Path -Parent $PSScriptRoot
if (-not $InstanceId) { $InstanceId = "dr-$TargetDb" }

function Get-Sha256Hex([string]$FilePath) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $fs = [System.IO.File]::OpenRead($FilePath)
        try {
            $hashBytes = $sha.ComputeHash($fs)
            return ([System.BitConverter]::ToString($hashBytes)).Replace("-", "").ToLowerInvariant()
        } finally {
            $fs.Dispose()
        }
    } finally {
        $sha.Dispose()
    }
}

function Sanitize-PgUrl([string]$Url) {
    $u = [UriBuilder]::new($Url)
    if ($u.Password) { $u.Password = "***" }
    return $u.Uri.AbsoluteUri
}

# 1. Verify Backup Directory, Manifest & Checksums (RC-01 Steps 1-2)
if (-not (Test-Path -LiteralPath $BackupDir)) {
    throw "Backup directory not found: $BackupDir"
}
$resolvedBackupDir = (Resolve-Path -LiteralPath $BackupDir).Path
$manifestPath = Join-Path $resolvedBackupDir "backup-manifest.sha256.json"
$bundlePath = Join-Path $resolvedBackupDir "workhub-bundle.json"
$sqliteSnapPath = Join-Path $resolvedBackupDir "workhub-snapshot.sqlite"
$pgDumpPath = Join-Path $resolvedBackupDir "paperclip-db.sql.gz"

foreach ($reqFile in @($manifestPath, $bundlePath, $pgDumpPath)) {
    if (-not (Test-Path -LiteralPath $reqFile)) {
        throw "Required paired backup file missing: $reqFile"
    }
}

$manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath $manifestPath | ConvertFrom-Json
if ($manifest.manifestVersion -and ($manifest.manifestVersion -notin @("v0.1-rc2", "v0.1-rc3"))) {
    throw "Unsupported paired backup manifestVersion: $($manifest.manifestVersion)"
}
foreach ($entry in $manifest.files) {
    $fPath = Join-Path $resolvedBackupDir $entry.name
    if (-not (Test-Path -LiteralPath $fPath)) {
        throw "Manifest file missing: $fPath"
    }
    $actualLen = (Get-Item -LiteralPath $fPath).Length
    $actualSha = Get-Sha256Hex $fPath
    if ($actualLen -ne [int64]$entry.bytes -or $actualSha -ne $entry.sha256.ToLowerInvariant()) {
        throw "Paired backup checksum/size mismatch for $($entry.name): expected $($entry.sha256) ($($entry.bytes)B), got $actualSha (${actualLen}B). Aborting cleanly with zero writes."
    }
}

$bundleObj = Get-Content -Raw -Encoding UTF8 -LiteralPath $bundlePath | ConvertFrom-Json
if ($bundleObj.format -notin @("aiworkhub.trace-bundle.v0.2.1-v0.1", "aiworkhub.trace-bundle.v0.2.1-r1")) {
    throw "Unsupported WorkHub bundle format: $($bundleObj.format)"
}
if ($bundleObj.manifest.restorable -eq $false -or ($bundleObj.manifest.exportScope -and $bundleObj.manifest.exportScope -ne "full_backup")) {
    throw "Bundle exportScope '$($bundleObj.manifest.exportScope)' is read-only / unverified and cannot be used for paired restore."
}

# 2. Validate Safe Empty Target Directory & Port Availability (Never overwrite existing production/user state)
if (Test-Path -LiteralPath $TargetDataDir) {
    $existingItems = @(Get-ChildItem -LiteralPath $TargetDataDir -Force -ErrorAction SilentlyContinue)
    if ($existingItems.Count -gt 0) {
        throw "Target data directory '$TargetDataDir' already exists and is not empty. Choose an empty directory to protect existing data."
    }
}
if (-not $SkipStart) {
    $busy = @(Get-NetTCPConnection -LocalPort $PaperclipPort, $WorkHubPort -State Listen -ErrorAction SilentlyContinue)
    if ($busy.Count -gt 0) {
        throw "Target ports ($PaperclipPort / $WorkHubPort) are already in use. Choose free ports for recovery instance."
    }
}

$password = if ($PasswordFile) { (Get-Content -LiteralPath $PasswordFile -Raw -Encoding UTF8).Trim() } else { $env:WORKHUB_OWNER_PASSWORD }
if (-not $SkipStart -and -not ($Username -and $password)) {
    throw "Set WORKHUB_OWNER_PASSWORD or pass -PasswordFile when starting restored instance."
}

# 3. Restore Persistent Paperclip PostgreSQL Database (RC-01 Step 3)
$pgArgs = @((Join-Path $PSScriptRoot "backup-paperclip-pg.mjs"), "--restore-persistent", $pgDumpPath, "--target-db", $TargetDb)
if ($PgUrl) {
    $pgArgs += @("--pg-url", $PgUrl)
} else {
    $pgArgs += @("--pg-port", "$PgPort")
}
$pgRestoreRaw = & node @pgArgs
if ($LASTEXITCODE -ne 0) {
    throw "Persistent Paperclip PostgreSQL restore failed. Existing databases were left untouched."
}
$pgRestore = $pgRestoreRaw | ConvertFrom-Json

# 4. Verify Company/Project/Issue Associations & Zero Heartbeats in Restored PG (RC-01 Step 6a)
$assocArgs = @((Join-Path $PSScriptRoot "backup-paperclip-pg.mjs"), "--verify-association", "--target-db", $TargetDb, "--bundle", $bundlePath)
if ($PgUrl) {
    $assocArgs += @("--pg-url", $PgUrl)
} else {
    $assocArgs += @("--pg-port", "$PgPort")
}
$assocRaw = & node @assocArgs
if ($LASTEXITCODE -ne 0) {
    throw "Association verification between WorkHub bundle and restored PostgreSQL '$TargetDb' failed. Safe rollback: drop database '$TargetDb' and retry with matching paired generation."
}
$assoc = $assocRaw | ConvertFrom-Json

$targetDbUrl = $pgRestore.targetDatabaseUrl

if ($SkipStart) {
    [pscustomobject]@{
        ok = $true
        mode = "pg_restored_and_verified_only"
        backupDir = $resolvedBackupDir
        targetDb = $TargetDb
        targetDataDir = $TargetDataDir
        restoredCounts = $pgRestore.restoredCounts
        association = $assoc
        nextSteps = "Initialize Owner, start WorkHub+Paperclip with -DatabaseUrl pointing to $TargetDb, and run scripts/restore-workhub.ps1 on workhub-bundle.json."
    } | ConvertTo-Json -Depth 6
    return
}

# 5. Initialize Owner & Start Isolated Restored Paperclip + WorkHub Pointing to Restored PG (RC-01 Step 4)
New-Item -ItemType Directory -Force -Path $TargetDataDir | Out-Null
$whDbPath = Join-Path $TargetDataDir "workhub.sqlite"
$pcHomeDir = Join-Path $TargetDataDir "paperclip-home"
$tempPwFile = $null
$startAttempted = $false

try {
    if ($PasswordFile) {
        & node (Join-Path $PSScriptRoot "init-owner.mjs") --username $Username --password-file $PasswordFile --db $whDbPath | Out-Null
    } else {
        $tempPwFile = Join-Path ([System.IO.Path]::GetTempPath()) ("wh-dr-pw-" + [guid]::NewGuid().ToString("N").Substring(0, 8) + ".tmp")
        [System.IO.File]::WriteAllText($tempPwFile, $password, [System.Text.UTF8Encoding]::new($false))
        & node (Join-Path $PSScriptRoot "init-owner.mjs") --username $Username --password-file $tempPwFile --db $whDbPath | Out-Null
    }
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to initialize Owner account in $whDbPath"
    }

    $startAttempted = $true
    $startOut = & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "start-workhub.ps1") `
        -InstanceId $InstanceId `
        -PaperclipPort $PaperclipPort `
        -WorkHubPort $WorkHubPort `
        -PgPort $PgPort `
        -DatabaseUrl $targetDbUrl `
        -DbPath $whDbPath `
        -PaperclipDataDir $pcHomeDir `
        -PaperclipTimeoutSeconds $PaperclipTimeoutSeconds
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to start restored WorkHub / Paperclip instance ($InstanceId): $($startOut -join '; ')"
    }

    # 6. Restore WorkHub Extension Data via Official restore-workhub.ps1 (RC-01 Step 5)
    $pwParam = if ($PasswordFile) { $PasswordFile } else { $tempPwFile }
    $whUrl = "http://127.0.0.1:$WorkHubPort"
    $restoreOut = & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "restore-workhub.ps1") `
        -BundlePath $bundlePath `
        -WorkHubUrl $whUrl `
        -Username $Username `
        -PasswordFile $pwParam
    if ($LASTEXITCODE -ne 0) {
        throw "WorkHub bundle restore failed: $restoreOut"
    }

    # 7. Verify Live Restored Workbench & needs_reauthorization Sessions (RC-01 Step 6b-7)
    $loginBytes = [System.Text.Encoding]::UTF8.GetBytes((@{ username = $Username; password = $password } | ConvertTo-Json -Compress))
    $loginRes = Invoke-RestMethod -Method Post -Uri "$whUrl/v1/owner/login" -ContentType "application/json; charset=utf-8" -Body $loginBytes
    $headers = @{ Authorization = "Bearer $($loginRes.sessionToken)" }
    try {
        $wb = Invoke-RestMethod -Method Get -Uri "$whUrl/v1/workbench" -Headers $headers
        $ag = Invoke-RestMethod -Method Get -Uri "$whUrl/v1/agents" -Headers $headers
        $needsReauth = @($ag.agents | Where-Object { $_.authState -eq "needs_reauthorization" } | ForEach-Object { $_.sessionId })

        [pscustomobject]@{
            ok = $true
            instanceId = $InstanceId
            backupDir = $resolvedBackupDir
            targetDb = $TargetDb
            targetDatabaseUrl = (Sanitize-PgUrl $targetDbUrl)
            targetDataDir = $TargetDataDir
            workhubUrl = $whUrl
            paperclipUrl = "http://127.0.0.1:$PaperclipPort"
            restoredCounts = $pgRestore.restoredCounts
            association = [pscustomobject]@{
                verifiedTasksCount = $assoc.verifiedTasksCount
                totalBundleTasks = $assoc.totalBundleTasks
                heartbeatRunsForBundleCompanies = $assoc.heartbeatRunsForBundleCompanies
            }
            liveWorkbenchTasksCount = @($wb.tasks).Count
            liveSessionsCount = @($ag.agents).Count
            needsReauthorizationSessions = $needsReauth
            nextSteps = "Sign in to $whUrl, reauthorize sessions in Agents & Tools (or POST /v1/sessions/:id/reauthorize), then continue external reporting and run scripts/backup-all.ps1."
            stopCommand = "powershell -ExecutionPolicy Bypass -File scripts/stop-workhub.ps1 -InstanceId $InstanceId -PaperclipPort $PaperclipPort -WorkHubPort $WorkHubPort -PgPort $PgPort -PaperclipDataDir `"$pcHomeDir`""
        } | ConvertTo-Json -Depth 6
    } finally {
        try { Invoke-RestMethod -Method Post -Uri "$whUrl/v1/owner/logout" -Headers $headers | Out-Null } catch {}
    }
} catch {
    $cleanupNote = "No services launched."
    if ($startAttempted) {
        try {
            & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "stop-workhub.ps1") `
                -InstanceId $InstanceId -PaperclipPort $PaperclipPort -WorkHubPort $WorkHubPort -PgPort $PgPort -DbPath $whDbPath -PaperclipDataDir $pcHomeDir | Out-Null
            $stopCode = $LASTEXITCODE
            $leftPorts = @(Get-NetTCPConnection -LocalPort $PaperclipPort, $WorkHubPort -State Listen -ErrorAction SilentlyContinue)
            if ($stopCode -eq 0 -and $leftPorts.Count -eq 0) {
                $cleanupNote = "All spawned processes cleaned up and ports ($PaperclipPort, $WorkHubPort) verified free."
            } else {
                $cleanupNote = "Cleanup incomplete (stopExit=$stopCode, listeningPorts=$($leftPorts.Count)). Inspect $TargetDataDir metadata before manual removal."
            }
        } catch {
            $cleanupNote = "Cleanup check threw error: $($_.Exception.Message)"
        }
    }
    throw "Paired disaster recovery aborted safely: $($_.Exception.Message). $cleanupNote Original database was untouched; inspect/drop '$TargetDb' and remove '$TargetDataDir' only after verifying cleanup."
} finally {
    if ($tempPwFile -and (Test-Path -LiteralPath $tempPwFile)) {
        Remove-Item -LiteralPath $tempPwFile -Force -ErrorAction SilentlyContinue
    }
}
