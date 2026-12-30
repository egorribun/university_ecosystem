"""The event image cleanup on a real PostgreSQL: what it finds and what it loads.

These proofs stand apart from the tenant module, whose list of case names the CI
integration receipt fixes.
"""

from __future__ import annotations

import json
import os
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any

import pytest
import sqlalchemy as sa
from sqlalchemy.ext.asyncio import (
    AsyncScalarResult,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from app.models import News
from app.services import event_image_cleanup
from app.services.event_image_cleanup import (
    EVENT_IMAGE_PREFIX,
    cleanup_orphan_event_images,
    find_unreferenced_event_images,
    is_referenced,
)
from app.services.storage import StoredObject
from tests.fixtures import owned_baseline_postgres as owned
from tests.integration.test_tenant_rls_postgres import _TENANT_A, _engine, rls_schema

initialize_database_for_tests = owned.initialize_database_for_tests
prepare_database = owned.prepare_database
clean_database = owned.clean_database
default_database_guard = owned.default_database_guard
owned_baseline_server = owned.owned_baseline_server

__all__ = ["rls_schema"]

pytestmark = [
    pytest.mark.integration,
    pytest.mark.timeout(300, method="thread", func_only=False),
    pytest.mark.skipif(
        os.getenv("RUN_INTEGRATION_TESTS") != "1",
        reason="Set RUN_INTEGRATION_TESTS=1 to run",
    ),
]
# Stored events that mention no upload; every one carries the key "event_id".
_UNRELATED_EVENTS = 3000


def _name(extension: str = "jpg") -> str:
    return f"event_{uuid.uuid4()}_{uuid.uuid4().hex}.{extension}"


class _RecordedScalars:
    """A streamed result that remembers every value read from it."""

    def __init__(self, found: AsyncScalarResult[Any]) -> None:
        self._found = found
        self.values: list[Any] = []
        self.close = found.close

    async def __aiter__(self) -> AsyncIterator[Any]:
        async for value in self._found:
            self.values.append(value)
            yield value


class _Uploads:
    def __init__(self, names: list[str]) -> None:
        old = datetime.now(UTC) - timedelta(days=2)
        # Listed by key, as the storage does.
        self.objects = [
            StoredObject(EVENT_IMAGE_PREFIX + name, old) for name in sorted(names)
        ]
        self.deleted: list[str] = []

    async def list_objects(
        self, prefix: str, *, limit: int, start_after: str | None = None
    ) -> list[StoredObject]:
        if limit <= 0:
            return []
        items = self.objects
        if start_after is not None:
            items = [obj for obj in items if obj.key > start_after]
        return items[:limit]

    async def delete_file(self, file_url: str) -> None:
        self.deleted.append(file_url.removeprefix(EVENT_IMAGE_PREFIX))


@asynccontextmanager
async def _session(url: sa.URL, **settings: str) -> AsyncIterator[AsyncSession]:
    engine = create_async_engine(
        url.set(drivername="postgresql+asyncpg", query={}),
        poolclass=sa.pool.NullPool,
        hide_parameters=True,
        connect_args={"timeout": 5, "server_settings": settings},
    )
    try:
        async with AsyncSession(engine) as session:
            yield session
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_the_job_loads_each_name_once_however_many_rows_hold_it(
    rls_schema: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    in_metadata, in_payload, orphan = _name(), _name("png"), _name("webp")
    # Still written in old events although the upload itself is long gone.
    gone = _name()
    event_id = uuid.uuid4()
    add = sa.text(
        "INSERT INTO stored_events "
        "(id, event_type, aggregate_type, aggregate_id, payload, metadata) "
        "SELECT gen_random_uuid(), 'bounded.proof', 'proof', 'proof', "
        "json_build_object('event_id', gen_random_uuid(), 'image', :payload), "
        "json_build_object('event_id', gen_random_uuid(), 'image', :metadata) "
        "FROM generate_series(1, :count)"
    ).bindparams(
        sa.bindparam("payload", type_=sa.Text),
        sa.bindparam("metadata", type_=sa.Text),
    )
    admin = _engine(rls_schema.admin)
    try:
        with admin.begin() as connection:
            connection.execute(
                sa.text(
                    "INSERT INTO events (id, title, starts_at, ends_at, tenant_id) "
                    "VALUES (:id, 'bounded', now(), now() + interval '1 hour', :tenant)"
                ),
                {"id": event_id, "tenant": _TENANT_A},
            )
            for payload, metadata, count in (
                (None, None, _UNRELATED_EVENTS),
                # One upload named by many rows is still loaded once.
                (None, in_metadata, 500),
                (None, gone, 500),
                (f"/api/v1/img/{EVENT_IMAGE_PREFIX}{in_payload}", None, 1),
            ):
                connection.execute(
                    add, {"payload": payload, "metadata": metadata, "count": count}
                )
        uploads = _Uploads([in_metadata, in_payload, orphan])
        loaded: list[list[Any]] = []
        async with _session(rls_schema.admin) as session:
            search = session.stream_scalars

            async def counted(*args: Any, **kwargs: Any) -> _RecordedScalars:
                found = _RecordedScalars(await search(*args, **kwargs))
                loaded.append(found.values)
                return found

            monkeypatch.setattr(session, "stream_scalars", counted)
            assert await cleanup_orphan_event_images(db=session, backend=uploads) == 1

        assert uploads.deleted == [orphan]
        once = sorted(
            name.rsplit("_", 1)[1] for name in (in_metadata, in_payload, gone)
        )
        # The first search, and the one before the batch is deleted.
        assert [sorted(values) for values in loaded] == [once, once]
    finally:
        with admin.begin() as connection:
            connection.exec_driver_sql(
                "DELETE FROM stored_events WHERE event_type = 'bounded.proof'"
            )
            connection.execute(
                sa.text("DELETE FROM events WHERE id = :id"), {"id": event_id}
            )
        admin.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize("count", [5000, 20000])
async def test_the_search_stands_many_uploads(
    rls_schema: SimpleNamespace, count: int
) -> None:
    # The server has its default planner settings, which read the many tables with
    # parallel workers, and Docker's default 64 MB of shared memory for them.
    names = [_name() for _ in range(count)]
    news_id = uuid.uuid4()
    admin = _engine(rls_schema.admin)
    try:
        with admin.begin() as connection:
            connection.execute(
                sa.text(
                    "INSERT INTO news (id, title, content, tenant_id) "
                    "VALUES (:id, 'many', :content, :tenant)"
                ),
                {"id": news_id, "content": names[-1], "tenant": _TENANT_A},
            )
        async with _session(rls_schema.admin) as session:
            unused = await find_unreferenced_event_images(
                session, _Uploads(names), cutoff=datetime.now(UTC), limit=count
            )
        assert len(unused) == count - 1
    finally:
        with admin.begin() as connection:
            connection.execute(
                sa.text("DELETE FROM news WHERE id = :id"), {"id": news_id}
            )
        admin.dispose()


@pytest.fixture
def bare_tables(rls_schema: SimpleNamespace):
    """Copies of the searched tables without constraints, in their own schema.

    A row there can hold one column and nothing else, so each column is proven
    alone, with the type it has in the migrated database.
    """
    searched = event_image_cleanup._reference_tables("postgresql")
    admin = _engine(rls_schema.admin)
    try:
        with admin.begin() as connection:
            connection.exec_driver_sql("CREATE SCHEMA bare")
            for table, _columns in searched:
                connection.exec_driver_sql(
                    f'CREATE TABLE bare."{table.name}" (LIKE public."{table.name}")'
                )
            required = connection.execute(
                sa.text(
                    "SELECT table_name, column_name FROM information_schema.columns "
                    "WHERE table_schema = 'bare' AND is_nullable = 'NO'"
                )
            ).all()
            for table_name, column_name in required:
                connection.exec_driver_sql(
                    f'ALTER TABLE bare."{table_name}" '
                    f'ALTER COLUMN "{column_name}" DROP NOT NULL'
                )
        yield SimpleNamespace(admin=admin, searched=searched, url=rls_schema.admin)
    finally:
        with admin.begin() as connection:
            connection.exec_driver_sql("DROP SCHEMA IF EXISTS bare CASCADE")
        admin.dispose()


def _put(connection: sa.Connection, column: sa.Column[Any], address: str) -> None:
    kind: Any = column.type
    if isinstance(kind, sa.types.TypeDecorator):
        kind = kind.impl_instance
    value: Any = sa.literal(address, type_=sa.Text)
    if isinstance(kind, sa.JSON):
        # Nested, beside the usual "event_id", with the slashes a writer may escape.
        nested = json.dumps({"event_id": "none", "seen": [{"url": address}]})
        value = sa.cast(
            sa.literal(nested.replace("/", "\\/"), type_=sa.Text), column.type
        )
    target = sa.table(column.table.name, sa.column(column.name), schema="bare")
    connection.execute(sa.insert(target).values({column.name: value}))


@pytest.mark.asyncio
async def test_a_name_in_any_searched_column_keeps_the_upload(
    bare_tables: SimpleNamespace,
) -> None:
    held: dict[str, str] = {}
    orphan = _name()
    with bare_tables.admin.begin() as connection:
        for _table, columns in bare_tables.searched:
            for column in columns:
                where = f"{column.table.name}.{column.name}"
                held[where] = _name()
                address = held[where].upper()
                length = getattr(column.type, "length", None)
                if length is None or length >= 200:
                    address = f"HTTPS://CDN.INVALID/TMP/EVENT_IMAGES/{address}?v=2"
                _put(connection, column, address)
        # Two names in one value, the second one after the first.
        held["first of two"], held["second of two"] = _name("png"), _name("webp")
        _put(
            connection,
            News.__table__.columns["content"],
            f"event_id ![a](/{held['first of two']}) ![b](/{held['second of two']})",
        )
        # Spellings that still show the picture.
        held["escaped"], held["percent"] = _name(), _name()
        _put(
            connection,
            News.__table__.columns["content_en"],
            f"![a](/{held['escaped'].replace('_', chr(92) + '_')}) "
            f"![b](/{held['percent'].replace('_', '%5F').replace('.', '%2E')})",
        )
    names = [*held.values(), orphan]

    async with _session(bare_tables.url, search_path="bare,public") as session:
        unused = {
            stored.key.removeprefix(EVENT_IMAGE_PREFIX)
            for stored in await find_unreferenced_event_images(
                session, _Uploads(names), cutoff=datetime.now(UTC), limit=len(names)
            )
        }
        forgotten = {
            where
            for where, name in held.items()
            if name in unused
            or not await is_referenced(session, EVENT_IMAGE_PREFIX + name)
        }

    assert forgotten == set()
    assert unused == {orphan}


@pytest.mark.asyncio
async def test_a_column_that_cannot_be_read_stops_the_job(
    bare_tables: SimpleNamespace,
) -> None:
    with bare_tables.admin.begin() as connection:
        connection.execute(
            sa.text("INSERT INTO bare.events (id) VALUES (:id)"), {"id": uuid.uuid4()}
        )
        connection.exec_driver_sql("ALTER TABLE bare.news RENAME content TO moved")
    uploads = _Uploads([_name()])

    async with _session(bare_tables.url, search_path="bare,public") as session:
        with pytest.raises(sa.exc.ProgrammingError):
            await cleanup_orphan_event_images(db=session, backend=uploads)

    assert uploads.deleted == []


@pytest.mark.asyncio
@pytest.mark.parametrize("record", ["news item", "chat message", "no record"])
@pytest.mark.parametrize("action", ["picture replaced", "event deleted"])
async def test_event_image_outlives_its_event_only_while_another_record_shows_it(
    rls_schema: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    record: str,
    action: str,
) -> None:
    """A login that sees every row is the only one that deletes in a request."""
    from unittest.mock import AsyncMock

    from app.models import Chat, Event, Message
    from app.repositories.unit_of_work import uow_from_session
    from app.services import content_media
    from app.services.event_service import EventService
    from app.services.storage import S3Storage

    event_id, record_id = uuid.uuid4(), uuid.uuid4()
    url = (
        "https://cdn.example.test/media/tmp/event_images/"
        f"event_{event_id}_{uuid.uuid4().hex}.png"
    )
    client = AsyncMock()
    storage = S3Storage(
        bucket="media", base_url="https://cdn.example.test/media", client=client
    )
    monkeypatch.setattr(content_media, "_get_storage_backend", lambda: storage)

    admin = _engine(rls_schema.admin)
    admin_engine = create_async_engine(
        rls_schema.admin.set(drivername="postgresql+asyncpg", query={}),
        poolclass=sa.pool.NullPool,
        hide_parameters=True,
        connect_args={"timeout": 5},
    )
    try:
        with admin.begin() as connection:
            # Only the text matters: no user or chat membership is set up.
            connection.exec_driver_sql("SET LOCAL session_replication_role = replica")
            connection.execute(
                sa.text(
                    "INSERT INTO events "
                    "(id, title, starts_at, ends_at, tenant_id, image_url) "
                    "VALUES (:id, 'event with a picture', now(), "
                    "now() + interval '1 hour', :tenant, :image)"
                ),
                {"id": event_id, "tenant": _TENANT_A, "image": url},
            )
            if record == "news item":
                connection.execute(
                    sa.text(
                        "INSERT INTO news (id, title, content, tenant_id) "
                        "VALUES (:id, 'shows the picture', :content, :tenant)"
                    ),
                    {
                        "id": record_id,
                        "content": f"![poster]({url})",
                        "tenant": _TENANT_A,
                    },
                )
            elif record == "chat message":
                connection.execute(sa.insert(Chat.__table__).values(id=record_id))
                connection.execute(
                    sa.insert(Message.__table__).values(
                        chat_id=record_id,
                        sender_id=uuid.uuid4(),
                        content=f"look: {url}",
                    )
                )
        async with async_sessionmaker(admin_engine, expire_on_commit=False)() as db:
            if action == "event deleted":
                service = EventService(uow_from_session(db))
                assert await service.delete_event(event_id) is True
            else:
                await db.execute(
                    sa.update(Event).where(Event.id == event_id).values(image_url=None)
                )
                await db.commit()
                # What PATCH /events/{id} calls once the new picture is saved.
                await content_media.delete_unreferenced_owned_event_image(
                    url, event_id=event_id, db_session=db
                )
        assert client.delete_object.await_count == (record == "no record")
    finally:
        await admin_engine.dispose()
        with admin.begin() as connection:
            connection.exec_driver_sql("SET LOCAL session_replication_role = replica")
            for table, column in (
                (Event.__table__, "id"),
                (sa.table("news", sa.column("id")), "id"),
                (Message.__table__, "chat_id"),
                (Chat.__table__, "id"),
            ):
                connection.execute(
                    sa.delete(table).where(table.c[column].in_([event_id, record_id]))
                )
        admin.dispose()
