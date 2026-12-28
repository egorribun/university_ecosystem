"""A push arrives in the language of the person who reads it.

The account keeps that language: the first sign-in that names one stores it and
a switch on the site changes it. Before that, the sign-ins decide: signing in
records the language the site was shown in, and a browser's push subscription
remembers the sign-in that registered it.
"""

from __future__ import annotations

import typing
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.security import get_password_hash
from app.core.config import settings
from app.core.localization import translate
from app.models import ActiveSession, Notification, PushSubscription, User
from app.services import webpush as webpush_module
from app.services.notifications import delivery as notifications_delivery
from app.services.webpush import WebPushResult
from tests.conftest import call_injected
from tests.fixtures.auth.auth_fixtures import create_access_token
from tests.helpers.synthetic_credentials import make_test_password

_CREATED = datetime(2026, 9, 1, 12, 0, tzinfo=UTC)


def _reset_vapid_cache() -> None:
    for cached in ("VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "WEBPUSH_SUBJECT"):
        settings.__dict__.pop(cached, None)


@pytest.fixture
def push_configured(monkeypatch: pytest.MonkeyPatch) -> typing.Generator[None]:
    _reset_vapid_cache()
    monkeypatch.setattr(settings, "vapid_public_key", "test-public-key")
    monkeypatch.setattr(settings, "vapid_private_key", "test-private-key")
    monkeypatch.setattr(settings, "vapid_subject", "mailto:test@example.com")
    monkeypatch.setattr(webpush_module, "process_push_results", AsyncMock())
    yield
    _reset_vapid_cache()


@pytest.fixture
def pushed(monkeypatch: pytest.MonkeyPatch) -> dict[uuid.UUID, dict[str, typing.Any]]:
    """The payload each subscription received, keyed by subscription id."""

    received: dict[uuid.UUID, dict[str, typing.Any]] = {}

    async def _send(
        sub: PushSubscription, payload: dict[str, typing.Any]
    ) -> WebPushResult:
        received[sub.id] = payload
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status="sent",
            status_code=201,
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)
    return received


async def _sign_in(
    db: AsyncSession,
    user_id: uuid.UUID,
    language: str | None,
    *,
    days_ago: int = 0,
    sign_in_id: uuid.UUID | None = None,
) -> uuid.UUID:
    created = _CREATED - timedelta(days=days_ago)
    sign_in = ActiveSession(
        id=sign_in_id or uuid.uuid4(),
        user_id=user_id,
        jti=str(uuid.uuid4()),
        accept_language=language,
        created_at=created,
        expires_at=created + timedelta(hours=1),
    )
    db.add(sign_in)
    await db.flush()
    return sign_in.id


async def _browser(
    db: AsyncSession, user_id: uuid.UUID, session_id: uuid.UUID | None = None
) -> PushSubscription:
    subscription = PushSubscription(
        user_id=user_id,
        session_id=session_id,
        endpoint=f"https://push.example.com/{uuid.uuid4().hex}",
        p256dh=uuid.uuid4().hex,
        auth=uuid.uuid4().hex,
        topics=[],
    )
    db.add(subscription)
    await db.flush()
    return subscription


async def _stored_notification(
    db: AsyncSession,
    user_id: uuid.UUID,
    *,
    title_en: str | None = "Headline",
    body_en: str | None = "Text",
) -> Notification:
    notification = Notification(
        user_id=user_id,
        title="Заголовок",
        title_en=title_en,
        body="Текст",
        body_en=body_en,
        type="news",
        url="/news/1",
        created_at=_CREATED,
        read=False,
    )
    db.add(notification)
    await db.flush()
    return notification


def _sign_in_reads(queries: list[str]) -> int:
    return sum("active_sessions" in statement for statement in queries)


def _table_statements(queries: list[str]) -> int:
    """PostgreSQL adds one statement that names the tenant of the transaction."""
    return sum("set_config" not in statement for statement in queries)


@pytest.mark.asyncio
async def test_an_account_reads_in_the_language_of_its_newest_known_sign_in(
    db_session, user_factory
) -> None:
    from app.services.recipient_language import account_languages

    english = await user_factory()
    russian = await user_factory()
    unsupported = await user_factory()
    never_signed_in = await user_factory()
    await _sign_in(db_session, english.id, "ru", days_ago=3)
    await _sign_in(db_session, english.id, "en", days_ago=2)
    await _sign_in(db_session, english.id, "de", days_ago=1)
    await _sign_in(db_session, english.id, None)
    await _sign_in(db_session, russian.id, "en", days_ago=5)
    await _sign_in(db_session, russian.id, "ru", days_ago=1)
    await _sign_in(db_session, unsupported.id, "de")
    await db_session.commit()

    languages = await account_languages(
        db_session,
        [english.id, russian.id, unsupported.id, never_signed_in.id, english.id],
    )

    assert languages == {english.id: "en", russian.id: "ru"}


@pytest.mark.asyncio
async def test_sign_ins_of_the_same_instant_are_ordered_by_their_identifier(
    db_session, user_factory
) -> None:
    from app.services.recipient_language import account_languages

    user = await user_factory()
    await _sign_in(db_session, user.id, "en", sign_in_id=uuid.UUID(int=2))
    await _sign_in(db_session, user.id, "ru", sign_in_id=uuid.UUID(int=1))
    await db_session.commit()

    assert await account_languages(db_session, [user.id]) == {user.id: "en"}


@pytest.mark.asyncio
async def test_a_browser_reads_in_the_language_of_the_sign_in_that_registered_it(
    db_session, user_factory, assert_max_queries
) -> None:
    from app.services.recipient_language import subscription_languages

    user = await user_factory()
    silent = await user_factory()
    english_sign_in = await _sign_in(db_session, user.id, "en", days_ago=4)
    german_sign_in = await _sign_in(db_session, user.id, "de", days_ago=3)
    await _sign_in(db_session, user.id, "ru")
    own = await _browser(db_session, user.id, english_sign_in)
    before_the_column = await _browser(db_session, user.id)
    purged_sign_in = await _browser(db_session, user.id, uuid.uuid4())
    unsupported_sign_in = await _browser(db_session, user.id, german_sign_in)
    unknown = await _browser(db_session, silent.id)
    await db_session.commit()

    async with assert_max_queries(4) as queries:
        languages = await subscription_languages(
            db_session,
            [own, before_the_column, purged_sign_in, unsupported_sign_in, unknown],
        )

    assert languages == {
        own.id: "en",
        before_the_column.id: "ru",
        purged_sign_in.id: "ru",
        unsupported_sign_in.id: "ru",
    }
    assert _sign_in_reads(queries) == 2
    assert _table_statements(queries) == 3


@pytest.mark.asyncio
async def test_nobody_to_look_up_reads_nothing() -> None:
    from app.services.recipient_language import (
        account_languages,
        subscription_languages,
    )

    db = MagicMock(execute=AsyncMock())

    assert await account_languages(db, []) == {}
    assert await subscription_languages(db, []) == {}
    db.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_redelivery_sends_each_browser_its_own_language(
    db_session, user_factory, push_configured, pushed
) -> None:
    reader = await user_factory()
    english_browser = await _browser(
        db_session, reader.id, await _sign_in(db_session, reader.id, "en", days_ago=1)
    )
    russian_browser = await _browser(
        db_session, reader.id, await _sign_in(db_session, reader.id, "ru")
    )
    silent = await user_factory()
    unknown_browser = await _browser(db_session, silent.id)
    first = await _stored_notification(db_session, reader.id)
    second = await _stored_notification(db_session, silent.id)
    await db_session.commit()

    outcome = await notifications_delivery.redeliver_notifications(
        db_session, notification_ids=[first.id, second.id]
    )

    assert outcome.sent == 3
    texts = {key: (value["title"], value["body"]) for key, value in pushed.items()}
    assert texts == {
        english_browser.id: ("Headline", "Text"),
        russian_browser.id: ("Заголовок", "Текст"),
        unknown_browser.id: ("Заголовок", "Текст"),
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("title_en", "body_en", "expected"),
    [
        ("Headline", None, ("Headline", "Текст")),
        (None, "Text", ("Заголовок", "Text")),
    ],
    ids=["title-only", "body-only"],
)
async def test_redelivery_keeps_the_stored_text_where_english_is_missing(
    db_session,
    user_factory,
    push_configured,
    pushed,
    title_en: str | None,
    body_en: str | None,
    expected: tuple[str, str],
) -> None:
    reader = await user_factory()
    await _sign_in(db_session, reader.id, "en")
    browser = await _browser(db_session, reader.id)
    stored = await _stored_notification(
        db_session, reader.id, title_en=title_en, body_en=body_en
    )
    await db_session.commit()

    await notifications_delivery.redeliver_notifications(
        db_session, notification_ids=[stored.id]
    )

    assert (pushed[browser.id]["title"], pushed[browser.id]["body"]) == expected


@pytest.mark.asyncio
async def test_redelivery_of_a_text_in_one_language_looks_nobody_up(
    db_session, user_factory, push_configured, pushed, assert_max_queries
) -> None:
    reader = await user_factory()
    await _sign_in(db_session, reader.id, "en")
    browser = await _browser(db_session, reader.id)
    stored = await _stored_notification(
        db_session, reader.id, title_en=None, body_en=None
    )
    await db_session.commit()

    async with assert_max_queries(50) as queries:
        await notifications_delivery.redeliver_notifications(
            db_session, notification_ids=[stored.id]
        )

    assert pushed[browser.id]["title"] == "Заголовок"
    assert _sign_in_reads(queries) == 0


@pytest.mark.asyncio
async def test_one_message_to_many_people_reads_their_languages_once(
    db_session, user_factory, push_configured, pushed, assert_max_queries
) -> None:
    identifiers = []
    for _ in range(4):
        reader = await user_factory()
        await _browser(
            db_session, reader.id, await _sign_in(db_session, reader.id, "en")
        )
        identifiers.append((await _stored_notification(db_session, reader.id)).id)
    await db_session.commit()

    async with assert_max_queries(50) as queries:
        await notifications_delivery.redeliver_notifications(
            db_session, notification_ids=identifiers
        )

    assert [payload["title"] for payload in pushed.values()] == ["Headline"] * 4
    assert _sign_in_reads(queries) == 1


@pytest.mark.asyncio
async def test_direct_push_uses_the_translation_of_each_browser(
    db_session, user_factory, push_configured, pushed
) -> None:
    english = await user_factory()
    russian = await user_factory()
    silent = await user_factory()
    await _sign_in(db_session, english.id, "en")
    await _sign_in(db_session, russian.id, "ru")
    english_browser = await _browser(db_session, english.id)
    russian_browser = await _browser(db_session, russian.id)
    unknown_browser = await _browser(db_session, silent.id)
    await db_session.commit()

    await notifications_delivery.create_notifications_for_users(
        db_session,
        title="As the caller wrote it",
        body="Caller body",
        title_translations={"ru": "Заголовок", "en": "Headline"},
        body_translations={"ru": "Текст", "en": "Text"},
        user_ids=[english.id, russian.id, silent.id],
    )

    texts = {key: (value["title"], value["body"]) for key, value in pushed.items()}
    assert texts == {
        english_browser.id: ("Headline", "Text"),
        russian_browser.id: ("Заголовок", "Текст"),
        unknown_browser.id: ("As the caller wrote it", "Caller body"),
    }


@pytest.mark.asyncio
async def test_direct_push_without_translations_looks_nobody_up(
    db_session, user_factory, push_configured, pushed, assert_max_queries
) -> None:
    reader = await user_factory()
    await _sign_in(db_session, reader.id, "en")
    browser = await _browser(db_session, reader.id)
    await db_session.commit()

    async with assert_max_queries(50) as queries:
        await notifications_delivery.create_notifications_for_users(
            db_session, title="Only one text", user_ids=[reader.id]
        )

    assert (pushed[browser.id]["title"], pushed[browser.id]["body"]) == (
        "Only one text",
        "",
    )
    assert _sign_in_reads(queries) == 0


async def _send_test_push(
    db: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    *,
    target_id: uuid.UUID,
    **texts: str,
) -> tuple[typing.Any, dict[uuid.UUID, tuple[str, str]]]:
    """Run the admin test push for an administrator who reads Russian."""

    from app.routers import notifications
    from app.schemas.notifications import PushTestRequest

    received: dict[uuid.UUID, tuple[str, str]] = {}

    async def _deliver(subscriptions, payload, **_options):
        for subscription in subscriptions:
            received[subscription.id] = (payload["title"], payload["body"])
        return [
            WebPushResult(
                subscription_id=subscription.id,
                endpoint=subscription.endpoint,
                user_id=subscription.user_id,
                status="sent",
            )
            for subscription in subscriptions
        ]

    monkeypatch.setattr(notifications, "deliver_push_to_subscriptions", _deliver)
    monkeypatch.setattr(notifications, "enforce_rate_limit", AsyncMock())
    monkeypatch.setattr(notifications, "resolve_locale", lambda **_kwargs: "ru")
    request = MagicMock()
    request.client = None
    response = await call_injected(
        notifications.send_test,
        request=request,
        user=SimpleNamespace(id=uuid.uuid4()),
        payload=PushTestRequest(user_id=target_id, **texts),
        provides={"AsyncDatabaseSession": db},
    )
    return response, received


def _default_texts(locale: str) -> tuple[str, str]:
    return (
        translate("notifications.push.test.title_default", locale=locale),
        translate("notifications.push.test.body_default", locale=locale),
    )


@pytest.mark.asyncio
async def test_the_test_push_speaks_the_language_of_the_target_browser(
    db_session, user_factory, push_configured, monkeypatch
) -> None:
    target = await user_factory()
    english_browser = await _browser(
        db_session, target.id, await _sign_in(db_session, target.id, "en")
    )
    russian_browser = await _browser(
        db_session,
        target.id,
        await _sign_in(db_session, target.id, "ru", days_ago=1),
    )
    await db_session.commit()

    response, received = await _send_test_push(
        db_session, monkeypatch, target_id=target.id
    )

    assert (response.total, response.sent) == (2, 2)
    assert received == {
        english_browser.id: _default_texts("en"),
        russian_browser.id: _default_texts("ru"),
    }


@pytest.mark.asyncio
async def test_the_test_push_to_an_unknown_language_keeps_the_administrators(
    db_session, user_factory, push_configured, monkeypatch
) -> None:
    target = await user_factory()
    browser = await _browser(db_session, target.id)
    await db_session.commit()

    _, received = await _send_test_push(db_session, monkeypatch, target_id=target.id)

    assert received == {browser.id: _default_texts("ru")}


@pytest.mark.asyncio
async def test_the_test_push_keeps_a_typed_title_and_translates_the_default_body(
    db_session, user_factory, push_configured, monkeypatch
) -> None:
    target = await user_factory()
    await _sign_in(db_session, target.id, "en")
    browser = await _browser(db_session, target.id)
    await db_session.commit()

    _, received = await _send_test_push(
        db_session, monkeypatch, target_id=target.id, title="Typed title"
    )

    assert received == {browser.id: ("Typed title", _default_texts("en")[1])}


@pytest.mark.asyncio
async def test_the_test_push_keeps_a_typed_body_and_translates_the_default_title(
    db_session, user_factory, push_configured, monkeypatch
) -> None:
    target = await user_factory()
    await _sign_in(db_session, target.id, "en")
    browser = await _browser(db_session, target.id)
    await db_session.commit()

    _, received = await _send_test_push(
        db_session, monkeypatch, target_id=target.id, body="Typed body"
    )

    assert received == {browser.id: (_default_texts("en")[0], "Typed body")}


@pytest.mark.asyncio
async def test_a_fully_typed_test_push_is_sent_as_typed_without_a_lookup(
    db_session, user_factory, push_configured, monkeypatch, assert_max_queries
) -> None:
    target = await user_factory()
    await _sign_in(db_session, target.id, "en")
    browser = await _browser(db_session, target.id)
    await db_session.commit()

    async with assert_max_queries(50) as queries:
        _, received = await _send_test_push(
            db_session,
            monkeypatch,
            target_id=target.id,
            title="Typed title",
            body="Typed body",
        )

    assert received == {browser.id: ("Typed title", "Typed body")}
    assert _sign_in_reads(queries) == 0


@pytest.mark.asyncio
async def test_the_accounts_own_language_comes_before_every_sign_in(
    db_session, user_factory, assert_max_queries
) -> None:
    from app.services.recipient_language import (
        account_languages,
        subscription_languages,
    )

    moved = await user_factory(notification_language="en")
    away = await user_factory(notification_language="ru")
    registered_in_russian = await _sign_in(db_session, moved.id, "ru")
    first = await _browser(db_session, moved.id, registered_in_russian)
    second = await _browser(db_session, moved.id)
    # No session and no registering sign-in is left of this account.
    left_over = await _browser(db_session, away.id, uuid.uuid4())
    await db_session.commit()

    async with assert_max_queries(3) as queries:
        by_browser = await subscription_languages(
            db_session, [first, second, left_over]
        )
        by_account = await account_languages(db_session, [moved.id, away.id])

    assert by_browser == {first.id: "en", second.id: "en", left_over.id: "ru"}
    assert by_account == {moved.id: "en", away.id: "ru"}
    assert _sign_in_reads(queries) == 0
    assert _table_statements(queries) == 2


async def _stored_language(db: AsyncSession, user_id: uuid.UUID) -> str | None:
    return await db.scalar(select(User.notification_language).where(User.id == user_id))


async def _log_in(async_client, email: str, password: str, language: str) -> None:
    response = await async_client.post(
        "/auth/login",
        data={"username": email, "password": password},
        headers={
            "Content-Type": "application/x-www-form-urlencoded",
            "Accept-Language": language,
        },
    )
    assert response.status_code == 200, response.text


@pytest.mark.asyncio(loop_scope="session")
async def test_the_first_sign_in_that_names_a_language_stores_it_for_good(
    async_client, user_factory, db_session
) -> None:
    password = make_test_password()
    user = await user_factory(
        hashed_password=await get_password_hash(password),
        email_verified_at=datetime.now(UTC),
    )
    user_id, email = user.id, user.email

    await _log_in(async_client, email, password, "de")
    assert await _stored_language(db_session, user_id) is None

    await _log_in(async_client, email, password, "en-GB,en;q=0.9")
    assert await _stored_language(db_session, user_id) == "en"

    # Another device in another language does not take the choice over. The
    # test settings allow two sessions, so the earlier ones end first.
    await db_session.execute(
        delete(ActiveSession).where(ActiveSession.user_id == user_id)
    )
    await db_session.commit()
    await _log_in(async_client, email, password, "ru")
    assert await _stored_language(db_session, user_id) == "en"


@pytest.mark.asyncio
async def test_a_sign_in_stands_when_its_language_cannot_be_stored() -> None:
    from app.services.recipient_language import remember_sign_in_language

    db = MagicMock(
        execute=AsyncMock(side_effect=OperationalError("UPDATE", {}, Exception())),
        commit=AsyncMock(),
        rollback=AsyncMock(),
    )

    await remember_sign_in_language(db, uuid.uuid4(), "en")

    db.rollback.assert_awaited_once()
    db.commit.assert_not_awaited()


@pytest.mark.asyncio(loop_scope="session")
async def test_a_switch_on_the_site_changes_the_stored_language(
    async_client, user_factory, db_session
) -> None:
    user = await user_factory(notification_language="ru")
    user_id = user.id
    token, _ = await create_access_token(str(user_id), db_session)
    headers = {"Authorization": f"Bearer {token}"}

    switched = await async_client.put(
        "/users/me", json={"notification_language": "en"}, headers=headers
    )
    assert switched.status_code == 200, switched.text
    assert await _stored_language(db_session, user_id) == "en"

    refused = await async_client.put(
        "/users/me", json={"notification_language": "de"}, headers=headers
    )
    assert refused.status_code == 422
    # A save of something else leaves the choice alone.
    renamed = await async_client.put(
        "/users/me", json={"full_name": "Another Name"}, headers=headers
    )
    assert renamed.status_code == 200, renamed.text
    assert await _stored_language(db_session, user_id) == "en"


@pytest.mark.asyncio
async def test_the_database_refuses_a_language_the_site_does_not_speak(
    user_factory,
) -> None:
    with pytest.raises(IntegrityError, match="ck_users_notification_language"):
        await user_factory(notification_language="de")


@pytest.mark.asyncio
async def test_erasing_an_account_clears_its_language(user_factory) -> None:
    from app.services.user.logic import anonymize_user_data

    user = await user_factory(notification_language="en")

    await anonymize_user_data(user)

    assert user.notification_language is None
