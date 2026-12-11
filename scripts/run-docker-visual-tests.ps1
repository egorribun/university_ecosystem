# scripts/run-docker-visual-tests.ps1
# Checks or regenerates the Linux baselines (*-chromium-linux.png) of
# frontend/tests/e2e/visual.spec.ts in the official Playwright container,
# mirroring .github/workflows/visual-baselines-linux.yml.
#
# The checkout is bind-mounted at /work, but frontend/node_modules lives in a
# named Docker volume and the repository-root node_modules is masked, so host
# (for example Windows) modules and native binaries are never used. npm ci
# installs the locked dependencies inside the container on every run.
#
#   pwsh scripts/run-docker-visual-tests.ps1           # check the Linux baselines
#   pwsh scripts/run-docker-visual-tests.ps1 -Update   # rewrite differing Linux baselines
#
# Inside the Linux container Playwright writes only *-chromium-linux.png
# snapshots. The run also writes frontend/dist, frontend/test-results and
# frontend/playwright-report. Remove the dependency volume with
# `docker volume rm university-ecosystem-visual-node-modules`.

[CmdletBinding()]
param(
  [switch]$Update
)

$ErrorActionPreference = "Stop"

$root = & git rev-parse --show-toplevel 2>$null
if (-not $root) {
  Write-Error "run-docker-visual-tests.ps1: not in a git repository. Aborting."
  exit 1
}
$root = $root -replace '/', '\'
Set-Location $root

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  Write-Error "Docker is not running or not found on PATH. Please install Docker Desktop."
  exit 1
}

$nodeModulesVolume = "university-ecosystem-visual-node-modules"
$dockerRun = @(
  "run", "--rm", "--init", "--ipc=host",
  "-v", "${root}:/work",
  "--mount", "type=tmpfs,destination=/work/node_modules",
  "-v", "${nodeModulesVolume}:/work/frontend/node_modules",
  "-w", "/work/frontend",
  "-e", "CI=true",
  "-e", "VISUAL_LINUX_E2E=true",
  "-e", "SKIP_WASM_BUILD=1",
  "-e", "NODE_OPTIONS=--dns-result-order=ipv4first",
  "-e", "ROLLDOWN_WORKER_THREADS=2",
  "-e", "FRONTEND_BUILD_MAX_RSS_MB=2048",
  "-e", "FRONTEND_BUILD_MAX_OLD_SPACE_MB=1536"
)

function Invoke-VisualContainer {
  & docker @dockerRun mcr.microsoft.com/playwright:v1.65.1-noble@sha256:1507cbfc550a63a6b7396791ca4f00df17beb56342d2447b3f106c306f525579 @args
  if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
  }
}

$playwrightCmd = @(
  "npx", "playwright", "test", "tests/e2e/visual.spec.ts", "--project=chromium", "--reporter=list,html"
)
if ($Update) {
  $playwrightCmd += "--update-snapshots"
}

Write-Host "Installing locked dependencies in the Playwright container (v1.65.1-noble)..." -ForegroundColor Cyan
Invoke-VisualContainer npm ci --no-audit --no-fund

Write-Host "Running the Linux visual snapshot suite..." -ForegroundColor Cyan
Invoke-VisualContainer @playwrightCmd

Write-Host "Visual command finished. Review frontend/playwright-report and the changed *-chromium-linux.png files."
