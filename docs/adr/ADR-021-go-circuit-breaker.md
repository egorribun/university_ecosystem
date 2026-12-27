# ADR-021: Go Circuit Breaker Pattern (gobreaker)

## Status
Accepted

## Context
Backend-to-backend communication (e.g., `ws-hub` calling the backend internal API for room authorization) can lead to cascading failures if the downstream service is slow or down. This "thundering herd" can exhaust resources (goroutines, file descriptors) in the calling service.

## Decision
We integrated the **sony/gobreaker** library in the ws-hub client of the backend internal API (`services/ws-hub/pkg/hub/auth_client.go`); it is the only Go service that uses it.

Configuration:
1. **Failure Threshold**: more than 10 consecutive failures (the 11th) trip the breaker.
2. **Timeout**: Breaker stays `Open` for 10s before transitioning to `Half-Open`.
3. **Half-Open probes**: `Half-Open` admits up to 5 requests (`MaxRequests: 5`) before deciding.
4. **Fallback**: While the breaker is open, room authorization fails closed: `CanJoinRoom` returns `false` without calling the backend.

## Addendum: room join lookups

A join whose backend lookup fails (timeout, connection error, or any non-2xx status other than 403 and 404, including 401, 429, and 5xx) is repeated twice before it gives up, using backoff steps of 100 ms and 300 ms with jitter in the upper half of each step, so one slow or failed lookup under load does not leave an allowed member outside the room. Only HTTP 403 and 404 are cached denials, and an open breaker already says the backend is down, so neither is retried. Failed lookups count toward the circuit breaker and are never cached. A 401 response logs an error and increments `ws_hub_auth_failures_total{reason="backend_token_rejected"}`.

When every attempt fails, the join is reported as unavailable, not as a denial. ws-hub then closes the socket with close code 1013 (try again later) so the client reconnects and joins again. Before this, the hub logged an unauthorized join and left the socket open outside the room, so that member silently received no live messages until the next reconnect. A join can now take up to three per-call deadlines (1.5 s each) plus the two jittered delays when the backend stays silent.

## Rationale
1. **Resilience**: Prevents a single slow service from bringing down the entire ecosystem.
2. **Self-Healing**: Allows downstream services time to recover without being hammered by retries.
3. **Observability**: Tripped breakers are logged and can be monitored to detect service degradation.
4. **Efficiency**: Saves CPU and network resources by skipping calls known to be failing.

## Scope

The breaker protects the ws-hub → backend client only. The gateway → backend reverse proxy relies on bounded timeouts (30 s response-header timeout) and has no breaker or retry; adding one is an open design question, not an omission of this ADR.

## Consequences
- Requires explicit error handling for "Breaker Open" state in handlers.
- False positives: Transient network blips might trip the breaker (mitigated by consecutive failure requirement).

## References
- `services/ws-hub/pkg/hub/auth_client.go`
