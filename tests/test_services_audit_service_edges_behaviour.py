"""Edge behaviour tests for audit chain heads, verification, and marking."""

from __future__ import annotations

import hmac
import json
import sys
from collections.abc import AsyncIterator, Mapping, Sequence
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta, timezone
from hashlib import sha256
from types import SimpleNamespace
from uuid import UUID

import pytest
from sqlalchemy import (
    BigInteger,
    Column,
    MetaData,
    String,
    Table,
    delete,
    insert,
    select,
    update,
)
from sqlalchemy.ext.asyncio import (
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.sql import Select
from sqlalchemy.sql.base import Executable
from sqlalchemy.sql.dml import Insert

import app.services.audit_service as _p2_audit_module
from app.core.db.base import Base
from app.models.domain_events import AuditChainHead, StoredEvent
from app.services import audit_service
from app.services.audit_service import (
    AuditHeadFault,
    AuditHeadProblem,
    AuditMarkOutcome,
    SecureAuditService,
)
from tests.helpers.log_events import captured_log_events

_P1_SIGNING_INPUT = b"example-audit-test-input"
_P1_ZERO_HASH = "0" * 64
_P1_EVENT_TIME = datetime(2025, 4, 10, 8, 30, tzinfo=UTC)
_P1_NEXT_TIME = datetime(2025, 4, 10, 9, 45, tzinfo=UTC)


def _p1_service() -> SecureAuditService:
    return SecureAuditService(signing_key=_P1_SIGNING_INPUT)


def _p1_as_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


def _p1_head_signature(chain: tuple[str, str], link: tuple[int, str]) -> str:
    payload = json.dumps(
        {
            "purpose": "audit-chain-head",
            "version": 1,
            "aggregate_type": chain[0],
            "aggregate_id": chain[1],
            "sequence": link[0],
            "hash": link[1],
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode()
    digest = hmac.new(_P1_SIGNING_INPUT, payload, sha256).hexdigest()
    return f"h1:{digest}"


def _p1_event_hash(prev_hash: str, canonical: str, timestamp_iso: str) -> str:
    data = f"{prev_hash}|{canonical}|{timestamp_iso}"
    return hmac.new(_P1_SIGNING_INPUT, data.encode(), sha256).hexdigest()


@asynccontextmanager
async def _p1_sqlite_session() -> AsyncIterator[AsyncSession]:
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(
                lambda sync_conn: Base.metadata.create_all(
                    sync_conn,
                    tables=[StoredEvent.__table__, AuditChainHead.__table__],
                )
            )
        session_maker = async_sessionmaker(engine, expire_on_commit=False)
        async with session_maker() as session:
            yield session
    finally:
        await engine.dispose()


async def _p1_marks(
    session: AsyncSession,
) -> dict[tuple[str, str], tuple[int, str, str]]:
    rows = await session.execute(select(AuditChainHead))
    return {
        (row.aggregate_type, row.aggregate_id): (
            row.last_sequence,
            row.last_hash,
            row.signature,
        )
        for row in rows.scalars().all()
    }


async def test_head_query_ignores_matching_event_in_other_chains() -> None:
    service = _p1_service()
    async with _p1_sqlite_session() as session:
        event_a = await service.record_domain_event(
            session,
            event_type="ORDER_CREATED",
            aggregate_type="order",
            aggregate_id="chain-a",
            payload={"step": 1},
            created_at=_P1_EVENT_TIME,
        )
        target_hash = event_a.hash
        await session.execute(delete(StoredEvent).where(StoredEvent.id == event_a.id))
        session.add_all(
            [
                StoredEvent(
                    event_type="ORDER_CREATED",
                    aggregate_type="order",
                    aggregate_id="chain-b",
                    payload={"step": 1},
                    metadata_={"actor_id": None, "_audit_signature_version": 2},
                    version=1,
                    sequence_number=1,
                    prev_hash=_P1_ZERO_HASH,
                    hash=target_hash,
                    created_at=_P1_EVENT_TIME,
                ),
                StoredEvent(
                    event_type="INVOICE_CREATED",
                    aggregate_type="invoice",
                    aggregate_id="chain-a",
                    payload={"step": 1},
                    metadata_={"actor_id": None, "_audit_signature_version": 2},
                    version=1,
                    sequence_number=1,
                    prev_hash=_P1_ZERO_HASH,
                    hash=target_hash,
                    created_at=_P1_EVENT_TIME,
                ),
            ]
        )
        await session.flush()

        heads = await service._read_heads(session, "order", ["chain-a"])
        assert list(heads.keys()) == ["chain-a"]
        head = heads["chain-a"]
        assert head.held is False
        assert head.newest is None
        assert head.overtaken is False

        report = await service.verify_chains(session, "order", "chain-a")
        assert not report.is_valid
        assert report.chain_failures == ()
        assert [(problem.chain, problem.fault) for problem in report.head_problems] == [
            (("order", "chain-a"), AuditHeadFault.SHORTENED)
        ]
        assert "(newest record: none)" in report.head_problems[0].message


async def test_read_heads_returns_only_requested_chain_ids() -> None:
    service = _p1_service()
    async with _p1_sqlite_session() as session:
        event_a = await service.record_domain_event(
            session,
            event_type="ORDER_CREATED",
            aggregate_type="order",
            aggregate_id="a",
            payload={"label": "alpha"},
            created_at=_P1_EVENT_TIME,
        )
        await service.record_domain_event(
            session,
            event_type="ORDER_CREATED",
            aggregate_type="order",
            aggregate_id="b",
            payload={"label": "beta"},
            created_at=_P1_EVENT_TIME,
        )
        await service.record_domain_event(
            session,
            event_type="INVOICE_CREATED",
            aggregate_type="invoice",
            aggregate_id="a",
            payload={"label": "other-type"},
            created_at=_P1_EVENT_TIME,
        )

        heads = await service._read_heads(session, "order", ["a"])
        assert set(heads.keys()) == {"a"}
        row = heads["a"]
        assert (
            row.aggregate_type,
            row.aggregate_id,
            row.last_sequence,
            row.last_hash,
        ) == ("order", "a", 1, event_a.hash)
        assert row.held is True
        assert row.newest == 1
        assert row.overtaken is False
        assert await service._read_heads(session, "order", []) == {}


async def test_lost_marks_returns_only_requested_marked_chains() -> None:
    service = _p1_service()
    async with _p1_sqlite_session() as session:
        await service.record_domain_event(
            session,
            event_type="ORDER_CREATED",
            aggregate_type="order",
            aggregate_id="a",
            payload={"label": "alpha"},
            created_at=_P1_EVENT_TIME,
        )
        await service.record_domain_event(
            session,
            event_type="ORDER_CREATED",
            aggregate_type="order",
            aggregate_id="b",
            payload={"label": "beta"},
            created_at=_P1_EVENT_TIME,
        )
        await service.record_domain_event(
            session,
            event_type="INVOICE_CREATED",
            aggregate_type="invoice",
            aggregate_id="a",
            payload={"label": "other-type"},
            created_at=_P1_EVENT_TIME,
        )
        unmarked = service._chained_event(
            _P1_ZERO_HASH,
            1,
            marked=False,
            event_type="ORDER_CREATED",
            aggregate_type="order",
            aggregate_id="unmarked",
            payload={"label": "legacy"},
            actor_id=None,
            created_at=_P1_EVENT_TIME,
        )
        outbox_only = StoredEvent(
            event_type="ORDER_NOTIFY",
            aggregate_type="order",
            aggregate_id="outbox-only",
            payload={"label": "notify"},
            metadata_={"_audit_head_mark": 1},
            created_at=_P1_EVENT_TIME,
        )
        session.add_all([unmarked, outbox_only])
        await session.execute(delete(AuditChainHead))
        await session.flush()

        assert await service._lost_marks(session, "order", ["a"]) == {"a"}
        assert await service._lost_marks(
            session, "order", ["a", "unmarked", "outbox-only"]
        ) == {"a"}
        assert await service._lost_marks(session, "order", []) == set()


async def test_store_heads_upserts_row(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = _p1_service()
    async with _p1_sqlite_session() as session:
        first = service._chained_event(
            _P1_ZERO_HASH,
            1,
            marked=True,
            event_type="ORDER_CREATED",
            aggregate_type="order",
            aggregate_id="h-1",
            payload={"step": 1},
            actor_id=None,
            created_at=_P1_EVENT_TIME,
        )
        assert first.hash is not None
        first_hash = first.hash
        second = service._chained_event(
            first_hash,
            2,
            marked=True,
            event_type="ORDER_UPDATED",
            aggregate_type="order",
            aggregate_id="h-1",
            payload={"step": 2},
            actor_id=None,
            created_at=_P1_NEXT_TIME,
        )
        assert second.hash is not None
        second_hash = second.hash
        session.add_all([first, second])
        await session.flush()

        captured: list[Executable] = []
        real_execute = session.execute

        async def _recording_execute(
            statement: Executable,
            params: Sequence[Mapping[str, object]] | Mapping[str, object] | None = None,
        ) -> object:
            captured.append(statement)
            return await real_execute(statement, params)

        with monkeypatch.context() as patch:
            patch.setattr(session, "execute", _recording_execute)
            await service._store_heads(session, [])
            assert captured == []
            await service._store_heads(session, [first])

        assert len(captured) == 1

        session.expire_all()
        assert await _p1_marks(session) == {
            ("order", "h-1"): (
                1,
                first_hash,
                _p1_head_signature(("order", "h-1"), (1, first_hash)),
            )
        }

        await session.refresh(second)
        await service._store_heads(session, [second])

        session.expire_all()
        assert await _p1_marks(session) == {
            ("order", "h-1"): (
                2,
                second_hash,
                _p1_head_signature(("order", "h-1"), (2, second_hash)),
            )
        }


def test_chained_event_preserves_none_and_uuid_actor_id() -> None:
    service = _p1_service()
    agg_id = UUID(int=101)
    actor_id = UUID(int=202)
    naive_time = datetime(2025, 4, 10, 9, 45)

    without_actor = service._chained_event(
        _P1_ZERO_HASH,
        1,
        marked=True,
        event_type="ORDER_CREATED",
        aggregate_type="order",
        aggregate_id=agg_id,
        payload={"item": "book"},
        actor_id=None,
        subject="orders.created",
        version=2,
        created_at=_P1_EVENT_TIME,
    )
    assert without_actor.metadata_ is not None
    assert "actor_id" in without_actor.metadata_
    assert without_actor.metadata_["actor_id"] is None
    assert without_actor.metadata_["_audit_signature_version"] == 2
    assert without_actor.metadata_["_audit_head_mark"] == 1
    assert without_actor.aggregate_id == str(agg_id)
    assert without_actor.aggregate_id_uuid == agg_id
    assert without_actor.subject == "orders.created"
    assert without_actor.version == 2
    assert without_actor.status == "pending"
    assert without_actor.sequence_number == 1
    assert without_actor.prev_hash == _P1_ZERO_HASH
    assert without_actor.created_at == _P1_EVENT_TIME
    canonical_first = service.canonicalize_event_payload(
        aggregate_type="order",
        aggregate_id=str(agg_id),
        event_type="ORDER_CREATED",
        payload={"item": "book"},
        version=2,
        metadata=without_actor.metadata_,
    )
    assert without_actor.hash == _p1_event_hash(
        _P1_ZERO_HASH, canonical_first, _P1_EVENT_TIME.isoformat()
    )

    with_actor = service._chained_event(
        without_actor.hash,
        2,
        marked=False,
        event_type="ORDER_UPDATED",
        aggregate_type="order",
        aggregate_id="external-ref",
        payload={"item": "pen"},
        actor_id=actor_id,
        created_at=naive_time,
    )
    assert with_actor.metadata_ is not None
    assert with_actor.metadata_["actor_id"] == str(actor_id)
    assert "_audit_head_mark" not in with_actor.metadata_
    assert with_actor.aggregate_id == "external-ref"
    assert with_actor.aggregate_id_uuid is None
    assert with_actor.created_at == _P1_NEXT_TIME
    assert with_actor.created_at.tzinfo is UTC
    canonical_second = service.canonicalize_event_payload(
        aggregate_type="order",
        aggregate_id="external-ref",
        event_type="ORDER_UPDATED",
        payload={"item": "pen"},
        version=1,
        metadata=with_actor.metadata_,
    )
    assert with_actor.hash == _p1_event_hash(
        without_actor.hash, canonical_second, _P1_NEXT_TIME.isoformat()
    )


async def test_record_domain_event_preserves_explicit_created_at() -> None:
    service = _p1_service()
    agg_id = UUID(int=151)
    actor_id = UUID(int=152)

    async with _p1_sqlite_session() as session:
        first = await service.record_domain_event(
            session,
            event_type="ORDER_PLACED",
            aggregate_type="order",
            aggregate_id=agg_id,
            payload={"quantity": 3},
            actor_id=actor_id,
            subject="orders.placed",
            version=2,
            created_at=_P1_EVENT_TIME,
        )
        assert _p1_as_utc(first.created_at) == _P1_EVENT_TIME
        assert first.created_at.tzinfo is UTC

        second = await service.record_domain_event(
            session,
            event_type="ORDER_CONFIRMED",
            aggregate_type="order",
            aggregate_id=agg_id,
            payload={"quantity": 3},
            actor_id=None,
            created_at=_P1_NEXT_TIME,
        )
        assert _p1_as_utc(second.created_at) == _P1_NEXT_TIME
        assert second.created_at.tzinfo is UTC

        session.expire_all()
        rows = (
            (
                await session.execute(
                    select(StoredEvent).where(StoredEvent.aggregate_id == str(agg_id))
                )
            )
            .scalars()
            .all()
        )
        by_seq = {row.sequence_number: row for row in rows}
        assert set(by_seq.keys()) == {1, 2}

        stored_first = by_seq[1]
        assert _p1_as_utc(stored_first.created_at) == _P1_EVENT_TIME
        assert stored_first.prev_hash == _P1_ZERO_HASH
        assert stored_first.payload == {"quantity": 3}
        assert stored_first.subject == "orders.placed"
        assert stored_first.version == 2
        assert stored_first.metadata_ is not None
        assert stored_first.metadata_["actor_id"] == str(actor_id)
        assert stored_first.metadata_["_audit_head_mark"] == 1
        canonical_first = service.canonicalize_event_payload(
            aggregate_type="order",
            aggregate_id=str(agg_id),
            event_type="ORDER_PLACED",
            payload={"quantity": 3},
            version=2,
            metadata=stored_first.metadata_,
        )
        assert stored_first.hash == _p1_event_hash(
            _P1_ZERO_HASH, canonical_first, _P1_EVENT_TIME.isoformat()
        )

        stored_second = by_seq[2]
        assert _p1_as_utc(stored_second.created_at) == _P1_NEXT_TIME
        assert stored_second.prev_hash == stored_first.hash
        assert stored_second.metadata_ is not None
        assert "actor_id" in stored_second.metadata_
        assert stored_second.metadata_["actor_id"] is None
        assert stored_second.metadata_["_audit_head_mark"] == 1
        canonical_second = service.canonicalize_event_payload(
            aggregate_type="order",
            aggregate_id=str(agg_id),
            event_type="ORDER_CONFIRMED",
            payload={"quantity": 3},
            version=1,
            metadata=stored_second.metadata_,
        )
        assert stored_second.hash == _p1_event_hash(
            stored_first.hash, canonical_second, _P1_NEXT_TIME.isoformat()
        )

        assert await _p1_marks(session) == {
            ("order", str(agg_id)): (
                2,
                stored_second.hash,
                _p1_head_signature(("order", str(agg_id)), (2, stored_second.hash)),
            )
        }


async def test_record_domain_event_non_utc_offset_verifies_after_reload() -> None:
    service = _p1_service()
    agg_id = UUID(int=153)
    offset_time = datetime(2025, 4, 10, 11, 30, tzinfo=timezone(timedelta(hours=3)))

    async with _p1_sqlite_session() as session:
        await service.record_domain_event(
            session,
            event_type="ORDER_PLACED",
            aggregate_type="order",
            aggregate_id=agg_id,
            payload={"quantity": 1},
            created_at=offset_time,
        )
        await session.flush()
        await session.commit()
        session.expire_all()

        report = await service.verify_chains(session, "order", str(agg_id))
        assert report.is_valid is True
        assert report.broken_chains == 0
        assert report.chain_failures == ()
        assert report.head_problems == ()


async def test_record_domain_events_batch_with_no_actor_marks_only_healthy() -> None:
    service = _p1_service()
    missing_id = UUID(int=301)
    fresh_id = UUID(int=302)

    async with _p1_sqlite_session() as session:
        seed = await service.record_domain_event(
            session,
            event_type="ORDER_CREATED",
            aggregate_type="order",
            aggregate_id=missing_id,
            payload={"kind": "seed", "amount": 5},
            created_at=_P1_EVENT_TIME,
        )
        await session.execute(delete(AuditChainHead))
        await session.flush()

        with captured_log_events(audit_service) as logged:
            await service.record_domain_events(
                session,
                event_type="ORDER_BATCH",
                aggregate_type="order",
                events=[
                    (missing_id, {"kind": "missing", "amount": 10}),
                    (fresh_id, {"kind": "fresh", "amount": 25}),
                ],
                actor_id=None,
            )

        assert [
            (entry["event"], entry["log_level"], entry["positional_args"])
            for entry in logged
        ] == [
            (
                "Audit chain head mark not moved (%s): %s/%s",
                "error",
                (AuditHeadFault.MISSING, "order", str(missing_id)),
            )
        ]

        session.expire_all()
        rows = (await session.execute(select(StoredEvent))).scalars().all()
        by_key = {(row.aggregate_id, row.sequence_number): row for row in rows}
        assert set(by_key.keys()) == {
            (str(missing_id), 1),
            (str(missing_id), 2),
            (str(fresh_id), 1),
        }

        missing_event = by_key[(str(missing_id), 2)]
        assert missing_event.prev_hash == seed.hash
        assert missing_event.payload == {"kind": "missing", "amount": 10}
        assert missing_event.metadata_ is not None
        assert "actor_id" in missing_event.metadata_
        assert missing_event.metadata_["actor_id"] is None
        assert missing_event.metadata_["_audit_signature_version"] == 2
        assert "_audit_head_mark" not in missing_event.metadata_

        fresh_event = by_key[(str(fresh_id), 1)]
        assert fresh_event.prev_hash == _P1_ZERO_HASH
        assert fresh_event.payload == {"kind": "fresh", "amount": 25}
        assert fresh_event.metadata_ is not None
        assert "actor_id" in fresh_event.metadata_
        assert fresh_event.metadata_["actor_id"] is None
        assert fresh_event.metadata_["_audit_signature_version"] == 2
        assert fresh_event.metadata_["_audit_head_mark"] == 1

        assert await _p1_marks(session) == {
            ("order", str(fresh_id)): (
                1,
                fresh_event.hash,
                _p1_head_signature(("order", str(fresh_id)), (1, fresh_event.hash)),
            )
        }


async def test_record_domain_events_batch_with_actor_persists_fields() -> None:
    service = _p1_service()
    actor_id = UUID(int=400)
    missing_id = UUID(int=401)
    healthy_id = UUID(int=402)

    async with _p1_sqlite_session() as session:
        missing_seed = await service.record_domain_event(
            session,
            event_type="ORDER_CREATED",
            aggregate_type="order",
            aggregate_id=missing_id,
            payload={"kind": "seed-missing"},
            created_at=_P1_EVENT_TIME,
        )
        healthy_seed = await service.record_domain_event(
            session,
            event_type="ORDER_CREATED",
            aggregate_type="order",
            aggregate_id=healthy_id,
            payload={"kind": "seed-healthy"},
            created_at=_P1_EVENT_TIME,
        )
        await session.execute(
            delete(AuditChainHead).where(AuditChainHead.aggregate_id == str(missing_id))
        )
        await session.flush()

        with captured_log_events(audit_service) as logged:
            await service.record_domain_events(
                session,
                event_type="ORDER_BATCH",
                aggregate_type="order",
                events=[
                    (missing_id, {"kind": "missing-with-actor", "amount": 30}),
                    (healthy_id, {"kind": "healthy-with-actor", "amount": 45}),
                ],
                actor_id=actor_id,
            )
            await service.record_domain_events(
                session,
                event_type="ORDER_BATCH",
                aggregate_type="order",
                events=[],
                actor_id=actor_id,
            )

        assert [
            (entry["event"], entry["log_level"], entry["positional_args"])
            for entry in logged
        ] == [
            (
                "Audit chain head mark not moved (%s): %s/%s",
                "error",
                (AuditHeadFault.MISSING, "order", str(missing_id)),
            )
        ]

        session.expire_all()
        rows = (await session.execute(select(StoredEvent))).scalars().all()
        by_key = {(row.aggregate_id, row.sequence_number): row for row in rows}
        assert set(by_key.keys()) == {
            (str(missing_id), 1),
            (str(missing_id), 2),
            (str(healthy_id), 1),
            (str(healthy_id), 2),
        }

        missing_event = by_key[(str(missing_id), 2)]
        assert missing_event.prev_hash == missing_seed.hash
        assert missing_event.payload == {"kind": "missing-with-actor", "amount": 30}
        assert missing_event.metadata_ is not None
        assert missing_event.metadata_["actor_id"] == str(actor_id)
        assert missing_event.metadata_["_audit_signature_version"] == 2
        assert "_audit_head_mark" not in missing_event.metadata_

        healthy_event = by_key[(str(healthy_id), 2)]
        assert healthy_event.prev_hash == healthy_seed.hash
        assert healthy_event.payload == {"kind": "healthy-with-actor", "amount": 45}
        assert healthy_event.metadata_ is not None
        assert healthy_event.metadata_["actor_id"] == str(actor_id)
        assert healthy_event.metadata_["_audit_signature_version"] == 2
        assert healthy_event.metadata_["_audit_head_mark"] == 1

        assert await _p1_marks(session) == {
            ("order", str(healthy_id)): (
                2,
                healthy_event.hash,
                _p1_head_signature(("order", str(healthy_id)), (2, healthy_event.hash)),
            )
        }

        report = await service.verify_chains(session)
        assert report.chain_failures == ()
        assert [(problem.chain, problem.fault) for problem in report.head_problems] == [
            (("order", str(missing_id)), AuditHeadFault.MISSING)
        ]


_P2_NOW = datetime(2026, 3, 4, 5, 6, 7, 890000, tzinfo=UTC)
_P2_ZERO_HASH = "0" * 64
_P2_BYTES_INPUT = b"sample-audit-alpha"
_P2_TEXT_INPUT = "sample-audit-beta"


def _p2_signer() -> SecureAuditService:
    return SecureAuditService(signing_key=_P2_BYTES_INPUT)


def _p2_make_event(
    signer: SecureAuditService,
    *,
    aggregate_type: str,
    aggregate_id: str,
    sequence: int,
    prev_hash: str,
    marked: bool,
    event_num: int,
) -> StoredEvent:
    event = signer._chained_event(
        prev_hash,
        sequence,
        marked=marked,
        event_type="USER_CREATED",
        aggregate_type=aggregate_type,
        aggregate_id=aggregate_id,
        payload={"name": "sample"},
        actor_id=None,
        created_at=_P2_NOW,
    )
    event.id = UUID(int=event_num)
    return event


def _p2_signed_namespace(
    signer: SecureAuditService,
    *,
    aggregate_type: str,
    aggregate_id: str,
    event_num: int,
) -> SimpleNamespace:
    canonical = SecureAuditService.canonicalize_event_payload(
        aggregate_type=aggregate_type,
        aggregate_id=aggregate_id,
        event_type="USER_CREATED",
        payload={"name": "sample"},
        version=1,
    )
    event_hash = signer.compute_event_hash(
        _P2_ZERO_HASH, canonical, _P2_NOW.isoformat()
    )
    return SimpleNamespace(
        id=UUID(int=event_num),
        aggregate_type=aggregate_type,
        aggregate_id=aggregate_id,
        event_type="USER_CREATED",
        payload={"name": "sample"},
        version=1,
        sequence_number=1,
        prev_hash=_P2_ZERO_HASH,
        hash=event_hash,
        created_at=_P2_NOW,
    )


def test_verify_events_batch_ignores_empty_and_unchained_outbox_batches(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setitem(sys.modules, "rust_ext", None)
    signer = _p2_signer()
    empty_state: dict[tuple[str, str], tuple[int, str]] = {}
    empty_flagged: dict[tuple[str, str], int] = {}

    assert signer._verify_events_batch([], empty_state, empty_flagged) == (
        True,
        None,
        None,
    )
    assert empty_state == {}
    assert empty_flagged == {}

    outbox_plain = SimpleNamespace(
        sequence_number=None, prev_hash=None, hash=None, metadata_=None
    )
    outbox_tenant = SimpleNamespace(
        sequence_number=None,
        prev_hash=None,
        hash=None,
        metadata_={"tenant_id": "tenant-1"},
    )
    unchained_state: dict[tuple[str, str], tuple[int, str]] = {}
    unchained_flagged: dict[tuple[str, str], int] = {}

    assert signer._verify_events_batch(
        [outbox_plain, outbox_tenant], unchained_state, unchained_flagged
    ) == (True, None, None)
    assert unchained_state == {}
    assert unchained_flagged == {}

    chained = _p2_make_event(
        signer,
        aggregate_type="user",
        aggregate_id="agg-mixed",
        sequence=1,
        prev_hash=_P2_ZERO_HASH,
        marked=True,
        event_num=1,
    )
    mixed_state: dict[tuple[str, str], tuple[int, str]] = {}
    mixed_flagged: dict[tuple[str, str], int] = {}

    assert signer._verify_events_batch(
        [outbox_plain, chained], mixed_state, mixed_flagged
    ) == (True, None, None)
    assert mixed_state == {("user", "agg-mixed"): (2, chained.hash)}
    assert mixed_flagged == {("user", "agg-mixed"): 1}


@pytest.mark.parametrize(
    ("configured_keys", "expected_keys", "naive_time"),
    [
        ([_P2_BYTES_INPUT], ["sample-audit-alpha"], False),
        ([_P2_TEXT_INPUT], ["sample-audit-beta"], False),
        (
            [_P2_BYTES_INPUT, _P2_TEXT_INPUT],
            ["sample-audit-alpha", "sample-audit-beta"],
            True,
        ),
    ],
    ids=["bytes-input", "text-input", "mixed-and-naive-utc"],
)
def test_verify_events_batch_passes_decoded_and_text_keys_to_rust_boundary(
    monkeypatch: pytest.MonkeyPatch,
    configured_keys: list[bytes | str],
    expected_keys: list[str],
    naive_time: bool,
) -> None:
    signer = _p2_signer()
    event = _p2_make_event(
        signer,
        aggregate_type="user",
        aggregate_id="agg-ffi",
        sequence=1,
        prev_hash=_P2_ZERO_HASH,
        marked=True,
        event_num=11,
    )
    expected_canonical = SecureAuditService.canonicalize_event_payload(
        aggregate_type="user",
        aggregate_id="agg-ffi",
        event_type="USER_CREATED",
        payload={"name": "sample"},
        version=1,
        metadata=event.metadata_,
    )
    if naive_time:
        event.created_at = _P2_NOW.replace(tzinfo=None)

    captured: list[tuple[list[str], str, list[tuple[str, str, str, str, str]]]] = []

    def fake_verify_event_chain(
        keys: list[str],
        prev_hash: str,
        rows: list[tuple[str, str, str, str, str]],
    ) -> tuple[bool, int, str | None]:
        captured.append((list(keys), prev_hash, list(rows)))
        return (True, -1, None)

    monkeypatch.setitem(
        sys.modules,
        "rust_ext",
        SimpleNamespace(verify_event_chain=fake_verify_event_chain),
    )
    service = SecureAuditService(signing_keys=configured_keys)
    agg_state: dict[tuple[str, str], tuple[int, str]] = {}
    flagged: dict[tuple[str, str], int] = {}

    result = service._verify_events_batch([event], agg_state, flagged)

    assert result == (True, None, None)
    assert len(captured) == 1
    sent_keys, sent_prev, sent_rows = captured[0]
    assert sent_keys == expected_keys
    assert all(type(item) is str for item in sent_keys)
    assert sent_prev == _P2_ZERO_HASH
    assert sent_rows == [
        (
            "00000000-0000-0000-0000-00000000000b",
            _P2_ZERO_HASH,
            expected_canonical,
            "2026-03-04T05:06:07.890000+00:00",
            event.hash,
        )
    ]
    assert agg_state == {("user", "agg-ffi"): (2, event.hash)}
    assert flagged == {("user", "agg-ffi"): 1}


@pytest.mark.parametrize(
    "invalid_kind",
    ["non_object_metadata", "unsupported_version", "unserializable_payload"],
)
def test_verify_events_batch_python_fallback_reports_event_id_for_bad_metadata(
    monkeypatch: pytest.MonkeyPatch,
    invalid_kind: str,
) -> None:
    monkeypatch.setitem(sys.modules, "rust_ext", None)
    signer = _p2_signer()
    event = _p2_make_event(
        signer,
        aggregate_type="user",
        aggregate_id="agg-bad",
        sequence=1,
        prev_hash=_P2_ZERO_HASH,
        marked=False,
        event_num=21,
    )
    if invalid_kind == "non_object_metadata":
        event.metadata_ = ["invalid"]
    elif invalid_kind == "unsupported_version":
        event.metadata_ = {_p2_audit_module._DOMAIN_EVENT_SIGNATURE_VERSION_KEY: 99}
    else:
        event.payload = {"bad": {1}}

    agg_state: dict[tuple[str, str], tuple[int, str]] = {}

    assert signer._verify_events_batch([event], agg_state) == (
        False,
        "00000000-0000-0000-0000-000000000015",
        "Invalid event signature metadata at index 0",
    )
    assert agg_state == {}


def test_verify_events_batch_python_fallback_updates_all_aggregates_without_flagged(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setitem(sys.modules, "rust_ext", None)
    signer = _p2_signer()
    ev_a1 = _p2_make_event(
        signer,
        aggregate_type="user",
        aggregate_id="agg-a",
        sequence=1,
        prev_hash=_P2_ZERO_HASH,
        marked=True,
        event_num=31,
    )
    ev_b1 = _p2_make_event(
        signer,
        aggregate_type="user",
        aggregate_id="agg-b",
        sequence=1,
        prev_hash=_P2_ZERO_HASH,
        marked=True,
        event_num=32,
    )
    assert ev_b1.hash is not None
    ev_b2 = _p2_make_event(
        signer,
        aggregate_type="user",
        aggregate_id="agg-b",
        sequence=2,
        prev_hash=ev_b1.hash,
        marked=False,
        event_num=33,
    )
    agg_state: dict[tuple[str, str], tuple[int, str]] = {}

    first = signer._verify_events_batch([ev_a1, ev_b1], agg_state, flagged=None)

    assert first == (True, None, None)
    assert agg_state == {
        ("user", "agg-a"): (2, ev_a1.hash),
        ("user", "agg-b"): (2, ev_b1.hash),
    }

    second = signer._verify_events_batch([ev_b2], agg_state, flagged=None)

    assert second == (True, None, None)
    assert agg_state == {
        ("user", "agg-a"): (2, ev_a1.hash),
        ("user", "agg-b"): (3, ev_b2.hash),
    }


def test_verify_events_batch_python_fallback_handles_missing_metadata_attr_with_flagged(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setitem(sys.modules, "rust_ext", None)
    signer = _p2_signer()
    event = _p2_signed_namespace(
        signer,
        aggregate_type="user",
        aggregate_id="agg-no-meta",
        event_num=41,
    )
    agg_state: dict[tuple[str, str], tuple[int, str]] = {}
    flagged: dict[tuple[str, str], int] = {}

    result = signer._verify_events_batch([event], agg_state, flagged=flagged)

    assert result == (True, None, None)
    assert agg_state == {("user", "agg-no-meta"): (2, event.hash)}
    assert flagged == {}


@pytest.mark.parametrize("sequence_number", [0, None])
def test_verify_part_records_zero_flagged_sequence_for_zero_or_missing_sequence(
    monkeypatch: pytest.MonkeyPatch,
    sequence_number: int | None,
) -> None:
    monkeypatch.setitem(sys.modules, "rust_ext", None)
    signer = _p2_signer()
    event = SimpleNamespace(
        id=UUID(int=51),
        aggregate_type="user",
        aggregate_id="agg-zero",
        event_type="USER_CREATED",
        payload={"name": "sample"},
        metadata_={
            _p2_audit_module._DOMAIN_EVENT_SIGNATURE_VERSION_KEY: (
                _p2_audit_module._DOMAIN_EVENT_SIGNATURE_VERSION
            ),
            _p2_audit_module._HEAD_MARK_KEY: 1,
        },
        version=1,
        sequence_number=sequence_number,
        prev_hash=_P2_ZERO_HASH,
        hash="h" * 64,
        created_at=_P2_NOW,
    )
    scanned = _p2_audit_module._ScannedChain(("user", "agg-zero"))
    agg_state: dict[tuple[str, str], tuple[int, str]] = {}

    signer._verify_part(scanned, [event], agg_state)

    assert scanned.chained is True
    assert scanned.flagged == 0
    assert type(scanned.flagged) is int
    assert scanned.failure == (
        "00000000-0000-0000-0000-000000000033",
        "Invalid chain sequence at index 0: expected 1",
    )
    assert agg_state == {}


def test_verify_part_does_not_flag_when_hash_is_none_or_metadata_absent(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setitem(sys.modules, "rust_ext", None)
    signer = _p2_signer()

    missing_hash = SimpleNamespace(
        id=UUID(int=52),
        aggregate_type="user",
        aggregate_id="agg-none-hash",
        event_type="USER_CREATED",
        payload={"name": "sample"},
        metadata_={
            _p2_audit_module._DOMAIN_EVENT_SIGNATURE_VERSION_KEY: (
                _p2_audit_module._DOMAIN_EVENT_SIGNATURE_VERSION
            ),
            _p2_audit_module._HEAD_MARK_KEY: 1,
        },
        version=1,
        sequence_number=1,
        prev_hash=_P2_ZERO_HASH,
        hash=None,
        created_at=_P2_NOW,
    )
    scanned_none_hash = _p2_audit_module._ScannedChain(("user", "agg-none-hash"))
    signer._verify_part(scanned_none_hash, [missing_hash], {})

    assert scanned_none_hash.chained is True
    assert scanned_none_hash.flagged is None
    assert scanned_none_hash.failure == (
        "00000000-0000-0000-0000-000000000034",
        "Invalid chain hash at index 0",
    )

    no_meta = _p2_signed_namespace(
        signer,
        aggregate_type="user",
        aggregate_id="agg-part",
        event_num=53,
    )
    scanned_no_meta = _p2_audit_module._ScannedChain(("user", "agg-part"))
    agg_state: dict[tuple[str, str], tuple[int, str]] = {}
    signer._verify_part(scanned_no_meta, [no_meta], agg_state)

    assert scanned_no_meta.chained is True
    assert scanned_no_meta.flagged is None
    assert scanned_no_meta.failure is None
    assert agg_state == {("user", "agg-part"): (2, no_meta.hash)}


_P3_SIGNING_BYTES = b"sample-audit-head-value"
_P3_AT = datetime(2026, 3, 4, 5, 6, 7, tzinfo=UTC)
_P3_ZERO = "0" * 64


def _p3_at(minute: int) -> datetime:
    return _P3_AT + timedelta(minutes=minute)


def _p3_signer() -> SecureAuditService:
    return SecureAuditService(signing_key=_P3_SIGNING_BYTES)


def _p3_expected_head_signature(
    chain: tuple[str, str], sequence: int, record_hash: str
) -> str:
    payload = json.dumps(
        {
            "purpose": "audit-chain-head",
            "version": 1,
            "aggregate_type": chain[0],
            "aggregate_id": chain[1],
            "sequence": sequence,
            "hash": record_hash,
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode()
    return "h1:" + hmac.new(_P3_SIGNING_BYTES, payload, sha256).hexdigest()


async def _p3_write(
    signer: SecureAuditService,
    db: AsyncSession,
    count: int = 1,
    *,
    chain: tuple[str, str],
    first_minute: int = 0,
) -> list[StoredEvent]:
    return [
        await signer.record_domain_event(
            db,
            event_type="EVENT_RECORDED",
            aggregate_type=chain[0],
            aggregate_id=chain[1],
            payload={"step": first_minute + offset},
            created_at=_p3_at(first_minute + offset),
        )
        for offset in range(count)
    ]


async def _p3_write_unmarked(
    signer: SecureAuditService,
    db: AsyncSession,
    sequence: int,
    prev_hash: str = _P3_ZERO,
    *,
    chain: tuple[str, str],
    created_at: datetime | None = None,
) -> StoredEvent:
    timestamp = created_at if created_at is not None else _p3_at(sequence)
    if timestamp.tzinfo is None:
        timestamp = timestamp.replace(tzinfo=UTC)
    metadata: dict[str, object] = {
        "actor_id": None,
        "_audit_signature_version": 2,
    }
    canonical = signer.canonicalize_event_payload(
        aggregate_type=chain[0],
        aggregate_id=chain[1],
        event_type="EVENT_RECORDED",
        payload={"step": sequence},
        version=1,
        metadata=metadata,
    )
    event_hash = signer.compute_event_hash(prev_hash, canonical, timestamp.isoformat())
    event = StoredEvent(
        event_type="EVENT_RECORDED",
        aggregate_type=chain[0],
        aggregate_id=chain[1],
        aggregate_id_uuid=None,
        payload={"step": sequence},
        metadata_=metadata,
        version=1,
        sequence_number=sequence,
        prev_hash=prev_hash,
        hash=event_hash,
        created_at=timestamp,
        status="pending",
        subject=None,
    )
    db.add(event)
    await db.flush()
    return event


async def _p3_tamper_payload(db: AsyncSession, event_id: UUID) -> None:
    await db.execute(
        update(StoredEvent).where(StoredEvent.id == event_id).values(payload={"x": 9})
    )
    db.expire_all()


async def _p3_marks(db: AsyncSession) -> dict[tuple[str, str], tuple[int, str, str]]:
    rows = await db.execute(select(AuditChainHead.__table__))
    return {
        (row.aggregate_type, row.aggregate_id): (
            row.last_sequence,
            row.last_hash,
            row.signature,
        )
        for row in rows.all()
    }


def _p3_record_head_pages(
    db: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> list[int]:
    pages: list[int] = []
    execute = db.execute

    async def _measured(statement: Executable) -> object:
        result = await execute(statement)
        if (
            isinstance(statement, Select)
            and statement.column_descriptions
            and statement.column_descriptions[0]["entity"] is AuditChainHead
        ):
            rows = list(result.all())
            pages.append(len(rows))
            assert len(pages) < 10, "orphan pagination did not stop"
            return SimpleNamespace(all=lambda: rows)
        return result

    monkeypatch.setattr(db, "execute", _measured)
    return pages


async def test_marks_of_filters_by_both_aggregate_type_and_id(
    db_session: AsyncSession,
) -> None:
    signer = _p3_signer()
    (target,) = await _p3_write(signer, db_session, chain=("order", "id-1"))
    await _p3_write(signer, db_session, chain=("order", "id-2"))
    await _p3_write(signer, db_session, chain=("invoice", "id-1"))

    single = await signer._marks_of(db_session, [("order", "id-1")])
    assert set(single) == {("order", "id-1")}
    mark = single[("order", "id-1")]
    assert isinstance(target.hash, str)
    assert (
        mark.aggregate_type,
        mark.aggregate_id,
        mark.last_sequence,
        mark.last_hash,
        mark.held,
        mark.newest,
    ) == ("order", "id-1", 1, target.hash, True, 1)

    mixed = await signer._marks_of(db_session, [("order", "id-1"), ("invoice", "id-1")])
    assert set(mixed) == {("order", "id-1"), ("invoice", "id-1")}
    assert await signer._marks_of(db_session, []) == {}


@pytest.mark.parametrize("batch_size", [1, 2])
async def test_marks_without_records_pages_same_type_in_sorted_id_order(
    batch_size: int,
) -> None:
    # Build audit_chain_heads without a composite index so SQLite returns
    # insertion order unless the query sorts by aggregate_id explicitly.
    head_meta = MetaData()
    unindexed_heads = Table(
        "audit_chain_heads",
        head_meta,
        Column("aggregate_type", String(), nullable=False),
        Column("aggregate_id", String(), nullable=False),
        Column("last_sequence", BigInteger, nullable=False),
        Column("last_hash", String(), nullable=False),
        Column("signature", String(), nullable=False),
    )
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    signer = _p3_signer()
    try:
        async with engine.begin() as conn:
            await conn.run_sync(
                lambda sync_conn: Base.metadata.create_all(
                    sync_conn, tables=[StoredEvent.__table__]
                )
            )
            await conn.run_sync(head_meta.create_all)
        session_maker = async_sessionmaker(engine, expire_on_commit=False)
        async with session_maker() as session:
            for agg_id in ("c", "a", "b"):
                chain = ("order", agg_id)
                await session.execute(
                    insert(unindexed_heads).values(
                        aggregate_type=chain[0],
                        aggregate_id=chain[1],
                        last_sequence=1,
                        last_hash=_P3_ZERO,
                        signature=_p3_expected_head_signature(chain, 1, _P3_ZERO),
                    )
                )
            await session.flush()

            seen: list[tuple[str, str]] = []
            async for row in signer._marks_without_records(
                session, None, None, batch_size
            ):
                seen.append((row.aggregate_type, row.aggregate_id))
                assert len(seen) < 10, "orphan pagination did not advance"

            assert seen == [("order", "a"), ("order", "b"), ("order", "c")]
    finally:
        await engine.dispose()


async def test_verify_chains_default_batch_size_pages_at_one_thousand(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    signer = _p3_signer()
    db_session.add_all(
        [
            AuditChainHead(
                aggregate_type="order",
                aggregate_id=f"id-{index:04d}",
                last_sequence=1,
                last_hash=_P3_ZERO,
                signature="h1:" + _P3_ZERO,
            )
            for index in range(1001)
        ]
    )
    await db_session.flush()
    pages = _p3_record_head_pages(db_session, monkeypatch)

    report = await signer.verify_chains(db_session, list_findings=False)
    assert report.head_faults == {AuditHeadFault.INVALID_SIGNATURE: 1001}
    assert pages == [1000, 1]
    assert report.broken_chains == 0
    assert report.chain_failures == ()

    pages.clear()
    detailed = await signer.verify_chains(db_session)
    assert detailed.is_valid is False
    assert detailed.broken_chains == 0
    assert detailed.chain_failures == ()
    assert detailed.head_problems[0] == AuditHeadProblem(
        chain=("order", "id-0000"),
        fault=AuditHeadFault.INVALID_SIGNATURE,
        message="the signature of the head mark does not verify",
    )
    assert pages == [1000, 1]


async def test_verify_chains_filters_to_requested_type_and_id(
    db_session: AsyncSession,
) -> None:
    signer = _p3_signer()
    await _p3_write(signer, db_session, chain=("order", "id-1"))
    (broken_invoice,) = await _p3_write(signer, db_session, chain=("invoice", "id-1"))
    (broken_sibling,) = await _p3_write(signer, db_session, chain=("order", "id-2"))
    broken_invoice_id = broken_invoice.id
    broken_sibling_id = broken_sibling.id
    await _p3_tamper_payload(db_session, broken_invoice_id)
    await _p3_tamper_payload(db_session, broken_sibling_id)

    report = await signer.verify_chains(
        db_session, aggregate_type="order", aggregate_id="id-1"
    )

    assert report.is_valid is True
    assert report.chains == 1
    assert report.broken_chains == 0
    assert report.chain_failures == ()
    assert report.head_problems == ()
    assert report.head_faults == {}
    assert report.unmarked == 0
    assert report.behind == 0

    invoice_report = await signer.verify_chains(
        db_session, aggregate_type="invoice", aggregate_id="id-1"
    )
    assert invoice_report.is_valid is False
    assert invoice_report.broken_chains == 1
    assert len(invoice_report.chain_failures) == 1
    assert invoice_report.chain_failures[0][0] == str(broken_invoice_id)
    assert bool(invoice_report.chain_failures[0][1])


async def test_verify_chains_does_not_mark_unflagged_zero_sequence_head_outdated(
    db_session: AsyncSession,
) -> None:
    signer = _p3_signer()
    chain = ("order", "zero-seq")
    record_hash = "a" * 64
    db_session.add(
        StoredEvent(
            event_type="EVENT_RECORDED",
            aggregate_type=chain[0],
            aggregate_id=chain[1],
            payload={},
            metadata_=None,
            version=1,
            sequence_number=0,
            prev_hash=_P3_ZERO,
            hash=record_hash,
            created_at=_P3_AT,
        )
    )
    db_session.add(
        AuditChainHead(
            aggregate_type=chain[0],
            aggregate_id=chain[1],
            last_sequence=0,
            last_hash=record_hash,
            signature=_p3_expected_head_signature(chain, 0, record_hash),
        )
    )
    await db_session.flush()

    report = await signer.verify_chains(db_session)

    assert report.is_valid is False
    assert report.chains == 1
    assert report.broken_chains == 1
    assert report.head_faults == {}
    assert report.head_problems == ()
    assert report.unmarked == 0
    assert report.behind == 0


async def test_verify_chains_counts_every_behind_healthy_chain(
    db_session: AsyncSession,
) -> None:
    signer = _p3_signer()
    for agg_id in ("id-1", "id-2"):
        chain = ("order", agg_id)
        (first,) = await _p3_write(signer, db_session, chain=chain)
        assert isinstance(first.hash, str)
        await _p3_write_unmarked(signer, db_session, 2, first.hash, chain=chain)
    await _p3_write(signer, db_session, chain=("order", "id-3"))

    report = await signer.verify_chains(db_session)

    assert report.is_valid is True
    assert report.chains == 3
    assert report.broken_chains == 0
    assert report.head_faults == {}
    assert report.head_problems == ()
    assert report.unmarked == 0
    assert report.behind == 2


@pytest.mark.parametrize("batch_size", [0, -3])
async def test_verify_chains_clamps_non_positive_batch_size_to_one_page_row(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch, batch_size: int
) -> None:
    signer = _p3_signer()
    for agg_id in ("a", "b"):
        chain = ("order", agg_id)
        db_session.add(
            AuditChainHead(
                aggregate_type=chain[0],
                aggregate_id=chain[1],
                last_sequence=1,
                last_hash=_P3_ZERO,
                signature=_p3_expected_head_signature(chain, 1, _P3_ZERO),
            )
        )
    await db_session.flush()
    pages = _p3_record_head_pages(db_session, monkeypatch)

    report = await signer.verify_chains(db_session, batch_size=batch_size)

    assert report.head_faults == {AuditHeadFault.SHORTENED: 2}
    assert pages == [1, 1, 0]


async def test_verify_chains_forwards_batch_size_and_first_head_problem(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    signer = _p3_signer()
    for agg_id in ("a", "b"):
        chain = ("order", agg_id)
        db_session.add(
            AuditChainHead(
                aggregate_type=chain[0],
                aggregate_id=chain[1],
                last_sequence=1,
                last_hash=_P3_ZERO,
                signature=_p3_expected_head_signature(chain, 1, _P3_ZERO),
            )
        )
    await db_session.flush()
    pages = _p3_record_head_pages(db_session, monkeypatch)

    report = await signer.verify_chains(
        db_session, aggregate_type="order", batch_size=1
    )

    assert pages == [1, 1, 0]
    assert report.is_valid is False
    assert report.broken_chains == 0
    assert report.chain_failures == ()
    assert len(report.head_problems) == 2
    assert report.head_problems[0] == AuditHeadProblem(
        chain=("order", "a"),
        fault=AuditHeadFault.SHORTENED,
        message=(
            "the chain no longer holds record 1 of its head mark "
            "(newest record: none): records were removed, or the database was "
            "restored only in part"
        ),
    )


async def test_mark_chain_isolates_chain_and_writes_only_newest_record(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    signer = _p3_signer()
    target = ("order", "id-1")
    first = await _p3_write_unmarked(
        signer, db_session, 1, chain=target, created_at=_p3_at(10)
    )
    assert isinstance(first.hash, str)
    second = await _p3_write_unmarked(
        signer, db_session, 2, first.hash, chain=target, created_at=_p3_at(5)
    )
    assert isinstance(second.hash, str)
    third = await _p3_write_unmarked(
        signer, db_session, 3, second.hash, chain=target, created_at=_p3_at(1)
    )
    assert isinstance(third.hash, str)
    await _p3_write_unmarked(signer, db_session, 2, chain=("order", "id-2"))
    await _p3_write_unmarked(signer, db_session, 2, chain=("invoice", "id-1"))

    upsert_batches: list[list[dict[str, object]]] = []
    execute = db_session.execute

    async def _measured(
        statement: Executable,
        params: Sequence[Mapping[str, object]] | None = None,
    ) -> object:
        if isinstance(statement, Insert) and params is not None:
            upsert_batches.append([dict(row) for row in params])
            return await execute(statement, params)
        if params is not None:
            return await execute(statement, params)
        return await execute(statement)

    monkeypatch.setattr(db_session, "execute", _measured)

    outcome = await signer.mark_chain(db_session, target)

    expected_signature = _p3_expected_head_signature(target, 3, third.hash)
    assert outcome is AuditMarkOutcome.MARKED
    assert upsert_batches == [
        [
            {
                "aggregate_type": "order",
                "aggregate_id": "id-1",
                "last_sequence": 3,
                "last_hash": third.hash,
                "signature": expected_signature,
            }
        ]
    ]
    assert await _p3_marks(db_session) == {target: (3, third.hash, expected_signature)}
