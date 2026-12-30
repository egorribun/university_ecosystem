"""Abandoned ``tmp/event_images`` uploads are reaped; referenced ones never are."""

from __future__ import annotations

import re
import tracemalloc
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
import sqlalchemy as sa
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.core.config import settings
from app.core.tenant import get_bypass_rls, get_current_tenant
from app.models import Event, News
from app.services import event_image_cleanup
from app.services.event_image_cleanup import (
    EVENT_IMAGE_PREFIX,
    cleanup_orphan_event_images,
    find_unreferenced_event_images,
    is_referenced,
)
from app.services.storage import StoredObject
from tests.fixtures.database.database import create_sqlite_schema
from tests.helpers.log_events import captured_log_events

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncScalarResult

NOW = datetime(2030, 1, 10, 12, 0, tzinfo=UTC)
OLD = NOW - timedelta(hours=30)


def _key(extension: str = "jpg") -> str:
    return f"{EVENT_IMAGE_PREFIX}event_{uuid.uuid4()}_{uuid.uuid4().hex}.{extension}"


class _Backend:
    def __init__(self, objects: list[StoredObject]) -> None:
        self.objects = objects
        self.deleted: list[str] = []
        self.listed: list[tuple[str, int]] = []

    async def list_objects(
        self, prefix: str, *, limit: int, start_after: str | None = None
    ) -> list[StoredObject]:
        self.listed.append((prefix, limit))
        if limit <= 0:
            return []
        items = self.objects
        if start_after is not None:
            items = [obj for obj in items if obj.key > start_after]
        return items[:limit]

    async def delete_file(self, file_url: str) -> None:
        self.deleted.append(file_url)


def _event(image_url: str | None) -> Event:
    return Event(
        title="Open day",
        starts_at=NOW + timedelta(days=3),
        ends_at=NOW + timedelta(days=3, hours=1),
        image_url=image_url,
    )


class _NoValues:
    """A search of the references that finds nothing."""

    def __aiter__(self) -> _NoValues:
        return self

    async def __anext__(self) -> str:
        raise StopAsyncIteration

    async def close(self) -> None:
        pass


def _visible_session(search: AsyncMock) -> MagicMock:
    """A SQLite-like session double in which one event is visible."""
    session = MagicMock()
    session.stream_scalars = search
    session.get_bind.return_value.dialect.name = "sqlite"
    # The one visible event.
    session.scalar = AsyncMock(return_value=uuid.uuid4())
    return session


@pytest.mark.asyncio
async def test_only_old_unreferenced_event_images_are_deleted(db_session) -> None:
    orphan, attached, attached_by_url, recent = (
        _key(),
        _key("png"),
        _key("webp"),
        _key(),
    )
    foreign = f"{EVENT_IMAGE_PREFIX}notes.txt"
    unowned = f"{EVENT_IMAGE_PREFIX}event_{uuid.uuid4().hex}.jpg"
    backend = _Backend(
        [
            StoredObject(orphan, OLD),
            StoredObject(attached, OLD),
            StoredObject(attached_by_url, OLD),
            StoredObject(recent, NOW - timedelta(hours=1)),
            StoredObject(foreign, OLD),
            StoredObject(unowned, OLD),
        ]
    )
    db_session.add_all(
        [
            _event(f"/api/v1/img/{attached}"),
            _event(f"https://CDN.example.test/{attached_by_url.upper()}?v=2"),
            _event(None),
        ]
    )
    await db_session.commit()

    deleted = await cleanup_orphan_event_images(
        db=db_session, backend=backend, now=NOW, retention=timedelta(hours=24)
    )

    assert deleted == 1
    assert backend.deleted == [orphan]
    assert backend.listed == [(EVENT_IMAGE_PREFIX, 5000)]


@pytest.mark.asyncio
async def test_an_image_attached_while_the_job_deletes_is_kept(
    db_session, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(event_image_cleanup, "_DELETE_BATCH", 1)
    first, attached_meanwhile = _key(), _key()
    db_session.add(_event(None))
    await db_session.commit()

    class _Attaching(_Backend):
        async def delete_file(self, file_url: str) -> None:
            await super().delete_file(file_url)
            db_session.add(_event(f"/api/v1/img/{attached_meanwhile}"))
            await db_session.commit()

    backend = _Attaching(
        [StoredObject(first, OLD), StoredObject(attached_meanwhile, OLD)]
    )

    deleted = await cleanup_orphan_event_images(
        db=db_session, backend=backend, now=NOW, retention=timedelta(hours=24)
    )

    assert deleted == 1
    assert backend.deleted == [first]


@pytest.mark.asyncio
async def test_uploads_are_searched_again_in_batches(
    db_session, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(event_image_cleanup, "_DELETE_BATCH", 2)
    searched: list[int] = []
    search = event_image_cleanup._without_references

    async def counting(db: AsyncSession, candidates: list[StoredObject]):
        searched.append(len(candidates))
        return await search(db, candidates)

    monkeypatch.setattr(event_image_cleanup, "_without_references", counting)
    db_session.add(_event(None))
    await db_session.commit()
    backend = _Backend([StoredObject(_key(), OLD) for _ in range(5)])

    deleted = await cleanup_orphan_event_images(
        db=db_session, backend=backend, now=NOW, retention=timedelta(hours=24)
    )

    assert deleted == 5
    # All candidates once, then every batch right before it is deleted.
    assert searched == [5, 2, 2, 1]


@pytest.mark.asyncio
async def test_no_batch_is_started_once_the_time_of_the_task_runs_short(
    db_session, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(event_image_cleanup, "_DELETE_BATCH", 2)
    clock = [100.0]
    monkeypatch.setattr(event_image_cleanup, "monotonic", lambda: clock[0])

    class _Slow(_Backend):
        async def delete_file(self, file_url: str) -> None:
            await super().delete_file(file_url)
            clock[0] += 7.5

    db_session.add(_event(None))
    await db_session.commit()
    keys = [_key() for _ in range(7)]
    backend = _Slow([StoredObject(key, OLD) for key in keys])

    with captured_log_events(event_image_cleanup) as events:
        deleted = await cleanup_orphan_event_images(
            db=db_session, backend=backend, now=NOW, retention=timedelta(hours=24)
        )

    # The first batch ends at 15 s exactly, so the second still starts.
    assert deleted == 4
    assert backend.deleted == keys[:4]
    assert [
        (e["event"], e["log_level"], e.get("count", e.get("remaining"))) for e in events
    ] == [
        ("event_image_orphans_removed", "info", 2),
        ("event_image_orphans_removed", "info", 2),
        ("event_image_cleanup_out_of_time", "warning", 3),
    ]


@pytest.mark.asyncio
async def test_hidden_events_still_count_as_references(db_session) -> None:
    key = _key()
    hidden = _event(f"/api/v1/img/{key}")
    hidden.is_active = False
    db_session.add(hidden)
    await db_session.commit()
    backend = _Backend([StoredObject(key, OLD)])

    deleted = await cleanup_orphan_event_images(
        db=db_session, backend=backend, now=NOW, retention=timedelta(hours=24)
    )

    assert deleted == 0
    assert backend.deleted == []


@pytest.mark.asyncio
async def test_nothing_is_queried_without_an_old_canonical_candidate() -> None:
    db = MagicMock()
    db.stream_scalars = AsyncMock()
    backend = _Backend(
        [StoredObject(_key(), NOW - timedelta(hours=2)), StoredObject("x/y.jpg", OLD)]
    )

    deleted = await cleanup_orphan_event_images(
        db=db, backend=backend, now=NOW, retention=timedelta(hours=24)
    )

    assert deleted == 0
    db.stream_scalars.assert_not_awaited()


@pytest.mark.asyncio
async def test_default_retention_comes_from_settings(
    db_session, monkeypatch: pytest.MonkeyPatch
) -> None:
    key = _key()
    backend = _Backend([StoredObject(key, NOW - timedelta(hours=5))])
    monkeypatch.setattr(settings, "event_image_orphan_retention_hours", 4)
    db_session.add(_event(None))
    await db_session.commit()

    deleted = await cleanup_orphan_event_images(
        db=db_session, backend=backend, now=NOW.replace(tzinfo=None)
    )

    assert deleted == 1
    assert backend.deleted == [key]


@pytest.mark.asyncio
async def test_current_time_and_configured_backend_are_the_defaults(
    db_session, monkeypatch: pytest.MonkeyPatch
) -> None:
    key = _key()
    backend = _Backend([StoredObject(key, datetime.now(UTC) - timedelta(days=3))])
    monkeypatch.setattr(event_image_cleanup, "_get_storage_backend", lambda: backend)
    db_session.add(_event(None))
    await db_session.commit()

    deleted = await cleanup_orphan_event_images(db=db_session)

    assert deleted == 1
    assert backend.deleted == [key]


@pytest.mark.asyncio
@pytest.mark.parametrize("tenant", [uuid.uuid4(), None])
async def test_owned_session_binds_the_tenant_or_bypass_for_the_scan(
    tenant: uuid.UUID | None, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: list[tuple[str, bool]] = []
    session = _visible_session(
        AsyncMock(
            side_effect=lambda *_a, **_k: seen.append(
                (get_current_tenant(), get_bypass_rls())
            )
            or _NoValues()
        )
    )
    backend = _Backend([StoredObject(_key(), OLD)])
    monkeypatch.setattr(settings, "mvp_tenant_id", tenant)

    with patch.object(event_image_cleanup, "async_session") as factory:
        factory.return_value.__aenter__.return_value = session
        deleted = await cleanup_orphan_event_images(
            backend=backend, now=NOW, retention=timedelta(hours=24)
        )

    assert deleted == 1
    expected = (str(tenant), False) if tenant is not None else ("", True)
    # The first search and the one before the batch is deleted.
    assert seen == [expected, expected]
    assert (get_current_tenant(), get_bypass_rls()) == ("", False)


@pytest.mark.asyncio
async def test_existing_tenant_context_is_left_untouched(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.tenant import set_current_tenant, tenant_id_ctx

    tenant = uuid.uuid4()
    token = set_current_tenant(tenant)
    try:
        session = _visible_session(AsyncMock(return_value=_NoValues()))
        with patch.object(event_image_cleanup, "async_session") as factory:
            factory.return_value.__aenter__.return_value = session
            await cleanup_orphan_event_images(
                backend=_Backend([StoredObject(_key(), OLD)]), now=NOW
            )
        assert get_current_tenant() == str(tenant)
    finally:
        tenant_id_ctx.reset(token)


@pytest.mark.asyncio
@pytest.mark.parametrize("enabled", [True, False])
async def test_scheduled_task_honours_the_enable_switch(
    enabled: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.tasks import cleanups

    draft_cleanup = AsyncMock(return_value=0)
    cleanup = AsyncMock(return_value=0)
    monkeypatch.setattr(cleanups, "cleanup_abandoned_event_drafts", draft_cleanup)
    monkeypatch.setattr(cleanups, "cleanup_orphan_event_images", cleanup)
    monkeypatch.setattr(settings, "event_image_cleanup_enabled", enabled)

    await cleanups.cleanup_event_images_task()

    assert draft_cleanup.await_count == int(enabled)
    assert cleanup.await_count == int(enabled)


def _errors_counted() -> float:
    return event_image_cleanup._METRICS.errors_total._value.get()


async def _refused_run(db: object) -> tuple[list[str], list[dict[str, object]]]:
    backend = _Backend([StoredObject(_key(), OLD), StoredObject(_key(), OLD)])
    before = _errors_counted()
    with captured_log_events(event_image_cleanup) as events:
        deleted = await cleanup_orphan_event_images(
            db=db, backend=backend, now=NOW, retention=timedelta(hours=24)
        )
    assert deleted == 0
    assert _errors_counted() == before + 1
    return backend.deleted, events


@pytest.mark.asyncio
async def test_nothing_is_deleted_while_no_event_is_visible(db_session) -> None:
    deleted, events = await _refused_run(db_session)

    assert deleted == []
    assert [
        (e["event"], e["log_level"], e["reason"], e["candidates"]) for e in events
    ] == [("event_image_cleanup_refused", "warning", "no_visible_events", 2)]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("dialect", "row_security", "reason"),
    (
        ("postgresql", True, "row_security_active"),
        ("postgresql", None, "row_security_active"),
        ("mysql", False, "unsupported_dialect"),
    ),
)
async def test_nothing_is_deleted_without_proof_of_complete_visibility(
    dialect: str, row_security: bool | None, reason: str
) -> None:
    session = _visible_session(AsyncMock(return_value=_NoValues()))
    session.get_bind.return_value.dialect.name = dialect
    session.scalar = AsyncMock(return_value=row_security)

    deleted, events = await _refused_run(session)

    assert deleted == []
    assert [e["reason"] for e in events] == [reason]
    # One read of what is visible, to stay quiet while every upload is in use.
    session.stream_scalars.assert_awaited_once()


@pytest.mark.asyncio
async def test_an_unfiltered_postgresql_session_still_reclaims() -> None:
    session = _visible_session(AsyncMock(return_value=_NoValues()))
    session.get_bind.return_value.dialect.name = "postgresql"
    session.scalar = AsyncMock(side_effect=[False, uuid.uuid4(), None])
    key = _key()
    backend = _Backend([StoredObject(key, OLD)])

    deleted = await cleanup_orphan_event_images(
        db=session, backend=backend, now=NOW, retention=timedelta(hours=24)
    )

    assert deleted == 1
    assert backend.deleted == [key]


# Every column the cleanup reads before it calls an upload unused. A new text or
# JSON column of a model appears here (it is searched without any change to the
# product code) or, if it can never hold an address, in the service's short list
# of columns that are not searched.
SEARCHED = frozenset(
    """
    active_sessions.accept_language active_sessions.jti
    active_sessions.signing_key active_sessions.user_agent
    attachments.file_type attachments.filename attachments.url
    audit_chain_heads.aggregate_id audit_chain_heads.aggregate_type
    audit_chain_heads.last_hash audit_chain_heads.signature
    chats.demo_seed_key chats.dm_key chats.name
    data_access_logs.resource_id data_access_logs.signature
    data_access_logs.user_agent
    dead_letter_jobs.error_message dead_letter_jobs.job_type
    dead_letter_jobs.payload
    email_change_tokens.new_email email_change_tokens.token_hash
    event_attendance.qr_hmac event_attendance.qr_secret
    event_files.description event_files.file_url
    events.about events.about_en events.description events.description_en
    events.event_type events.event_type_en events.image_url events.location
    events.location_en events.speaker events.title events.title_en
    failed_login_attempts.email
    failed_outbox_events.aggregate_id failed_outbox_events.aggregate_type
    failed_outbox_events.error_message failed_outbox_events.event_type
    failed_outbox_events.payload failed_outbox_events.resolution_note
    grades.subject
    groups.demo_seed_key groups.faculty groups.name
    invite_codes.code invite_codes.role
    known_login_devices.token_hash
    messages.content messages.forwarded_from_name
    mfa_challenges.payload mfa_challenges.session_identifier
    mfa_email_deliveries.message_id
    mfa_totp_enrollments.label
    news.content news.content_en news.image_url news.title news.title_en
    news_comments.content
    news_media_assets.storage_url
    notification_deliveries.channel notification_deliveries.detail
    notification_deliveries.status
    notifications.body notifications.body_en notifications.dedupe_key
    notifications.title notifications.title_en notifications.type
    notifications.url
    password_reset_tokens.token_hash
    push_subscriptions.auth push_subscriptions.endpoint
    push_subscriptions.p256dh push_subscriptions.topics
    push_subscriptions.user_agent
    quarantine_reservations.object_key
    quarantine_storage_scopes.inventory_cursor
    recovery_codes.code_hash
    schedule.lesson_type schedule.parity schedule.room schedule.subject
    schedule.teacher schedule.weekday
    stored_events.aggregate_id stored_events.event_type
    stored_events.last_error stored_events.metadata stored_events.payload
    stored_events.subject
    stories.cover_url stories.cta_url stories.short_text stories.short_text_en
    stories.title stories.title_en
    tenants.domain tenants.name
    trusted_devices.token_hash trusted_devices.user_agent
    user_education_paths.education_level user_education_paths.institute
    user_education_paths.program user_education_paths.track
    user_profiles.about user_profiles.achievements user_profiles.avatar_url
    user_profiles.department user_profiles.full_name
    user_profiles.position user_profiles.status user_profiles.telegram
    user_push_topics.topics
    users.demo_seed_key users.email users.hashed_password
    users.notification_language users.pending_email
    """.split()
)


def _filler(column: sa.Column, number: int) -> object:
    kind = column.type
    if isinstance(kind, sa.types.TypeDecorator):
        kind = kind.impl_instance
    if isinstance(kind, sa.Enum):
        return kind.enums[0]
    for base, value in (
        (sa.Uuid, uuid.uuid4()),
        (sa.JSON, {}),
        (sa.Boolean, False),
        (sa.DateTime, NOW),
        (sa.Date, NOW.date()),
        (sa.Time, NOW.time()),
        (sa.LargeBinary, b"0"),
        (sa.Integer, number),
        (sa.Numeric, number),
    ):
        if isinstance(kind, base):
            return value
    return uuid.uuid4().hex


def _row_holding(
    table: sa.Table, name: str, address: str, number: int
) -> dict[str, object]:
    """A minimal row of ``table`` whose column ``name`` mentions ``address``."""
    row = {
        column.key: _filler(column, number)
        for column in table.columns
        if column.primary_key
        or not (
            column.nullable
            or column.default is not None
            or column.server_default is not None
        )
    }
    column = table.columns[name]
    row[column.key] = (
        {"seen": [address]} if isinstance(column.type, sa.JSON) else address
    )
    return row


@pytest.mark.asyncio
async def test_an_address_in_any_searched_column_keeps_the_image() -> None:
    engine = create_async_engine("sqlite+aiosqlite://", poolclass=sa.pool.StaticPool)
    keys: dict[str, str] = {}
    try:
        await create_sqlite_schema(engine)
        async with engine.connect() as connection:
            # Only the named column matters here, and PostgreSQL compares LIKE
            # with case, which SQLite does only when told to.
            for pragma in (
                "foreign_keys=OFF",
                "ignore_check_constraints=ON",
                "case_sensitive_like=ON",
            ):
                await connection.exec_driver_sql(f"PRAGMA {pragma}")
            for number, target in enumerate(sorted(SEARCHED), start=1):
                table_name, name = target.split(".")
                table = Event.metadata.tables[table_name]
                keys[target] = _key()
                address = f"HTTPS://CDN.INVALID/{keys[target].upper()}"
                await connection.execute(
                    table.insert().values(**_row_holding(table, name, address, number))
                )
            await connection.commit()
            async with AsyncSession(bind=connection) as db:
                backend = _Backend([StoredObject(key, OLD) for key in keys.values()])
                orphans = {
                    stored.key
                    for stored in await find_unreferenced_event_images(
                        db, backend, cutoff=NOW, limit=1000
                    )
                }
                forgotten = {
                    target
                    for target, key in keys.items()
                    if key in orphans or not await is_referenced(db, key)
                }
    finally:
        await engine.dispose()

    assert forgotten == set()


@pytest.mark.asyncio
@pytest.mark.parametrize("suffix", (".bak", "x", ".part"))
async def test_an_object_that_is_not_exactly_an_upload_name_is_left_alone(
    suffix: str, db_session
) -> None:
    db_session.add(_event(None))
    await db_session.commit()
    backend = _Backend([StoredObject(_key() + suffix, OLD)])

    deleted = await cleanup_orphan_event_images(
        db=db_session, backend=backend, now=NOW, retention=timedelta(hours=24)
    )

    assert deleted == 0
    assert backend.deleted == []


@pytest.mark.asyncio
async def test_a_refused_run_is_quiet_while_every_upload_is_in_use(db_session) -> None:
    key = _key()
    # No event is visible, so nothing may be deleted, but the news still names it.
    db_session.add(News(title="News", content=f"/static/{key}"))
    await db_session.commit()
    backend = _Backend([StoredObject(key, OLD)])
    before = _errors_counted()

    with captured_log_events(event_image_cleanup) as events:
        deleted = await cleanup_orphan_event_images(
            db=db_session, backend=backend, now=NOW, retention=timedelta(hours=24)
        )

    assert (deleted, backend.deleted, events) == (0, [], [])
    assert _errors_counted() == before


@pytest.mark.asyncio
async def test_a_refused_run_reports_only_the_uploads_nothing_mentions(
    db_session,
) -> None:
    used, unused = _key(), _key()
    db_session.add(News(title="News", content=f"/static/{used}"))
    await db_session.commit()
    backend = _Backend([StoredObject(used, OLD), StoredObject(unused, OLD)])
    before = _errors_counted()

    with captured_log_events(event_image_cleanup) as events:
        await cleanup_orphan_event_images(
            db=db_session, backend=backend, now=NOW, retention=timedelta(hours=24)
        )

    assert [(e["event"], e["candidates"]) for e in events] == [
        ("event_image_cleanup_refused", 1)
    ]
    assert _errors_counted() == before + 1
    assert backend.deleted == []


# Text columns that PostgreSQL keeps although no model maps them any more: the
# search covers them until a revision drops them.
RETAINED_SEARCHED = frozenset(
    {
        "failed_login_attempts.user_agent",
        "login_history.city",
        "login_history.user_agent",
    }
)


def _names(found: tuple) -> set[str]:
    return {
        f"{table.name}.{column.name}" for table, columns in found for column in columns
    }


def test_the_searched_columns_are_exactly_the_listed_ones() -> None:
    assert _names(event_image_cleanup.reference_tables(Event.metadata)) == SEARCHED


def test_a_new_column_is_searched_before_anyone_names_it() -> None:
    metadata = sa.MetaData()
    sa.Table(
        "posters",
        metadata,
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("artwork", sa.String),
        sa.Column("caption", sa.Text),
        sa.Column("layout", sa.JSON),
        sa.Column("just_long_enough", sa.String(79)),
        sa.Column("too_short_for_a_name", sa.String(78)),
        sa.Column("kind", sa.Enum("a", "b", name="poster_kind")),
    )

    assert _names(event_image_cleanup.reference_tables(metadata)) == {
        "posters.artwork",
        "posters.caption",
        "posters.layout",
        "posters.just_long_enough",
    }


def test_postgresql_tables_without_a_model_are_searched_too(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The retired queue table and the removed login history have no model;
    # PostgreSQL still keeps and searches them.
    postgresql_names = (
        SEARCHED | RETAINED_SEARCHED | {"notification_queue_jobs.last_error"}
    )
    assert _names(event_image_cleanup._reference_tables("sqlite")) == SEARCHED
    assert (
        _names(event_image_cleanup._reference_tables("postgresql")) == postgresql_names
    )

    def _with_retained_table(
        metadata: sa.MetaData, *, dialect_name: str
    ) -> sa.MetaData:
        assert dialect_name == "postgresql"
        combined = sa.MetaData()
        for table in metadata.tables.values():
            table.to_metadata(combined)
        sa.Table(
            "retired_notes",
            combined,
            sa.Column("id", sa.Integer, primary_key=True),
            sa.Column("body", sa.Text),
            sa.Column("meta", sa.JSON),
        )
        return combined

    monkeypatch.setattr(
        event_image_cleanup, "build_migration_metadata", _with_retained_table
    )
    event_image_cleanup._reference_tables.cache_clear()
    try:
        retained = (
            _names(event_image_cleanup._reference_tables("postgresql"))
            - postgresql_names
        )
        assert retained == {"retired_notes.body", "retired_notes.meta"}
        assert _names(event_image_cleanup._reference_tables("sqlite")) == SEARCHED
    finally:
        event_image_cleanup._reference_tables.cache_clear()


def _regexp_matches(text: str, pattern: str, flags: str) -> str:
    """PostgreSQL's function as far as a scalar can: all matches only with "g".

    What it returns, like an array, is of no use until ``unnest`` has opened it.
    """
    found = re.findall(pattern, text)
    return " ".join(found if flags == "g" else found[:1])[::-1]


def _unnest(array: str) -> str:
    return array[::-1]


class _RecordedScalars:
    """Async scalar result wrapper that records yielded values and forwards close."""

    def __init__(self, found: AsyncScalarResult[str], loaded: list[str]) -> None:
        self._found = found
        self._iterator = found.__aiter__()
        self._loaded = loaded

    def __aiter__(self) -> _RecordedScalars:
        return self

    async def __anext__(self) -> str:
        value = await self._iterator.__anext__()
        self._loaded.append(value)
        return value

    async def close(self) -> None:
        await self._found.close()


class _SqliteAsPostgresql:
    """Runs the PostgreSQL form of the search and records what it loads."""

    def __init__(self, db: AsyncSession) -> None:
        self._db = db
        self.loaded: list[str] = []

    def get_bind(self) -> SimpleNamespace:
        return SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))

    async def stream_scalars(self, statement: sa.Executable) -> _RecordedScalars:
        found = await self._db.stream_scalars(statement)
        return _RecordedScalars(found, self.loaded)


@pytest.mark.asyncio
async def test_the_postgresql_search_loads_names_only_and_each_once(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tables = event_image_cleanup._reference_tables("sqlite")
    monkeypatch.setattr(event_image_cleanup, "_reference_tables", lambda _: tables)
    keys = [_key(), _key("png"), _key("webp"), _key()]
    first, second, repeated, orphan = keys
    deleted_before = _key()
    names = [key.removeprefix(EVENT_IMAGE_PREFIX) for key in keys]
    engine = create_async_engine("sqlite+aiosqlite://", poolclass=sa.pool.StaticPool)
    try:
        await create_sqlite_schema(engine)
        async with AsyncSession(engine) as db:
            raw = await (await db.connection()).get_raw_connection()
            await raw.driver_connection.create_function(
                "regexp_matches", 3, _regexp_matches
            )
            await raw.driver_connection.create_function("unnest", 1, _unnest)
            db.add_all(
                News(title="News", content=content)
                for content in (
                    f"![a](/{first}) ![b](/{second.upper()})",
                    f"/static/{repeated}",
                    f"/static/{repeated}",
                    f"/static/{deleted_before}",
                    '{"event_id": "a stored event, no upload"}',
                )
            )
            await db.flush()
            session = _SqliteAsPostgresql(db)

            unused = await find_unreferenced_event_images(
                session,
                _Backend([StoredObject(key, OLD) for key in keys]),
                cutoff=NOW,
                limit=10,
            )
    finally:
        await engine.dispose()

    assert [stored.key for stored in unused] == [orphan]
    # The ends of the names, not the texts around them; also one whose upload is
    # gone already.
    ends = [name.rsplit("_", 1)[1] for name in names]
    assert sorted(value for value in session.loaded if value) == sorted(
        [
            f"{ends[0]} {ends[1]}",
            ends[2],
            deleted_before.rsplit("_", 1)[1],
        ]
    )


# Ways to write an address that still shows the picture.
SPELLINGS = {
    "as-written": lambda key: key,
    "markdown-escapes": lambda key: key.replace("_", "\\_").replace(".", "\\."),
    "percent-encoded": lambda key: (
        key.replace("_", "%5F").replace("-", "%2D").replace(".", "%2E")
    ),
    "percent-encoded-twice": lambda key: key.replace("_", "%255f"),
    "spaces-for-underscores": lambda key: key.replace("_", " "),
    "character-references": lambda key: (
        key.replace("_", "&#95;").replace(".", "&period;")
    ),
}


@pytest.mark.asyncio
@pytest.mark.parametrize("spelling", SPELLINGS)
async def test_an_image_stays_however_its_address_is_written(
    spelling: str, db_session: AsyncSession
) -> None:
    held, orphan = _key(), _key()
    content = f"![picture](/static/{SPELLINGS[spelling](held)})"
    db_session.add(News(title="News", content=content))
    await db_session.commit()
    backend = _Backend([StoredObject(held, OLD), StoredObject(orphan, OLD)])

    unused = await find_unreferenced_event_images(
        db_session, backend, cutoff=NOW, limit=10
    )

    assert [stored.key for stored in unused] == [orphan]
    assert await is_referenced(db_session, held)
    assert await is_referenced(db_session, held.upper())
    assert not await is_referenced(db_session, orphan)


@pytest.mark.asyncio
async def test_the_search_holds_a_batch_however_many_names_the_database_keeps() -> None:
    async def peak(rows: int) -> int:
        engine = create_async_engine(
            "sqlite+aiosqlite://", poolclass=sa.pool.StaticPool
        )
        try:
            await create_sqlite_schema(engine)
            async with AsyncSession(engine) as db:
                await db.execute(
                    sa.insert(News),
                    [
                        {"title": "News", "content": f"/static/{_key()}"}
                        for _ in range(rows)
                    ],
                )
                backend = _Backend([StoredObject(_key(), OLD)])
                tracemalloc.start()
                try:
                    await find_unreferenced_event_images(
                        db, backend, cutoff=NOW, limit=1
                    )
                    return tracemalloc.get_traced_memory()[1]
                finally:
                    tracemalloc.stop()
        finally:
            await engine.dispose()

    # Twenty times the names, and nothing like twenty times the memory.
    few = await peak(1_000)
    assert await peak(20_000) - few < 1_000_000


@pytest.mark.asyncio
async def test_the_search_reads_each_table_once() -> None:
    session = _visible_session(AsyncMock(return_value=_NoValues()))

    await find_unreferenced_event_images(
        session, _Backend([StoredObject(_key(), OLD)]), cutoff=NOW, limit=1
    )

    statement = str(session.stream_scalars.await_args.args[0])
    tables = event_image_cleanup._reference_tables("sqlite")
    assert statement.count("UNION ALL") == len(tables) - 1


@pytest.mark.asyncio
async def test_cleanup_event_images_task_runs_orphan_cleanup_when_draft_cleanup_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.metrics import _BACKGROUND_TASK_ERRORS
    from app.core.observability import get_periodic_task_metrics
    from app.tasks import cleanups

    draft_cleanup = AsyncMock(side_effect=RuntimeError("draft cleanup boom"))
    orphan_cleanup = AsyncMock(return_value=0)
    monkeypatch.setattr(cleanups, "cleanup_abandoned_event_drafts", draft_cleanup)
    monkeypatch.setattr(cleanups, "cleanup_orphan_event_images", orphan_cleanup)
    monkeypatch.setattr(settings, "event_image_cleanup_enabled", True)
    periodic_counter = get_periodic_task_metrics("event_image_cleanup").errors_total
    bg_counter = _BACKGROUND_TASK_ERRORS.labels(task_name="cleanup_event_images_task")
    before_periodic = periodic_counter._value.get()
    before_bg = bg_counter._value.get()

    with captured_log_events(cleanups) as events:
        await cleanups.cleanup_event_images_task()

    draft_cleanup.assert_awaited_once()
    orphan_cleanup.assert_awaited_once()
    assert periodic_counter._value.get() == before_periodic + 1.0
    assert bg_counter._value.get() == before_bg + 1.0
    assert any(
        entry.get("event") == "abandoned_event_draft_cleanup_failed" for entry in events
    )


@pytest.mark.asyncio
async def test_find_unreferenced_event_images_uses_max_page_size_and_respects_deadline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(event_image_cleanup, "_MAX_OBJECTS_PER_RUN", 10)
    backend = _Backend([StoredObject(_key(), OLD) for _ in range(4)])
    session = _visible_session(AsyncMock(return_value=_NoValues()))

    await find_unreferenced_event_images(session, backend, cutoff=NOW, limit=2)

    assert backend.listed == [(EVENT_IMAGE_PREFIX, 10)]

    many = [StoredObject(_key(), OLD) for _ in range(25)]
    paged_backend = _Backend(many)
    clock = iter([0.0, 1.0, 20.0, 20.0])
    monkeypatch.setattr(event_image_cleanup, "monotonic", lambda: next(clock))
    monkeypatch.setattr(
        event_image_cleanup,
        "why_references_cannot_be_trusted",
        AsyncMock(return_value=None),
    )

    await cleanup_orphan_event_images(
        db=_visible_session(AsyncMock(return_value=_NoValues())),
        backend=paged_backend,
        now=NOW,
    )

    assert len(paged_backend.listed) == 1


@pytest.mark.asyncio
async def test_orphan_cleanup_reaches_old_images_behind_five_thousand_live_ones(
    db_session,
) -> None:
    def _numbered_key(index: int) -> str:
        return (
            f"{EVENT_IMAGE_PREFIX}event_00000000-0000-7000-8000-{index:012x}"
            f"_{index:032x}.jpg"
        )

    live_keys = [_numbered_key(i) for i in range(1, 5006)]
    orphan_1 = _numbered_key(5006)
    orphan_2 = _numbered_key(5007)
    db_session.add(_event(None))
    db_session.add_all(
        News(title="Live refs", content=" ".join(live_keys[start : start + 500]))
        for start in range(0, len(live_keys), 500)
    )
    await db_session.commit()

    backend = _Backend(
        [StoredObject(key, OLD) for key in (*live_keys, orphan_1, orphan_2)]
    )
    deleted = await cleanup_orphan_event_images(
        db=db_session, backend=backend, now=NOW, retention=timedelta(hours=24)
    )

    assert deleted == 2
    assert backend.deleted == [orphan_1, orphan_2]


@pytest.mark.asyncio
async def test_find_unreferenced_zero_limit_returns_empty_without_listing() -> None:
    db = MagicMock()
    backend = _Backend([StoredObject(_key(), OLD)])

    result_zero = await find_unreferenced_event_images(db, backend, cutoff=NOW, limit=0)
    result_negative = await find_unreferenced_event_images(
        db, backend, cutoff=NOW, limit=-1
    )

    assert result_zero == []
    assert result_negative == []
    assert backend.listed == []


@pytest.mark.asyncio
async def test_find_unreferenced_ends_loop_after_one_full_page_and_empty_next_page(
    db_session, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(event_image_cleanup, "_MAX_OBJECTS_PER_RUN", 2)
    keys = sorted((_key(), _key()))
    calls: list[tuple[str, int, str | None]] = []

    class _RecordingListBackend(_Backend):
        async def list_objects(
            self, prefix: str, *, limit: int, start_after: str | None = None
        ) -> list[StoredObject]:
            calls.append((prefix, limit, start_after))
            return await super().list_objects(
                prefix, limit=limit, start_after=start_after
            )

    backend = _RecordingListBackend([StoredObject(key, OLD) for key in keys])

    unused = await find_unreferenced_event_images(
        db_session, backend, cutoff=NOW, limit=2
    )

    assert [item.key for item in unused] == keys
    assert calls == [(EVENT_IMAGE_PREFIX, 2, None), (EVENT_IMAGE_PREFIX, 2, keys[1])]


@pytest.mark.asyncio
async def test_orphan_cleanup_respects_per_run_cap(
    db_session, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(event_image_cleanup, "_MAX_OBJECTS_PER_RUN", 3)
    db_session.add(_event(None))
    await db_session.commit()
    keys = sorted(_key() for _ in range(5))
    backend = _Backend([StoredObject(key, OLD) for key in keys])

    deleted = await cleanup_orphan_event_images(
        db=db_session, backend=backend, now=NOW, retention=timedelta(hours=24)
    )

    assert deleted == 3
    assert len(backend.deleted) == 3
    assert len(backend.listed) == 2


@pytest.mark.asyncio
async def test_orphan_cleanup_stops_at_empty_page_after_exact_page_multiple(
    db_session, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(event_image_cleanup, "_MAX_OBJECTS_PER_RUN", 2)
    keys = sorted((_key(), _key()))
    db_session.add_all([_event(f"/api/v1/img/{key}") for key in keys])
    await db_session.commit()
    backend = _Backend([StoredObject(key, OLD) for key in keys])

    deleted = await cleanup_orphan_event_images(
        db=db_session, backend=backend, now=NOW, retention=timedelta(hours=24)
    )

    assert deleted == 0
    assert len(backend.listed) == 2


@pytest.mark.asyncio
async def test_orphan_cleanup_scans_references_once_after_all_pages(
    db_session, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(event_image_cleanup, "_MAX_OBJECTS_PER_RUN", 2)
    keys = sorted(_key() for _ in range(3))
    db_session.add(_event(f"/api/v1/img/{keys[0]}"))
    db_session.add(News(title="Live ref", content=f"/static/{keys[1]}"))
    await db_session.commit()

    search_calls: list[int] = []
    real_search = event_image_cleanup._without_references

    async def counting(db: AsyncSession, candidates: list[StoredObject]):
        search_calls.append(len(candidates))
        return await real_search(db, candidates)

    monkeypatch.setattr(event_image_cleanup, "_without_references", counting)
    list_in_tx: list[bool] = []

    class _TxRecordingBackend(_Backend):
        async def list_objects(
            self, prefix: str, *, limit: int, start_after: str | None = None
        ) -> list[StoredObject]:
            list_in_tx.append(db_session.in_transaction())
            return await super().list_objects(
                prefix, limit=limit, start_after=start_after
            )

    backend = _TxRecordingBackend([StoredObject(key, OLD) for key in keys])
    deleted = await cleanup_orphan_event_images(
        db=db_session, backend=backend, now=NOW, retention=timedelta(hours=24)
    )

    assert deleted == 1
    assert backend.deleted == [keys[2]]
    assert search_calls == [3, 1]
    assert list_in_tx == [False, False]
