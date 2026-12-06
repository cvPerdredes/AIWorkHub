param(
    [string]$OutZip = "D:\Workspace\AIWorkHub\AIWorkHub_V01_ReviewPack.zip"
)

$ErrorActionPreference = "Stop"
$workhubRoot = Split-Path -Parent $PSScriptRoot
Push-Location $workhubRoot
try {
    $head = (git rev-parse HEAD).Trim()
    $tags = (git tag --sort=creatordate) -join ", "
    $tracked = @(git ls-files) | Where-Object { $_ -and $_ -ne "docs/v01-hashes.sha256.txt" }

    # Double-check forbidden artifacts never leak
    $forbidden = @($tracked | Where-Object { $_ -match '(^|/)(node_modules|data|backups|tmp)(/|$)|\.sqlite|\.token$|\.log$|\.env$' })
    if ($forbidden.Count -gt 0) {
        throw "Refusing to package forbidden tracked paths: $($forbidden -join ', ')"
    }

    $hashFile = Join-Path $workhubRoot "docs\v01-hashes.sha256.txt"
    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add("# AI WorkHub V0.1 Tracked File SHA-256 Manifest")
    $lines.Add("# GeneratedAt: $((Get-Date).ToUniversalTime().ToString('o'))")
    $lines.Add("# GitHEAD: $head")
    $lines.Add("# GitTags: $tags")
    $lines.Add("")
    foreach ($rel in $tracked) {
        $full = Join-Path $workhubRoot ($rel -replace '/', '\')
        $sha = (Get-FileHash -Path $full -Algorithm SHA256).Hash.ToLowerInvariant()
        $lines.Add("$sha  workhub/$rel")
    }
    [System.IO.File]::WriteAllLines($hashFile, $lines, [System.Text.UTF8Encoding]::new($false))

    # Stage clean copy in temp dir and build ZIP
    $stage = Join-Path $env:TEMP ("v01-pack-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
    $stageRoot = Join-Path $stage "workhub"
    New-Item -ItemType Directory -Force -Path $stageRoot | Out-Null
    try {
        foreach ($rel in ($tracked + @("docs/v01-hashes.sha256.txt"))) {
            $src = Join-Path $workhubRoot ($rel -replace '/', '\')
            $dst = Join-Path $stageRoot ($rel -replace '/', '\')
            New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst) | Out-Null
            Copy-Item -Path $src -Destination $dst -Force
        }
        if (Test-Path $OutZip) { Remove-Item $OutZip -Force }
        Compress-Archive -Path $stageRoot -DestinationPath $OutZip -CompressionLevel Optimal
    } finally {
        Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
    }

    $zipHash = (Get-FileHash -Path $OutZip -Algorithm SHA256).Hash
    $zipLen = (Get-Item $OutZip).Length
    [pscustomobject]@{
        ok = $true
        outZip = $OutZip
        bytes = $zipLen
        sha256 = $zipHash
        gitHead = $head
        gitTags = $tags
        trackedFilesCount = $tracked.Count
        hashManifest = $hashFile
    } | ConvertTo-Json -Depth 4
} finally {
    Pop-Location
}
