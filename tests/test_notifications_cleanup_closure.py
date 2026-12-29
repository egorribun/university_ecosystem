"""Closure tests for notification retention cleanup branches."""

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from sqlalchemy import select, update
from sqlalchemy.dialects import postgresql

from app.models import Notification, NotificationDelivery
from app.services.notifications import cleanup
from app.services.notifications.cleanup import cleanup_stale_notifications
from tests.helpers.log_events import captured_log_events


async def test_cleanup_stale_notifications_uses_default_batch_size(monkeypatch):
    db = AsyncMock()
    db.get_bind = MagicMock()
    db.get_bind.return_value.dialect.name = "sqlite"
    scalar_result = MagicMock()
    scalar_result.all.return_value = []
    db.scalars = AsyncMock(return_value=scalar_result)
    settings = SimpleNamespace(
        notifications_retention_days=30,
        notifications_retention_batch_size=0,
    )
    monkeypatch.setattr("app.services.notifications.cleanup.settings", settings)

    result = await cleanup_stale_notifications(
        db=db,
        retention_days=30,
        now=datetime.now(UTC),
    )

    assert result == (0, 0)
    assert db.scalars.await_count == 3


async def test_cleanup_stale_notifications_uses_settings_and_owned_session(monkeypatch):
    db = AsyncMock()
    db.get_bind = MagicMock()
    db.get_bind.return_value.dialect.name = "sqlite"
    scalar_result = MagicMock()
    scalar_result.all.return_value = []
    db.scalars = AsyncMock(return_value=scalar_result)
    settings = SimpleNamespace(
        notifications_retention_days=30,
        notifications_retention_batch_size=10,
    )
    monkeypatch.setattr("app.services.notifications.cleanup.settings", settings)
    session_factory = MagicMock()
    session_factory.return_value.__aenter__ = AsyncMock(return_value=db)
    session_factory.return_value.__aexit__ = AsyncMock(return_value=None)

    with patch("app.services.notifications.cleanup._async_session", session_factory):
        result = await cleanup_stale_notifications(
            now=datetime.now(UTC),
        )

    assert result == (0, 0)
    assert db.commit.await_count == 3


async def test_cleanup_stale_notifications_deletes_delivery_and_notification_batches(
    monkeypatch,
):
    db = AsyncMock()
    db.get_bind = MagicMock()
    db.get_bind.return_value.dialect.name = "sqlite"
    delivery_ids = MagicMock()
    delivery_id = uuid4()
    delivery_ids.all.return_value = [delivery_id]
    no_delivery_ids = MagicMock()
    no_delivery_ids.all.return_value = []
    notification_ids = MagicMock()
    notification_id = uuid4()
    notification_ids.all.return_value = [notification_id]
    no_notification_ids = MagicMock()
    no_notification_ids.all.return_value = []
    db.scalars = AsyncMock(
        side_effect=[
            delivery_ids,
            no_delivery_ids,
            notification_ids,
            no_notification_ids,
            no_notification_ids,
        ]
    )
    db.execute = AsyncMock(side_effect=[MagicMock(rowcount=2), MagicMock(rowcount=3)])
    monkeypatch.setattr(
        "app.services.notifications.cleanup.settings",
        SimpleNamespace(
            notifications_retention_days=30,
            notifications_retention_batch_size=1,
        ),
    )

    result = await cleanup_stale_notifications(db=db, now=datetime.now(UTC))

    assert result == (3, 2)
    assert db.execute.await_count == 2
    delivery_delete, notification_delete = (
        call.args[0] for call in db.execute.await_args_list
    )
    assert [delivery_id] in delivery_delete.compile().params.values()
    assert [notification_id] in notification_delete.compile().params.values()
    assert db.commit.await_count == 5


async def test_cleanup_stale_notifications_skips_non_positive_retention():
    db = AsyncMock()
    db.get_bind = MagicMock()
    db.get_bind.return_value.dialect.name = "sqlite"

    result = await cleanup_stale_notifications(db=db, retention_days=0)

    assert result == (0, 0)
    db.scalars.assert_not_awaited()


@pytest.mark.parametrize("dialect", ["postgresql", "sqlite"])
async def test_orphan_visibility_guard_is_rechecked_in_select_and_delete(dialect):
    db = AsyncMock()
    db.get_bind = MagicMock()
    db.get_bind.return_value.dialect.name = dialect
    empty = MagicMock()
    empty.all.return_value = []
    candidate = MagicMock()
    candidate.all.return_value = [uuid4()]
    db.scalars.side_effect = [empty, empty, candidate, empty]
    db.execute.return_value = MagicMock(rowcount=1)

    await cleanup_stale_notifications(db=db, retention_days=30, now=datetime.now(UTC))

    statements = [
        db.scalars.await_args_list[2].args[0],
        db.execute.await_args.args[0],
    ]
    for statement in statements:
        compiled = statement.compile()
        sql = str(compiled)
        assert "NOT (EXISTS" in sql
        if dialect == "postgresql":
            assert "pg_catalog.row_security_active(" in sql
            assert "IS false" in sql
            assert "notifications" in compiled.params.values()
        else:
            assert "row_security_active" not in sql


async def test_unsupported_retention_dialect_fails_before_database_work():
    db = AsyncMock()
    db.get_bind = MagicMock()
    db.get_bind.return_value.dialect.name = "unknown"

    with pytest.raises(RuntimeError, match="PostgreSQL or SQLite"):
        await cleanup_stale_notifications(db=db, retention_days=30)

    db.scalars.assert_not_awaited()
    db.execute.assert_not_awaited()
    db.commit.assert_not_awaited()


async def test_retention_removes_only_what_is_older_than_the_window_and_reports_it(
    db_session, user_factory, monkeypatch
):
    now = datetime(2027, 3, 31, 12, 0, tzinfo=UTC)
    cutoff = datetime(2027, 3, 1, 12, 0, tzinfo=UTC)
    older = cutoff - timedelta(seconds=1)
    user = await user_factory()

    def _notification(**values):
        return Notification(
            id=uuid4(), user_id=user.id, title="t", body="b", type="system", **values
        )

    read_old = _notification(created_at=older, read=True)
    opened_old = _notification(created_at=older, read=False, read_at=older)
    unread_old = _notification(created_at=older, read=False)
    read_on_the_boundary = _notification(created_at=cutoff, read=True)
    db_session.add_all([read_old, opened_old, unread_old, read_on_the_boundary])
    attempts = [
        NotificationDelivery(
            id=uuid4(),
            notification_id=unread_old.id,
            notification_created_at=older,
            channel="push",
            status="delivered",
            attempted_at=attempted_at,
        )
        for attempted_at in (older, older - timedelta(days=1), cutoff)
    ]
    db_session.add_all(attempts)
    kept_notifications = {unread_old.id, read_on_the_boundary.id}
    kept_attempt = attempts[2].id
    await db_session.commit()
    monkeypatch.setattr(cleanup.settings, "notifications_retention_batch_size", 1)

    with captured_log_events(cleanup) as events:
        result = await cleanup_stale_notifications(
            db=db_session, retention_days=30, now=now
        )

    assert result == (2, 2)
    remaining = (await db_session.scalars(select(Notification.id))).all()
    assert set(remaining) == kept_notifications
    assert (await db_session.scalars(select(NotificationDelivery.id))).all() == [
        kept_attempt
    ]
    assert [
        (event["event"], event["log_level"], event["positional_args"])
        for event in events
    ] == [
        (
            "Removed %s notifications and %s deliveries older than %s days",
            "info",
            (2, 2, 30),
        )
    ]


@pytest.mark.parametrize("configured", [0, -5, None])
async def test_unusable_batch_size_falls_back_to_five_hundred(monkeypatch, configured):
    db = AsyncMock()
    db.get_bind = MagicMock()
    db.get_bind.return_value.dialect.name = "sqlite"
    empty = MagicMock()
    empty.all.return_value = []
    db.scalars = AsyncMock(return_value=empty)
    monkeypatch.setattr(
        "app.services.notifications.cleanup.settings",
        SimpleNamespace(notifications_retention_batch_size=configured),
    )

    await cleanup_stale_notifications(db=db, retention_days=30)

    for call in db.scalars.await_args_list:
        assert 500 in call.args[0].compile().params.values()


async def test_batch_deletes_recheck_cutoff_for_postgresql():
    db = AsyncMock()
    db.get_bind = MagicMock()
    db.get_bind.return_value.dialect.name = "postgresql"
    delivery_id = uuid4()
    notification_id = uuid4()
    delivery_batch = MagicMock()
    delivery_batch.all.return_value = [delivery_id]
    notification_batch = MagicMock()
    notification_batch.all.return_value = [notification_id]
    empty_batch = MagicMock()
    empty_batch.all.return_value = []
    db.scalars = AsyncMock(
        side_effect=[
            delivery_batch,
            empty_batch,
            notification_batch,
            empty_batch,
            empty_batch,
        ]
    )
    db.execute = AsyncMock(side_effect=[MagicMock(rowcount=1), MagicMock(rowcount=1)])
    now = datetime(2027, 3, 31, 12, 0, tzinfo=UTC)
    retention_days = 30
    cutoff = now - timedelta(days=retention_days)

    await cleanup_stale_notifications(
        db=db,
        retention_days=retention_days,
        now=now,
    )

    assert db.execute.await_count == 2
    delivery_delete, notification_delete = (
        call.args[0] for call in db.execute.await_args_list
    )
    pg_dialect = postgresql.dialect()
    delivery_compiled = delivery_delete.compile(dialect=pg_dialect)
    notification_compiled = notification_delete.compile(dialect=pg_dialect)

    assert "notification_deliveries.attempted_at < " in str(delivery_compiled)
    assert cutoff in delivery_compiled.params.values()
    assert "notifications.created_at < " in str(notification_compiled)
    assert cutoff in notification_compiled.params.values()


async def test_retention_batch_deletes_preserve_rows_moved_to_cutoff_after_selection(
    db_session, user_factory, monkeypatch
):
    now = datetime(2027, 3, 31, 12, 0, tzinfo=UTC)
    retention_days = 30
    cutoff = now - timedelta(days=retention_days)
    older = cutoff - timedelta(seconds=1)
    user = await user_factory()

    def _notification(**values):
        return Notification(
            id=uuid4(), user_id=user.id, title="t", body="b", type="system", **values
        )

    old_notification = _notification(read=True, created_at=older)
    delivery_parent = _notification(created_at=cutoff)
    old_delivery = NotificationDelivery(
        id=uuid4(),
        notification_id=delivery_parent.id,
        notification_created_at=cutoff,
        channel="push",
        status="delivered",
        attempted_at=older,
    )
    old_notification_id = old_notification.id
    delivery_parent_id = delivery_parent.id
    old_delivery_id = old_delivery.id
    db_session.add_all([old_notification, delivery_parent, old_delivery])
    await db_session.commit()

    real_execute = db_session.execute
    moved_tables: set[str] = set()

    async def _move_to_cutoff_before_delete(statement, *args, **kwargs):
        if getattr(statement, "is_delete", False):
            table_name = statement.table.name
            if (
                table_name == "notification_deliveries"
                and table_name not in moved_tables
            ):
                moved_tables.add(table_name)
                await real_execute(
                    update(NotificationDelivery)
                    .where(NotificationDelivery.id == old_delivery_id)
                    .values(attempted_at=cutoff)
                )
            elif table_name == "notifications" and table_name not in moved_tables:
                moved_tables.add(table_name)
                await real_execute(
                    update(Notification)
                    .where(Notification.id == old_notification_id)
                    .values(created_at=cutoff)
                )
        return await real_execute(statement, *args, **kwargs)

    monkeypatch.setattr(db_session, "execute", _move_to_cutoff_before_delete)

    result = await cleanup_stale_notifications(
        db=db_session,
        retention_days=retention_days,
        now=now,
    )

    assert moved_tables == {"notification_deliveries", "notifications"}
    assert result == (0, 0)
    remaining_notifications = (await db_session.scalars(select(Notification.id))).all()
    assert {old_notification_id, delivery_parent_id} <= set(remaining_notifications)
    remaining_deliveries = (
        await db_session.scalars(select(NotificationDelivery.id))
    ).all()
    assert old_delivery_id in remaining_deliveries
