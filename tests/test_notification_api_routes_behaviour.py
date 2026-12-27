from __future__ import annotations

import uuid
from collections.abc import AsyncIterator, Mapping, Sequence
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, Response
from sqlalchemy import Column, Integer, MetaData, Table, insert
from sqlalchemy.exc import OperationalError, SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from starlette.datastructures import Headers
from starlette.requests import Request

from app.api import notifications as notifications_api
from app.models import Notification
from app.utils.pagination import encode_datetime_cursor
from tests.conftest import call_injected
from tests.helpers.log_events import captured_log_events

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


def _make_request(
    *,
    headers: Mapping[str, str] | None = None,
    query_string: str = "",
) -> Request:
    header_pairs = Headers(headers or {}).raw
    scope = {
        "type": "http",
        "method": "GET",
        "path": "/api/v1/notifications",
        "raw_path": b"/api/v1/notifications",
        "query_string": query_string.encode("ascii"),
        "headers": header_pairs,
        "client": ("192.0.2.1", 12345),
        "scheme": "http",
        "server": ("testserver", 80),
    }
    return Request(scope)


def _make_user(
    *,
    preferred_locale: str | None = None,
    user_id: uuid.UUID | None = None,
) -> SimpleNamespace:
    return SimpleNamespace(
        id=user_id or uuid.uuid4(),
        group_id=None,
        preferred_locale=preferred_locale,
    )


def _row(
    user_id: uuid.UUID,
    *,
    identifier: uuid.UUID,
    day: int,
    read: bool = False,
    title: str = "Заголовок",
    title_en: str | None = "English title",
    body: str | None = "Текст",
    body_en: str | None = "English body",
    read_at: object = None,
) -> dict[str, object]:
    return {
        "id": identifier,
        "user_id": user_id,
        "title": title,
        "title_en": title_en,
        "body": body,
        "body_en": body_en,
        "type": "schedule.reminder",
        "url": f"/schedule/{identifier.int}",
        "created_at": datetime(2026, 3, day, 8, 0, tzinfo=UTC),
        "read": read,
        "read_at": read_at,
    }


def _scrambled_rows(user_id: uuid.UUID) -> list[dict[str, object]]:
    """Build rows whose identifier order disagrees with creation time and insertion.

    Rows are inserted out of order: newer rows carry smaller identifiers and
    tied timestamps are inserted in ascending identifier order.
    """
    specs = (
        (20, 7, False, "Заголовок 20", "English title 20", "Текст 20", "English 20"),
        (50, 7, True, "Заголовок 50", "English title 50", "Текст 50", "English 50"),
        (30, 7, False, "Заголовок 30", "English title 30", "Текст 30", "English 30"),
        (90, 2, False, "Заголовок 90", "English title 90", "Текст 90", "English 90"),
        (10, 9, False, "Заголовок 10", "English title 10", "Текст 10", "English 10"),
    )
    rows: list[dict[str, object]] = []
    for number, day, read, title, title_en, body, body_en in specs:
        rows.append(
            _row(
                user_id,
                identifier=uuid.UUID(int=number),
                day=day,
                read=read,
                title=title,
                title_en=title_en,
                body=body,
                body_en=body_en,
                read_at=datetime(2026, 3, day, 9, 0, tzinfo=UTC) if read else None,
            )
        )
    # Include another user's newer row to verify strict ownership scoping.
    rows.append(
        _row(
            uuid.uuid4(),
            identifier=uuid.UUID(int=999),
            day=20,
            read=False,
            title="Чужое уведомление",
            title_en="Other user notification",
            body="Чужой текст",
            body_en="Other body",
        )
    )
    return rows


@asynccontextmanager
async def _open_notifications_db(
    rows: Sequence[Mapping[str, object]],
    *,
    columns: Sequence[str] = _ALL_COLUMNS,
    column_overrides: Mapping[str, object] | None = None,
    session_class: type[AsyncSession] = AsyncSession,
) -> AsyncIterator[AsyncSession]:
    model = Notification.__table__
    overrides = column_overrides or {}
    table = Table(
        model.name,
        MetaData(),
        *(Column(name, overrides.get(name, model.c[name].type)) for name in columns),
    )
    engine = create_async_engine("sqlite+aiosqlite://")
    session: AsyncSession | None = None
    try:
        async with engine.begin() as connection:
            await connection.run_sync(table.metadata.create_all)
            for row in rows:
                await connection.execute(
                    insert(table).values(**{name: row[name] for name in columns})
                )
        session = session_class(engine)
        yield session
    finally:
        if session is not None:
            await session.close()
        await engine.dispose()


def _make_failing_session_class(
    *, fail_on_call: int, error: SQLAlchemyError
) -> type[AsyncSession]:
    class _FailingSession(AsyncSession):
        def __init__(self, *args: object, **kwargs: object) -> None:
            super().__init__(*args, **kwargs)
            self._execute_calls = 0

        async def execute(
            self, statement: object, *args: object, **kwargs: object
        ) -> object:
            self._execute_calls += 1
            if self._execute_calls == fail_on_call:
                raise error
            return await super().execute(statement, *args, **kwargs)

    return _FailingSession


async def _fetch_page(
    db: AsyncSession,
    user: SimpleNamespace,
    *,
    headers: Mapping[str, str] | None = None,
    query_string: str = "",
    cursor: str | None = None,
    limit: int = 20,
    response: Response | None = None,
) -> object:
    return await call_injected(
        notifications_api.list_notifications,
        _make_request(headers=headers, query_string=query_string),
        response if response is not None else Response(),
        user=user,
        cursor=cursor,
        limit=limit,
        provides={"AsyncDatabaseSession": db},
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "missing",
    [(), ("title_en",)],
    ids=["full-schema", "missing-english-title"],
)
async def test_pages_order_and_cursor_when_ids_disagree_with_timestamps(
    missing: tuple[str, ...],
) -> None:
    user = _make_user(preferred_locale=None)
    columns = tuple(name for name in _ALL_COLUMNS if name not in missing)
    rows = _scrambled_rows(user.id)

    async with _open_notifications_db(rows, columns=columns) as db:
        first_response = Response()
        page_one = await _fetch_page(
            db,
            user,
            headers={"Accept-Language": "ru"},
            limit=2,
            response=first_response,
        )
        page_two = await _fetch_page(
            db,
            user,
            headers={"Accept-Language": "ru"},
            cursor=page_one.next_cursor,
            limit=2,
        )
        page_three = await _fetch_page(
            db,
            user,
            headers={"Accept-Language": "ru"},
            cursor=page_two.next_cursor,
            limit=2,
        )

    assert [item.id for item in page_one.items] == [
        uuid.UUID(int=10),
        uuid.UUID(int=50),
    ]
    assert [item.id for item in page_two.items] == [
        uuid.UUID(int=30),
        uuid.UUID(int=20),
    ]
    assert [item.id for item in page_three.items] == [uuid.UUID(int=90)]
    assert [page_one.has_more, page_two.has_more, page_three.has_more] == [
        True,
        True,
        False,
    ]
    assert page_three.next_cursor is None
    assert [
        page_one.unread_count,
        page_two.unread_count,
        page_three.unread_count,
    ] == [4, 4, 4]
    assert [item.title for item in page_one.items] == ["Заголовок 10", "Заголовок 50"]
    assert [item.body for item in page_one.items] == ["Текст 10", "Текст 50"]
    assert [item.body for item in page_two.items] == ["Текст 30", "Текст 20"]
    assert [item.body for item in page_three.items] == ["Текст 90"]
    assert first_response.headers["Content-Language"] == "ru"
    assert first_response.headers["Vary"] == "Accept-Language"
    assert first_response.headers["Cache-Control"] == "no-store, max-age=0"
    assert first_response.headers["Pragma"] == "no-cache"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "missing",
    [(), ("title_en",)],
    ids=["full-schema", "missing-english-title"],
)
async def test_english_request_falls_back_to_primary_body_when_translation_missing(
    missing: tuple[str, ...],
) -> None:
    user = _make_user(preferred_locale="en")
    columns = tuple(name for name in _ALL_COLUMNS if name not in missing)
    rows = [
        _row(
            user.id,
            identifier=uuid.UUID(int=41),
            day=5,
            title="Основной заголовок",
            title_en="English heading",
            body="Primary body text",
            body_en=None,
        )
    ]

    async with _open_notifications_db(rows, columns=columns) as db:
        page = await _fetch_page(db, user, headers={"Accept-Language": "en"})

    assert len(page.items) == 1
    expected_title = (
        "Основной заголовок" if "title_en" in missing else "English heading"
    )
    assert page.items[0].title == expected_title
    assert page.items[0].body == "Primary body text"
    assert page.items[0].body_en is None


@pytest.mark.asyncio
async def test_table_without_created_at_breaks_order_by_descending_id() -> None:
    user = _make_user(preferred_locale="ru")
    columns = tuple(name for name in _ALL_COLUMNS if name != "created_at")
    rows = _scrambled_rows(user.id)

    async with _open_notifications_db(rows, columns=columns) as db:
        page = await _fetch_page(db, user, headers={"Accept-Language": "ru"}, limit=5)

    assert [item.id for item in page.items] == [
        uuid.UUID(int=90),
        uuid.UUID(int=50),
        uuid.UUID(int=30),
        uuid.UUID(int=20),
        uuid.UUID(int=10),
    ]
    assert page.has_more is False
    assert page.next_cursor is None
    assert page.unread_count == 4


@pytest.mark.asyncio
async def test_query_language_overrides_user_preference_and_preserves_vary() -> None:
    user = _make_user(preferred_locale="en")
    rows = _scrambled_rows(user.id)[:1]
    response = Response()
    response.headers["Vary"] = "Origin"

    async with _open_notifications_db(rows) as db:
        page = await _fetch_page(
            db,
            user,
            headers={"Accept-Language": "en"},
            query_string="lang=ru",
            cursor="",
            response=response,
        )

    assert [item.title for item in page.items] == ["Заголовок 20"]
    assert [item.body for item in page.items] == ["Текст 20"]
    assert response.headers["Content-Language"] == "ru"
    assert response.headers["Vary"] == "Accept-Language, Origin"
    assert response.headers["Cache-Control"] == "no-store, max-age=0"
    assert response.headers["Pragma"] == "no-cache"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("accept_language", "expected_detail"),
    [
        ("ru", "Некорректный курсор"),
        ("en", "Invalid cursor"),
    ],
    ids=["russian", "english"],
)
@pytest.mark.parametrize(
    "bad_cursor",
    [
        "not-a-valid-cursor",
        encode_datetime_cursor(datetime(2026, 1, 1, tzinfo=UTC), "not-a-uuid"),
    ],
    ids=["malformed", "non-uuid-id"],
)
async def test_invalid_cursor_uses_request_language(
    accept_language: str,
    expected_detail: str,
    bad_cursor: str,
) -> None:
    user = _make_user(preferred_locale=None)
    async with _open_notifications_db([]) as db:
        with pytest.raises(HTTPException) as exc_info:
            await _fetch_page(
                db,
                user,
                headers={"Accept-Language": accept_language},
                cursor=bad_cursor,
            )

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == expected_detail


@pytest.mark.asyncio
async def test_legacy_table_with_numeric_timestamps_reads_and_parses_dates() -> None:
    user = _make_user(preferred_locale="en")
    columns = tuple(name for name in _ALL_COLUMNS if name != "title_en")
    first_id = uuid.UUID(int=201)
    second_id = uuid.UUID(int=202)
    rows = [
        {
            "id": second_id,
            "user_id": user.id,
            "title": "Older title",
            "body": "Older body",
            "body_en": "Older English body",
            "type": "system",
            "url": "/older",
            "created_at": 1_767_225_600,
            "read": False,
            "read_at": None,
        },
        {
            "id": first_id,
            "user_id": user.id,
            "title": "Newer title",
            "body": "Newer body",
            "body_en": "Newer English body",
            "type": "system",
            "url": "/newer",
            "created_at": 1_767_312_000,
            "read": True,
            "read_at": 1_767_225_600,
        },
    ]
    overrides = {"created_at": Integer, "read_at": Integer}

    async with _open_notifications_db(
        rows, columns=columns, column_overrides=overrides
    ) as db:
        page = await _fetch_page(db, user, headers={"Accept-Language": "en"})

    assert [item.id for item in page.items] == [first_id, second_id]
    assert page.items[0].created_at == datetime(2026, 1, 2, tzinfo=UTC)
    assert page.items[0].read is True
    assert page.items[0].read_at == datetime(2026, 1, 1, tzinfo=UTC)
    assert page.items[1].created_at == datetime(2026, 1, 1, tzinfo=UTC)
    assert page.items[1].read is False
    assert page.items[1].read_at is None
    assert page.unread_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("missing", "fail_on_call", "error_text", "expected_event"),
    [
        (
            (),
            2,
            "no such column: read",
            "Falling back to row-based unread count due to schema mismatch",
        ),
        (
            ("title_en",),
            3,
            "no such column: read",
            "Falling back to row-based unread count due to schema mismatch",
        ),
        (
            ("read",),
            3,
            "connection reset",
            "Falling back to row-based total count due to SQLAlchemy error",
        ),
    ],
    ids=[
        "primary-fetch-unread-fallback",
        "legacy-fetch-unread-fallback",
        "missing-read-total-fallback",
    ],
)
async def test_count_fallback_uses_lookahead_window_and_logs_class_only(
    missing: tuple[str, ...],
    fail_on_call: int,
    error_text: str,
    expected_event: str,
) -> None:
    user = _make_user(preferred_locale="en")
    columns = tuple(name for name in _ALL_COLUMNS if name not in missing)
    rows = [
        _row(user.id, identifier=uuid.UUID(int=300 + idx), day=idx + 1, read=False)
        for idx in range(5)
    ]
    error = OperationalError("SELECT private_detail", {}, Exception(error_text))
    session_class = _make_failing_session_class(fail_on_call=fail_on_call, error=error)

    async with _open_notifications_db(
        rows, columns=columns, session_class=session_class
    ) as db:
        with captured_log_events(notifications_api) as events:
            page = await _fetch_page(
                db, user, headers={"Accept-Language": "en"}, limit=2
            )

    assert len(page.items) == 2
    assert page.has_more is True
    assert page.next_cursor is not None
    # The query fetches limit + 1 rows (3), bounding the row-based fallback count.
    assert page.unread_count == 3
    assert events == [
        {
            "event": expected_event,
            "extra": {"error_type": "OperationalError"},
            "log_level": "warning",
        }
    ]
    rendered = repr(events)
    assert "private_detail" not in rendered
    assert error_text not in rendered
    assert str(user.id) not in rendered


@pytest.mark.asyncio
async def test_missing_column_detection_checks_orig_attribute() -> None:
    class _MaskedMissingColumnError(SQLAlchemyError):
        def __init__(self, orig_message: str) -> None:
            super().__init__("database query failed")
            self.orig = Exception(orig_message)

        def __str__(self) -> str:
            return "database query failed"

    user = _make_user(preferred_locale="ru")
    row = _row(
        user.id,
        identifier=uuid.UUID(int=501),
        day=4,
        title="Старое уведомление",
        body="Старый текст",
    )
    legacy_columns = tuple(name for name in _ALL_COLUMNS if name != "title_en")
    primary_session = _make_failing_session_class(
        fail_on_call=1,
        error=_MaskedMissingColumnError("no such column: title_en"),
    )
    async with _open_notifications_db(
        [row], columns=legacy_columns, session_class=primary_session
    ) as db:
        recovered = await _fetch_page(db, user, headers={"Accept-Language": "ru"})

    assert [item.id for item in recovered.items] == [uuid.UUID(int=501)]
    assert recovered.items[0].title == "Старое уведомление"
    assert recovered.items[0].body == "Старый текст"

    count_session = _make_failing_session_class(
        fail_on_call=2,
        error=_MaskedMissingColumnError("unknown column: read"),
    )
    async with _open_notifications_db([row], session_class=count_session) as db:
        with captured_log_events(notifications_api) as events:
            counted = await _fetch_page(db, user, headers={"Accept-Language": "ru"})

    assert counted.unread_count == 1
    assert events == [
        {
            "event": "Falling back to row-based unread count due to schema mismatch",
            "extra": {"error_type": "_MaskedMissingColumnError"},
            "log_level": "warning",
        }
    ]

    non_schema_session = _make_failing_session_class(
        fail_on_call=1,
        error=OperationalError(
            "SELECT 'does not exist'", {}, Exception("database is locked")
        ),
    )
    async with _open_notifications_db([row], session_class=non_schema_session) as db:
        with pytest.raises(OperationalError):
            await _fetch_page(db, user, headers={"Accept-Language": "ru"})
