"""The teacher-account revision and its tenant boundary on real PostgreSQL."""

from __future__ import annotations

import asyncio
from collections.abc import Iterator
from uuid import UUID, uuid4

import pytest
import sqlalchemy as sa
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app import models
from app.core.db.listeners import register_tenant_listeners
from app.core.tenant import tenant_id_ctx
from app.models.domain_events import StoredEvent
from app.services.schedule_teacher_links import (
    InvalidTeacherAccountError,
    link_teacher_name,
    list_own_lessons,
    list_teacher_accounts,
    list_unlinked_teachers,
)
from tests.fixtures.rls_runtime_role import runtime_role_statements
from tests.integration import test_chat_joined_at_migration_postgres as joined_at

pytestmark = joined_at.pytestmark
default_database_guard = joined_at.default_database_guard
initialize_database_for_tests = joined_at.initialize_database_for_tests
prepare_database = joined_at.prepare_database
clean_database = joined_at.clean_database
server = joined_at.server
scratch = joined_at.scratch

PREVIOUS = "202612140001"
HEAD = "202612220004"


@pytest.fixture
def before(scratch: joined_at.Scratch) -> Iterator[joined_at.Scratch]:
    """A database at the revision before this one."""
    scratch.upgrade(PREVIOUS)
    yield scratch


def _tenant(database: joined_at.Scratch) -> UUID:
    identifier = uuid4()
    database.execute(
        "INSERT INTO tenants (id, name, slug) VALUES (:id, :slug, :slug)",
        id=identifier,
        slug=f"t-{identifier.hex}",
    )
    return identifier


def _teacher(database: joined_at.Scratch, tenant: UUID) -> UUID:
    identifier = uuid4()
    database.execute(
        "INSERT INTO users (id, email, hashed_password, is_active, role, "
        "mfa_required, mfa_epoch, tenant_id) VALUES (:id, :email, 'hash', true, "
        "'teacher', false, 0, :tenant)",
        id=identifier,
        email=f"{identifier.hex}@example.invalid",
        tenant=tenant,
    )
    return identifier


def _lesson(database: joined_at.Scratch, tenant: UUID, teacher: str) -> UUID:
    group, lesson = uuid4(), uuid4()
    database.execute(
        "INSERT INTO groups (id, name, tenant_id) VALUES (:id, 'CS', :tenant)",
        id=group,
        tenant=tenant,
    )
    database.execute(
        "INSERT INTO schedule (id, group_id, subject, teacher, weekday, start_time, "
        "end_time, tenant_id) VALUES (:id, :group, 'Algebra', :teacher, 'monday', "
        "'1970-01-05T09:00:00Z', '1970-01-05T10:00:00Z', :tenant)",
        id=lesson,
        group=group,
        teacher=teacher,
        tenant=tenant,
    )
    return lesson


def _link(database: joined_at.Scratch, lesson: UUID) -> object:
    return database.scalar("SELECT teacher_id FROM schedule WHERE id = :id", id=lesson)


def _schema(database: joined_at.Scratch) -> tuple[object, object]:
    return (
        database.scalar(
            "SELECT convalidated FROM pg_constraint "
            "WHERE conname = 'fk_schedule_teacher_id'"
        ),
        database.scalar(
            "SELECT indisvalid FROM pg_index "
            "WHERE indexrelid = 'public.ix_schedule_teacher_id'::regclass"
        ),
    )


def test_old_lessons_stay_unlinked_and_a_deleted_account_row_clears_the_link(
    before: joined_at.Scratch,
) -> None:
    tenant = _tenant(before)
    teacher = _teacher(before, tenant)
    lesson = _lesson(before, tenant, "A. Lovelace")

    before.upgrade(HEAD)

    assert before.revision() == HEAD
    assert _schema(before) == (True, True)
    assert _link(before, lesson) is None
    before.execute(
        "UPDATE schedule SET teacher_id = :teacher WHERE id = :id",
        teacher=teacher,
        id=lesson,
    )
    before.execute("DELETE FROM users WHERE id = :id", id=teacher)
    assert _link(before, lesson) is None


def test_the_revision_runs_again_after_a_downgrade_and_an_interruption(
    before: joined_at.Scratch,
) -> None:
    before.upgrade(HEAD)
    before.downgrade(PREVIOUS)
    assert not before.scalar(
        "SELECT count(*) FROM information_schema.columns "
        "WHERE table_name = 'schedule' AND column_name = 'teacher_id'"
    )

    # Stopped after the first phase: the column and constraint exist, unrecorded.
    before.execute("ALTER TABLE schedule ADD COLUMN teacher_id uuid")
    before.execute(
        "ALTER TABLE schedule ADD CONSTRAINT fk_schedule_teacher_id FOREIGN KEY "
        "(teacher_id) REFERENCES users(id) ON DELETE SET NULL NOT VALID"
    )
    before.upgrade(HEAD)
    assert _schema(before) == (True, True)


def test_a_teacher_of_another_tenant_is_neither_listed_nor_linked(
    before: joined_at.Scratch,
) -> None:
    # The service code runs here, so the database takes every later revision.
    before.upgrade("head")
    ours, theirs = _tenant(before), _tenant(before)
    teacher, stranger = _teacher(before, ours), _teacher(before, theirs)
    own = _lesson(before, ours, "Shared Name")
    foreign = _lesson(before, theirs, "Shared Name")
    role, credential = "teacher_link_" + uuid4().hex, uuid4().hex
    with before.engine.begin() as connection:
        for statement in runtime_role_statements(role, credential):
            connection.exec_driver_sql(statement)
    url = before.engine.url.set(
        drivername="postgresql+asyncpg", username=role, password=credential, query={}
    )

    async def as_tenant() -> None:
        engine = create_async_engine(url, poolclass=sa.pool.NullPool)
        try:
            async with AsyncSession(engine, expire_on_commit=False) as session:
                accounts = await list_teacher_accounts(session, tenant_id=ours)
                assert [account[0] for account in accounts] == [teacher]
                with pytest.raises(InvalidTeacherAccountError):
                    await link_teacher_name(
                        session, "Shared Name", stranger, tenant_id=ours
                    )
                assert await list_unlinked_teachers(session) == [
                    ("Shared Name", 1, ["CS"])
                ]
                assert 1 == await link_teacher_name(
                    session, "Shared Name", teacher, tenant_id=ours
                )
                await session.commit()
                events = await session.scalars(
                    sa.select(StoredEvent).where(StoredEvent.aggregate_id == str(own))
                )
                assert [event.sequence_number for event in events] == [1]
                account = await session.get(models.User, teacher)
                assert account is not None
                lessons = await list_own_lessons(session, account)
                assert [(found.id, name) for found, name in lessons] == [(own, "CS")]
        finally:
            await engine.dispose()

    register_tenant_listeners()
    token = tenant_id_ctx.set(str(ours))
    try:
        asyncio.run(as_tenant())
    finally:
        tenant_id_ctx.reset(token)

    assert _link(before, own) == teacher
    assert _link(before, foreign) is None
