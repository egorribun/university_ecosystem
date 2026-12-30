"""The clean-up of abandoned event drafts under the runtime login ue_app.

Row level security filters every runtime login, so the job sees and deletes only
the rows of its tenant. The hosted integration database user is a superuser and
bypasses that, which is why this proof connects as ue_app.
"""

from __future__ import annotations

import os
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest
import sqlalchemy as sa
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.config import settings
from app.core.db.listeners import register_tenant_listeners
from app.core.tenant import maintenance_tenant_scope
from app.services import event_image_cleanup
from app.services.storage import StaticFSStorage
from tests.fixtures import owned_baseline_postgres as owned
from tests.fixtures.rls_runtime_role import (
    RUNTIME_ROLE_FLAGS_QUERY,
    runtime_role_statements,
)
from tests.helpers.owned_migrations import upgrade_to_head

initialize_database_for_tests = owned.initialize_database_for_tests
prepare_database = owned.prepare_database
clean_database = owned.clean_database
default_database_guard = owned.default_database_guard
owned_baseline_server = owned.owned_baseline_server

pytestmark = [
    pytest.mark.integration,
    pytest.mark.timeout(300, method="thread", func_only=False),
    pytest.mark.skipif(
        os.getenv("RUN_INTEGRATION_TESTS") != "1",
        reason="Set RUN_INTEGRATION_TESTS=1 to run",
    ),
]
_RUNTIME_ROLE = "ue_app"
_TENANT = uuid.UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
_FOREIGN = uuid.UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")


@pytest.fixture(scope="module")
def runtime_database(request: pytest.FixtureRequest) -> Iterator[SimpleNamespace]:
    server = request.getfixturevalue("owned_baseline_server")
    with owned.committed_baseline(server) as baseline:
        upgrade_to_head(baseline)
        credential = uuid.uuid4().hex + uuid.uuid4().hex
        admin = sa.create_engine(
            baseline.url,
            poolclass=sa.pool.NullPool,
            hide_parameters=True,
            connect_args={"connect_timeout": 5},
        )
        try:
            with admin.begin() as connection:
                for statement in runtime_role_statements(_RUNTIME_ROLE, credential):
                    connection.exec_driver_sql(statement)
                flags = connection.execute(
                    sa.text(RUNTIME_ROLE_FLAGS_QUERY), {"role": _RUNTIME_ROLE}
                ).one()
                assert tuple(flags) == (False, False, False)
                for tenant, slug in ((_TENANT, "drafts"), (_FOREIGN, "drafts-other")):
                    connection.execute(
                        sa.text(
                            "INSERT INTO tenants (id, name, slug) "
                            "VALUES (:id, :slug, :slug)"
                        ),
                        {"id": tenant, "slug": slug},
                    )
            yield SimpleNamespace(
                admin=admin,
                app_url=baseline.url.set(
                    drivername="postgresql+asyncpg",
                    username=_RUNTIME_ROLE,
                    password=credential,
                    query={},
                ),
            )
        finally:
            admin.dispose()


class _Files:
    """Real files below a static directory, addressed as the application does."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.storage = StaticFSStorage(root)

    def put(self, key: str, *, age: timedelta = timedelta(0)) -> str:
        path = self.root / key
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"proof")
        stamp = (datetime.now(UTC) - age).timestamp()
        os.utime(path, (stamp, stamp))
        return f"/static/{key}"

    def kept(self) -> set[str]:
        return {
            f"/static/{path.relative_to(self.root).as_posix()}"
            for path in self.root.rglob("*")
            if path.is_file()
        }


def _picture(event_id: uuid.UUID) -> str:
    return f"tmp/event_images/event_{event_id}_{uuid.uuid4().hex}.jpg"


def _attachment() -> str:
    return f"event_files/event_{uuid.uuid4().hex}.pdf"


@pytest.mark.asyncio
async def test_a_never_published_draft_goes_with_its_files_under_row_security(
    runtime_database: SimpleNamespace,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    files = _Files(tmp_path)
    old = datetime.now(UTC) - timedelta(hours=25)
    events: dict[str, uuid.UUID] = {}
    pictures: dict[str, str] = {}
    attachments: dict[str, str] = {}
    rows = (
        # name, tenant, is_active, is_published, created_at
        ("draft", _TENANT, False, False, old),
        ("young", _TENANT, False, False, datetime.now(UTC) - timedelta(hours=23)),
        ("published", _TENANT, True, True, old),
        ("switched_off", _TENANT, False, True, old),
        ("legacy_off", _TENANT, False, None, old),
        ("foreign_draft", _FOREIGN, False, False, old),
    )
    with runtime_database.admin.begin() as connection:
        for name, tenant, is_active, is_published, created_at in rows:
            events[name] = uuid.uuid4()
            pictures[name] = files.put(_picture(events[name]))
            attachments[name] = files.put(_attachment())
            connection.execute(
                sa.text(
                    "INSERT INTO events (id, title, starts_at, ends_at, tenant_id, "
                    "is_active, is_published, created_at, image_url) VALUES (:id, "
                    ":title, now() + interval '3 days', now() + interval '4 days', "
                    ":tenant, :active, :published, :created, :image)"
                ),
                {
                    "id": events[name],
                    "title": name,
                    "tenant": tenant,
                    "active": is_active,
                    "published": is_published,
                    "created": created_at,
                    "image": pictures[name],
                },
            )
            connection.execute(
                sa.text(
                    "INSERT INTO event_files (id, event_id, file_url) "
                    "VALUES (:id, :event, :url)"
                ),
                {"id": uuid.uuid4(), "event": events[name], "url": attachments[name]},
            )
        # A picture the draft had before, and files of the draft that another
        # record shows.
        replaced = files.put(_picture(events["draft"]))
        shown_elsewhere = files.put(_picture(events["draft"]))
        shared = files.put(_attachment())
        connection.execute(
            sa.text(
                "INSERT INTO news (id, title, content, tenant_id) "
                "VALUES (:id, 'shows', :content, :tenant)"
            ),
            {"id": uuid.uuid4(), "content": shown_elsewhere, "tenant": _TENANT},
        )
        for owner in ("draft", "published"):
            connection.execute(
                sa.text(
                    "INSERT INTO event_files (id, event_id, file_url) "
                    "VALUES (:id, :event, :url)"
                ),
                {"id": uuid.uuid4(), "event": events[owner], "url": shared},
            )
    # An old upload that no row names: the general clean-up must still refuse.
    unnamed = files.put(_picture(uuid.uuid4()), age=timedelta(days=3))
    before = files.kept()

    register_tenant_listeners()
    engine = create_async_engine(runtime_database.app_url, poolclass=sa.pool.NullPool)
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(event_image_cleanup, "async_session", sessions)
    monkeypatch.setattr(settings, "mvp_tenant_id", _TENANT)
    try:
        with maintenance_tenant_scope():
            async with sessions() as session:
                login = await session.scalar(sa.text("SELECT current_user"))
                hidden = await event_image_cleanup.why_rows_may_be_hidden(session)
        assert (login, hidden) == (_RUNTIME_ROLE, "row_security_active")

        removed = await event_image_cleanup.cleanup_abandoned_event_drafts(
            backend=files.storage
        )
        orphans = await event_image_cleanup.cleanup_orphan_event_images(
            backend=files.storage
        )
    finally:
        await engine.dispose()

    assert removed == 1
    assert orphans == 0
    assert before - files.kept() == {pictures["draft"], replaced, attachments["draft"]}
    assert {unnamed, shown_elsewhere, shared} <= files.kept()
    with runtime_database.admin.connect() as connection:
        left = set(connection.execute(sa.text("SELECT title FROM events")).scalars())
        file_owners = set(
            connection.execute(sa.text("SELECT event_id FROM event_files")).scalars()
        )
    assert left == set(events) - {"draft"}
    assert file_owners == {events[name] for name in left}
