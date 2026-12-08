param(
    [string]$WorkHubUrl = "http://127.0.0.1:3210",
    [string]$PaperclipUrl = "http://127.0.0.1:3100",
    [int]$PgPort = 54329,
    [string]$TargetDb = "",
    [string]$DatabaseUrl = "",
    [string]$Username = $env:WORKHUB_OWNER_USERNAME,
    [string]$PasswordFile = $env:WORKHUB_OWNER_PASSWORD_FILE,
    [string]$OutDir
)

$ErrorActionPreference = "Stop"
$baseDir = Split-Path -Parent $PSScriptRoot
if (-not $DatabaseUrl -and $TargetDb) {
    $DatabaseUrl = "postgres://paperclip:paperclip@127.0.0.1:$PgPort/$TargetDb"
}
if (-not $OutDir) {
    $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    $OutDir = Join-Path $baseDir "backups\backup-$stamp"
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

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

$password = if ($PasswordFile) { (Get-Content -LiteralPath $PasswordFile -Raw -Encoding UTF8).Trim() } else { $env:WORKHUB_OWNER_PASSWORD }
if (-not ($Username -and $password)) {
    throw "Set WORKHUB_OWNER_USERNAME and WORKHUB_OWNER_PASSWORD (or pass -Username and -PasswordFile)."
}

# 0. Verify Paperclip is reachable BEFORE starting paired backup (fail-closed)
$pcHealth = Invoke-RestMethod -UseBasicParsing -Method Get -Uri "$PaperclipUrl/api/health" -TimeoutSec 5
if (-not $pcHealth -or $pcHealth.status -ne "ok") {
    throw "Paperclip authoritative health check failed at $PaperclipUrl/api/health. Refusing formal paired backup."
}
$paperclipVersion = $pcHealth.version

try {
    # 1. Authenticate Owner via short-lived Bearer token (UTF-8 safe in PS 5.1 & PS 7)
    $loginJson = @{ username = $Username; password = $password } | ConvertTo-Json -Compress
    $loginBytes = [System.Text.Encoding]::UTF8.GetBytes($loginJson)
    $loginRes = Invoke-RestMethod -Method Post -Uri "$WorkHubUrl/v1/owner/login" -ContentType "application/json; charset=utf-8" -Body $loginBytes
    $headers = @{ Authorization = "Bearer $($loginRes.sessionToken)" }
} catch {
    throw "Failed to authenticate Owner against $WorkHubUrl/v1/owner/login: $($_.Exception.Message)"
}

try {
    # 2. Export Authoritatively-Verified WorkHub JSON Bundle (preserve exact UTF-8 bytes)
    $bundlePath = Join-Path $OutDir "workhub-bundle.json"
    Invoke-WebRequest -UseBasicParsing -Method Get -Uri "$WorkHubUrl/v1/traces/export" -Headers $headers -OutFile $bundlePath
    $bundle = Get-Content -Raw -Encoding UTF8 -LiteralPath $bundlePath | ConvertFrom-Json
    if (-not $bundle -or $bundle.manifest.restorable -ne $true -or $bundle.manifest.exportScope -ne "full_backup" -or $bundle.manifest.authoritativeVerification.verified -ne $true) {
        throw "WorkHub export is not an authoritatively verified full backup. Refusing to mark paired backup as complete."
    }

    # 3. Create WorkHub SQLite Hot Backup (VACUUM INTO)
    $sqlitePath = Join-Path $OutDir "workhub-snapshot.sqlite"
    $bkJson = @{ backupPath = $sqlitePath } | ConvertTo-Json -Compress
    $bkBytes = [System.Text.Encoding]::UTF8.GetBytes($bkJson)
    Invoke-RestMethod -Method Post -Uri "$WorkHubUrl/v1/admin/backup" -Headers $headers -ContentType "application/json; charset=utf-8" -Body $bkBytes | Out-Null

    # 4. Backup Paperclip PostgreSQL
    $pgPath = Join-Path $OutDir "paperclip-db.sql.gz"
    $pgArgs = @((Join-Path $PSScriptRoot "backup-paperclip-pg.mjs"), "--backup", $pgPath)
    if ($DatabaseUrl) {
        $pgArgs += @("--pg-url", $DatabaseUrl)
    } else {
        $pgArgs += @("--pg-port", "$PgPort")
    }
    & node @pgArgs | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Paperclip PG backup failed"
    }

    # 5. Cross-Store Paired Backup Verification against actual PG dump & SQLite snapshot before writing success manifest
    $verifyArgs = @(
        (Join-Path $PSScriptRoot "backup-paperclip-pg.mjs"),
        "--verify-paired-backup", $pgPath,
        "--bundle", $bundlePath,
        "--sqlite", $sqlitePath
    )
    if ($DatabaseUrl) {
        $verifyArgs += @("--pg-url", $DatabaseUrl)
    } else {
        $verifyArgs += @("--pg-port", "$PgPort")
    }
    $verifyRaw = & node @verifyArgs
    if ($LASTEXITCODE -ne 0) {
        $manifestPath = Join-Path $OutDir "backup-manifest.sha256.json"
        if (Test-Path -LiteralPath $manifestPath) { Remove-Item -LiteralPath $manifestPath -Force -ErrorAction SilentlyContinue }
        throw "Paired backup cross-store consistency check failed (dump vs WorkHub bundle/SQLite). Backup is incomplete and NOT restorable: $($verifyRaw -join ' ')"
    }
    $pairVerify = $verifyRaw | ConvertFrom-Json

    # 6. Write Paired Manifest ONLY after verification passes (v0.1-rc3 verified paired snapshot)
    $manifestPath = Join-Path $OutDir "backup-manifest.sha256.json"
    $manifest = [pscustomobject]@{
        manifestVersion = "v0.1-rc3"
        createdAt = (Get-Date).ToUniversalTime().ToString("o")
        outDir = $OutDir
        consistencyMode = "verified_paired_snapshot"
        workhubBundleFormat = $bundle.format
        workhubBundleVersion = $bundle.manifest.bundleVersion
        bundleEvents = $bundle.manifest.eventCount
        bundleTraceSha256 = $bundle.manifest.traceJsonlSha256
        paperclipBaseline = "v2026.1202.0"
        paperclipVersion = $paperclipVersion
        pairedVerification = [pscustomobject]@{
            ok = $pairVerify.ok
            verifiedTasksCount = $pairVerify.verifiedTasksCount
            totalBundleTasks = $pairVerify.totalBundleTasks
            heartbeatRunsForBundleCompanies = $pairVerify.heartbeatRunsForBundleCompanies
            sqliteChecked = $pairVerify.sqliteChecked
        }
        files = @(
            foreach ($f in @($bundlePath, $sqlitePath, $pgPath)) {
                [pscustomobject]@{
                    name = (Split-Path -Leaf $f)
                    bytes = (Get-Item -LiteralPath $f).Length
                    sha256 = (Get-Sha256Hex $f)
                }
            }
        )
    }
    $manifestJson = $manifest | ConvertTo-Json -Depth 6
    [System.IO.File]::WriteAllText($manifestPath, $manifestJson, [System.Text.UTF8Encoding]::new($false))
    $manifestJson
} finally {
    try { Invoke-RestMethod -Method Post -Uri "$WorkHubUrl/v1/owner/logout" -Headers $headers | Out-Null } catch {}
}
