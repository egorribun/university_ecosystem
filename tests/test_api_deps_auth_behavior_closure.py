"""Behavioral closure for authentication dependencies without app bootstrap."""

from __future__ import annotations

import hashlib
import hmac
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException, Request, status
from redis.exceptions import RedisError

from app.api.deps import auth as module
from app.auth.fingerprint import SessionFingerprint
from app.auth.rbac import SpiceDBUnavailableError
from app.core.localization import translate
from app.models.user_loaders import USER_AUTH_LOAD_OPTIONS
from tests.conftest import call_injected
from tests.helpers.log_events import captured_log_events


def _request(headers: dict[str, str] | None = None) -> MagicMock:
    request = MagicMock()
    request.headers = headers or {}
    request.state = SimpleNamespace()
    return request


def _session(*, user_id=None, jti="jti") -> SimpleNamespace:
    now = datetime.now(UTC)
    return SimpleNamespace(
        id=uuid4(),
        user_id=user_id or uuid4(),
        jti=jti,
        revoked_at=None,
        expires_at=now + timedelta(hours=1),
        user_agent="pytest",
        ip_address="127.0.0.1",
        accept_language="en",
        fingerprint_hash=None,
        mfa_verified_at=None,
        mfa_epoch=0,
        last_seen_at=None,
    )


async def _run_db_success(
    request: MagicMock,
    user_id,
    jti: str,
    redis_service: AsyncMock | None,
    *,
    cache_client: AsyncMock | None = None,
    settings_value: SimpleNamespace | None = None,
    use_factory: bool = False,
    session_epoch: int | None = 0,
    user_epoch: int | None = 0,
):
    user = SimpleNamespace(id=user_id, is_active=True, mfa_epoch=user_epoch)
    session = _session(user_id=user_id, jti=jti)
    session.mfa_epoch = session_epoch
    repo = MagicMock()
    repo.get_active_session_with_user = AsyncMock(return_value=(user, session))
    service = redis_service or AsyncMock()
    service.get_session.return_value = None
    client = cache_client or AsyncMock()
    client.exists.return_value = False
    security = MagicMock()
    security.validate_session_expiry = MagicMock()
    security.handle_mfa_ttl = AsyncMock()
    security.sync_last_seen = AsyncMock()
    fingerprint = MagicMock()
    fingerprint.validate_fingerprint = AsyncMock()

    with (
        patch.object(module, "resolve_locale", return_value="en"),
        patch.object(
            module,
            "get_revocation_redis_client",
            new_callable=AsyncMock,
            return_value=client,
        ),
        patch.object(
            module.AuthTokenService,
            "extract_and_decode_token",
            return_value={"sub": str(user_id), "jti": jti},
        ),
        patch.object(
            module.AuthTokenService, "validate_payload", return_value=(user_id, jti)
        ),
        patch.object(module, "ActiveSessionRepository", return_value=repo),
        patch.object(module, "AuthSecurityService", return_value=security),
        patch.object(module, "AuthFingerprintService", return_value=fingerprint),
        patch.object(module, "get_redis_session_service", return_value=service),
        patch.object(
            module,
            "settings",
            settings_value
            or SimpleNamespace(
                mvp_tenant_id=None, internal_hmac_secret="", environment="testing"
            ),
        ),
    ):
        if use_factory:
            result = await module.get_current_user(request, "token", AsyncMock())
        else:
            result = await module.get_current_user(
                request, "token", AsyncMock(), service
            )
    return result, user, session, client, repo


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("session_epoch", "user_epoch", "expected"),
    [(3, 3, True), (None, 0, True), (0, None, True), (1, 2, False)],
)
async def test_current_user_enforces_mfa_epoch(session_epoch, user_epoch, expected):
    request = _request()
    validation = _run_db_success(
        request,
        uuid4(),
        "epoch-jti",
        AsyncMock(),
        session_epoch=session_epoch,
        user_epoch=user_epoch,
    )

    if expected:
        result, user, session, _client, _repo = await validation
        assert result is user
        assert request.state.active_session is session
    else:
        with pytest.raises(HTTPException) as exc:
            await validation
        assert exc.value.status_code == status.HTTP_401_UNAUTHORIZED
        assert not hasattr(request.state, "active_session")


def test_redis_service_factory_constructs_service():
    service = module.get_redis_session_service()
    assert isinstance(service, module.RedisSessionService)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "admin_dependency",
    [module.get_current_admin_user, module.get_current_admin_user_from_dishka],
    ids=["legacy", "dishka"],
)
async def test_admin_dependency_success_forbidden_and_spicedb_unavailable(
    admin_dependency,
):
    user = SimpleNamespace(id=uuid4())
    request = _request()
    good_checker = MagicMock(check_admin=AsyncMock(return_value=True))
    assert await admin_dependency(request, user, good_checker) is user
    good_checker.check_admin.assert_awaited_once_with(str(user.id), user=user)

    with (
        patch.object(module, "resolve_locale", return_value="en"),
        patch.object(
            module, "raise_forbidden", side_effect=HTTPException(status_code=403)
        ),
    ):
        with pytest.raises(HTTPException) as forbidden:
            await admin_dependency(
                request, user, MagicMock(check_admin=AsyncMock(return_value=False))
            )
    assert forbidden.value.status_code == 403

    unavailable = MagicMock(
        check_admin=AsyncMock(side_effect=SpiceDBUnavailableError("down"))
    )
    with pytest.raises(HTTPException) as unavailable_error:
        await admin_dependency(request, user, unavailable)
    assert unavailable_error.value.status_code == status.HTTP_503_SERVICE_UNAVAILABLE
    assert unavailable_error.value.detail == {
        "error": "authz_unavailable",
        "message": "Authorization service temporarily unavailable",
    }
    unavailable.check_admin.assert_awaited_once_with(str(user.id), user=user)


@pytest.mark.asyncio
async def test_require_fresh_mfa_delegates_only_for_confirmed_factor():
    user = SimpleNamespace(id=uuid4(), email_mfa_enabled_at=None)
    db = AsyncMock()
    request = _request()
    with (
        patch.object(module, "ensure_mfa_relationships_loaded", new=AsyncMock()),
        patch.object(module.mfa, "has_totp_enabled", new=AsyncMock(return_value=False)),
        patch.object(module, "_enforce_fresh_mfa") as enforce,
    ):
        await call_injected(
            module.require_fresh_mfa,
            request=request,
            user=user,
            provides={"AsyncDatabaseSession": db},
        )
    enforce.assert_not_called()

    with (
        patch.object(module, "ensure_mfa_relationships_loaded", new=AsyncMock()),
        patch.object(module.mfa, "has_totp_enabled", new=AsyncMock(return_value=True)),
        patch.object(module, "_enforce_fresh_mfa") as enforce,
    ):
        await call_injected(
            module.require_fresh_mfa,
            request=request,
            user=user,
            provides={"AsyncDatabaseSession": db},
        )
    enforce.assert_called_once_with(request)


_KEY = "gateway-signing-value-for-tests"
_USER_ID = UUID("11111111-1111-4111-8111-111111111111")
_TENANT = UUID("22222222-2222-4222-8222-222222222222")
_SESSION_ID = "session-one"
_REFUSED = translate("errors.auth.credentials_invalid", locale="ru")


def _signature(*parts: object) -> str:
    message = ":".join(str(part) for part in parts).encode()
    return hmac.new(_KEY.encode(), message, hashlib.sha256).hexdigest()


def _http_request(headers: dict[str, str] | None = None) -> Request:
    """A request as the server builds it: header names ignore case."""
    sent = {"Accept-Language": "ru", **(headers or {})}
    return Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/",
            "query_string": b"",
            "headers": [
                (name.lower().encode(), value.encode("latin-1"))
                for name, value in sent.items()
            ],
        }
    )


def _gateway_request(
    *, user_id: object = _USER_ID, session_id: str = _SESSION_ID, **headers: str
) -> Request:
    return _http_request(
        {
            "X-User-ID": str(user_id),
            "X-Session-ID": session_id,
            "X-Internal-Signature": _signature(user_id, session_id),
            **headers,
        }
    )


class _Stores:
    """The revocation store, session cache, session table and database."""

    def __init__(self, monkeypatch) -> None:
        now = datetime.now(UTC)
        self.user = SimpleNamespace(id=_USER_ID, tenant_id=_TENANT, mfa_epoch=0)
        self.session = SimpleNamespace(
            id=uuid4(),
            expires_at=now + timedelta(hours=1),
            last_seen_at=now,
            user_agent=None,
            ip_address=None,
            accept_language=None,
            fingerprint_hash=None,
            mfa_verified_at=None,
            mfa_epoch=0,
        )
        self.row: tuple | None = (self.user, self.session)
        self.revocations = AsyncMock()
        self.revocations.exists.return_value = False
        self.cache = AsyncMock()
        self.cache.get_session.return_value = None
        self.db = AsyncMock()
        self.queries: list[tuple] = []
        self.settings = SimpleNamespace(
            internal_hmac_secret=_KEY,
            environment="production",
            mvp_tenant_id=None,
        )
        stores = self

        class _Repository:
            def __init__(self, db) -> None:
                self.db = db

            async def get_active_session_with_user(self, user_id, jti, *, load_options):
                stores.queries.append((self.db, user_id, jti, load_options))
                return stores.row

        monkeypatch.setattr(module, "ActiveSessionRepository", _Repository)
        monkeypatch.setattr(module, "settings", self.settings)
        monkeypatch.setattr(
            module,
            "get_revocation_redis_client",
            AsyncMock(return_value=self.revocations),
        )

    def services(self) -> dict[str, object]:
        """What the container hands to the Dishka adapters."""
        return {"AsyncDatabaseSession": self.db, "RedisSessionService": self.cache}

    async def sign_in(self, request) -> object:
        return await module.get_current_user(request, None, self.db, self.cache)


@pytest.fixture
def stores(monkeypatch) -> _Stores:
    return _Stores(monkeypatch)


async def _assert_refused(stores: _Stores, request) -> None:
    with pytest.raises(HTTPException) as caught:
        await stores.sign_in(request)

    assert (caught.value.status_code, caught.value.detail) == (401, _REFUSED)
    assert not hasattr(request.state, "active_session")


@pytest.mark.asyncio
async def test_gateway_identity_signs_in_the_user_of_the_session(stores):
    request = _gateway_request()

    assert await stores.sign_in(request) is stores.user

    assert request.state.active_session is stores.session
    assert stores.queries == [
        (stores.db, _USER_ID, _SESSION_ID, list(USER_AUTH_LOAD_OPTIONS))
    ]
    stores.revocations.exists.assert_awaited_once_with(f"revoked:jti:{_SESSION_ID}")


@pytest.mark.asyncio
async def test_gateway_signature_covers_the_tenant_when_one_is_named(stores):
    stores.settings.mvp_tenant_id = _TENANT
    request = _gateway_request(
        **{
            "X-Tenant-ID": str(_TENANT),
            "X-Internal-Signature": _signature(_USER_ID, _SESSION_ID, _TENANT),
        }
    )

    assert await stores.sign_in(request) is stores.user


@pytest.mark.parametrize(
    "headers",
    [
        {"X-Internal-Signature": ""},
        {"X-Internal-Signature": "0" * 64},
        {"X-Internal-Signature": _signature(_USER_ID, "another-session")},
        {"X-Tenant-ID": str(_TENANT)},
        {"X-Internal-Signature": _signature(_USER_ID, _SESSION_ID, _TENANT)},
        {"X-Internal-Signature": "sign\u00e9"},
    ],
    ids=[
        "empty",
        "wrong",
        "other-session",
        "unsigned-tenant",
        "dropped-tenant",
        "outside-ascii",
    ],
)
@pytest.mark.asyncio
async def test_gateway_identity_with_a_wrong_signature_is_refused(stores, headers):
    with captured_log_events(module) as events:
        await _assert_refused(stores, _gateway_request(**headers))

    assert events == [
        {
            "event": "X-Internal-Signature verification failed for X-User-ID=%s — "
            "possible gateway bypass or missing INTERNAL_HMAC_SECRET on gateway",
            "log_level": "warning",
            "positional_args": (str(_USER_ID),),
        }
    ]
    assert stores.queries == []


@pytest.mark.asyncio
async def test_gateway_identity_without_a_signature_header_is_refused(stores):
    request = _http_request({"X-User-ID": str(_USER_ID), "X-Session-ID": _SESSION_ID})

    await _assert_refused(stores, request)


@pytest.mark.parametrize(
    "request_of",
    [
        lambda: _gateway_request(session_id="revoked:session"),
        lambda: _gateway_request(user_id="not-a-uuid"),
    ],
    ids=["separator-in-session", "malformed-user"],
)
@pytest.mark.asyncio
async def test_malformed_gateway_identity_is_refused(stores, request_of):
    await _assert_refused(stores, request_of())

    assert stores.queries == []


@pytest.mark.parametrize(
    "configured",
    [{"environment": "production"}, {"environment": "staging"}, {}],
    ids=["production", "staging", "unnamed"],
)
@pytest.mark.asyncio
async def test_unsigned_gateway_is_refused_outside_development(stores, configured):
    del stores.settings.environment
    vars(stores.settings).update(configured, internal_hmac_secret="")

    with captured_log_events(module) as events:
        await _assert_refused(stores, _gateway_request())

    assert events == [
        {
            "event": "INTERNAL_HMAC_SECRET not set in non-development runtime — "
            "rejecting gateway-trusted request",
            "log_level": "critical",
        }
    ]


@pytest.mark.parametrize("environment", ["testing", " Development "])
@pytest.mark.asyncio
async def test_unsigned_gateway_is_trusted_in_development_only(stores, environment):
    stores.settings.internal_hmac_secret = ""
    stores.settings.environment = environment

    with captured_log_events(module) as events:
        assert await stores.sign_in(_gateway_request()) is stores.user

    assert events == [
        {
            "event": "INTERNAL_HMAC_SECRET not configured — skipping gateway "
            "signature verification (acceptable in development only)",
            "log_level": "warning",
        }
    ]


@pytest.mark.parametrize(
    "headers",
    [{}, {"X-User-ID": str(_USER_ID)}, {"X-Session-ID": _SESSION_ID}],
    ids=["no-headers", "user-only", "session-only"],
)
@pytest.mark.asyncio
async def test_without_a_full_gateway_identity_the_token_decides(stores, headers):
    request = _http_request(headers)

    with (
        patch.object(
            module.AuthTokenService,
            "extract_and_decode_token",
            return_value={"tenant_id": str(_TENANT)},
        ) as decode,
        patch.object(
            module.AuthTokenService,
            "validate_payload",
            return_value=(_USER_ID, "token-session"),
        ) as validate,
    ):
        stores.settings.mvp_tenant_id = _TENANT
        assert await module.get_current_user(
            request, "the-token", stores.db, stores.cache
        )

    decode.assert_called_once_with(request, "the-token", "ru")
    validate.assert_called_once_with({"tenant_id": str(_TENANT)}, "ru")
    assert stores.queries[0][1:3] == (_USER_ID, "token-session")


@pytest.mark.parametrize(
    ("asserted", "stored"),
    [(None, _TENANT), (str(uuid4()), _TENANT), (str(_TENANT), uuid4())],
    ids=["unscoped", "claim-of-another", "user-of-another"],
)
@pytest.mark.asyncio
async def test_only_the_served_tenant_signs_in(stores, asserted, stored):
    stores.settings.mvp_tenant_id = _TENANT
    stores.user.tenant_id = stored
    headers = {}
    if asserted:
        headers = {
            "X-Tenant-ID": asserted,
            "X-Internal-Signature": _signature(_USER_ID, _SESSION_ID, asserted),
        }

    await _assert_refused(stores, _gateway_request(**headers))


@pytest.mark.asyncio
async def test_without_a_served_tenant_the_tenant_of_the_user_is_free(stores):
    stores.user.tenant_id = uuid4()

    assert await stores.sign_in(_gateway_request()) is stores.user


@pytest.mark.asyncio
async def test_revoked_session_is_refused_before_cache_and_database(stores):
    stores.revocations.exists.return_value = True

    await _assert_refused(stores, _gateway_request())

    stores.cache.get_session.assert_not_awaited()
    assert stores.queries == []


@pytest.mark.parametrize("error", [RedisError, OSError, RuntimeError])
@pytest.mark.asyncio
async def test_unknown_revocation_state_answers_service_unavailable(stores, error):
    stores.revocations.exists.side_effect = error("store is down")

    with (
        captured_log_events(module) as events,
        pytest.raises(HTTPException) as caught,
    ):
        await stores.sign_in(_gateway_request())

    assert caught.value.status_code == 503
    assert caught.value.detail == {
        "error": "session_verification_unavailable",
        "message": "Session verification temporarily unavailable",
    }
    assert caught.value.__suppress_context__
    assert events == [
        {
            "event": "Durable session revocation check unavailable",
            "log_level": "warning",
        }
    ]
    stores.cache.get_session.assert_not_awaited()
    assert stores.queries == []


@pytest.mark.asyncio
async def test_uncached_session_is_remembered_with_what_the_row_holds(stores):
    stores.session.user_agent = "agent"
    stores.session.ip_address = "192.0.2.7"
    stores.session.accept_language = "de"
    stores.session.fingerprint_hash = ""
    stores.session.mfa_epoch = stores.user.mfa_epoch = 3
    stores.session.mfa_verified_at = verified = datetime.now(UTC)
    stores.settings.mfa_step_up_ttl_seconds = 0

    await stores.sign_in(_gateway_request())

    stores.cache.get_session.assert_awaited_once_with(_SESSION_ID)
    stores.cache.create_session.assert_awaited_once_with(
        jti=_SESSION_ID,
        user_id=_USER_ID,
        fingerprint=SessionFingerprint(
            user_agent="agent",
            ip_address="192.0.2.7",
            accept_language="de",
            fingerprint_hash="",
        ),
        mfa_verified_at=verified,
        session_id=stores.session.id,
        mfa_epoch=3,
    )
    stores.cache.update_last_seen.assert_not_awaited()


@pytest.mark.asyncio
async def test_missing_session_details_are_remembered_as_empty(stores):
    await stores.sign_in(_gateway_request())

    remembered = stores.cache.create_session.await_args.kwargs["fingerprint"]
    assert remembered == SessionFingerprint(
        user_agent="", ip_address="", accept_language="", fingerprint_hash=""
    )


@pytest.mark.asyncio
async def test_cached_session_is_refreshed_not_written_again(stores):
    stores.cache.get_session.return_value = {"user_id": str(_USER_ID)}

    assert await stores.sign_in(_gateway_request()) is stores.user

    stores.cache.update_last_seen.assert_awaited_once_with(_SESSION_ID)
    stores.cache.create_session.assert_not_awaited()
    assert len(stores.queries) == 1


@pytest.mark.asyncio
async def test_cached_session_of_another_user_is_refused(stores):
    stores.cache.get_session.return_value = {"user_id": str(uuid4())}

    await _assert_refused(stores, _gateway_request())

    stores.cache.update_last_seen.assert_not_awaited()
    assert stores.queries == []


@pytest.mark.asyncio
async def test_session_without_an_active_row_is_refused(stores):
    stores.row = None

    await _assert_refused(stores, _gateway_request())


@pytest.mark.asyncio
async def test_expired_session_is_refused_in_the_language_of_the_request(stores):
    stores.session.expires_at = datetime.now(UTC) - timedelta(seconds=1)

    await _assert_refused(stores, _gateway_request())


@pytest.mark.asyncio
async def test_lapsed_step_up_drops_the_cached_session(stores):
    stores.settings.mfa_step_up_ttl_seconds = 60
    stores.session.mfa_verified_at = datetime.now(UTC) - timedelta(hours=1)

    with patch("app.services.auth.security_service.settings", stores.settings):
        await stores.sign_in(_gateway_request())

    stores.cache.invalidate_session_cache.assert_awaited_once_with(_SESSION_ID)


@pytest.mark.parametrize(
    ("cached", "written"), [(None, True), ({"user_id": str(_USER_ID)}, False)]
)
@pytest.mark.asyncio
async def test_last_seen_is_written_less_often_for_a_cached_session(
    stores, cached, written
):
    stores.cache.get_session.return_value = cached
    stores.session.last_seen_at = datetime.now(UTC) - timedelta(seconds=450)

    await stores.sign_in(_gateway_request())

    assert stores.db.execute.await_count == int(written)


@pytest.mark.asyncio
async def test_direct_caller_gets_the_default_session_cache(stores):
    with patch.object(module, "RedisSessionService", return_value=stores.cache):
        user = await module.get_current_user(_gateway_request(), None, stores.db)

    assert user is stores.user
    stores.cache.get_session.assert_awaited_once_with(_SESSION_ID)


@pytest.mark.asyncio
async def test_optional_user_is_resolved_on_the_given_session(stores):
    request = _gateway_request()

    with patch.object(module, "RedisSessionService", return_value=stores.cache):
        assert await module.get_current_user_optional(request, None, stores.db) is (
            stores.user
        )
    assert stores.queries[0][0] is stores.db

    injected = call_injected(
        module.get_current_user_optional_from_dishka,
        _gateway_request(),
        None,
        provides=stores.services(),
    )
    assert await injected is stores.user


@pytest.mark.parametrize("status_code", [401, 503])
@pytest.mark.asyncio
async def test_optional_user_is_anonymous_only_for_a_refused_identity(
    stores, status_code
):
    if status_code == 401:
        stores.row = None
    else:
        stores.revocations.exists.side_effect = OSError("store is down")

    injected = call_injected(
        module.get_current_user_optional_from_dishka,
        _gateway_request(),
        None,
        provides=stores.services(),
    )
    with patch.object(module, "logger"):
        if status_code == 401:
            assert await injected is None
        else:
            with pytest.raises(HTTPException) as caught:
                await injected
            assert caught.value.status_code == 503


@pytest.mark.asyncio
async def test_dishka_adapter_resolves_on_its_own_session(stores):
    injected = call_injected(
        module.get_current_user_from_dishka,
        _gateway_request(),
        None,
        provides=stores.services(),
    )

    assert await injected is stores.user
    assert stores.queries[0][0] is stores.db


_NOW = datetime(2026, 5, 4, 12, 0, tzinfo=UTC)


class _Clock(datetime):
    @classmethod
    def now(cls, tz=None):
        return _NOW if tz is UTC else _NOW.replace(tzinfo=None)


def _step_up(monkeypatch, *, ttl=60, verified_at=None) -> SimpleNamespace:
    """A request whose session last passed the second factor at ``verified_at``."""
    monkeypatch.setattr(module, "datetime", _Clock)
    monkeypatch.setattr(
        module, "settings", SimpleNamespace(mfa_step_up_ttl_seconds=ttl)
    )
    request = _http_request()
    request.state.active_session = SimpleNamespace(
        id=uuid4(), mfa_verified_at=verified_at
    )
    return request


@pytest.mark.parametrize(
    "verified_at",
    [None, _NOW - timedelta(seconds=60, microseconds=1)],
    ids=["never", "lapsed"],
)
def test_missing_step_up_asks_for_it_and_names_the_session(monkeypatch, verified_at):
    request = _step_up(monkeypatch, verified_at=verified_at)

    with pytest.raises(HTTPException) as caught:
        module._enforce_fresh_mfa(request)

    assert caught.value.status_code == 428
    assert caught.value.detail == {
        "error": "mfa_step_up_required",
        "message": translate("errors.auth.mfa_step_up_required", locale="ru"),
        "session_id": str(request.state.active_session.id),
    }


@pytest.mark.parametrize(
    ("ttl", "verified_at"),
    [
        (60, _NOW - timedelta(seconds=60)),
        (60, _NOW.replace(tzinfo=None) - timedelta(seconds=30)),
        (0, None),
        (-5, None),
    ],
    ids=["last-moment", "naive-is-utc", "switched-off", "negative"],
)
def test_step_up_passes_while_fresh_or_switched_off(monkeypatch, ttl, verified_at):
    request = _step_up(monkeypatch, ttl=ttl, verified_at=verified_at)

    assert module._enforce_fresh_mfa(request) is None


def test_step_up_is_off_when_no_lifetime_is_configured(monkeypatch):
    request = _step_up(monkeypatch)
    monkeypatch.setattr(module, "settings", SimpleNamespace())

    assert module._enforce_fresh_mfa(request) is None


@pytest.mark.parametrize("state", [{}, {"active_session": None}])
def test_step_up_without_a_session_is_forbidden(state):
    request = _http_request()
    for name, value in state.items():
        setattr(request.state, name, value)

    with pytest.raises(HTTPException) as caught:
        module._enforce_fresh_mfa(request)

    assert caught.value.status_code == 403
    assert caught.value.detail == translate("errors.forbidden", locale="ru")
