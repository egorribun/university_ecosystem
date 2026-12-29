# AGENTS.md — Go Microservices & Edge Domain Standards (`services/`)

This document defines the architectural invariants, concurrency models, error handling strategies, and code conventions for Go microservices (`services/gateway`, `services/ws-hub`, `services/file-processor`) and the Caddy edge proxy (`services/caddy`). All agents modifying service code must adhere strictly to these rules.

---

## 1. Go Runtime & Tooling Standards

- **Go Version**: **Go 1.27.5** toolchain (fuzz jobs included), pinned in `go.work` and in CI; module `go` directives stay at 1.26.11 (1.26.10 in the standalone Caddy module).
- **Static Analysis & Linting**: `.golangci.yml` must enable:
  - `exhaustive` (with `default-signifies-exhaustive: true` to catch unhandled enum switch cases).
  - `govet`, `errcheck`, `staticcheck`, and `gosec` (SAST vulnerability scanner).
- **Zero-Warning Policy**: All packages must build with zero lint warnings and pass race detection (`go test -race ./...`).
- **Telemetry**: All Go services must register the OpenTelemetry composite propagator combining `TraceContext` and `Baggage`.
- **Coverage Baseline**: 100% statement coverage required per `quality/quality-contract.json`.
- **Authorization Boundary**: Live SpiceDB authorization executes in Python `app/auth/rbac.py`, and `ws-hub` checks room participation via `/api/v1/chat/check-participant` (no Go SpiceDB package exists).
- **Room-Join Callback**: Only HTTP `403` and `404` are authorization denials (cached). Every other non-2xx response and transport error (including `401`, `429`, and `5xx`) is a failed lookup, retried with upper-half jitter, counted by the circuit breaker, and never cached. A `401` logs an error and increments `ws_hub_auth_failures_total{reason="backend_token_rejected"}`. Valid internal-token requests to that callback peek the backend chat rate-limit bucket without consuming a slot.
- **SPIFFE JWT bundles**: parse them only with `spiffe.ParseJWTBundle` from `services/pkg/spiffe`. `jwtbundle.Parse` (go-spiffe 2.10 with go-jose 4.1.9) silently drops an RSA key above 4096 bits instead of failing.

### 1.1. Linux-equivalent tooling from a Windows host

The Linux CI runner is authoritative for CGO-backed race evidence. When a
Windows host has no C compiler, run the same checks in pinned containers rather
than silently replacing `go test -race` with a non-race run:

```powershell
docker run --rm -v "${PWD}:/workspace" -w /workspace/services/ws-hub docker.io/library/golang:1.27.5-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f bash -c 'CGO_ENABLED=1 go test -race ./...'
docker run --rm -v "${PWD}:/workspace" -w /workspace/services/ws-hub golangci/golangci-lint:v2.14.0 golangci-lint run --config /workspace/.golangci.yml --timeout 5m
```

Repeat the commands with `services/gateway` and `services/file-processor` as
the working directory. Container output is local diagnostic evidence; the
required release gate still comes from the current-SHA Linux CI jobs.
Use `bash -c` to preserve the image's Go executable path; a login shell can
replace `PATH` before the checks start.

---

## 2. Microservice Lifecycle & Concurrency Invariants

### 2.1. Channel-Based Error Propagation (No `os.Exit`)
- **Invariant**: Service initialization and startup errors must propagate through error channels back to `main()`. Direct calls to `os.Exit` inside helper routines are strictly forbidden.
- **Rationale**: `os.Exit` bypasses deferred cleanup handlers (`defer`), causing leaked sockets, corrupted database connections, and unclosed telemetry spans.

### 2.2. Goroutine Lifecycle Tracking
- Every background goroutine must be tracked via `sync.WaitGroup` or context cancellation.
- The real-time active goroutine count must be registered and reported using the `ws_hub_active_goroutines` Prometheus gauge.
- Loop workers (such as WebSocket pumps) must listen on `ctx.Done()` or `c.ctx.Done()` for graceful termination.

---

## 3. Real-Time Hub (`services/ws-hub`)

### 3.1. Strict Mutex Ordering (`Hub.mu` -> `Client.mu`)
- **CRITICAL INVARIANT**: Always acquire `Hub.mu` **BEFORE** acquiring `Client.mu`.
- **Never Invert Lock Order**: Acquiring `Client.mu` followed by `Hub.mu` will cause deadlocks under high concurrent broadcast loads.

```go
// CORRECT LOCK ORDER
h.mu.RLock()
client, exists := h.clients[clientID]
h.mu.RUnlock()

if exists {
    client.mu.Lock()
    client.send(msg)
    client.mu.Unlock()
}
```

### 3.2. Oversized Message Guard (>60 KB)
- Messages exceeding 60 KB (61,440 bytes) must be rejected immediately.
- The hub sends a `message_too_large` error frame to the sender client and terminates the frame processing pipeline.
- Outbound and replayed sequenced chat messages over 60 KB are replaced with `{"type":"replay_checkpoint","chat_id":...,"refresh_required":true}` (`enqueueChatDelivery`, `deliverValidOfflineMessage`) without disconnecting clients. Marshal failures still terminate delivery and resynchronize the room.

### 3.2.1. Per-Client Inbound Rate Limit
- Every frame that passes the 60 KB guard consumes a token from a per-client bucket (`WS_CLIENT_MSG_RATE_LIMIT`, burst `WS_CLIENT_MSG_BURST`) before JSON or message-type dispatch, including malformed or unknown frames. Frames over budget are dropped and the client receives `{"type":"rate_limit_exceeded"}`. Each accepted client command (`join`, `leave`, or `heartbeat_ping`) must pass the fail-closed session-revocation check before dispatch; the limiter also bounds Redis load. The oversized-message rejection in §3.2 takes precedence over rate accounting.

### 3.3. Client Limits & Connection Pre-Check
- `maxClients` limit must be validated in `HandleWebSocket` **before** executing the HTTP-to-WebSocket connection upgrade.
- `WS_HUB_MAX_CONNECTIONS_PER_USER` (`0` = unlimited, default `20`) applies per ws-hub replica and is enforced in `handleRegister` via `clientsByUserID`. The Helm deployment template preserves explicit `0` (defaulting only unset or null values to `"20"`). Refused registrations (shutdown, `maxClients`, and per-user limit) reserve any close code, cancel the connection context, run `handleUnregister` synchronously to clear room membership, and close the transport off `Hub.Run` on a tracked `clientEvictionWG` goroutine when the run context is active and the hub is not stopping. Per-user refusals increment `ws_hub_auth_failures_total{reason="max_connections_per_user"}`, log a warning without the user ID, and reserve close code `1008` (`"max connections per user reached"`). `writeQueuedClose` skips writing an empty close frame when a control close code is already reserved.

### 3.3.1. Stalled Socket Eviction
- Broadcast recipients use tracked asynchronous eviction: `evictionScheduled` ensures at most one eviction per client, reserving close code `1013` and cancelling work before unlocking.
- Room failure teardown (`scheduleFailRoomClients` / `failRoomClientsList`) deduplicates clients via `evictionScheduled` so repeated drops on a stalled room do not spawn extra goroutines (the unused synchronous `failRoomClients` wrapper was removed), and runs per-client fencing, close, and unregister asynchronously in parallel so one stalled socket cannot block `Hub.Run`, NATS delivery, or healthy room peers.

### 3.3.2. Presence Record (ADR-067)
- The hub only marks a person as changed (under `Hub.mu`, never blocking); one tracked worker writes `presence:user:{user_id}` and `presence:online` in batches and reports to `POST /api/v1/chat/presence-changes`. The backend alone decides `active` and the audience, and answers on core NATS `ws_hub.presence` (signed; not `ws_hub.control`, which carries access revocations).
- Redis or backend failures are logged once per outage and never affect chat; logs carry no user or session IDs.

### 3.4. NATS JetStream Consumer Backoff
- When processing NATS JetStream events, transient delivery failures must trigger `NakWithDelay(5 * time.Second)` to prevent cascading message redelivery storms.

### 3.4.1. JetStream Consumer Recovery
- The chat, notification, `cache.invalidate` and `cache.revoke` push consumers are ephemeral, so the server deletes one the replica stops listening to for longer than its inactivity threshold. After every NATS reconnect the recovery loop in `cache_admission.go` recreates all of them, and between reconnects `consumer_recovery.go` probes them every `consumerProbeInterval`. A lost consumer sets `staleConsumers`, which keeps `AdmissionClosed()` (and therefore `/health/ready` and WebSocket admission) closed until its replacement is live and, for the invalidation consumer, the authorization cache has been reset.
- A recreated `cache.revoke` consumer replays the revocation window again, so admission also waits for that replay. For the chat consumer, recovery tracks the lowest unhandled (NAKed) chat stream sequence so a NAKed message followed by a later ACK is not skipped, and resumes with `StartSequence(lastChatSeq + 1)` when the stream incarnation is unchanged and the gap has not been purged. When the chat stream is recreated, ws-hub stores the new incarnation under `chatStreamIncarnationMu`, resets `lastChatSeq` to the new stream's `LastSeq`, and sets a separate `chatReplayPermanentlyDisabled` flag until hub restart so both pre- and post-recreation resume tokens return `invalid_resume_token` and allow room rejoin (preventing repeated disconnects on later recoveries). When recovery falls back to `DeliverNew`, forced disconnects with close code `1013` spread across a 5 s jitter window and run across bounded parallel workers (`maxParallelClientCloses`) so one stalled socket cannot delay healthy peers.

### 3.5. WebSocket Routing & One-Time Tokens (OTT)
- **Path**: Frontend clients connect to `/ws/chat`; Caddy rewrites the request path to `/ws`.
- **Ticket Validation**: WebSocket connections require a one-time ticket (`ott:ws:<ticket>`) that the backend writes to the revocation Redis and ws-hub redeems from it (`REVOCATION_REDIS_URL`, not the `REDIS_URL` cache Redis).
- **Allowed Origins**: `ALLOWED_ORIGINS` must include `http://localhost` (port 80 Caddy) in development and local compose configurations.
- **Message Types**: Client-to-hub frames are limited to `join`, `leave`, and `heartbeat_ping`, validated against `allowedMessageTypes`. A `heartbeat_ping` must contain a `nonce` of exactly 32 ASCII lowercase hexadecimal characters. After the normal rate-limit and session-revocation checks, the hub may return a bounded `heartbeat_pong` with that nonce through the client's local send queue. Heartbeat is a liveness control only: it must not change room membership, publish to NATS, or enter a `chat.*` stream. `heartbeat_pong` and unknown client-to-hub types remain rejected. Chat mutations are backend-owned REST/outbox operations; never relay an arbitrary client payload into the trusted `chat.*` event stream.

### 3.6. Redis Start-Up Retry, Recovery and Readiness
- Compose and Kubernetes do not order container start, so a Redis that is still starting must delay the hub, not disable it until a restart. `initRedis` (L2 cache, `REDIS_URL`) and `initRevocationRedis` (`REVOCATION_REDIS_URL`) retry their first ping through `connectRedis` in `redis_connect.go`: exponential backoff from 1 s capped at 8 s, 75%-125% jitter, a time budget of 20 s for the L2 Redis and 60 s for the revocation Redis (the last wait is cut to the time left, so one final attempt happens exactly at the budget), and an early exit when the context ends. The values are package-level defaults in that file (`appRedisConnectPolicy`, `revocationRedisConnectPolicy`), variables only so tests can replace them, not environment variables; together they stay inside the Helm startup probe's 150 s.
- An exhausted L2 budget keeps the client. go-redis dials again on the next command, `/health/ready` answers 503 with `"redis":"unhealthy"` while it is down and turns ready once it answers (the readiness ping is cached for at most 5 s), and the authorization-cache reset keeps admission closed until it can clear the shared L2 entries. A recovery is logged once by the readiness check (`Readiness Redis ping recovered`). The first reset at startup is bounded to 5 s so a blackholed L2 Redis cannot delay the listener bind; the admission watcher retries it every second without that bound.
- A server reply that no retry can change (`WRONGPASS`, `NOAUTH`, `NOPERM` and the plain `ERR` forms of a rejected or unneeded password) ends the retry loop at once. For the L2 Redis that only skips the waiting: the client is kept and one error is logged, so a rolling secret rotation does not strand the hub. `/health/ready` reports `"redis":"unhealthy"` until the server accepts the configured credentials, then turns ready on its own because go-redis authenticates every new connection. Only an invalid `REDIS_URL` leaves no client (`"redis":"not configured"`), since no retry can fix the configuration.
- The revocation Redis stays a hard dependency: an exhausted budget or rejected credentials return the error from `run()` so the orchestrator restarts the process. `initRevocationRedis` logs every failure once (`Revocation Redis initialization failed`, no credentials) because `main()` only exits with status 1; no other exit from `run()` may be silent.
- After start, command clients reconnect by themselves and the revocation Pub/Sub connection resubscribes by itself. Notices published during the gap are not replayed, which is why every inbound action and outbound delivery re-checks the durable tombstone; a subscription that terminates still disconnects active sessions.
- Startup logs name the dependency, attempt and wait and carry the client error text. They never carry a Redis URL or credentials.

---

## 4. API Gateway (`services/gateway`)

### 4.1. gRPC Default RPC Timeout
- All gRPC client connections must configure a 30-second default per-RPC timeout via service config (`WithDefaultServiceConfig`).

### 4.2. Identity Assertion & HMAC Headers
- The Gateway intercepts and verifies JWTs at the edge on `/api/v1/*`.
- Once verified, the gateway signs the caller's identity claims into `X-Internal-Signature` via HMAC-SHA256 before proxying upstream to backend microservices.

The global rate limiter checks the trusted-proxy-aware client IP before authentication. Routes using JWT `Validate` or `Optional` then apply a separate user bucket only when the verified claims and `user_id` agree; anonymous requests remain IP-limited. Keep both layers fail-closed. Authenticated requests may make two sequential Redis calls with the existing 50 ms deadline per call; both fallback buckets share the existing bounded in-memory store.

### 4.2.1. Body Deadline, Redis Recovery and Readiness
- `http.Server.ReadTimeout` stays `0`; `middleware.BodyReadDeadline` sets the read deadline of each request that has a body from its declared `Content-Length` (15 s base plus one second per 64 KiB, capped at five minutes; an undeclared length gets the base), so slow uplinks can finish 15 MB chat attachments while `ReadHeaderTimeout` (5 s) still bounds the header phase. A request without a body must get no read deadline: `net/http` is then already reading the connection in the background, and a deadline ends that read, which cancels every answer on the connection from that moment on.
- A rate-limit or revocation Redis that is down at startup no longer leaves the gateway degraded until a restart: `middleware.ReconnectRedis` retries with jittered backoff and installs the client when it answers. Until then `/health/ready` answers 503 with a `degraded` list (`rate_limit_redis`, `revocation_redis`).
- The gateway serves plain HTTP on `GATEWAY_PORT` (default `8080`); Caddy terminates TLS and advertises HTTP/3 on `:443`.
- `middleware.RequestMetrics` exports the `gin_requests_total`, `gin_request_duration_seconds`, `gin_request_size_bytes` and `gin_response_size_bytes` metrics. It runs before sign-in, so it must never read a request body, and no label may take a value the client chooses: `url` is the gin route pattern or `unmatched`, `host` is the host of an `ALLOWED_ORIGINS` entry or `other`, `method` is a standard method or `other`.

### 4.3. L1 Cache Stampede Prevention (XFetch)
- In-memory L1 cache entries utilize XFetch probabilistic early refresh via `shouldRefreshProbabilistic()`.
- Prevents cache stampedes and dog-piling when hot keys near expiration.

### 4.4. JWKS Background Refresher
- `StartJWKSRefresher(ctx, endpoint, interval, logger)` executes background polling against the backend RSA JWKS endpoint (`/.well-known/jwks.json`) and performs an atomic key swap in memory.
- **Configuration**:
  - `JWKS_ENDPOINT`: URL of backend RSA JWKS.
  - `JWKS_REFRESH_INTERVAL`: Default `300s` (5 minutes).
  - The gateway is intentionally an HTTP-polling consumer and does not subscribe
    to `keys.rotated` or `cache.invalidate`. The ws-hub owns those NATS
    subscriptions; keeping a single consumer per subject avoids duplicate
    invalidation and makes the trust boundary explicit. A key rotation is
    therefore observed by the gateway on the next bounded JWKS poll.

### 4.5. Health Probe Auth Exemption
- Selective auth interceptors (`selectiveUnaryAuth` and `selectiveStreamAuth`) must explicitly exempt `/grpc.health.v1.Health/` so that Kubernetes `grpc_health_probe` succeeds without receiving HTTP/gRPC 401 Unauthenticated.

### 4.6. Handler Dispatching
- `/api/v1/*` routes undergo JWT validation and request dispatch.
- `ProxyOrFileHandler` intercepts `/files/process/sync` and forwards to gRPC file processor, while proxying general requests to backend.
- The backend `WsHubClient` publishes verified cache-invalidation intent when a request requires it; the **ws-hub** owns the NATS listener and applies `cache.invalidate` eviction for empty-`room_id` messages. Keeping subscription ownership in ws-hub prevents duplicate consumers and makes the cache-invalidation trust boundary explicit.

---

## 5. File Processor (`services/file-processor`)

### 5.1. Environment Variable Prefix (`FP_`)
- All environment variables must use the `FP_` prefix (`FP_GRPC_PORT`, `FP_TEMPORAL_HOST`, `FP_JWKS_URL`) per `viper.SetEnvPrefix("FP")`.

### 5.2. File Path Traversal Defense
- `sourceKey` and `destKey` RPC arguments must be validated against path traversal (`..`, absolute prefixes).
- Keys are restricted to a maximum length of 1024 bytes; metadata options maps must contain $\le$ 10 entries.

### 5.3. Credentials and Metrics Listener
- Staging and production reject the development MinIO credential `minioadmin` for both the access key and the secret key.
- Job intake is gRPC `ProcessFile` and NATS. The HTTP listener (`FP_METRICS_PORT`, default `8080`) serves only `/metrics`.

---

## 6. Caddy Edge Proxy (`services/caddy`)

`services/caddy/Caddyfile` is the TLS/HTTP/3 edge mounted by the base
`docker-compose.yml`; `infrastructure/Caddyfile` is the plain-HTTP `:80` edge
mounted by `docker-compose.full.yml` (the `start-docker.ps1` stack). Keep their
routing tables in lockstep.

### 6.1. Edge Routing Table
- Edge liveness: `/healthz` responded locally by Caddy.
- Dynamic APIs: `/api/*` -> `gateway:8080`. The retired backend `/graphql`
  path is not forwarded to the Gateway; on the frontend host it reaches the SSR
  not-found path, and the Gateway returns a local 404 on its catch-all host.
- WS Ticket Issuance: `/ws/ticket` -> `gateway:8080`.
- WebSocket Tunnel: `/ws/chat*` -> `ws-hub:8081` (rewriting path to `/ws`).
- Static Assets & JWKS: `/static/*` and `/.well-known/*` -> `backend:8000`.
- Public media: `/storage/*` -> S3 object storage, `GET`/`HEAD` only for the reviewed public prefixes of the `uploads` bucket; everything else returns `404`.
- SSR & Web App: `/sw.js` and default route `/` -> `frontend:3000`.

### 6.2. Rate Limiting
- WebSocket upgrades on `/ws/*` with a `Connection` header matching `*Upgrade*` are rate-limited per client IP (`{http.request.remote.host}`). `WS_UPGRADE_RATE_PER_MINUTE` configures the budget; the default is 120 requests per minute in both Caddyfiles.

---

## 7. Services Anti-Patterns Summary

| Anti-Pattern | Why It Is Forbidden | Correct Pattern |
|---|---|---|
| Calling `os.Exit` inside worker goroutines | Bypasses `defer` handlers; leaks connections and spans | Propagate errors via channel to `main()` |
| Acquiring `Client.mu` before `Hub.mu` | Causes deadlocks under concurrent broadcast | Always acquire `Hub.mu` before `Client.mu` |
| Accepting WebSocket frames >60 KB | High memory pressure and DoS vulnerability | Send `message_too_large` error frame and reject |
| Missing `FP_` prefix on file processor env vars | Ignored by Viper configuration parser | Always use `FP_` prefix (e.g. `FP_GRPC_PORT`) |
| Unhandled enum switch cases in Go | Leads to silent runtime bugs | Configure `exhaustive` linter in `.golangci.yml` |
| Monolithic un-timeouted gRPC client | Thread pool exhaustion on hanging upstream RPCs | Configure 30s timeout via `WithDefaultServiceConfig` |
| Authenticating `/grpc.health.v1.Health/` | Breaks Kubernetes readiness probes (401 error) | Exempt health checks in selective auth interceptor |
