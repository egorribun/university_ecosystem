# ADR-054: Docker Compose is the MVP deployment target

## Status

Accepted by the owner on 2026-11-09.

## Context

The owner confirmed on 2026-11-07 that no target Kubernetes profile is selected and
no Kubernetes deployment is authorized. Several open audit findings can only be
proved on a real cluster, because they check how NetworkPolicy and RBAC behave on an
actual CNI. Other findings needed a named target topology to be judged at all.

## Decision

MVP v1.0.0 runs on Docker Compose on one host.

*Superseded in part by the 2026-11-13 and 2026-11-17 addenda below: the SPIRE agent RBAC, file-processor token revocation, file-processor JWKS rotation, public TCP/443 egress and ws-hub metrics findings are accepted within their recorded kind proof scopes.*

**Kubernetes findings stay open (original 2026-11-07 text).** The file-processor token
revocation, file-processor JWKS rotation, public TCP/443 egress, SPIRE agent RBAC
and ws-hub metrics findings are not resolved and are not marked as not applicable. The Helm chart remains in the
repository but is not the MVP deployment path. Each finding's prepared check must
run before any first Kubernetes deployment.

**The Compose topology is the trusted-proxy target topology.** That finding still needs its
check through the actual Caddy-to-gateway and Caddy-to-ws-hub paths.

**The owner accepts plaintext internal traffic for the MVP.** The mTLS transport in
[ADR-052](ADR-052-backend-spiffe-transport.md) exists only through the Helm chart, so
the internal mTLS finding is accepted for the chart and not for Compose. In Compose the gateway calls
the backend at `http://backend:8000` without TLS, and tokens and identity travel in
that plaintext. In `docker-compose.full.yml`:

- the gateway and the backend share the `internal` and `revocation_net` networks,
  which are `internal: true`, and also the `public` network, which is not;
- `public` also holds Caddy, ws-hub, object storage and the observability
  services;
- only Caddy publishes ports on all host interfaces (80 and 443); the other published
  ports bind to 127.0.0.1.

*Note 2026-12-23: the unused image proxy (imgproxy), listed on `public` until then, was removed.*

Traffic is therefore not reachable from the internet except through Caddy. A
compromised service on `public`, or anyone with access to the host, can call the
backend directly and can try to intercept this traffic.

## Consequences

- Trust inside the host is an explicit MVP limitation and belongs in the release
  notes, together with the five open Kubernetes findings.
- *Superseded by the 2026-11-13 addendum:* the formal audit total cannot reach 512/512 while these findings stay open. At 506/512, four findings remain open for Kubernetes reasons (file-processor token revocation, file-processor JWKS rotation, public TCP/443 egress and ws-hub metrics), and the live E2E acceptance and DAST findings are open for other reasons.

## Revisit

Revisit this decision before any Kubernetes deployment and before Compose services
span more than one host. Either change ends the accepted risk above.

## Addendum 2026-11-12: public TCP/443 egress exception (Helm profile)

Scope: the Helm chart's `networkPolicy.httpsEgress` rules, which apply only to the
`backend` and `backup` workloads. Each may open TCP/443 to public IPv4 and IPv6
destinations, excluding RFC 1918 private ranges, carrier-grade NAT (100.64.0.0/10),
and link-local ranges (`169.254.0.0/16`, `fe80::/10`) plus `fc00::/7`. Every other workload
keeps its explicit allow-list and gets no public TCP/443 egress. The exception does
not apply to the Compose target described above.

Reason: the owner accepted the residual public-egress risk for the backend's declared
public dependencies (HIBP password checks, Spotify OAuth, and object storage) and
for the backup job's object-storage upload. A FQDN or proxy allow-list cannot be
enforced by a standard NetworkPolicy, so the destination set stays broad.

Note 2026-12-22: the Spotify integration has since been removed
([ADR-062](ADR-062-remove-spotify-integration.md)). The exception stays for the
other destinations.

Evidence: the kind runtime proof (`scripts/k8s/networkpolicy_runtime_proof.sh`)
must show that backend reaches a public TCP/443 control, and that every other
probed workload is denied the same destination. The exception does not count as
proof of any specific provider.

Revisit: after MVP, replace the broad public range with an egress proxy or an
FQDN-aware policy (for example, Cilium FQDN rules or a dedicated egress gateway),
then remove this addendum.

## Addendum 2026-11-13: notifications-worker public egress for Web Push

Finding: `notifications-worker` sends Web Push itself (`app/workers/notifications.py`
through `app.services.webpush`). On the full local and live stand
(`docker-compose.full.yml`, plus `docker-compose.live.yml`) it was attached only to
the internal `internal` network. From that container `fcm.googleapis.com` did not
resolve, while `backend`, which is on `public`, reached it. Push deliveries
therefore never left the live stand. The MVP base (`docker-compose.yml` with the
production overlay) already attaches the worker to `public`.

Decision (owner, 2026-11-13): `notifications-worker` gets public egress in every
Compose topology. `docker-compose.full.yml` now also attaches it to `public`, so the
live stand matches the MVP base. The worker still publishes no host port, and its
monitoring endpoint stays on the internal network for Prometheus.

Reason and accepted risk: browser push services (FCM, Mozilla autopush, Apple, WNS)
have no fixed address set, so the worker needs broad outbound HTTPS, the same
posture as `backend`. The Helm chart has no notifications-worker workload today,
so the public TCP/443 Helm egress exception above is unchanged.

Revisit: after MVP, move push egress behind an egress proxy or an FQDN-aware
policy together with the public-egress follow-up.

## Addendum 2026-12-27: the Helm chart runs notifications-worker

Finding: the reminder scan has no other scheduler. The backend's periodic loop
only cleans up, the outbox worker only delivers events, and
`POST /notifications/check-schedule` builds one user's reminders when that user
opens the page. A release from the chart therefore sent no scheduled reminders.

Change: the chart renders `notificationsWorker` (one pod, `Recreate`) with the
`ue_worker` login. It gets no public egress: since the addenda of 2026-11-13 the
scan stores notifications with `push_via_outbox_only`, so `outbox-worker` sends
the pushes and this worker reaches only PostgreSQL, telemetry and DNS. The
Compose attachment to `public` is unchanged.

The worker sends nothing, but a push request is recorded only where both Web Push
keys are configured (`_is_push_configured`), so with `webPush.publicKey` set the
chart gives it the keys as it does the backend. Without them reminders are visible
in the application only and no push request is queued.

## Addendum 2026-11-13b: outbox-worker public egress for Web Push

Finding: the Web Push sender for `notification.delivery_requested` events is
`outbox-worker` (`app.services.push_service` through `app.services.webpush`), not
only `notifications-worker`. It was attached only to internal networks in both the
MVP base (`docker-compose.yml`: `db_net`, `cache_net`, `event_net`) and the full
stand (`internal`). On the live stand `fcm.googleapis.com` therefore failed DNS
resolution in the SSRF guard, and every push event moved to the DLQ after five
retries. Real Web Push could not be delivered on the MVP target either.

Decision (owner, 2026-11-13): `outbox-worker` joins `public` in `docker-compose.yml`
and in `docker-compose.full.yml`, with the same posture and accepted risk as the
notifications-worker addendum above. It keeps its internal networks, publishes no
port, and outbound requests still pass the application SSRF guard.

Helm is outside the MVP deployment path and is unchanged. Its
`outbox-worker` NetworkPolicy grants no public egress, so Web Push would also fail
on Kubernetes. Before any Kubernetes deployment, the public TCP/443
exception must be extended to `outbox-worker`, or push egress must move behind an
egress proxy.

## Addendum 2026-11-16: outbox-worker public TCP/443 in Helm

Decision (owner, 2026-11-16): the Helm `outbox-worker` NetworkPolicy gets the
public TCP/443 rule, the same `university-ecosystem.httpsEgressRules` rule
as `backend` and the backup job: any public address on TCP/443, with the cluster,
private, shared and link-local ranges excepted. `outbox-worker` sends Web Push to
browser push services, which have no fixed address set, so without this rule Web
Push fails on Kubernetes (addendum 2026-11-13b). Outbound requests still pass the
application SSRF guard, and the owner-declared `outboxWorkerHTTPSEgress` CIDRs keep
their meaning for other external endpoints (removed with Elasticsearch by
[ADR-066](ADR-066-search-in-postgresql.md)). `gateway`, `ws-hub`, `frontend` and
`file-processor` stay without public TCP/443.

The kind proof row `aud189-public-outbox` expects an allowed connection, while the
ws-hub, gateway and frontend public TCP/443 rows expect denial; backend and backup
retain their documented allowances. The public-egress finding required a hosted
kind run on `main` passing this matrix; the 2026-11-17 addendum records that proof. The post-MVP
direction (an egress proxy or an FQDN-aware policy for push egress) is unchanged.

## Addendum 2026-11-13: kind + Calico proof environment

The finding status in this dated addendum is superseded by the 2026-11-17
addendum; its evidence remains historical.

Owner decision (2026-11-12): an ephemeral kind cluster with Calico, created by CI, is the accepted
proof environment for the Kubernetes NetworkPolicy and SPIRE findings. It is not a deployment
target and does not select a Kubernetes profile for production. The Compose decision above is
unchanged.

Evidence on main `a061735136fa4fb56805929fe716affbc952f4fc`:

- **The SPIRE agent RBAC finding is accepted** on the kind proof: kind SPIFFE mTLS proof run 43390833449 (job
  131770047910, success), and diagnostics showing that the SPIRE agent has no `nodes/proxy` get and
  no cross-namespace pod list or watch. The node image is `kindest/node:v1.36.4`, above 1.33, with
  `KubeletFineGrainedAuthz` default-on.
- **The file-processor revocation, JWKS rotation, public-egress and ws-hub metrics findings stay
  open.** The NetworkPolicy runtime proof run
  43390827781 (job 131770029585, success) passed 27 of 27 probes. Its receipt's `not_run` list
  records what is not proven: the file-processor process (token revocation and JWKS rotation),
  link-local TCP/443 and the backup public TCP/443 allowance. The Redis AUTH and JWKS checks run through
  stand-in pods, not the file-processor process. The ws-hub metrics probes are TCP-level and do not
  perform an HTTP `GET /metrics`. These four findings close only when the kind run covers the
  listed checks.

The 2026-11-12 addendum (backend and backup public TCP/443) and the 2026-11-13 notifications-worker
and outbox-worker addenda are not yet proven in the kind run. The backup allowance is not run, and
outbox-worker public TCP/443 is denied in this run, so the extension it requires is not yet
exercised.

This addendum supersedes the "Kubernetes findings stay open" statement and the "cannot reach
512/512" consequence above. Those original statements are kept as history.

## Addendum 2026-11-17: scoped kind proof for four findings

On main `057ccd2cb835f82d97144e97413b185cf8bd7a03`, the owner-accepted ephemeral
kind + Calico proof passed: [run 43969553490](https://github.com/egorribun/university_ecosystem/actions/runs/43969553490),
[job 133657797517](https://github.com/egorribun/university_ecosystem/actions/runs/43969553490/job/133657797517),
[receipt artifact 14279491890](https://github.com/egorribun/university_ecosystem/actions/runs/43969553490/artifacts/14279491890).
The receipt records 40/40 passing matrix probes, two actual file-processor replicas
with token-revocation and JWKS-rotation checks, the backup and restore jobs against
an HTTPS fixture, and actual ws-hub replicas with authorized and restricted scrapes.
The outbox-worker public TCP/443 probe connected while the ws-hub, gateway and
frontend public TCP/443 probes timed out. These four findings are
accepted for the [recorded scopes and limits](../audits/AUDIT-2026-11-06-full-reassessment.md#current-scoped-supplement--2026-11-17).

The real processor was exercised in one proof namespace; namespace isolation used
the matrix stand-ins. The actual ingress controller and public HTTP route were not
run: the ingress-labelled source was a Python stand-in. The backup fixture is not
the separate MVP paired DB/S3 restore proof. The accepted public TCP/443 exception,
its risks and the post-MVP egress-proxy/FQDN-aware direction remain unchanged.
This evidence selects no production Kubernetes profile and authorizes no deployment.

## Addendum 2026-12-13: the Go services' own production guards

The plaintext acceptance above covers the gateway-to-backend HTTP hop and the NATS,
Redis and PostgreSQL connections. It does not cover the Go services' production
guards. [ADR-058](ADR-058-production-internal-tls.md) runs the gateway, ws-hub and
file-processor in production mode on Compose, with TLS for gateway-to-file-processor
gRPC, Temporal, OTLP and the S3 store, from a private CA the operator issues. The
development, test and live stacks stay plaintext and non-production.

## Addendum 2026-12-30: dedicated backend and outbox-worker metrics ports in Helm

Decision (owner, 2026-12-30): in Kubernetes, the backend server and outbox
worker expose dedicated scrape-only metrics ports (`9104` and `9105` by default)
reachable only from pods matching `networkPolicy.prometheus`, with no Service
port. The backend Deployment runs `--workers "1"` per pod so scraped metrics
represent the whole pod (horizontal scaling uses replicas/HPA). To keep capacity
unchanged relative to two workers per pod, backend replicas are doubled (`4`
default, `4..16` for HPA/KEDA/hibernation, staging `4..12`) and per-pod
resources are adjusted (`125m`/`384Mi` requests, `1000m`/`768Mi` limits), so
total server processes, total memory and CPU requests, and maximum per-process
database connections stay unchanged. Docker Compose retains its existing
behavior unchanged.
