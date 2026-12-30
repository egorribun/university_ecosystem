# ADR-060: Envoy Gateway and Gateway API for the v1.1 kind deployment

## Status

Proposed (draft, 2026-12-16). Nothing in it is adopted, and nothing authorizes a
Kubernetes deployment: [ADR-054](ADR-054-mvp-docker-compose-deployment-target.md)
still makes Docker Compose the target of v1.0.0 and v1.0.x. The Elasticsearch
rows below are history since [ADR-066](ADR-066-search-in-postgresql.md).

The production Temporal server has a chart form since 2026-12-25
(`temporal.server.enabled`, off by default; chart README). The kind profile keeps
the development server, and no cluster has run the chart's server.

Status note (2026-12-27): feature flags and flagd were removed
([ADR-009](ADR-009-openfeature-feature-flags.md) is superseded). `k8s/flagd/` and
`deploy/kind/flagd/` no longer exist; the mentions of flagd below are historical.

## Date

2026-12-16

## Context

The MVP plan puts "kind deployment of the application and Envoy Gateway" in v1.1
([plan section 1 and 12](../superpowers/plans/MVP_MASTER_PLAN.md)): an ADR for the
move to Envoy Gateway and the Gateway API, the six published digests running in
kind, and TLS, routes and policies. kind with Calico is already the accepted proof
environment for the NetworkPolicy and SPIRE findings (ADR-054, 2026-11-13 and
2026-11-17 addenda), but those proofs run stand-ins and one chart slice, not the
application. Helm stays the canonical Kubernetes artifact ([ADR-034](ADR-034-helm-canonical-application-deployment.md)).

Today Caddy is the edge of every Compose stack (`services/caddy/Caddyfile`).
Kubernetes has no Caddy: the release workflow builds its image, but the chart does
not deploy it (`k8s/README.md`).

### What exists

- `charts/university-ecosystem` renders the seven first-party workloads
  (including `notifications-worker`), the
  migration hook, partition maintenance, the cache Redis and NATS, and
  default-deny NetworkPolicies. `gatewayApi.enabled` renders Gateway API resources
  but is blocked by an unconditional `fail`.
- `scripts/kind_gateway_api.py` creates a run-owned kind cluster and installs
  Gateway API v1.6.1 (Standard), Envoy Gateway v1.9.5 and cert-manager v1.21.2.
  Its smoke test covers controller and GatewayClass readiness only.
- `scripts/k8s/networkpolicy_runtime_proof.sh` and `scripts/kind/internal_mtls_proof.sh`
  create disposable kind clusters in CI and delete only the cluster they named.

### Gap analysis (helm template and helm lint, Helm v4.2.4, chart 0.2.2, base `508b9bfe4`)

Evidence: `helm template` of the chart defaults with `global.environment=development`
renders 53 objects, of staging values 58 objects. No object of either render is a
database, an object store, a SpiceDB, a Temporal, a certificate or a route.

| Check | Result |
| --- | --- |
| `helm lint --strict charts/university-ecosystem` on the chart defaults | Fails: `global.environment` is required and `ingress.issuer.kind` must be `Issuer`. |
| `helm lint --strict` with `deploy/kind/values-kind.yaml` and digests | Passes (1 chart linted, 0 failed). |
| `helm template ... --set gatewayApi.enabled=true` with every Gateway API input supplied | Fails at `templates/validate-config.yaml:169`: `gatewayApi.enabled is blocked`. |
| `helm template` with `global.environment=staging` and `ingress.enabled=false` | Fails the schema `allOf`. Staging and production require `ingress.enabled` or `gatewayApi.enabled`, and the second is blocked. |

| Component | State in the chart | What does not deploy into kind today |
| --- | --- | --- |
| Gateway API and Envoy | `templates/gateway-api.yaml` renders Gateway, HTTPRoutes and policies when enabled | The block above. Staging and production profiles are unusable for kind, so the application runs `global.environment=development`, with development guards. The dormant template also renders local rate-limit rules with `sourceCIDR.type: Distinct`, which Envoy Gateway v1.9 does not support per client (chart README). |
| backend | Deployment, Service, PDB, ServiceAccount, Role | Default image `university-backend:1.0.0` with `pullPolicy: Always` is not a published name. No `SPICEDB_INSECURE`, so the client insists on TLS (`app/core/spicedb.py`). `STORAGE_BACKEND=static` on a read-only root. `MVP_TENANT_ID` is rendered only from `backend.config.mvpTenantId`, which is empty by default; `ue-kind.sh` sets it for the backend and the outbox worker. Egress reaches only public TCP/443, and the pod CIDR sits inside the excepted private ranges, so in-cluster S3 is denied. `ALLOWED_HOSTS` is not rendered, and in development an unset value allows only localhost, so the kubelet probe (Host: pod IP) and the gateway (Host: Service name) get 400; the overlay lists the three hosts that call the backend in `backend.env.ALLOWED_HOSTS` and sets the new chart value `backend.probeHostHeader` so the probes send an allowed Host. |
| outbox-worker | Deployment | Same S3 egress and `SPICEDB_INSECURE` gaps. |
| notifications-worker | Deployment, one pod (since 2026-12-27, ADR-054 addendum) | `ue-kind.sh` puts its `ue_worker` login into the connection Secret. |
| frontend | Deployment, Service | Nothing blocking. Needs an edge: no NetworkPolicy admits an edge controller unless `ingress.enabled` or `gatewayApi.enabled`. |
| gateway (Go) | Deployment, Service | `/health/ready` follows the file processor's gRPC health, so the file processor and Temporal are on the critical path. OTLP points at `otel-collector:4317`, which nothing runs. |
| ws-hub | Deployment, Service | Default allowed origins are `http://localhost:3000` and `:5173`; trusted proxies are loopback only. |
| file-processor | Deployment, Service | Needs `minio:9000` and `temporal:7233`. The values `minio.enabled`, `temporal.enabled`, `postgres.enabled` and `postgresql.enabled` are read by no template. |
| Migration | Helm hook Job runs `alembic upgrade head` and partition maintenance | No tenant bootstrap. Compose also runs `python -m app.services.tenant_bootstrap`; without the row nobody can register or sign in (ADR-053). |
| Partition CronJob | Deployment-ready | Renders a `PrometheusRule`; the CRD is absent in kind. |
| PostgreSQL | None | Needs a StatefulSet, the role bootstrap of `infrastructure/postgres-roles/`, and the `spicedb` and `temporal` databases. The Compose pgbouncer is not modelled. |
| Cache Redis, NATS | Subcharts, digest pinned | Fine. The chart uses Redis 7.4.11; Compose uses Valkey 9.1.2. |
| Revocation store | Separate chart `charts/revocation-store`, a separate release | Must be installed before the application release; `helm install` of the application chart alone fails the migration hook. |
| Object storage | None | SeaweedFS as in ADR-042. |
| SpiceDB | None | Needs a Deployment, a migration step and `SPICEDB_INSECURE` on its clients. |
| Temporal | None at that base; `temporal.server` since 2026-12-25 | See "Temporal" below. |
| ClamAV, Elasticsearch | None | Both are off when unset in development; staging requires them. |
| flagd | `k8s/flagd/` (outside the chart) | Applied through `deploy/kind/flagd/`, which drops the ServiceMonitor: its CRD (Prometheus Operator) is not installed here. |
| Observability | `PrometheusRule` only | No collector, Prometheus, Tempo or Loki. |
| Secrets | `existingSecret` references | The chart creates none when they are set; no ExternalSecrets or Kyverno in kind. |
| HPA, KEDA | Optional | Need metrics-server and KEDA, neither installed. Off in this profile. |

## Decision

Everything below is a proposal for the owner.

### 1. Edge: Envoy Gateway with a single origin

Run Envoy Gateway v1.9.x with Gateway API v1.6.1 Standard in the kind cluster, and
serve one origin, `https://ue.localhost:8443`, as Caddy does in Compose. The data
plane is a NodePort Service (30443 and 30080) that kind maps onto loopback-only host
ports 8443 and 8080, so it never collides with the Compose stack's 80 and 443 and is
never reachable from the network. TLS comes from cert-manager: its Gateway API
integration reads a self-signed ClusterIssuer from an annotation on the Gateway and
creates the certificate. The certificate exists only inside the cluster; a client pins
its public part (`ue-kind.sh cert-export`) and the host trust store is not touched. A
CA-backed issuer is needed only for the JWKS-over-TLS path of the production Temporal
(see "Temporal").

The resources live in `deploy/kind/edge/`, not in the chart. The chart keeps its
unconditional `gatewayApi.enabled is blocked` failure, because lifting it means
replacing the retired Ingress contract (50 requests per second with 5x burst, 20
connections per client, 50m bodies) and that is an owner decision (question 1).

### 2. Routes (parity with `services/caddy/Caddyfile`)

| Caddy | Gateway API | Notes |
| --- | --- | --- |
| `/healthz` answers 200 | `Exact /healthz` with a direct-response filter | |
| `/.well-known/*` to `backend:8000` | `PathPrefix /.well-known` | |
| `/api/*` to `gateway:8080` | `PathPrefix /api` on its own route | Own route so the body limit reaches nothing else. |
| `/ws/ticket` to `gateway:8080` | `Exact /ws/ticket` | |
| `/ws/chat*` rewritten to `/ws`, to `ws-hub:8081` | `PathPrefix /ws/chat`, `URLRewrite ReplaceFullPath /ws` | Caddy's `/ws/chat*` also matches `/ws/chatter`; a Gateway API prefix does not. The ticket in the query string must survive the rewrite: checked by `ue-kind.sh verify`, not yet run. |
| `/ws/*` to `ws-hub:8081` | `PathPrefix /ws` | |
| `/static/*` to `backend:8000` | `PathPrefix /static` | |
| `/storage/*`, GET and HEAD of five public prefixes, else 404 | One rule per prefix with GET and HEAD matches, a prefix rewrite, and a deny rule | Equal to the Caddyfile list; a test compares the two. |
| `/sw.js` with `Service-Worker-Allowed` and no-store | `Exact /sw.js` with a response-header filter | |
| default to `frontend:3000` | `PathPrefix /` | |

The edge-to-pod hop needs NetworkPolicies the chart does not render
(`deploy/kind/edge/50-network-policies.yaml`): Envoy to gateway, ws-hub, frontend and
backend on their exact ports, and backend and outbox-worker to the object store. They
are additive and select the chart's own labels. Two tests fail when the chart learns
these paths, so the supplementary files are deleted then.
Since 2026-12-26 the chart opens the object store itself (the API and the outbox
worker reach the in-cluster endpoint of `backend.config.storageS3EndpointURL` on its
port), so that supplementary policy is deleted and only the Envoy rules remain.

### 3. Upload limits

Caddy sets no edge limit ("no edge" body cap): the Go gateway reads bodies with a
deadline of at most five minutes and the backend caps requests at 50 MiB. The
proposal keeps that parity and adds one bounded guard on the API route only: a
`BackendTrafficPolicy.requestBuffer` of `50Mi`, equal to the backend cap and to the
retired `proxy-body-size: 50m`. Envoy buffers a whole request before forwarding, so
the Envoy memory limit is 1Gi and the policy never targets the WebSocket or storage
routes. The chart README rejects the same policy for production because no
concurrent-buffer memory budget is accepted; for a disposable cluster the budget is
the Envoy pod limit.

### 4. Timeouts

- `/api`: 360 s, above the Go gateway's body deadline (five minutes) plus its 30 s
  upstream header timeout. Envoy's default route timeout is 15 s, which would cut a
  slow upload.
- WebSocket routes: `0s` (no route timeout). The client heartbeats every 30 s and
  ws-hub reads with a 60 s deadline, both inside Envoy's five-minute stream idle
  timeout, so no idle-timeout setting is needed.
- Frontend: 60 s, enough for the cold SSR load that the Caddyfile guards with a 20 s
  health timeout.
- Caddy's active upstream health checks are replaced by Kubernetes readiness probes,
  which Envoy Gateway follows through EndpointSlices.

### 5. Client IP

Every hop believes `X-Forwarded-For` only from the hop before it, and reads the
rightmost entry that is not a trusted proxy:

| Path | Hops | The receiving side trusts |
| --- | --- | --- |
| `/ws*` | client, Envoy, ws-hub | the Envoy pool |
| `/api/*`, `/ws/ticket` | client, Envoy, Go gateway, API | gateway: the Envoy pool; API: the gateway pool (and the Envoy pool, which is already in the chain) |
| `/.well-known/*`, `/static/*` | client, Envoy, API | the Envoy pool |

Envoy takes the TCP peer as the client
(`clientIPDetection.xForwardedFor.numTrustedHops: 0`) and appends it, and the Go
gateway appends the address of Envoy, so the API receives
`<whatever the client sent>, <client>, <Envoy>` from a gateway Pod, skips the Envoy
address and takes the client. A pod that calls the gateway or the API directly is
not in a trusted range for that hop, so what it writes into the header is ignored.
`services/gateway/cmd/gateway/testdata/client_ip_chain.json` holds these cases, IPv4
and IPv6, and both the gateway's router and the API's `resolve_client_ip` are tested
against it.

`deploy/kind/edge/00-ippool.yaml` gives the two proxies their own pools, outside the
default pool: `ue-kind-envoy-pool` (`192.168.128.0/24`, requested by the EnvoyProxy
pod annotation) and `ue-kind-gateway-pool` (`192.168.129.0/24`, requested by
`gateway.podAnnotations`). Both have `nodeSelector: "!all()"`, so nothing gets an
address from them without asking, and the controller does not ask. Calico honours
the annotation of any pod, so `deploy/kind/edge/05-address-pools.yaml`, a
`ValidatingAdmissionPolicy`, refuses address annotations on every pod and namespace
except those two requests. It recognises the two workloads by namespace and labels:
whoever may create pods with those labels in those namespaces can still take such an
address. `verify` fails for any other pod that holds a pool address while it runs,
but it counts a pod with the Envoy or gateway labels as the real one. Pool
assignment, the policy and the rejection of a forged header need a real cluster run.

The API must trust the gateway pool: without it every `/api` client looks like the
gateway, so all users would share one rate limit and one email-and-address lockout.
Docker's port mapping makes the peer the bridge address, so a host client always
looks the same; tests of per-client behaviour must run from a pod.

### 6. Rate limiting

Caddy's only edge limit is 120 WebSocket upgrades per minute per client IP
(`WS_UPGRADE_RATE_PER_MINUTE`). The same budget is built into ws-hub
(`DefaultWSUpgradeRatePerMinute = 120`), and the Go gateway limits 100 requests per
second with burst 200 per trusted-proxy-aware client IP. Envoy Gateway v1.9 local
rate limiting is per proxy and per route and cannot key on the client, and a global
limit needs the Envoy rate-limit service and a datastore, which are new components.
The proposal installs no edge rate limit in kind and relies on the application
limits, the same as Caddy does for everything except upgrades. The edge upgrade
limit is the first Caddy behaviour that has no equivalent here.

### 7. Security headers and logs

`ClientTrafficPolicy.headers.lateResponseHeaders` sets the five headers of the
Caddyfile (HSTS, `X-Content-Type-Options`, `X-Frame-Options`, `X-XSS-Protection`,
`Referrer-Policy`) with the same values, replacing what an upstream also sends.
The TLS floor is 1.3, stricter than Caddy's 1.2 and equal to the retired Ingress
contract. The access log records the route name and no request path, query string,
`Referer` or `Location`: a legacy reset link carries its token in the path, and no
match expression could be trusted to catch every spelling of it. This keeps
WebSocket tickets and reset tokens out of the log at the price of per-path
diagnostics at the edge.

### Caddy behaviour without an equivalent

| Caddy behaviour | Equivalent | Replacement |
| --- | --- | --- |
| `rate_limit` of 120 upgrades per minute per client IP | None per client in Envoy Gateway v1.9 | ws-hub's own `WS_UPGRADE_RATE_PER_MINUTE` (default 120). Global rate limiting is a later, separate adoption. |
| Reject `TRACE`, `TRACK` and `CONNECT` with 405 on every path | Partial: `TRACE` and `CONNECT` only, and only for paths that fall through to the frontend; Gateway API has no `TRACK` method | `TRACK` reaches the frontend and the Go gateway. The Node Fetch API restriction behind this rule is the reason; confirming the frontend's behaviour is a first-run check. |
| `/reset-password?token=` and `/reset-password/<token>` redirected to a URL fragment | None in Gateway API (redirects cannot build a fragment); handled in the Node SSR server | The Node SSR server (`frontend/src/legacyResetRedirect.ts`, invoked in `frontend/src/server.ts`) returns `302` to `/reset-password#legacy-token=<encoded>` with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`, dropping extra query parameters and matching Caddy's `@legacy_reset_query` and `@legacy_reset_path` behaviour for legacy reset links; `frontend/scripts/server-request-log.mjs` strips encoded `?`/`#` delimiters so tokens never appear in logs. Caddy and the React routes stay unchanged. Envoy still drops the query string from its access log (question 5). |
| Remove the `Server` header, drop `Via` | `Via` is never added. Envoy always sets `server: envoy`, and a late response header cannot remove it | Accepted fingerprint. Removing it needs `EnvoyPatchPolicy`, which is disabled by default. |
| HTTP/3 and the `Alt-Svc` header | `ClientTrafficPolicy.http3` exists | Not enabled: it needs a UDP Service and a UDP host mapping. No `Alt-Svc` is sent. |
| Edge log filter that redacts `token`, `ticket`, `code`, `password`, `state` | Replaced, not equal | Whole query dropped (section 7). |
| Gzip and Zstandard compression | `BackendTrafficPolicy.compression` | Equal. Envoy Gateway v1.10 renames the field `compressor`. |
| `caddy:8443` internal JWKS listener for Temporal (`tls internal`, public root copied by `temporal-jwks-ca`) | None built in | See "Temporal". |

### Dependencies and Temporal

The chart deploys no PostgreSQL, object store, SpiceDB or Temporal, so
`deploy/kind/deps/` adds them from the images and digests already pinned for Compose:
PostgreSQL with the repository's own role bootstrap, SeaweedFS, SpiceDB with an init
container for its migration, and flagd from `k8s/flagd/` through a kustomize overlay
without its ServiceMonitor. No new image is introduced.

Temporal is the open piece. Compose runs the server on PostgreSQL with a JWT
authorizer whose keys it fetches over TLS from Caddy's `caddy:8443` listener, and
creates the namespace with an admin token that expires in five minutes
(`scripts/temporal/namespace-init.sh`, which must share the server's network
namespace). The chart now has that form (`temporal.server.enabled`): a schema hook Job, the
server with its authorizer and frontend TLS, and the namespace step as a sidecar.
The connection to PostgreSQL uses TLS with host verification, which `staging` and
`production` cannot switch off; Compose stays plaintext inside its private network.
The chart defaults to 512 history shards, fixed by the first start, as Temporal's
[small deployment guide](https://docs.temporal.io/self-hosted-guide/small-deployment)
asks of a production service (Compose keeps 4). In a local container run on
2026-12-25 the server used about 250 MiB idle and 297 MiB after 600 workflow starts
with 512 shards (97 and 130 MiB with 4), so the chart requests 384 MiB under a
1 GiB limit. No load test with workers has run.
It needs an external PostgreSQL and an https JWKS URL, which the kind cluster does
not offer. So this slice still runs the
`temporal server start-dev` command of the pinned admin-tools image: in-memory state,
plaintext gRPC, no authorizer. The chart's values already call this default "Local
Temporal dev server is plaintext". It lets the file processor start and the gateway
become ready; it proves nothing about the production Temporal wiring, loses state on
restart, and must not be read as a Temporal result (question 3).

### Profile

`global.environment=development` is forced by the chart, as shown in the gap
analysis. Inside it the Go services and the API run their development guards, so
ADR-058's production-mode checks are not exercised, and `ALLOWED_HOSTS` names only the hosts the profile serves.
Pod Security is `enforce: baseline` with `restricted` as warning and audit, because
the dependency manifests had not run when it was chosen; the first run produced no
warning, and the chart's own pods already meet `restricted`. Kyverno, KEDA and
metrics-server remain on the v1.1 backlog row. ExternalSecrets manifests are under
`k8s/external-secrets/` without the operator, so no sync has happened. The
failure-and-rollback drill is prepared as `ue-kind.sh drill` and awaits a real
cluster run.

## Alternatives considered

- **Lift the chart block and run `values-staging.yaml` in kind.** The right end state
  for the production-like proof, but it changes a gate and needs the new contract
  from question 1 plus TLS to every dependency, three NATS nodes and clamd. Left for
  a second slice.
- **Keep Caddy as the kind edge.** Preserves every behaviour above and the
  `caddy:8443` listener, but proves nothing about the v1.1 goal and keeps the
  Kubernetes path dependent on an image the chart does not deploy.
- **ingress-nginx.** The retired contract targeted it, but the owner's backlog names
  Envoy Gateway, and the repository already pins and tests its pair.

## Consequences

- The kind deployment can be brought up and removed by one script that touches only
  the cluster it created, and the whole static contract is checked without a cluster.
- The first real run (2026-12-20, v1.0.1 images) confirmed the edge expectations:
  route precedence, the `/ws/chat` rewrite, header precedence, the direct responses,
  the policy field names in Envoy Gateway v1.9.2 and the absence of Pod Security
  warnings. It also found nine defects in the supplementary files, fixed in the
  profile and listed in the runbook, and two chart-level findings (open question 7).
  `ue-kind.sh` runs a server-side dry run of the edge resources and a `verify` step
  so a later run reports any drift. The bump to v1.9.5 has not yet had a real run.
- A passing kind run in this profile is not production evidence: development guards,
  a Temporal stand-in, no pgbouncer, no clamd, no Elasticsearch, no observability,
  and the trusted proxy pools of section 5 have not run in a cluster.
- `deploy/kind/ue-kind.sh drill` is the failure-and-rollback drill of the runbook. It
  upgrades the frontend to an image that cannot be pulled, because the migration hook
  runs the backend image and a bad backend digest changes no Deployment. It has been
  exercised with fake binaries only.
- `services/gateway/cmd/ssr-proxy/` (`/ssr-proxy` in the gateway image) carries
  frontend SSR requests over SPIFFE mTLS when `internalHttpMTLS` is enabled. That
  needs a gateway image that contains it (the v1.0.1 images do not) and a real SPIRE
  run.
- `k8s/external-secrets/` holds `external-secrets.io/v1` manifests for the Secrets of
  the two charts, one whole Vault path per Secret; its README lists the keys each
  path must hold. The operator is not installed.
- The four chart HPAs refuse to render without a CPU or a memory target.
  `tests/test_helm_hpa_contract.py` checks them offline; live scaling needs
  metrics-server, which is not installed.

## Pins

Tools, node image, Calico, Gateway API, Envoy Gateway and cert-manager reuse the
versions already pinned by `scripts/kind_gateway_api.py` and the two kind proofs; a
test keeps `deploy/kind/pins.env` equal to them. Dependency images reuse the Compose
digests. New or changed:

| Item | Version | Digest source | Published | Licence | State |
| --- | --- | --- | --- | --- | --- |
| Envoy proxy image `docker.io/envoyproxy/envoy` | `distroless-v1.39.6` | Registry manifest (HEAD, nothing pulled): `sha256:1cac8b3a2f72d5a0918f54d7b49e68aae0b0ba325c2d50c8a9a3fff7a4d1f994` | 2026-10-27 | Apache-2.0 | Adopted (2026-12-22). Named by the Envoy Gateway v1.9.3 and v1.9.4 notes as the patched proxy. |
| Envoy Gateway charts `gateway-helm` and `gateway-crds-helm` | `v1.9.2` | `sha256:be034275b55deeddd6b7bc1f4da6eeb02b8efc418a4a29e2b1977851b24b1e63` and `sha256:940b88fe361cb22fb651e3075f649e9be885f35b1c8a990658c1a2acc2d2a678` | 2026-09-28 | Apache-2.0 | Historical (superseded by v1.9.5 on 2026-12-22). |
| cert-manager chart | `v1.21.2` | `sha256:634dce9c13b56677a2c05e2ab76c312d0be2664022d5dd05815da67e1fd5f610` | 2026-09-11 | Apache-2.0 | Existing version, digest added. |
| Envoy Gateway patch release | `v1.9.4` charts | `sha256:34ea35e4e79924115ed18f454caaa26d0d416cd5536de53f10a2b1f419776e44` and `sha256:69329f783759ce6d773d9564132c72e3f0256ab794c70578a6859d5ea8ab1864` | 2026-11-17 | Apache-2.0 | Historical (skipped in favor of v1.9.5). The notes of v1.9.3 and v1.9.4 fix CVE-2026-35189 and advisories in the OAuth2 and API-key filters and update the proxy to v1.39.6. Past the seven-day cooldown. |
| Envoy Gateway patch release | `v1.9.5` charts | `sha256:be9fb615d9d7f242d451f0909cca54cb5a672f620ff0e0a31b0ce936c022a7a6` and `sha256:4f04c38c4c84fee351cd26246f83824e6cefdaf89e7752790dbd7b3c7c415ba5` | 2026-12-10 | Apache-2.0 | Adopted (2026-12-22). Fixes SSRF, authorization bypass and certificate-verification issues. Its seven-day cooldown ended on 2026-12-17. Runtime verification on kind is pending. |
| Envoy Gateway controller image `docker.io/envoyproxy/gateway` | `v1.9.5` | Named by the chart by tag only; no digest is pinned or checked | 2026-12-10 | Apache-2.0 | Pulled by the first run of the bump. |

The digests were read from the registries' manifest endpoints on 2026-12-16 (HEAD
requests; nothing was pulled). `deploy/kind/pins.env` holds the ones in use. Adopting a bump changes `scripts/kind_gateway_api.py`,
`scripts/check_gateway_api_prerequisites.sh` and `k8s/README.md` together, and the
Gateway API bundle (v1.6.1) stays paired with Envoy Gateway 1.9.x.

## Open questions

1. Replace the retired Ingress contract (50 requests per second with 5x burst, 20
   connections per client, 50m bodies)? Proposal: define the v1.1 edge contract as
   Caddy parity plus section 3, and lift `gatewayApi.enabled is blocked` against it.
2. Adopt the Envoy proxy image pin and a patch bump of Envoy Gateway (v1.9.4 now,
   v1.9.5, whose cooldown has ended)? **Decided (2026-12-22):** adopted
   `distroless-v1.39.6` and Envoy Gateway `v1.9.5`; Gateway API stays `v1.6.1`.
3. Is a Temporal development server acceptable for the first kind slice, or must the
   JWKS-authenticated server with the namespace-init sidecar come first?
4. Trust the kind pod CIDR for `X-Forwarded-For`, or add a Calico IPPool for the
   Envoy namespace? **Decided (2026-12-22):** dedicated Calico IPPool
   `ue-kind-envoy-pool` (`192.168.128.0/24`) for the Envoy data plane instead of
   the pod CIDR. The API also sits behind the Go gateway, which therefore has its
   own pool (section 5).
5. Legacy reset links: Lua policy at the edge, SSR handling, or retire them?
   **Decided (2026-12-22):** handled in the Node SSR server (`frontend/src/legacyResetRedirect.ts`), preserving Caddy and the React routes unchanged.
6. Is imgproxy still used? If not, remove it from the Caddyfile and the Compose files.
   Answered on 2026-12-22: it was unused, and the service, its Caddy routes and its
   settings have been removed.
7. A chart workload for notifications-worker (added 2026-12-27), an `ALLOWED_HOSTS` value, a tenant
   bootstrap step in the Helm migration Job and in-cluster S3 egress in the chart's
   NetworkPolicies would remove most supplementary files. Which of these are v1.1?
   In-cluster S3 egress is in the chart since 2026-12-26.
   The first real run added two chart-level findings. Pods got service-link
   variables, so a Service named `flagd` made the migration Job fail on
   `FLAGD_PORT`; the chart's pods now set `enableServiceLinks: false` and the overlay
   no longer renames the Service. ws-hub dials Redis once at start-up and stays at
   503 when Redis starts later; a retry of that dial is a ws-hub change and the
   released v1.0.1 image lacks it, so `ue-kind.sh` restarts ws-hub once Redis is
   Ready until the deployed ws-hub image includes the retry (first release after
   v1.0.1; the restart is marked for removal). The only change this ADR makes under
   `charts/` is the optional `backend.probeHostHeader`, which lets the probes of an
   API with `ALLOWED_HOSTS` send an allowed Host.
8. Global rate limiting (Envoy rate-limit service plus Redis) for the upgrade
   budget: wanted in v1.1?
