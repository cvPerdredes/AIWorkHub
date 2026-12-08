param(
    [string]$OutZip = "D:\Workspace\AIWorkHub\AIWorkHub_V01_RC31_ReviewPack.zip",
    [string]$TargetTag = "v0.1-rc3.1"
)

$ErrorActionPreference = "Stop"
$workhubRoot = Split-Path -Parent $PSScriptRoot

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

Push-Location $workhubRoot
try {
    $head = (git rev-parse HEAD).Trim()
    $tags = (git tag --sort=creatordate) -join ", "
    $tagObj = ""
    $peeled = ""
    try {
        $tagObj = (git rev-parse $TargetTag 2>$null).Trim()
        $peeled = (git rev-parse "$TargetTag^{commit}" 2>$null).Trim()
    } catch {}
    $tracked = @(git ls-files) | Where-Object { $_ -and $_ -ne "docs/v01-hashes.sha256.txt" }

    # Double-check forbidden artifacts never leak
    $forbidden = @($tracked | Where-Object { $_ -match '(^|/)(node_modules|data|backups|tmp)(/|$)|\.sqlite|\.token$|\.log$|\.env$' })
    if ($forbidden.Count -gt 0) {
        throw "Refusing to package forbidden tracked paths: $($forbidden -join ', ')"
    }

    $lockSha = Get-Sha256Hex (Join-Path $workhubRoot "package-lock.json")

    $stage = Join-Path $env:TEMP ("v01rc2-pack-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
    New-Item -ItemType Directory -Force -Path $stage | Out-Null
    $gitArchiveZip = Join-Path $stage "workhub-source-snapshot.zip"
    $gitArchiveSha = ""
    $gitArchiveBytes = 0
    if ($tagObj) {
        & git archive --format=zip --output $gitArchiveZip $TargetTag
        if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $gitArchiveZip)) {
            $gitArchiveSha = Get-Sha256Hex $gitArchiveZip
            $gitArchiveBytes = (Get-Item -LiteralPath $gitArchiveZip).Length
        }
    }

    $hashFile = Join-Path $workhubRoot "docs\v01-hashes.sha256.txt"
    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add("# AI WorkHub V0.1 RC3.1 Tracked File SHA-256 Manifest")
    $lines.Add("# GeneratedAt: $((Get-Date).ToUniversalTime().ToString('o'))")
    $lines.Add("# GitHEAD: $head")
    $lines.Add("# GitTargetTag: $TargetTag")
    if ($tagObj) { $lines.Add("# GitTagObject: $tagObj") }
    if ($peeled) { $lines.Add("# GitPeeledCommit: $peeled") }
    if ($gitArchiveSha) { $lines.Add("# GitArchiveZipSha256: $gitArchiveSha ($gitArchiveBytes bytes)") }
    $lines.Add("# PackageLockSha256: $lockSha")
    $lines.Add("# GitTags: $tags")
    $lines.Add("")
    foreach ($rel in $tracked) {
        $full = Join-Path $workhubRoot ($rel -replace '/', '\')
        $sha = Get-Sha256Hex $full
        $lines.Add("$sha  workhub/$rel")
    }
    [System.IO.File]::WriteAllLines($hashFile, $lines, [System.Text.UTF8Encoding]::new($false))

    # Stage lightweight review pack contents: MANIFEST.md + tracked workhub/ + hashes + git archive snapshot
    $stageRoot = Join-Path $stage "workhub"
    New-Item -ItemType Directory -Force -Path $stageRoot | Out-Null
    try {
        foreach ($rel in ($tracked + @("docs/v01-hashes.sha256.txt"))) {
            $src = Join-Path $workhubRoot ($rel -replace '/', '\')
            $dst = Join-Path $stageRoot ($rel -replace '/', '\')
            New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst) | Out-Null
            Copy-Item -LiteralPath $src -Destination $dst -Force
        }

        $manifestPath = Join-Path $stage "MANIFEST.md"
        $manifestContent = @"
# AI WorkHub V0.1 RC3.1 Review Pack (``$TargetTag``)

- **Git Annotated Tag**: ``$TargetTag`` (Tag Object: ``$tagObj``, Peeled Commit: ``$peeled``)
- **Git HEAD**: ``$head``
- **Git Archive Snapshot**: ``workhub-source-snapshot.zip`` (SHA-256: ``$gitArchiveSha``, $gitArchiveBytes bytes)
- **Dependency Lockfile (`workhub/package-lock.json`) SHA-256**: ``$lockSha``
- **Upstream Paperclip Baseline**: ``v2026.1202.0`` (commit ``1ffe1fecb0d2dab06987d89069fe502842f75d9b``, 0 Core modifications; upstream source & ``node_modules`` excluded for lightweight delivery)

## Key Delivery Index

1. **RC3.1 Hotfix Summary & Diff**: ``workhub/docs/RC31_HOTFIX_SUMMARY.md``, ``workhub/docs/evidence/test-runs/rc3-vs-rc31-diff.txt``
2. **Updated Gate Matrix, Backlog & Astra Handoff**: ``workhub/docs/RC3_GATE_CLOSURE_MATRIX.md``, ``workhub/docs/V01_BACKLOG.md``, ``workhub/docs/ASTRA_ACCEPTANCE_HANDOFF.md``
3. **RC3.1 Counterexample & Regression Evidence**: ``workhub/tests/rc31-cache-restore-hotfix.test.mjs``, ``workhub/docs/evidence/rc31-hotfix-report.json``, ``workhub/docs/evidence/test-runs/test-rc31.txt``
4. **Full 10-Suite & Dual E2E Run Logs**: ``workhub/docs/evidence/test-runs/test-*.txt`` (including ``test-e2e-run1.txt`` & ``test-e2e-run2.txt``), ``workhub/docs/v01-e2e-report.json``
5. **Core Hotfix Code Paths**: ``workhub/src/service.mjs``, ``workhub/src/server.mjs``, ``workhub/scripts/backup-paperclip-pg.mjs``
"@
        [System.IO.File]::WriteAllText($manifestPath, $manifestContent, [System.Text.UTF8Encoding]::new($false))

        if (Test-Path -LiteralPath $OutZip) { Remove-Item -LiteralPath $OutZip -Force }
        $packItems = @($stageRoot, $manifestPath)
        if (Test-Path -LiteralPath $gitArchiveZip) { $packItems += $gitArchiveZip }
        Compress-Archive -Path $packItems -DestinationPath $OutZip -CompressionLevel Optimal
    } finally {
        Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
    }

    $zipHash = Get-Sha256Hex $OutZip
    $zipLen = (Get-Item -LiteralPath $OutZip).Length
    [pscustomobject]@{
        ok = $true
        outZip = $OutZip
        bytes = $zipLen
        sha256 = $zipHash
        targetTag = $TargetTag
        tagObject = $tagObj
        peeledCommit = $peeled
        gitHead = $head
        gitTags = $tags
        packageLockSha256 = $lockSha
        gitArchiveSha256 = $gitArchiveSha
        trackedFilesCount = $tracked.Count
        hashManifest = $hashFile
    } | ConvertTo-Json -Depth 4
} finally {
    Pop-Location
}
