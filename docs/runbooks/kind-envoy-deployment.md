# kind deployment behind Envoy Gateway (v1.1)

This runbook belongs to the proposed
[ADR-060](../adr/ADR-060-envoy-gateway-kind-deployment.md). It describes how to bring up the whole application in a local kind
cluster behind Envoy Gateway, check it and remove it. It was prepared while v1.0.0
was being verified and run end to end once, on 2026-12-20 (v1.0.1 images): a cold
`up`, `verify` with every check passing, `create-admin`, `status`, `cert-export` and
`down`. Its findings are listed below. Docker Compose remains the deployment target
of v1.0.x ([ADR-054](../adr/ADR-054-mvp-docker-compose-deployment-target.md)).

## What you get

- One kind cluster named `ue-v11-kind` (one node, Calico enforcing NetworkPolicy).
- Envoy Gateway v1.9.5 (not yet run; the first run used v1.9.2) on Gateway API v1.6.1, and
  cert-manager issuing a self-signed certificate for the edge that lives only in
  the cluster.
- The six first-party workloads from the published digests, the chart's cache
  Redis and NATS, the revocation store, and in-cluster PostgreSQL, SeaweedFS,
  SpiceDB, a Temporal development server and flagd.
- One public origin, `https://ue.localhost:8443`, bound to loopback only. Plain HTTP
  on `http://ue.localhost:8080` redirects to it.
- Legacy `/reset-password?token=...` and `/reset-password/<token>` links redirect
  (`302`) to `/reset-password#legacy-token=...` in the SSR server (unit-tested;
  live edge check awaits a real cluster run).

The limits of this profile are listed in ADR-060: development-mode guards, a
Temporal stand-in, no pgbouncer, clamd or Elasticsearch, no observability stack,
and `X-Forwarded-For` trust limited to the address pools of the two proxies (ADR-060,
section 5; not yet run in a cluster).

## Files

| Path | Role |
| --- | --- |
| `deploy/kind/ue-kind.sh` | `preflight`, `render`, `up`, `status`, `verify`, `drill`, `cert-export`, `create-admin`, `down` |
| `deploy/kind/pins.env` | Exact tool, chart and image pins, checked by tests against their other sources |
| `deploy/kind/cluster.yaml` | kind cluster: Calico-ready, loopback port mappings |
| `deploy/kind/values-kind.yaml` | Helm overlay for `charts/university-ecosystem` (no secret) |
| `deploy/kind/edge/` | Calico address pools and their admission policy, Envoy settings, GatewayClass, CA, Gateway, routes, policies, extra NetworkPolicies |
| `deploy/kind/deps/` | Namespace, PostgreSQL, SeaweedFS, SpiceDB, Temporal development server |
| `deploy/kind/flagd/` | Kustomize overlay of `k8s/flagd/` without the ServiceMonitor |
| `tests/test_kind_envoy_deployment_contract.py` | Static contract, no cluster needed |

The chart gained one optional value, `backend.probeHostHeader` (empty by default).
With it unset the rendered manifests are byte-identical to the base commit.

## Safety

`ue-kind.sh` owns exactly one cluster. It keeps its kubeconfig and an owner record
in a state directory (`$UE_KIND_STATE_DIR`, default `~/.local/state/ue-kind`), never
touches `~/.kube/config` or the current context, and passes an explicit kubeconfig
and context to every `kubectl` and `helm` call. `up` refuses to use a cluster named
`ue-v11-kind` that it did not create. `down` first checks that the owner record, the
cluster and the owner ConfigMap inside it agree, then deletes that cluster by name
and nothing else. `drill` runs the same ownership check before it touches anything.
Generated secrets are written to a private temporary directory,
loaded with `--from-file`, and removed on exit; none is printed. The dependency pods
read their credentials from mounted files, not from environment variables: PostgreSQL
`POSTGRES_PASSWORD_FILE`, the SeaweedFS `-s3.config` identity file, and for SpiceDB a
`spicedb.env` in its working directory plus a libpq passfile (`PGPASSFILE`).

## Before the first run

1. The v1.0.0 tag exists and the release images are published. Take the five image
   digests (`backend`, `frontend`, `gateway`, `ws-hub`, `file-processor`) from the
   release manifest. The outbox worker reuses the backend image.
2. Host tools at the pinned versions (`deploy/kind/pins.env`): kind v0.31.0, kubectl
   v1.36.4, Helm v4.2.4, plus `openssl`, `curl` and `sha256sum` (Git Bash has them).
   `preflight` stops until the pinned versions are on `PATH`. Download kind and
   kubectl from their official release pages and check the published checksum
   files, as the CI proofs do.
3. Docker Desktop running; the first run had 16 CPUs and 23 GiB available and the
   node peaked at about 4.1 GiB (see below). Host ports 8443 and 8080 free.
4. The GHCR packages are readable without credentials, or `docker login ghcr.io`
   has been done. The cluster itself has no pull secret.

## Commands

Run from the repository root in Git Bash.

```bash
export UE_KIND_BACKEND_DIGEST=sha256:<64 hex>
export UE_KIND_FRONTEND_DIGEST=sha256:<64 hex>
export UE_KIND_GATEWAY_DIGEST=sha256:<64 hex>
export UE_KIND_WS_HUB_DIGEST=sha256:<64 hex>
export UE_KIND_FILE_PROCESSOR_DIGEST=sha256:<64 hex>

bash deploy/kind/ue-kind.sh preflight      # tools match pins.env, Docker answers
bash deploy/kind/ue-kind.sh render > /dev/null   # chart renders with the overlay
bash deploy/kind/ue-kind.sh up             # creates the cluster and everything in it
bash deploy/kind/ue-kind.sh verify         # PASS or FAIL per check; pins the edge certificate for curl only
bash deploy/kind/ue-kind.sh drill          # deletes two pods, breaks the frontend image, rolls back, verifies
bash deploy/kind/ue-kind.sh create-admin admin@example.org   # prompts for the password
bash deploy/kind/ue-kind.sh status
bash deploy/kind/ue-kind.sh cert-export    # prints the path of the public edge certificate
bash deploy/kind/ue-kind.sh down           # deletes the cluster and its local record
```

`up` is safe to run again after an interruption: it resumes the cluster it owns and
skips steps that are done. If it stops, `status` shows what is not Ready.

### Measured in the first run

| | Measured |
| --- | --- |
| First `up`, cold cache, anonymous pulls | 12 minutes, including the kind node image and 36 images in the node |
| `verify` | under 2 seconds |
| Memory of the kind node | 3.4 GiB steady, about 4.1 GiB at the highest sample; CPU 111% while Calico started, about 20% afterwards |
| Disk | 1.32 GB kind node image plus about 2.2 GB of images in the node |
| Restarts after `up` | file-processor and outbox-worker twice each: they start before NATS is Ready and recover on their own |

The volume claims request about 30 GiB, which kind's provisioner does not enforce.

### What `verify` expects

Each line is an expectation derived from the routing table. All of the first-run
checks passed in the first run, and again on three repeats.

- The NetworkPolicy selector for the Envoy pods matches at least one pod.
- Every Envoy data-plane pod address lies inside `192.168.128.0/24`, every gateway
  pod address inside `192.168.129.0/24`, and no other pod holds an address in either
  (added after the first run, like the next line and the probe's user agent).
- `/api/v1/push/vapid-public-key` answers 200 through Envoy and the Go gateway.
- `/healthz` 200, `/login` 200 (`/` answers 307 to `/dashboard`: the SSR index route), `/.well-known/jwks.json` 200.
- `http://ue.localhost:8080/` answers 308.
- `POST /storage/uploads/avatars/x` and `GET /storage/uploads/chat_attachments/x` answer 404.
- `TRACE /` answers 405.
- A WebSocket upgrade with a bogus ticket on `/ws/chat?ticket=...` answers 401 from
  ws-hub, which proves the route, the `/ws/chat` to `/ws` rewrite and the upgrade.
- HSTS, `X-Content-Type-Options`, `X-Frame-Options` and `Referrer-Policy` are present.
- The Envoy access log has a line for this run's probe, found by its user agent. The line shows the method, protocol, route name and status (401) and no path or query string, so the probe ticket does not appear.

### What `drill` does (not yet run against a cluster)

1. Checks ownership and the digests, and notes the deployed Helm revision from
   `helm history`. When the last operation did not end as `deployed` (an earlier
   drill was killed), it first rolls back to that revision.
2. Deletes one `backend` pod and one `ws-hub` pod, waits for the Deployments and runs
   `verify`.
3. Upgrades with a frontend image digest of zeros (`--wait --timeout 5m`). The
   frontend, because the migration hook runs the backend image.
4. Requires all of: the upgrade failed, the frontend Deployment names the bad image,
   one of its pods waits in `ErrImagePull` or `ImagePullBackOff`, a frontend replica
   is still available and `/login` answers 200.
5. Rolls back to the noted revision, waits for all release workloads and runs
   `verify`.

It exits non-zero on anything else. Once the upgrade has started, the rollback also
runs when a check fails or the drill is interrupted with Ctrl-C; if the rollback
itself fails it says so. A killed shell cannot roll back, and step 1 of the next run
does.

## Findings of the first run

Fixed in the profile:

- `kubectl apply -k k8s/flagd` failed on its ServiceMonitor (no Prometheus Operator
  CRD); `deploy/kind/flagd` drops it.
- The flagd Service made Kubernetes inject `FLAGD_PORT=tcp://...` into every pod,
  which the migration Job's Settings could not parse. The chart's pods now set
  `enableServiceLinks: false`, so the Service keeps the name `flagd` and the overlay
  only drops the ServiceMonitor.
- `temporal server start-dev` needs `USER` set when it runs as UID 10001.
- The application refuses an empty `ELASTICSEARCH_PASSWORD_FILE`, so the generated
  file has content.
- In development, `ALLOWED_HOSTS` defaults to localhost: the kubelet probe (Host: pod
  IP) got 400 and the backend never became Ready. The overlay lists exactly the hosts
  that call the backend (`ue.localhost`, its Service name and `localhost`) and the
  chart's new `backend.probeHostHeader` makes the three HTTP probes send `localhost`,
  so Host validation stays on.
- ws-hub dials Redis once at start-up and stays at 503 when Redis starts later, so
  the application release is installed without `--wait`, ws-hub is restarted once
  Redis is Ready, and then every workload is waited for. This works around the
  released v1.0.1 ws-hub image only: remove the restart (and install with `--wait`)
  when the deployed ws-hub image includes the Redis dial retry, which is the first
  release after v1.0.1. `install_releases` in `ue-kind.sh` carries the same marker.
- A Gateway API HTTPRoute rule with `ReplacePrefixMatch` must have exactly one
  match; each `/storage` prefix has one rule per method.
- Windows: curl reports a timeout, not "connection refused", for a closed loopback
  port, so the port check uses `/dev/tcp`.
- Envoy logs the WebSocket probe as `GET /ws` (the path after the rewrite), and
  flushes its access log late, so `verify` waits for the line. `/` answers 307 to
  `/dashboard`, so `verify` checks `/login`.

Confirmed by the run: the Envoy pod labels used by the NetworkPolicies, route
precedence, the `/ws/chat` rewrite, the policy field names against the v1.9.2 CRDs,
header precedence, the 404 and 405 direct responses, SeaweedFS and SpiceDB as
non-root with file-based credentials, and no Pod Security warning during `up`.
Not exercised: per-client rate limits, WebTransport, and anything behind a login.

## Frontend SSR SPIFFE proxy

`ssr-proxy` (`services/gateway/cmd/ssr-proxy/`, `/ssr-proxy` in the gateway image)
runs beside the frontend when `internalHttpMTLS` is enabled, listens on loopback and
carries SSR requests to the API over SPIFFE mTLS. Its probes (`/ssr-proxy live`)
look only at the proxy itself, so an API or database outage does not take the
frontend pods out of service. This profile leaves mTLS off; the v1.0.1 gateway image
does not contain the binary; issuance and rotation need a real SPIRE run.

## ExternalSecrets

`k8s/external-secrets/` holds `external-secrets.io/v1` manifests that read the
Secrets of `charts/university-ecosystem` and `charts/revocation-store` from a
`ClusterSecretStore`, one whole Vault path per Secret; its README lists the keys
each path must hold. This profile does not use them and the operator is not
installed.

## HPA verification on kind

`tests/test_helm_hpa_contract.py` checks the four chart HPAs offline. Live scaling has
**not** been run: `metrics-server` is not installed by `ue-kind.sh`, because that
needs an owner-approved pinned image. Once it is in an owned cluster, enable
autoscaling with `helm upgrade --set`, load a workload from a pod and record
`kubectl get hpa -w` while it scales up and down, always with the explicit
`~/.local/state/ue-kind/kubeconfig` and the `kind-ue-v11-kind` context.

## Troubleshooting

- `up` stops with a digest mismatch: the registry no longer serves the pinned chart.
  Do not edit the pin; ask whether the pair should be bumped (ADR-060, question 2).
- A pod is Pending or CrashLooping: `bash deploy/kind/ue-kind.sh status`, then
  `kubectl --kubeconfig ~/.local/state/ue-kind/kubeconfig --context kind-ue-v11-kind -n university-ecosystem describe pod <name>`.
  Pass the explicit kubeconfig and context; there is no default one.
- Every client looks like one address: expected. Docker's port mapping hides the
  client behind the bridge address, so test per-client behaviour from a pod.
