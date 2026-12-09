# Go Services Coverage Report Aggregator
# Natively computes statement coverage across all services

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$services = @(
    @{ Name = "gateway"; Path = "services/gateway" },
    @{ Name = "ws-hub"; Path = "services/ws-hub" },
    @{ Name = "file-processor"; Path = "services/file-processor" },
    @{ Name = "caddy"; Path = "services/caddy" },
    @{ Name = "uni-cli"; Path = "services/cmd/uni-cli" },
    @{ Name = "logging"; Path = "services/pkg/logging" },
    @{ Name = "spiffe"; Path = "services/pkg/spiffe" },
    @{ Name = "spicedb"; Path = "services/pkg/spicedb" }
)

Write-Host "=========================================="
Write-Host "        Go Services Coverage Report       "
Write-Host "=========================================="

foreach ($svc in $services) {
    $covFile = Join-Path $svc.Path "coverage.out"
    $absPath = Resolve-Path $covFile -ErrorAction SilentlyContinue
    if ($absPath) {
        $out = go tool cover -func="$($absPath.Path)" 2>&1
        if ($LASTEXITCODE -ne 0 -or -not $out) {
            Write-Host ("{0,-20} : Error reading coverage.out" -f $svc.Name)
            continue
        }
        $lastLine = @($out)[-1]
        $pct = ($lastLine -split '\s+')[-1]
        Write-Host ("{0,-20} : {1}" -f $svc.Name, $pct)
    } else {
        Write-Host ("{0,-20} : No coverage.out found" -f $svc.Name)
    }
}
Write-Host "=========================================="
