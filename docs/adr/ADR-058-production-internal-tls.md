# ADR-058: Production-mode Go services and internal TLS on Docker Compose

## Status

Accepted by the owner on 2026-12-13, for v1.0.0.

## Context

The Go services decide their mode from an environment variable: the gateway and
ws-hub read `VITE_ENVIRONMENT`, the file-processor reads `FP_ENVIRONMENT`. The
Compose Go overlay passed `${ENVIRONMENT:-development}` to the gateway and the
file-processor and nothing to ws-hub, so the production Compose deployment ran all
three in development mode. That weakened nothing reachable today, but it left
every production guard dormant: strong signing secrets, mandatory
`INTERNAL_AUTH_TOKEN`, and TLS for gRPC, Temporal, OTLP and the S3 store. The
guards are real: the file-processor rejects `FP_MINIO_SECURE=false`,
`FP_TEMPORAL_TLS_DISABLED=true`, `FP_OTLP_INSECURE=true` and a gRPC listener
without client-certificate authentication, and the gateway requires
`GRPC_USE_TLS=true` with a CA, a client certificate and an exact identity
([`tests/test_helm_staging_contract.py`](../../tests/test_helm_staging_contract.py)
pins the same set for Helm).

[ADR-054](ADR-054-mvp-docker-compose-deployment-target.md) accepted plaintext
internal traffic for the MVP. That acceptance covered the gateway-to-backend HTTP
hop on shared networks. It never intended the Go services' own production
guards to stay off.

Two further findings sat in the same area. The backend read `INTERNAL_HMAC_SECRET`
from a Compose file secret while the gateway and file-processor read it from an
environment variable, so the three values could diverge and every signed request
would then fail. And the file-processor's GraphQL introspection was enabled in
every environment except production and staging, so the production Compose
deployment, which ran it in development mode, exposed the schema.

## Decision

**The production Compose deployment runs the Go services in production mode with
TLS on every hop they use.** The command is

```
docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml \
  -f docker-compose.prod.yml -f docker-compose.prod-tls.yml up -d
```

- `docker-compose.prod.yml` sets `VITE_ENVIRONMENT=production` on the gateway and
  ws-hub and requires `GATEWAY_TRUSTED_PROXIES` and `WS_HUB_TRUSTED_PROXIES`. A
  gateway in production mode refuses to start without the TLS settings, so leaving
  out the fourth file fails loudly instead of running unprotected.
- `docker-compose.prod-tls.yml` sets `FP_ENVIRONMENT=production` and supplies the
  TLS material and endpoints.

**Certificates come from one private CA, issued by `scripts/generate_internal_tls.py`
and provisioned as Compose file secrets**, the mechanism the production overlay
already uses for every other secret. The operator keeps the CA key offline and
points `INTERNAL_TLS_SOURCE_DIR` at the thirteen public and private files. One leaf
per service keeps each key in the container that needs it:

| Hop | Mechanism |
|---|---|
| gateway to file-processor | gRPC mTLS. The server requires a client certificate and accepts exactly two URI SANs: the gateway and a separate health-probe identity. The probe cannot use the gateway key, which never enters the file-processor container. |
| file-processor to Temporal | Server TLS on the frontend (`global.tls.frontend.server`). Clients present no certificate; the existing JWT authorizer identifies them. The loopback `internal-frontend` stays plaintext and unreachable. Namespace initialization and the UI verify the server against the CA. |
| every exporter to Tempo | OTLP gRPC and HTTP receivers serve TLS only; the readiness endpoint stays on its separate port. |
| file-processor and Caddy to the S3 store | SeaweedFS serves HTTPS on its S3 port; Caddy verifies it through `tls_trust_pool`, the file-processor through the trust store. |

Go services trust only the internal CA: `SSL_CERT_FILE` replaces the container's
trust store. This is the mechanism the Temporal entrypoint already uses, it needs
no change to service code, and every public HTTPS dependency of these containers
(none today) would have to be added to the bundle deliberately.

**Development, test and live stacks stay explicitly non-production and plaintext.**
`docker-compose.full.yml`, `docker-compose.live.yml`, `docker-compose.test*.yml`,
`start-docker.ps1` and the CI/live stand never include the production overlays,
default the Go services to development, and keep the plaintext Temporal, Tempo and
S3 settings. Adding TLS there would put certificate generation in the live stand's
critical path for no production assurance. The Temporal configuration and the
namespace initializer are shared with those stacks, so TLS is gated on environment
variables and renders as the previous plaintext configuration when they are unset.

**One source for `INTERNAL_HMAC_SECRET`.** In the production stack the backend,
gateway and file-processor read the single Compose secret `internal_hmac_secret`
(`INTERNAL_HMAC_SECRET_FILE`, `FILE_PROCESSING_CAPABILITY_SECRET_FILE`,
`FP_PROCESSING_CAPABILITY_SECRET_FILE`); the plain variables are not set. The Go
code already supported `_FILE` with a clear error for a missing, empty or weak
value, and Helm already used one secret key for all three consumers.

**GraphQL introspection is allowed only when the file-processor runs in
`development`.** Every other accepted environment, including `test` and `testing`,
withholds the schema and rejects a query that selects `__schema` or `__type` with
a GraphQL error before execution.

**Compose behaviour found on the way.** Docker Compose 5.6 ignores `!reset` in the
third and later `-f` file, so a variable that an earlier file defines cannot be
removed there; `!override` replaces a whole mapping and does work. The production
overlay is the third file, so `docker-compose.prod-tls.yml` (the fourth) restates
the gateway, ws-hub and file-processor environments with `!override`. A contract
test pins every difference from the three-file render, so a new base variable
cannot be dropped silently.

## Consequences

- Production needs an operator-managed private CA. Certificates are loaded once at
  start; renewal means reissuing with the same CA and restarting the services. The
  generator's defaults (180-day leaves, five-year CA) and the deployment guide state
  the procedure.
- Compose does not remap uid, gid or mode for file secrets, so each private key
  needs a read ACL for its container identity. This repeats the constraint the
  production overlay documents for its other secrets.
- Server-side TLS only protects Temporal, Tempo and S3 in transit; they authenticate
  clients by JWT and storage credentials, not by certificate. Only the gRPC hop is
  mutually authenticated. This matches the Helm production profile.
- Gateway-to-backend HTTP, NATS, Redis and PostgreSQL remain plaintext on internal
  Compose networks, as ADR-054 accepted. Closing those is future work, together
  with SPIFFE/SPIRE on Compose ([ADR-052](ADR-052-backend-spiffe-transport.md)).
- `docker-compose.prod-tls.yml` cannot be rendered without the Go overlay, so a
  stack that omits it fails to render rather than starting partially.

## Verification

The overlay was checked against the real images: SeaweedFS and Tempo serve TLS and
refuse plaintext, the Temporal frontend answers a verified gRPC call over TLS and
refuses plaintext and a wrong server name, and the namespace initializer creates
and re-verifies the namespace over TLS. The Temporal UI image was not available
locally, so its three TLS variables follow the documented names but are not
exercised. Rendered-model contract tests, Go unit tests for introspection and
production configuration, and a live-stand run cover the rest.

## Revisit

Revisit with a certificate rotation plan that does not need restarts, with
SPIFFE/SPIRE on Compose, and before Compose services span more than one host.

## Amendment 2026-12-26: file-processor GraphQL removed

The introspection rule above is superseded: the owner removed the GraphQL
interface of the file-processor, so no schema is served in any environment.
Its HTTP listener serves only `/metrics`.
