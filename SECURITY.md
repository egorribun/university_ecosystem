# Security Policy

## Supported Versions
We actively maintain and provide security updates for the latest released version of this project. Older versions may no longer receive security fixes, so upgrading to the most recent release is strongly recommended.

## Reporting a Vulnerability
If you discover a vulnerability, do not publish technical details in an issue, pull request, or discussion. Open a GitHub issue titled **"Security contact request"** that contains no vulnerability details; the maintainer will reply with a private channel for the full report. We aim to acknowledge new reports within 24 hours for Critical vulnerabilities and 48 hours for High vulnerabilities.

---

## 🔒 Password Hashing & Authentication Architecture

- **Algorithm**: Password hashing relies **exclusively on Argon2id** (`argon2-cffi` `PasswordHasher`: time cost 3, memory 32 MiB, parallelism 4; `app/auth/security.py`).
- **Legacy Verification Removed**: Bcrypt verification has been removed. The current password verifier accepts Argon2id hashes only; this describes verifier behavior and does not assert that every deployed account record has been inventoried or migrated.
- **Argon2 Concurrency Cap**: Argon2 hashing runs in a dedicated executor sized to the cgroup-aware CPU count (at least 2 threads), and a semaphore admits at most `workers - 1` (at least 1) concurrent hashes per process, so peak hashing memory stays bounded at 32 MiB per admitted hash.
- **MFA Factors**: Interactive MFA uses **TOTP** or a six-digit **email OTP**; single-use **recovery codes** remain available only as an emergency recovery factor.
- **Factor Migration Safety**: Legacy hardware-key-only accounts are never migrated silently. A migration preflight selects an existing TOTP factor or a verified-email OTP path and blocks accounts without either path until controlled remediation is complete.
- **Pwned Password Checks**: SHA-1 is used *exclusively* for the [Have I Been Pwned API](https://haveibeenpwned.com/API/v3#PwnedPasswords) k-anonymity check. Only the first 5 characters of the hash are transmitted; the full hash is never stored.

---

## 🔐 Zero-Trust ReBAC & Feature Flags

- **Relationship-Based Access Control (ReBAC)**: Granular permission management is powered by **SpiceDB** (Zanzibar-inspired architecture defined in `schema.zed`).
- **SpiceDB Watch Stream**: Real-time permission changes are monitored via `SpiceDB Watch API` (`app/core/spicedb_watch.py`) to evict local cache entries, attempt best-effort Redis invalidation, and attempt best-effort WebSocket disconnect control events on user-subject deletions.
- **Feature Flags**: Dynamic feature flags managed via **OpenFeature** + **flagd** (`app/core/feature_flags.py`).

---

## 🛡️ Microservices & Network Security

- **JWKS Key Rotation & Hot Pre-Warming**:
  - Go Gateway executes `StartJWKSRefresher` for background polling and atomic key swaps.
  - Go `ws-hub` subscribes to `keys.rotated` NATS subject for instant JWKS pre-warming.
- **Rate Limiting & Circuit Breakers**:
  - `RedisCircuitBreaker` in `app/core/ratelimit/circuit_breaker.py` operates a 3-state machine with exponential backoff.
  - When rate-limit Redis is unavailable, the Go Gateway falls back to an in-memory limit of 3 requests per client key per 60-second window per process instance; excess requests receive HTTP 429. On non-exempt requests, the Gateway applies a client-IP front-door bucket; after JWT validation, authenticated requests also consume a separate verified user-ID bucket. This is a bounded local fallback, not a shared limit.
- **Cross-Service Session Revocation**:
  - Backend revocation producers, Go Gateway, and `ws-hub` share the durable `revoked:jti:{jti}` namespace through `REVOCATION_REDIS_URL`. It is a dedicated AOF-backed, persistent, `noeviction` Redis/Valkey process; cache and rate-limit stores are never reused for authentication decisions.
  - Tombstones are written before cached session deletion; write failures propagate, and credential consumers fail closed when the revocation store is unavailable.
  - Gateway L1 caches only positive revocation tombstones. Active-session (`not revoked`) results are always checked against Redis, so a runtime Redis/Pub/Sub partition cannot authenticate from stale negative cache state.
- **WebSocket Ingress Protection (`ws-hub`)**:
  - Oversized messages (>60 KB) are rejected at ingress and send a `message_too_large` error frame before fan-out.
  - Pre-checks `maxClients` in `HandleWebSocket` prior to HTTP upgrade.
  - Message types are strictly validated at boundary via `allowedMessageTypes` map.
- **File Processor Path Traversal Guards**:
  - `sourceKey` and `destKey` path traversal inputs are rejected at gRPC boundary with length capped to 1024 bytes.
- **Tenant Identity Trust Boundary**:
  - Unsigned `X-Tenant-ID` and gRPC metadata are never tenant authority. Gateway assertions bind `user_id:session_id:tenant_id` with HMAC; Go services derive tenant context from a verified JWT claim.
  - In the configured single-organization MVP mode ([ADR-053](docs/adr/ADR-053-operator-scoped-mvp-authentication.md)), the operator sets `MVP_TENANT_ID` to an existing active tenant. After credential verification and any required MFA verification, session issuance locks the stored user row and derives the `tenant_id` claim from `users.tenant_id`; null or foreign membership is rejected and caller-supplied claim overrides are not authoritative.
  - Genuinely anonymous requests may use that configured routing scope to bootstrap authentication; this does not authenticate a user or bypass endpoint authorization, MFA, rate limits, revocation or RLS. Present invalid identities are rejected, not downgraded to anonymous access. Gateway assertions and direct-backend JWTs must match the configured tenant, and subsequent authentication checks the stored user. Unsigned tenant hints cannot switch scope.
  - Without `MVP_TENANT_ID`, existing fail-closed tenant RLS remains; this is not a supported working MVP authentication deployment. Public multi-organization authentication is outside this mode. These statements describe source behavior, not completed hosted authentication acceptance.

---

## 🌐 CSRF, SSRF & Header Security

- **CSRF Nonce Timing Uniformity**: `secrets.token_hex(16)` is always executed to normalize timing, and anonymous nonces are validated via compiled regex `_ANON_NONCE_RE`.
- **SSRF Protection**: the only outbound URL a user supplies to the backend is a Web Push endpoint. When it is saved and again before every send, it must use HTTPS without credentials, must not name a local host or a blocked IP literal (`validate_public_https_url()`, `app/core/ssrf.py`) and must not resolve to a non-public address; the send then connects to the checked address (DNS pinning), ignores environment proxies and follows no redirects (`app/services/webpush.py`). Other outbound addresses are fixed in code or set by the operator and are not checked against this blocklist.
- **HTTP Security Headers**:
  - `Strict-Transport-Security: max-age=31536000; includeSubDomains; preload`
  - The built-in production `Content-Security-Policy` uses per-response nonces and `frame-ancestors 'self'`; `X-Frame-Options` defaults to `DENY`. The Node SSR policy omits `upgrade-insecure-requests` only for plain-HTTP requests to a loopback host (`127.0.0.1`, `localhost`, `[::1]`) without an `https` forwarded protocol, which is the local preview lane.
  - `Cross-Origin-Opener-Policy` defaults to `same-origin`. `Cross-Origin-Embedder-Policy` is disabled by default and uses `require-corp` when enabled.
- **Valkey / Redis Eviction Policy**: Application cache uses `volatile-lru`. Revocation security state is deliberately isolated in a durable `noeviction` process, so cache pressure cannot resurrect a revoked JWT.

---

## 📊 PII Redaction & Audit Logging

- **PII Redaction**: All log events pass through `_redact_pii` structlog processor (`app/core/logging.py`) stripping emails and phone numbers.
- **Authentication Audit Trail**: Authentication events emit structured JSON payloads (`event`, `user_id`, `request_id`, plus `ip`, `path`, `method` when present on the request and non-empty `reason`/extra fields; `None` values are omitted). Sensitive credentials (passwords, tokens) are redacted.
- **Sanitized Static Storage**: `StaticFSStorage._resolve_validated_path()` verifies `is_relative_to(base_dir)` and rejects symlinks. The public image endpoint (`app/api/images.py`) reads media only through the storage backend, so on a local disk this check is what confines it; before that it refuses private attachment paths, and on S3 it serves only an allow-list of public prefixes.

---

## 🚨 Dependency Audit & Vulnerability Reporting

- **Automated Dependency Audits**: CI runs `npm audit` on `frontend/package-lock.json`, `scripts/osv_batch_audit.py` (OSV batch audit emitting a `pip-audit`-format report) on Python packages, and `govulncheck` on Go services.
- **Automated Scanners**: Local pre-commit runs Semgrep (Docker-backed), Bandit, Gitleaks, and detect-secrets against `.secrets.baseline`. Hosted CI omits only the Semgrep hook inside pre-commit (running Semgrep in a separate blocking `semgrep-sast` job in `.github/workflows/ci.yml`), runs the remaining CI pre-commit hooks, performs Trivy image scans, and runs CodeQL analysis.
- **Reporting Vulnerabilities**: Follow [Reporting a Vulnerability](#reporting-a-vulnerability): request a private channel through a detail-free "Security contact request" issue. Private vulnerability reporting through the **Security** tab is not enabled.

### Response SLA

| Severity | Acknowledgement | Triage | Fix |
|:---|:---:|:---:|:---:|
| **Critical** | 24 hours | 48 hours | 7 days |
| **High** | 48 hours | 5 days | 30 days |
| **Medium** | 5 days | 14 days | 90 days |
| **Low** | 5 days | 30 days | Best-effort |

---

<div align="center">
  © 2026 egorribun • University Ecosystem Platform • Released under the <a href="LICENSE">MIT License</a>.
</div>
