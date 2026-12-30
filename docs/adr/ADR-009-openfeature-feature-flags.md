# ADR-009: OpenFeature Feature Flags

## Status

Superseded (2026-12-27). Owner decision: feature flags are removed completely. No flag
had ever been registered, so no behaviour depended on one. The OpenFeature wrapper,
the flagd provider and workload, `GET` and `PATCH /admin/feature-flags` (and their
`/api/v1` equivalents) and the diagnostics page are gone; the text below records the
former design.

Previously: Accepted (2026-08-17)

Status note (2026-12-26): `k8s/backend/configmap.yaml`, listed below, was removed with the raw backend
Deployment. The chart sets the flagd endpoint from `backend.config.flagdHost` and `flagdPort`.

## Context

The backend needs vendor-neutral boolean evaluation for gradual delivery, kill
switches, and targeted experiments. The repository already contained a flagd
Deployment and an OpenFeature wrapper, but the architecture record still called
the provider decision pending. More importantly, the runtime package for the
flagd provider and the in-cluster endpoint wiring were absent.

The administration API also exposed a `PATCH /admin/feature-flags/{name}` route.
That route returned a synthetic success object while logging that the
ConfigMap-managed value had not changed. The frontend then updated its cache
optimistically, so operators saw a state that neither flagd nor another backend
replica shared.

flagd is an evaluation engine, not a durable distributed flag-management API.
The authoritative definitions in this deployment are version-controlled in
`k8s/flagd/flags.json`. Kustomize generates the
Kubernetes ConfigMap from that same file, and Docker Compose mounts it directly.

## Decision Drivers

- Every successful write must represent durable, cluster-wide state.
- Flag changes require review, auditability, and rollback.
- Application code must remain independent of a particular evaluation engine.
- A flagd outage must not prevent application startup or hide the configured
  call-site fallback.
- Dependency and protocol versions must be explicit and reproducible.

## Considered Options

### Runtime mutation through the existing admin API

Rejected. Editing one process, a mounted file, or a Kubernetes ConfigMap from an
application pod would require privileged Kubernetes credentials and still needs
concurrency control, durable audit, rollout validation, and replica
synchronization. Returning success without those guarantees is incorrect.

### Add a separate persistent flag-management service

Deferred. A management plane such as Unleash or Flipt could provide audited
distributed writes, but it adds another stateful service and migration path that
the current requirements do not justify.

### Read-only diagnostics plus GitOps management

Accepted. Git is the authoritative management plane; flagd evaluates the
projected configuration; the application exposes only effective diagnostics.

## Decision

1. Use the Python OpenFeature SDK with the flagd provider and the RPC
   resolver. `pyproject.toml` allows `openfeature-provider-flagd>=0.5.0,<0.5.3`
   and `grpcio>=1.81.0,<1.85` (1.82.0 was yanked); the lockfile resolves the
   provider to 0.5.0, the release compatible with the shared protobuf 6 line
   that Authzed and OpenTelemetry require.
2. Run the SHA-pinned `flagd:v0.17.0` image as a two-replica Kubernetes
   Deployment. Backend pods connect through the `flagd` Service using typed
   `FLAGD_HOST` and `FLAGD_PORT` settings.
   On 2026-10-13, the source image pin moved from v0.16.1 to v0.16.3 for the
   upstream gRPC 1.83.1 security update. On 2026-10-14, it moved to v0.17.0
   ([release notes](https://github.com/open-feature/flagd/releases/tag/flagd/v0.17.0)).
   That release renames server sync metrics from
   `feature_flag.flagd.sync.active_streams` and
   `feature_flag.flagd.sync.stream.duration` to the corresponding
   `feature_flag.flagd.sync.server.*` names. The repository has no queries,
   dashboards, alerts, or relabel rules referencing the old metric names; the
   Prometheus job only scrapes `flagd:8014/metrics`, and the registered flag set
   remains empty. Kubernetes deployment acceptance remains pending.
3. Keep the registered boolean flag set synchronized with
   `k8s/flagd/flags.json`; a contract test rejects drift. Register a flag only
   together with the call site that evaluates it. Since 2026-09-28 the set is
   empty: `new-chat-ui`, `semantic-search`, `push-batching` and
   `graphql-subscriptions` were retired because nothing evaluated them. The
   OpenFeature/flagd plumbing and the diagnostics page (with an explicit empty
   state) remain for future rollouts.
4. Manage definitions only through reviewed GitOps changes. flagd watches the
   projected file and applies valid definitions without a backend deployment.
5. Expose `GET /admin/feature-flags` as a read-only diagnostics endpoint. Each
   row reports the effective value, application fallback, provider, evaluation
   reason, management mode, and canonical configuration path. It does not invent
   rollout percentages or mutable statuses unavailable from OpenFeature.
6. Remove the mutation operation from OpenAPI and generated clients. A hidden
   compatibility handler returns HTTP 405 with `Allow: GET` for legacy PATCH
   callers, so no caller can interpret a no-op as success.
7. Use explicit `initialize_feature_flags()` and `shutdown_feature_flags()`
   lifecycle functions. The former installs the process-wide provider; the
   latter releases provider resources through the OpenFeature SDK.

## Failure Semantics

- `is_enabled()` and `is_enabled_sync()` return the caller-provided default if
  initialization or evaluation fails.
- The flagd provider reconnects after transport loss. Initialization errors are
  logged and do not prevent the rest of the application from starting.
- The diagnostics endpoint remains available during provider failures. A failed
  evaluation reports the registered fallback with reason `ERROR`, never a
  fabricated control-plane state.

## Consequences

### Positive

- No false-success mutation path or replica-local state.
- Reviewed, reversible, and auditable flag changes.
- Vendor-neutral evaluation API with a real flagd provider installed at runtime.
- Explicit K8s service discovery, network policy, lifecycle, and fallback
  behavior.

### Negative

- Operators cannot toggle flags directly from the application UI.
- GitOps propagation is slower than an imperative management API.
- Adding a true interactive control plane later requires a new ADR, persistent
  storage, authorization, audit logging, and distributed consistency guarantees.

## Implementation

- `app/core/feature_flags.py` — registry, evaluation, diagnostics, and lifecycle
- `app/core/config/integrations.py` — typed flagd connection settings
- `app/api/admin/feature_flags.py` — read-only admin API and legacy 405 guard
- `k8s/flagd/` — SHA-pinned flagd workload, definitions, and network policy
- `k8s/backend/configmap.yaml` — in-cluster flagd Service endpoint
- `docker-compose.full.yml` — local flagd service and readiness-probe sidecar
- `frontend/src/features/admin/AdminFeatureFlagsFeature.tsx` — read-only
  diagnostics surface
