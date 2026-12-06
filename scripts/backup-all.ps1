param(
    [string]$WorkHubUrl = "http://127.0.0.1:3210",
    [string]$Username = $env:WORKHUB_OWNER_USERNAME,
    [string]$PasswordFile = $env:WORKHUB_OWNER_PASSWORD_FILE,
    [string]$OutDir
)

$ErrorActionPreference = "Stop"
$baseDir = Split-Path -Parent $PSScriptRoot
if (-not $OutDir) {
    $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    $OutDir = Join-Path $baseDir "backups\backup-$stamp"
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$password = if ($PasswordFile) { (Get-Content $PasswordFile -Raw).Trim() } else { $env:WORKHUB_OWNER_PASSWORD }
if (-not ($Username -and $password)) {
    throw "Set WORKHUB_OWNER_USERNAME and WORKHUB_OWNER_PASSWORD (or pass -Username and -PasswordFile)."
}

# 1. Authenticate Owner via short-lived Bearer token
$loginBody = @{ username = $Username; password = $password } | ConvertTo-Json -Compress
$loginRes = Invoke-RestMethod -Method Post -Uri "$WorkHubUrl/v1/owner/login" -ContentType "application/json" -Body $loginBody
$headers = @{ Authorization = "Bearer $($loginRes.sessionToken)" }

try {
    # 2. Export WorkHub JSON Bundle (preserve exact JSON bytes without ConvertTo-Json escaping drift)
    $bundlePath = Join-Path $OutDir "workhub-bundle.json"
    $rawBundleResp = Invoke-WebRequest -UseBasicParsing -Method Get -Uri "$WorkHubUrl/v1/traces/export" -Headers $headers
    [System.IO.File]::WriteAllText($bundlePath, $rawBundleResp.Content, [System.Text.UTF8Encoding]::new($false))
    $bundle = $rawBundleResp.Content | ConvertFrom-Json

    # 3. Create WorkHub SQLite Hot Backup (VACUUM INTO)
    $sqlitePath = Join-Path $OutDir "workhub-snapshot.sqlite"
    $bkBody = @{ backupPath = $sqlitePath } | ConvertTo-Json -Compress
    Invoke-RestMethod -Method Post -Uri "$WorkHubUrl/v1/admin/backup" -Headers $headers -ContentType "application/json" -Body $bkBody | Out-Null

    # 4. Backup Paperclip PostgreSQL
    $pgPath = Join-Path $OutDir "paperclip-db.sql.gz"
    & node (Join-Path $PSScriptRoot "backup-paperclip-pg.mjs") --backup $pgPath | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Paperclip PG backup failed"
    }

    # 5. Write Paired Manifest
    $manifestPath = Join-Path $OutDir "backup-manifest.sha256.json"
    $manifest = [pscustomobject]@{
        createdAt = (Get-Date).ToString("o")
        outDir = $OutDir
        bundleEvents = $bundle.manifest.eventCount
        files = @(
            foreach ($f in @($bundlePath, $sqlitePath, $pgPath)) {
                [pscustomobject]@{
                    name = (Split-Path -Leaf $f)
                    bytes = (Get-Item $f).Length
                    sha256 = (Get-FileHash -Path $f -Algorithm SHA256).Hash.ToLowerInvariant()
                }
            }
        )
    }
    $manifest | ConvertTo-Json -Depth 6 | Set-Content -Path $manifestPath -Encoding utf8
    $manifest | ConvertTo-Json -Depth 6
} finally {
    # Logout temporary CLI session immediately
    try { Invoke-RestMethod -Method Post -Uri "$WorkHubUrl/v1/owner/logout" -Headers $headers | Out-Null } catch {}
}
