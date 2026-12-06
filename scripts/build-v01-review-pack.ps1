param(
    [string]$OutZip = "D:\Workspace\AIWorkHub\AIWorkHub_V01_ReleaseCandidate_ReviewPack.zip",
    [string]$TargetTag = "v0.1-rc1"
)

$ErrorActionPreference = "Stop"
$workhubRoot = Split-Path -Parent $PSScriptRoot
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

    $lockSha = (Get-FileHash -Path (Join-Path $workhubRoot "package-lock.json") -Algorithm SHA256).Hash.ToLowerInvariant()

    # Create clean temp archive to compute deterministic git archive SHA-256
    $stage = Join-Path $env:TEMP ("v01rc-pack-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
    New-Item -ItemType Directory -Force -Path $stage | Out-Null
    $gitArchiveZip = Join-Path $stage "workhub-source-snapshot.zip"
    $gitArchiveSha = ""
    $gitArchiveBytes = 0
    if ($tagObj) {
        & git archive --format=zip --output $gitArchiveZip $TargetTag
        if ($LASTEXITCODE -eq 0 -and (Test-Path $gitArchiveZip)) {
            $gitArchiveSha = (Get-FileHash -Path $gitArchiveZip -Algorithm SHA256).Hash.ToLowerInvariant()
            $gitArchiveBytes = (Get-Item $gitArchiveZip).Length
        }
    }

    $hashFile = Join-Path $workhubRoot "docs\v01-hashes.sha256.txt"
    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add("# AI WorkHub V0.1 Release Candidate File SHA-256 Manifest")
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
        $sha = (Get-FileHash -Path $full -Algorithm SHA256).Hash.ToLowerInvariant()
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
            Copy-Item -Path $src -Destination $dst -Force
        }

        $manifestPath = Join-Path $stage "MANIFEST.md"
        $manifestContent = @"
# AI WorkHub V0.1 Release Candidate Review Pack (`$TargetTag`)

- **Git Annotated Tag**: ``$TargetTag`` (Tag Object: ``$tagObj``, Peeled Commit: ``$peeled``)
- **Git HEAD**: ``$head``
- **Git Archive Snapshot**: ``workhub-source-snapshot.zip`` (SHA-256: ``$gitArchiveSha``, $gitArchiveBytes bytes)
- **Dependency Lockfile (`workhub/package-lock.json`) SHA-256**: ``$lockSha``
- **Upstream Paperclip Baseline**: ``v2026.1202.0`` (commit ``1ffe1fecb0d2dab06987d89069fe502842f75d9b``, 0 Core modifications; upstream source & ``node_modules`` excluded for lightweight delivery)

## Key Delivery Index (10 Points)

1. **Requirements Traceability Matrix**: ``workhub/docs/V01_REQUIREMENTS_MATRIX.md``
2. **Git Tag / Commit / Lockfile / Source Snapshot**: ``workhub/package.json``, ``workhub/package-lock.json``, ``workhub/docs/v01-hashes.sha256.txt``, ``workhub-source-snapshot.zip``
3. **Deployment, Ops & User Guide**: ``workhub/docs/USER_GUIDE.md``, ``workhub/docs/ARCHITECTURE_BASELINE.md``, ``workhub/scripts/``
4. **All 5 Web Workbench View Screenshots**: ``workhub/docs/screenshots/v01-{dashboard,projects-tasks,agents-tools,inbox-approval,timeline-backup}.png``
5. **Active Tool Reporting Evidence & Skill**: ``workhub/docs/evidence/antigravity-active-reporting.json``, ``workhub/skills/workhub-report/SKILL.md``
6. **Browser E2E & Full Regression Results (incl. closed ``test:e2e`` gap)**: ``workhub/docs/V01_ACCEPTANCE_REPORT.md``, ``workhub/docs/v01-e2e-report.json``, ``workhub/tests/v01-browser-e2e.test.mjs``
7. **Paired Backup, Restore & Reauthorization**: ``workhub/docs/BACKUP_AND_RESTORE.md``, ``workhub/scripts/{backup-all.ps1,backup-paperclip-pg.mjs,restore-workhub.ps1}``
8. **All Historical Regression Suites + V0.1 Product Suites**: ``workhub/tests/{validate-trace.mjs,integration.test.mjs,r1-remediation.test.mjs,r2-remediation.test.mjs,v01a-restore-invariants.test.mjs,v01-browser-e2e.test.mjs}``
9. **Known Issues & V0.2+ Backlog**: ``workhub/docs/V01_BACKLOG.md``
10. **Codex-Astra Independent Acceptance Guide**: ``workhub/docs/ASTRA_ACCEPTANCE_HANDOFF.md``
"@
        [System.IO.File]::WriteAllText($manifestPath, $manifestContent, [System.Text.UTF8Encoding]::new($false))

        if (Test-Path $OutZip) { Remove-Item $OutZip -Force }
        $packItems = @($stageRoot, $manifestPath)
        if (Test-Path $gitArchiveZip) { $packItems += $gitArchiveZip }
        Compress-Archive -Path $packItems -DestinationPath $OutZip -CompressionLevel Optimal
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
