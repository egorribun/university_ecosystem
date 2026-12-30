# Frontend and media deployment

_[Russian version](DEPLOY.md) · [English version](DEPLOY.en.md)_

## Environment variables

- Before building the frontend, set `VITE_BACKEND_ORIGIN` (for example via `frontend/.env.production`).
- The interactive map uses MapLibre and OpenFreeMap; no constructor key is required. It needs network access to load.
- The `.env.example` file is a template only: required passwords and keys intentionally have no insecure fallback values. For a complete local launch, use PowerShell 7 and run `.\start-docker.ps1 -Build`; the bootstrapper creates and synchronizes `.env`/`.env.docker`. Never commit populated files.
- All variables prefixed with `VITE_` are inlined into the code during `npm run build`; changing them after the build has no effect.
- During CI/CD export `SERVICE_VERSION` (or `APP_VERSION`) before launching containers to propagate the build identifier to OpenTelemetry (`service.version`). The frontend build automatically reuses these variables — alongside common CI commit identifiers such as `SOURCE_VERSION`, `VERCEL_GIT_COMMIT`, or `GITHUB_SHA` — when `VITE_APP_RELEASE` is not explicitly provided.
- Set `VITE_APP_RELEASE` to forward the release identifier to Sentry. Values are embedded at build time.
- To enable client-side error monitoring, set `VITE_SENTRY_DSN` and, if needed, `VITE_ENVIRONMENT`. The SDK does not activate automatically in dev builds.
- The frontend logger (`src/app/logger.ts`) automatically sends `logError`/`logWarning` to Sentry and mirrors the output in the console. Unhandled `Promise`/`axios` errors are captured by global handlers (`initGlobalErrorHandlers()` is invoked in `src/main.tsx`).
- For separate Web Vitals diagnostics, set `VITE_ENABLE_WEB_VITALS=true` at build time and optionally provide `VITE_WEB_VITALS_ENDPOINT`; without an endpoint, nothing is logged to the console in production builds (`logDebug` is dev-only and Web Vitals is disabled in dev). The canonical MVP release image disables collection with `VITE_ENABLE_WEB_VITALS=false`.
- Field Core Web Vitals (field CWV) are outside the MVP: acceptance does not use
  external staging/production or measurements from physical devices, and the
  canonical release frontend does not enable field collection. MVP performance
  acceptance uses local Lighthouse/CI checks and current Compose/Core checks.
  Full published-image kind acceptance remains planned for v1.1 and is not
  current certification evidence. The repository has no field CWV intake or
  certification.
- A production run of `deploy.yml` requires a successful staging run of the same
  workflow for the same commit and the same images: pass its
  `staging-deploy-run-id` and `staging-deploy-run-attempt`. Its
  `Deploy to staging` job of that attempt must have completed no more than
  72 hours before the production check, by the time the GitHub API records;
  otherwise deploy to staging again.
- Production browser traffic to the frontend, API, and asset routes must use HTTPS so browsers do not block mixed content from `/static` or `/storage`. The supported local full-Compose stack intentionally serves the app at same-origin `http://localhost` through Caddy on port 80; this HTTP exception is for local development only.
- To limit requests, configure the backend with `RATE_LIMIT_STORAGE_BACKEND` and `RATE_LIMIT_STORAGE_URI`. The `redis` backend and a URI supplied from a protected store through environment variables enable shared storage for middleware and sensitive endpoints; keep credentials out of URLs and shell history. For single-process development/testing, set `RATE_LIMIT_STORAGE_BACKEND=memory` and `RATE_LIMIT_STORAGE_URI=memory://`. Staging and production require `RATE_LIMIT_STORAGE_BACKEND=redis` with a valid Redis URI; memory mode is rejected during settings validation.
- Session revocation must use one shared, dedicated store across services: the backend, gateway, and ws-hub use only `REVOCATION_REDIS_URL`. The supported Compose and Helm topology provisions a separate Redis/Valkey process with AOF, persistent storage, and `maxmemory-policy noeviction`; neither the cache (`CACHE_REDIS_URL`) nor the rate-limit Redis (backend `RATE_LIMIT_STORAGE_URI`, DB 1; gateway `REDIS_URL`, DB 3) is authoritative security state. Reusing a cache/rate-limit process is unsupported because evicting `revoked:jti:*` could make a revoked JWT valid again.
- Control the object-storage health probe with `HEALTH_STORAGE_PROBE_ENABLED` (run a write/delete check when set to `true`) and `HEALTH_STORAGE_PROBE_MIN_INTERVAL_SECONDS` (cache probe results between intervals). When disabled, the probe uses cheap bucket/list calls when available, which is friendlier to external providers.
- Docker Compose has a production override (`docker-compose.prod.yml`) that marks secrets as mandatory. [Production Compose deployment](#production-compose-deployment-single-host) lists every required input, host file and equality between secrets and `.env` values, with commands that create them:
  - Provision every file-backed secret required by the `secrets:` section of `docker-compose.prod.yml`; that section lists the complete set of mandatory `*_SOURCE_FILE` inputs.
  - Keep the three database credentials separate: `DATABASE_URL_SOURCE_FILE` supplies the backend/outbox `ue_app` login, `NOTIFICATIONS_DATABASE_URL_SOURCE_FILE` supplies the notifications `ue_worker` login, and `MIGRATION_DATABASE_URL_SOURCE_FILE` supplies the `ue_migrator` login only to migrations. The corresponding `UE_APP_DB_PASSWORD_SOURCE_FILE`, `UE_WORKER_DB_PASSWORD_SOURCE_FILE`, and `UE_MIGRATOR_DB_PASSWORD_SOURCE_FILE` must match their URL credentials: URL-encode passwords in connection URLs, but keep the original passwords in the role-password files. Bootstrap also requires the separate `UE_SPICEDB_DB_PASSWORD_SOURCE_FILE` and `UE_TEMPORAL_DB_PASSWORD_SOURCE_FILE`.
  - Set the non-secret `MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID` directly. The TOTP ring and active ID are delivered to backend and migrations; non-auth workers stay keyless.
  - Also set directly the non-secret `MFA_EMAIL_OTP_ACTIVE_HMAC_KEY_ID`, `MFA_EMAIL_DELIVERY_ACTIVE_KEK_ID`, and `MFA_TRUSTED_DEVICE_ACTIVE_HMAC_KEY_ID` (each names an entry of its file-backed ring) and the outbound mail settings `SMTP_HOST`, `SMTP_USER`, and `MAIL_FROM` (`SMTP_PORT` defaults to 587, `SMTP_SECURITY` to `starttls`). The backend receives the CSRF key, all three MFA rings, and SMTP; the outbox worker receives only the email delivery ring and SMTP, because it sends MFA email.
  - Provide the RS256 signing key as `./.secrets/jwt_rs256.pem` (mounted at `/app/.secrets/jwt_rs256.pem`; the gateway and the file-processor (Temporal only) fetch the public keys from `http://backend:8000/.well-known/jwks.json`; the file-processor also reads the matching `./.secrets/jwt_rs256.pub.pem` as a fallback). The backend runs as UID 10001, so the private key must be readable by that user (for example owner `10001` with mode `0400`). Outside development the backend stops at startup with `Failed to load JWT_PRIVATE_KEY_PATH` when the file is missing or unreadable, and `/health/ready` reports 503 while the signing key is unavailable.
  - Provide the bootstrap PostgreSQL password file through `POSTGRES_PASSWORD_SOURCE_FILE`. Runtime URL secrets use `pgbouncer:5432`; the migration URL uses `postgres:5432` directly, never the transaction pooler. Never give runtime services the migrator or bootstrap credentials.
  - Set `PUBLIC_HOSTNAME` to the public host name (no scheme or port). Caddy serves it, and the backend host check (`ALLOWED_HOSTS`) accepts it together with the internal names `backend`, `caddy`, `localhost`, and `127.0.0.1`; Caddy and the gateway forward the public `Host` header, so any other public name gets 400.
  - Set `GATEWAY_TRUSTED_PROXIES` and `WS_HUB_TRUSTED_PROXIES` to Caddy's address on the `public` network (for example the `public` subnet `UE_PUBLIC_NET_SUBNET`, default `10.210.12.0/24`, or Caddy's own `/32` if you pin it). Without them the gateway and ws-hub would take Caddy for every client, so all users would share one rate-limit bucket (100 requests/s at the gateway, 120 WebSocket upgrades/minute at ws-hub). Rendering fails while either is unset. `TRUSTED_PROXIES` is the separate list for the backend.
  - Generate the internal TLS material and set `INTERNAL_TLS_SOURCE_DIR` (see [Internal TLS for production Compose](#internal-tls-for-production-compose)).
  - Then run `docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml up -d` with `FRONTEND_ORIGIN` and `FRONTEND_ORIGINS` set explicitly; the Go overlay is required because Caddy routes API and WebSocket traffic through gateway/ws-hub, and the TLS overlay is required because those services run in production mode (see [ADR-058](adr/ADR-058-production-internal-tls.md)).
  - The Compose file order matters: `docker-compose.prod-tls.yml` is the fourth file, right after `docker-compose.prod.yml`. Docker Compose 5.6 ignores `!reset` in the third and later `-f` file, so `docker-compose.prod-tls.yml` restates the Go services' environment with `!override` instead of removing variables. Optional overlays (`docker-compose.observability.yml`, `docker-compose.backup-alerts.yml`, `docker-compose.backup-offhost.yml`) must always be placed after `docker-compose.prod-tls.yml`; placing `docker-compose.observability.yml` before it drops `WS_HUB_METRICS_ADDR`.
- The Helm chart reads connections from the pre-created `university-connections` Secret (all required keys are documented in `charts/university-ecosystem/values.yaml`). The TOTP ring is an application Secret key used by backend and migration; its active key ID is a direct non-secret chart value. The two non-auth workers receive neither TOTP setting. In staging and production, set `applicationSecrets.existingSecret`; it must contain the listed JWT/RSA keys, independent HMAC/integration secrets, S3 credentials (the `minio-access-key`/`minio-secret-key` keys), and Temporal API key. Staging and production rendering reject plaintext S3, Temporal, gRPC, and OTLP so unsafe configuration never reaches the cluster or Helm release state.
- Outgoing mail on Kubernetes: the backend and the outbox worker take the server from `smtp.host`, `smtp.port` (587), `smtp.security` (`starttls` or `ssl`), `smtp.user` and `smtp.from`; staging and production refuse to render without a host and a sender. The password of `smtp.user` is the `smtp-password` key of the application Secret, never a chart value. Name the mail server for the NetworkPolicy: its addresses in `smtp.egressCIDRs`, or, for a relay inside the cluster, `smtp.namespaceSelector` and `smtp.podSelector`. Web Push is off until `webPush.publicKey` is set (the chart refuses anything but a whole public key, `B` and 86 more characters, with an optional trailing `=`); then also set `webPush.subject` (a `mailto:` address or an `https` URL) and put the private key in the `vapid-private-key` key of the same Secret. The deploy workflow reads them from variables (not secrets) of the GitHub Environment: `SMTP_HOST` and `MAIL_FROM` are required for staging and production; `SMTP_PORT`, `SMTP_SECURITY`, `SMTP_USER`, `VAPID_PUBLIC_KEY` and `VAPID_SUBJECT` are optional. `SMTP_EGRESS_CIDRS` (comma-separated) is required unless the `smtp` block of the `HELM_VALUES_FILE` values file names the mail server itself.
- Object storage on Kubernetes: the outbox worker gets the same `STORAGE_*` settings and S3 key files as the backend. An in-cluster MinIO (`backend.config.storageS3EndpointURL` names a single-label or release-namespace service) must carry the label `app.kubernetes.io/name=minio` and an explicit port in the URL; an external endpoint must use TCP 443.

In Kubernetes, the chart delivers Secret values to the backend, both workers,
migration Job, partition-maintenance CronJob, gateway, ws-hub, file-processor,
and (when enabled) the in-chart Temporal workloads as projected files. Each
workload's `items` list exposes only the keys it consumes under
`/run/secrets/<secret-name>/<key>`; mounts are read-only and files use mode
`0440`. The workloads' `*_FILE` settings point to those paths. The backend's
`JWT_PRIVATE_KEY_PATH` also points to its key file under the same mount.
Applications load configured files at startup; a missing or invalid configured file causes
startup failure without falling back to a plain environment value. Existing
plain environment settings remain supported by Compose. After a Secret changes,
use the controlled restart/rollout so processes load the new contents.

For the KEDA PostgreSQL scaler, `TriggerAuthentication` reads parameter
`connection` from the Secret named by `connections.existingSecret`, using the
key configured by `connections.kedaPostgresqlURLKey`.

## Production Compose deployment (single host)

The supported single-host production stack is rendered and started by one
command (the TLS overlay of [ADR-058](adr/ADR-058-production-internal-tls.md) comes fourth, after `docker-compose.prod.yml`; optional overlays follow it):

```bash
docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml up -d
```

Use Docker Compose v5.6 or newer (the version the repository tests render with).
Keep the files in this order. Compose 5.6 ignores `!reset` in the third and later
`-f` file, so `docker-compose.prod.yml` replaces the backend environment with
`environment: !override` instead of resetting the base file's plain secrets and
`SPICEDB_INSECURE=true`. A setting you add to `backend.environment` in an overlay
placed after it is added back to that environment, so keep secrets out of such
overlays. `tests/test_production_compose_deployment.py` renders this exact command
and fails if any service shows a plain secret beside its `*_FILE` twin or the
backend loses a non-secret setting of the base file.

Place optional overlays (`-f docker-compose.observability.yml`,
`-f docker-compose.backup-alerts.yml`, `-f docker-compose.backup-offhost.yml`)
after `-f docker-compose.prod-tls.yml`: `docker-compose.prod-tls.yml` replaces
`ws-hub`'s environment with `environment: !override`, so placing
`docker-compose.observability.yml` before `docker-compose.prod-tls.yml` drops
`WS_HUB_METRICS_ADDR`.

Compose refuses to render until the inputs below exist, so the first start needs all
of them except the files marked "Temporal only": those are needed with
`--profile temporal`.

### Inputs and how to create them

| Input | What it is | Must equal |
| --- | --- | --- |
| `.env` (repository root) | Compose interpolation source; 15 keys are required by the base file even where the production file resets them: `DATABASE_URL`, `MIGRATION_DATABASE_URL`, `NOTIFICATIONS_DATABASE_URL`, `SECRET_KEY`, `REDIS_PASSWORD`, `REVOCATION_REDIS_PASSWORD`, `NATS_PASSWORD`, `POSTGRES_PASSWORD`, `UE_SPICEDB_DB_PASSWORD`, `UE_TEMPORAL_DB_PASSWORD`, `SPICEDB_PRESHARED_KEY`, `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD`, `INTERNAL_HMAC_SECRET`, `WS_HUB_INTERNAL_SECRET` | see below |
| `*_SOURCE_FILE` secret files | One file per entry of the `secrets:` block of `docker-compose.prod.yml`, kept outside the repository | see below |
| `.secrets/jwt_rs256.pem` | RS256 private key mounted into the backend; readable by UID 10001 | public key below |
| `.secrets/jwt_rs256.pub.pem` | Matching public key mounted into the file processor (Temporal only) | the PEM above |
| `.secrets/temporal_api_key` | Long-lived `default:write` token of the file processor, signed with the PEM above (`kid` `primary`, audience `temporal`); renew before it expires (Temporal only) | the PEM above |
| `profile.toml` in `.temporal-bootstrap/` | Temporal admin profile with a five-minute `default:admin` token; creates the `default` namespace and is read only by `temporal-namespace-init`. Its `[profile.default.tls]` section must say `disabled = false`: the TLS overlay serves the frontend over TLS, and a profile that disables TLS makes the initializer fail (Temporal only) | the PEM above |
| `PUBLIC_HOSTNAME`, `ACME_EMAIL` | Host name Caddy serves (no scheme or port) and the certificate contact address (its domain needs a dot). Both are required: with the development defaults Caddy has no usable certificate | |
| `FRONTEND_ORIGIN`, `FRONTEND_ORIGINS`, `TRUSTED_PROXIES` | Public origins and the Caddy/gateway CIDRs (the three Compose network subnets by default) | |
| `GATEWAY_TRUSTED_PROXIES`, `WS_HUB_TRUSTED_PROXIES` | Caddy's address on the `public` network (its subnet, default `10.210.12.0/24`), so the gateway and ws-hub rate limits see real client addresses | |
| `INTERNAL_TLS_SOURCE_DIR` | Directory with the internal CA and service certificates from `scripts/generate_internal_tls.py` (see [Internal TLS for production Compose](#internal-tls-for-production-compose)); the TLS overlay requires it | |
| `MVP_TENANT_ID`, `MVP_TENANT_NAME`, `MVP_TENANT_SLUG` | The one organization this deployment serves, see [Tenant](#tenant) | |
| `MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID`, `MFA_EMAIL_OTP_ACTIVE_HMAC_KEY_ID`, `MFA_EMAIL_DELIVERY_ACTIVE_KEK_ID`, `MFA_TRUSTED_DEVICE_ACTIVE_HMAC_KEY_ID` | Non-secret IDs; each names an entry of its key ring file | ring entry |
| `SMTP_HOST`, `SMTP_USER`, `MAIL_FROM` | Outbound mail (`SMTP_PORT` 587 and `SMTP_SECURITY=starttls` by default) | |
| `SPICEDB_ENDPOINT`, `EVENT_FILE_SCANNER_HOST` | A TLS-capable SpiceDB endpoint and a reachable clamd; the stack does not provision them | |

The secret files and the `.env` values that duplicate them must agree, because
the Python services read the files while Compose hands the same values to
Valkey, NATS, SpiceDB, Temporal, SeaweedFS, and some Go services as plain
variables (PostgreSQL, HMAC, and ws-hub secrets read Compose file secrets while
`.env` satisfies Compose interpolation):

| File variable | Must equal |
| --- | --- |
| `SECRET_KEY_SOURCE_FILE` | `SECRET_KEY` |
| `INTERNAL_HMAC_SECRET_SOURCE_FILE` | `INTERNAL_HMAC_SECRET` (in the production stack, backend, notifications-worker, outbox-worker, migrations, gateway (also as `FILE_PROCESSING_CAPABILITY_SECRET_FILE`), and file-processor (as `FP_PROCESSING_CAPABILITY_SECRET_FILE`) read the `internal_hmac_secret` file; the `.env` entry is only for Compose interpolation and no container receives it) |
| `WS_HUB_INTERNAL_SECRET_SOURCE_FILE`, `INTERNAL_AUTH_TOKEN_SOURCE_FILE` | `WS_HUB_INTERNAL_SECRET`: one value in three places (both files and `.env`). The backend and ws-hub both read the two files as file secrets, so they cannot disagree with each other; the `.env` entry is only needed for Compose to render the stack and no container receives it. The generator writes one value to all three places; if you replace the files by hand, keep them equal to `.env` |
| `SPICEDB_PRESHARED_KEY_SOURCE_FILE` | `SPICEDB_PRESHARED_KEY` |
| `NATS_AUTH_TOKEN_SOURCE_FILE` | `NATS_PASSWORD` |
| `POSTGRES_PASSWORD_SOURCE_FILE`, `UE_SPICEDB_DB_PASSWORD_SOURCE_FILE`, `UE_TEMPORAL_DB_PASSWORD_SOURCE_FILE` | `POSTGRES_PASSWORD`, `UE_SPICEDB_DB_PASSWORD`, `UE_TEMPORAL_DB_PASSWORD` (`POSTGRES_PASSWORD` in `.env` is only for Compose interpolation of the base file — PostgreSQL containers read the `postgres_password` file — while `UE_SPICEDB_DB_PASSWORD` and `UE_TEMPORAL_DB_PASSWORD` are passed to SpiceDB and Temporal from `.env`) |
| `UE_APP_DB_PASSWORD_SOURCE_FILE`, `UE_WORKER_DB_PASSWORD_SOURCE_FILE`, `UE_MIGRATOR_DB_PASSWORD_SOURCE_FILE` | the passwords inside `DATABASE_URL_SOURCE_FILE`, `NOTIFICATIONS_DATABASE_URL_SOURCE_FILE`, `MIGRATION_DATABASE_URL_SOURCE_FILE` |
| `CACHE_REDIS_URL_SOURCE_FILE`, `RATE_LIMIT_STORAGE_URI_SOURCE_FILE` | `redis://:<REDIS_PASSWORD>@valkey:6379/0` and `/1` |
| `REVOCATION_REDIS_URL_SOURCE_FILE` | `redis://:<REVOCATION_REDIS_PASSWORD>@revocation-valkey:6379/0` |
| `STORAGE_S3_ACCESS_KEY_ID_SOURCE_FILE`, `STORAGE_S3_SECRET_ACCESS_KEY_SOURCE_FILE` | `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD` |

The remaining secret files need no counterpart: `AUDIT_LOG_SECRET_SOURCE_FILE`,
`TOKEN_HMAC_SECRET_SOURCE_FILE`, `IDEMPOTENCY_HMAC_SECRET_SOURCE_FILE`,
`CSRF_HMAC_SECRET_SOURCE_FILE`, `MFA_TOTP_ENCRYPTION_KEYS_SOURCE_FILE`,
`MFA_EMAIL_OTP_HMAC_KEYS_SOURCE_FILE`, `MFA_EMAIL_DELIVERY_KEKS_SOURCE_FILE`,
`MFA_TRUSTED_DEVICE_HMAC_KEYS_SOURCE_FILE`, `UE_BACKUP_DB_PASSWORD_SOURCE_FILE`,
`SMTP_PASSWORD_SOURCE_FILE`, and `VAPID_PRIVATE_KEY_SOURCE_FILE`, which may be
empty while Web Push is off.

The script below creates every file with random values (run it from
the repository root on a Linux host with `openssl`; replace the host name, mail
and SpiceDB placeholders, and write the real password into
`smtp_password`). It is a starting point, not a
secret manager: move the files to your store and keep `.env` and `.secrets/` out of
version control.

```bash
set -eu
umask 077
S=${S:-/etc/university/secrets}   # outside the repository
HOST=campus.example.org
mkdir -p "$S" .secrets .temporal-bootstrap

rand()   { openssl rand -base64 96 | tr -dc 'A-Za-z0-9' | cut -c1-"${1:-48}"; }  # URL-safe, no escaping needed
b64url() { openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'; }                # 32 random bytes, unpadded
fernet() { openssl rand -base64 32 | tr '+/' '-_' | tr -d '\n'; }                 # Fernet key
put()    { printf '%s' "$2" > "$S/$1"; }
dburl()  { printf 'postgresql+asyncpg://%s@%s/university' "$1" "$2"; }  # $1 = login, $2 = host:port

# Values that appear twice: once in `.env` (Compose interpolation and the Go
# services) and once in a secret file (the Python services). Generate each once.
SECRET_KEY=$(rand 64);                 INTERNAL_HMAC_SECRET=$(rand 64)
WS_HUB_INTERNAL_SECRET=$(rand 64)      # also internal_auth_token and ws_hub_internal_secret
SPICEDB_PRESHARED_KEY=$(rand 48);      NATS_PASSWORD=$(rand 32)
REDIS_PASSWORD=$(rand 32);             REVOCATION_REDIS_PASSWORD=$(rand 32)
POSTGRES_PASSWORD=$(rand 32);          UE_SPICEDB_DB_PASSWORD=$(rand 32)
UE_TEMPORAL_DB_PASSWORD=$(rand 32);    UE_APP_DB_PASSWORD=$(rand 32)
UE_WORKER_DB_PASSWORD=$(rand 32);      UE_MIGRATOR_DB_PASSWORD=$(rand 32)
MINIO_ROOT_USER=$(rand 20);            MINIO_ROOT_PASSWORD=$(rand 40)

# Secret files, one per *_SOURCE_FILE variable of docker-compose.prod.yml.
put secret_key "$SECRET_KEY"
put internal_hmac_secret "$INTERNAL_HMAC_SECRET"
put ws_hub_internal_secret "$WS_HUB_INTERNAL_SECRET"
put internal_auth_token "$WS_HUB_INTERNAL_SECRET"  # must equal ws_hub_internal_secret
put spicedb_preshared_key "$SPICEDB_PRESHARED_KEY"
put nats_auth_token "$NATS_PASSWORD"
put postgres_password "$POSTGRES_PASSWORD"
put ue_spicedb_db_password "$UE_SPICEDB_DB_PASSWORD"
put ue_temporal_db_password "$UE_TEMPORAL_DB_PASSWORD"
put ue_app_db_password "$UE_APP_DB_PASSWORD"
put ue_worker_db_password "$UE_WORKER_DB_PASSWORD"
put ue_migrator_db_password "$UE_MIGRATOR_DB_PASSWORD"
put ue_backup_db_password "$(rand 32)"  # read-only backup login
put database_url "$(dburl "ue_app:$UE_APP_DB_PASSWORD" pgbouncer:5432)"
put notifications_database_url "$(dburl "ue_worker:$UE_WORKER_DB_PASSWORD" pgbouncer:5432)"
put migration_database_url "$(dburl "ue_migrator:$UE_MIGRATOR_DB_PASSWORD" postgres:5432)"
put cache_redis_url "redis://:$REDIS_PASSWORD@valkey:6379/0"
put rate_limit_storage_uri "redis://:$REDIS_PASSWORD@valkey:6379/1"
put revocation_redis_url "redis://:$REVOCATION_REDIS_PASSWORD@revocation-valkey:6379/0"
put storage_s3_access_key_id "$MINIO_ROOT_USER"          # must equal MINIO_ROOT_USER
put storage_s3_secret_access_key "$MINIO_ROOT_PASSWORD"  # must equal MINIO_ROOT_PASSWORD
put audit_log_secret "$(rand 64)";         put token_hmac_secret "$(rand 64)"
put idempotency_hmac_secret "$(rand 64)";  put csrf_hmac_secret "$(rand 64)"
put mfa_totp_encryption_keys "totp1:$(fernet)"
put mfa_email_otp_hmac_keys "otp1:$(b64url)"
put mfa_email_delivery_keks "kek1:$(b64url)"
put mfa_trusted_device_hmac_keys "trusted1:$(b64url)"
put smtp_password "<password of your SMTP account>"
# Empty while Web Push is off.
: > "$S/vapid_private_key"

# RS256 signing key (backend) and public key (file processor), then the two
# Temporal credentials the stack mounts from the host.
openssl genrsa -out .secrets/jwt_rs256.pem 4096
openssl rsa -in .secrets/jwt_rs256.pem -pubout -out .secrets/jwt_rs256.pub.pem
b64u() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
jwt() {  # $1 = JSON claims, signed with the RS256 key under kid "primary"
  h=$(printf '{"alg":"RS256","kid":"primary","typ":"JWT"}' | b64u); p=$(printf '%s' "$1" | b64u)
  printf '%s.%s.%s' "$h" "$p" "$(printf '%s.%s' "$h" "$p" | openssl dgst -sha256 -sign .secrets/jwt_rs256.pem | b64u)"
}
now=$(date +%s)
printf '%s' "$(jwt "{\"sub\":\"file-processor-service\",\"aud\":\"temporal\",\"iat\":$now,\"exp\":$((now + 31536000)),\"jti\":\"$(rand 32)\",\"permissions\":[\"default:write\"]}")" > .secrets/temporal_api_key

# `.env` is the Compose interpolation source. Every key below is required, even
# those the production overlay resets for the Python services.
cat > .env <<ENV
PUBLIC_HOSTNAME=$HOST
ACME_EMAIL=ops@example.org
FRONTEND_ORIGIN=https://$HOST
FRONTEND_ORIGINS=https://$HOST
TRUSTED_PROXIES=10.210.12.0/24,10.210.11.0/24,10.210.10.0/24
GATEWAY_TRUSTED_PROXIES=10.210.12.0/24
WS_HUB_TRUSTED_PROXIES=10.210.12.0/24
INTERNAL_TLS_SOURCE_DIR=/etc/university/tls
MVP_TENANT_ID=$(cat /proc/sys/kernel/random/uuid)
MVP_TENANT_NAME="Example University"
MVP_TENANT_SLUG=example
SECRET_KEY=$SECRET_KEY
INTERNAL_HMAC_SECRET=$INTERNAL_HMAC_SECRET
WS_HUB_INTERNAL_SECRET=$WS_HUB_INTERNAL_SECRET
SPICEDB_PRESHARED_KEY=$SPICEDB_PRESHARED_KEY
NATS_PASSWORD=$NATS_PASSWORD
REDIS_PASSWORD=$REDIS_PASSWORD
REVOCATION_REDIS_PASSWORD=$REVOCATION_REDIS_PASSWORD
POSTGRES_PASSWORD=$POSTGRES_PASSWORD
UE_SPICEDB_DB_PASSWORD=$UE_SPICEDB_DB_PASSWORD
UE_TEMPORAL_DB_PASSWORD=$UE_TEMPORAL_DB_PASSWORD
MINIO_ROOT_USER=$MINIO_ROOT_USER
MINIO_ROOT_PASSWORD=$MINIO_ROOT_PASSWORD
DATABASE_URL=$(cat "$S/database_url")
NOTIFICATIONS_DATABASE_URL=$(cat "$S/notifications_database_url")
MIGRATION_DATABASE_URL=$(cat "$S/migration_database_url")
MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID=totp1
MFA_EMAIL_OTP_ACTIVE_HMAC_KEY_ID=otp1
MFA_EMAIL_DELIVERY_ACTIVE_KEK_ID=kek1
MFA_TRUSTED_DEVICE_ACTIVE_HMAC_KEY_ID=trusted1
SMTP_HOST=smtp.example.org
SMTP_USER=mailer@example.org
MAIL_FROM=no-reply@example.org
SPICEDB_ENDPOINT=grpcs://spicedb.example.org:443
EVENT_FILE_SCANNER_HOST=clamd.example.org
ENV
# One <NAME>_SOURCE_FILE line per secret file: secret `smtp_password` -> SMTP_PASSWORD_SOURCE_FILE.
for f in "$S"/*; do
  printf '%s_SOURCE_FILE=%s\n' "$(basename "$f" | tr a-z A-Z)" "$f"
done >> .env

# Temporal namespace bootstrap profile: an admin token valid for five minutes.
# Run this last block again right before `up -d` if the profile may have expired.
now=$(date +%s)
printf "[profile.default]\naddress = '127.0.0.1:7233'\nnamespace = 'default'\napi_key = '%s'\n[profile.default.tls]\ndisabled = false\n" \
  "$(jwt "{\"sub\":\"temporal-namespace-bootstrap\",\"aud\":\"temporal\",\"iat\":$now,\"exp\":$((now + 300)),\"jti\":\"$(rand 32)\",\"permissions\":[\"default:admin\"]}")" \
  > .temporal-bootstrap/profile.toml
```

Then give the containers read access. The backend, notification, outbox and
migration containers run as UID 10001, PostgreSQL's initializers as 999,
PgBouncer as 70 (see the header of `docker-compose.prod.yml`), and the gateway,
ws-hub and file-processor as 65532, which read `internal_hmac_secret`,
`ws_hub_internal_secret` and `internal_auth_token`; with POSIX ACLs:
`setfacl -m u:10001:r "$S"/* .secrets/jwt_rs256.pem`,
`setfacl -m u:10001:x .secrets`, `setfacl -m u:65532:r
"$S"/internal_hmac_secret "$S"/ws_hub_internal_secret "$S"/internal_auth_token`,
`setfacl -m u:999:r
"$S"/postgres_password "$S"/ue_*_db_password`, `setfacl -m u:70:r
"$S"/ue_app_db_password "$S"/ue_worker_db_password`, plus execute (`x`) for those
UIDs on `"$S"` and every parent directory. With `--profile temporal`,
`file-processor` (UID 65532) also reads `.secrets/jwt_rs256.pub.pem` and
`.secrets/temporal_api_key`, and `temporal-namespace-init` (UID 1000) reads
`.secrets/temporal_api_key` and `.temporal-bootstrap/profile.toml`; grant
`setfacl -m u:65532:r .secrets/jwt_rs256.pub.pem .secrets/temporal_api_key`,
`setfacl -m u:1000:r .secrets/temporal_api_key .temporal-bootstrap/profile.toml`,
`setfacl -m u:65532:x .secrets`, and
`setfacl -m u:1000:x .secrets .temporal-bootstrap` (plus execute (`x`) on parent
directories). Check the key as UID 10001 before the
first start (`test -r`): outside development, an unreadable
`.secrets/jwt_rs256.pem` fails closed at startup with `RuntimeError`
(`Failed to load JWT_PRIVATE_KEY_PATH`); in development, the backend logs a
warning and falls back to `SECRET_KEY`.

### Tenant

Without an active tenant row nobody can register or log in: row-level security
hides every user (ADR-053). `docker-compose.prod.yml` requires `MVP_TENANT_ID`
for the backend, both workers and `migrations`, and the `migrations` service runs
`python -m app.services.tenant_bootstrap` after Alembic with the migrator login. It
inserts the row from `MVP_TENANT_NAME` and `MVP_TENANT_SLUG` when it is missing,
leaves an existing active row alone, and fails if the row is inactive or the slug
belongs to another tenant (the API never creates or reactivates tenants). Pick the
UUID once and keep it; `MVP_TENANT_SLUG` is 1-64 lowercase letters, digits or
hyphens. The Helm chart takes the same UUID in `backend.config.mvpTenantId`, which
it renders as `MVP_TENANT_ID` for the backend and both workers: empty means
unset, as in Compose, and any other value must be a canonical UUID. The chart does
not create the tenant row: it must exist and be active before the deployment, or
nobody can register or log in.

The deploy workflow reads the UUID from the `MVP_TENANT_ID` GitHub Environment
variable and hands it to `.github/scripts/deploy-helm.sh` through `env:`, and the
script hands it to the chart. It is an identifier, not a secret: set it as a
variable (not a secret) of the `production` Environment, for example
`gh variable set MVP_TENANT_ID --env production`. Production requires it: if the
variable is missing or is not a canonical UUID, the deployment stops with an error
that names `MVP_TENANT_ID`, before any tool is installed, any cluster access is
configured, or any `helm` or `kubectl` command runs. In staging and development a
missing or malformed value only prints a warning, and the release is deployed
without a tenant. The script checks the format only; confirming that the active
`tenants` row exists is an operator step. Create the first administrator after the
stack is up:

```bash
read -rs ADMIN_PASSWORD && export ADMIN_PASSWORD
docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml \
  run --rm -e ADMIN_PASSWORD backend python -m app.cli db create-admin --email admin@example.org --full-name "Campus Admin"
```

### Links, origins and storage

- `APP_BASE_URL` (password-reset and email-change links, push click URLs) defaults to
  `https://${PUBLIC_HOSTNAME}`; set it only for a different public origin. An explicit
  value must be a public `https://` origin or the API refuses to start, and CORS no
  longer allows `http://localhost:5173` in production.
- Uploads use the bundled S3-compatible `minio` service (`STORAGE_BACKEND=minio`,
  bucket `uploads`, object URLs under `https://${PUBLIC_HOSTNAME}/api/v1/img` unless
  `STORAGE_S3_BASE_URL` overrides it). This is the store the paired database/object
  snapshot reads, so a restore covers uploads; see
  [the backup runbook](runbooks/database-backup-restore.md#production-compose-stack).
  The key pair comes from the two `STORAGE_S3_*_SOURCE_FILE` files above. With the TLS
  overlay the store serves HTTPS only; the backend and the outbox worker reach it at
  `https://minio:9000` and verify it against the internal CA (`AWS_CA_BUNDLE`).
- Every long-running service restarts with `unless-stopped`, so a host reboot or an
  out-of-memory kill does not leave the stack half down.
- The backend exports traces to the bundled Tempo only: its OTLP receiver rejects logs
  and metrics, so `ENABLE_OTEL_LOGS` and `ENABLE_OTEL_METRICS` are `false` in the
  production overlay. Turn them on only together with a collector that accepts them.
  The read-only backend container gets `HOME=/tmp` (a tmpfs) so Gunicorn's control
  socket has a writable place.

### Start and check

Temporal and the file processor, which only it uses, start on request: add
`--profile temporal` to the command (and to every later `ps` and `down`) and set
`FILE_PROCESSING_ENABLED=true` in `.env`. Without them the stack is complete and
healthy; server-side image resizing (`POST /api/v1/files/process/sync`, used by no
page of the site) answers `503 {"error":"file_processing_disabled"}`. After an
upgrade from a release that started them by default, the old containers keep
running until you stop them with
`docker compose --profile prod --profile temporal <the same files> stop file-processor temporal temporal-admin-tools temporal-ui`.

Create the internal TLS files first (step 1 of
[Internal TLS for production Compose](#internal-tls-for-production-compose)) and
point `INTERNAL_TLS_SOURCE_DIR` at them. With Temporal, generate `profile.toml` in
`.temporal-bootstrap/` (the last block of the script) right before the first start: its
token lives five minutes, and an expired one makes `temporal-namespace-init` fail, which
in turn holds back the file processor. Then run the command above, wait for the
`migrations` (with Temporal also `temporal-namespace-init`) containers to exit with
status 0 and for the other services to report healthy
(`docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml ps`),
and check `https://<PUBLIC_HOSTNAME>/healthz` through Caddy. The first PostgreSQL start
runs `initdb` and can take a while on a slow disk; the healthcheck allows two minutes
before it counts failures.

### Partition maintenance

The API and workers log in as `ue_app` and cannot create partitions; only the
`migrations` service can, with the migrator login, and Compose does not schedule it
after the first start. The baseline migration already holds monthly partitions for
the partitioned tables through 2028-05; the maintenance step adds the current and
next month and drops partitions older than `PARTITION_RETENTION_DAYS` (365 by
default). Run it from the host's cron once a day (the Helm CronJob uses
`30 3 * * *` UTC) and after every update, from the repository root:

```bash
docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml run --rm -T migrations python -m app.services.partition_manager
```

If no run happens, inserts dated after 2028-05 fail in tables without a default
partition, such as the audit log `data_access_logs`. `-T` is needed because cron has
no terminal.

### Database backups

The production file backs itself up every 12 hours, at 02:00 and 14:00 Moscow time,
the cadence of the Helm CronJob (owner decisions 2026-12-20 and 2026-12-22). The
`db-backup` sidecar, built from the same pinned image as `postgres`, dumps the
application, SpiceDB and both Temporal databases; `backup-agent` copies the uploaded
files of `minio`. Both keep the newest 14 rounds (7 days) on the server, without cron
on the host or any new package. Change the defaults with `DB_BACKUP_TIMES`
(`02:00 14:00`), `DB_BACKUP_TIMEZONE` (`Europe/Moscow`) and `DB_BACKUP_KEEP` (`14`).

The sidecar logs in as `ue_backup`, a read-only role that `postgres-roles-init`
creates from the secret file `ue_backup_db_password`
(`UE_BACKUP_DB_PASSWORD_SOURCE_FILE`, required). **An existing server needs that file
and variable before its next `up`:** the stack does not render without them. Use
letters and digits, for example `openssl rand -hex 24`.

`docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml ps db-backup backup-agent`
shows the state. `unhealthy` means that no backup of some part succeeded for 13
hours; the reason is an `ERROR:` line in `logs db-backup backup-agent`. The age and
result of every part are Prometheus metrics with the alerts `BackupStale`,
`BackupFailed` and `BackupMetricsMissing`, which only
`docker-compose.observability.yml` evaluates. A person gets an e-mail only with
`docker-compose.backup-alerts.yml` and `BACKUP_ALERT_EMAIL`
([e-mail alerts](runbooks/database-backup-restore.md#e-mail-alerts)). If a database
or the bucket suddenly holds much less (no rows or objects, or less than half), the
new backup is refused and the old ones stay; after a deliberate deletion, confirm it
by hand: [a refused backup](runbooks/database-backup-restore.md#a-refused-backup).

The backups live on the same host as the data: losing the host or running `down -v`
removes both. Add `docker-compose.backup-offhost.yml` with your own S3-compatible
store to copy them elsewhere (off by default), or copy them by hand. Restore order,
what can be inconsistent between the parts, retention, the off-host copy and the
restore-drill check:
[the backup runbook](runbooks/database-backup-restore.md#compose-database-backup-sidecar).

## Local Docker resource modes

The ordinary `.\start-docker.ps1` (and `-Build`/`-Rebuild`) remains the full
production-like stand and starts every service from `docker-compose.full.yml`
except Temporal and the file processor, which `-Temporal` adds.
For a laptop or a resource-constrained Docker Desktop, opt in explicitly:

```powershell
.\start-docker.ps1 -Core        # or -Lean
.\start-docker.ps1 -Core -Build
```

Core mode uses the same reviewed Compose file but scopes startup to the
application and required dependencies: PostgreSQL, Valkey, NATS, SeaweedFS
object storage, SpiceDB, backend, frontend, gateway, ws-hub, workers, and
Caddy. Temporal and the file processor are not part of it (`-Core` and `-Temporal`
exclude each other). It stops already-running Temporal, `partition-maintenance`,
`docker-log-proxy`, and observability containers
(`redis-exporter`, Grafana, Prometheus, Tempo, Loki, Alloy,
and their probe sidecars) without deleting images or named volumes,
so switching back to the full mode is lossless. Health checks and Prometheus
target validation for intentionally omitted services are skipped. Core mode is
for local resource-constrained runs only; it does not change production
Compose/Helm defaults or CI quality gates.

### MFA key rotation with External Secrets Operator

Production deployment requires External Secrets Operator and the GitHub
Environment variable `APPLICATION_EXTERNAL_SECRET_NAME`. The named
`ExternalSecret` must live in `K8S_NAMESPACE`, set `spec.target.name` to
`APPLICATION_SECRETS_NAME`, and publish the Secret key names configured under
`applicationSecrets.keys`. The deployment role needs `get/patch` on
`externalsecrets.external-secrets.io`; Helm Secret storage needs
`get/list/watch/create/update/patch/delete`; every resource rendered from the
selected values needs `get/list/watch/create/update/patch/delete`. Deployment observation
also needs `get/list/watch/patch`. The workflow checks these permissions before
mutation, forces reconciliation, waits for `Ready`, a new
`status.refreshTime`, and a changed target Secret
`resourceVersion`. Before upgrade, it validates the Secret names and required
key sets from the rendered `deploymentContract` against the existing Secrets.

Use this rotation order:

1. First publish overlapping `MFA_EMAIL_OTP_HMAC_KEYS`,
   `MFA_EMAIL_DELIVERY_KEKS`, and `MFA_TRUSTED_DEVICE_HMAC_KEYS` rings in the
   secret store. Make the new key active while retaining the previous key for
   verification or decryption. Publish changed values for
   `MFA_EMAIL_OTP_ACTIVE_HMAC_KEY_ID`, `MFA_EMAIL_DELIVERY_ACTIVE_KEK_ID`, and
   `MFA_TRUSTED_DEVICE_ACTIVE_HMAC_KEY_ID` in the application Secret as well.
2. Configure the required reviewed script path
   `MFA_OVERLAP_SMOKE_SCRIPT=.github/deployment-smoke/mfa-key-overlap.sh`, the
   HTTPS endpoints `MFA_SMOKE_BASE_URL` and `MFA_SMOKE_MAILBOX_URL`, and the
   environment secrets `MFA_SMOKE_EMAIL`, `MFA_SMOKE_PASSWORD`, and
   `MFA_SMOKE_MAILBOX_TOKEN`. The mailbox probe must implement the documented
   `await_email_otp` request and return the delivered challenge token, six-digit
   code, delivery ID, and delivery timestamp. Blank, missing, modified,
   untracked, or out-of-directory scripts fail validation.
3. Run the deployment workflow with `rotate-mfa-keys=true`. Before rotation it
   scales outbox-worker to zero and issues an old-key OTP, leaving its encrypted
   delivery envelope queued. It then reconciles the ExternalSecret and verifies
   both the new `resourceVersion` and all three key-ring transitions: every
   active ID must change, every new active ID must belong to its ring, and every
   previous active ID must retain the same key material in the post-rotation
   overlap ring. The validator stores only SHA-256 fingerprints in mode-0600
   state and rejects duplicate material under different IDs, reuse of any
   pre-rotation material as the new active key, and replacement of overlap-key
   material. Key material, IDs, and fingerprints are never printed. The workflow
   restores outbox-worker, restarts the
   backend, and bounds consumer readiness to 90 seconds so the outstanding
   10-minute OTP is verified immediately, before the unrelated Helm/image
   rollout. Outbox-worker
   receives only `MFA_EMAIL_DELIVERY_KEKS`; it does not receive OTP/trusted
   signing keys or active signing IDs.
4. Only after the old OTP succeeds does the workflow perform the atomic Helm
   upgrade and remaining release gates. It then issues, delivers, and verifies
   a new-key OTP. Readiness-only checks are not accepted as a rotation smoke.
5. Retire the previous OTP key only after 10 minutes, the delivery KEK only
   after the outbox and DLQ contain no envelopes for its key ID, and the
   trusted-device key only after the maximum trusted-device lifetime (30 days
   by default). Repeat reconciliation, rollout, and overlap smoke after
   shrinking the rings. Normal deployments leave this input disabled and do
   not require a synthetic Secret update.

Do not add a synthetic Pod checksum annotation. ExternalSecret content is not
available to Helm; Ready/refreshTime plus Secret `resourceVersion` are the
reconciliation proof, and an explicit rollout applies the new values.

- Healthchecks stay inside the containers (`127.0.0.1`), and the only `extra_hosts` entry is `host.docker.internal`; remove it for production clusters that do not need host access.
- Prometheus metrics are disabled by default in `docker-compose.yml`. To expose them, set `ENABLE_METRICS_ENDPOINT=true` **and** configure durable values for `METRICS_BASIC_AUTH_USERNAME` and `METRICS_BASIC_AUTH_PASSWORD` (Compose no longer injects placeholders). The backend now fails startup — or returns `503` at runtime — when metrics are enabled without credentials unless the allowlist is strictly loopback-only (`127.0.0.1`, `::1`, `localhost`).
- With `docker-compose.full.yml` or the `docker-compose.observability.yml` overlay, backend metrics are already enabled. These Compose definitions and the [bundled Prometheus configuration](../infrastructure/observability/prometheus.yml) use the fixed username `metrics_scraper`. Supply `METRICS_BASIC_AUTH_PASSWORD` to Compose; the backend and Prometheus both use it. The base-only settings above do not override this username.
- In Kubernetes, configure `networkPolicy.prometheus` selectors matching your Prometheus pods so they can scrape `backend.metrics.port` (`9104`) and `outboxWorker.metrics.port` (`9105`), or set those ports to `null` to disable the listeners.
- The `Cross-Origin-Resource-Policy` header is enabled by default (`ENABLE_CORP=true`); set `ENABLE_CORP=false` to disable it. Customize the value via `CORP_VALUE` (defaults to `same-site`; `same-origin` and `cross-origin` are also accepted).

## Database migrations

- The current baseline, `202611020000`, requires a fresh, empty, quiescent
  PostgreSQL database. Keep application writers and other migrators/schema
  changes stopped during initialization. Before DDL, the guard rejects extra
  non-system namespaces and existing objects in `public`, including objects
  owned by preinstalled extensions. Normal empty Alembic version bookkeeping
  is allowed; the guard does not validate an arbitrary preexisting relation
  named `alembic_version`. The pre-squash revisions were removed; a database
  bound to that chain has no supported upgrade path. Do not stamp an existing
  database to the new baseline. See [ADR-051](adr/ADR-051-mvp-migration-baseline-squash.md).
- For databases already at `202611020000`, apply `202611200001` before starting
  the updated application. Pause subscription writes and new Web Push sends
  during replacement. Drain or stop older API instances, `outbox-worker`, any
  active `notifications-worker`, and other processes that write bindings or
  delivery results. Resume writes and sends only when all such processes use
  the new binding-generation rules and no late result from an older process can
  still write. Compose's `migrations` service and Helm's enabled migration Job
  provide the schema step; draining existing processes is an operator step.
- For databases already at `202611200001`, apply `202612130001` before starting
  the updated application, with application writers stopped: it locks 18 tables
  `ACCESS EXCLUSIVE` and fails after 10 seconds instead of waiting. It adds the
  length and domain CHECK constraints the models declare (ADR-036). A preflight
  names any row that violates one and changes nothing; correct those rows and
  rerun. The locks are released when the constraints are added; they are then
  validated one by one without blocking readers or writers, and an interrupted
  validation is finished by rerunning the upgrade. Downgrade drops only these
  constraints.
- For databases already at `202612130001`, apply `202612140001` before starting the
  updated application. It adds `chat_participants.joined_at`, backfilled with each
  chat's creation time, so a group whose owner leaves passes to the member who
  joined first instead of the lowest user id (ADR-036). The column is added under a
  brief `ACCESS EXCLUSIVE` lock that fails after 10 seconds instead of waiting; the
  backfill then runs in committed batches of 1,000 rows, so chat traffic continues.
  Older application instances keep working during and after the upgrade because
  new memberships get `now()` from the column default. Downgrade drops the column
  and the heir rule reverts to the lowest user id; stop the updated application
  first.
- For databases already at `202612220002`, apply `202612220003` before starting
  the upgraded application. The revision creates `known_login_devices` (the marks
  of devices that have signed in, ADR-063) and takes a brief
  `SHARE ROW EXCLUSIVE` lock on `users`; earlier instances keep working during and
  after the upgrade. Downgrade drops the table, so devices are unknown until their
  next sign-in; stop the upgraded application first.
- For databases already at `202612220005`, stop every instance of the previous
  release, apply `202612260001` and the revisions after it (`alembic upgrade
  head` applies them all), then start the new release. **This is not a
  rolling upgrade**, and starting the new instances first is not possible: the
  application refuses to start while the database is at another revision. The
  previous release reads the dropped columns, so after the migration it fails on
  sign-in and on every request that loads a user, a news item or an event, and
  its `outbox-worker` fails on news and event messages.
  - Revision `202612260001` drops the `embedding` columns of `events` and
    `news` with their indexes, the table `vector_chunks` (ADR-064) and the column
    `user_profiles.cover_url`. News and events themselves do not change. The
    dropped values are lost: back up the database first.
  - Compose: stop `backend`, `outbox-worker` and any active
    `notifications-worker`, run the `migrations` service, start the new
    containers.
  - Helm: the migration Job is a `pre-upgrade` hook that runs while the previous
    pods still serve. Follow
    [Upgrading a running Helm release from 1.0](#upgrading-a-running-helm-release-from-10):
    it checks the values first and then deletes the backend and `outbox-worker`
    Deployments; do not scale them to zero.
  - Profile covers uploaded earlier stay in the object storage under `covers/`.
    They are still served publicly and are no longer removed with an account, so
    delete that prefix after the upgrade. On the production Compose stack, with
    `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD` and `INTERNAL_TLS_SOURCE_DIR` set
    in the shell to their `.env` values:

    ```bash
    image=$(sed -n 's/^ *s3ClientImage: "\(.*\)"$/\1/p' charts/university-ecosystem/values.yaml)
    store=$(docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml ps -q minio)
    export RCLONE_CONFIG_STORE_ACCESS_KEY_ID="$MINIO_ROOT_USER"
    export RCLONE_CONFIG_STORE_SECRET_ACCESS_KEY="$MINIO_ROOT_PASSWORD"
    docker run --rm --network "container:$store" \
      -v "$INTERNAL_TLS_SOURCE_DIR/internal-ca.crt:/internal-ca.crt:ro" \
      -e RCLONE_CONFIG_STORE_TYPE=s3 -e RCLONE_CONFIG_STORE_PROVIDER=SeaweedFS \
      -e RCLONE_CONFIG_STORE_ENDPOINT=https://localhost:9000 \
      -e RCLONE_CONFIG_STORE_ACCESS_KEY_ID -e RCLONE_CONFIG_STORE_SECRET_ACCESS_KEY \
      "$image" --ca-cert /internal-ca.crt delete --dry-run store:uploads/covers
    ```

    The command only lists what it would delete; run it again without
    `--dry-run` to delete. With Helm, delete the `covers/` prefix of the bucket
    `backend.config.storageS3Bucket` in your object store the same way.
  - Going back needs the downgrade: stop the new instances, save the audit head
    marks ([audit chain runbook](runbooks/audit-chain.md#upgrade-and-rollback)),
    run `alembic downgrade 202612220005`, then start the previous release. The
    downgrade recreates the columns, the tables and the indexes, empty. With Helm
    the downgrade runs as a Job, as in the section named above.
  - The `SEMANTIC_SEARCH_ENABLED`, `EMBEDDING_*`, `RATE_LIMIT_GRAPHQL` and
    `CWV_*` variables (plus the chart `cwv` values and the
    `cwv-manual-tester-user-ids` secret key) are no longer read: remove them
    from the environment and values overrides.
- Revision `202612270001` adds the nullable column
  `push_subscriptions.session_id` without rewriting the table; its brief lock
  fails after 10 seconds instead of waiting. For a database already at
  `202612260001`, apply it before starting the upgraded application; earlier
  instances keep working. Existing subscriptions name no session, so the first
  password change or reset, email change or ended session of their account
  deletes them; the browser registers again after its next sign-in
  ([ADR-004](adr/ADR-004-notification-system.md)). Downgrade drops the column;
  stop the upgraded application first.
- Revision `202612270002` erases the rows of `notification_queue_jobs`, whose
  dead-letter administration was removed; `dead_letter_jobs` stays intact. The
  empty table stays, so earlier instances keep working during and after the
  upgrade; a later release drops it. For a database already at `202612270001`,
  apply it before starting the upgraded application. Downgrade cannot restore
  the rows. The `NOTIFICATION_QUEUE_DEAD_LETTER_RETENTION_DAYS` and
  `NOTIFICATIONS_QUEUE_IN_MEMORY_ONLY` variables are no longer read: remove them
  from the environment.
- The chart values `backend.config.minioSecure` and
  `wsHub.config.jetstream.notificationsStream` no longer exist, and the chart
  schema rejects an override file that still sets them: delete them before
  `helm upgrade`. `fileProcessor.config.minioSecure` stays. The `MINIO_SECURE`,
  `TRUSTED_HOSTS` and `NATS_STREAM_NOTIFICATIONS` variables are no longer read
  by the backend and the WebSocket hub.
- Revision `202612270003` erases the rows of `login_history` (the address, user
  agent and location of each sign-in, which the application no longer records);
  the erased rows are lost, so back up the database first if you need them. The
  empty table stays, so earlier instances keep working during and after the
  upgrade; a later release drops it. For a database already at `202612270002`,
  apply it before starting the upgraded application. Downgrade cannot restore
  the rows. The `GEOIP_DATABASE_PATH` variable is no longer read: remove it from
  the environment.
- Revision `202612270010` drops the table `cwv_observations` of the removed
  browser speed measurement intake; the stored measurements are lost, so back up
  the database first if you need them. An earlier release writes to that table,
  so stop every instance of it first. For a database already at `202612270003`,
  apply the revision before starting the upgraded application. Downgrade
  recreates the table, empty.
- For databases already at `202612270010`, apply `202612270020` before starting
  the upgraded application. News and events are then searched in PostgreSQL.
  **PostgreSQL 17 or newer is required**: the last step uses
  `ALTER COLUMN ... SET EXPRESSION`. The migration run refuses an older server
  before the first revision changes anything (the Compose files already run
  PostgreSQL 17). The migration role must not be filtered by row-level security
  (`ue_migrator` is a superuser and is not); this revision refuses such a role
  before it changes anything. The revision adds `news.search_vector` with the
  trigger `ue_search_vector`, fills
  it in committed batches of 500 rows and drops the unused index
  `ix_events_search_vector`. Its last step changes the generated
  `events.search_vector`, which rewrites `events` under an exclusive lock (about
  20 seconds for 100,000 events). It
  waits at most 10 seconds for a lock and lets the fill run for 15 minutes and
  every other statement for 60 seconds; run it again after a failure. Previous
  instances that are already running keep working (they cannot restart). After
  the last step their events page search looks for words as typed in a column
  that holds word stems, so it misses most words, exact ones included, until
  they are replaced; answers cached meanwhile can be served for the cache
  lifetime (5 minutes by default) after that. Downgrade restores the earlier
  event words and their index, rewriting `events` under an exclusive lock again,
  and drops the news column; stop the upgraded application first.
- Revision `202612270030` adds the table `audit_chain_heads` and the index
  `ix_stored_events_chain_order` on `stored_events`. The index is built
  concurrently, so writes go on; if the build is stopped (after 15 minutes, or
  because another transaction stays open for more than 10 seconds), run the
  migrations again: a second run finishes it. For a database already at
  `202612270020`, apply the revision before starting the upgraded application.
  Downgrade drops both, and with the table the head marks: save them first
  ([audit chain runbook](runbooks/audit-chain.md#upgrade-and-rollback)).
- Revision `202612280001` adds the nullable column `users.notification_language`
  (`ru` or `en`, checked by the database) without rewriting the table. The check
  is added `NOT VALID` and validated in a transaction of its own; lock waits fail
  after 10 seconds. For a database already at `202612270030`, apply it before
  starting the upgraded application; earlier instances keep working. An account
  has no stored language until its next sign-in or a switch in the settings
  ([ADR-004](adr/ADR-004-notification-system.md)). Downgrade drops the column and
  the stored choices; stop the upgraded application first.
- Revision `202612290001` adds the nullable column `events.is_published`
  without rewriting the table; lock waits fail after 10 seconds. For a database
  already at `202612280001`, apply it before starting the upgraded application;
  earlier instances keep working. Events that exist already count as published,
  so the clean-up of abandoned drafts never takes them
  ([retention runbook](runbooks/event-image-retention.md#abandoned-event-drafts)).
  Downgrade drops the column; stop the upgraded application first.
- Revision `202612290002` adds the nullable column `chats.dm_key`
  (`varchar(73)`) without rewriting the table and enforces
  `CHECK (dm_key IS NULL OR chat_type = 'dm')`, added `NOT VALID` and validated
  in its own step. The partial unique index `uq_chats_dm_key` is built
  concurrently, so writes continue, and then a batched backfill under
  `ue_rls_bypass` assigns the key only to the oldest direct chat per pair by
  `(created_at, id)`; existing duplicate direct chats stay unmerged with
  `dm_key = NULL`, and direct chats involving an erased account stay
  `dm_key = NULL` (never backfilled). Lock waits fail after 10 seconds, and `statement_timeout = '15min'` spans the entire
  `DO $$` backfill block (not per 1,000-row commit) as well as the index
  statements (re-run safely after an interruption). For a database already at
  `202612290001`, apply it before starting the upgraded application; earlier
  instances keep working. Because `alembic upgrade head` will not re-run
  `202612290002` once it is stamped, after the rolling deploy finishes run the
  backfill SQL (`_BACKFILL_DM_KEYS` from
  `202612290002_enforce_unique_dm_chat_per_pair.py`) once more directly as a
  `ue_rls_bypass` role outside an explicit transaction block (autocommit mode,
  required by `COMMIT;` inside `DO $$`), with session `lock_timeout = '10s'` and
  `statement_timeout = '15min'` reset to `DEFAULT` afterwards;
  `_BACKFILL_DM_KEYS` checks the `ue_rls_bypass` row-level security guard itself
  when run directly. Because `uq_chats_dm_key` is already active under
  `READ COMMITTED`, handle or retry `unique_violation` (`23505`) if upgraded
  instances are creating direct chats concurrently. Downgrade drops the index
  concurrently, then the check constraint and column; stop the upgraded
  application first.
- Revision `202612290003` narrows `ck_schedule_weekday_valid` on `schedule` to
  Monday through Saturday. A preflight stops the migration without deleting rows
  if any Sunday lessons exist; remove or update them first. The check is added
  `NOT VALID` and validated separately, with a 10-second lock timeout. The role
  must see every lesson: one that row-level security filters and that is not a
  member of `ue_rls_bypass` stops before any change. Downgrade restores the
  seven-day check.
- Revision `202612290004` drops twelve redundant indexes concurrently (so reads
  and writes continue; lock waits fail after 10 seconds, statement timeout
  15 minutes, reset to `DEFAULT` afterwards), then inside a transaction (10
  second lock wait, 60 second statement timeout) drops the retired
  `user_stats` table, the unused columns `stored_events.trace_context`,
  `messages.forwarded_from_chat_id`, `messages.forwarded_from_message_id`,
  `invite_codes.used_by_user_id`, and `notification_deliveries.delivered_at`,
  and three redundant indexes on the partitioned notification tables without
  `CONCURRENTLY`: `ix_notification_deliveries_notification_id`,
  `ix_notification_deliveries_notif_channel`, and `ix_notifications_user_id`
  (covered by prefix indexes `ix_notification_deliveries_dedup`,
  `ix_notifications_user_id_read`, and `ix_notifications_user_created`). For a
  database already at `202612290003`, apply it before starting the upgraded
  application; stop earlier instances first because they still map or write
  those columns, and back up `user_stats` first if you need historical rows.
  Downgrade recreates the empty table, columns, foreign keys, and
  non-concurrent indexes (omitting `ONLY` on both `notification_deliveries` and
  `notifications` so all partitions receive
  `ix_notification_deliveries_delivered_at`,
  `ix_notification_deliveries_notification_id`,
  `ix_notification_deliveries_notif_channel`, and `ix_notifications_user_id`),
  then rebuilds the twelve dropped indexes concurrently.
- Revision `202612290005` adds an index on
  `notification_deliveries.notification_created_at`. Each partition gets its own
  index concurrently (reads and writes continue; lock waits fail after 10
  seconds, statement timeout 15 minutes) and then joins the parent index. After
  an interruption run the upgrade again: it drops the unfinished index and
  builds it anew. Downgrade drops the index.
- Update the backend before ws-hub. The new ws-hub reports presence to the
  backend ([ADR-067](adr/ADR-067-presence-under-ws-hub.md)); the previous backend
  refuses those reports and still counts them against ws-hub's chat rate limit,
  so room joins can be refused until the backend is updated. When you go back,
  put the old ws-hub back before the old backend.
- Before stopping the old `outbox-worker` to switch versions, stop the old API
  first and wait until the outbox is empty: `outbox_pending_events_total` reads
  `0`, or `SELECT count(*) FROM stored_events WHERE processed_at IS NULL;`
  returns `0`. If an older `chat.participant_cache_invalidation` event is still
  unprocessed when the new `outbox-worker` starts, it fails closed into
  `failed_outbox_events` (`GET /api/v1/admin/dlq/outbox`); that removed event
  type is no longer needed and its dead-letter entry may be deleted directly
  from `failed_outbox_events`.
- Run Alembic in the designated migrator environment, not with the application's
  runtime login:

  ```bash
  # Supply the ue_migrator connection through the secret-manager integration.
  # Use DATABASE_URL_FILE, or DATABASE_URL when no file is configured.
  alembic upgrade head
  ```

- `DATABASE_URL_FILE` is authoritative; an invalid configured file fails closed.
  Otherwise Alembic uses the effective `DATABASE_URL` from environment/dotenv.
  An explicit `sqlalchemy.url` in `alembic.ini` is only a fallback without an
  effective configured URL; the checked-in ini contains no sample URL.
- Compose's one-off `migrations` service receives `MIGRATION_DATABASE_URL`
  (the production override uses its dedicated secret file), runs the upgrade
  and partition maintenance before API/workers start, and must be used for a
  manual rerun. Keep the same Compose files and environment options as the stand:

  ```bash
  # Base Compose stand:
  docker compose run --rm migrations
  # Production stand:
  docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml run --rm migrations
  ```

  Do not run migrations in `backend`: its `ue_app` login has runtime DML
  permissions, not schema ownership.

- Helm performs the same upgrade automatically through a blocking
  `pre-install,pre-upgrade` hook Job. `connections.existingSecret` must exist
  before `helm install`; its `connections.migrationDatabaseURLKey` (default
  `migration-database-url`) must contain the separate migrator connection,
  not the runtime `database-url`. A failed migration aborts the application
  rollout. Disable `migrations.enabled` only when a separate verified
  deployment pipeline owns schema migrations.
- Enable Helm backups with `backup.enabled=true`: an init container creates a
  custom-format `pg_dump`, then `rclone` (`backup.s3ClientImage`) uploads it
  to the configured bucket. This requires `backup-database-url` in the connection Secret and
  `minio-access-key`/`minio-secret-key` in the application Secret.
  The default schedule is `backup.schedule: "0 2,14 * * *"`, that is, every 12 hours
  (owner decision 2026-12-17). Compose runs the `db-backup` sidecar on the same cadence
  (owner decision 2026-12-20, [Database backups](#database-backups));
  see the [backup cadence](runbooks/database-backup-restore.md#backup-cadence).

### Upgrading a running Helm release from 1.0

Revisions `202612220002`, `202612260001` and `202612270010` remove tables and
columns that release 1.0 uses, and the chart runs the migrations in a `pre-upgrade` hook, while the
old pods still serve. So stop the two Deployments that use the database before
the upgrade. The API is unavailable from step 2 until the new pods are ready.
`$RELEASE` and `$NAMESPACE` are the name and the namespace of the release
(`HELM_RELEASE_NAME` and `K8S_NAMESPACE` of the `deploy.yml` environment).

1. Before anything changes:
   - The application database must run PostgreSQL 17 or newer (`SHOW
     server_version;`): the migration of this release refuses an older server
     before it changes anything.
   - With `deploy.yml`, make sure that its environment has a required reviewer
     (repository settings, Environments), and add one before you start a run.
     Without a reviewer the `deploy` job does not wait: it upgrades under the
     running 1.0 pods, whose backend fails on the dropped columns and whose
     `outbox-worker` moves messages to the dead letter queue.
   - Check the values against the new chart, in a checkout of the release (the
     chart dependencies are committed with it). The command must exit 0. For an
     upgrade by hand, pass every `--values` and `--set` that your `helm upgrade`
     will have:

     ```bash
     helm template "$RELEASE" charts/university-ecosystem --namespace "$NAMESPACE" \
       --values <your values file> > /dev/null
     ```

     With `deploy.yml` the values file alone does not pass, because
     `.github/scripts/deploy-helm.sh` fills in the rest. Run the script instead:

     ```bash
     bash .github/scripts/deploy-helm.sh render > /dev/null
     ```

     Export first what the `env` block of the step `Deploy Helm release atomically`
     names, as the environment has it, and `REGISTRY` and `GITHUB_REPOSITORY`.
     `DEPLOY_VERSION` and the image digests can be any well-formed ones (40 hex
     digits; `sha256:` and 64 hex digits). The `lint` mode of the script, which
     the workflow runs, does not report a missing required value.

     Values of 1.0 fail the check: remove the whole `cwv` block,
     `backend.config.spotifyTokenSecret`, `backend.config.minioSecure`,
     `backend.config.elasticsearchURL`, `backend.config.elasticsearchPassword`,
     `gateway.config.h3Enabled`, `wsHub.config.ticketTTLSeconds`,
     `wsHub.config.jetstream.notificationsStream`, `networkPolicy.elasticsearch`
     and `networkPolicy.outboxWorkerHTTPSEgress`, where your values set them; with
     `internalHttpMTLS.enabled` also set the new
     `internalHttpMTLS.frontendSpiffeID`.
   - Check the TOTP key ring as
     [TOTP enrollment encryption key migration](#totp-enrollment-encryption-key-migration)
     says: 1.1 does not start with a stray character that 1.0 ignored.
   - Note the release revision
     (`helm history "$RELEASE" --namespace "$NAMESPACE"`) and the database
     revision (`SELECT version_num FROM alembic_version;` in the application
     database: `202612140001` on 1.0.1, `202612130001` on 1.0.0).
   - Give 1.1 what it reads and 1.0 did not. The chart now runs the reminder
     worker (`notifications-worker`). It logs in to the database as `ue_worker`, a
     `LOGIN NOSUPERUSER NOBYPASSRLS` member of `ue_rls_bypass`;
     `infrastructure/postgres-roles/bootstrap-app-roles.sql` of 1.0 already
     creates this login. In the application database,
     `SELECT pg_has_role('ue_worker', 'ue_rls_bypass', 'MEMBER');` must return
     `t`. If it does not, run that script of 1.0 again, not the one of 1.1: the
     1.1 script also narrows the rights of `ue_app`, and 1.0 is still serving.
     Then put the URL of the login into the connection Secret as
     `notifications-database-url` (with External Secrets: the Vault path
     `university/connections`): the value of `database-url` with `ue_worker` and
     its password as the login. Without the login or the key the new pod does not
     start, and the upgrade fails after the migration.

     The other logins and keys are those of 1.0:

     - in the connection Secret, `database-url` (login `ue_app`),
       `migration-database-url` (login `ue_migrator`), `redis-backend-url`,
       `redis-gateway-url`, `rate-limit-storage-uri`, `redis-revocation-url`,
       `nats-url`, `nats-auth-token`, and when switched on `keda-postgresql-url`
       (KEDA PostgreSQL scaler) and `backup-database-url` (`backup.enabled`);
     - in the application Secret, `jwt-secret`, `jwt-rsa-private-key`, `jwt-rsa-public-key`, `internal-hmac-secret`, `ws-hub-internal-secret`, `csrf-hmac-secret`, `token-hmac-secret`, `idempotency-hmac-secret`, `audit-log-secret`, `spicedb-preshared-key`, `minio-access-key`, `minio-secret-key`, `temporal-api-key`, `mfa-totp-encryption-keys`, `mfa-email-otp-hmac-keys`, `mfa-email-otp-active-hmac-key-id`, `mfa-email-delivery-keks`, `mfa-email-delivery-active-kek-id`, `mfa-trusted-device-hmac-keys`, `mfa-trusted-device-active-hmac-key-id`, and `smtp-password` when `smtp.user` is set and `vapid-private-key` when Web Push is on (both new since 1.0).
     - `redis-password`, `nats-server.conf`, and `ca.crt`, `tls.crt`, `tls.key`
       in each of the two internal gRPC Secrets.

     Staging and production also need the variables `SMTP_HOST` and `MAIL_FROM` of
     the GitHub Environment (new since 1.0).

     The network policy of the chart admits only PostgreSQL pods of the cluster. If
     the database runs outside the cluster, add a NetworkPolicy of your own that
     admits egress from the pods
     `app.kubernetes.io/component=notifications-worker` to it, as yours does for
     the backend.

     Then check, before anything is deleted, that no key is missing. With
     `deploy.yml`, start a run with `check-secrets-only` on and approve it: it
     reads the Secrets, deploys nothing and must succeed. For an upgrade by hand,
     with the values of your `helm upgrade` (the command prints names, never a
     value):

     ```bash
     helm template "$RELEASE" charts/university-ecosystem --namespace "$NAMESPACE" \
       --values <your values file> --set deploymentContract.enabled=true \
       --show-only templates/deployment-contract.yaml \
       | python3 -I .github/scripts/check_secret_keys.py "$NAMESPACE"
     ```
2. With `deploy.yml`, start the run that deploys now, with `rotate-mfa-keys` off
   (the rotation needs a running `outbox-worker`) and `check-secrets-only` off,
   and go on only when the `deploy` job waits for
   the approval of its environment: earlier, the API would be down during the
   tests and the image checks. Then delete the two Deployments; the upgrade
   creates them again:

   ```bash
   kubectl delete deployment --namespace "$NAMESPACE" \
     --selector "app.kubernetes.io/instance=$RELEASE,app.kubernetes.io/component in (backend,outbox-worker)" \
     --cascade=foreground --wait=true --timeout=5m
   ```

   Two `deleted` lines are expected; `No resources found` means a wrong name, and
   the upgrade would then run under the old pods.

   Do not scale them to zero instead. With `backend.autoscaling.enabled` the
   chart renders no `replicas`, so the upgrade leaves the backend at zero, an HPA
   does not start a target from zero, and the smoke test fails.
3. Back up the database; the application no longer writes to it.
4. Run the upgrade: approve the `deploy` job, or run `helm upgrade` with the flags
   of the
   [release sequence of the chart](../charts/university-ecosystem/README.md#safe-render-and-release-sequence);
   without `--rollback-on-failure` a failed upgrade is not rolled back. The backend
   starts with one replica and the HPA raises it to its minimum.

If you stop before step 4 (the backup fails, or the run cannot be approved),
cancel the waiting run and run
`helm rollback "$RELEASE" <release revision of step 1> --namespace "$NAMESPACE" --wait`:
it brings 1.0 back.

**If the run fails**, wait until no migration Job is running
(`kubectl get jobs --namespace "$NAMESPACE"`), then read the database revision
again (`SELECT version_num FROM alembic_version;`).

- **The same as in step 1.** The database is unchanged and 1.0 works on it. Run
  `helm rollback "$RELEASE" <release revision of step 1> --namespace "$NAMESPACE" --wait`:
  it creates the two Deployments again if they are missing. Do not delete them.
  Correct the cause and start again at step 1.
- **Another one, and the upgrade did not complete** (`helm history` does not show
  the new revision as `deployed`). 1.0 does not start on this database
  (`DB schema mismatch`), and its `outbox-worker` runs and moves the messages it
  can no longer handle to the dead letter queue. Run the command of step 2 again
  at once, correct the cause and repeat step 4. Revisions that were already
  applied are not applied again. A killed run can leave the revision
  `pending-upgrade` or `pending-rollback`, and Helm then refuses a new upgrade:
  in that case run
  `helm rollback "$RELEASE" <release revision of step 1> --namespace "$NAMESPACE"`
  first, without `--wait`, and then the command of step 2.
- **The upgrade completed (`Upgrade complete`) and a later check failed** (smoke
  test, Kyverno): the workflow rolls back to 1.0. The new backend pods keep
  serving, because the 1.0 pods never become ready, but the 1.0 `outbox-worker`
  replaces the new one. Run
  `helm rollback "$RELEASE" <revision of the upgrade> --namespace "$NAMESPACE" --wait`:
  1.1 again, without downtime and without a migration. Then correct the cause.

After the upgrade has succeeded, send the dead-lettered messages again:
`GET /api/v1/admin/dlq/outbox` lists them and
`POST /api/v1/admin/dlq/outbox/{failure_id}/requeue` requeues one (an
administrator's request with the `X-Internal-Token` header). An MFA e-mail code
cannot be requeued: the user asks for a new one.

**To return to 1.0**, downgrade the database with the new image first; the 1.0
image does not contain the new revisions. The downgrade drops what only 1.1 holds:
the links of lessons to teacher accounts, the known sign-in devices, the
sign-in links of push subscriptions and the audit head marks, and on 1.0.0 also
the chat join times. The removed tables and columns come back empty. To upgrade
again later, save the head marks before the downgrade
([audit chain runbook](runbooks/audit-chain.md#upgrade-and-rollback)). Restore
the backup of step 3 of the upgrade only if the downgrade fails: everything
written after it is lost.

1. Delete the Deployments that use the database. 1.1 has a third one, the
   reminder worker:

   ```bash
   kubectl delete deployment --namespace "$NAMESPACE" \
     --selector "app.kubernetes.io/instance=$RELEASE,app.kubernetes.io/component in (backend,outbox-worker,notifications-worker)" \
     --cascade=foreground --wait=true --timeout=5m
   ```
2. Write the hooks of the upgrade to a file:
   `helm get hooks "$RELEASE" --namespace "$NAMESPACE" --revision <revision> > downgrade.yaml`.
   Take the newest revision that an upgrade made, not a `Rollback to` revision,
   whose Job has the 1.0 image. Keep only the Job in the file, name it
   `schema-downgrade` and set its command to
   `["alembic", "downgrade", "<database revision>"]`: `202612140001` for 1.0.1 and
   `202612130001` for 1.0.0. Keep the labels of its pods: the network policy of
   the migration selects them.
3. Run `kubectl apply --namespace "$NAMESPACE" -f downgrade.yaml`, then
   `kubectl wait --namespace "$NAMESPACE" --for=condition=complete --timeout=15m job/schema-downgrade`.
   If the Job does not complete, read
   `kubectl logs --namespace "$NAMESPACE" job/schema-downgrade`, and remove it with
   `kubectl delete job schema-downgrade --namespace "$NAMESPACE"` before a second
   `apply`: under the same name `apply` does not run it again.
4. Run
   `helm rollback "$RELEASE" <release revision of step 1 of the upgrade> --namespace "$NAMESPACE" --wait`.
   `--history-max 10` keeps ten revisions, so return before that one is pruned.

The 1.0 pods need the `spotify-token-secret` and `elasticsearch-password`
entries of the external Secret. After the return, rebuild the search indices
of 1.0 with content writes paused (`python -m app.cli search reindex` in a
backend pod): they miss what was written on 1.1 and still hold what was
deleted or hidden there.

### Database connection pool

- In production environments use the SQLAlchemy pool: set `DATABASE_POOL_SIZE` (base pool size), `DATABASE_MAX_OVERFLOW` (additional connections above the pool), `DATABASE_POOL_TIMEOUT` (seconds to wait for a free connection), and `DATABASE_POOL_RECYCLE` (seconds before a forced connection close). `_CPU_COUNT` is the CPU count detected by the application. Default values are `_CPU_COUNT * 2 + 1`, `_CPU_COUNT * 4`, `30`, and `540` respectively. These values apply per process; the overall connection budget must account for processes and replicas.
- SQLite connections use `NullPool`, so each connection opens anew and pool size, overflow, timeout, and recycle settings are ignored. PostgreSQL uses the configured SQLAlchemy pool in development and testing as well as production; include these processes in the connection budget.
- Before deploying to PostgreSQL or another production database, choose values within the database limits. For example, on a server limited to 20 connections you could set `DATABASE_POOL_SIZE=5` and `DATABASE_MAX_OVERFLOW=5`, leaving room for background jobs and external tools.

### News and event search

- `GET /api/v1/search` and the search of the events page use PostgreSQL full-text
  search over stored columns: `events.search_vector` is generated and the
  trigger `ue_search_vector` fills `news.search_vector`. Russian and English
  word forms are found, typos are not. Nothing needs to be built after a
  deployment or a restore, and there is no SQLite fallback: run search against
  PostgreSQL. No index helps: under row-level security each query reads the
  whole table.
- The Elasticsearch server of release 1.0 is removed, see
  [Upgrading from a release with Elasticsearch](#upgrading-from-a-release-with-elasticsearch).

### Search text in traces and logs

- The backend and gateway remove the typed text (`q`, `search`, `query`,
  `full_name`, `location`, `loc`) from the addresses in traces and Sentry
  reports, and the browser does the same in its OpenTelemetry traces and Sentry
  reports. The gateway and Caddy logs hide the same parameters. The text can
  still appear in server error messages (a database error, for example) inside
  traces and Sentry reports.
- By default the ingress-nginx access log contains the query string (the
  `$request` and `$http_referer` fields): to keep it out, set your own
  `log-format-upstream` in the controller ConfigMap with `$request_method $uri`
  in place of `$request` and without `$http_referer`.

### News bodies

- `news.content` and `news.content_en` hold the Markdown as typed. The sanitizer
  still removes every tag and attribute outside its allow-list, but no longer
  stores `&`, `>` or a harmless `<` as character references. The value is
  therefore not HTML: a consumer that builds HTML from it must sanitize or escape
  it itself (the web renderer builds React nodes through its own allow-list).
- A `<` before a Latin letter that belongs to no HTML element (for example
  `x <y`, `List<String>`, `<name@host>`, `<https://...>`) stays as typed in
  stored news bodies and push summaries, and stays visible in the web client
  (`http` and `https` autolinks become links; an e-mail address in angle
  brackets renders as plain text, not as a `mailto:` link). The same holds for a
  formatting letter used in prose (`a <b and c = d`): it is a tag only when it
  is closed on its line (`x <b word>`), or when it runs over several lines and
  is well formed there (only quoted attribute values or an active attribute, no
  other `<`, no blank line).
- A `<` whose tag would take an active attribute (see below) but is never
  closed by `>` is stored as `&lt;`, so the text after it is kept and nothing
  can act. A body without Markdown shows such a reference literally.
- Other real HTML element names are still handled as tags, including inside
  Markdown code spans (`List<Map>`, `Optional<Object>`), even when no `>` closes
  them.
- Complete unknown would-be tags with a value for `on…`, `style`, `class`, `id`, `href`,
  `xlink:href`, `src`, `srcdoc`, `action`, or `formaction`, or with a dangerous
  URL scheme (`javascript:`, `data:`, `vbscript:`, `file:`) in any attribute
  value, angle-bracket links with dangerous schemes, HTML comments and
  declarations (`<!--`, `<!`, `<?`), and non-allowlisted HTML elements are still
  removed as before, and handled as tags in the web client.
- Consumers that build HTML from stored news bodies must still sanitize or
  escape them and use the same HTML element list
  (`frontend/src/utils/htmlTags.ts` mirrors `app/utils/sanitization.py`).
- Upgrade: revision `202612220005` repairs existing rows once, in batches, without
  changing their meaning. It needs a role that row-level security does not filter
  (`ue_migrator`) and stops otherwise. Instances of an earlier release that save
  an article during a rolling update store the old form again; saving that article
  once more repairs it. Cached news lists keep the old text until they expire.
  Downgrading changes no data. No new migration is required for the angle-bracket
  rule, and articles already truncated before the update are not restored
  automatically.

### Background task metrics

- `/metrics` publishes counters and histograms for background cleanup jobs:
  - `periodic_task_event_image_cleanup_*` — removal of unused event images.
  - `periodic_task_privacy_cleanup_*` — cleanup of privacy artifacts.
- The other scheduled cleanups have no dedicated
  `periodic_task_*` metrics.
- `periodic_task_event_image_cleanup_*` only increments `*_errors_total` (when
  cleanup is refused while old uploads look unused).
- `periodic_task_privacy_cleanup_*` tracks all four series via
  `track_execution()`:
  - `*_runs_total` — number of successful iterations.
  - `*_errors_total` — number of runs ending with an exception.
  - `*_deleted_total` — total number of deleted records across all time.
  - `*_duration_seconds{_bucket,_sum,_count}` — execution time histogram.

### Frontend build

```bash
# example
cd frontend
cp .env.example .env.local      # if needed
VITE_APP_RELEASE=$(git rev-parse --short HEAD) \
  VITE_BACKEND_ORIGIN=https://api.example.com npm run build
```

- Localized PWA manifests are generated from
  `frontend/public/manifest.source.json` (repository-root path; from the
  `frontend` directory shown above, use `public/manifest.source.json`). Run
  `npm run generate:manifests` before building or `npm run manifests:check` to
  ensure the generated files in `frontend/public/` are up to date.

### Offline PWA behaviour

- When a navigation request fails, the Service Worker returns the precached SPA shell
  (`_shell.html`); if that shell is unavailable, the handler returns an error. The
  separately precached `offline.html` can be opened directly but is not this fallback.
- Cacheable GET requests under `/api/` use a session-scoped NetworkFirst cache only
  after the worker confirms the current session. The cache is limited to 100 entries
  for one hour; requests without confirmed identity and `no-store` requests go to the
  network without this cache. The worker does not synthesize empty API placeholders or
  `X-Offline-Fallback`/`X-Offline-Resource` headers.
- `/static/` assets use StaleWhileRevalidate (100 entries, seven days). Explicit
  `/media/` requests use public or session-private cache rules, and generic image
  requests use CacheFirst (200 entries, 30 days).
- The interactive map and its lazy MapLibre chunks are intentionally excluded from the
  install-time precache so the manifest stays below a conservative CacheStorage budget.
  The offline shell and generic fallback page remain usable without a network; the map
  route (including its static list) requires a network after a cold offline navigation.
- Production builds fail closed when the aggregate precache exceeds 4,800,000 bytes. This leaves
  headroom for Firefox and WebKit and prevents heavy lazy chunks from silently returning.
  Chromium E2E coverage builds (`E2E_COVERAGE=true` and
  `FRONTEND_BUILD_UNMINIFIED=true`) use a separate 9,000,000-byte diagnostic ceiling;
  that unminified artifact is not deployable.
- Use the Chromium E2E tests below to check cached payloads and an unvisited route that must load and hydrate from the precached shell while offline. These tests mock API responses; see the [live acceptance lane](../TESTING.md) for deployed Core checks.

  ```bash
  cd frontend
  npm run test:e2e -- --project=chromium offline.spec.ts offline-shell-fallback.spec.ts
  ```

### TOTP enrollment encryption key migration

Staging and production require `MFA_TOTP_ENCRYPTION_KEYS` in the application
Secret for the API and migration Job. Set the non-secret
`MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID` directly in the deployment environment; it is
not a file-backed secret. The explicit `outbox-worker` and
`notifications-worker` roles remain keyless for TOTP, and any TOTP crypto call
there fails closed. The active key
must be independent of the key that older releases derived from `SECRET_KEY`;
non-active ring entries exist only to decrypt legacy enrollments. If existing
TOTP rows were encrypted with the key of the removed Spotify integration (the
value of its former `SPOTIFY_TOKEN_SECRET` setting), keep that same key material
under a non-active TOTP key ID while publishing a newly generated active TOTP
key, and do not delete the old value before the rows are rotated. Never copy key
material into a command, shell history, log, or documentation.

Upgrading from v1.0.x: check the ring before the upgrade. Older releases ignored
stray characters in a key, such as a second `:`, a space or a line break; a
deployment with such a character now stops at start and names the entry number.
Remove the stray characters, or add a missing `,` between two entries. The key
itself does not change.

Before any scan or rotation, drain every API/backend instance running
pre-isolation code that can still write TOTP ciphertext with the former Spotify
key or `SECRET_KEY` fallback. Proceed only when the active enrollment writers are the
isolated release, which always encrypts new TOTP enrollments with the active
TOTP key. Keep this writer set and code version stable from the initial scan
through every rotation batch, the final no-legacy full-table dry run, and legacy
ring retirement. Do not roll back, scale an older ReplicaSet, or introduce a
mixed writer release during this window. If the writer set changes, retain the
legacy key and restart the verification sequence after restoring the stable
isolated writer set.

With the new ring provisioned and the isolated writer set stable, first run the
read-only bounded scan:

```bash
python scripts/rotate_totp_encryption_keys.py --batch-size 100
```

Review its counts, then explicitly rotate rows in bounded transactions:

```bash
python scripts/rotate_totp_encryption_keys.py --apply --batch-size 100
```

The script locks selected rows on PostgreSQL and uses an exact-row
compare-and-swap update. An unreadable ciphertext or changed row aborts its
current batch. Earlier committed batches remain safe to rerun because rotation
is idempotent.

After a successful apply, keep the legacy entry in the normal decrypt ring while
staging a verification ring without it. Run the read-only scan against the same
database and with the same active TOTP key. Confirm the command succeeds,
`scanned` matches the complete enrollment count, and `would_rotate=0`; any
decryption failure or changed count blocks retirement. Only then remove the
legacy material from the TOTP ring used by every API and migration process.

Production key provisioning, a full-table dry run and apply, post-rotation
validation, and legacy-key retirement are operator actions and remain pending;
the source change does not claim that existing production data has been rotated.

### Upgrading from a release with imgproxy

The unused imgproxy service is removed: delete `IMGPROXY_KEY`, `IMGPROXY_SALT`
and `IMGPROXY_BASE_URL` from `.env` and `.env.docker` (leftover values are
ignored), and remove the old container, which the upgrade does not stop by itself.

### Upgrading: the authenticator issuer name

The default `MFA_TOTP_ISSUER` is now `GUU Ecosystem`: enrolled authenticators
keep their old label and their codes go on working, and an installation that
sets its own `MFA_TOTP_ISSUER` is not changed.

### Upgrading: two chart values are gone

The chart schema now rejects `gateway.config.h3Enabled` and
`wsHub.config.ticketTTLSeconds`: remove them from your own Helm values before the
upgrade. The gateway serves plain HTTP; TLS and HTTP/3 are the job of the ingress
or Caddy in front of it. The backend alone sets the lifetime of a WebSocket ticket.

### Upgrading: the SpiceDB schema lost unused definitions

`schema.zed` no longer defines `folder`, `document`, `resource`, `tenant`, `campus`
and `course`, nor `semester#campus`, `group#course`, `group#campus`, `group#manage`,
`event#tenant` and `event#campus`. Write the new schema with your usual tool.
SpiceDB refuses the write (`INVALID_ARGUMENT`) while a relationship of one of them
exists; only a relationship added by hand can. Delete those first, and export them
before that if you may want them back. The commands and the rollback are in
[ADR-008](adr/ADR-008-spicedb-rebac.md#2026-12-27-unused-definitions-and-relations-are-removed).

### Upgrading from a release with Pyroscope

Continuous profiling is removed: delete `ENABLE_PROFILING` and
`PYROSCOPE_SERVER_ADDRESS` from `.env` and `.env.docker` (values left behind are
ignored). If you ran `docker-compose.observability.yml`, remove the old
`pyroscope` container (the upgrade does not stop it) and, when the old profiles
are not needed, the `pyroscope-data` volume.

### Upgrading: the trace volume of the observability overlay

`docker-compose.observability.yml` no longer gives Tempo a volume of its own: on
top of `docker-compose.yml` the traces are now stored in the `tempo_data` volume
of the base file. Traces written by an earlier release are not shown after the
upgrade. They stay on disk in the volume `tempo-data` (Compose puts the project
name in front of it). Remove that volume when you no longer need them, unless you
also run `docker-compose.full.yml`, which still stores its traces there.

### Upgrading from a release with the Spotify integration

The integration is removed ([ADR-062](adr/ADR-062-remove-spotify-integration.md)).

1. Stop every instance of a release that still had the integration before this
   upgrade: revision `202612220002` drops the `spotify_integrations` table, which
   such an instance reads. With Helm, follow
   [Upgrading a running Helm release from 1.0](#upgrading-a-running-helm-release-from-10).
2. The migration deletes every stored Spotify token, profile name and last played
   track. A downgrade does not bring them back. Backups taken before the upgrade
   still hold them, so keep protecting those backups until they expire.
3. Remove `backend.config.spotifyTokenSecret` from your own Helm values: the chart
   schema rejects it. A `spotify-token-secret` entry in an external Secret is
   ignored; delete it once you no longer need to return to 1.0, whose pods do not
   start without it.
4. `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, `SPOTIFY_REDIRECT_URI`,
   `SPOTIFY_SCOPES`, `SPOTIFY_OAUTH_STATE_SECRET`, `SPOTIFY_TOKEN_SECRET` and their
   `_FILE` / `_SOURCE_FILE` forms are no longer read. Keep the old token key until
   no TOTP enrollment depends on it (see the section on TOTP key migration above),
   then delete it and revoke the application in the Spotify developer dashboard.

### Upgrading from a release with Elasticsearch

The search server is removed
([ADR-066](adr/ADR-066-search-in-postgresql.md)): news and events are searched in
PostgreSQL, and nothing reads or writes the indices `news` and `events`. They held
copies of rows that PostgreSQL has, so there is nothing to export or rebuild, and
the command `python -m app.cli search reindex` is gone. `ELASTICSEARCH_URL`,
`ELASTICSEARCH_USER`, `ELASTICSEARCH_PASSWORD` with its `_FILE` / `_SOURCE_FILE`
forms and `ELASTIC_PASSWORD` are no longer read; leftover values are ignored.

The upgrade deletes nothing of the old server. Do that by hand:

- Local stack (`start-docker.ps1`): the old container keeps running and keeps its
  volume. Remove both:

  ```bash
  docker rm -f university_ecosystem-elasticsearch-1
  docker volume rm university_ecosystem_elasticsearch-data
  ```

- Production Compose: the search server was your own. Shut it down, delete the
  password file that `ELASTICSEARCH_PASSWORD_SOURCE_FILE` names and remove that
  variable and `ELASTICSEARCH_URL` from `.env`.
- Helm: the chart schema rejects the four values named in step 1 of the upgrade
  from 1.0. A private address of `networkPolicy.outboxWorkerHTTPSEgress` that is
  not the search server goes into `networkPolicy.httpsEgress.privateCIDRs`
  (public addresses on port 443 are open already). Keep your search server and the
  `elasticsearch-password` entry of the external Secret until you no longer need
  to return to 1.0, whose pods do not start without the entry; then delete both.
  With `deploy.yml`, delete the environment variables `ELASTICSEARCH_URL` and
  `ELASTICSEARCH_EGRESS_CIDRS` at that time too.

### Upgrading from a release with the `files.process` queue

The file processor takes its work over gRPC and Temporal only. An existing installation keeps
an empty NATS stream `FILES_PROCESS` with its consumer `file-processors-temporal`; both are
harmless. `FP_NATS_URL` and `FP_NATS_URL_FILE` are no longer read. Remove
`fileProcessor.config.natsURL` from your own Helm values, because the chart schema rejects it.
`keda.fileProcessor.natsJetstream` and `keda.fileProcessor.minReplicas` are ignored.

### Upgrading: clear old stored error texts

Earlier releases stored the raw text of an error in `stored_events.last_error`,
`failed_outbox_events.error_message` and `dead_letter_jobs.error_message`. Such a
text can hold values from the database, and the admin API shows it
([ADR-012](adr/ADR-012-centralized-logging.md#database-error-text)). The new
release cleans only what it stores itself, and no migration rewrites old rows.
Run this clean-up once:

1. Who: the database administrator, with the `ue_migrator` login. These three
   tables have no row level security, so the statements reach every row of every
   tenant.
2. When: after every instance of the old release (API, outbox and task workers)
   has stopped, and before the new release starts. Later it would also replace the
   texts that the new release wrote.
3. Run:

   ```sql
   BEGIN;
   UPDATE stored_events SET last_error = 'Removed at the upgrade: the old text could hold database values'
    WHERE last_error IS NOT NULL;
   UPDATE failed_outbox_events SET error_message = 'Removed at the upgrade: the old text could hold database values';
   UPDATE dead_letter_jobs SET error_message = 'Removed at the upgrade: the old text could hold database values'
    WHERE error_message IS NOT NULL;
   COMMIT;
   ```

4. What is lost: the old error text, so you can no longer see from it why an
   event or a job failed. Rows, their status, retry and error counters, payloads
   and times stay, so failed work can still be replayed. Copy what you still need
   for a diagnosis first. Backups taken before still hold the old texts.

### Audit log signing

- `AUDIT_LOG_SECRET` signs audit log entries (HMAC-SHA256) and should be distinct from `SECRET_KEY`.
- `AUDIT_LOG_SECRET` accepts comma-separated keys: the first signs new entries and configured keys verify existing supported signatures. No supported migration is provided for both audit logs and `StoredEvent` chains. Do not retire a key required by retained records until a reviewed migration and verification account for every affected record; do not put a compromised historical key in the serving configuration. See the [MVP master plan](superpowers/plans/MVP_MASTER_PLAN.md) for inventory and legacy-signature limitations.
- Each hash chain of `stored_events` also keeps a signed mark of its newest record, so that records removed from its end are reported ([ADR-068](adr/ADR-068-signed-audit-chain-head.md)). After the upgrade to revision `202612270030`, run `python -m app.management.audit_chain mark` once in the `migrations` service; checking the chains is described in the [audit chain runbook](runbooks/audit-chain.md).

## Internal TLS for production Compose

In production the Go services run with `VITE_ENVIRONMENT=production` (gateway and ws-hub) and `FP_ENVIRONMENT=production` (file-processor). Production mode refuses plaintext, so `docker-compose.prod-tls.yml` serves every hop they use over TLS from one private CA ([ADR-058](adr/ADR-058-production-internal-tls.md)):

| Hop | Server certificate | Client identity |
|---|---|---|
| gateway to file-processor (gRPC) | `file-processor-grpc-server`, SAN `file-processor` | `gateway-grpc-client`, URI SAN `spiffe://university.ecosystem/ns/default/sa/gateway` |
| file-processor health probe | same server | `file-processor-health-client`, URI SAN `spiffe://university.ecosystem/ns/default/sa/file-processor-health` |
| file-processor to Temporal frontend | `temporal-frontend`, SAN `temporal` | none; the Temporal JWT authorizes |
| gateway, ws-hub, file-processor, backend, notifications-worker to Tempo (OTLP) | `tempo-otlp`, SAN `tempo` | none |
| backend, outbox-worker, file-processor, backup-agent, minio-init, and Caddy to the S3 object store | `object-storage`, SAN `minio` (and `localhost`, `127.0.0.1` for the health probe) | none |

The file-processor accepts exactly the two client URI SANs above; a certificate from the same CA with another identity is refused.

Operator steps:

1. Create the certificates on a trusted machine. The CA key stays in `--ca-dir`, outside the directory Compose reads; keep it offline and back it up:

   ```bash
   uv run --frozen python scripts/generate_internal_tls.py \
     --output-dir /etc/university/tls --ca-dir /root/university-internal-ca
   ```

   The tool writes thirteen files into `--output-dir` (the CA certificate plus a certificate and key for each service). Leaves are valid for 180 days (`--leaf-days`), the CA for five years (`--ca-days`).
2. Set `INTERNAL_TLS_SOURCE_DIR=/etc/university/tls`. Compose mounts the files as file secrets and does not remap uid, gid or mode, so grant read access to each key for the identity that reads it: `gateway-grpc-client.key` to gateway, `file-processor-grpc-server.key` and `file-processor-health-client.key` only to file-processor (both UID 65532 in the shipped images), `temporal-frontend.key` to Temporal (UID 1000), `tempo-otlp.key` to Tempo (UID 10001), `object-storage.key` to the object store (root). Certificates are public. Do not make keys world-readable.
3. Start with the four-file command above. The gateway, ws-hub and file-processor fail at startup, with the missing variable named, if any production requirement is absent; with `--profile temporal`, `docker compose ps` shows the file-processor healthy only after its TLS health probe passes.
4. Renew before the leaves expire: run the same command again with the same `--ca-dir` and `--force`, then restart the affected services (they load certificates once). To replace the CA itself, create a new `--ca-dir`, issue new leaves, and restart everything together.

The containers of the Go services trust only the internal CA (`SSL_CERT_FILE` points at it). A service that must reach a public HTTPS endpoint, for example a Sentry DSN on the gateway, needs a bundle that also carries the public roots.

Plaintext remains in two places and is not part of this decision: internal HTTP to the backend (`http://backend:8000` from gateway, ws-hub, frontend, and file-processor, [ADR-054](adr/ADR-054-mvp-docker-compose-deployment-target.md)) and the NATS, Redis and PostgreSQL connections. The development, test and live stacks (`docker-compose.full.yml`, `docker-compose.live.yml`, `docker-compose.test*.yml`, `start-docker.ps1`) stay explicitly non-production and plaintext.

### One source for the internal HMAC secret

`INTERNAL_HMAC_SECRET` signs the identity headers the gateway adds and the file-processing capability proofs. In the production stack the backend, the gateway (`INTERNAL_HMAC_SECRET_FILE`, `FILE_PROCESSING_CAPABILITY_SECRET_FILE`) and the file-processor (`FP_PROCESSING_CAPABILITY_SECRET_FILE`) all read the one Compose secret `internal_hmac_secret`, so their values cannot diverge. Helm does the same through the `internal-hmac-secret` key of the application Secret. A missing, empty or weak value stops each Go service at startup in production mode.

## Docker image

- `frontend.Dockerfile` uses separate stages for Rust/WASM compilation, build/runtime dependency installation, and the TanStack Start SSR build. The final image uses the digest-pinned `node:24.24.0-alpine3.24` reference, runs as the unprivileged `app` user (UID `10001`), and contains only production dependencies, WASM packages, `dist/`, and the SSR launcher.
- `VITE_BACKEND_ORIGIN` remains the frontend build-time fallback. Node SSR first reads the runtime `BACKEND_ORIGIN`, so one immutable image works with different Compose/Helm service names; the chart and Compose already provide the internal backend address. Browser API requests stay same-origin and flow through the gateway.
- Static files and SSR are served by `frontend/scripts/server-prod.mjs`: files in `/assets/` and `/fonts/` receive `Cache-Control: public, max-age=31536000, immutable`, HTML receives `no-store, private, max-age=0`, `/sw.js` and `/registerSW.js` receive `no-store, no-cache, must-revalidate, max-age=0`, and other static files receive `no-cache`.
- The container listens on port `3000` on the internal `frontend_net`; Compose publishes Caddy on host ports `80` and `443`. The local full-Compose Caddyfile serves the app on `:80` without an HTTPS redirect; production browser access must use HTTPS. Caddy proxies requests to `frontend:3000`. Docker health checks `/healthz` inside the container, while `start-docker.ps1` separately verifies the rendered `/login` route through Caddy.

Use the [full Compose startup instructions](../README.md#2-ignition) to build and serve the frontend through Caddy along with the API gateway and WebSocket hub.

## Edge reverse proxy

The edge-routing configuration is `infrastructure/Caddyfile` for the full stack (`docker-compose.full.yml`, used by `start-docker.ps1`) and `services/caddy/Caddyfile` for the base `docker-compose.yml`: Caddy proxies SSR to `frontend:3000`, API traffic to the gateway/backend, and WebSockets to ws-hub under one origin. This prevents CORS and Service Worker divergence. If an environment requires Nginx, it must proxy Node SSR instead of serving `dist/client` as a static SPA:

```nginx
server {
    listen 443 ssl;
    server_name app.example.com;

    location / {
        proxy_pass http://frontend:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /static/ {
        proxy_pass https://api.example.com/static/;
        proxy_set_header Host api.example.com;
        proxy_set_header X-Forwarded-Proto https;
        proxy_redirect off;
    }
}
```

> A same-origin edge is preferred for browsers. `BACKEND_ORIGIN` is the runtime SSR setting, while `VITE_BACKEND_ORIGIN` is only a build-time fallback; never expose internal service DNS in the client bundle.

## Campus timezone

`CAMPUS_TIMEZONE` sets the IANA timezone used for recurring lessons,
reminders, and calendar exports; the default is `UTC`. Production uses
`Europe/Moscow`: `docker-compose.prod.yml` sets it for the backend and both
workers, and `.github/scripts/deploy-helm.sh` sets
`backend.config.campusTimezone` for production Helm releases, which renders it
for the backend and both workers. Development, CI and staging keep `UTC`. For
other local Compose stacks set it in `.env.docker`; in Helm use
`backend.config.campusTimezone`, because staging and production reject
`backend.env`. The server calculates lesson dates in the campus timezone, and
the browser formats the resulting instants for display. Quiet hours are wall-clock
times in the zone the user's browser reports with the notification preferences
(`preferences.timezone`, validated as an IANA key); an account that has not
reported one is evaluated in `CAMPUS_TIMEZONE`.

## Client-IP rate-limit configuration

Rate-limit code trusts forwarding headers only when the immediate peer and
chain are configured. In Compose, GATEWAY_TRUSTED_PROXIES names the exact proxy
addresses seen by Gateway, WS_HUB_TRUSTED_PROXIES names those seen by ws-hub,
and backend TRUSTED_PROXIES comes from .env.docker. The full Compose stack has
dynamically addressed shared networks (`scripts/live_stand.py` discovers and
refreshes proxy peer addresses for an owned live stand; ordinary
`start-docker.ps1` runs do not discover proxy addresses). Do not trust the whole
public bridge or another
broad private range. Supply values from the actual network layout and refresh
them when addresses change. If an external load balancer sits before Caddy,
configure Caddy to trust only that real upstream and verify the sanitized
forwarded chain.

For Helm, set `gateway.config.trustedProxies` and `wsHub.config.trustedProxies` to
the real ingress source IPs/CIDRs. Set `backend.config.trustedProxies` to the
Gateway and any upstream hops remaining in the sanitized chain. NetworkPolicy
selectors restrict reachability but do not configure application header trust.
Never use guessed addresses or a cluster-wide/private CIDR. Staging values
intentionally omit external peer guesses. For each enabled Ingress route to
Gateway or ws-hub, staging/production Helm rendering validates that service's
`trustedProxies` values. CIDR prefix lengths are normalized before validation,
including leading-zero spellings. Rendering fails if the normalized list is empty
or loopback-only, contains a universal `/0` route, either IPv6 `/1` half-space,
a complete RFC1918 block or supernet covering `10.0.0.0/8`, `172.16.0.0/12`, or
`192.168.0.0/16`, the complete IPv6 Unique-Local block `fc00::/7` or a supernet
covering it, the complete IPv6 Global-Unicast block `2000::/3` or a supernet
covering it (see the [IANA IPv6 Address Space Registry](https://www.iana.org/assignments/ipv6-address-space/)),
an IPv4-mapped range covering all IPv4 addresses, or a non-loopback IPv4-mapped
IPv6 peer. For mapped non-loopback peers, configure
native IPv4 addresses or CIDRs. IPv4-mapped `127.0.0.0/8` is treated as loopback:
by itself it does not satisfy the non-loopback-peer requirement, but it can
coexist with a separate valid non-loopback address. Narrower private IPv4 and
IPv6 CIDRs remain valid; there is no arbitrary minimum subnet size.

This fail-closed check validates input values; it does not discover or attest the
current topology or actual ingress source IPs. Operators must obtain the real
peers from deployment configuration. TEST-NET addresses and IPv6 documentation
prefixes in contract tests are fixtures only and are not deployment values.
Development and direct-mode renders do not require ingress proxy ranges.

## Backend system dependencies

- The backend uses `python-magic` to inspect file contents, so install the `libmagic` packages on hosts running the backend (for example, `apt install libmagic1 libmagic-dev` on Debian/Ubuntu or `apk add file` on Alpine).
- To perform antivirus checks for uploaded files, run a `clamd` service (for example from the `clamav-daemon` package or the `clamav/clamav` Docker image).
  - Enable scanning by setting `EVENT_FILE_SCANNER_ENABLED=true`.
  - By default the backend connects to `clamd` over TCP (`EVENT_FILE_SCANNER_HOST` and `EVENT_FILE_SCANNER_PORT`, default `127.0.0.1:3310`).
  - For a Unix socket, provide the path via `EVENT_FILE_SCANNER_SOCKET` (takes precedence over host/port).
  - The connection timeout is configured via `EVENT_FILE_SCANNER_TIMEOUT` (seconds).
  - The `/healthz` endpoint verifies availability with a lightweight `PING` command and does not upload probe data.
  - It also marks `db` as `error` when `alembic_version` differs from the current `head`.
  - When the scanner is unavailable, upload requests return HTTP 503, and when a threat is detected they return HTTP 422 with a localized message.
- Email delivery (such as password resets) must be non-blocking. Queued emails use async `aiosmtplib.SMTP` (`app/tasks/email.py`) without blocking the event loop; avoid calling synchronous `smtplib` directly from coroutines when customizing.

## Notifications worker

- Start a dedicated worker to send push notifications: `python -m app.workers.notifications`.
- The standalone worker binds health and Prometheus metrics to `127.0.0.1:9101` by default, at `/healthz` and `/metrics`. Configure the address with `NOTIFICATIONS_WORKER_METRICS_HOST` and the port with `NOTIFICATIONS_WORKER_METRICS_PORT`; port `0` disables the listener. `docker-compose.yml` binds inside the container and publishes host access on `127.0.0.1:9102`; `docker-compose.full.yml` does not publish a worker host port.
- docker-compose already includes a `notifications-worker` service with the `unless-stopped` restart policy.
- The same worker checks the audit chains after its start and every night at 02:00 UTC ([nightly check](runbooks/audit-chain.md#nightly-check)).
- The chart also runs the reminder scheduler, `python -m app.workers.notifications` (`notificationsWorker`): always one pod with the `Recreate` strategy. Before you upgrade an existing release, add the `ue_worker` login to the connection Secret as `notifications-database-url`, or set `notificationsWorker.enabled=false`.

## Files that could not be removed from storage

The files of deleted messages and chats (a cleared history, a deleted chat, a
group whose last member left) are removed by the outbox worker after the
database commit (event `chat.attachment_cleanup_requested`). While the storage
cannot be reached, the worker makes `OUTBOX_MAX_RETRIES` attempts (5 by default,
within seconds) and then moves the event to the dead-letter table. Nothing tries
it again by itself: the chat and its messages are gone, the files stay in the
storage until an administrator requeues the event.

- Where it shows: `GET /api/v1/admin/dlq/outbox` lists the open entries, newest
  first; the worker logs `OutboxWorker: event moved to DLQ`.
- How to requeue: once the storage works again, call
  `POST /api/v1/admin/dlq/outbox/{failure_id}/requeue` for each entry (an
  administrator's request with the `X-Internal-Token` header).

## Periodic cleanup schedule

The API runs one hourly scheduler (`app/core/lifespan.py::_periodic_scheduler_loop`; an initial 0–60 s jitter spreads rolling deploys). The cadence is fixed in code, not configurable per job:

| Cadence            | Jobs                                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| every hour         | stories expired for at least 90 days, stale password-reset tokens, stale e-mail-change tokens, stale MFA challenges                         |
| every 6 hours      | expired and revoked sessions                                                                                                                |
| daily at 02:00 UTC | stale notifications, privacy artifacts, unreferenced event image uploads                                                                    |

Retention windows are configurable (`NOTIFICATIONS_RETENTION_DAYS`, `PASSWORD_RESET_CLEANUP_RETENTION_MINUTES`, `EMAIL_CHANGE_CLEANUP_RETENTION_MINUTES`, `MFA_CHALLENGE_CLEANUP_GRACE_PERIOD_SECONDS`, `SESSION_RETENTION_DAYS`, `EVENT_IMAGE_ORPHAN_RETENTION_HOURS`, ...).
Jobs with a module entry point can also be run manually, e.g. `python -m app.services.session_cleanup` or `python -m app.services.mfa_challenge_cleanup`.
Monitor `periodic_task_*_runs_total`, `_errors_total` and `_deleted_total` for the jobs that export them (see [Background task metrics](#background-task-metrics)).
Event image cleanup (`app/services/event_image_cleanup.py`) has no `__main__` entry point (`python -m app.services.event_image_cleanup` exits 0 and does nothing) and registers all four `periodic_task_*` metrics, but increments only `errors_total`.
When row-level security filters its session or no event is visible, it deletes nothing, and while an old upload looks unused it logs `event_image_cleanup_refused` and counts `periodic_task_event_image_cleanup_errors_total`; under the normal runtime roles it therefore deletes nothing (`event_image_orphans_removed` is its line for a run that deletes).
To free the storage, run `python -m app.management.reclaim_event_images` with the migration login ([event image retention](runbooks/event-image-retention.md#reclaiming-by-hand)).

Successful logout and session-revocation operations mark existing session rows with `revoked_at` rather than deleting them immediately. `/auth/sessions` filters out revoked rows. Scheduled or manual session cleanup removes expired or revoked rows; the presence of a revoked row alone does not mean revocation failed.

### "Weekly cleanup" workflow before the first deployment

The GitHub Actions workflow `weekly-cleanup.yml` runs `python -m app.management.weekly_cleanup`: it verifies the push-subscription foreign key and deletes subscriptions unused for 180 days. There is no deployed database yet, so the workflow runs only by hand. Without the `DATABASE_URL` and `SECRET_KEY` secrets it fails on purpose. At the first deployment:

1. add the repository secrets `DATABASE_URL` and `SECRET_KEY` of that deployment (the database must be reachable from a GitHub-hosted runner);
2. run the workflow by hand from `main` (`gh workflow run weekly-cleanup.yml --ref main`) and read its log;
3. restore the weekly trigger (`schedule` with `cron: "0 3 * * 1"`), the `schedule` event and `nightly` profile in `quality/ci-check-catalog.json`, and update the contract test `tests/test_workflow_gate_hardening_contract.py`.
