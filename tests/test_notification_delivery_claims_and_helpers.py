"""Tests for Web Push delivery claim batching, dialect checks, and defaults."""

from __future__ import annotations

import uuid
from collections.abc import Mapping, Sequence

import pytest
from sqlalchemy import create_engine
from sqlalchemy.sql import ClauseElement

import app.services.notifications.delivery as delivery
from app.models import PushSubscription
from app.services.webpush import WebPushResult


class _FakeDialect:
    def __init__(self, name: str) -> None:
        self.name = name


class _FakeBind:
    def __init__(self, name: str) -> None:
        self.dialect = _FakeDialect(name)


class _CapturingSession:
    def __init__(self, dialect_name: str = "postgresql") -> None:
        self._bind = _FakeBind(dialect_name)
        self.executed: list[ClauseElement] = []

    def get_bind(self) -> _FakeBind:
        return self._bind

    async def execute(self, statement: ClauseElement) -> None:
        self.executed.append(statement)


class _LedgerSession:
    """Run the release statements on an in-memory claim ledger."""

    def __init__(self, pairs: Sequence[tuple[uuid.UUID, uuid.UUID]]) -> None:
        self.connection = create_engine("sqlite://").connect()
        self.connection.exec_driver_sql(
            "CREATE TABLE notification_delivery_once (notification_id, subscription_id, channel)"
        )
        rows = [(*pair, delivery.WEB_PUSH_CHANNEL) for pair in pairs]
        rows.append((*pairs[0], "email"))
        for notification_id, subscription_id, channel in rows:
            self.connection.exec_driver_sql(
                "INSERT INTO notification_delivery_once VALUES (?, ?, ?)",
                (notification_id.hex, subscription_id.hex, channel),
            )
        self.removed_per_statement: list[int] = []

    async def execute(self, statement: ClauseElement) -> None:
        self.removed_per_statement.append(self.connection.execute(statement).rowcount)

    def remaining_channels(self) -> list[str]:
        rows = self.connection.exec_driver_sql(
            "SELECT channel FROM notification_delivery_once"
        )
        return [channel for (channel,) in rows]


@pytest.mark.asyncio
async def test_deliver_and_process_push_results_defaults_concurrency_to_fifty() -> None:
    recorded: list[
        tuple[list[PushSubscription], dict[str, object], str | None, int]
    ] = []

    async def fake_deliverer(
        subscriptions: Sequence[PushSubscription],
        payload: Mapping[str, object],
        *,
        topic: str | None,
        concurrency: int,
    ) -> list[WebPushResult]:
        recorded.append((list(subscriptions), dict(payload), topic, concurrency))
        return []

    outcome = await delivery.deliver_and_process_push_results(
        [],
        {"title": "Announcement"},
        topic=None,
        deliverer=fake_deliverer,
    )

    assert outcome == []
    assert recorded == [([], {"title": "Announcement"}, None, 50)]


@pytest.mark.asyncio
async def test_claim_web_push_deliveries_rejects_unsupported_dialect() -> None:
    db = _CapturingSession(dialect_name="mysql")

    with pytest.raises(RuntimeError) as exc_info:
        await delivery._claim_web_push_deliveries(db, [(uuid.uuid4(), uuid.uuid4())])

    assert str(exc_info.value) == (
        "Web Push delivery claims require PostgreSQL or SQLite"
    )
    assert db.executed == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("cap", "removed_per_statement"), [(1, [1, 1, 1, 1, 1]), (12, [4, 1])]
)
async def test_release_web_push_claims_removes_only_web_push_rows_in_batches(
    monkeypatch: pytest.MonkeyPatch, cap: int, removed_per_statement: list[int]
) -> None:
    pairs = [(uuid.uuid4(), uuid.uuid4()) for _ in range(5)]
    db = _LedgerSession(pairs)
    # Each pair spends three bind parameters; at least one pair goes per statement.
    monkeypatch.setattr(delivery, "_MAX_BIND_PARAMETERS", cap)

    await delivery._release_web_push_claims(db, pairs)

    assert db.removed_per_statement == removed_per_statement
    assert db.remaining_channels() == ["email"]
