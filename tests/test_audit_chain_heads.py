"""The signed head mark of an audit hash chain (ADR-064).

A chain whose newest records were removed still links up; the mark names the
record it must hold.
"""

from __future__ import annotations

import hmac
import json
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from types import SimpleNamespace
from uuid import UUID

import pytest
from sqlalchemy import delete, select, update
from sqlalchemy.dialects import postgresql

from app.models.domain_events import AuditChainHead, StoredEvent
from app.services import audit_service
from app.services.audit_service import (
    AuditHeadFault,
    AuditMarkOutcome,
    SecureAuditService,
)
from tests.helpers.log_events import captured_log_events

_KEY = b"first-head-key"
_NEW_KEY = b"second-head-key"
_AT = datetime(2026, 3, 4, 5, 6, 7, tzinfo=UTC)
_ZERO = "0" * 64
_CHAIN = ("grade", "g-1")
_SHORTENED_AT_3 = (
    "the chain no longer holds record 3 of its head mark (newest record: 2): "
    "records were removed, or the database was restored only in part"
)


def _at(minute: int) -> datetime:
    return _AT + timedelta(minutes=minute)


@pytest.fixture
def signer() -> SecureAuditService:
    return SecureAuditService(signing_key=_KEY)


async def _write(
    signer: SecureAuditService,
    db,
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


async def _write_as_an_older_release(
    signer: SecureAuditService,
    db,
    sequence: int,
    prev_hash: str = _ZERO,
    *,
    chain: tuple[str, str] = _CHAIN,
) -> StoredEvent:
    """A record from a release that knows no marks: no flag and no mark."""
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


async def _remove(db, *events: StoredEvent) -> None:
    """What someone with write access to the database can do."""
    await db.execute(
        delete(StoredEvent).where(StoredEvent.id.in_([event.id for event in events]))
    )


async def _marks(db) -> dict[tuple[str, str], tuple[int, str, str]]:
    rows = await db.execute(select(AuditChainHead.__table__))
    return {
        (row.aggregate_type, row.aggregate_id): (
            row.last_sequence,
            row.last_hash,
            row.signature,
        )
        for row in rows.all()
    }


async def _set_mark(db, chain: tuple[str, str], **values: object) -> None:
    await db.execute(
        update(AuditChainHead)
        .where(
            AuditChainHead.aggregate_type == chain[0],
            AuditChainHead.aggregate_id == chain[1],
        )
        .values(**values)
    )


async def _faults(
    signer: SecureAuditService, db, **filters: object
) -> list[tuple[tuple[str, str], AuditHeadFault]]:
    report = await signer.verify_chains(db, **filters)
    return [(problem.chain, problem.fault) for problem in report.head_problems]


def _flags(events: list[StoredEvent]) -> list[object]:
    return [event.metadata_.get("_audit_head_mark") for event in events]


def test_the_signed_mark_is_fixed_byte_for_byte(signer: SecureAuditService) -> None:
    signed = (
        b'{"aggregate_id":"g-1","aggregate_type":"grade","hash":"ab",'
        b'"purpose":"audit-chain-head","sequence":2,"version":1}'
    )

    assert signer._head_signature(_CHAIN, (2, "ab")) == (
        "h1:" + hmac.new(_KEY, signed, sha256).hexdigest()
    )


# --- writing ------------------------------------------------------------------


async def test_every_record_takes_the_head_mark_of_its_chain_with_it(
    db_session, signer: SecureAuditService
) -> None:
    events = await _write(signer, db_session, 2)

    newest = events[-1]
    assert await _marks(db_session) == {
        _CHAIN: (2, newest.hash, signer._head_signature(_CHAIN, (2, newest.hash)))
    }
    assert _flags(events) == [1, 1]
    report = await signer.verify_chains(db_session)
    assert report.is_valid
    assert report.chains == {_CHAIN: (2, newest.hash)}
    assert (report.unmarked, report.behind) == (0, 0)


async def test_a_set_of_events_marks_every_chain_it_extends(
    db_session, signer: SecureAuditService
) -> None:
    ids = [UUID(int=1), UUID(int=2), UUID(int=3)]
    for _ in range(2):
        await signer.record_domain_events(
            db_session,
            event_type="LINKS_CHANGED",
            aggregate_type="schedule",
            events=[(aggregate_id, {}) for aggregate_id in ids],
        )

    marks = await _marks(db_session)
    assert {chain: mark[0] for chain, mark in marks.items()} == {
        ("schedule", str(aggregate_id)): 2 for aggregate_id in ids
    }
    assert (await signer.verify_chains(db_session)).is_valid


async def test_a_record_written_on_a_cut_chain_does_not_move_its_mark(
    db_session, signer: SecureAuditService
) -> None:
    events = await _write(signer, db_session, 3)
    before = await _marks(db_session)
    await _remove(db_session, events[-1])

    with captured_log_events(audit_service) as logged:
        written = await _write(signer, db_session, 2, first_minute=5)

    # The records link to what is there, as they always did.
    assert [(e.sequence_number, e.prev_hash) for e in written] == [
        (3, events[1].hash),
        (4, written[0].hash),
    ]
    assert _flags(written) == [None, None]
    assert await _marks(db_session) == before
    assert [(e["event"], e["log_level"], e["positional_args"]) for e in logged] == [
        (
            "Audit chain head mark not moved (%s): %s/%s",
            "error",
            (AuditHeadFault.SHORTENED, "grade", "g-1"),
        )
    ] * 2
    # The chain reaches past the mark again and is still reported.
    assert await _faults(signer, db_session) == [(_CHAIN, AuditHeadFault.SHORTENED)]


async def test_a_set_of_events_leaves_only_the_mark_of_a_cut_chain(
    db_session, signer: SecureAuditService
) -> None:
    ids = [UUID(int=1), UUID(int=2)]
    cut, whole = (("grade", str(aggregate_id)) for aggregate_id in ids)
    removed = await _write(signer, db_session, 2, chain=cut)
    await _write(signer, db_session, 2, chain=whole)
    await _remove(db_session, removed[-1])

    await signer.record_domain_events(
        db_session,
        event_type="ADDED",
        aggregate_type="grade",
        events=[(aggregate_id, {}) for aggregate_id in ids],
    )

    marks = await _marks(db_session)
    assert (marks[cut][0], marks[cut][1]) == (2, removed[-1].hash)
    assert marks[whole][0] == 3
    assert await _faults(signer, db_session) == [(cut, AuditHeadFault.SHORTENED)]


async def test_a_later_write_does_not_bring_back_a_removed_mark(
    db_session, signer: SecureAuditService
) -> None:
    events = await _write(signer, db_session, 3)
    await _remove(db_session, events[-1])
    await db_session.execute(delete(AuditChainHead))

    with captured_log_events(audit_service) as logged:
        written = await _write(signer, db_session, 2, first_minute=5)

    assert _flags(written) == [None, None]
    assert await _marks(db_session) == {}
    assert [event["positional_args"] for event in logged] == [
        (AuditHeadFault.MISSING, "grade", "g-1")
    ] * 2
    assert await _faults(signer, db_session) == [(_CHAIN, AuditHeadFault.MISSING)]


async def test_a_set_of_events_gives_no_mark_back_to_the_chain_that_lost_it(
    db_session, signer: SecureAuditService
) -> None:
    ids = [UUID(int=1), UUID(int=2), UUID(int=3)]
    lost, old, new = (("grade", str(aggregate_id)) for aggregate_id in ids)
    await _write(signer, db_session, 2, chain=lost)
    await db_session.execute(delete(AuditChainHead))
    await _write_as_an_older_release(signer, db_session, 1, chain=old)

    await signer.record_domain_events(
        db_session,
        event_type="ADDED",
        aggregate_type="grade",
        events=[(aggregate_id, {}) for aggregate_id in ids],
    )

    marks = await _marks(db_session)
    assert {chain: mark[0] for chain, mark in marks.items()} == {old: 2, new: 1}
    assert await _faults(signer, db_session) == [(lost, AuditHeadFault.MISSING)]


async def test_a_flag_outside_the_chain_does_not_stop_its_mark(
    db_session, signer: SecureAuditService
) -> None:
    await _write_as_an_older_release(signer, db_session, 1)
    # An outbox row, which any login that may add rows could write.
    db_session.add(
        StoredEvent(
            event_type="NOTIFY",
            aggregate_type=_CHAIN[0],
            aggregate_id=_CHAIN[1],
            payload={},
            metadata_={"_audit_head_mark": 1},
            created_at=_at(2),
        )
    )
    await db_session.flush()

    await _write(signer, db_session, first_minute=3)

    assert (await _marks(db_session))[_CHAIN][0] == 2


async def test_a_record_does_not_move_an_earlier_mark_that_was_put_back(
    db_session, signer: SecureAuditService
) -> None:
    await _write(signer, db_session)
    earlier = (await _marks(db_session))[_CHAIN]
    await _write(signer, db_session, first_minute=1)
    await _set_mark(
        db_session,
        _CHAIN,
        last_sequence=earlier[0],
        last_hash=earlier[1],
        signature=earlier[2],
    )

    with captured_log_events(audit_service) as logged:
        written = await _write(signer, db_session, 2, first_minute=5)

    assert _flags(written) == [None, None]
    assert (await _marks(db_session))[_CHAIN] == earlier
    assert [event["positional_args"][0] for event in logged] == [
        AuditHeadFault.OUTDATED
    ] * 2
    assert await _faults(signer, db_session) == [(_CHAIN, AuditHeadFault.OUTDATED)]


async def test_a_mark_that_does_not_verify_is_reported_and_left(
    db_session, signer: SecureAuditService
) -> None:
    await _write(signer, db_session, 1)
    # A signature that is not even ASCII must not break the comparison.
    await _set_mark(db_session, _CHAIN, signature="h1:é")

    with captured_log_events(audit_service) as logged:
        (written,) = await _write(signer, db_session, first_minute=1)

    assert _flags([written]) == [None]
    assert (await _marks(db_session))[_CHAIN][2] == "h1:é"
    assert [event["positional_args"][0] for event in logged] == [
        AuditHeadFault.INVALID_SIGNATURE
    ]
    report = await signer.verify_chains(db_session)
    (problem,) = report.head_problems
    assert (problem.fault, problem.message) == (
        AuditHeadFault.INVALID_SIGNATURE,
        "the signature of the head mark does not verify",
    )


# --- verification -------------------------------------------------------------


async def test_a_chain_cut_at_the_end_is_reported(
    db_session, signer: SecureAuditService
) -> None:
    events = await _write(signer, db_session, 3)
    await _remove(db_session, events[-1])

    assert await signer.verify_chain_integrity(db_session) == (
        False,
        None,
        f"grade/g-1: {_SHORTENED_AT_3}",
    )
    report = await signer.verify_chains(db_session)
    # The records that are left link up: only the mark shows what is missing.
    assert report.chain_failure is None
    assert not report.is_valid


async def test_a_chain_removed_whole_is_reported(
    db_session, signer: SecureAuditService
) -> None:
    await _remove(db_session, *await _write(signer, db_session, 2))

    report = await signer.verify_chains(
        db_session, aggregate_type="grade", aggregate_id="g-1"
    )

    (problem,) = report.head_problems
    assert problem.fault is AuditHeadFault.SHORTENED
    assert "(newest record: none)" in problem.message
    other = await signer.verify_chains(db_session, aggregate_type="schedule")
    assert other.is_valid


async def test_records_stripped_of_their_chain_fields_count_as_removed(
    db_session, signer: SecureAuditService
) -> None:
    events = await _write(signer, db_session, 2)
    await db_session.execute(
        update(StoredEvent)
        .where(StoredEvent.id == events[-1].id)
        .values(sequence_number=None, prev_hash=None, hash=None, metadata_=None)
    )

    assert await _faults(signer, db_session) == [(_CHAIN, AuditHeadFault.SHORTENED)]


async def test_a_removed_mark_is_reported(
    db_session, signer: SecureAuditService
) -> None:
    events = await _write(signer, db_session, 2)
    await _remove(db_session, events[-1])
    await db_session.execute(delete(AuditChainHead))

    assert await signer.verify_chain_integrity(db_session) == (
        False,
        None,
        "grade/g-1: the head mark is missing, although the chain holds records "
        "that were written with one",
    )
    assert await _faults(signer, db_session) == [(_CHAIN, AuditHeadFault.MISSING)]


async def test_a_flag_that_no_signature_covers_is_not_counted(
    db_session, signer: SecureAuditService
) -> None:
    # A record of the oldest scheme: its hash does not cover the metadata.
    event = StoredEvent(
        event_type="GRADE_ASSIGNED",
        aggregate_type="grade",
        aggregate_id="g-1",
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

    report = await signer.verify_chains(db_session)

    assert report.is_valid
    assert report.unmarked == 1


async def test_a_chain_written_before_the_marks_is_not_yet_marked(
    db_session, signer: SecureAuditService
) -> None:
    first = await _write_as_an_older_release(signer, db_session, 1)
    await _write_as_an_older_release(signer, db_session, 2, first.hash)

    report = await signer.verify_chains(db_session)
    assert report.is_valid
    assert report.unmarked == 1
    assert await signer.verify_chain_integrity(db_session) == (True, None, None)

    (written,) = await _write(signer, db_session, first_minute=3)

    assert (await _marks(db_session))[_CHAIN][:2] == (3, written.hash)
    assert (await signer.verify_chains(db_session)).unmarked == 0


async def test_an_older_release_leaves_the_mark_behind_until_the_next_write(
    db_session, signer: SecureAuditService
) -> None:
    (first,) = await _write(signer, db_session)
    await _write_as_an_older_release(signer, db_session, 2, first.hash)

    report = await signer.verify_chains(db_session)
    assert report.is_valid
    assert report.behind == 1

    (written,) = await _write(signer, db_session, first_minute=3)

    assert (await _marks(db_session))[_CHAIN][:2] == (3, written.hash)
    assert (await signer.verify_chains(db_session)).behind == 0


async def test_a_mark_moved_from_another_chain_does_not_verify(
    db_session, signer: SecureAuditService
) -> None:
    other = ("grade", "g-2")
    await _write(signer, db_session, 2)
    await _write(signer, db_session, 1, chain=other)
    sequence, record_hash, signature = (await _marks(db_session))[other]
    await _set_mark(
        db_session,
        _CHAIN,
        last_sequence=sequence,
        last_hash=record_hash,
        signature=signature,
    )

    assert await _faults(signer, db_session) == [
        (_CHAIN, AuditHeadFault.INVALID_SIGNATURE)
    ]


async def test_an_earlier_mark_put_back_is_reported(
    db_session, signer: SecureAuditService
) -> None:
    await _write(signer, db_session)
    sequence, record_hash, signature = (await _marks(db_session))[_CHAIN]
    await _write(signer, db_session, first_minute=1)
    await _set_mark(
        db_session,
        _CHAIN,
        last_sequence=sequence,
        last_hash=record_hash,
        signature=signature,
    )

    (problem,) = (await signer.verify_chains(db_session)).head_problems

    assert (problem.fault, problem.message) == (
        AuditHeadFault.OUTDATED,
        "the head mark names record 1, but record 2 was written with a mark: an "
        "earlier mark was put back",
    )


@pytest.mark.parametrize("batch_size", [1, 2, 0])
async def test_every_mark_is_checked_whatever_the_page_size(
    db_session, signer: SecureAuditService, batch_size: int
) -> None:
    chains = [("grade", "a"), ("grade", "b"), ("schedule", "a"), ("schedule", "b")]
    written = {
        chain: await _write(signer, db_session, 2, chain=chain) for chain in chains
    }
    for chain in (chains[1], chains[3]):
        await _remove(db_session, written[chain][-1])

    assert await _faults(signer, db_session, batch_size=batch_size) == [
        (chains[1], AuditHeadFault.SHORTENED),
        (chains[3], AuditHeadFault.SHORTENED),
    ]


async def test_a_broken_record_is_reported_beside_the_marks(
    db_session, signer: SecureAuditService
) -> None:
    other = ("schedule", "s-1")
    tampered = await _write(signer, db_session)
    cut = await _write(signer, db_session, 2, chain=other)
    await db_session.execute(
        update(StoredEvent)
        .where(StoredEvent.id == tampered[0].id)
        .values(payload={"score": 100})
    )
    await _remove(db_session, cut[-1])
    db_session.expire_all()

    report = await signer.verify_chains(db_session)

    assert report.chain_failure is not None
    assert report.chain_failure[0] == str(tampered[0].id)
    assert [problem.chain for problem in report.head_problems] == [other]
    valid, failed_id, _error = await signer.verify_chain_integrity(db_session)
    assert (valid, failed_id) == (False, str(tampered[0].id))


# --- signing keys ---------------------------------------------------------------


async def test_marks_survive_a_key_rotation(db_session) -> None:
    before = SecureAuditService(signing_key=_KEY)
    rotated = SecureAuditService(signing_keys=[_NEW_KEY, _KEY])
    (first,) = await _write(before, db_session)
    assert (await rotated.verify_chains(db_session)).is_valid

    (second,) = await _write(rotated, db_session, first_minute=1)
    assert (await _marks(db_session))[_CHAIN][2] == rotated._head_signature(
        _CHAIN, (2, second.hash), _NEW_KEY
    )

    # An instance that has not got the new key yet leaves the mark alone.
    (third,) = await _write(before, db_session, first_minute=2)
    assert _flags([first, second, third]) == [1, 1, None]
    assert (await _marks(db_session))[_CHAIN][:2] == (2, second.hash)
    report = await rotated.verify_chains(db_session)
    assert report.is_valid
    assert report.behind == 1


# --- time travel ----------------------------------------------------------------


async def test_time_travel_fails_every_moment_of_a_cut_chain(
    db_session, signer: SecureAuditService
) -> None:
    events = await _write(signer, db_session, 3)

    async def at(moment: datetime, **options: object) -> tuple[int, bool]:
        _state, replayed, valid = await signer.reconstruct_state(
            db_session, *_CHAIN, moment, **options
        )
        return replayed, valid

    assert await at(_at(0)) == (1, True)
    assert await at(_at(-1)) == (0, True)

    await _remove(db_session, events[-1])

    assert await at(_at(0)) == (1, False)
    assert await at(_at(-1)) == (0, False)
    assert await at(_at(0), verify_chain=False) == (1, False)
    assert await at(_at(-1), verify_chain=False) == (0, False)


async def test_time_travel_reports_an_emptied_chain_and_a_removed_mark(
    db_session, signer: SecureAuditService
) -> None:
    await _write(signer, db_session, 2)
    await db_session.execute(delete(AuditChainHead))

    state, replayed, valid = await signer.reconstruct_state(db_session, *_CHAIN, _at(5))
    assert (replayed, valid) == (2, False)
    assert state is not None

    emptied = ("grade", "g-2")
    await _remove(db_session, *await _write(signer, db_session, 2, chain=emptied))

    assert await signer.reconstruct_state(db_session, *emptied, _at(5)) == (
        None,
        0,
        False,
    )


# --- the controlled marking step -------------------------------------------------


async def test_marking_gives_old_chains_their_mark_once(
    db_session, signer: SecureAuditService
) -> None:
    first = await _write_as_an_older_release(signer, db_session, 1)
    second = await _write_as_an_older_release(signer, db_session, 2, first.hash)

    assert await signer.list_chains(db_session) == [_CHAIN]
    assert await signer.mark_chain(db_session, _CHAIN) is AuditMarkOutcome.MARKED
    assert (await _marks(db_session))[_CHAIN][:2] == (2, second.hash)
    assert await signer.mark_chain(db_session, _CHAIN) is AuditMarkOutcome.CURRENT

    third = await _write_as_an_older_release(signer, db_session, 3, second.hash)

    assert await signer.mark_chain(db_session, _CHAIN) is AuditMarkOutcome.ADVANCED
    assert (await _marks(db_session))[_CHAIN][:2] == (3, third.hash)
    # From now on the chain cannot lose its newest records unnoticed.
    await _remove(db_session, third)
    assert await _faults(signer, db_session) == [(_CHAIN, AuditHeadFault.SHORTENED)]
    assert await signer.mark_chain(db_session, _CHAIN) is AuditMarkOutcome.SUSPECT


async def test_marking_does_not_replace_a_missing_mark_unless_told_to(
    db_session, signer: SecureAuditService
) -> None:
    events = await _write(signer, db_session, 2)
    await db_session.execute(delete(AuditChainHead))

    assert await signer.mark_chain(db_session, _CHAIN) is AuditMarkOutcome.MISSING
    assert await _marks(db_session) == {}

    outcome = await signer.mark_chain(db_session, _CHAIN, accept_missing=True)

    assert outcome is AuditMarkOutcome.MARKED
    assert (await _marks(db_session))[_CHAIN][:2] == (2, events[-1].hash)
    assert (await signer.verify_chains(db_session)).is_valid


async def test_marking_skips_a_chain_that_does_not_verify(
    db_session, signer: SecureAuditService
) -> None:
    await _write_as_an_older_release(signer, db_session, 2)

    assert await signer.mark_chain(db_session, _CHAIN) is AuditMarkOutcome.BROKEN
    assert await signer.mark_chain(db_session, ("grade", "no-records")) is (
        AuditMarkOutcome.BROKEN
    )
    assert await _marks(db_session) == {}


async def test_outbox_rows_are_not_chains(
    db_session, signer: SecureAuditService
) -> None:
    db_session.add(
        StoredEvent(
            event_type="NOTIFY",
            aggregate_type="Notification",
            aggregate_id="n-1",
            payload={},
            created_at=_at(0),
        )
    )
    await db_session.flush()

    assert await signer.list_chains(db_session) == []
    report = await signer.verify_chains(db_session)
    assert (report.is_valid, report.chains, report.unmarked) == (True, {}, 0)


class _Postgres:
    """A PostgreSQL session over an empty database, keeping what it was sent."""

    def __init__(self) -> None:
        self.statements: list[str] = []

    def get_bind(self):
        return SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))

    async def execute(self, statement, rows=None):
        compiled = statement.compile(dialect=postgresql.dialect())
        self.statements.append(str(compiled))
        return SimpleNamespace(
            all=list, scalars=lambda: SimpleNamespace(all=lambda: [])
        )


async def test_marking_holds_the_chain_lock_of_the_writers(
    signer: SecureAuditService,
) -> None:
    database = _Postgres()

    await signer.mark_chain(database, _CHAIN)

    assert "pg_advisory_xact_lock" in database.statements[0]
    assert "FROM stored_events" in database.statements[1]


async def test_on_postgresql_a_mark_is_written_as_an_upsert(
    signer: SecureAuditService,
) -> None:
    database = _Postgres()
    record = SimpleNamespace(
        aggregate_type="grade", aggregate_id="g-1", sequence_number=1, hash="ab"
    )

    await signer._store_heads(database, [record])
    await signer._store_heads(database, [])

    (statement,) = database.statements
    assert "ON CONFLICT (aggregate_type, aggregate_id) DO UPDATE SET" in statement


# --- checkpoints ----------------------------------------------------------------


async def test_a_checkpoint_shows_what_an_older_database_lacks(
    db_session, signer: SecureAuditService
) -> None:
    other = ("schedule", "s-1")
    await _write(signer, db_session, 2)
    await _write(signer, db_session, 1, chain=other)
    report = await signer.verify_chains(db_session)
    document = signer.build_checkpoint(report.chains, _at(9))

    checkpoint = signer.read_checkpoint(document)

    assert checkpoint.created_at == _at(9).isoformat()
    assert checkpoint.chains == report.chains
    assert await signer.missing_from(db_session, checkpoint) == []

    # Chains may grow: the checkpoint's record is still there.
    await _write(signer, db_session, 1, first_minute=3)
    assert await signer.missing_from(db_session, checkpoint, batch_size=1) == []

    # An older, consistent state: the records and the mark of an earlier moment.
    await _remove(db_session, *(await db_session.scalars(select(StoredEvent))).all())
    await db_session.execute(delete(AuditChainHead))
    db_session.expunge_all()
    # A record's hash does not cover its row id: another moment, another record.
    await _write(signer, db_session, 1, chain=other, first_minute=7)
    assert (await signer.verify_chains(db_session)).is_valid
    assert await signer.missing_from(db_session, checkpoint, batch_size=1) == [
        _CHAIN,
        other,
    ]


def test_a_checkpoint_is_signed_and_keeps_its_bytes(
    signer: SecureAuditService,
) -> None:
    document = signer.build_checkpoint({_CHAIN: (2, "ab"), ("a", "b"): (1, "cd")}, _AT)

    body = (
        b'{"chains":[["a","b",1,"cd"],["grade","g-1",2,"ab"]],'
        b'"created_at":"2026-03-04T05:06:07+00:00",'
        b'"purpose":"audit-chain-checkpoint","version":1}'
    )
    assert json.loads(document)["signature"] == (
        "c1:" + hmac.new(_KEY, body, sha256).hexdigest()
    )
    rotated = SecureAuditService(signing_keys=[_NEW_KEY, _KEY])
    assert rotated.read_checkpoint(document).chains[_CHAIN] == (2, "ab")


def _altered(**changes: object) -> str:
    document = SecureAuditService(signing_key=_KEY).build_checkpoint(
        {_CHAIN: (2, "ab")}, _AT
    )
    return json.dumps({**json.loads(document), **changes})


@pytest.mark.parametrize(
    ("document", "reason"),
    [
        ("not json", "not an audit chain checkpoint"),
        ("[]", "not an audit chain checkpoint"),
        ("{}", "not an audit chain checkpoint"),
        (_altered(chains=[["grade", "g-1", 2]]), "not an audit chain checkpoint"),
        (_altered(signature=None), "not an audit chain checkpoint"),
        (
            _altered(chains=[["grade", "g-1", 1, "ab"]]),
            "the checkpoint signature does not verify",
        ),
        (_altered(version=2), "the checkpoint signature does not verify"),
    ],
)
def test_anything_but_a_signed_checkpoint_is_refused(
    signer: SecureAuditService, document: str, reason: str
) -> None:
    with pytest.raises(ValueError, match=f"^{reason}$"):
        signer.read_checkpoint(document)


def test_a_checkpoint_of_another_key_is_refused() -> None:
    other = SecureAuditService(signing_key=_NEW_KEY)

    with pytest.raises(ValueError, match=r"^the checkpoint signature does not verify$"):
        other.read_checkpoint(_altered())
