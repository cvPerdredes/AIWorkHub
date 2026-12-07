param(
    [Parameter(Mandatory = $true)][string]$BundlePath,
    [string]$WorkHubUrl = "http://127.0.0.1:3210",
    [string]$Username = $env:WORKHUB_OWNER_USERNAME,
    [string]$PasswordFile = $env:WORKHUB_OWNER_PASSWORD_FILE,
    [switch]$ValidateOnly
)

$ErrorActionPreference = "Stop"
if (-not (Test-Path -LiteralPath $BundlePath)) {
    throw "Bundle file not found: $BundlePath"
}
$resolvedBundle = (Resolve-Path -LiteralPath $BundlePath).Path

$password = if ($PasswordFile) { (Get-Content -LiteralPath $PasswordFile -Raw -Encoding UTF8).Trim() } else { $env:WORKHUB_OWNER_PASSWORD }
if (-not ($Username -and $password)) {
    throw "Set WORKHUB_OWNER_USERNAME and WORKHUB_OWNER_PASSWORD (or pass -Username and -PasswordFile)."
}

# P2-E: Encode JSON as raw UTF-8 bytes so Windows PowerShell 5.1 & PowerShell 7 both preserve Chinese/Unicode payloads.
$loginJson = @{ username = $Username; password = $password } | ConvertTo-Json -Compress
$loginBytes = [System.Text.Encoding]::UTF8.GetBytes($loginJson)
$loginRes = Invoke-RestMethod -Method Post -Uri "$WorkHubUrl/v1/owner/login" -ContentType "application/json; charset=utf-8" -Body $loginBytes
$headers = @{ Authorization = "Bearer $($loginRes.sessionToken)" }

try {
    $bundleBytes = [System.IO.File]::ReadAllBytes($resolvedBundle)
    $valRes = Invoke-RestMethod -Method Post -Uri "$WorkHubUrl/v1/traces/restore/validate" -Headers $headers -ContentType "application/json; charset=utf-8" -Body $bundleBytes
    Write-Output "Preflight Validation: $($valRes | ConvertTo-Json -Compress)"
    if ($ValidateOnly) {
        return
    }
    $appRes = Invoke-RestMethod -Method Post -Uri "$WorkHubUrl/v1/traces/restore/apply" -Headers $headers -ContentType "application/json; charset=utf-8" -Body $bundleBytes
    Write-Output "Restore Result: $($appRes | ConvertTo-Json -Compress)"
    Write-Output "IMPORTANT: Restored non-revoked external sessions are in 'needs_reauthorization' state. Reauthorize them in Agents & Tools UI or via POST /v1/sessions/:id/reauthorize before resuming external reporting."
} finally {
    try { Invoke-RestMethod -Method Post -Uri "$WorkHubUrl/v1/owner/logout" -Headers $headers | Out-Null } catch {}
}
