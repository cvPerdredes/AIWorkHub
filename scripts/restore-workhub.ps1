param(
    [Parameter(Mandatory = $true)][string]$BundlePath,
    [string]$WorkHubUrl = "http://127.0.0.1:3210",
    [string]$Username = $env:WORKHUB_OWNER_USERNAME,
    [string]$PasswordFile = $env:WORKHUB_OWNER_PASSWORD_FILE,
    [switch]$ValidateOnly
)

$ErrorActionPreference = "Stop"
if (-not (Test-Path $BundlePath)) {
    throw "Bundle file not found: $BundlePath"
}

$password = if ($PasswordFile) { (Get-Content $PasswordFile -Raw).Trim() } else { $env:WORKHUB_OWNER_PASSWORD }
if (-not ($Username -and $password)) {
    throw "Set WORKHUB_OWNER_USERNAME and WORKHUB_OWNER_PASSWORD (or pass -Username and -PasswordFile)."
}

$loginBody = @{ username = $Username; password = $password } | ConvertTo-Json -Compress
$loginRes = Invoke-RestMethod -Method Post -Uri "$WorkHubUrl/v1/owner/login" -ContentType "application/json" -Body $loginBody
$headers = @{ Authorization = "Bearer $($loginRes.sessionToken)" }

try {
    $rawBundle = Get-Content -Path $BundlePath -Raw -Encoding utf8
    $valRes = Invoke-RestMethod -Method Post -Uri "$WorkHubUrl/v1/traces/restore/validate" -Headers $headers -ContentType "application/json" -Body $rawBundle
    Write-Output "Preflight Validation: $($valRes | ConvertTo-Json -Compress)"
    if ($ValidateOnly) {
        return
    }
    $appRes = Invoke-RestMethod -Method Post -Uri "$WorkHubUrl/v1/traces/restore/apply" -Headers $headers -ContentType "application/json" -Body $rawBundle
    Write-Output "Restore Result: $($appRes | ConvertTo-Json -Compress)"
    Write-Output "IMPORTANT: Restored non-revoked external sessions are in 'needs_reauthorization' state. Reauthorize them in Agents & Tools UI or via POST /v1/sessions/:id/reauthorize before resuming external reporting."
} finally {
    try { Invoke-RestMethod -Method Post -Uri "$WorkHubUrl/v1/owner/logout" -Headers $headers | Out-Null } catch {}
}
