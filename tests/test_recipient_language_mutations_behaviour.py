"""Focused behavioral checks for recipient language lookup and storage."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any, Self, cast
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import ActiveSession, PushSubscription, User
from app.services import recipient_language
from app.services.push_topics import IN_LIST_CHUNK
from app.services.recipient_language import (
    account_languages,
    remember_sign_in_language,
    subscription_languages,
)

_BASE_TIME = datetime(2026, 9, 1, 12, 0, tzinfo=UTC)


class _FakeResult:
    def __init__(self, rows: list[tuple[uuid.UUID, str]]) -> None:
        self._rows = rows

    def tuples(self) -> Self:
        return self

    def all(self) -> list[tuple[uuid.UUID, str]]:
        return self._rows


class _RecordingSession:
    """Wrap a real AsyncSession and capture every statement sent to execute."""

    def __init__(self, inner: AsyncSession) -> None:
        self._inner = inner
        self.statements: list[Any] = []

    async def execute(self, statement: Any, *args: Any, **kwargs: Any) -> Any:
        self.statements.append(statement)
        return await self._inner.execute(statement, *args, **kwargs)


class _ChunkingFakeSession:
    """In-memory database fake that records chunk sizes for language lookups."""

    def __init__(
        self,
        *,
        resolve_stored: bool = False,
        resolve_direct_session: bool = False,
        resolve_sign_in: bool = False,
    ) -> None:
        self._resolve_stored = resolve_stored
        self._resolve_direct_session = resolve_direct_session
        self._resolve_sign_in = resolve_sign_in
        self.stored_chunk_sizes: list[int] = []
        self.direct_session_chunk_sizes: list[int] = []
        self.sign_in_chunk_sizes: list[int] = []

    async def execute(self, statement: Any, *args: Any, **kwargs: Any) -> _FakeResult:
        compiled = statement.compile()
        sql = str(compiled)
        if "FROM users" in sql:
            chunk = _in_param(compiled, "id")
            index = len(self.stored_chunk_sizes)
            self.stored_chunk_sizes.append(len(chunk))
            if not self._resolve_stored:
                return _FakeResult([])
            locale = "en" if index == 0 else "ru"
            return _FakeResult([(uid, locale) for uid in chunk])
        if "FROM active_sessions" in sql and "row_number" in sql.lower():
            chunk = _in_param(compiled, "user_id")
            index = len(self.sign_in_chunk_sizes)
            self.sign_in_chunk_sizes.append(len(chunk))
            if not self._resolve_sign_in:
                return _FakeResult([])
            locale = "en" if index == 0 else "ru"
            return _FakeResult([(uid, locale) for uid in chunk])
        if "FROM active_sessions" in sql:
            chunk = _in_param(compiled, "id")
            index = len(self.direct_session_chunk_sizes)
            self.direct_session_chunk_sizes.append(len(chunk))
            if not self._resolve_direct_session:
                return _FakeResult([])
            locale = "en" if index == 0 else "ru"
            return _FakeResult([(sid, locale) for sid in chunk])
        raise AssertionError(f"Unexpected statement: {sql}")


def _in_param(compiled: Any, prefix: str) -> list[Any]:
    matches = [
        value
        for key, value in compiled.params.items()
        if key == prefix or key.startswith(f"{prefix}_")
    ]
    assert len(matches) == 1, (
        f"Expected one '{prefix}' parameter, found {list(compiled.params)}"
    )
    return list(matches[0])


async def _add_sign_in(
    db: AsyncSession,
    user_id: uuid.UUID,
    language: str | None,
    *,
    days_ago: int = 0,
    sign_in_id: uuid.UUID | None = None,
) -> uuid.UUID:
    created = _BASE_TIME - timedelta(days=days_ago)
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


async def _add_browser(
    db: AsyncSession,
    user_id: uuid.UUID,
    session_id: uuid.UUID | None = None,
) -> PushSubscription:
    subscription = PushSubscription(
        user_id=user_id,
        session_id=session_id,
        endpoint=f"https://push.example.com/{uuid.uuid4().hex}",
        p256dh="test-p256dh",
        auth="test-auth",
        topics=[],
    )
    db.add(subscription)
    await db.flush()
    return subscription


@pytest.mark.asyncio
@pytest.mark.parametrize("language", ["de", "en-GB", "EN", ""])
async def test_remember_sign_in_language_ignores_unsupported_values(
    language: str,
) -> None:
    db = MagicMock(execute=AsyncMock(), commit=AsyncMock(), rollback=AsyncMock())

    await remember_sign_in_language(db, uuid.uuid4(), language)

    db.execute.assert_not_awaited()
    db.commit.assert_not_awaited()
    db.rollback.assert_not_awaited()


@pytest.mark.asyncio
async def test_remember_sign_in_language_updates_only_target_without_stored_value(
    db_session: AsyncSession, user_factory: Any
) -> None:
    target = await user_factory(notification_language=None)
    bystander = await user_factory(notification_language=None)
    existing = await user_factory(notification_language="en")
    await db_session.commit()

    await remember_sign_in_language(db_session, target.id, "ru")
    await remember_sign_in_language(db_session, existing.id, "ru")

    rows = await db_session.execute(
        select(User.id, User.notification_language).where(
            User.id.in_([target.id, bystander.id, existing.id])
        )
    )
    assert dict(rows.tuples().all()) == {
        target.id: "ru",
        bystander.id: None,
        existing.id: "en",
    }


@pytest.mark.asyncio
async def test_remember_sign_in_language_commits_once_without_rollback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = MagicMock(execute=AsyncMock(), commit=AsyncMock(), rollback=AsyncMock())
    fake_logger = MagicMock()
    monkeypatch.setattr(recipient_language, "logger", fake_logger)

    await remember_sign_in_language(db, uuid.uuid4(), "ru")

    db.execute.assert_awaited_once()
    db.commit.assert_awaited_once()
    db.rollback.assert_not_awaited()
    fake_logger.warning.assert_not_called()


@pytest.mark.asyncio
async def test_remember_sign_in_language_logs_warning_when_execute_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = MagicMock(
        execute=AsyncMock(side_effect=OperationalError("UPDATE", {}, Exception("db"))),
        commit=AsyncMock(),
        rollback=AsyncMock(),
    )
    fake_logger = MagicMock()
    monkeypatch.setattr(recipient_language, "logger", fake_logger)

    await remember_sign_in_language(db, uuid.uuid4(), "en")

    db.commit.assert_not_awaited()
    db.rollback.assert_awaited_once()
    fake_logger.warning.assert_called_once_with(
        "sign_in_language_not_stored",
        error_type="OperationalError",
    )


@pytest.mark.asyncio
async def test_remember_sign_in_language_rolls_back_and_logs_when_commit_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = MagicMock(
        execute=AsyncMock(),
        commit=AsyncMock(side_effect=IntegrityError("COMMIT", {}, Exception("clash"))),
        rollback=AsyncMock(),
    )
    fake_logger = MagicMock()
    monkeypatch.setattr(recipient_language, "logger", fake_logger)

    await remember_sign_in_language(db, uuid.uuid4(), "ru")

    db.execute.assert_awaited_once()
    db.commit.assert_awaited_once()
    db.rollback.assert_awaited_once()
    fake_logger.warning.assert_called_once_with(
        "sign_in_language_not_stored",
        error_type="IntegrityError",
    )


@pytest.mark.asyncio
async def test_remember_sign_in_language_propagates_non_database_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = MagicMock(
        execute=AsyncMock(side_effect=RuntimeError("unexpected")),
        commit=AsyncMock(),
        rollback=AsyncMock(),
    )
    fake_logger = MagicMock()
    monkeypatch.setattr(recipient_language, "logger", fake_logger)

    with pytest.raises(RuntimeError, match="unexpected"):
        await remember_sign_in_language(db, uuid.uuid4(), "en")

    db.commit.assert_not_awaited()
    db.rollback.assert_not_awaited()
    fake_logger.warning.assert_not_called()


@pytest.mark.asyncio
async def test_account_languages_mixed_batch_consumes_generator_once_and_deduplicates(
    db_session: AsyncSession, user_factory: Any
) -> None:
    stored_user = await user_factory(notification_language="en")
    sign_in_user = await user_factory(notification_language=None)
    await user_factory(notification_language="ru")
    bystander_sign_in = await user_factory(notification_language=None)
    await _add_sign_in(db_session, stored_user.id, "ru", days_ago=0)
    await _add_sign_in(db_session, sign_in_user.id, "ru", days_ago=0)
    await _add_sign_in(db_session, bystander_sign_in.id, "en", days_ago=0)
    await db_session.commit()

    recording = _RecordingSession(db_session)
    wanted = (uid for uid in [stored_user.id, sign_in_user.id, stored_user.id])

    languages = await account_languages(cast("Any", recording), wanted)

    assert languages == {stored_user.id: "en", sign_in_user.id: "ru"}
    assert len(recording.statements) == 2

    users_query = recording.statements[0].compile()
    assert "FROM users" in str(users_query)
    assert _in_param(users_query, "id") == [stored_user.id, sign_in_user.id]

    sign_in_query = recording.statements[1].compile()
    assert "FROM active_sessions" in str(sign_in_query)
    assert "row_number" in str(sign_in_query).lower()
    assert _in_param(sign_in_query, "user_id") == [sign_in_user.id]
    assert _in_param(sign_in_query, "accept_language") == ["en", "ru"]


@pytest.mark.asyncio
async def test_account_languages_orders_sign_ins_by_creation_time_before_id(
    db_session: AsyncSession, user_factory: Any
) -> None:
    user = await user_factory(notification_language=None)
    await _add_sign_in(
        db_session, user.id, "en", days_ago=2, sign_in_id=uuid.UUID(int=2)
    )
    await _add_sign_in(
        db_session, user.id, "ru", days_ago=0, sign_in_id=uuid.UUID(int=1)
    )
    await db_session.commit()

    assert await account_languages(db_session, [user.id]) == {user.id: "ru"}


@pytest.mark.asyncio
async def test_account_languages_breaks_same_time_tie_by_highest_id(
    db_session: AsyncSession, user_factory: Any
) -> None:
    user = await user_factory(notification_language=None)
    await _add_sign_in(db_session, user.id, "en", sign_in_id=uuid.UUID(int=2))
    await _add_sign_in(db_session, user.id, "ru", sign_in_id=uuid.UUID(int=1))
    await db_session.commit()

    assert await account_languages(db_session, [user.id]) == {user.id: "en"}


@pytest.mark.asyncio
async def test_subscription_languages_mixed_batch_filters_and_deduplicates_queries(
    db_session: AsyncSession, user_factory: Any
) -> None:
    stored_user = await user_factory(notification_language="en")
    own_user = await user_factory(notification_language=None)
    fallback_user = await user_factory(notification_language=None)
    silent_user = await user_factory(notification_language=None)
    extra_user = await user_factory(notification_language="ru")

    stored_session = await _add_sign_in(db_session, stored_user.id, "ru")
    own_session = await _add_sign_in(db_session, own_user.id, "en", days_ago=2)
    await _add_sign_in(db_session, own_user.id, "ru", days_ago=0)
    null_lang_session = await _add_sign_in(
        db_session, fallback_user.id, None, days_ago=2
    )
    await _add_sign_in(db_session, fallback_user.id, "ru", days_ago=0)
    await _add_sign_in(db_session, extra_user.id, "en")
    purged_session = uuid.uuid4()

    stored_with_session = await _add_browser(db_session, stored_user.id, stored_session)
    stored_without_session = await _add_browser(db_session, stored_user.id, None)
    own_first = await _add_browser(db_session, own_user.id, own_session)
    own_second = await _add_browser(db_session, own_user.id, own_session)
    null_lang_browser = await _add_browser(
        db_session, fallback_user.id, null_lang_session
    )
    purged_browser = await _add_browser(db_session, fallback_user.id, purged_session)
    missing_session_browser = await _add_browser(db_session, fallback_user.id, None)
    silent_browser = await _add_browser(db_session, silent_user.id, None)
    await db_session.commit()

    recording = _RecordingSession(db_session)
    languages = await subscription_languages(
        cast("Any", recording),
        [
            stored_with_session,
            stored_without_session,
            own_first,
            own_second,
            null_lang_browser,
            purged_browser,
            missing_session_browser,
            silent_browser,
        ],
    )

    assert languages == {
        stored_with_session.id: "en",
        stored_without_session.id: "en",
        own_first.id: "en",
        own_second.id: "en",
        null_lang_browser.id: "ru",
        purged_browser.id: "ru",
        missing_session_browser.id: "ru",
    }
    assert len(recording.statements) == 3

    users_query = recording.statements[0].compile()
    assert "FROM users" in str(users_query)
    assert _in_param(users_query, "id") == [
        stored_user.id,
        own_user.id,
        fallback_user.id,
        silent_user.id,
    ]

    direct_query = recording.statements[1].compile()
    assert "FROM active_sessions" in str(direct_query)
    assert "row_number" not in str(direct_query).lower()
    assert _in_param(direct_query, "id") == [
        own_session,
        null_lang_session,
        purged_session,
    ]
    assert _in_param(direct_query, "accept_language") == ["en", "ru"]

    fallback_query = recording.statements[2].compile()
    assert "FROM active_sessions" in str(fallback_query)
    assert "row_number" in str(fallback_query).lower()
    assert _in_param(fallback_query, "user_id") == [fallback_user.id, silent_user.id]
    assert _in_param(fallback_query, "accept_language") == ["en", "ru"]


@pytest.mark.asyncio
async def test_subscription_languages_only_missing_sessions_avoids_direct_lookup(
    db_session: AsyncSession, user_factory: Any
) -> None:
    user = await user_factory(notification_language=None)
    await _add_sign_in(db_session, user.id, "en")
    browser = await _add_browser(db_session, user.id, None)
    await db_session.commit()

    recording = _RecordingSession(db_session)
    languages = await subscription_languages(cast("Any", recording), [browser])

    assert languages == {browser.id: "en"}
    assert len(recording.statements) == 2
    assert "FROM users" in str(recording.statements[0].compile())
    fallback_sql = str(recording.statements[1].compile())
    assert "FROM active_sessions" in fallback_sql
    assert "row_number" in fallback_sql.lower()


@pytest.mark.asyncio
async def test_subscription_languages_all_direct_hits_avoids_fallback_lookup(
    db_session: AsyncSession, user_factory: Any
) -> None:
    user = await user_factory(notification_language=None)
    own_session = await _add_sign_in(db_session, user.id, "en", days_ago=1)
    await _add_sign_in(db_session, user.id, "ru", days_ago=0)
    browser = await _add_browser(db_session, user.id, own_session)
    await db_session.commit()

    recording = _RecordingSession(db_session)
    languages = await subscription_languages(cast("Any", recording), [browser])

    assert languages == {browser.id: "en"}
    assert len(recording.statements) == 2
    assert "FROM users" in str(recording.statements[0].compile())
    direct_sql = str(recording.statements[1].compile())
    assert "FROM active_sessions" in direct_sql
    assert "row_number" not in direct_sql.lower()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "count",
    [IN_LIST_CHUNK - 1, IN_LIST_CHUNK, IN_LIST_CHUNK + 1],
    ids=["below-chunk", "at-chunk", "above-chunk"],
)
async def test_account_languages_chunks_stored_lookup_at_boundary(count: int) -> None:
    user_ids = [uuid.UUID(int=index + 1) for index in range(count)]
    fake_db = _ChunkingFakeSession(resolve_stored=True)

    languages = await account_languages(cast("Any", fake_db), user_ids)

    expected_sizes = [count] if count <= IN_LIST_CHUNK else [IN_LIST_CHUNK, 1]
    assert fake_db.stored_chunk_sizes == expected_sizes
    assert fake_db.sign_in_chunk_sizes == []
    assert len(languages) == count
    assert languages[user_ids[0]] == "en"
    if count > IN_LIST_CHUNK:
        assert languages[user_ids[IN_LIST_CHUNK]] == "ru"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "count",
    [IN_LIST_CHUNK - 1, IN_LIST_CHUNK, IN_LIST_CHUNK + 1],
    ids=["below-chunk", "at-chunk", "above-chunk"],
)
async def test_account_languages_chunks_sign_in_lookup_at_boundary(count: int) -> None:
    user_ids = [uuid.UUID(int=index + 1) for index in range(count)]
    fake_db = _ChunkingFakeSession(resolve_sign_in=True)

    languages = await account_languages(cast("Any", fake_db), user_ids)

    expected_sizes = [count] if count <= IN_LIST_CHUNK else [IN_LIST_CHUNK, 1]
    assert fake_db.stored_chunk_sizes == expected_sizes
    assert fake_db.sign_in_chunk_sizes == expected_sizes
    assert len(languages) == count
    assert languages[user_ids[0]] == "en"
    if count > IN_LIST_CHUNK:
        assert languages[user_ids[IN_LIST_CHUNK]] == "ru"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "count",
    [IN_LIST_CHUNK - 1, IN_LIST_CHUNK, IN_LIST_CHUNK + 1],
    ids=["below-chunk", "at-chunk", "above-chunk"],
)
async def test_subscription_languages_chunks_session_lookup_at_boundary(
    count: int,
) -> None:
    subscriptions = [
        SimpleNamespace(
            id=uuid.UUID(int=index + 1),
            user_id=uuid.UUID(int=100_000 + index),
            session_id=uuid.UUID(int=200_000 + index),
        )
        for index in range(count)
    ]
    fake_db = _ChunkingFakeSession(resolve_direct_session=True)

    languages = await subscription_languages(
        cast("Any", fake_db), cast("Any", subscriptions)
    )

    expected_sizes = [count] if count <= IN_LIST_CHUNK else [IN_LIST_CHUNK, 1]
    assert fake_db.stored_chunk_sizes == expected_sizes
    assert fake_db.direct_session_chunk_sizes == expected_sizes
    assert fake_db.sign_in_chunk_sizes == []
    assert len(languages) == count
    assert languages[subscriptions[0].id] == "en"
    if count > IN_LIST_CHUNK:
        assert languages[subscriptions[IN_LIST_CHUNK].id] == "ru"
