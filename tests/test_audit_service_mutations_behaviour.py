"""Focused behavioral tests for audit chain and head-mark edge cases."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any
from uuid import UUID

import pytest
from sqlalchemy import delete, select, update
from sqlalchemy.dialects import postgresql

from app.models.domain_events import AuditChainHead, StoredEvent
from app.services import audit_service
from app.services.audit_service import (
    AuditHeadFault,
    AuditHeadProblem,
    AuditMarkOutcome,
    SecureAuditService,
)
from tests.helpers.log_events import captured_log_events

_KEY = b"mutation-test-head-key"
_AT = datetime(2026, 3, 4, 5, 6, 7, tzinfo=UTC)
_ZERO = "0" * 64
_CHAIN = ("grade", "g-1")
_ITEM_1_LOCK = -716160915287714064


def _at(minute: int) -> datetime:
    return _AT + timedelta(minutes=minute)


@pytest.fixture
def signer() -> SecureAuditService:
    return SecureAuditService(signing_key=_KEY)


async def _write(
    signer: SecureAuditService,
    db: Any,
    count: int = 1,
    *,
    chain: tuple[str, str] = _CHAIN,
    first_minute: int = 0,
) -> list[StoredEvent]:
    return [
        await signer.record_domain_event(
            db,
            event_type="GRADE_ASSIGNED",
            aggregate_type=chain[0],
            aggregate_id=chain[1],
            payload={"score": first_minute + number},
            created_at=_at(first_minute + number),
        )
        for number in range(count)
    ]


async def _write_unmarked(
    signer: SecureAuditService,
    db: Any,
    sequence: int,
    prev_hash: str = _ZERO,
    *,
    chain: tuple[str, str] = _CHAIN,
) -> StoredEvent:
    event = signer._chained_event(
        prev_hash,
        sequence,
        marked=False,
        event_type="GRADE_MODIFIED",
        aggregate_type=chain[0],
        aggregate_id=chain[1],
        payload={"score": sequence},
        actor_id=None,
        created_at=_at(sequence),
    )
    db.add(event)
    await db.flush()
    return event


async def _marks(db: Any) -> dict[tuple[str, str], tuple[int, str, str]]:
    rows = await db.execute(select(AuditChainHead.__table__))
    return {
        (row.aggregate_type, row.aggregate_id): (
            row.last_sequence,
            row.last_hash,
            row.signature,
        )
        for row in rows.all()
    }


async def _set_mark(db: Any, chain: tuple[str, str], **values: object) -> None:
    await db.execute(
        update(AuditChainHead)
        .where(
            AuditChainHead.aggregate_type == chain[0],
            AuditChainHead.aggregate_id == chain[1],
        )
        .values(**values)
    )


async def _remove(db: Any, *events: StoredEvent) -> None:
    await db.execute(
        delete(StoredEvent).where(StoredEvent.id.in_([event.id for event in events]))
    )


def test_head_fault_values_are_stable() -> None:
    assert {member.name: member.value for member in AuditHeadFault} == {
        "INVALID_SIGNATURE": "invalid_signature",
        "SHORTENED": "shortened",
        "OUTDATED": "outdated",
        "MISSING": "missing",
    }


@pytest.mark.parametrize(
    "fields",
    [
        {"prev_hash": _ZERO},
        {"hash": "a" * 64},
    ],
    ids=["only-prev-hash", "only-hash"],
)
async def test_partial_chain_row_is_read_and_reported_once(
    db_session: Any, signer: SecureAuditService, fields: dict[str, str]
) -> None:
    events = await _write(signer, db_session, 1)
    await _remove(db_session, *events)
    row = StoredEvent(
        event_type="RAW",
        aggregate_type=_CHAIN[0],
        aggregate_id=_CHAIN[1],
        payload={},
        sequence_number=None,
        prev_hash=fields.get("prev_hash"),
        hash=fields.get("hash"),
        created_at=_at(1),
    )
    db_session.add(row)
    await db_session.flush()

    report = await signer.verify_chains(db_session)

    assert report.is_valid is False
    assert report.chains == 1
    assert report.broken_chains == 1
    assert report.chain_failures == (
        (str(row.id), "Invalid chain sequence at index 0: expected 1"),
    )
    assert [(p.chain, p.fault) for p in report.head_problems] == [
        (_CHAIN, AuditHeadFault.SHORTENED)
    ]


async def test_replaced_hash_at_marked_sequence_reports_shortened(
    db_session: Any, signer: SecureAuditService
) -> None:
    events = await _write(signer, db_session, 2)
    before = (await _marks(db_session))[_CHAIN]
    await db_session.execute(
        update(StoredEvent).where(StoredEvent.id == events[1].id).values(hash="b" * 64)
    )
    db_session.expire_all()

    report = await signer.verify_chains(db_session)

    assert report.broken_chains == 1
    assert report.head_problems == (
        AuditHeadProblem(
            _CHAIN,
            AuditHeadFault.SHORTENED,
            "the chain no longer holds record 2 of its head mark (newest record: 2):"
            " records were removed, or the database was restored only in part",
        ),
    )
    (written,) = await _write(signer, db_session, first_minute=5)
    assert written.metadata_.get("_audit_head_mark") is None
    assert (await _marks(db_session))[_CHAIN] == before


async def test_moved_sequence_number_with_same_hash_reports_shortened(
    db_session: Any, signer: SecureAuditService
) -> None:
    (first,) = await _write(signer, db_session, 1)
    await db_session.execute(
        update(StoredEvent).where(StoredEvent.id == first.id).values(sequence_number=2)
    )
    db_session.expire_all()

    report = await signer.verify_chains(db_session)

    assert report.broken_chains == 1
    assert report.behind == 0
    assert report.head_problems == (
        AuditHeadProblem(
            _CHAIN,
            AuditHeadFault.SHORTENED,
            "the chain no longer holds record 1 of its head mark (newest record: 2):"
            " records were removed, or the database was restored only in part",
        ),
    )


async def test_head_newest_is_isolated_per_chain_type_and_id(
    db_session: Any, signer: SecureAuditService
) -> None:
    await _write(signer, db_session, 1, chain=("grade", "same"))
    await _write(signer, db_session, 3, chain=("schedule", "same"))
    await _write(signer, db_session, 2, chain=("grade", "other"))

    report = await signer.verify_chains(db_session)

    assert report.is_valid is True
    assert report.chains == 3
    assert report.behind == 0


async def test_overtaken_check_ignores_other_chains_with_same_id_or_type(
    db_session: Any, signer: SecureAuditService
) -> None:
    target = ("grade", "same")
    await _write(signer, db_session, 1, chain=target)
    await _write(signer, db_session, 2, chain=("schedule", "same"))
    await _write(signer, db_session, 2, chain=("grade", "other"))

    (second,) = await _write(signer, db_session, first_minute=5, chain=target)

    assert second.metadata_.get("_audit_head_mark") == 1
    assert (await _marks(db_session))[target][:2] == (2, second.hash)


async def test_read_heads_ignores_head_mark_from_other_aggregate_type(
    db_session: Any, signer: SecureAuditService
) -> None:
    target = ("grade", "same")
    await _write(signer, db_session, 1, chain=("schedule", "same"))
    await _write(signer, db_session, 2, chain=target)
    await db_session.execute(
        delete(AuditChainHead).where(
            AuditChainHead.aggregate_type == target[0],
            AuditChainHead.aggregate_id == target[1],
        )
    )

    assert await signer.mark_chain(db_session, target) is AuditMarkOutcome.MISSING
    (third,) = await _write(signer, db_session, first_minute=5, chain=target)
    assert third.metadata_.get("_audit_head_mark") is None
    assert target not in await _marks(db_session)


async def test_lost_marks_ignores_marked_records_from_other_aggregate_type(
    db_session: Any, signer: SecureAuditService
) -> None:
    target = ("grade", "same")
    await _write(signer, db_session, 1, chain=("schedule", "same"))
    await _write_unmarked(signer, db_session, 1, chain=target)

    (second,) = await _write(signer, db_session, first_minute=5, chain=target)

    assert second.metadata_.get("_audit_head_mark") == 1
    assert (await _marks(db_session))[target][:2] == (2, second.hash)


class _RecordingPostgres:
    def __init__(self) -> None:
        self.statements: list[tuple[str, list[object]]] = []
        self.added: list[StoredEvent] = []

    def get_bind(self) -> SimpleNamespace:
        return SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))

    async def scalar(self, statement: Any) -> str:
        assert list(statement.compile().params.values()) == ["transaction_isolation"]
        return "read committed"

    async def execute(self, statement: Any, parameters: Any = None) -> SimpleNamespace:
        compiled = statement.compile(dialect=postgresql.dialect())
        params = (
            list(parameters.values())
            if isinstance(parameters, dict)
            else list(compiled.params.values())
        )
        self.statements.append((str(compiled), params))
        return SimpleNamespace(
            all=list,
            scalars=lambda: SimpleNamespace(all=list, first=lambda: None),
        )

    def add(self, event: StoredEvent) -> None:
        self.added.append(event)

    def add_all(self, events: list[StoredEvent]) -> None:
        self.added.extend(events)

    async def flush(self) -> None:
        return None


async def test_postgres_writer_and_marker_emit_nulls_last_and_matching_lock_id(
    signer: SecureAuditService,
) -> None:
    single_db = _RecordingPostgres()
    await signer.record_domain_event(
        single_db,
        event_type="ADDED",
        aggregate_type="grade",
        aggregate_id="item-1",
        payload={},
    )
    assert "stored_events.sequence_number DESC NULLS LAST" in single_db.statements[1][0]
    upsert_sql = single_db.statements[-1][0]
    assert "ON CONFLICT (aggregate_type, aggregate_id) DO UPDATE SET" in upsert_sql
    for column in ("last_sequence", "last_hash", "signature"):
        assert f"{column} = excluded.{column}" in upsert_sql

    batch_db = _RecordingPostgres()
    await signer.record_domain_events(
        batch_db,
        event_type="ADDED",
        aggregate_type="grade",
        events=[(UUID(int=1), {})],
    )
    assert "stored_events.sequence_number DESC NULLS LAST" in batch_db.statements[1][0]

    mark_db = _RecordingPostgres()
    outcome = await signer.mark_chain(mark_db, ("grade", "item-1"))
    assert outcome is AuditMarkOutcome.BROKEN
    assert "pg_advisory_xact_lock" in mark_db.statements[0][0]
    assert mark_db.statements[0][1] == [_ITEM_1_LOCK]
    assert "stored_events.sequence_number ASC NULLS LAST" in mark_db.statements[1][0]


async def test_mark_chain_ignores_unsigned_head_mark_flag_on_legacy_record(
    db_session: Any, signer: SecureAuditService
) -> None:
    event = StoredEvent(
        event_type="GRADE_ASSIGNED",
        aggregate_type=_CHAIN[0],
        aggregate_id=_CHAIN[1],
        payload={},
        metadata_={"actor_id": None, "_audit_head_mark": 1},
        version=1,
        sequence_number=1,
        prev_hash=_ZERO,
        created_at=_at(0),
    )
    event.hash = signer.compute_event_hash(
        _ZERO, signer._canonicalize_stored_event(event), _at(0).isoformat()
    )
    db_session.add(event)
    await db_session.flush()

    assert await signer.mark_chain(db_session, _CHAIN) is AuditMarkOutcome.MARKED
    assert (await _marks(db_session))[_CHAIN][:2] == (1, event.hash)


async def test_mark_chain_refuses_rewound_mark_behind_marked_record_above_one(
    db_session: Any, signer: SecureAuditService
) -> None:
    await _write(signer, db_session, 1)
    earlier = (await _marks(db_session))[_CHAIN]
    await _write(signer, db_session, 1, first_minute=1)
    await _set_mark(
        db_session,
        _CHAIN,
        last_sequence=earlier[0],
        last_hash=earlier[1],
        signature=earlier[2],
    )

    assert await signer.mark_chain(db_session, _CHAIN) is AuditMarkOutcome.SUSPECT
    assert (await _marks(db_session))[_CHAIN] == earlier


async def test_verify_chains_ignores_mark_flag_on_unhashed_row(
    db_session: Any, signer: SecureAuditService
) -> None:
    row = StoredEvent(
        event_type="CUSTOM",
        aggregate_type="grade",
        aggregate_id="unhashed",
        payload={},
        metadata_={
            "actor_id": None,
            "_audit_signature_version": 2,
            "_audit_head_mark": 1,
        },
        sequence_number=None,
        prev_hash=None,
        hash=None,
        created_at=_at(0),
    )
    db_session.add(row)
    await db_session.flush()

    report = await signer.verify_chains(db_session)

    assert report.chains == 1
    assert report.broken_chains == 1
    assert report.unmarked == 1
    assert report.head_faults == {}
    assert report.head_problems == ()


async def test_verify_chains_handles_non_mapping_metadata_with_version_key(
    db_session: Any, signer: SecureAuditService
) -> None:
    row = StoredEvent(
        event_type="CUSTOM",
        aggregate_type="grade",
        aggregate_id="list-meta",
        payload={},
        metadata_=["_audit_signature_version"],
        sequence_number=1,
        prev_hash=_ZERO,
        hash="a" * 64,
        created_at=_at(0),
    )
    db_session.add(row)
    await db_session.flush()

    report = await signer.verify_chains(db_session)

    assert report.broken_chains == 1
    assert report.head_faults == {}
    assert report.chain_failures == (
        (str(row.id), "Invalid event signature metadata at index 0"),
    )


async def test_verify_chains_keeps_highest_flagged_sequence_when_null_row_follows(
    db_session: Any, signer: SecureAuditService
) -> None:
    await _write(signer, db_session, 1)
    earlier = (await _marks(db_session))[_CHAIN]
    events = await _write(signer, db_session, 1, first_minute=1)
    await _set_mark(
        db_session,
        _CHAIN,
        last_sequence=earlier[0],
        last_hash=earlier[1],
        signature=earlier[2],
    )
    db_session.add(
        StoredEvent(
            event_type="CUSTOM",
            aggregate_type=_CHAIN[0],
            aggregate_id=_CHAIN[1],
            payload={},
            metadata_={"_audit_signature_version": 2, "_audit_head_mark": 1},
            sequence_number=None,
            prev_hash=events[0].hash,
            hash="c" * 64,
            created_at=_at(5),
        )
    )
    await db_session.flush()

    report = await signer.verify_chains(db_session)

    assert report.broken_chains == 1
    assert report.head_problems == (
        AuditHeadProblem(
            _CHAIN,
            AuditHeadFault.OUTDATED,
            "the head mark names record 1, but record 2 was written with a mark:"
            " an earlier mark was put back",
        ),
    )


async def test_shortened_takes_precedence_over_outdated_in_check_and_write(
    db_session: Any, signer: SecureAuditService
) -> None:
    events = await _write(signer, db_session, 3)
    second = events[1]
    await _set_mark(
        db_session,
        _CHAIN,
        last_sequence=2,
        last_hash=second.hash,
        signature=signer._head_signature(_CHAIN, (2, second.hash)),
    )
    await _remove(db_session, second)

    report = await signer.verify_chains(db_session)
    assert [(p.chain, p.fault) for p in report.head_problems] == [
        (_CHAIN, AuditHeadFault.SHORTENED)
    ]

    with captured_log_events(audit_service) as logged:
        (written,) = await _write(signer, db_session, first_minute=5)

    assert written.metadata_.get("_audit_head_mark") is None
    assert [entry["positional_args"] for entry in logged] == [
        (AuditHeadFault.SHORTENED, _CHAIN[0], _CHAIN[1])
    ]


async def test_marks_without_records_ignores_same_id_under_other_aggregate_type(
    db_session: Any, signer: SecureAuditService
) -> None:
    gone = await _write(signer, db_session, 1, chain=("grade", "same"))
    await _remove(db_session, *gone)
    await _write(signer, db_session, 1, chain=("schedule", "same"))

    report = await signer.verify_chains(db_session)

    assert report.head_problems == (
        AuditHeadProblem(
            ("grade", "same"),
            AuditHeadFault.SHORTENED,
            "the chain no longer holds record 1 of its head mark (newest record: none):"
            " records were removed, or the database was restored only in part",
        ),
    )


async def test_marks_without_records_pages_across_types_when_id_sorts_backward(
    db_session: Any, signer: SecureAuditService
) -> None:
    for chain in (("grade", "z"), ("schedule", "a")):
        await _remove(db_session, *await _write(signer, db_session, 1, chain=chain))

    report = await signer.verify_chains(db_session, batch_size=1)

    assert [(p.chain, p.fault) for p in report.head_problems] == [
        (("grade", "z"), AuditHeadFault.SHORTENED),
        (("schedule", "a"), AuditHeadFault.SHORTENED),
    ]


@pytest.mark.parametrize("batch_size", [0, -5])
async def test_verify_chains_clamps_non_positive_batch_size_for_deleted_chains(
    db_session: Any, signer: SecureAuditService, batch_size: int
) -> None:
    await _remove(
        db_session, *await _write(signer, db_session, 1, chain=("grade", "gone"))
    )

    report = await signer.verify_chains(db_session, batch_size=batch_size)

    assert [(p.chain, p.fault) for p in report.head_problems] == [
        (("grade", "gone"), AuditHeadFault.SHORTENED)
    ]


async def test_verify_chains_treats_empty_filters_as_unfiltered(
    db_session: Any, signer: SecureAuditService
) -> None:
    await _write(signer, db_session, 1)

    report = await signer.verify_chains(db_session, aggregate_type="", aggregate_id="")

    assert report.is_valid is True
    assert report.chains == 1


async def test_outdated_mark_does_not_count_as_behind(
    db_session: Any, signer: SecureAuditService
) -> None:
    await _write(signer, db_session, 1)
    earlier = (await _marks(db_session))[_CHAIN]
    await _write(signer, db_session, 1, first_minute=1)
    await _set_mark(
        db_session,
        _CHAIN,
        last_sequence=earlier[0],
        last_hash=earlier[1],
        signature=earlier[2],
    )

    report = await signer.verify_chains(db_session)

    assert report.head_faults == {AuditHeadFault.OUTDATED: 1}
    assert report.behind == 0


async def test_list_chains_returns_sorted_unique_chains_without_outbox_rows(
    db_session: Any, signer: SecureAuditService
) -> None:
    for chain in (
        ("schedule", "b"),
        ("grade", "b"),
        ("schedule", "a"),
        ("grade", "a"),
    ):
        await _write(signer, db_session, 1, chain=chain)
    await _write(signer, db_session, 1, chain=("grade", "a"), first_minute=2)
    db_session.add(
        StoredEvent(
            event_type="NOTIFY",
            aggregate_type="alpha",
            aggregate_id="outbox",
            payload={},
            created_at=_at(0),
        )
    )
    await db_session.flush()

    assert await signer.list_chains(db_session) == [
        ("grade", "a"),
        ("grade", "b"),
        ("schedule", "a"),
        ("schedule", "b"),
    ]


async def test_mark_chain_ignores_other_aggregate_type_and_same_chain_outbox_rows(
    db_session: Any, signer: SecureAuditService
) -> None:
    target = ("grade", "same")
    valid = await _write_unmarked(signer, db_session, 1, chain=target)
    await _write_unmarked(signer, db_session, 2, chain=("schedule", "same"))
    db_session.add(
        StoredEvent(
            event_type="NOTIFY",
            aggregate_type=target[0],
            aggregate_id=target[1],
            payload={},
            created_at=_at(10),
        )
    )
    await db_session.flush()

    assert await signer.mark_chain(db_session, target) is AuditMarkOutcome.MARKED
    assert (await _marks(db_session))[target] == (
        1,
        valid.hash,
        signer._head_signature(target, (1, valid.hash)),
    )
