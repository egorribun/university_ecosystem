"""Behavioural tests for push topic matching and preference upserts."""

from __future__ import annotations

import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, tzinfo
from types import SimpleNamespace

import pytest
from sqlalchemy import inspect, select
from sqlalchemy.dialects.postgresql.base import PGDialect
from sqlalchemy.dialects.postgresql.dml import Insert as PGInsert
from sqlalchemy.dialects.postgresql.dml import (
    OnConflictDoUpdate as PGOnConflictDoUpdate,
)
from sqlalchemy.dialects.sqlite.dml import Insert as SQLiteInsert
from sqlalchemy.dialects.sqlite.dml import (
    OnConflictDoUpdate as SQLiteOnConflictDoUpdate,
)
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import raiseload, selectinload

from app import models
from app.services import push_topics
from app.services.push_topics import subscription_supports_topic, upsert_user_topics

ALLOWED = ["news.published", "events.published", "system.release"]
NEIGHBOUR_TIME = datetime(2022, 1, 2, 3, 4, 5, tzinfo=UTC)
INSERT_TIME = datetime(2023, 4, 5, 6, 7, 8, tzinfo=UTC)
UPDATE_TIME = datetime(2023, 4, 6, 7, 8, 9, tzinfo=UTC)
CLEAR_TIME = datetime(2023, 4, 7, 8, 9, 10, tzinfo=UTC)
PG_TIME = datetime(2023, 5, 6, 7, 8, 9, tzinfo=UTC)
PAST_TIME = datetime(2020, 2, 3, 4, 5, 6, tzinfo=UTC)


class _FixedClock:
    def __init__(self, moment: datetime) -> None:
        self._moment = moment

    def now(self, tz: tzinfo | None = None) -> datetime:
        if tz is None:
            return self._moment.replace(tzinfo=None)
        return self._moment.astimezone(tz)


class _RecordingSQLiteSession:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session
        self.statements: list[object] = []

    def get_bind(self) -> object:
        return self._session.get_bind()

    @property
    def sync_session(self) -> object:
        return self._session.sync_session

    async def execute(self, statement: object) -> object:
        self.statements.append(statement)
        return await self._session.execute(statement)


class _RecordingPostgreSQLSession:
    def __init__(self, identity_map: dict[str, object]) -> None:
        self.statements: list[object] = []
        self.sync_session = SimpleNamespace(identity_map=identity_map)

    def get_bind(self) -> object:
        return SimpleNamespace(dialect=PGDialect())

    async def execute(self, statement: object) -> None:
        self.statements.append(statement)


async def test_subscription_supports_topic_honours_loaded_user_preferences(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[models.User]],
) -> None:
    restricted_id = (await user_factory()).id
    opted_out_id = (await user_factory()).id
    default_id = (await user_factory()).id
    db_session.add(
        models.UserPushTopic(user_id=restricted_id, topics=["events.published"])
    )
    db_session.add(models.UserPushTopic(user_id=opted_out_id, topics=[]))
    await db_session.commit()
    db_session.expire_all()

    loaded = {
        user.id: user
        for user in (
            await db_session.execute(
                select(models.User)
                .where(models.User.id.in_([restricted_id, opted_out_id, default_id]))
                .options(selectinload(models.User.push_topic_preferences))
            )
        )
        .scalars()
        .all()
    }

    restricted_sub_all = SimpleNamespace(user=loaded[restricted_id], topics=None)
    restricted_sub_both = SimpleNamespace(
        user=loaded[restricted_id], topics=["news.published", "events.published"]
    )
    restricted_sub_other = SimpleNamespace(
        user=loaded[restricted_id], topics=["system.release"]
    )
    opted_out_sub = SimpleNamespace(
        user=loaded[opted_out_id], topics=["news.published", "events.published"]
    )
    default_sub = SimpleNamespace(user=loaded[default_id], topics=None)

    assert (
        subscription_supports_topic(
            restricted_sub_all, "events", allowed_topics=ALLOWED
        )
        is True
    )
    assert (
        subscription_supports_topic(
            restricted_sub_all, "news.published", allowed_topics=ALLOWED
        )
        is False
    )
    assert (
        subscription_supports_topic(
            restricted_sub_both, "events.published", allowed_topics=ALLOWED
        )
        is True
    )
    assert (
        subscription_supports_topic(
            restricted_sub_both, "news.published", allowed_topics=ALLOWED
        )
        is False
    )
    assert (
        subscription_supports_topic(
            restricted_sub_other, "events.published", allowed_topics=ALLOWED
        )
        is False
    )
    assert (
        subscription_supports_topic(
            opted_out_sub, "events.published", allowed_topics=ALLOWED
        )
        is False
    )
    assert (
        subscription_supports_topic(
            default_sub, "news.published", allowed_topics=ALLOWED
        )
        is True
    )
    assert "push_topic_preferences" not in inspect(loaded[restricted_id]).unloaded


async def test_subscription_supports_topic_ignores_unloaded_raiseload_preference(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[models.User]],
) -> None:
    owner_id = (await user_factory()).id
    db_session.add(models.UserPushTopic(user_id=owner_id, topics=["events.published"]))
    await db_session.commit()
    db_session.expire_all()

    user = (
        await db_session.execute(
            select(models.User)
            .where(models.User.id == owner_id)
            .options(raiseload(models.User.push_topic_preferences))
        )
    ).scalar_one()

    sub_all = SimpleNamespace(user=user, topics=None)
    sub_events = SimpleNamespace(user=user, topics=["events.published"])

    assert (
        subscription_supports_topic(sub_all, "news.published", allowed_topics=ALLOWED)
        is True
    )
    assert (
        subscription_supports_topic(
            sub_events, "news.published", allowed_topics=ALLOWED
        )
        is False
    )
    assert (
        subscription_supports_topic(
            sub_events, "events.published", allowed_topics=ALLOWED
        )
        is True
    )
    assert "push_topic_preferences" in inspect(user).unloaded


def test_subscription_supports_topic_reads_plain_user_preferences() -> None:
    restricting_user = SimpleNamespace(
        push_topic_preferences=SimpleNamespace(topics=["events.published"])
    )
    opted_out_user = SimpleNamespace(push_topic_preferences=SimpleNamespace(topics=[]))
    plain_user_without_prefs = SimpleNamespace()

    restricted_sub = SimpleNamespace(
        user=restricting_user, topics=["news.published", "events.published"]
    )
    opted_out_sub = SimpleNamespace(user=opted_out_user, topics=None)
    unrestricted_sub = SimpleNamespace(
        user=plain_user_without_prefs, topics=["news.published"]
    )

    assert (
        subscription_supports_topic(
            restricted_sub, "news.published", allowed_topics=ALLOWED
        )
        is False
    )
    assert (
        subscription_supports_topic(
            restricted_sub, "events.published", allowed_topics=ALLOWED
        )
        is True
    )
    assert (
        subscription_supports_topic(
            opted_out_sub, "events.published", allowed_topics=ALLOWED
        )
        is False
    )
    assert (
        subscription_supports_topic(
            unrestricted_sub, "news.published", allowed_topics=ALLOWED
        )
        is True
    )
    assert (
        subscription_supports_topic(
            unrestricted_sub, "events.published", allowed_topics=ALLOWED
        )
        is False
    )
    assert (
        subscription_supports_topic(None, "news.published", allowed_topics=ALLOWED)
        is False
    )
    assert subscription_supports_topic(None, None, allowed_topics=ALLOWED) is True
    assert (
        subscription_supports_topic(None, "unknown-topic", allowed_topics=ALLOWED)
        is True
    )


async def test_upsert_user_topics_persists_sqlite_insert_and_update(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[models.User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner_id = (await user_factory()).id
    neighbour_id = (await user_factory()).id
    db_session.add(
        models.UserPushTopic(
            user_id=neighbour_id,
            topics=["system.release"],
            updated_at=NEIGHBOUR_TIME,
        )
    )
    await db_session.commit()
    port = _RecordingSQLiteSession(db_session)

    monkeypatch.setattr(push_topics, "datetime", _FixedClock(INSERT_TIME))
    saved = await upsert_user_topics(
        port,
        user_id=owner_id,
        topics=["News", "events", "news.published", "unknown-topic"],
        allowed_topics=ALLOWED,
    )
    stored_uncommitted = (
        await db_session.execute(
            select(models.UserPushTopic.topics, models.UserPushTopic.updated_at).where(
                models.UserPushTopic.user_id == owner_id
            )
        )
    ).one()

    assert saved == ["news.published", "events.published"]
    assert stored_uncommitted.topics == ["news.published", "events.published"]
    assert stored_uncommitted.updated_at.replace(tzinfo=UTC) == INSERT_TIME
    assert len(port.statements) == 1
    insert_stmt = port.statements[0]
    assert isinstance(insert_stmt, SQLiteInsert)
    assert insert_stmt.table.name == "user_push_topics"
    insert_conflicts = [
        node
        for node in insert_stmt.get_children()
        if isinstance(node, SQLiteOnConflictDoUpdate)
    ]
    assert len(insert_conflicts) == 1
    assert insert_conflicts[0].inferred_target_elements == ["user_id"]
    assert len(insert_conflicts[0].update_values_to_set) == 2
    assert dict(insert_conflicts[0].update_values_to_set) == {
        "topics": ["news.published", "events.published"],
        "updated_at": INSERT_TIME,
    }

    await db_session.rollback()
    assert await db_session.get(models.UserPushTopic, owner_id) is None

    await upsert_user_topics(
        port,
        user_id=owner_id,
        topics=["news.published"],
        allowed_topics=ALLOWED,
    )
    await db_session.commit()
    loaded = await db_session.get(models.UserPushTopic, owner_id)
    assert loaded is not None

    monkeypatch.setattr(push_topics, "datetime", _FixedClock(UPDATE_TIME))
    with db_session.no_autoflush:
        updated = await upsert_user_topics(
            port,
            user_id=owner_id,
            topics=["events"],
            allowed_topics=ALLOWED,
        )
        stored_update = (
            await db_session.execute(
                select(
                    models.UserPushTopic.topics, models.UserPushTopic.updated_at
                ).where(models.UserPushTopic.user_id == owner_id)
            )
        ).one()

    assert updated == ["events.published"]
    assert stored_update.topics == ["events.published"]
    assert stored_update.updated_at.replace(tzinfo=UTC) == UPDATE_TIME
    assert loaded.topics == ["events.published"]
    assert loaded.updated_at == UPDATE_TIME
    assert not db_session.dirty
    assert len(port.statements) == 3
    update_stmt = port.statements[2]
    assert isinstance(update_stmt, SQLiteInsert)
    update_conflicts = [
        node
        for node in update_stmt.get_children()
        if isinstance(node, SQLiteOnConflictDoUpdate)
    ]
    assert len(update_conflicts) == 1
    assert update_conflicts[0].inferred_target_elements == ["user_id"]
    assert len(update_conflicts[0].update_values_to_set) == 2
    assert dict(update_conflicts[0].update_values_to_set) == {
        "topics": ["events.published"],
        "updated_at": UPDATE_TIME,
    }

    updated.append("system.release")
    assert loaded.topics == ["events.published"]

    monkeypatch.setattr(push_topics, "datetime", _FixedClock(CLEAR_TIME))
    with db_session.no_autoflush:
        cleared = await upsert_user_topics(
            port,
            user_id=owner_id,
            topics=[],
            allowed_topics=ALLOWED,
        )
        stored_clear = (
            await db_session.execute(
                select(
                    models.UserPushTopic.topics, models.UserPushTopic.updated_at
                ).where(models.UserPushTopic.user_id == owner_id)
            )
        ).one()

    assert cleared == []
    assert stored_clear.topics == []
    assert stored_clear.updated_at.replace(tzinfo=UTC) == CLEAR_TIME
    assert loaded.topics == []
    assert loaded.updated_at == CLEAR_TIME

    untouched = await db_session.get(models.UserPushTopic, neighbour_id)
    assert untouched is not None
    assert untouched.topics == ["system.release"]
    assert untouched.updated_at.replace(tzinfo=UTC) == NEIGHBOUR_TIME


async def test_upsert_user_topics_builds_postgresql_conflict_upsert(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner_id = uuid.uuid4()
    other_id = uuid.uuid4()
    owner_row = models.UserPushTopic(
        user_id=owner_id, topics=["system.release"], updated_at=PAST_TIME
    )
    other_row = models.UserPushTopic(
        user_id=other_id, topics=["system.release"], updated_at=PAST_TIME
    )
    port = _RecordingPostgreSQLSession(
        {
            "owner": owner_row,
            "other": other_row,
            "unrelated": models.User(),
        }
    )

    monkeypatch.setattr(push_topics, "datetime", _FixedClock(PG_TIME))
    saved = await upsert_user_topics(
        port,
        user_id=owner_id,
        topics=["events", "News", "events.published", "unknown-topic"],
        allowed_topics=ALLOWED,
    )

    assert saved == ["events.published", "news.published"]
    assert len(port.statements) == 1
    stmt = port.statements[0]
    assert isinstance(stmt, PGInsert)
    assert stmt.table.name == "user_push_topics"
    compiled = stmt.compile(dialect=PGDialect())
    assert len(compiled.params) == 5
    assert compiled.params["user_id"] == owner_id
    assert compiled.params["topics"] == ["events.published", "news.published"]
    assert compiled.params["updated_at"] == PG_TIME
    conflicts = [
        node for node in stmt.get_children() if isinstance(node, PGOnConflictDoUpdate)
    ]
    assert len(conflicts) == 1
    assert conflicts[0].inferred_target_elements == ["user_id"]
    assert len(conflicts[0].update_values_to_set) == 2
    assert dict(conflicts[0].update_values_to_set) == {
        "topics": ["events.published", "news.published"],
        "updated_at": PG_TIME,
    }
    assert owner_row.topics == ["events.published", "news.published"]
    assert owner_row.updated_at == PG_TIME
    assert other_row.topics == ["system.release"]
    assert other_row.updated_at == PAST_TIME

    saved.append("system.release")
    assert owner_row.topics == ["events.published", "news.published"]

    cleared = await upsert_user_topics(
        port,
        user_id=owner_id,
        topics=None,
        allowed_topics=ALLOWED,
    )
    assert cleared == []
    assert len(port.statements) == 2
    clear_stmt = port.statements[1]
    assert isinstance(clear_stmt, PGInsert)
    clear_compiled = clear_stmt.compile(dialect=PGDialect())
    assert clear_compiled.params["user_id"] == owner_id
    assert clear_compiled.params["topics"] == []
    assert clear_compiled.params["updated_at"] == PG_TIME
    assert owner_row.topics == []
    assert owner_row.updated_at == PG_TIME
