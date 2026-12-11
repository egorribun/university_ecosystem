---
name: go-and-docker-stack
description: Use when running Go tests/linters from Windows, editing services/ (gateway, ws-hub, file-processor, Caddy), or starting/debugging the Docker Compose stack in university_ecosystem.
---

# Go Services & Docker Stack Runbook

## 1. Go Checks from Windows (Linux-Equivalent Containers)

Windows hosts without CGO cannot produce authoritative `-race` evidence locally. Use the pinned containers from `services/AGENTS.md` for each module (`services/gateway`, `services/ws-hub`, `services/file-processor`, `services/cmd/uni-cli`, `services/pkg/*`):

```powershell
docker run --rm -v "${PWD}:/workspace" -w /workspace/services/ws-hub docker.io/library/golang:1.26.11-bookworm@sha256:dc40a13b61304647ed7e5d581d246b86413dfc29d63c6d018310feb93cd98fc0 bash -c 'CGO_ENABLED=1 go test -race ./...'
# Matches the SHA-pinned golangci/golangci-lint-action (v2.14.0) in .github/workflows/reusable-go-tests.yml.
# When pulling directly in Docker, verify or pin the image digest from your trusted registry.
docker run --rm -v "${PWD}:/workspace" -w /workspace/services/ws-hub golangci/golangci-lint:v2.14.0 golangci-lint run --config /workspace/.golangci.yml --timeout 5m
```

Always use `bash -c` (not a login shell) so the container's Go `PATH` is preserved.

## 2. Go Microservice Invariants

- **No `os.Exit` in workers**: propagate startup/fatal errors via error channels back to `main()`.
- **Lock order (`ws-hub`)**: always acquire `Hub.mu` BEFORE `Client.mu`.
- **WebSocket guard**: reject frames > 60 KB (`message_too_large`) before rate-limit accounting; allow only `join`, `leave`, `heartbeat_ping` (32-char lowercase hex nonce).
- **Gateway**: 30s default gRPC RPC timeout, `X-Internal-Signature` HMAC-SHA256, XFetch L1 refresh, exempt `/grpc.health.v1.Health/`.
- **File Processor**: all env vars prefixed with `FP_`, path traversal defense on `sourceKey`/`destKey` (<= 1024 bytes), GraphQL depth <= 10 and 30s timeout.

## 3. Docker Compose & Caddy Lockstep

- Validate base compose config: `docker compose -f docker-compose.yml config`.
- Keep `services/caddy/Caddyfile` (TLS/HTTP3 in `docker-compose.yml`) and `infrastructure/Caddyfile` (plain HTTP `:80` in `docker-compose.full.yml`) routing tables in strict lockstep.
- Preserve Redis isolation: `CACHE_REDIS_URL` (`volatile-lru`) MUST remain separate from `REVOCATION_REDIS_URL` (AOF + `noeviction`).
- Required health checks:
  - Backend: `/health/ready`
  - File processor: `grpc_health_probe -addr=:50051`
  - Prometheus: `/-/healthy` | Grafana: `/api/health` | imgproxy: `imgproxy health`
  - Temporal: `BIND_ON_IP=0.0.0.0` on Compose bridge network.
- Never commit raw `docker compose -f docker-compose.full.yml` invocations in scripts/hooks (blocked by `.husky/pre-commit`); use `bash scripts/dc.sh <args>` / `pwsh scripts/dc.ps1 <args>` for safe cwd-independent Compose commands (preserving the ADR-042 legacy MinIO volume guard) and `start-docker.ps1` for the full local stand.
