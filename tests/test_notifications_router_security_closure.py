from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException
from sqlalchemy import update
from sqlalchemy.exc import IntegrityError

from app.core.localization import translate
from app.models import PushSubscription, UserPushTopic
from app.routers import notifications
from app.schemas.notifications import PushSubscriptionIn
from tests.conftest import call_injected
from tests.helpers.log_events import captured_log_events


def _empty_subscription_result() -> MagicMock:
    result = MagicMock()
    result.scalar_one_or_none.return_value = None
    return result


@pytest.mark.asyncio
async def test_authenticated_subscribe_is_charged_before_dns_and_dns_failure_precedes_db(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    endpoint = "https://push.example.test/endpoint-secret-marker"
    caller_id = uuid.uuid4()
    request = MagicMock()
    request.client.host = "203.0.113.8"
    request.headers.get.return_value = "synthetic test client"
    payload = PushSubscriptionIn(
        endpoint=endpoint,
        keys={"p256dh": "synthetic-p256dh", "auth": "synthetic-auth"},
    )
    events: list[tuple[str, str]] = []
    database = AsyncMock()
    database.add = MagicMock()

    async def charge_caller(**kwargs: object) -> None:
        events.append(("rate_limit", str(kwargs["identifier"])))

    async def fail_dns(candidate: str) -> None:
        events.append(("dns", candidate))
        raise ValueError("DNS resolution failed: synthetic resolver outage")

    monkeypatch.setattr(notifications, "resolve_locale", lambda **_kwargs: "en")
    monkeypatch.setattr(notifications, "get_default_strategy", lambda name: name)
    monkeypatch.setattr(notifications, "enforce_rate_limit", charge_caller)
    monkeypatch.setattr(notifications, "_validate_public_endpoint_dns", fail_dns)
    monkeypatch.setattr(
        notifications, "settings", SimpleNamespace(is_development=False)
    )

    with pytest.raises(HTTPException) as exc:
        await call_injected(
            notifications.subscribe,
            payload=payload,
            request=request,
            user=SimpleNamespace(id=caller_id),
            provides={"AsyncDatabaseSession": database},
        )

    assert exc.value.status_code == 400
    assert events == [
        ("rate_limit", f"user:{caller_id}"),
        ("rate_limit", "ip:203.0.113.8"),
        ("dns", endpoint),
    ]
    database.execute.assert_not_awaited()
    database.add.assert_not_called()
    database.flush.assert_not_awaited()
    database.commit.assert_not_awaited()
    database.rollback.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("is_development", "dns_error", "accepted"),
    [
        (True, "DNS resolution failed: synthetic placeholder host", True),
        (False, "DNS resolution failed: synthetic resolver outage", False),
        (True, "resolved endpoint is not globally routable", False),
    ],
)
async def test_dns_placeholder_exception_is_tolerated_only_in_development(
    monkeypatch: pytest.MonkeyPatch,
    is_development: bool,
    dns_error: str,
    accepted: bool,
) -> None:
    endpoint = "https://push.example.test/placeholder-fixture"
    payload = PushSubscriptionIn(
        endpoint=endpoint,
        keys={"p256dh": "synthetic-p256dh", "auth": "synthetic-auth"},
    )
    resolver = AsyncMock(side_effect=ValueError(dns_error))
    monkeypatch.setattr(notifications, "_validate_public_endpoint_dns", resolver)
    monkeypatch.setattr(
        notifications, "settings", SimpleNamespace(is_development=is_development)
    )

    if accepted:
        result = await notifications._validate_subscription_payload(
            payload, locale="en"
        )
        assert result == (endpoint, "synthetic-p256dh", "synthetic-auth")
    else:
        with pytest.raises(HTTPException) as exc:
            await notifications._validate_subscription_payload(payload, locale="en")
        assert exc.value.status_code == 400
        assert exc.value.detail["error"] == "invalid_subscription"

    resolver.assert_awaited_once_with(endpoint)


@pytest.mark.asyncio
async def test_integrity_failure_logs_fingerprint_without_raw_endpoint_or_keys(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    token = "endpoint-secret-marker-" + uuid.uuid4().hex
    endpoint = f"https://push.example.com/{token}"
    p256dh_marker = "synthetic-p256dh"
    auth_marker = "synthetic-auth-secret-marker"
    payload = PushSubscriptionIn(
        endpoint=endpoint,
        keys={"p256dh": p256dh_marker, "auth": auth_marker},
    )
    request = MagicMock()
    request.client = None
    request.headers.get.return_value = None
    database = AsyncMock()
    database.add = MagicMock()
    database.execute.side_effect = (
        lambda *_args, **_kwargs: _empty_subscription_result()
    )
    integrity_errors = [
        IntegrityError(
            f"INSERT subscription endpoint={endpoint}",
            {"endpoint": endpoint, "auth": auth_marker},
            RuntimeError(f"synthetic duplicate for {endpoint}"),
        )
        for _ in range(3)
    ]
    assert all(endpoint in str(error) for error in integrity_errors)
    database.flush = AsyncMock(side_effect=integrity_errors)
    mock_logger = MagicMock()
    monkeypatch.setattr(notifications, "logger", mock_logger)
    monkeypatch.setattr(notifications, "resolve_locale", lambda **_kwargs: "en")

    with (
        patch.object(
            notifications,
            "_validate_subscription_payload",
            new=AsyncMock(return_value=(endpoint, p256dh_marker, auth_marker)),
        ),
        patch.object(notifications, "enforce_rate_limit", new=AsyncMock()),
        patch.object(
            notifications, "get_default_strategy", side_effect=lambda name: name
        ),
        patch.object(notifications.asyncio, "sleep", new=AsyncMock()),
    ):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                notifications.subscribe,
                payload=payload,
                request=request,
                user=SimpleNamespace(id=uuid.uuid4()),
                provides={"AsyncDatabaseSession": database},
            )

    logged_calls = str(mock_logger.mock_calls)
    assert exc.value.status_code == 409
    assert endpoint not in logged_calls
    assert token not in logged_calls
    assert p256dh_marker not in logged_calls
    assert auth_marker not in logged_calls
    assert "endpoint_prefix" not in logged_calls
    fingerprint = sha256(endpoint.encode("utf-8")).hexdigest()[:12]
    integrity_warnings = [
        call.kwargs["extra"]
        for call in mock_logger.warning.call_args_list
        if call.args and call.args[0] == "push.subscribe.integrity_error"
    ]
    assert [warning["attempt"] for warning in integrity_warnings] == [1, 2, 3]
    assert all(
        warning["error_type"] == "IntegrityError" for warning in integrity_warnings
    )
    assert all(
        warning["endpoint_fingerprint"] == fingerprint for warning in integrity_warnings
    )
    assert all(
        marker not in str(exc.value.detail)
        for marker in (endpoint, token, p256dh_marker, auth_marker)
    )
    assert database.flush.await_count == 3
    assert database.rollback.await_count == 3
    database.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_push_subscribe_ip_limit_keys_on_trusted_gateway_client(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The per-IP push limit must not collapse onto the gateway peer."""
    from starlette.datastructures import Headers

    from app.core.config import settings

    monkeypatch.setattr(settings, "trusted_proxies_list", ["10.0.0.0/8"])
    caller_id = uuid.uuid4()
    request = MagicMock()
    request.client.host = "10.0.0.5"
    request.headers = Headers({"X-Forwarded-For": "203.0.113.8"})
    payload = PushSubscriptionIn(
        endpoint="https://push.example.test/endpoint-secret-marker",
        keys={"p256dh": "synthetic-p256dh", "auth": "synthetic-auth"},
    )
    identifiers: list[str] = []

    async def charge_caller(**kwargs: object) -> None:
        identifiers.append(str(kwargs["identifier"]))

    async def fail_dns(_candidate: str) -> None:
        raise ValueError("DNS resolution failed: synthetic resolver outage")

    monkeypatch.setattr(notifications, "resolve_locale", lambda **_kwargs: "en")
    monkeypatch.setattr(notifications, "get_default_strategy", lambda name: name)
    monkeypatch.setattr(notifications, "enforce_rate_limit", charge_caller)
    monkeypatch.setattr(notifications, "_validate_public_endpoint_dns", fail_dns)
    monkeypatch.setattr(
        notifications, "settings", SimpleNamespace(is_development=False)
    )

    with pytest.raises(HTTPException):
        await call_injected(
            notifications.subscribe,
            payload=payload,
            request=request,
            user=SimpleNamespace(id=caller_id),
            provides={"AsyncDatabaseSession": AsyncMock()},
        )

    assert "ip:203.0.113.8" in identifiers
    assert "ip:10.0.0.5" not in identifiers


def _missing(field: str, key: str, locale: str) -> dict[str, str]:
    return {"field": field, "message": f"{key} [{locale}]"}


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "ru"])
async def test_every_rejected_subscription_field_is_listed_in_the_caller_locale(
    monkeypatch: pytest.MonkeyPatch, locale: str
) -> None:
    monkeypatch.setattr(
        notifications, "translate", lambda key, *, locale: f"{key} [{locale}]"
    )
    payload = PushSubscriptionIn.model_construct(
        endpoint="  ", keys=SimpleNamespace(p256dh=" ", auth=""), topics=None
    )

    with pytest.raises(HTTPException) as caught:
        await notifications._validate_subscription_payload(payload, locale=locale)

    prefix = "notifications.push.validation."
    assert caught.value.status_code == 400
    assert caught.value.detail == {
        "error": "invalid_subscription",
        "message": f"errors.push.subscription_validation_failed [{locale}]",
        "fields": [
            _missing("endpoint", prefix + "endpoint_required", locale),
            _missing("keys.p256dh", prefix + "keys_p256dh_required", locale),
            _missing("keys.auth", prefix + "keys_auth_required", locale),
        ],
    }


@pytest.mark.asyncio
async def test_a_refused_endpoint_is_reported_as_invalid(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        notifications, "translate", lambda key, *, locale: f"{key} [{locale}]"
    )
    payload = PushSubscriptionIn.model_construct(
        endpoint="http://push.example.test/plain",
        keys=SimpleNamespace(p256dh="synthetic-p256dh", auth="synthetic-auth"),
        topics=None,
    )

    with pytest.raises(HTTPException) as caught:
        await notifications._validate_subscription_payload(payload, locale="en")

    assert caught.value.detail["fields"] == [
        _missing("endpoint", "notifications.push.validation.endpoint_invalid", "en")
    ]


def _device_record(**overrides: object) -> SimpleNamespace:
    values: dict[str, object] = {
        "id": uuid.uuid4(),
        "user_id": uuid.uuid4(),
        "endpoint": "https://push.example.test/device",
        "p256dh": "synthetic-p256dh",
        "auth": "synthetic-auth",
        "user_agent": None,
        "last_seen_at": datetime(2026, 1, 6, tzinfo=UTC),
        "topics": None,
    }
    return SimpleNamespace(**(values | overrides))


def test_a_missing_creation_time_falls_back_to_the_last_seen_time() -> None:
    result = notifications._serialize_subscription(_device_record())

    assert result.created_at == datetime(2026, 1, 6, tzinfo=UTC)


def test_a_record_without_any_time_is_stamped_with_an_aware_now(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = MagicMock()
    clock.now.return_value = datetime(2026, 2, 1, tzinfo=UTC)
    monkeypatch.setattr(notifications, "datetime", clock)
    monkeypatch.setattr(notifications.PushSubscriptionOut, "model_validate", dict)

    data = notifications._serialize_subscription(_device_record(last_seen_at=None))

    assert data["created_at"] == datetime(2026, 2, 1, tzinfo=UTC)
    clock.now.assert_called_once_with(UTC)


def test_the_stored_creation_time_wins_over_the_last_seen_time() -> None:
    record = _device_record(created_at=datetime(2025, 12, 1, tzinfo=UTC))

    result = notifications._serialize_subscription(record)

    assert result.created_at == datetime(2025, 12, 1, tzinfo=UTC)
    assert result.updated_at == datetime(2026, 1, 6, tzinfo=UTC)


def _refused_field(field: str, message_key: str) -> dict[str, str]:
    return {"field": field, "message": translate(message_key, locale="ru")}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("endpoint", "endpoint_problem"),
    [
        (" ", "endpoint_required"),
        ("http://push.example.com/plain", "endpoint_invalid"),
    ],
    ids=["blank", "not-https"],
)
async def test_every_refused_field_is_named_in_the_callers_language(
    endpoint: str, endpoint_problem: str
) -> None:
    payload = PushSubscriptionIn(endpoint=endpoint, keys={"p256dh": " ", "auth": " "})

    with pytest.raises(HTTPException) as refused:
        await notifications._validate_subscription_payload(payload, locale="ru")

    prefix = "notifications.push.validation."
    assert refused.value.status_code == 400
    assert refused.value.detail == {
        "error": "invalid_subscription",
        "message": translate("errors.push.subscription_validation_failed", locale="ru"),
        "fields": [
            _refused_field("endpoint", prefix + endpoint_problem),
            _refused_field("keys.p256dh", prefix + "keys_p256dh_required"),
            _refused_field("keys.auth", prefix + "keys_auth_required"),
        ],
    }


_CREATED = datetime(2026, 1, 2, tzinfo=UTC)


_SEEN = datetime(2026, 3, 4, tzinfo=UTC)


def _row(**fields: object) -> SimpleNamespace:
    return SimpleNamespace(
        id=uuid.uuid4(),
        user_id=uuid.uuid4(),
        endpoint="https://push.example.com/device",
        p256dh="synthetic-p256dh",
        auth="synthetic-auth",
        user_agent=None,
        topics=[],
        **fields,
    )


@pytest.mark.parametrize(
    ("row", "created"),
    [
        (_row(created_at=_CREATED, last_seen_at=_SEEN), _CREATED),
        (_row(created_at=None, last_seen_at=_SEEN), _SEEN),
        (_row(last_seen_at=_SEEN), _SEEN),
    ],
    ids=["stored", "empty", "absent"],
)
def test_a_device_is_dated_by_its_creation_or_else_its_last_visit(
    row: SimpleNamespace, created: datetime
) -> None:
    assert notifications._serialize_subscription(row).created_at == created


def test_a_device_with_no_date_at_all_is_dated_in_utc() -> None:
    result = notifications._serialize_subscription(_row(last_seen_at=None))

    assert result.created_at.utcoffset() == timedelta(0)


async def _device(db_session, user_id: uuid.UUID, **fields) -> PushSubscription:
    device = PushSubscription(
        user_id=user_id,
        endpoint=f"https://push.example.com/{uuid.uuid4().hex}",
        p256dh="synthetic-p256dh",
        auth="synthetic-auth",
        **fields,
    )
    db_session.add(device)
    await db_session.commit()
    return device


async def _bind(db_session, device, user_id: uuid.UUID, **options) -> None:
    await notifications._bind_subscription_to_user(
        db_session,
        device,
        user_id=user_id,
        p256dh="new-p256dh",
        auth="new-auth",
        user_agent="browser",
        now=_SEEN,
        requested_topics=None,
        **options,
    )
    await db_session.commit()
    await db_session.refresh(device)


@pytest.mark.asyncio
async def test_a_device_that_changes_hands_is_reported_and_counted(
    db_session, user_factory
) -> None:
    previous, caller = await user_factory(), await user_factory()
    device = await _device(db_session, previous.id, binding_version=3)

    with captured_log_events(notifications) as events:
        await _bind(db_session, device, caller.id, is_existing=True)

    assert device.binding_version == 4
    assert device.user_id == caller.id
    fingerprint = sha256(device.endpoint.encode()).hexdigest()[:12]
    assert events == [
        {
            "event": "push.subscribe.owner_changed",
            "log_level": "info",
            "extra": {
                "subscription_id": device.id,
                "endpoint_fingerprint": fingerprint,
            },
        }
    ]


@pytest.mark.asyncio
async def test_a_first_binding_does_not_advance_the_generation(
    db_session, user_factory
) -> None:
    caller = await user_factory()
    device = await _device(db_session, caller.id)

    await _bind(db_session, device, caller.id)

    assert device.binding_version is None


@pytest.mark.asyncio
async def test_the_saved_preference_is_read_from_the_row_not_from_memory(
    db_session, user_factory
) -> None:
    user = await user_factory()
    db_session.add(UserPushTopic(user_id=user.id, topics=["news.published"]))
    await db_session.commit()
    held = await notifications._load_topic_preferences(db_session, user.id)
    await db_session.execute(
        update(UserPushTopic)
        .where(UserPushTopic.user_id == user.id)
        .values(topics=["system.release"])
        .execution_options(synchronize_session=False)
    )

    read = await notifications._load_topic_preferences(db_session, user.id)

    assert read is held
    assert read.topics == ["system.release"]


@pytest.mark.asyncio
async def test_the_locked_device_is_the_stored_one_not_the_remembered_one(
    db_session, user_factory
) -> None:
    user = await user_factory()
    device = await _device(db_session, user.id, user_agent="old")
    await db_session.refresh(device)
    await db_session.execute(
        update(PushSubscription)
        .where(PushSubscription.id == device.id)
        .values(user_agent="new")
        .execution_options(synchronize_session=False)
    )

    locked = await notifications._locked_subscription_for_binding(
        db_session, endpoint=device.endpoint, user_id=user.id
    )

    assert locked is device
    assert locked.user_agent == "new"


@pytest.mark.asyncio
async def test_binding_a_device_again_leaves_the_initial_generation(
    db_session, user_factory
) -> None:
    caller = await user_factory()
    device = await _device(db_session, caller.id)

    await _bind(db_session, device, caller.id, is_existing=True)

    assert device.binding_version == 1
