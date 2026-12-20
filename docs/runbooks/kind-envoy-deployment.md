# kind deployment behind Envoy Gateway (v1.1, prepared)

This runbook belongs to the proposed
[ADR-060](../adr/ADR-060-envoy-gateway-kind-deployment.md). It describes how to bring up the whole application in a local kind
cluster behind Envoy Gateway, check it and remove it. Nothing here has been run:
the script, the manifests and the tests were prepared while v1.0.0 was being
verified, and the first run is yours. Docker Compose remains the deployment target
of v1.0.x ([ADR-054](../adr/ADR-054-mvp-docker-compose-deployment-target.md)).

## What you get

- One kind cluster named `ue-v11-kind` (one node, Calico enforcing NetworkPolicy).
- Envoy Gateway v1.9.2 on Gateway API v1.6.1, and cert-manager issuing a
  self-signed certificate for the edge that lives only in the cluster.
- The six first-party workloads from the published digests, the chart's cache
  Redis and NATS, the revocation store, and in-cluster PostgreSQL, SeaweedFS,
  SpiceDB, a Temporal development server and flagd.
- One public origin, `https://ue.localhost:8443`, bound to loopback only. Plain HTTP
  on `http://ue.localhost:8080` redirects to it.

The limits of this profile are listed in ADR-060: development-mode guards, a
Temporal stand-in, no pgbouncer, clamd or Elasticsearch, no observability stack,
and a broad trusted-proxy range for `X-Forwarded-For`.

## Files

| Path | Role |
| --- | --- |
| `deploy/kind/ue-kind.sh` | `preflight`, `render`, `up`, `status`, `verify`, `cert-export`, `create-admin`, `down` |
| `deploy/kind/pins.env` | Exact tool, chart and image pins, checked by tests against their other sources |
| `deploy/kind/cluster.yaml` | kind cluster: Calico-ready, loopback port mappings |
| `deploy/kind/values-kind.yaml` | Helm overlay for `charts/university-ecosystem` (no secret) |
| `deploy/kind/edge/` | Envoy settings, GatewayClass, CA, Gateway, routes, policies, extra NetworkPolicies |
| `deploy/kind/deps/` | Namespace, PostgreSQL, SeaweedFS, SpiceDB, Temporal development server |
| `deploy/kind/flagd/` | Kustomize overlay of `k8s/flagd/` without the ServiceMonitor |
| `tests/test_kind_envoy_deployment_contract.py` | Static contract, no cluster needed |

No file under `charts/` changed, and the rendered manifests of the existing values
files are byte-identical to the base commit.

## Safety

`ue-kind.sh` owns exactly one cluster. It keeps its kubeconfig and an owner record
in a state directory (`$UE_KIND_STATE_DIR`, default `~/.local/state/ue-kind`), never
touches `~/.kube/config` or the current context, and passes an explicit kubeconfig
and context to every `kubectl` and `helm` call. `up` refuses to use a cluster named
`ue-v11-kind` that it did not create. `down` first checks that the owner record, the
cluster and the owner ConfigMap inside it agree, then deletes that cluster by name
and nothing else. Generated secrets are written to a private temporary directory,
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
   On the machine used to prepare this change, Helm is v4.2.4, kubectl is v1.36.1
   (Docker Desktop's copy, one patch behind the pin) and kind is not installed, so
   `preflight` will stop until both are installed. Download kind and kubectl from
   their official release pages and check the published checksum files, as the CI
   proofs do.
3. Docker Desktop running, with the WSL2 VM allowed about 8 GiB of memory and 4 CPUs
   (an estimate; see below). Host ports 8443 and 8080 free.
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
bash deploy/kind/ue-kind.sh create-admin admin@example.org   # prompts for the password
bash deploy/kind/ue-kind.sh status
bash deploy/kind/ue-kind.sh cert-export    # prints the path of the public edge certificate
bash deploy/kind/ue-kind.sh down           # deletes the cluster and its local record
```

`up` is safe to run again after an interruption: it resumes the cluster it owns and
skips steps that are done. If it stops, `status` shows what is not Ready.

### Estimates (not measured)

These figures are estimates from the image count and the resource requests in the
manifests; nobody has run the stack.

| | Estimate |
| --- | --- |
| First `up`, cold image cache, good bandwidth | 20 to 35 minutes (about 25 images, Calico, three Helm charts) |
| `up` resume, images cached | 5 to 10 minutes |
| `verify` | under 1 minute |
| Memory of the kind node | about 4 to 6 GiB resident; requests sum to about 3 GiB, limits to about 12 GiB |
| Disk | about 10 GiB of images; the volume claims request about 30 GiB, which kind's provisioner does not enforce |

### What `verify` expects

Each line is an expectation derived from the routing table, not a measured result;
a FAIL on the first run is information about the profile.

- The NetworkPolicy selector for the Envoy pods matches at least one pod.
- `/healthz` 200, `/` 200, `/.well-known/jwks.json` 200.
- `http://ue.localhost:8080/` answers 308.
- `POST /storage/uploads/avatars/x` and `GET /storage/uploads/chat_attachments/x` answer 404.
- `TRACE /` answers 405.
- A WebSocket upgrade with a bogus ticket on `/ws/chat?ticket=...` answers 401 from
  ws-hub, which proves the route, the `/ws/chat` to `/ws` rewrite and the upgrade.
- HSTS, `X-Content-Type-Options`, `X-Frame-Options` and `Referrer-Policy` are present.
- The probe ticket does not appear in the Envoy access log.

## Known unverified points

First-run checks, in the order they are likely to matter: the Envoy pod labels used
by the NetworkPolicies; route precedence across the four HTTPRoutes; whether the
`/ws/chat` rewrite keeps the query string; the field names of the policies against
the v1.9.2 CRDs (the script runs a server-side dry run first); header precedence of
`lateResponseHeaders`; direct responses carrying the `Allow` header; Pod Security
warnings from the dependency manifests; SeaweedFS as a non-root user; and
`temporal server start-dev` in the admin-tools image.

## Troubleshooting

- `up` stops with a digest mismatch: the registry no longer serves the pinned chart.
  Do not edit the pin; ask whether the pair should be bumped (ADR-060, question 2).
- A pod is Pending or CrashLooping: `bash deploy/kind/ue-kind.sh status`, then
  `kubectl --kubeconfig ~/.local/state/ue-kind/kubeconfig --context kind-ue-v11-kind -n university-ecosystem describe pod <name>`.
  Pass the explicit kubeconfig and context; there is no default one.
- Every client looks like one address: expected. Docker's port mapping hides the
  client behind the bridge address, so test per-client behaviour from a pod.
