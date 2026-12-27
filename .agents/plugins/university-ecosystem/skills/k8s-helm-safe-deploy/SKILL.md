---
name: k8s-helm-safe-deploy
description: Use when editing or applying Kubernetes manifests (k8s/), Helm charts (charts/), Dockerfiles, or deployment configs in university_ecosystem. Enforces scripts/apply_raw_k8s.sh, Kyverno Policy 9, and Helm validation.
---

# Kubernetes & Helm Safe Deployment Runbook

## 1. Raw Manifest Application (`scripts/apply_raw_k8s.sh`)

- **Direct `envsubst | kubectl apply` is strictly forbidden.**
- Only the allowlisted development/diagnostic manifests may be applied via `scripts/apply_raw_k8s.sh`:
  - `k8s/gateway-api/gatewayclass.yaml` (`GATEWAY_CLASS_NAME`)
  - `k8s/ingress.yaml` (`CERT_MANAGER_ISSUER_NAME`, `FRONTEND_HOST`, `API_HOST`, `TLS_SECRET_NAME`)
  - `k8s/backend/secret-store.yaml` (`VAULT_URL`)
  - `k8s/backend/deployment.yaml` & `k8s/frontend/deployment.yaml` (`IMAGE_REGISTRY`, `IMAGE_TAG`)
- `IMAGE_TAG` must be a 40-character commit SHA or semantic version (`vX.Y.Z`).
- Staging and production releases MUST go through Helm (`charts/university-ecosystem/`).

## 2. Image & Kyverno Policy 9 Rules

- **No empty tags and no `:latest` tags** anywhere in manifests, Helm values, or Dockerfiles.
- Keep pinned base image families aligned with `AGENTS.md`:
  - `python:3.14.8-slim-bookworm`
  - `node:24.24.0-alpine3.24`
  - `golang:1.27.5-alpine3.24`
  - `gcr.io/distroless/static-debian12`
  with immutable `@sha256:...` digests in Dockerfiles.
- Keep `charts/university-ecosystem/values.yaml` parameterized for frontend, backend, ingress TLS, resources, and HPA.

## 3. Local Validation Commands

```powershell
# Parse all YAML manifests under k8s/
uv run python -c "import pathlib, yaml; [list(yaml.safe_load_all(f.read_text(encoding='utf-8'))) for f in sorted(pathlib.Path('k8s').rglob('*.y*ml'))]"

# Lint Helm charts (when helm is installed)
helm dependency build charts/university-ecosystem
helm lint charts/university-ecosystem --strict --set-string global.environment=development
helm lint charts/revocation-store --strict
helm lint charts/redis-compat --strict
```
