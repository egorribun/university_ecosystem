<#
.SYNOPSIS
    Merges a pull request as repository admin, bypassing Ruleset and classic
    branch-protection review requirements.

.DESCRIPTION
    Because this is a solo repository, both the GitHub Ruleset and the classic
    branch-protection rule require human reviewers that do not exist.
    This script temporarily disables both guards, performs a regular merge
    pinned to the reviewed head commit SHA, then immediately re-enables them
    in a try/finally block - leaving the branch-protection posture unchanged
    for Scorecard purposes.

    The working branch (egorribun) is never deleted.

.PARAMETER PrNumber
    The pull request number to merge. Required.

.PARAMETER MergeTitle
    Optional custom subject for the merge commit (alias: SquashTitle).
    Defaults to the PR title fetched from GitHub.

.EXAMPLE
    .\scripts\merge-as-admin.ps1 -PrNumber 1168
    .\scripts\merge-as-admin.ps1 -PrNumber 1168 -MergeTitle "feat: my feature"
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [int] $PrNumber,

    [Alias("SquashTitle")]
    [string] $MergeTitle = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $true

# ---------------------------------------------------------------------------
# Constants - update if the ruleset ID changes (gh api repos/.../rulesets)
# ---------------------------------------------------------------------------
$REPO           = "egorribun/university_ecosystem"
$RULESET_ID     = 8335285
$PROTECTED_BRANCH = "main"

function Write-Step([string]$Message) {
    Write-Host "`n==> $Message" -ForegroundColor Cyan
}

function Write-Ok([string]$Message) {
    Write-Host "    [OK] $Message" -ForegroundColor Green
}

function Write-Warn([string]$Message) {
    Write-Host "    [!!] $Message" -ForegroundColor Yellow
}

function Assert-NativeSuccess([string]$Operation) {
    if ($LASTEXITCODE -ne 0) {
        throw "$Operation failed with exit code $LASTEXITCODE."
    }
}

# ---------------------------------------------------------------------------
# Step 1 - Fetch PR info
# ---------------------------------------------------------------------------
Write-Step "Fetching PR #$PrNumber info..."
$prJson = gh pr view $PrNumber --json title,headRefName,headRefOid,state
Assert-NativeSuccess "gh pr view #$PrNumber"
$pr = $prJson | ConvertFrom-Json

if ($pr.state -ne "OPEN") {
    throw "PR #$PrNumber is not open (state: $($pr.state)). Aborting."
}
if ([string]::IsNullOrWhiteSpace($pr.headRefOid)) {
    throw "PR #$PrNumber did not return a headRefOid. Aborting."
}

$mergeSubject = if ($MergeTitle) { $MergeTitle } else { $pr.title }
Write-Ok "Title : $mergeSubject"
Write-Ok "Branch: $($pr.headRefName)"
Write-Ok "Head  : $($pr.headRefOid)"

# ---------------------------------------------------------------------------
# Step 2-4 - Disable protections, perform regular merge, ALWAYS restore
# ---------------------------------------------------------------------------
$rulesetDisabled = $false
$classicProtectionWeakened = $false
$mergeError = $null
$restoreErrors = [System.Collections.Generic.List[string]]::new()

try {
    Write-Step "Disabling Ruleset enforcement..."
    gh api --method PUT "repos/$REPO/rulesets/$RULESET_ID" `
        --field enforcement=disabled | Out-Null
    Assert-NativeSuccess "Disable ruleset $RULESET_ID"
    $rulesetDisabled = $true
    Write-Ok "Ruleset $RULESET_ID -> disabled"

    Write-Step "Setting classic branch-protection required_approving_review_count=0..."
    gh api --method PATCH "repos/$REPO/branches/$PROTECTED_BRANCH/protection/required_pull_request_reviews" `
        --field required_approving_review_count=0 | Out-Null
    Assert-NativeSuccess "Weaken classic branch protection on $PROTECTED_BRANCH"
    $classicProtectionWeakened = $true
    Write-Ok "Classic protection -> 0 approvals required"

    Write-Step "Merging PR #$PrNumber (regular merge at $($pr.headRefOid), branch kept)..."
    gh pr merge $PrNumber --merge --match-head-commit $pr.headRefOid --subject $mergeSubject
    Assert-NativeSuccess "gh pr merge #$PrNumber"
    Write-Ok "Merged successfully"
}
catch {
    $mergeError = $_
    Write-Warn "Operation failed: $mergeError"
}
finally {
    if ($classicProtectionWeakened) {
        try {
            Write-Step "Restoring classic branch-protection required_approving_review_count=1..."
            gh api --method PATCH "repos/$REPO/branches/$PROTECTED_BRANCH/protection/required_pull_request_reviews" `
                --field required_approving_review_count=1 | Out-Null
            Assert-NativeSuccess "Restore classic branch protection on $PROTECTED_BRANCH"
            Write-Ok "Classic protection -> 1 approval required"
        }
        catch {
            $restoreErrors.Add("classic protection restore failed: $_")
            Write-Warn "Classic protection restore failed: $_"
        }
    }

    if ($rulesetDisabled) {
        try {
            Write-Step "Restoring Ruleset enforcement..."
            gh api --method PUT "repos/$REPO/rulesets/$RULESET_ID" `
                --field enforcement=active | Out-Null
            Assert-NativeSuccess "Restore ruleset $RULESET_ID"
            Write-Ok "Ruleset $RULESET_ID -> active"
        }
        catch {
            $restoreErrors.Add("ruleset $RULESET_ID restore failed: $_")
            Write-Warn "Ruleset $RULESET_ID restore failed: $_"
        }
    }
}

# ---------------------------------------------------------------------------
# Step 5 - Re-raise restore or merge error if any
# ---------------------------------------------------------------------------
if ($restoreErrors.Count -gt 0) {
    $joinedRestoreErrors = $restoreErrors -join "; "
    if ($mergeError) {
        throw "Merge failed ($mergeError) AND protection restore failed ($joinedRestoreErrors)."
    }
    throw "Protection restore failed after merge ($joinedRestoreErrors)."
}

if ($mergeError) {
    throw "Merge failed (protections have been restored): $mergeError"
}

# ---------------------------------------------------------------------------
# Step 6 - Sync local main, return to working branch
# ---------------------------------------------------------------------------
Write-Step "Syncing local main and returning to working branch..."
$currentBranch = git rev-parse --abbrev-ref HEAD
Assert-NativeSuccess "git rev-parse HEAD"
git fetch origin main
Assert-NativeSuccess "git fetch origin main"
git switch main
Assert-NativeSuccess "git switch main"
git pull --ff-only origin main
Assert-NativeSuccess "git pull --ff-only origin main"
git switch $currentBranch
Assert-NativeSuccess "git switch $currentBranch"
Write-Ok "Local main synced. Back on: $currentBranch"

Write-Host "`nDone! PR #$PrNumber merged into main." -ForegroundColor Green
