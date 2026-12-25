"""How a request is turned into the signed-in user, against a real database.

Only the two Redis stores, the token signature check and the settings are
replaced; the session query, the lifecycle rules and the fingerprint rules run
as in production.
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import HTTPException, status
from redis.exceptions import ConnectionError as RedisConnectionError
from sqlalchemy import select
from starlette.requests import Request

from app.api.deps import auth
from app.models import ActiveSession, KnownLoginDevice, Tenant
from app.services.auth import security_service, token_service
from tests.conftest import call_injected
from tests.helpers.log_events import captured_log_events

# Russian is not the default locale, so a lost locale shows in the message.
REJECTED = "Не удалось подтвердить учётные данные"
COMPROMISED = "Сессия скомпрометирована и была завершена. Войдите снова"
FORBIDDEN = "Доступ запрещён"
STEP_UP = "Требуется дополнительное подтверждение входа."

BROWSER = "Browser/1.0"


class _Revocations:
    def __init__(self) -> None:
        self.revoked: set[str] = set()
        self.failure: Exception | None = None

    async def exists(self, key: str) -> int:
        if self.failure is not None:
            raise self.failure
        return int(key in self.revoked)


class _SessionCache:
    def __init__(self) -> None:
        self.entries: dict[str, dict] = {}
        self.created: list[dict] = []
        self.seen: list[str] = []
        self.invalidated: list[str] = []
        self.revoked: list[tuple[str, datetime | None]] = []

    async def get_session(self, jti: str) -> dict | None:
        return self.entries.get(jti)

    async def create_session(self, **data) -> None:
        self.created.append(data)

    async def update_last_seen(self, jti: str) -> None:
        self.seen.append(jti)

    async def invalidate_session_cache(self, jti: str) -> None:
        self.invalidated.append(jti)

    async def revoke_session(self, jti: str, expires_at=None) -> None:
        self.revoked.append((jti, expires_at))


@pytest.fixture
def world(monkeypatch, db_session, user_factory):
    """One service instance: its stores, settings and known tokens."""
    revocations = _Revocations()
    cache = _SessionCache()
    tokens: dict[str, dict] = {}
    settings = SimpleNamespace(
        mvp_tenant_id=None, internal_hmac_secret="", environment="testing"
    )
    lifecycle = SimpleNamespace(mfa_step_up_ttl_seconds=600)

    async def revocation_client():
        return revocations

    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setattr(auth, "settings", settings)
    monkeypatch.setattr(security_service, "settings", lifecycle)
    monkeypatch.setattr(auth, "get_revocation_redis_client", revocation_client)
    monkeypatch.setattr(token_service, "decode_token", tokens.get)

    async def signed_in(*, user_values=None, bearer="bearer-token", claims=None, **row):
        user = await user_factory(**(user_values or {}))
        values = {
            "jti": uuid4().hex,
            "expires_at": datetime.now(UTC) + timedelta(hours=1),
            "last_seen_at": datetime.now(UTC),
            "mfa_epoch": 0,
        }
        values.update(row)
        session = ActiveSession(user_id=user.id, **values)
        db_session.add(session)
        await db_session.commit()
        tokens[bearer] = {"sub": str(user.id), "jti": session.jti, **(claims or {})}
        return user, session

    def request_with(headers=None, cookie=None) -> Request:
        sent = {"accept-language": "ru", "user-agent": BROWSER, **(headers or {})}
        if cookie:
            sent["cookie"] = f"access_token_v2={cookie}"
        return Request(
            {
                "type": "http",
                "method": "GET",
                "path": "/",
                "query_string": b"",
                "client": ("203.0.113.7", 50000),
                "headers": [
                    (name.lower().encode(), value.encode())
                    for name, value in sent.items()
                ],
            }
        )

    async def resolve(headers=None, *, bearer="bearer-token", cookie=None):
        request = request_with(headers, cookie)
        user = await auth.get_current_user(request, bearer, db_session, cache)
        return user, request

    return SimpleNamespace(
        revocations=revocations,
        cache=cache,
        tokens=tokens,
        settings=settings,
        lifecycle=lifecycle,
        db=db_session,
        signed_in=signed_in,
        resolve=resolve,
        request=request_with,
    )


async def _tenant(db) -> Tenant:
    tenant = Tenant(name="University", slug=f"u-{uuid4().hex[:12]}")
    db.add(tenant)
    await db.commit()
    return tenant


async def _refusal(call, code: int = 401) -> HTTPException:
    with pytest.raises(HTTPException) as error:
        await call
    assert error.value.status_code == code
    return error.value


def _gateway_headers(secret: str, user_id, session_id: str, tenant: str = ""):
    signed = f"{user_id}:{session_id}"
    if tenant:
        signed += f":{tenant}"
    headers = {
        "X-User-ID": str(user_id),
        "X-Session-ID": session_id,
        "X-Internal-Signature": hmac.new(
            secret.encode(), signed.encode(), hashlib.sha256
        ).hexdigest(),
    }
    if tenant:
        headers["X-Tenant-ID"] = tenant
    return headers


# --- which credential is used -------------------------------------------------


async def test_bearer_token_resolves_its_user_and_publishes_the_session(world):
    user, session = await world.signed_in()

    resolved, request = await world.resolve()

    assert resolved.id == user.id
    assert request.state.active_session.id == session.id


async def test_access_cookie_wins_over_the_bearer_token(world):
    await world.signed_in()
    cookie_user, _ = await world.signed_in(bearer="cookie-token")

    resolved, _request = await world.resolve(cookie="cookie-token")

    assert resolved.id == cookie_user.id


@pytest.mark.parametrize("header", ["X-User-ID", "X-Session-ID"])
async def test_a_single_gateway_header_is_ignored(world, header):
    user, _ = await world.signed_in()

    resolved, _request = await world.resolve({header: str(uuid4())})

    assert resolved.id == user.id


@pytest.mark.parametrize(
    "token", [None, "unknown-token"], ids=["no token", "bad signature"]
)
async def test_missing_or_invalid_token_is_rejected_in_the_request_locale(world, token):
    error = await _refusal(world.resolve(bearer=token))

    assert error.detail == REJECTED


async def test_token_without_a_session_claim_is_rejected_in_the_request_locale(world):
    world.tokens["bearer-token"] = {"sub": str(uuid4())}

    error = await _refusal(world.resolve())

    assert error.detail == REJECTED


@pytest.mark.parametrize("tenant_scoped", [False, True])
async def test_signed_gateway_headers_resolve_the_user(world, tenant_scoped):
    tenant = ""
    values = {}
    if tenant_scoped:
        row = await _tenant(world.db)
        tenant = str(row.id)
        values = {"tenant_id": row.id}
        world.settings.mvp_tenant_id = row.id
    user, session = await world.signed_in(user_values=values)
    world.settings.internal_hmac_secret = secrets.token_hex()
    world.settings.environment = "production"
    headers = _gateway_headers(
        world.settings.internal_hmac_secret, user.id, session.jti, tenant
    )

    resolved, request = await world.resolve(headers, bearer=None)

    assert resolved.id == user.id
    assert request.state.active_session.id == session.id


async def test_gateway_headers_with_a_foreign_signature_are_rejected(world):
    user, session = await world.signed_in()
    world.settings.internal_hmac_secret = secrets.token_hex()
    headers = _gateway_headers(secrets.token_hex(), user.id, session.jti)

    error = await _refusal(world.resolve(headers, bearer=None))

    assert error.detail == REJECTED


async def test_session_id_with_a_separator_is_rejected_even_when_signed(world):
    user, session = await world.signed_in(jti="left:right")
    world.settings.internal_hmac_secret = secrets.token_hex()
    headers = _gateway_headers(
        world.settings.internal_hmac_secret, user.id, session.jti
    )

    error = await _refusal(world.resolve(headers, bearer=None))

    assert error.detail == REJECTED


async def test_gateway_user_that_is_not_a_uuid_is_rejected(world):
    error = await _refusal(
        world.resolve(
            {"X-User-ID": "someone", "X-Session-ID": "session-one"}, bearer=None
        )
    )

    assert error.detail == REJECTED


@pytest.mark.parametrize("environment", ["testing", "development", " Development "])
async def test_unsigned_gateway_headers_are_trusted_only_in_development(
    world, environment
):
    user, session = await world.signed_in()
    world.settings.environment = environment

    resolved, _request = await world.resolve(
        {"X-User-ID": str(user.id), "X-Session-ID": session.jti}, bearer=None
    )

    assert resolved.id == user.id


@pytest.mark.parametrize("environment", ["production", "staging", ""])
async def test_unsigned_gateway_headers_are_rejected_elsewhere(world, environment):
    user, session = await world.signed_in()
    world.settings.environment = environment

    error = await _refusal(
        world.resolve(
            {"X-User-ID": str(user.id), "X-Session-ID": session.jti}, bearer=None
        )
    )

    assert error.detail == REJECTED


# --- tenant boundary ----------------------------------------------------------


async def test_token_of_the_configured_tenant_is_accepted(world):
    tenant = await _tenant(world.db)
    world.settings.mvp_tenant_id = tenant.id
    user, _ = await world.signed_in(
        user_values={"tenant_id": tenant.id}, claims={"tenant_id": str(tenant.id)}
    )

    resolved, _request = await world.resolve()

    assert resolved.id == user.id


@pytest.mark.parametrize("claims", [{}, {"tenant_id": str(uuid4())}])
async def test_token_without_the_configured_tenant_is_rejected(world, claims):
    tenant = await _tenant(world.db)
    world.settings.mvp_tenant_id = tenant.id
    await world.signed_in(user_values={"tenant_id": tenant.id}, claims=claims)

    error = await _refusal(world.resolve())

    assert error.detail == REJECTED
    assert world.cache.created == []


async def test_account_outside_the_configured_tenant_is_rejected(world):
    tenant = await _tenant(world.db)
    other = await _tenant(world.db)
    world.settings.mvp_tenant_id = tenant.id
    await world.signed_in(
        user_values={"tenant_id": other.id}, claims={"tenant_id": str(tenant.id)}
    )

    error = await _refusal(world.resolve())

    assert error.detail == REJECTED


# --- revocation and the session row -------------------------------------------


async def test_revocation_tombstone_overrides_an_active_row(world):
    _user, session = await world.signed_in()
    world.revocations.revoked.add(f"revoked:jti:{session.jti}")

    error = await _refusal(world.resolve())

    assert error.detail == REJECTED


@pytest.mark.parametrize(
    "failure",
    [RedisConnectionError("down"), RuntimeError("down"), OSError("down")],
    ids=["redis", "runtime", "os"],
)
async def test_unreachable_revocation_store_is_a_temporary_failure(world, failure):
    await world.signed_in()
    world.revocations.failure = failure

    error = await _refusal(world.resolve(), status.HTTP_503_SERVICE_UNAVAILABLE)

    assert error.detail == {
        "error": "session_verification_unavailable",
        "message": "Session verification temporarily unavailable",
    }


async def test_session_without_an_active_row_is_rejected(world):
    user, _ = await world.signed_in()
    world.tokens["bearer-token"] = {"sub": str(user.id), "jti": "no-such-session"}

    error = await _refusal(world.resolve())

    assert error.detail == REJECTED


async def test_cached_session_of_another_user_is_rejected(world):
    _user, session = await world.signed_in()
    world.cache.entries[session.jti] = {"user_id": str(uuid4())}

    error = await _refusal(world.resolve())

    assert error.detail == REJECTED
    assert world.cache.seen == []


async def test_cache_hit_refreshes_the_entry_and_does_not_rewrite_it(world):
    user, session = await world.signed_in()
    world.cache.entries[session.jti] = {"user_id": str(user.id)}

    await world.resolve()

    assert world.cache.seen == [session.jti]
    assert world.cache.created == []


async def test_cache_miss_stores_the_validated_session(world):
    verified = datetime.now(UTC) - timedelta(seconds=5)
    user, session = await world.signed_in(
        user_values={"mfa_epoch": 4},
        mfa_epoch=4,
        mfa_verified_at=verified,
        user_agent=BROWSER,
        ip_address="203.0.113.7",
        accept_language="ru",
    )

    await world.resolve()

    assert world.cache.seen == []
    [entry] = world.cache.created
    assert entry["jti"] == session.jti
    assert entry["user_id"] == user.id
    assert entry["session_id"] == session.id
    assert entry["mfa_epoch"] == 4
    assert entry["mfa_verified_at"].replace(tzinfo=UTC) == verified
    assert entry["fingerprint"].to_dict() == {
        "user_agent": BROWSER,
        "accept_language": "ru",
        "ip_address": "203.0.113.7",
        "fingerprint_hash": "",
    }


@pytest.mark.parametrize(("session_epoch", "user_epoch"), [(0, 1), (2, 1)])
async def test_session_of_another_mfa_epoch_is_rejected(
    world, session_epoch, user_epoch
):
    _user, _ = await world.signed_in(
        user_values={"mfa_epoch": user_epoch}, mfa_epoch=session_epoch
    )

    error = await _refusal(world.resolve())

    assert error.detail == REJECTED


async def test_expired_session_is_rejected_with_a_bearer_challenge(world):
    await world.signed_in(expires_at=datetime.now(UTC) - timedelta(seconds=1))

    error = await _refusal(world.resolve())

    assert error.detail == REJECTED
    assert error.headers == {"WWW-Authenticate": "Bearer"}


# --- device fingerprint -------------------------------------------------------


async def test_changed_browser_revokes_the_session_and_forgets_devices(world):
    user, session = await world.signed_in(
        user_agent="Stored/1.0", fingerprint_hash="stored", accept_language="ru"
    )
    world.db.add(
        KnownLoginDevice(
            user_id=user.id,
            token_hash=uuid4().hex,
            expires_at=datetime.now(UTC) + timedelta(days=1),
        )
    )
    await world.db.commit()

    error = await _refusal(world.resolve(), status.HTTP_403_FORBIDDEN)

    assert error.detail == COMPROMISED
    [(jti, expires_at)] = world.cache.revoked
    assert jti == session.jti
    assert expires_at == session.expires_at
    devices = await world.db.scalars(
        select(KnownLoginDevice).where(KnownLoginDevice.user_id == user.id)
    )
    assert devices.all() == []
    await world.db.refresh(session)
    assert session.revoked_at is not None


async def test_same_browser_keeps_the_session(world):
    user, _ = await world.signed_in(
        user_agent=BROWSER, fingerprint_hash="stored", accept_language="en"
    )

    resolved, _request = await world.resolve()

    assert resolved.id == user.id
    assert world.cache.revoked == []


# --- step-up expiry and last seen ---------------------------------------------


async def test_expired_step_up_is_cleared_and_dropped_from_the_cache(world):
    _user, session = await world.signed_in(
        mfa_verified_at=datetime.now(UTC) - timedelta(seconds=900)
    )

    await world.resolve()

    assert world.cache.invalidated == [session.jti]
    await world.db.refresh(session)
    assert session.mfa_verified_at is None


async def test_recent_step_up_stays_cached(world):
    _user, session = await world.signed_in(
        mfa_verified_at=datetime.now(UTC) - timedelta(seconds=30)
    )

    await world.resolve()

    assert world.cache.invalidated == []
    await world.db.refresh(session)
    assert session.mfa_verified_at is not None


@pytest.mark.parametrize(
    ("cached", "idle_seconds", "written"),
    [
        (False, 400, True),
        (False, 100, False),
        (True, 400, False),
        (True, 700, True),
    ],
)
async def test_last_seen_is_written_less_often_for_cached_sessions(
    world, cached, idle_seconds, written
):
    before = datetime.now(UTC) - timedelta(seconds=idle_seconds)
    user, session = await world.signed_in(last_seen_at=before)
    if cached:
        world.cache.entries[session.jti] = {"user_id": str(user.id)}

    await world.resolve()

    await world.db.refresh(session)
    stored = session.last_seen_at.replace(tzinfo=UTC)
    assert (stored > before + timedelta(seconds=1)) is written


# --- guards built on the resolved user ----------------------------------------


def _guarded_request(session) -> Request:
    request = Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/",
            "query_string": b"",
            "headers": [(b"accept-language", b"ru")],
        }
    )
    if session is not None:
        request.state.active_session = session
    return request


async def _step_up(request, *, totp: bool, email: bool, monkeypatch) -> object:
    async def loaded(*_args) -> None:
        return None

    async def has_totp(*_args) -> bool:
        return totp

    monkeypatch.setattr(auth, "ensure_mfa_relationships_loaded", loaded)
    monkeypatch.setattr(auth.mfa, "has_totp_enabled", has_totp)
    user = SimpleNamespace(
        id=uuid4(), email_mfa_enabled_at=datetime.now(UTC) if email else None
    )
    return await call_injected(
        auth.require_fresh_mfa,
        request=request,
        user=user,
        provides={"AsyncDatabaseSession": object()},
    )


@pytest.mark.parametrize(
    ("totp", "email"), [(True, False), (False, True), (True, True)]
)
@pytest.mark.parametrize("age", [None, 61], ids=["never verified", "stale"])
async def test_a_confirmed_factor_demands_a_fresh_step_up(
    monkeypatch, totp, email, age
):
    monkeypatch.setattr(auth, "settings", SimpleNamespace(mfa_step_up_ttl_seconds=60))
    verified = None if age is None else datetime.now(UTC) - timedelta(seconds=age)
    session = SimpleNamespace(id=uuid4(), mfa_verified_at=verified)

    error = await _refusal(
        _step_up(
            _guarded_request(session),
            totp=totp,
            email=email,
            monkeypatch=monkeypatch,
        ),
        status.HTTP_428_PRECONDITION_REQUIRED,
    )

    assert error.detail == {
        "error": "mfa_step_up_required",
        "message": STEP_UP,
        "session_id": str(session.id),
    }


@pytest.mark.parametrize(
    ("ttl", "age"), [(60, 30), (0, 10_000), (-5, 10_000)], ids=["fresh", "off", "neg"]
)
async def test_fresh_or_disabled_step_up_lets_the_request_through(
    monkeypatch, ttl, age
):
    monkeypatch.setattr(auth, "settings", SimpleNamespace(mfa_step_up_ttl_seconds=ttl))
    session = SimpleNamespace(
        id=uuid4(), mfa_verified_at=datetime.now(UTC) - timedelta(seconds=age)
    )

    assert (
        await _step_up(
            _guarded_request(session), totp=True, email=False, monkeypatch=monkeypatch
        )
        is None
    )


async def test_without_a_factor_no_step_up_is_needed(monkeypatch):
    assert (
        await _step_up(
            _guarded_request(None), totp=False, email=False, monkeypatch=monkeypatch
        )
        is None
    )


async def test_step_up_without_a_resolved_session_is_forbidden(monkeypatch):
    error = await _refusal(
        _step_up(
            _guarded_request(None), totp=True, email=False, monkeypatch=monkeypatch
        ),
        status.HTTP_403_FORBIDDEN,
    )

    assert error.detail == FORBIDDEN


async def test_non_admin_is_forbidden_in_the_request_locale():
    async def check_admin(*_args, **_kwargs) -> bool:
        return False

    error = await _refusal(
        auth.ensure_admin(
            SimpleNamespace(check_admin=check_admin),
            SimpleNamespace(id=uuid4()),
            _guarded_request(None),
        ),
        status.HTTP_403_FORBIDDEN,
    )

    assert error.detail == FORBIDDEN


def _optional_calls(world, monkeypatch, bearer):
    """Both optional adapters for one request, not yet awaited."""
    monkeypatch.setattr(auth, "get_redis_session_service", lambda: world.cache)
    yield auth.get_current_user_optional(world.request(), bearer, world.db)
    yield call_injected(
        auth.get_current_user_optional_from_dishka,
        request=world.request(),
        token=bearer,
        provides={"AsyncDatabaseSession": world.db, "RedisSessionService": world.cache},
    )


async def test_optional_user_is_nobody_without_authentication(world, monkeypatch):
    for call in _optional_calls(world, monkeypatch, "unknown-token"):
        assert await call is None


async def test_optional_user_keeps_the_refusal_of_a_taken_over_session(
    world, monkeypatch
):
    for adapter in (0, 1):
        # The first refusal revokes its session, so each adapter gets its own.
        bearer = f"token-{adapter}"
        await world.signed_in(
            bearer=bearer, user_agent="Stored/1.0", fingerprint_hash="stored"
        )
        calls = list(_optional_calls(world, monkeypatch, bearer))
        calls.pop(1 - adapter).close()

        await _refusal(calls[0], status.HTTP_403_FORBIDDEN)


async def test_optional_user_keeps_a_verification_outage_visible(world, monkeypatch):
    await world.signed_in()
    world.revocations.failure = OSError("down")

    for call in _optional_calls(world, monkeypatch, "bearer-token"):
        await _refusal(call, status.HTTP_503_SERVICE_UNAVAILABLE)


# --- what operators are told --------------------------------------------------


@pytest.fixture
def auth_events():
    """The log events of the authentication dependency."""
    with captured_log_events(auth) as events:
        yield events


async def test_trusting_unsigned_headers_in_development_is_warned_about(
    world, auth_events
):
    user, session = await world.signed_in()

    await world.resolve(
        {"X-User-ID": str(user.id), "X-Session-ID": session.jti}, bearer=None
    )

    assert [(e["log_level"], e["event"]) for e in auth_events] == [
        (
            "warning",
            "INTERNAL_HMAC_SECRET not configured — skipping gateway signature "
            "verification (acceptable in development only)",
        )
    ]


async def test_an_unreachable_revocation_store_is_warned_about(world, auth_events):
    await world.signed_in()
    world.revocations.failure = OSError("down")

    await _refusal(world.resolve(), status.HTTP_503_SERVICE_UNAVAILABLE)

    assert [(e["log_level"], e["event"]) for e in auth_events] == [
        ("warning", "Durable session revocation check unavailable")
    ]
