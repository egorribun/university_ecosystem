# AGENTS.md — Backend Domain Standards (`app/`)

This document defines the architectural invariants, framework constraints, security rules, and code conventions for the Python backend (`app/`). All agents modifying backend code must adhere strictly to these rules.

---

## 1. Runtime & Environment Standards

- **Python Runtime**: Development and canonical CI are standardized on **Python 3.14** (`target-version = "py314"`). Package metadata and the lock currently advertise `requires-python = ">=3.12,<3.15"`; do not confuse this compatibility range with interpreter selection or claim all supported versions verified without their own evidence.
- **Type Checking**: Strict `mypy` enforcement (`python_version = "3.14"`, `strict = true`) with plugins for `pydantic.mypy` and `strawberry.ext.mypy_plugin`. SQLAlchemy 2.0 uses its inline `Mapped` typing; the legacy `sqlalchemy.ext.mypy.plugin` is not configured. Code must also be compatible with `pyright` standard mode.
- **Linting & Formatting**:
  - `python -m ruff check app/`
  - `python -m ruff format app/`
  - Ruff version is pinned to `v0.14.14` (prevents `except` parentheses stripping regressions).
  - S104 / S105 are suppressed in test files only via `pyproject.toml` `per-file-ignores`.

---

## 2. SQLAlchemy 2.0 & Database Invariants

### 2.1. Mandatory `lazy="noload"` on Relationships (CI Gate MOD-30-01)
- **Invariant**: **ALL** relationship declarations in SQLAlchemy ORM models **MUST** explicitly specify `lazy="noload"`.
- **Rationale**: Implicit lazy loading in async SQLAlchemy triggers `MissingGreenlet` exceptions or unmonitored N+1 query storms.
- **Eager Loading Call Sites**: Endpoints and repositories requiring related entities must explicitly declare eager loading using `.options(selectinload(...))` or `.options(joinedload(...))`.
- **Exemptions**: Any legitimate exception to `lazy="noload"` must include the inline comment `# noload-exempt: <reason>`.

```python
# CORRECT
class Chat(Base, UUID7PrimaryKeyMixin):
    __tablename__ = "chats"
    
    participants: Mapped[list[User]] = relationship(
        "User",
        secondary=chat_participants,
        backref="chats",
        lazy="noload",
    )

# FORBIDDEN (will be rejected by CI Gate MOD-30-01)
class Chat(Base, UUID7PrimaryKeyMixin):
    participants: Mapped[list[User]] = relationship("User", secondary=chat_participants)
```

### 2.2. Dual Default Declarations (Python Default + SQL Server Default)
- **Invariant**: Any effective model default that may be supplied by an ORM,
  direct SQL, or microservice writer must provide **BOTH** Python-level
  (`default=...`) and DDL server (`server_default=...`) declarations.
- **Explicit exceptions**: inherited UUIDv7 primary-key defaults,
  `active_sessions.signing_key`, JSON topic defaults, `Computed` expressions,
  and `default=None` are intentionally application-only or non-effective.
  They must be recorded with an owner and reason in ADR-036 and the generated
  quality inventory; adding an unreviewed exception is forbidden.
- **Rationale**: Freshly inserted ORM entities validated against Pydantic DTOs (`model_validate(from_attributes=True)`) will fail with `MissingGreenlet` if the Python-side attribute is unpopulated and requires a DB roundtrip to resolve.

```python
# CORRECT
chat_type: Mapped[str] = mapped_column(
    String(20),
    CheckConstraint("chat_type IN ('dm', 'group')", name="ck_chats_chat_type"),
    default="dm",
    server_default="dm",
    nullable=False,
)

# FORBIDDEN (lacks Python-side default -> triggers MissingGreenlet during validation)
chat_type: Mapped[str] = mapped_column(
    String(20),
    server_default="dm",
    nullable=False,
)
```

### 2.3. Models & Primary Keys
- Use `UUID7PrimaryKeyMixin` (`app/models/mixins.py`) for all new tables requiring time-ordered UUIDv7 identifiers.
- Dual foreign keys referencing the same target table must explicitly specify `foreign_keys=[...]`.
- SQLite test isolation: `_set_rls_user` must gracefully catch SQLite `OperationalError` during localized unit tests.

---

## 3. Dishka Dependency Injection & Narrow Services

### 3.1. Narrow Domain Providers (`app/core/di/`)
- DI containers are split into domain-scoped providers:
  - `AuthProvider` (`app/core/di/auth.py`)
  - `ChatProvider` (`app/core/di/chat.py`)
  - `ContentProvider` (`app/core/di/content.py`)
  - `CQRSProvider` (`app/core/di/cqrs.py`)
  - `InfrastructureProvider` (`app/core/di/infrastructure.py`)
  - `ReadReplicaProvider` (`app/core/di/read_replica.py`)
  - `SearchProvider` (`app/core/di/search.py`)
  - `SpiceDBProvider` (`app/core/di/spicedb.py`)
  - `UserProvider` (`app/core/di/users.py`)
- **Monolithic Wrappers Forbidden**: Monolithic wrapper services (such as legacy ChatService wrappers) are strictly forbidden (TD-30-01).

### 3.2. Rule TD-33-08: NotificationService Exclusivity
- **Rule**: `NotificationService` is provided **ONLY** by `ContentProvider` (`app/core/di/content.py`).
- **AST Linter Enforcement**: `scripts/custom_ast_linter.py` validates all AST import nodes. Run it with `uv run --frozen python scripts/custom_ast_linter.py`. It is not wired into CI or pre-commit, so run it whenever you change notification DI wiring. Importing `NotificationService` from any module other than its definition (`app.services.notification_service`) or `app.core.di.content` makes it fail; only `ContentProvider` in `app/core/di/content.py` provides it.

```python
# CORRECT
from app.services.notification_service import NotificationService

# FORBIDDEN (rejected by custom_ast_linter.py)
from app.core.di.users import NotificationService
```

---

## 4. Exception Handling & Narrowing

### 4.1. Tuple Exception Syntax (Convention Enforced Since Wave 23)
- Always use the tuple form for multiple exception catches: `except (A, B):`.
- The deprecated Python 2 comma syntax `except A, B:` is strictly blocked by pre-commit gate `no-python2-except` (`scripts/check_no_python2_except.py`).

### 4.2. Narrowed Exception Domains (`# RZ-20-04` / `# RZ-22-01`)
Narrow all exception handling to specific error classes:
- **Database / Network**: `except (OSError, ConnectionError):`
- **File System Operations**: `except (FileNotFoundError, OSError):`
- **Redis Operations**: `except (ConnectionError, TimeoutError, OSError):`
- **PyO3 / Rust FFI**: `except (RuntimeError, ImportError, OSError):`
- **SMTP Operations**: `except (OSError, smtplib.SMTPException):`

### 4.3. Broad Exception Justification Tagging
- Catching broad `Exception` is strictly forbidden unless required for:
  1. Transaction cleanup before re-raising (`raise`).
  2. Domain exception conversion.
  3. Consumer handler NAKing.
  4. Fail-closed security/auth fallback.
- **Every** broad `except Exception` catch **MUST** be tagged with `# RZ-22-01-JUSTIFIED: <reason>`.

```python
# CORRECT
try:
    await self._redis.set(key, value, ex=ttl)
except (ConnectionError, TimeoutError, OSError) as err:  # RZ-22-01: Narrowed Redis error
    logger.warning("redis_cache_write_failed", error=str(err))

# CORRECT BROAD WITH JUSTIFICATION
try:
    await self._execute_critical_pipeline()
except Exception as err:  # RZ-22-01-JUSTIFIED: fail-closed auth fallback with audit log
    logger.error("auth_pipeline_unexpected_failure", error=str(err))
    raise AuthenticationFailedError("Internal authentication error") from err
```

---

## 5. Configuration & Redis Cache Separation

### 5.1. Namespace View Composition
- Access application settings through `@cached_property` namespace views on `settings`:
  - `settings.db`
  - `settings.security`
  - `settings.cache`
  - `settings.observability`
  - `settings.storage`
  - `settings.notifications`
  - `settings.integrations`
- Phase 2 implementation returns `_NamespaceView[T]` proxy objects instead of leaking monolithic `self`.

### 5.2. Redis Eviction Isolation (Cache vs. Revocation)
- **`CACHE_REDIS_URL`**: Used for application and query caching. Configured with `volatile-lru` eviction policy.
- **`REVOCATION_REDIS_URL`**: Used for JWT session and JTI revocation (`session:revocations`, `revoked:jti:*`).
- **CRITICAL INVARIANT**: `REVOCATION_REDIS_URL` **MUST** target an independent, persistent Redis instance configured with AOF persistence and `noeviction`. **NEVER** store revocation tokens in the eviction-enabled cache Redis.

### 5.3. Cache Decorator & Clustering
- The `@cached()` decorator forwards `_l1_ttl` parameter to the `TieredCache` in-memory L1 layer (TD-33-09).
- `RedisClusterCache.invalidate()` supports glob patterns via `SCAN` iteration (TD-33-10).
- Rate limiter uses `RedisCircuitBreaker` (`app/core/ratelimit/circuit_breaker.py`) with 3-state machine and exponential backoff (PERF-30-01).

---

## 6. Authentication, Security & Cryptography

### 6.1. Password Hashing (Argon2id Only)
- **Argon2id** is the sole password hashing algorithm (`argon2-cffi`).
- **Bcrypt Verification Removed**: Legacy bcrypt support has been completely excised (TD-21-04).
- **Concurrency Limiting**: Argon2 hashing runs in a dedicated executor sized to the cgroup-aware CPU count (at least 2 threads); a semaphore admits at most `workers - 1` (at least 1) concurrent hashes per process (`app/auth/security.py`).

### 6.2. RS256 & JWKS
- Private RSA signing key: `.secrets/jwt_rs256.pem`.
- Outbound tokens: Signed using RS256 algorithm.
- `LoginSessionManager.finalize_login` injects claims: `sub`, `exp`, `aud`, and `role` (`user.role.value`).
- JWKS Endpoint: `/.well-known/jwks.json` publishes the public RSA JWKS (`kty=RSA`, `n`, `e`) for the edge gateway, ws-hub and file-processor. The former HMAC `kty=oct` stub under `/api/v1/.well-known/jwks.json` had no consumer and was removed.
- Cookies: `access_token_v2` must be issued as an `HttpOnly` cookie with `cookie_samesite="lax"`.

### 6.3. Storage Path Traversal Prevention
- `StaticFSStorage._resolve_validated_path()` resolves symlinks and verifies `is_relative_to(base_dir)`.

### 6.4. Authorization Gates & Error Contract
- Admin-only routes depend on `get_current_admin_user_from_dishka` (or call `ensure_admin(checker, user, request)` for conditional admin paths). Both resolve through SpiceDB and fail closed with 503 when it is unreachable; never gate a privileged operation on the `user.role` column alone. Teacher gating (`require_teacher_or_admin`) stays role-based because SpiceDB models teachers per course.
- `HTTPException.detail` is rendered as an RFC 7807 string; a structured `{"error": <code>, "message": <text>, ...}` detail surfaces as the `code` extension member plus the extra keys.
- Every `errors.*` translation key referenced from `app/` must exist in `app/core/localization/dictionary.py` (`tests/test_localization_key_coverage.py`); `translate` falls back to the raw key, which would leak it to clients.

---

## 7. Outbox Pattern & Event Publishing

- **Transactional Outbox**: Business mutations record domain events using `EventEmitterMixin` and `domain_events.py` within the active DB transaction.
- **Serialization**: Outbox payloads must be serialized using `json_codec.dumps(payload, default=str)` (`app/core/json_codec.py`, standard-library `json`).
- **NATS Publisher Guard**:
  ```python
  if self._nc is None or not self._nc.is_connected:
      logger.warning("nats_publish_skipped_not_connected")
      return
  ```

---

## 8. Backend GraphQL MVP Scope

The FastAPI backend does not mount or serve `/graphql` in the MVP. This owner
decision supersedes the historical public-surface choice in
[ADR-046](../docs/adr/ADR-046-codebase-consolidation-audit.md) and is recorded
in the [October audit](../docs/audits/AUDIT-2026-10.md). AUD-353, AUD-367, and
AUD-448 close for this release by endpoint removal. The `app/graphql`
implementation and its Python dependencies remain pending a separate source
inventory; they do not define a supported HTTP contract. The Go file-processor
GraphQL runtime (AUD-368) is separate and remains governed by
[`services/AGENTS.md`](../services/AGENTS.md).

---

## 9. Chat & Real-Time Messaging Rules

- **Chat Types**: `Chat.chat_type` must be `'dm'` or `'group'` (enforced by DB check constraint).
- **Cache Invalidation**: Adding or removing participants must immediately invalidate `chat:{id}:participants` and user presence state.
- **Participant Authorization**: Removals allow owner-kick or self-leave only. Adding a participant uses check-then-insert.
- **Read Receipts**:
  - DMs: `Message.read_status`.
  - Groups: `ChatReadReceipt(chat_id, user_id, last_read_at)` with `group_unread_cte` (`sender_id != me`).
- **Reply Targets**: `send_message` must validate that `reply_to_message_id` belongs to the same chat, loads `selectinload(replied_to)`, and serializes `ReplyPreview.from_message(replied_to)`.
- **Message Deletion Tombstone**: Deleted messages set `content=""` while preserving metadata.

---

## 10. Backend Anti-Patterns Summary

| Anti-Pattern | Why It Is Forbidden | Correct Pattern |
|---|---|---|
| `relationship(..., lazy="select")` | Causes unmonitored N+1 queries and async MissingGreenlet | `relationship(..., lazy="noload")` + explicit `selectinload` |
| Applicable column default without DDL `server_default` | Causes MissingGreenlet during Pydantic validation of new instances | Provide both `default=val` and `server_default=val`, or record an ADR-036 exception |
| `from app.core.di.users import NotificationService` | Violates DI encapsulation rule TD-33-08 (AST linter fails) | `from app.services.notification_service import NotificationService`; only `app/core/di/content.py` provides it |
| `except Exception:` without tag | Swallows unexpected bugs and violates exception policy | Use narrowed exceptions or tag `# RZ-22-01-JUSTIFIED: <reason>` |
| `except A, B:` | Python 2 syntax rejected by `no-python2-except` hook | `except (A, B):` |
| Storing `revoked:jti:*` in cache Redis | Cache eviction (volatile-lru) can resurrect revoked tokens | Store exclusively in persistent `REVOCATION_REDIS_URL` |
| Gating an admin operation on `user.role == UserRole.ADMIN` | A stale role column grants access SpiceDB has revoked | `Depends(get_current_admin_user_from_dishka)` / `ensure_admin` |
| Bcrypt password hashing | Bcrypt removed in TD-21-04; violates security standards | Use Argon2id via `argon2-cffi` |
| Monolithic DI service wrappers | High coupling, slow tests, violates SRP | Narrow Dishka domain providers (`app/core/di/`) |
