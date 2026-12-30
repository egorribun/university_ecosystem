# University Ecosystem Helm chart

This chart supports local development through `values.yaml` and a fail-closed,
production-like staging overlay through `values-staging.yaml`. The staging file
contains no credential material. Every `REQUIRED_*` marker must be replaced by
the release pipeline; Helm deliberately refuses to render while any marker is
unresolved.

## Staging prerequisites

Use the `university-ecosystem` namespace so the installed Kyverno and Pod
Security policies apply. Before rendering or installing the application:

1. Install pinned and healthy ingress, cert-manager, External Secrets, and
   Metrics Server controllers. Install KEDA only when `keda.enabled=true`.
2. Push signed, scanned images to an approved registry. Resolve every
   `REQUIRED_SHA256_DIGEST` to the verified `sha256:<64 lowercase hex>` digest;
   set `global.imageTag` to the exact Git SHA used to build those images.
3. Reconcile the existing Secrets below and validate names and key presence
   without printing values.
4. Make PostgreSQL 17 or newer (a database migration refuses an older server),
   S3 object storage, OTLP, and SpiceDB (and Temporal when
   `fileProcessor.enabled=true`) reachable over their production TLS contracts and permit the exact egress in
   NetworkPolicy.
5. Replace the required ingress hosts, verify DNS, and wait for the referenced
   TLS certificate to become Ready.

The backend receives `APP_BASE_URL`, `FRONTEND_ORIGIN` and `FRONTEND_ORIGINS`
from the first ingress host (`https://<ingress.hosts[0].host>`), so emailed
password-reset and email-change links and the API CORS allow-list point at the
public frontend. `backend.config.frontendOrigin` may override the derived value
in development; staging and production fail rendering unless it is empty or
equal to the ingress origin.

`backend.config.campusTimezone` renders `CAMPUS_TIMEZONE` for the backend and
both workers (the reminder worker reads lesson times in it). It is empty by default, which keeps the application default
`UTC`; `.github/scripts/deploy-helm.sh` sets `Europe/Moscow` for production
releases only.

`backend.config.mvpTenantId` renders `MVP_TENANT_ID` for the backend and both
workers, with the Compose semantics of ADR-053. It is empty by default,
which means unset: no default tenant is selected and tenant row-level security
stays fail-closed. A non-empty value must be a canonical hyphenated UUID, and the
schema rejects anything else, including whitespace-only text. The chart does not
create the `tenants` row; the named organization must already exist and be
active. Staging and production reject `backend.env`, so pass the value with
`--set-string backend.config.mvpTenantId=<uuid>`. `.github/scripts/deploy-helm.sh`
does this from its `MVP_TENANT_ID` environment variable, which the deploy workflow
fills from the GitHub Environment variable of the same name. For a production
release the script stops before any Helm call when it is missing or not a canonical
UUID, and elsewhere it prints a warning and leaves the chart value empty.

`fileProcessor.enabled` is `false` by default. The file processor needs a
Temporal server, so enable it only where one is reachable (`--set
fileProcessor.enabled=true`; `.github/scripts/deploy-helm.sh` does this for
staging and production and takes `TEMPORAL_HOST`). While it is off, the chart
renders no file processor workload, the gateway reports ready without it, and
`POST /api/v1/files/process/sync` (server-side image resize, used by no page of
the site) answers `503 {"error":"file_processing_disabled"}`.

`backend.probeHostHeader` sets the `Host` header of the backend's three kubelet HTTP
probes. It is empty by default, which keeps the kubelet's own Host (the pod IP) and
renders the manifests exactly as before. An API that validates Host headers
(`ALLOWED_HOSTS` set) answers that Host with 400, so a deployment that sets it also
sets this value to one of the listed hosts, for example `localhost`. It has no effect
when `internalHttpMTLS.enabled` is true, because those probes run inside the pod.

The dependency trust boundary is deliberately narrow: the cache-compatible
Redis image must render as `docker.io/redis:7.4.11-alpine`, its metrics sidecar as
`docker.io/oliver006/redis_exporter`, and NATS as `docker.io/nats`. The cache is
packaged by the first-party `redis` wrapper chart at version `0.1.0`, which retains
the established Redis Service and PVC identities. NATS uses the NATS-maintained
chart at version `2.15.0`. Staging and production require immutable digests,
`imagePullPolicy: Always`, and `global.security.allowInsecureImages=false`; registry
mirrors and repository substitution fail rendering. Digest and repository
pinning establish the currently implemented artifact identity boundary.
Independent signature and attestation verification must not be claimed until
reviewed signer roots and attestation policies are configured.

For any release that adopts the cache Redis UID change, run Redis, exporter, and init
containers as UID `10001` with GID `1001` and pod `fsGroup: 1001`, while preserving the
existing Redis claim name, `/data` mount, Service identities, and retention policy. The
exporter password-file init must reuse the exact resolved backend image and write the
exporter JSON password file to a memory-backed volume mounted read-only; it uses the
existing `redis-credentials/redis-password` Secret, adds no Secret key or ExternalSecret
contract, and leaves existing Redis probes unchanged. Before rollout against retained
data, require a protected PVC backup with demonstrated restore, RDB/AOF read-write and
restart checks through `1001:1001 -> 10001:1001 -> 1001:1001`, and a representative
cluster check that the target StorageClass/CSI driver honors `fsGroup`. A
Docker/POSIX-volume test does not prove live-PVC or CSI compatibility and must not be
reported as such.

When backups are enabled, `backup.postgresImage` and
`backup.s3ClientImage` must also use `repository@sha256:<digest>` and are
pulled with `Always`. Staging and production deliberately reject arbitrary
`backend.env`, `outboxWorker.env`, `notificationsWorker.env`, subchart `extraEnvVars`, sidecars,
initContainers, `extraDeploy`, and unreviewed helper containers. Add a typed,
reviewed chart field backed by an existing Secret instead of using those
escape hatches. Kubernetes Secret resource names must be DNS-1123 compliant;
Secret data keys retain the separate Kubernetes key syntax.

WS Hub is a first-party Helm workload, not an independently patched
Deployment. The release pins `wsHub.image.digest`, annotates its pod template
with the exact source SHA, and atomically owns its Deployment, Service, HPA,
PDB, ServiceAccount, ingress route, and NetworkPolicy. Its internal secret
(`ws-hub-internal-secret`, used for `WS_HUB_INTERNAL_SECRET_FILE` and
`INTERNAL_AUTH_TOKEN_FILE`) comes from `university-application` (it mounts no JWT
keys and verifies no tokens: a one-time ticket admits each WebSocket); Redis and
NATS endpoints/tokens come
from `university-connections`. `/ws/ticket` terminates at the gateway and
`/ws/chat` terminates at WS Hub on port 8081.

Every pod template the chart renders (all Deployments, the migration Job and the
partition-maintenance and backup CronJobs) sets `enableServiceLinks: false`, and
so do the NATS and Redis subchart pods. Kubernetes would otherwise inject
`<SERVICE>_PORT=tcp://...` and `<SERVICE>_SERVICE_HOST` variables for every Service
of the namespace, which can collide with application settings of the same name.
No component reads those variables; address dependencies through explicit
settings.

Certificate issuer scope is typed. Staging must set `ingress.issuer.kind` to
`Issuer`, producing only the namespaced `cert-manager.io/issuer` annotation.
Production must set it to `ClusterIssuer`, producing only
`cert-manager.io/cluster-issuer`. Do not inject either annotation through the
free-form ingress annotation map.

## Envoy Gateway API preview (fail-closed)

`gatewayApi.enabled` defaults to `false`. Setting it to `true` currently makes
Helm rendering fail with an explicit parity diagnostic; the ordinary Ingress
path remains the only deployable chart path. A self-attested values flag was
removed because it could not prove that the necessary Envoy policies or their
runtime dependencies existed.

The unresolved Ingress contract is concrete: `50m` request bodies, `50`
requests/second with a `5x` per-client burst, and `20` concurrent connections
per client. Envoy Gateway `v1.9.5` does not provide a drop-in policy combination
for those semantics:

- The chart renders local `BackendTrafficPolicy` entries with
  `sourceCIDR.type: Distinct` for IPv4 and IPv6, but Envoy Gateway v1.9.5 does
  not support distinct matching for local rate limits. Do not treat these
  entries as a per-client limit: local counters are per proxy and per route.
  `RateLimitValue` exposes requests and a time unit but no burst field, so this
  policy does not implement the ingress-wide 50/250 contract. A global
  source-CIDR limit needs separately configured Envoy rate-limit service
  infrastructure and a datastore.
- `gatewayApi.clientIPDetection` deliberately defaults to an empty map. Before
  enabling this preview, the operator must select `directSourceIP` for a
  source-preserving L4 path, or `xForwardedFor` with the real trusted-hop count
  or trusted proxy CIDRs. The chart does not guess the external load-balancer
  chain, and it rejects activation without exactly one source mode.
- The chart passes `gateway.config.rateLimitRps` (default `100`) and
  `gateway.config.rateLimitBurst` (default `200`) to the Go Gateway. These
  application limits do not establish the ingress-wide 50/250 per-client
  contract: the edge and Go Gateway have separate counters, and forwarded
  client identity depends on the explicitly configured trusted-proxy chain.
- `ClientTrafficPolicy.connection.connectionLimit` limits a Gateway or listener
  per Envoy proxy, not each client. Setting it to 20 would cap the whole listener
  and conflict with the 1,000-connection WebSocket acceptance target.
- Envoy Gateway `v1.9.5` supports `BackendTrafficPolicy.requestBuffer` targeted
  at an `HTTPRoute`, and rejects a request above its configured limit with 413.
  The dormant chart template isolates `/api/v1` on its own route and attaches
  the fixed `50Mi` limit there, preserving the Go Gateway as the HTTP/auth and
  gRPC-dispatch owner. `/ws` and `/.well-known`
  remain outside that body-buffer policy. The filter fully buffers each request
  before forwarding it; the externally managed Envoy data plane has no accepted
  concurrent-buffer memory budget, and this route does not prove the existing
  ingress-wide 50 MiB cap on every other path. The backend ASGI middleware's
  50 MiB cap does not replace an edge limit.

The chart therefore still blocks full Gateway API rendering. In addition to the
body-limit scope and data-plane memory budget above, it needs a non-spoofable
per-client rate and burst policy and a safe per-client connection policy, each
covered by rendered contracts. No manual override exists. Route values continue
to assign API/auth traffic to the Go Gateway, public JWKS to the backend,
`/ws/ticket` to the Go Gateway, and `/ws/chat` to ws-hub. The backend has no
GraphQL route.

This review uses the pinned [Envoy Gateway v1.9 request-buffering](https://gateway.envoyproxy.io/v1.9/tasks/traffic/request-buffering/),
[local-rate-limit](https://gateway.envoyproxy.io/v1.9/tasks/traffic/local-rate-limit/),
[global-rate-limit](https://gateway.envoyproxy.io/v1.9/tasks/traffic/global-rate-limit/),
[connection-limit](https://gateway.envoyproxy.io/v1.9/tasks/traffic/connection-limit/),
[ClientTrafficPolicy API](https://gateway.envoyproxy.io/v1.9/api/extension_types/),
and [v1.9.5 release notes](https://gateway.envoyproxy.io/news/releases/notes/v1.9.5/).

## Mail and Web Push

The API will not start in staging or production without a mail server, and both
the API and the outbox worker send mail. Declare it in values:

```yaml
smtp:
  host: smtp.example.org
  port: 587            # the NetworkPolicy opens exactly this port
  security: starttls   # or ssl; "none" is refused outside development
  user: university-mailer
  from: "University <no-reply@university.example.org>"
  egressCIDRs: ["192.0.2.25/32"]
```

A relay inside the cluster is named by `smtp.namespaceSelector` and
`smtp.podSelector` instead of `smtp.egressCIDRs`. Staging and production refuse
to render without `smtp.host` and `smtp.from`, and any environment refuses a host
whose peer is not declared. The password of `smtp.user` is the `smtp-password` key
of `applicationSecrets.existingSecret`; the chart does not take it as a value, so a
chart-owned Secret cannot authenticate. Leave `smtp.user` empty for a relay that
needs no login.

Web Push is off while `webPush.publicKey` is empty. To turn it on, set
`webPush.publicKey` and `webPush.subject` (`mailto:…` or `https://…`; required in
staging and production) and put the private key in the `vapid-private-key` key of
the application Secret. The API signs test and broadcast pushes, the outbox
worker delivers them, and the notifications worker checks that both keys are
configured before scheduling push reminders, so all three mount the key.

`.github/scripts/deploy-helm.sh` fills these values from `SMTP_HOST`,
`SMTP_PORT`, `SMTP_SECURITY`, `SMTP_USER`, `MAIL_FROM`, `SMTP_EGRESS_CIDRS`,
`VAPID_PUBLIC_KEY` and `VAPID_SUBJECT`; a staging or production release stops
without `SMTP_HOST` and `MAIL_FROM`.

## Existing Secret contract

`university-application` must contain:

- `jwt-secret`, `jwt-rsa-private-key`, `jwt-rsa-public-key`; <!-- pragma: allowlist secret -->
- `internal-hmac-secret`, `ws-hub-internal-secret`, `csrf-hmac-secret`; <!-- pragma: allowlist secret -->
- `spicedb-preshared-key`;
- `audit-log-secret`, `idempotency-hmac-secret`; <!-- pragma: allowlist secret -->
- `token-hmac-secret`;
- `mfa-totp-encryption-keys`;
- `mfa-email-otp-hmac-keys`, `mfa-email-otp-active-hmac-key-id`;
- `mfa-email-delivery-keks`, `mfa-email-delivery-active-kek-id`;
- `mfa-trusted-device-hmac-keys`, `mfa-trusted-device-active-hmac-key-id`;
- `minio-access-key`, `minio-secret-key`, and `temporal-api-key`;
- `smtp-password` when both `smtp.host` and `smtp.user` are set, and `vapid-private-key` when
  `webPush.publicKey` is set (see [Mail and Web Push](#mail-and-web-push)).

`university-connections` must contain `database-url`, `migration-database-url`,
`notifications-database-url`, `redis-backend-url`, `redis-gateway-url`,
`rate-limit-storage-uri`, `redis-revocation-url`, `nats-url`, and `nats-auth-token`.
`redis-credentials` must contain `redis-password`.

`database-url` is the runtime `ue_app` login (`NOSUPERUSER NOBYPASSRLS`, DML grants
only, no `ue_rls_bypass` membership) used by the backend and outbox worker, so the
tenant row-level-security policies apply to every request. `migration-database-url`
is the schema-owner `ue_migrator` login. Only the migration Job and the
partition-maintenance CronJob project it, and the chart fails rendering when the two
keys are equal. The chart does not create these roles; provision them with the same
grants as `infrastructure/postgres-roles/`.

`notifications-database-url` is the `ue_worker` login, a `ue_rls_bypass` member,
because the schedule-reminder scan spans tenants: the `ue_app` login would match no
row and fail silently. Only the reminder worker projects it, and the chart fails
rendering when its key repeats the runtime, migration or rate-limit key.

## Scheduled reminders

`notificationsWorker` (on by default) runs `python -m app.workers.notifications`
from `backend.image`, as Compose does. It writes reminder notifications and their
outbox events; the outbox worker delivers them. A push is queued only where both
Web Push keys are configured, so with `webPush.publicKey` this pod gets them too,
although it sends nothing. The chart always runs exactly one
pod and replaces it with the `Recreate` strategy; there is no replica setting.
The pod becomes Ready only after a successful scan, so a wrong database login
fails the rollout, and it is restarted when the scan loop stops for 15 minutes.
It reaches only PostgreSQL, the OpenTelemetry collector and DNS, and Prometheus
scrapes its port 9101. The settings it cannot start without (application secrets,
rate-limit URI, NATS token) are mounted although the scan does not use them.

Before upgrading an existing release, add `notifications-database-url` to the
connection Secret, or set `notificationsWorker.enabled=false`.

After the partition-maintenance CronJob has created and pruned the partitions, it
takes away the privileges that `ue_app` and `ue_worker` must not hold on the audit,
event, tenant and migration-ledger tables. If one stays, the run exits 1, logs
`Partition maintenance failed: runtime grants cannot be narrowed` and
`PartitionMaintenanceJobFailed` fires. The partitions were maintained, but the wide
grant remains until you act:

- `these stay: ...` names each login and table. Remove the role membership, the
  superuser attribute or the grant from another role that gives the privilege.
- `this runs as the runtime login` means `migration-database-url` holds a runtime
  login. Point it at `ue_migrator`.

Then start a run with `kubectl create job --from=cronjob/<fullname>-partition-maintenance`
and a new Job name, check that it completes, and delete the failed Job so that the
alert clears.

The backend rate limiter is explicitly configured to use Redis through the
`rate-limit-storage-uri` key (or the key selected by
`connections.rateLimitStorageURIKey`). Provision this as a dedicated rate-limit
connection for logical database 1 with the Redis ACL/credential policy required
by the application. Do not point it at the DB 0 backend-cache or DB 3 gateway
connection key. The chart only projects this externally managed URI; it does
not create Redis users, ACLs, databases, or the Secret. If the Redis service
cannot provide an appropriate dedicated identity/keyspace, provision a separate
Redis endpoint and put its URL in this key. Missing Secret keys fail closed at
Pod startup.

The backend, both workers, the migration Job, gateway, ws-hub, and file-processor
consume their existing Kubernetes Secret values through projected files. Each
workload projects only the exact keys it consumes under
`/run/secrets/<secret-name>/<key>`; the volume mount is read-only and its file
mode is `0440`. The workload's `*_FILE` settings point to these paths. The
backend's `JWT_PRIVATE_KEY_PATH` points to its private-key file under the same
mount. A configured file that is missing or invalid causes startup to fail; the service
does not fall back to a plain environment value. Existing plain environment
settings remain supported by Compose. Processes load file values at startup, so
secret rotation uses the deployment workflow's controlled restart and rollout.

When the KEDA PostgreSQL scaler is enabled, its `TriggerAuthentication` reads
the key configured by `connections.kedaPostgresqlURLKey` from
`connections.existingSecret` with the scaler parameter `connection`.

With `keda.enabled=true`, the NATS scalers read the monitoring port of the
in-chart NATS, which takes no credential. The chart admits the KEDA operator on
NATS 8222 only. `keda.operator.namespaceSelector` and `keda.operator.podSelector`
name it (by default the namespace `keda` and the pod label `app=keda-operator`);
change them when KEDA is installed elsewhere. The backend scaler needs at least
one trigger: with `keda.backend.natsJetstream.enabled=false` and no hibernation
of the backend the chart refuses to render.

The backend upload path is explicitly S3-compatible in staging and production:
`backend.config.storageBackend` must be `s3` or `minio`, the bucket must be
non-empty, the endpoint must use HTTPS, and `storageS3BaseURL` must be the
validated same-origin `/api/v1/img` delivery route. Staging uses it so public images
are read by the backend without granting public access to the S3 bucket.
The access key and secret key are
loaded from `minio-access-key` and `minio-secret-key` in
`applicationSecrets.existingSecret`; never place them in Helm values.
The Compose stacks run SeaweedFS
([ADR-042](../../docs/adr/ADR-042-seaweedfs-default-object-storage.md)); the
chart consumes external object storage. When moving existing objects from
MinIO to another S3 provider, follow
[`docs/runbooks/s3-seaweedfs-cutover.md`](../../docs/runbooks/s3-seaweedfs-cutover.md)
and retain the old data until inventory, private-access, URL, and
backup-restore gates pass.

The API and the outbox worker read and delete the same objects, so the chart
gives both the same `STORAGE_*` settings and S3 key files. Their NetworkPolicies
follow `backend.config.storageS3EndpointURL`: an in-cluster service (a single-label
host, or one under the release namespace) must name its port in the URL and is
reached only on the pods labelled `app.kubernetes.io/name=minio`; an external
endpoint must use TCP 443, which the public HTTPS rule already covers.

When `fileProcessor.config.minioEndpoint` names an endpoint outside the release
namespace, the chart requires owner-verified TCP/443 CIDRs in
`networkPolicy.fileProcessorHTTPSEgress.egressCIDRs` and refuses to render
without them. The in-cluster MinIO service must use port 9000. CIDR prefixes
must be /8 to /32 for IPv4 and /16 to /128 for IPv6.

JWT consumers share one explicit contract. The backend signs RS256 tokens with
the audience from `gateway.config.jwtAudience` and the canonical issuer from
`global.jwtIssuer`; the file processor receives the same values as
`FP_JWT_AUDIENCE` and `FP_JWT_ISSUER` and rejects tokens with a different
issuer, audience, algorithm, or required security claims. Keep the issuer
stable for an environment (the release script derives it from the HTTPS API
host) and treat it as non-secret configuration. Revoked token JTIs and
capability replay nonces use the dedicated persistent revocation Redis
store, not the evictable application cache.

That store runs one replica with a PodDisruptionBudget of `minAvailable: 1`, so
`kubectl drain` stops at its node on purpose: while the store is away, signed-in
requests are refused. To drain that node, delete the budget
(`kubectl -n <namespace> delete pdb -l app.kubernetes.io/name=revocation-redis`),
drain, and wait until the store is ready again. The revocation-store step of the
next release creates the budget again.

In development (`internalHttpMTLS.enabled=false`), the gateway's `JWKS_ENDPOINT`
uses the in-cluster backend HTTP service so the local chart remains
self-contained. When `internalHttpMTLS.enabled=true` (mandatory in `production`,
optional in `staging`), `JWKS_ENDPOINT` uses
`https://<backend>:<port>/.well-known/jwks.json` over SPIFFE mTLS,
`/.well-known` routes through the gateway, and external TCP/443 JWKS egress is
not used. In `staging` with `internalHttpMTLS.enabled=false`, the chart derives
`JWKS_ENDPOINT` from the required HTTPS `global.jwtIssuer` plus
`/.well-known/jwks.json`, the API ingress routes that path directly to the
backend, and the gateway NetworkPolicy permits only TCP/443 to
`networkPolicy.gatewayJWKS.egressCIDRs` for this release JWKS fetch. This keeps
the signing-key transport encrypted without pretending that the backend's plain
ClusterIP port is a TLS endpoint.

The file processor's `FP_JWKS_URL` defaults to the in-cluster backend
`/.well-known/jwks.json` endpoint. It accepts only bounded `RS256` JWKS
documents, resolves every token by its exact `kid`, and atomically retains the
last-known-good key set when a refresh fails. `FP_JWKS_REFRESH_INTERVAL` is in
seconds (default `300`, maximum `86400`), and `FP_JWT_ACTIVE_KID` names the
static PEM fallback during startup (default `primary`).

`university-nats-config` must contain `nats-server.conf`. The NATS container
loads that Secret file with `--config /etc/nats-auth/nats-server.conf`.
The chart-generated ConfigMap is not the runtime configuration. This externally
managed file is the canonical NATS authentication contract: it must use the same token
stored as `nats-auth-token`, enable JetStream, set
`store_dir: /data/jetstream`, and define the intended cluster routes. The official
NATS chart mounts the existing `data` claim at `/data`; values therefore set
`config.jetstream.fileStore.dir: /data` and merge
`config.jetstream.merge.store_dir: /data/jetstream`. This keeps the
JetStream files at their existing path on the retained PVC. The chart uses an
existing Secret so the token never enters Helm release state.

Internal backend HTTP uses SPIFFE/SPIRE mTLS behind
`internalHttpMTLS.enabled`. The flag is off by default. `global.environment=production`
refuses to render unless it is `true`; staging stays opt-in. When enabled, the
values file must supply `internalHttpMTLS.trustDomain` and the five canonical
workload SPIFFE IDs (backend, gateway, frontend, ws-hub, and file-processor when
all are enabled) in that trust domain. The gateway, ws-hub, file-processor, and
the frontend `ssr-proxy` sidecar then call the backend over `https://` with their
SVIDs, and the backend admits only the exact client IDs. The public `/static` and `/.well-known` routes move from the
backend Service to the gateway, which relays them over mTLS. Any other public route
that still targets the backend makes the render fail. The gateway exempts anonymous
GET/HEAD reads under `/static/` from its per-IP limiter, as the backend does.
The internal mTLS rollout still needs a SPIRE staging run (SVID issuance and rotation, mTLS
handshake on each hop, and probe behaviour); render and unit proof do not replace it.

The internal gateway-to-file-processor gRPC boundary uses conventional mTLS.
`university-internal-grpc-gateway-client`,
and `university-internal-grpc-file-processor-server` must each contain `tls.crt`,
`tls.key`, and `ca.crt`, issued by the same dedicated trusted CA. The server
certificate DNS SAN must match `internalGrpcMTLS.serverName` and its only TLS
extended key usage is `server auth`. The gateway leaf is a `client auth`-only
certificate whose exact canonical SPIFFE URI SAN is set as
`internalGrpcMTLS.gatewayIdentityURI`. `internalGrpcMTLS.allowedClientURIs` must
contain exactly that value, and the two referenced Secret names must be distinct. The file processor first verifies
the client chain and EKU, then rejects a valid same-CA certificate unless its URI
SAN exactly matches that allowlist. The file-processor Pod mounts only its server
key and client CA. Its Kubernetes probes are TCP-only; gateway `/health/ready`
provides the end-to-end authenticated gRPC readiness check without placing a
second client private key in the server Pod.

TLS credentials are loaded once at process startup, so rotate both Secrets
with CA overlap and perform a controlled rollout restart of gateway and
file-processor before retiring the old CA. Never set `InsecureSkipVerify` or
`-tls-no-verify`.

Render `deploymentContract.enabled=true` separately to obtain the machine-
readable Secret names and required key sets; deployment validation checks that
contract against the existing Secrets. Keep it false in the installed release.

## Backend and outbox worker metrics

- `backend.metrics.port` (default `9104`) opens a dedicated scrape-only container
  port named `metrics` with `prometheus.io/*` annotations on the backend pods.
  It has no Service port and is admitted by `backend-policy` only from pods
  matching `networkPolicy.prometheus`; Prometheus is no longer allowed on the
  public backend port. The backend Deployment runs `--workers "1"` per pod so
  scraped metrics represent the whole pod (horizontal scaling uses replicas/HPA).
  To keep capacity unchanged relative to two workers per pod, the chart doubles
  backend replicas (`4` default, `4..16` for HPA/KEDA/hibernation, staging
  `4..12`) and halves per-pod CPU and memory requests (`125m`/`384Mi`, limits
  `1000m`/`768Mi`): total server processes (`4`, scaling up to `16` or staging
  `12`), total requests (`500m`/`1536Mi`), and maximum per-process database
  connections (`maxReplicas * 1 * (pool + overflow)`) stay the same, and the
  `backend` PodDisruptionBudget (`maxUnavailable: 1`) keeps at least 3 of 4 pods
  available during voluntary disruptions.
  Set `backend.metrics.port` to `null` (or omit it) to disable the listener;
  there is no separate boolean switch.
- `outboxWorker.metrics.port` (default `9105`) opens a dedicated scrape-only
  container port named `metrics` with `prometheus.io/*` annotations on the outbox
  worker pods. It has no Service port and is admitted by `outbox-worker-policy`
  only from pods matching `networkPolicy.prometheus`. Set
  `outboxWorker.metrics.port` to `null` (or omit it) to disable the listener;
  there is no separate boolean switch.
- `networkPolicy.prometheus` must define non-empty `namespaceSelector` and
  `podSelector` whenever any component using them is enabled, including
  `backend.metrics.port`, `outboxWorker.metrics.port`, `wsHub.metrics.port`,
  `fileProcessor`, `notificationsWorker`, `nats` with `config.monitor.enabled`,
  or `temporal.server` (fail-closed chart validation). When either selector is
  empty, `gateway` omits its port-9102 Prometheus ingress rule and
  `prometheus.io/*` scrape annotations.

## Migration Secret and ServiceAccount annotations

When the chart owns the application Secret (`applicationSecrets.existingSecret`
empty, development only), the migration Job runs before Helm has created that
Secret. The chart therefore renders a second Secret with only the keys the Job
reads, as a `pre-install,pre-upgrade` hook that is removed once the hooks have
succeeded.

`<component>.serviceAccount.annotations` (a map of strings; for `backend`,
`gateway`, `frontend`, `wsHub`, `fileProcessor`, `outboxWorker`,
`notificationsWorker`, `backup` and `partitionMaintenance`) is copied to that
component's ServiceAccount, for example
`eks.amazonaws.com/role-arn` for an IAM role. No other ServiceAccount field can be
set from values.

## Safe render and release sequence

Start from a clean, verified exact-SHA checkout and a database snapshot. The
chart requires `global.environment` (`development`, `staging`, or `production`)
and deliberately has no default; set it explicitly in every values file or
render command. Static contract renders should name `development`; release
values must name their actual environment. The dependency archives are committed
under `charts/`; supply the remaining required values from an ephemeral values
file or CI environment; do not put secrets on the command line.

```powershell
helm lint charts/university-ecosystem --strict `
  --values charts/university-ecosystem/values-staging.yaml `
  --values .staging-resolved-nonsecret-values.yaml
helm template university charts/university-ecosystem `
  --namespace university-ecosystem `
  --values charts/university-ecosystem/values-staging.yaml `
  --values .staging-resolved-nonsecret-values.yaml
```

Run schema validation, kubeconform, Kyverno policy tests, and a server-side dry
run against the rendered output. The release is admissible only when all images
are digest pinned, all containers use `Always`, all resources have CPU/memory
limits, no inline Secret is rendered, and policy reports contain no failures.

Upgrading from 1.0.x: the migration Job and the partition-maintenance CronJob now
reach TCP 5432 only on pods labelled `app.kubernetes.io/name=postgresql`, as the
backend does; before, they reached any address. With a database outside the
cluster, let your own NetworkPolicy that admits it also select the pods labelled
`app.kubernetes.io/component=migration` and
`app.kubernetes.io/component=partition-maintenance` before you upgrade, or the
pre-upgrade migration Job cannot connect and the upgrade fails. The new reminder
worker needs the same for `app.kubernetes.io/component=notifications-worker`, or
it never becomes ready.

After the migration preflight and backup gate:

```powershell
helm upgrade --install university charts/university-ecosystem `
  --namespace university-ecosystem `
  --values charts/university-ecosystem/values-staging.yaml `
  --values .staging-resolved-nonsecret-values.yaml `
  --rollback-on-failure --wait=legacy --wait-for-jobs --timeout 15m --history-max 10
```

Gate the rollout on migration success, Deployments and StatefulSets becoming
ready, bound PVCs, working HPA metrics, a Ready TLS Certificate, zero failed
Kyverno reports, and end-to-end HTTPS/API/WebSocket/gRPC smoke journeys.

Record the previous Helm revision, image digests, and database snapshot before
upgrade. If migrations remain backward compatible, roll back with:

```powershell
helm rollback university <revision> --namespace university-ecosystem `
  --wait=legacy --timeout 15m
```

Helm rollback cannot undo a database migration. For an incompatible schema, drain
traffic, downgrade the database with the new image, and only then roll back the
application. Restoring the database snapshot is the last resort: everything
written after it is lost. Do not use uninstall or PVC deletion as a rollback
mechanism. A release that still runs 1.0 needs
[its own procedure](../../docs/DEPLOY.en.md#upgrading-a-running-helm-release-from-10),
both to upgrade and to go back.

## In-chart Temporal server

`temporal.server.enabled` is off by default; with it off, Temporal stays external
and `fileProcessor.config.temporalHost` names it. When on, the chart runs the
Temporal server of the Compose stack, with the same images, digests,
`config.yaml`, entrypoint and namespace script (`files/temporal/` holds byte
copies; a contract test keeps them equal):

- a `pre-install,pre-upgrade` hook Job that creates and updates both schemas;
- one server pod with all Temporal services (JWT authorizer, frontend TLS), and
  its `namespace-init` sidecar; the pod is Ready once namespace `default` is
  verified. It stays at one replica without a PodDisruptionBudget, because the
  services advertise loopback membership, so an upgrade or drain interrupts it;
- the Service `temporal:7233`, reachable only by the file processor, and metrics
  on 8000 for Prometheus. Temporal UI is not deployed.

Before enabling it:

1. Create the role `ue_temporal` and the databases `temporal` and
   `temporal_visibility` on an external PostgreSQL
   (`infrastructure/postgres-roles/`), and set `temporal.server.database.host`
   along with `temporal.server.database.egressCIDRs` (or both
   `namespaceSelector` and `podSelector` for an in-cluster PostgreSQL) so the
   NetworkPolicies name the database peer.
   The server and the schema Job use TLS and check the certificate against that
   host name (`database.tls`). For a private CA put it in the Secret of step 2
   and name its key in `database.tls.caKey`; empty means the system roots.
   `staging` and `production` refuse to render without TLS and the check. Only a
   development installation may switch them off. There is no separate server
   name setting: Temporal v1.30.7 ignores one for PostgreSQL.
2. Name a Secret in `temporal.server.existingSecret` with `db-password`,
   `tls.crt` and `tls.key` (certificate for the DNS name `temporal`), `ca.crt`
   (its CA, which the file processor trusts) and `jwks-ca.crt` (CA of the JWKS
   endpoint). `db-password` may not contain spaces, quotes or `[ ] | & \`.
3. Set `temporal.server.jwks.url` to an https URL that serves the backend's
   `/.well-known/jwks.json`, and `jwks.egressCIDRs` to its addresses. The chart
   has no TLS listener for it.
4. For the first install, provide `profile.toml` in the Secret
   `temporal.server.namespaceInit.adminProfileSecret` (required even later, when the Secret
   itself may be absent): a `[profile.default]`
   table with `address = '127.0.0.1:7233'`, `namespace = 'default'` and an
   `api_key` with `default:admin` that lives five minutes. Later starts verify
   the namespace with the worker token `temporal-api-key` alone.
5. Set `fileProcessor.enabled=true` (the server has no other client, and the
   render fails without it), `fileProcessor.config.temporalHost=temporal:7233`
   and `temporalTLSDisabled=false`. Callers present no client certificate: the JWT
   authorizer identifies them, as in `docker-compose.prod-tls.yml`.

Things to know before and after the first start:

- `numHistoryShards` (default 512) is fixed by the first start. Another value
  needs a new, empty Temporal database. Temporal's
  [small deployment guide](https://docs.temporal.io/self-hosted-guide/small-deployment)
  sets 512 for a small production service; 4, which Compose uses, is meant for
  development. With 512 shards, the server used about 297 MiB after 600 workflow starts
  (request 384 MiB, limit 1 GiB); no load test with workers has run.
- The file processor's token and the admin token are signed with the backend's
  RS256 key, the key that also signs user sessions. Whoever holds that key is a
  Temporal administrator, as in Compose.
- The Service name `temporal` is fixed (certificate and configuration name it),
  so one namespace holds one release with this server and no other Service of
  that name.
- Minting, expiry, rotation and restarts:
  [Temporal network access](../../docs/runbooks/temporal-network-access.md#tokens-and-restarts-in-the-helm-chart).

`k8s/external-secrets/temporal/` holds the two `ExternalSecret` manifests. No
live cluster has run this server.

## Frontend SSR over SPIFFE mTLS

With `internalHttpMTLS.enabled` the frontend pod runs `/ssr-proxy` from the gateway
image and `internalHttpMTLS.frontendSpiffeID` is required. The gateway image must
contain the binary: the v1.0.1 images do not. Live SPIRE issuance and rotation are
not yet proven (ADR-052).
