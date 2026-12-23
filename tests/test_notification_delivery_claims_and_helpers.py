"""Tests for Web Push delivery claim batching, dialect checks, and defaults."""

from __future__ import annotations

import uuid
from collections.abc import Mapping, Sequence

import pytest
from sqlalchemy.sql import ClauseElement
from sqlalchemy.sql.dml import Delete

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


def _extract_deleted_claims(
    statement: ClauseElement,
) -> list[tuple[uuid.UUID, uuid.UUID, str]]:
    assert isinstance(statement, Delete)
    compiled = statement.compile()
    assert compiled.params is not None
    (raw_values,) = compiled.params.values()
    assert isinstance(raw_values, list | tuple)
    return [
        (
            uuid.UUID(str(notification_id)),
            uuid.UUID(str(subscription_id)),
            str(channel),
        )
        for notification_id, subscription_id, channel in raw_values
    ]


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
async def test_release_web_push_claims_batches_at_least_one_pair_when_cap_is_tiny(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pairs = [(uuid.uuid4(), uuid.uuid4()) for _ in range(2)]
    db = _CapturingSession()
    monkeypatch.setattr(delivery, "_MAX_BIND_PARAMETERS", 1)

    await delivery._release_web_push_claims(db, pairs)

    batches = [_extract_deleted_claims(statement) for statement in db.executed]
    assert [len(batch) for batch in batches] == [1, 1]
    assert batches == [
        [(notification_id, subscription_id, delivery.WEB_PUSH_CHANNEL)]
        for notification_id, subscription_id in pairs
    ]


@pytest.mark.asyncio
async def test_release_web_push_claims_uses_three_bind_parameters_per_pair(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pairs = [(uuid.uuid4(), uuid.uuid4()) for _ in range(5)]
    db = _CapturingSession()
    monkeypatch.setattr(delivery, "_MAX_BIND_PARAMETERS", 12)

    await delivery._release_web_push_claims(db, pairs)

    batches = [_extract_deleted_claims(statement) for statement in db.executed]
    assert [len(batch) for batch in batches] == [4, 1]
    assert batches == [
        [
            (notification_id, subscription_id, delivery.WEB_PUSH_CHANNEL)
            for notification_id, subscription_id in pairs[:4]
        ],
        [
            (notification_id, subscription_id, delivery.WEB_PUSH_CHANNEL)
            for notification_id, subscription_id in pairs[4:]
        ],
    ]
