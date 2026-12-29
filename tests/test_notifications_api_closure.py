from __future__ import annotations

import base64
import uuid
from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException, Response
from sqlalchemy import Column, MetaData, Table, insert
from sqlalchemy.exc import NoSuchTableError, OperationalError, SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.api import notifications as api
from app.core.localization import translate
from app.models import Notification
from tests.conftest import call_injected
from tests.helpers.log_events import captured_log_events
from tests.helpers.schedule_lessons import (
    FIXED_MONDAY_UTC,
    freeze_api_clock,
    lesson_starting_in,
)


def _user(*, group_id: uuid.UUID | None = None) -> SimpleNamespace:
    return SimpleNamespace(id=uuid.uuid4(), group_id=group_id)


def _request() -> SimpleNamespace:
    return SimpleNamespace(headers={})


def _notification(user_id: uuid.UUID, *, read: bool = False) -> SimpleNamespace:
    return SimpleNamespace(
        id=uuid.uuid4(),
        user_id=user_id,
        title="Title",
        body="Body",
        type="system",
        url="/notifications",
        read=read,
        read_at=datetime.now(UTC) if read else None,
    )


def _db_result(value: object = None, *, rowcount: int | None = None) -> MagicMock:
    result = MagicMock()
    result.scalar_one_or_none.return_value = value
    result.scalar_one.return_value = value
    if rowcount is not None:
        result.rowcount = rowcount
    return result


def _row(
    user_id: uuid.UUID, *, identifier: uuid.UUID | None = None
) -> dict[str, object]:
    return {
        "id": identifier or uuid.uuid4(),
        "user_id": user_id,
        "title": "Title",
        "title_en": "English title",
        "body": "Body",
        "body_en": "English body",
        "type": "system",
        "url": "/notifications",
        "created_at": datetime(2026, 1, 1, tzinfo=UTC),
        "read": False,
        "read_at": None,
    }


def test_notification_helpers_cover_edge_inputs() -> None:
    assert api._parse_datetime(1704067200) is not None
    assert api._parse_datetime("1704067200000") is not None
    assert api._parse_datetime("1704067200") is not None
    assert api._parse_datetime("2026-01-01T00:00:00") is not None
    assert api._parse_datetime("not-a-date") is None
    assert api._parse_datetime("   ") is None
    assert api._parse_datetime("1e30") is None
    assert api._parse_datetime(1e30) is None
    assert api._parse_datetime(object()) is None
    assert api._parse_datetime(datetime(2026, 1, 1)) is not None

    assert api._coerce_bool(0) is False
    assert api._coerce_bool(object()) is True
    assert api._coerce_bool("off") is False
    assert api._coerce_bool(" maybe ") is True


def test_localized_field_required_and_fallback_paths() -> None:
    with patch("app.api.notifications.localized_text", return_value=None):
        assert (
            api._localized_notification_field("en", "RU", None, required=True) == "RU"
        )
        assert (
            api._localized_notification_field("en", "  ", "EN", required=True) == "EN"
        )
        assert api._localized_notification_field("en", None, None, required=True) == ""
        assert (
            api._localized_notification_field("en", "RU", None, required=False) == "RU"
        )


def test_serialize_notification_mapping_and_orm_fallback() -> None:
    user_id = uuid.uuid4()
    row = _row(user_id)
    serialized = api._serialize_notification(row, locale="en")
    assert serialized.title == "English title"
    assert serialized.body == "English body"
    assert serialized.read is False

    orm = SimpleNamespace(**row)
    orm.read = "true"
    serialized_orm = api._serialize_notification(orm, locale="ru")
    assert serialized_orm.title == "Title"
    assert serialized_orm.read is True

    invalid = dict(row)
    invalid["id"] = "not-a-uuid"
    with patch.object(api.logger, "warning") as warning:
        fallback = api._serialize_notification(invalid, locale="en")
    assert fallback.id == "not-a-uuid"
    warning.assert_called_once()


@pytest.mark.asyncio
async def test_existing_columns_bind_and_table_paths() -> None:
    db = AsyncMock()
    sync_session = SimpleNamespace(bind=None)

    async def run_sync_no_bind(fn):
        return fn(sync_session)

    db.run_sync = run_sync_no_bind
    assert await api._existing_notification_columns(db) == set()

    sync_session.bind = object()

    async def run_sync_no_table(fn):
        with patch("app.api.notifications.inspect") as inspector:
            inspector.return_value.get_columns.side_effect = NoSuchTableError("missing")
            return fn(sync_session)

    db.run_sync = run_sync_no_table
    assert await api._existing_notification_columns(db) == set()

    async def run_sync_columns(fn):
        with patch("app.api.notifications.inspect") as inspector:
            inspector.return_value.get_columns.return_value = [
                {"name": "id"},
                {"name": "read"},
            ]
            return fn(sync_session)

    db.run_sync = run_sync_columns
    assert await api._existing_notification_columns(db) == {"id", "read"}


@pytest.mark.asyncio
async def test_fetch_rows_primary_success_and_error_paths() -> None:
    db = AsyncMock()
    result = MagicMock()
    result.mappings.return_value.all.return_value = [{"id": 1}]
    db.execute.return_value = result

    rows, columns = await api._fetch_notification_rows(db, uuid.uuid4(), 5, None)
    assert rows == [{"id": 1}]
    assert columns is None

    cursor = (datetime(2026, 1, 1, tzinfo=UTC), str(uuid.uuid4()))
    rows, columns = await api._fetch_notification_rows(db, uuid.uuid4(), 5, cursor)
    assert rows == [{"id": 1}]
    assert columns is None

    db.execute.side_effect = ValueError("bad cast")
    with patch.object(
        api,
        "_fetch_notification_rows_fallback",
        AsyncMock(return_value=([], set())),
    ) as fallback:
        assert await api._fetch_notification_rows(db, uuid.uuid4(), 5, None) == (
            [],
            set(),
        )
        fallback.assert_awaited_once()

    db.execute.side_effect = SQLAlchemyError("syntax error")
    with pytest.raises(SQLAlchemyError):
        await api._fetch_notification_rows(db, uuid.uuid4(), 5, None)

    db.execute.side_effect = SQLAlchemyError("no such column: notification.body_en")
    with patch.object(
        api,
        "_fetch_notification_rows_fallback",
        AsyncMock(return_value=([], {"id", "user_id"})),
    ) as fallback:
        assert await api._fetch_notification_rows(db, uuid.uuid4(), 5, None) == (
            [],
            {"id", "user_id"},
        )
        fallback.assert_awaited_once()


@pytest.mark.asyncio
async def test_fetch_rows_fallback_schema_variants() -> None:
    db = AsyncMock()
    result = MagicMock()
    result.mappings.return_value.all.return_value = [{"id": 1}]
    db.execute.return_value = result
    user_id = uuid.uuid4()
    cursor = (datetime(2026, 1, 1, tzinfo=UTC), str(uuid.uuid4()))

    with patch.object(
        api, "_existing_notification_columns", AsyncMock(return_value=set())
    ):
        assert await api._fetch_notification_rows_fallback(db, user_id, 5, None) == (
            [],
            set(),
        )

    with patch.object(
        api,
        "_existing_notification_columns",
        AsyncMock(return_value={"id", "user_id"}),
    ):
        rows, columns = await api._fetch_notification_rows_fallback(
            db, user_id, 5, None
        )
        assert rows == [{"id": 1}]
        assert columns == {"id", "user_id"}

    with patch.object(
        api,
        "_existing_notification_columns",
        AsyncMock(return_value={"id", "user_id"}),
    ):
        rows, columns = await api._fetch_notification_rows_fallback(
            db, user_id, 5, cursor
        )
    assert rows == [{"id": 1}]
    assert columns == {"id", "user_id"}

    available = {"id", "user_id", "created_at", "read"}
    with patch.object(
        api, "_existing_notification_columns", AsyncMock(return_value=available)
    ):
        rows, columns = await api._fetch_notification_rows_fallback(
            db, user_id, 5, cursor
        )
    assert rows == [{"id": 1}]
    assert columns == available


@pytest.mark.asyncio
async def test_list_notifications_headers_cursor_and_empty_schema() -> None:
    user = _user()
    response = Response()
    db = AsyncMock()
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(
            api, "_fetch_notification_rows", AsyncMock(return_value=([], set()))
        ),
    ):
        result = await call_injected(
            api.list_notifications,
            _request(),
            response,
            user=user,
            cursor=None,
            limit=20,
            provides={"AsyncDatabaseSession": db},
        )
    assert result.items == []
    assert result.unread_count == 0
    assert response.headers["Content-Language"] == "en"
    assert "Accept-Language" in response.headers["Vary"]
    assert response.headers["Cache-Control"] == "no-store, max-age=0"

    bad_cursor = base64.b64encode(b"2026-01-01T00:00:00,not-a-uuid").decode()
    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.list_notifications,
                _request(),
                Response(),
                user=user,
                cursor=bad_cursor,
                provides={"AsyncDatabaseSession": db},
            )
    assert exc.value.status_code == 400

    valid_shape_bad_id = api._encode_cursor(
        datetime(2026, 1, 1, tzinfo=UTC), "not-a-uuid"
    )
    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.list_notifications,
                _request(),
                Response(),
                user=user,
                cursor=valid_shape_bad_id,
                limit=20,
                provides={"AsyncDatabaseSession": db},
            )
    assert exc.value.status_code == 400


@pytest.mark.asyncio
async def test_list_notifications_unread_count_and_next_cursor() -> None:
    user = _user()
    rows = [_row(user.id), _row(user.id)]
    db = AsyncMock()
    db.execute.return_value = _db_result(3)
    cursor_dt = datetime(2026, 1, 1, tzinfo=UTC)
    cursor = api._encode_cursor(cursor_dt, uuid.uuid4())
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(
            api,
            "_fetch_notification_rows",
            AsyncMock(return_value=(rows, {"read", "id", "user_id"})),
        ) as fetch,
    ):
        result = await call_injected(
            api.list_notifications,
            _request(),
            Response(),
            user=user,
            cursor=cursor,
            limit=1,
            provides={"AsyncDatabaseSession": db},
        )
    assert len(result.items) == 1
    assert result.unread_count == 3
    assert result.has_more is True
    assert result.next_cursor is not None
    assert fetch.await_args.args[3] is not None


@pytest.mark.asyncio
async def test_list_notifications_count_fallback_branches() -> None:
    user = _user()
    without_flag = _row(user.id)
    del without_flag["read"]
    rows = [_row(user.id), _row(user.id) | {"read": True}, without_flag]

    db = AsyncMock()
    db.execute.side_effect = SQLAlchemyError("no such column: read")
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(
            api,
            "_fetch_notification_rows",
            AsyncMock(return_value=(rows, {"read", "id"})),
        ),
    ):
        result = await call_injected(
            api.list_notifications,
            _request(),
            Response(),
            user=user,
            cursor=None,
            limit=20,
            provides={"AsyncDatabaseSession": db},
        )
    assert result.unread_count == 2

    db = AsyncMock()
    db.execute.side_effect = SQLAlchemyError("database unavailable")
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(
            api,
            "_fetch_notification_rows",
            AsyncMock(return_value=(rows, {"id", "user_id"})),
        ),
    ):
        result = await call_injected(
            api.list_notifications,
            _request(),
            Response(),
            user=user,
            cursor=None,
            limit=20,
            provides={"AsyncDatabaseSession": db},
        )
    assert result.unread_count == 2

    db = AsyncMock()
    db.execute.side_effect = SQLAlchemyError("database unavailable")
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(
            api,
            "_fetch_notification_rows",
            AsyncMock(return_value=(rows, {"read", "id"})),
        ),
    ):
        with pytest.raises(SQLAlchemyError):
            await call_injected(
                api.list_notifications,
                _request(),
                Response(),
                user=user,
                cursor=None,
                limit=20,
                provides={"AsyncDatabaseSession": db},
            )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("columns", "failure", "message"),
    [
        (
            {"read", "id"},
            "no such column: read (fixture detail)",
            "Falling back to row-based unread count due to schema mismatch",
        ),
        (
            {"id", "user_id"},
            "database unavailable (fixture detail)",
            "Falling back to row-based total count due to SQLAlchemy error",
        ),
    ],
)
async def test_notification_count_fallback_warning_omits_request_data(
    columns: set[str], failure: str, message: str
) -> None:
    user = _user()
    rows = [_row(user.id)]
    db = AsyncMock()
    db.execute.side_effect = SQLAlchemyError(failure)

    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(
            api,
            "_fetch_notification_rows",
            AsyncMock(return_value=(rows, columns)),
        ),
        patch.object(api, "logger") as log,
    ):
        result = await call_injected(
            api.list_notifications,
            _request(),
            Response(),
            user=user,
            cursor=None,
            limit=20,
            provides={"AsyncDatabaseSession": db},
        )

    assert result.unread_count == 1
    log.warning.assert_called_once_with(
        message, extra={"error_type": "SQLAlchemyError"}
    )
    rendered = repr(log.warning.call_args)
    assert failure not in rendered
    assert str(user.id) not in rendered


@pytest.mark.asyncio
async def test_mark_read_single_all_read_and_not_found_paths() -> None:
    user = _user()
    request = _request()

    already = _notification(user.id, read=True)
    db = AsyncMock()
    db.execute.return_value = _db_result(already)
    with patch.object(api, "resolve_locale", return_value="en"):
        assert await call_injected(
            api.mark_read_single,
            already.id,
            request,
            user=user,
            provides={"AsyncDatabaseSession": db},
        ) == {"ok": True}
    db.commit.assert_not_awaited()

    unread = _notification(user.id)
    db = AsyncMock()
    db.execute.return_value = _db_result(unread)
    with patch.object(api, "resolve_locale", return_value="en"):
        assert await call_injected(
            api.mark_read_single,
            unread.id,
            request,
            user=user,
            provides={"AsyncDatabaseSession": db},
        ) == {"ok": True}
    assert unread.read is True
    assert unread.read_at is not None
    db.commit.assert_awaited_once()

    other = _notification(uuid.uuid4())
    db = AsyncMock()
    db.execute.return_value = _db_result(other)
    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.mark_read_single,
                other.id,
                request,
                user=user,
                provides={"AsyncDatabaseSession": db},
            )
    assert exc.value.status_code == 404

    db = AsyncMock()
    db.execute.return_value = _db_result(None)
    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.mark_read_single,
                uuid.uuid4(),
                request,
                user=user,
                provides={"AsyncDatabaseSession": db},
            )
    assert exc.value.status_code == 404


@pytest.mark.asyncio
async def test_mark_all_read_rowcount_and_missing_rowcount() -> None:
    user = _user()
    db = AsyncMock()
    db.execute.return_value = _db_result(rowcount=4)
    assert await call_injected(
        api.mark_all_read, user=user, provides={"AsyncDatabaseSession": db}
    ) == {"ok": True, "updated": 4}
    db.commit.assert_awaited_once()

    db = AsyncMock()
    db.execute.return_value = SimpleNamespace()
    assert await call_injected(
        api.mark_all_read, user=user, provides={"AsyncDatabaseSession": db}
    ) == {"ok": True, "updated": 0}


@pytest.mark.asyncio
async def test_delete_and_clear_notification_paths() -> None:
    user = _user()
    request = _request()
    notification = _notification(user.id)
    db = AsyncMock()
    db.execute.return_value = _db_result(notification)
    with patch.object(api, "resolve_locale", return_value="en"):
        assert await call_injected(
            api.delete_notification,
            notification.id,
            request,
            user=user,
            provides={"AsyncDatabaseSession": db},
        ) == {"ok": True}
    db.delete.assert_awaited_once_with(notification)
    db.commit.assert_awaited_once()

    other = _notification(uuid.uuid4())
    db = AsyncMock()
    db.execute.return_value = _db_result(other)
    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.delete_notification,
                other.id,
                request,
                user=user,
                provides={"AsyncDatabaseSession": db},
            )
    assert exc.value.status_code == 404

    db = AsyncMock()
    db.execute.return_value = _db_result(None)
    with patch.object(api, "resolve_locale", return_value="en"):
        with pytest.raises(HTTPException) as exc:
            await call_injected(
                api.delete_notification,
                uuid.uuid4(),
                request,
                user=user,
                provides={"AsyncDatabaseSession": db},
            )
    assert exc.value.status_code == 404

    db = AsyncMock()
    db.execute.return_value = _db_result(rowcount=2)
    assert await call_injected(
        api.clear_notifications, user=user, provides={"AsyncDatabaseSession": db}
    ) == {
        "ok": True,
        "deleted": 2,
    }

    db = AsyncMock()
    db.execute.return_value = SimpleNamespace()
    assert await call_injected(
        api.clear_notifications, user=user, provides={"AsyncDatabaseSession": db}
    ) == {
        "ok": True,
        "deleted": 0,
    }


@pytest.mark.asyncio
async def test_check_schedule_without_group_delegates_to_list() -> None:
    user = _user()
    response = Response()
    expected = object()
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(
            api, "_collect_notifications", AsyncMock(return_value=expected)
        ) as listed,
    ):
        result = await call_injected(
            api.check_schedule_and_generate,
            _request(),
            response,
            user=user,
            provides={"AsyncDatabaseSession": AsyncMock()},
        )
    assert result is expected
    listed.assert_awaited_once()


@pytest.mark.asyncio
async def test_check_schedule_skips_duplicate_and_creates_new(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    freeze_api_clock(monkeypatch, FIXED_MONDAY_UTC)
    user = _user(group_id=uuid.uuid4())
    response = Response()
    lesson_one = lesson_starting_in(5, now=FIXED_MONDAY_UTC)
    lesson_two = lesson_starting_in(6, now=FIXED_MONDAY_UTC)
    lessons_result = MagicMock()
    lessons_result.scalars.return_value.all.return_value = [lesson_one, lesson_two]
    existing_result = MagicMock()
    existing_result.all.return_value = [("dedupe", "Title")]
    db = AsyncMock()
    db.execute.side_effect = [lessons_result, existing_result]
    expected = object()
    message_one = (
        "Title",
        "Body",
        "tag",
        {"kind": "schedule"},
        {"en": "Title"},
        {"en": "Body"},
        "dedupe",
    )
    message_two = ("", "Body", None, {}, {}, {}, "")
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(
            api,
            "build_schedule_reminder_message",
            side_effect=[message_one, message_two],
        ),
        patch.object(api, "create_notifications_for_users", AsyncMock()) as create,
        patch.object(api, "translate", return_value="Open schedule"),
        patch.object(api, "_collect_notifications", AsyncMock(return_value=expected)),
    ):
        result = await call_injected(
            api.check_schedule_and_generate,
            _request(),
            response,
            user=user,
            lookahead_minutes=15,
            provides={"AsyncDatabaseSession": db},
        )
    assert result is expected
    create.assert_awaited_once()
    assert create.await_args.kwargs["dedupe_key"] == ""


@pytest.mark.asyncio
async def test_check_schedule_uses_scalar_one_legacy_count_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    freeze_api_clock(monkeypatch, FIXED_MONDAY_UTC)
    user = _user(group_id=uuid.uuid4())
    response = Response()
    lesson = lesson_starting_in(5, now=FIXED_MONDAY_UTC)
    lessons_result = MagicMock()
    lessons_result.scalars.return_value.all.return_value = [lesson]
    existing_empty = MagicMock()
    existing_empty.all.return_value = []
    expected = object()
    message = (
        "Title",
        "Body",
        "tag",
        {"kind": "schedule"},
        {"en": "Title"},
        {"en": "Body"},
        "dedupe",
    )
    db = AsyncMock()
    db.execute.side_effect = [lessons_result, existing_empty]

    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(api, "build_schedule_reminder_message", return_value=message),
        patch.object(api, "create_notifications_for_users", AsyncMock()) as create,
        patch.object(api, "translate", return_value="Open schedule"),
        patch.object(api, "_collect_notifications", AsyncMock(return_value=expected)),
    ):
        result = await call_injected(
            api.check_schedule_and_generate,
            _request(),
            response,
            user=user,
            lookahead_minutes=15,
            provides={"AsyncDatabaseSession": db},
        )

    assert result is expected
    create.assert_awaited_once()


@pytest.mark.asyncio
async def test_postgres_missing_column_fallback_recovers_transaction() -> None:
    from contextlib import asynccontextmanager

    from sqlalchemy.dialects import postgresql

    class PostgresLikeSession:
        def __init__(self) -> None:
            self.transaction_failed = False
            self.execute_calls = 0
            self.run_sync_calls = 0
            self.savepoints = 0

        bind = SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))

        @asynccontextmanager
        async def begin_nested(self):
            self.savepoints += 1
            try:
                yield
            except SQLAlchemyError:
                # PostgreSQL clears the failed statement state when its savepoint
                # rolls back, allowing schema inspection and the compatibility query.
                self.transaction_failed = False
                raise

        async def run_sync(self, callback):
            if self.transaction_failed:
                raise SQLAlchemyError("current transaction is aborted")
            self.run_sync_calls += 1
            return callback(SimpleNamespace(bind=object()))

        async def execute(self, statement):
            self.execute_calls += 1
            sql = str(statement.compile(dialect=postgresql.dialect()))
            if self.execute_calls == 1:
                assert "notifications.title_en" in sql
                self.transaction_failed = True
                raise SQLAlchemyError("column notifications.title_en does not exist")
            if self.transaction_failed:
                raise SQLAlchemyError("current transaction is aborted")
            assert "notifications.title_en" not in sql
            result = MagicMock()
            result.mappings.return_value.all.return_value = [
                {"id": 1, "title": "Legacy title", "body": "Legacy body"}
            ]
            return result

    db = PostgresLikeSession()
    available = {
        "id",
        "user_id",
        "title",
        "body",
        "type",
        "url",
        "created_at",
        "read",
        "read_at",
    }
    inspector = SimpleNamespace(
        get_columns=lambda table: [{"name": name} for name in available]
    )

    with patch.object(api, "inspect", return_value=inspector):
        rows, columns = await api._fetch_notification_rows(db, uuid.uuid4(), 5, None)

    assert rows == [{"id": 1, "title": "Legacy title", "body": "Legacy body"}]
    assert columns == available
    assert db.execute_calls == 2
    assert db.run_sync_calls == 1
    assert db.savepoints == 1


@pytest.mark.asyncio
async def test_check_schedule_commits_only_when_reminders_created(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    freeze_api_clock(monkeypatch, FIXED_MONDAY_UTC)
    user = _user(group_id=uuid.uuid4())
    response = Response()
    lesson = lesson_starting_in(5, now=FIXED_MONDAY_UTC)
    lessons_result = MagicMock()
    lessons_result.scalars.return_value.all.return_value = [lesson]
    message = (
        "Title",
        "Body",
        "tag",
        {"kind": "schedule"},
        {"en": "Title"},
        {"en": "Body"},
        "dedupe",
    )

    empty_existing = MagicMock()
    empty_existing.all.return_value = []
    db_created = AsyncMock()
    db_created.execute.side_effect = [lessons_result, empty_existing]
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(api, "build_schedule_reminder_message", return_value=message),
        patch.object(api, "create_notifications_for_users", AsyncMock()),
        patch.object(api, "translate", return_value="Open schedule"),
        patch.object(api, "_collect_notifications", AsyncMock(return_value=object())),
    ):
        await call_injected(
            api.check_schedule_and_generate,
            _request(),
            response,
            user=user,
            lookahead_minutes=15,
            provides={"AsyncDatabaseSession": db_created},
        )
    db_created.commit.assert_awaited_once()

    db_duplicate = AsyncMock()
    lessons_result_dupe = MagicMock()
    lessons_result_dupe.scalars.return_value.all.return_value = [lesson]
    dupe_existing = MagicMock()
    dupe_existing.all.return_value = [("dedupe", "Title")]
    db_duplicate.execute.side_effect = [lessons_result_dupe, dupe_existing]
    with (
        patch.object(api, "resolve_locale", return_value="en"),
        patch.object(api, "build_schedule_reminder_message", return_value=message),
        patch.object(api, "create_notifications_for_users", AsyncMock()) as create,
        patch.object(api, "_collect_notifications", AsyncMock(return_value=object())),
    ):
        await call_injected(
            api.check_schedule_and_generate,
            _request(),
            response,
            user=user,
            lookahead_minutes=15,
            provides={"AsyncDatabaseSession": db_duplicate},
        )
    create.assert_not_awaited()
    db_duplicate.commit.assert_not_awaited()


# --- the notification page against stored rows --------------------------------

_ALL_COLUMNS = (
    "id",
    "user_id",
    "title",
    "title_en",
    "body",
    "body_en",
    "type",
    "url",
    "created_at",
    "read",
    "read_at",
)
_READ_AT = datetime(2026, 3, 5, 12, 30, tzinfo=UTC)


class _BadCastOnce(AsyncSession):
    """A session whose first statement fails the way a bad stored value does."""

    failed = False

    async def execute(self, *args, **kwargs):
        if not self.failed:
            self.failed = True
            raise ValueError("bad stored value")
        return await super().execute(*args, **kwargs)


@pytest.fixture
async def stored():
    """Build a notification table that has exactly the named columns."""
    opened = []

    async def build(rows, *, columns=_ALL_COLUMNS, session_class=AsyncSession):
        model = Notification.__table__
        table = Table(
            model.name,
            MetaData(),
            *(Column(name, model.c[name].type) for name in columns),
        )
        engine = create_async_engine("sqlite+aiosqlite://")
        async with engine.begin() as connection:
            await connection.run_sync(table.metadata.create_all)
            for row in rows:
                values = {name: row[name] for name in columns}
                await connection.execute(insert(table).values(**values))
        session = session_class(engine)
        opened.append((session, engine))
        return session

    yield build

    for session, engine in opened:
        await session.close()
        await engine.dispose()


def _inbox(user_id: uuid.UUID) -> list[dict[str, object]]:
    """Five rows of one user, newest first, and two rows of somebody else.

    The second, third and fourth row share their creation time, so only the
    identifier decides their order.
    """
    days = (9, 7, 7, 7, 2)
    rows = []
    for position, day in enumerate(days):
        read = position in (1, 4)
        rows.append(
            {
                "id": uuid.UUID(int=100 - position),
                "user_id": user_id,
                "title": f"Title {position}",
                "title_en": f"English title {position}",
                "body": f"Body {position}",
                "body_en": f"English body {position}",
                "type": "schedule.reminder",
                "url": f"/schedule/{position}",
                "created_at": datetime(2026, 3, day, 8, 0, tzinfo=UTC),
                "read": read,
                "read_at": _READ_AT if read else None,
            }
        )
    stranger = uuid.uuid4()
    for number, created_day in ((500, 8), (1, 1)):
        rows.append(
            rows[0]
            | {
                "id": uuid.UUID(int=number),
                "user_id": stranger,
                "created_at": datetime(2026, 3, created_day, 8, 0, tzinfo=UTC),
            }
        )
    return rows


async def _page(db, user, *, cursor=None, limit=2, headers=None, response=None):
    return await call_injected(
        api.list_notifications,
        SimpleNamespace(headers=headers or {}),
        response or Response(),
        user=user,
        cursor=cursor,
        limit=limit,
        provides={"AsyncDatabaseSession": db},
    )


async def _walk(db, user, limit=2):
    pages = [await _page(db, user, limit=limit)]
    while pages[-1].next_cursor is not None and len(pages) < 6:
        pages.append(await _page(db, user, cursor=pages[-1].next_cursor, limit=limit))
    return pages


@pytest.mark.parametrize(
    ("missing", "unread"),
    [((), 3), (("title_en",), 3), (("read",), 5), (("read_at",), 3)],
    ids=["current-schema", "no-english-title", "no-read-flag", "no-read-time"],
)
async def test_pages_follow_time_then_identifier(stored, missing, unread) -> None:
    user = _user()
    rows = _inbox(user.id)
    columns = tuple(name for name in _ALL_COLUMNS if name not in missing)
    db = await stored(rows, columns=columns)

    pages = await _walk(db, user)

    assert [[item.id for item in page.items] for page in pages] == [
        [rows[0]["id"], rows[1]["id"]],
        [rows[2]["id"], rows[3]["id"]],
        [rows[4]["id"]],
    ]
    assert [page.has_more for page in pages] == [True, True, False]
    assert pages[-1].next_cursor is None
    assert [page.unread_count for page in pages] == [unread] * 3
    for position, item in enumerate(item for page in pages for item in page.items):
        source = {name: rows[position][name] for name in columns}
        assert item.title == source.get("title_en", source["title"])
        assert item.title_en == source.get("title_en")
        assert item.body == source["body_en"]
        assert item.body_en == source["body_en"]
        assert item.type == "schedule.reminder"
        assert item.url == f"/schedule/{position}"
        assert item.created_at == source["created_at"]
        assert item.read is source.get("read", False)
        assert item.read_at == source.get("read_at")


async def test_a_page_that_holds_every_row_has_no_successor(stored) -> None:
    user = _user()
    db = await stored(_inbox(user.id))

    page = await _page(db, user, limit=5)

    assert len(page.items) == 5
    assert page.has_more is False
    assert page.next_cursor is None


async def test_a_table_without_creation_time_is_paged_by_identifier(stored) -> None:
    user = _user()
    rows = _inbox(user.id)
    columns = tuple(name for name in _ALL_COLUMNS if name != "created_at")
    db = await stored(rows, columns=columns)

    pages = await _walk(db, user)

    assert [item.id for page in pages for item in page.items] == [
        row["id"] for row in rows[:5]
    ]


@pytest.mark.parametrize("missing", ["id", "user_id"])
async def test_a_table_that_cannot_name_the_owner_yields_nothing(
    stored, missing
) -> None:
    user = _user()
    columns = tuple(name for name in _ALL_COLUMNS if name != missing)
    db = await stored(_inbox(user.id), columns=columns)

    page = await _page(db, user)

    assert page.items == []
    assert page.unread_count == 0
    assert page.has_more is False


async def test_an_empty_table_without_read_flag_counts_nothing(stored) -> None:
    user = _user()
    columns = tuple(name for name in _ALL_COLUMNS if name != "read")
    db = await stored([], columns=columns)

    page = await _page(db, user)

    assert page.unread_count == 0


async def test_a_bad_stored_value_is_read_again_with_the_same_window(stored) -> None:
    user = _user()
    rows = _inbox(user.id)
    db = await stored(rows, session_class=_BadCastOnce)
    cursor = api._encode_cursor(rows[1]["created_at"], rows[1]["id"])

    page = await _page(db, user, cursor=cursor, limit=2)

    assert [item.id for item in page.items] == [rows[2]["id"], rows[3]["id"]]
    assert page.has_more is True


async def test_a_statement_text_does_not_make_a_failure_a_missing_column(
    stored,
) -> None:
    class Locked(AsyncSession):
        async def execute(self, *args, **kwargs):
            raise OperationalError(
                "SELECT 'does not exist'", {}, Exception("database is locked")
            )

    user = _user()
    db = await stored(_inbox(user.id), session_class=Locked)

    with pytest.raises(OperationalError):
        await _page(db, user)


@pytest.mark.parametrize(
    ("preference", "header", "locale"),
    [(None, "en", "en"), ("en", "ru", "en"), ("ru", "en", "ru")],
    ids=["header", "preference-over-header", "preference-russian"],
)
async def test_the_page_is_written_in_the_readers_language(
    stored, preference, header, locale
) -> None:
    user = _user()
    user.preferred_locale = preference
    db = await stored(_inbox(user.id))
    response = Response()

    page = await _page(db, user, headers={"Accept-Language": header}, response=response)

    expected = "English title 0" if locale == "en" else "Title 0"
    assert page.items[0].title == expected
    assert response.headers["Content-Language"] == locale
    assert response.headers["Vary"] == "Accept-Language"
    assert response.headers["Cache-Control"] == "no-store, max-age=0"
    assert response.headers["Pragma"] == "no-cache"


@pytest.mark.parametrize(
    "cursor",
    [
        "not-a-cursor",
        api._encode_cursor(datetime(2026, 1, 1, tzinfo=UTC), "not-a-uuid"),
    ],
    ids=["unreadable", "identifier-not-a-uuid"],
)
async def test_a_bad_cursor_is_explained_in_the_readers_language(cursor) -> None:
    with pytest.raises(HTTPException) as failure:
        await _page(
            AsyncMock(), _user(), cursor=cursor, headers={"Accept-Language": "en"}
        )

    assert failure.value.status_code == 400
    assert failure.value.detail == translate(
        "errors.notifications.bad_cursor", locale="en"
    )


# --- single values of a stored row --------------------------------------------


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (
            datetime(2026, 1, 1, 3, tzinfo=timezone(timedelta(hours=3))),
            datetime(2026, 1, 1, tzinfo=UTC),
        ),
        ("2026-01-01T03:00:00+03:00", datetime(2026, 1, 1, tzinfo=UTC)),
        ("2026-01-01T00:00:00Z", datetime(2026, 1, 1, tzinfo=UTC)),
        ("2026-01-01T00:00:00", datetime(2026, 1, 1, tzinfo=UTC)),
        (1_767_225_600, datetime(2026, 1, 1, tzinfo=UTC)),
        ("1767225600.0000000", datetime(2026, 1, 1, tzinfo=UTC)),
        (1_000_000_000_001, datetime(2001, 9, 9, 1, 46, 40, 1000, tzinfo=UTC)),
        ("1000000000001", datetime(2001, 9, 9, 1, 46, 40, 1000, tzinfo=UTC)),
        # Exactly the limit is still seconds, which is past the last year.
        (1_000_000_000_000, None),
        ("1000000000000", None),
    ],
)
def test_stored_times_become_utc(value, expected) -> None:
    parsed = api._parse_datetime(value)

    assert parsed == expected
    if expected is not None:
        assert parsed.utcoffset() == timedelta(0)


def test_a_complete_row_is_published_with_its_metadata() -> None:
    user_id = uuid.uuid4()
    row = _row(user_id) | {
        "id": f" {uuid.UUID(int=7)} ",
        "type": "schedule.reminder",
        "url": "/schedule",
        "read": True,
        "read_at": _READ_AT,
    }

    with captured_log_events(api) as events:
        item = api._serialize_notification(row, "en")

    assert events == []
    assert item.id == uuid.UUID(int=7)
    assert item.created_at == row["created_at"]
    assert item.read is True
    assert item.read_at == _READ_AT
    assert item.title_en == "English title"
    assert item.body_en == "English body"
    assert item.topic == api.infer_notification_topic("schedule.reminder")
    assert item.topic is not None
    assert item.metadata == {
        "notificationId": str(uuid.UUID(int=7)),
        "topic": item.topic,
        "type": "schedule.reminder",
        "url": "/schedule",
        "recipientUserId": str(user_id),
    }


def test_an_object_that_lacks_optional_fields_gets_their_defaults() -> None:
    record = SimpleNamespace(id=uuid.uuid4(), title=None)

    item = api._serialize_notification(record, "en")

    assert item.title == ""
    assert item.body is None
    assert item.read is False
    assert item.read_at is None
    assert item.metadata == {
        "notificationId": str(record.id),
        "topic": item.topic,
        "type": None,
        "url": "/",
    }


@pytest.mark.parametrize("required", [True, False])
def test_a_blank_text_without_a_translation_is_kept(required) -> None:
    value = api._localized_notification_field("ru", "  ", None, required=required)

    assert value == "  "


def test_a_row_that_does_not_validate_is_reported_by_class_only() -> None:
    row = _row(uuid.uuid4()) | {"id": "not-a-uuid"}

    with captured_log_events(api) as events:
        api._serialize_notification(row, "en")

    assert events == [
        {
            "event": "Failed to validate notification payload",
            "error_type": "ValidationError",
            "error_count": 1,
            "log_level": "warning",
        }
    ]


@pytest.mark.asyncio
async def test_check_schedule_localizes_push_action_and_uses_canonical_topic(
    async_client,
    user_factory,
    db_session,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from typing import Any

    from sqlalchemy import select

    from app.auth.security import get_password_hash
    from app.core.config import settings
    from app.core.events import NotificationsRequested
    from app.models import Group, PushSubscription, Schedule
    from app.models.domain_events import StoredEvent
    from app.services import webpush as webpush_module
    from app.services.notifications import delivery as notifications_delivery
    from app.services.webpush import WebPushResult
    from tests.helpers.schedule_lessons import reference_week_fields

    for cached in ("VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "WEBPUSH_SUBJECT"):
        settings.__dict__.pop(cached, None)
    monkeypatch.setattr(settings, "vapid_public_key", "test-public-key")
    monkeypatch.setattr(settings, "vapid_private_key", "test-private-key")
    monkeypatch.setattr(settings, "vapid_subject", "mailto:test@example.com")

    password = f"Schedule-{uuid.uuid4().hex[:12]}!A1"
    hashed = await get_password_hash(password)
    group_id = uuid.uuid4()
    db_session.add(Group(id=group_id, name="Locale Group", course=1, faculty="CS"))
    await db_session.commit()

    user = await user_factory(
        hashed_password=hashed,
        is_active=True,
        group_id=group_id,
        notification_language="ru",
    )
    sub_endpoint = "https://push.example.test/check-schedule-ru"
    db_session.add(
        PushSubscription(
            user_id=user.id,
            endpoint=sub_endpoint,
            p256dh="key-ru",
            auth="auth-ru",
            topics=["schedule.changed"],
        )
    )
    await db_session.commit()

    login_response = await async_client.post(
        "/auth/login",
        data={"username": user.email, "password": password},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert login_response.status_code == 200
    token = login_response.cookies.get("access_token_v2")
    async_client.cookies.delete("access_token_v2")
    csrf_refresh = await async_client.get("/auth/csrf-cookie")
    assert csrf_refresh.status_code == 200
    headers = {
        "Authorization": f"Bearer {token}",
        "X-Query-Budget": "15",
        "Accept-Language": "en",
    }

    recorded_topics: list[Any] = []
    real_create = api.create_notifications_for_users

    async def _spy_create(*args: Any, **kwargs: Any) -> int:
        recorded_topics.append(kwargs.get("topic"))
        return await real_create(*args, **kwargs)

    sent_by_endpoint: dict[str, dict[str, Any]] = {}

    async def _send(sub, payload):
        sent_by_endpoint[sub.endpoint] = payload
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=sub.endpoint,
            user_id=sub.user_id,
            status="sent",
            status_code=201,
        )

    monkeypatch.setattr(api, "create_notifications_for_users", _spy_create)
    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    try:
        freeze_api_clock(monkeypatch, FIXED_MONDAY_UTC)
        with patch.object(settings, "campus_timezone", "Europe/Moscow"):
            fields = reference_week_fields(FIXED_MONDAY_UTC + timedelta(minutes=10))
            db_session.add(
                Schedule(
                    group_id=group_id,
                    subject="Physics",
                    teacher="Dr. Brown",
                    room="202",
                    **fields,
                )
            )
            await db_session.commit()

            response = await async_client.post(
                "/notifications/check-schedule?lookahead_minutes=30&lang=en",
                headers=headers,
            )

        assert response.status_code == 200
        assert response.headers.get("Content-Language") == "en"

        stored = (
            await db_session.execute(
                select(StoredEvent).where(
                    StoredEvent.event_type == NotificationsRequested.EVENT_TYPE
                )
            )
        ).scalar_one()
        outcome = await notifications_delivery.redeliver_notifications(
            db_session,
            notification_ids=stored.payload["notification_ids"],
            payload_data=stored.payload.get("payload_data"),
            actions=stored.payload.get("actions"),
        )
        assert outcome.sent == 1
        sent_payload = sent_by_endpoint[sub_endpoint]
        assert sent_payload["actions"][0]["title"] == "Открыть расписание"
        assert "title_en" not in sent_payload["actions"][0]
        wire, _meta = webpush_module._normalize_payload(sent_payload)
        assert wire["options"]["actions"] == [
            {"action": "open-schedule", "title": "Открыть расписание"}
        ]
        assert wire["data"]["actionUrls"] == {"open-schedule": "/schedule"}
        assert recorded_topics == ["schedule.changed"]
    finally:
        for cached in ("VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "WEBPUSH_SUBJECT"):
            settings.__dict__.pop(cached, None)
