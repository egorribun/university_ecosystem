"""Exact audit records, signed bytes and chain order."""

from __future__ import annotations

import json
import logging
import sys
from contextlib import contextmanager
from datetime import UTC, date, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from uuid import UUID

import pytest
from sqlalchemy import select
from sqlalchemy.dialects import postgresql
from starlette.requests import Request

from app.models.domain_events import AuditChainHead, StoredEvent
from app.services.audit_service import (
    AuditService,
    SecureAuditService,
    SecurityEvent,
    _is_unchained_outbox_row,
    auditable,
)

_NOW = datetime(2026, 3, 4, 5, 6, 7, 890000, tzinfo=UTC)
_KEY = b"first-signing-key"
_GRADE_1_LOCK = 7683040087987357307
_GRADE_5_LOCK = -3455715249511311724


class _FixedClock(datetime):
    """A clock whose local time is three hours ahead of UTC."""

    @classmethod
    def now(cls, tz=None):
        if tz is None:
            return datetime(2026, 3, 4, 8, 6, 7, 890000)
        return _NOW.astimezone(tz)


class _ThreeHoursAhead(datetime):
    """A time whose host zone, used when none is given, is UTC+3."""

    def astimezone(self, tz=None):
        zone = timezone(timedelta(hours=3))
        local = self if self.tzinfo else self.replace(tzinfo=zone)
        return datetime.astimezone(local, tz or zone)


class _FakeAuditor:
    def __init__(self) -> None:
        self.calls: list[tuple[tuple, dict]] = []

    def log(self, *args, **kwargs) -> None:
        self.calls.append((args, kwargs))


@pytest.fixture
def signer() -> SecureAuditService:
    return SecureAuditService(signing_key=_KEY)


class _Collector(logging.Handler):
    def __init__(self) -> None:
        super().__init__(level=logging.DEBUG)
        self.records: list[logging.LogRecord] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.records.append(record)


@contextmanager
def _records_of(name: str):
    """Collect the records of one logger, whatever other tests did to logging."""
    target = logging.getLogger(name)
    collector = _Collector()
    previous = target.level, target.disabled
    target.addHandler(collector)
    target.setLevel(logging.DEBUG)
    target.disabled = False
    try:
        yield collector.records
    finally:
        target.removeHandler(collector)
        target.setLevel(previous[0])
        target.disabled = previous[1]


@pytest.mark.parametrize(
    "key",
    [
        "password",
        "new_password",
        "old_password",
        "passcode",
        "otp",
        "code",
        "token",
        "access_token",
        "refresh_token",
        "secret",
        "email",
        "phone",
        "phone_number",
        "address",
        "full_name",
        "credit_card",
        "cvv",
        "ssn",
        "jwt",
        "credential",
        "api_key",
        "session_token",
        "client_secret",
        "signing_key",
        "db_pwd",
        "admin_password",
        "Api_Key",
    ],
)
def test_every_sensitive_field_name_is_redacted(key: str) -> None:
    assert AuditService()._redact_sensitive({key: "value", "note": "kept"}) == {
        key: "***REDACTED***",
        "note": "kept",
    }


@pytest.mark.parametrize(
    ("event", "logger_name"),
    [
        ("auth.logout", "app.auth"),
        ("password.change", "app.users.audit"),
        ("users.create", "app.users.audit"),
        ("mfa.disable", "app.mfa"),
        ("admin.role.change", "app.admin"),
        ("access.denied", "app.access"),
        ("system.other", "app.audit"),
    ],
)
def test_an_event_is_written_by_the_logger_of_its_component(
    event: str, logger_name: str
) -> None:
    with _records_of(logger_name) as records:
        AuditService().log(event)

    assert [json.loads(record.getMessage())["event"] for record in records] == [event]


def test_the_record_carries_the_whole_event_as_json_and_as_fields() -> None:
    user_id = UUID("00000000-0000-0000-0000-000000000007")
    request = Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/api/v1/auth/logout",
            "query_string": b"",
            "headers": [],
            "client": ("203.0.113.9", 4321),
            "server": ("testserver", 80),
            "scheme": "http",
        }
    )
    with (
        patch("app.services.audit_service.get_request_id", return_value="req-1"),
        _records_of("app.auth") as records,
    ):
        AuditService().log(
            SecurityEvent.AUTH_LOGOUT,
            request,
            user_id,
            level=logging.WARNING,
            reason="requested",
            subject=UUID("00000000-0000-0000-0000-000000000008"),
            dropped=None,
        )

    (record,) = records
    expected = {
        "event": "auth.logout",
        "user_id": str(user_id),
        "request_id": "req-1",
        "ip": "203.0.113.9",
        "path": "/api/v1/auth/logout",
        "method": "POST",
        "reason": "requested",
        "subject": "00000000-0000-0000-0000-000000000008",
    }
    assert record.levelno == logging.WARNING
    assert json.loads(record.getMessage()) == expected
    assert record.ip == "203.0.113.9"
    assert record.method == "POST"


def test_an_event_without_user_request_or_request_id_omits_those_fields() -> None:
    with (
        patch("app.services.audit_service.get_request_id", return_value=None),
        _records_of("app.audit") as records,
    ):
        AuditService().log("system.other")

    assert [json.loads(record.getMessage()) for record in records] == [
        {"event": "system.other"}
    ]


@pytest.mark.parametrize("client", [None, object()], ids=["no-client", "no-host"])
def test_a_request_without_a_client_host_is_logged_without_an_address(
    client: object,
) -> None:
    request = SimpleNamespace(
        client=client, url=SimpleNamespace(path="/socket"), method="GET"
    )

    with _records_of("app.audit") as records:
        AuditService().log("system.other", request)

    payload = json.loads(records[0].getMessage())
    assert "ip" not in payload
    assert payload["path"] == "/socket"


@pytest.mark.asyncio
async def test_auditable_records_neither_arguments_nor_result_by_default() -> None:
    auditor = _FakeAuditor()

    class Service:
        audit = auditor

        @auditable("users.create", user_id_param="user_id")
        async def create(self, request, user_id):
            return "done"

    assert await Service().create(request="r", user_id=5) == "done"
    assert auditor.calls == [(("users.create",), {"request": "r", "user_id": 5})]


@pytest.mark.parametrize(
    ("value", "reason"),
    [
        ("", "AUDIT_LOG_SECRET must not be empty"),
        (" , ", "AUDIT_LOG_SECRET must not be empty"),
    ],
)
def test_blank_signing_keys_are_refused_with_their_reason(
    value: str, reason: str
) -> None:
    with pytest.raises(ValueError, match=f"^{reason}$"):
        SecureAuditService._parse_signing_keys(value)


def test_an_empty_key_list_is_refused_with_its_reason() -> None:
    with pytest.raises(
        ValueError,
        match=r"^AUDIT_LOG_SECRET must provide at least one signing key$",
    ):
        SecureAuditService(signing_keys=[])


def _log_row(**values: object) -> SimpleNamespace:
    fields = dict.fromkeys(
        (
            "id",
            "actor_user_id",
            "subject_user_id",
            "resource_type",
            "resource_id",
            "action",
            "context",
            "ip_address",
            "user_agent",
            "created_at",
            "signature",
        )
    )
    return SimpleNamespace(**{**fields, **values})


def test_the_signed_payloads_of_an_empty_row_are_fixed_byte_for_byte(
    signer: SecureAuditService,
) -> None:
    now = "2026-03-04T05:06:07.890000+00:00"
    with patch("app.services.audit_service.datetime", _FixedClock):
        v2 = signer._signature_payload_v2(_log_row())
        pipe = signer._legacy_signature_payload(_log_row())
        array = signer._legacy_json_array_signature_payload(_log_row())
        batch = signer._legacy_json_array_signature_payload(
            _log_row(), batch_normalization=True
        )

    assert v2 == (
        '{"action":"","actor_user_id":"","context":null,'
        f'"created_at":"{now}","id":"","ip_address":"","resource_id":"",'
        '"resource_type":"","subject_user_id":"","user_agent":"","version":2}'
    )
    assert pipe == f"|||||||{now}"
    assert array == f'[null,null,null,null,null,null,null,null,"{now}"]'
    assert batch == f'[null,null,"",null,"",null,null,null,"{now}"]'


def test_the_legacy_array_payload_keeps_or_normalizes_stored_values(
    signer: SecureAuditService,
) -> None:
    row = _log_row(
        actor_user_id=1,
        subject_user_id=2,
        resource_type=3,
        resource_id=4,
        action=5,
        context={"a": 1},
        ip_address="198.51.100.1",
        user_agent="agent",
        created_at=_NOW,
    )
    tail = '{"a":1},"198.51.100.1","agent","2026-03-04T05:06:07.890000+00:00"]'

    assert signer._legacy_json_array_signature_payload(row) == (
        f'["1","2",3,4,5,{tail}'
    )
    assert signer._legacy_json_array_signature_payload(
        row, batch_normalization=True
    ) == (f'["1","2","3","4","5",{tail}')


def test_the_v2_payload_writes_values_json_cannot_hold_as_text(
    signer: SecureAuditService,
) -> None:
    row = _log_row(context={"at": date(2026, 3, 4)}, created_at=_NOW)

    assert '"context":{"at":"2026-03-04"}' in signer._signature_payload_v2(row)


def test_a_signature_of_non_hex_characters_is_invalid(
    signer: SecureAuditService,
) -> None:
    status = signer.signature_status(_log_row(signature="é" * 64, created_at=_NOW))

    assert status.is_valid is False
    assert status.signature_scheme == "invalid"
    assert status.authenticated_fields == ()


def test_a_row_without_signature_is_unsigned(signer: SecureAuditService) -> None:
    assert signer.signature_status(_log_row()).signature_scheme == "unsigned"


@pytest.mark.parametrize(
    ("signature", "covered"),
    [("v2:abc", True), ("abc", False), ("", False), (None, False)],
)
def test_only_a_v2_signature_covers_metadata(
    signature: str | None, covered: bool
) -> None:
    row = _log_row(signature=signature)

    assert SecureAuditService.signature_covers_metadata(row) is covered


def test_the_canonical_event_is_fixed_byte_for_byte() -> None:
    assert SecureAuditService.canonicalize_event_payload(7, 8, 9, {"b": 2, "a": 1}) == (
        '{"aggregate_id":"8","aggregate_type":"7","event_type":"9",'
        '"payload":{"a":1,"b":2},"version":1}'
    )


@pytest.mark.parametrize(
    ("metadata", "reason"),
    [
        ([], "event signature metadata must be an object"),
        ({"_audit_signature_version": 3}, "unsupported event signature version"),
    ],
)
def test_unusable_signature_metadata_is_refused_with_its_reason(
    metadata: object, reason: str
) -> None:
    with pytest.raises(ValueError, match=f"^{reason}$"):
        SecureAuditService._event_signature_metadata(metadata)


def test_the_chain_lock_of_an_aggregate_never_changes() -> None:
    lock = SecureAuditService._chain_lock_id

    assert lock("grade", "1") == _GRADE_1_LOCK
    assert lock("grade", "5") == _GRADE_5_LOCK


def _chain(signer: SecureAuditService, **overrides: object) -> StoredEvent:
    values: dict = {
        "event_type": "USER_CREATED",
        "aggregate_type": "user",
        "aggregate_id": "00000000-0000-0000-0000-000000000005",
        "payload": {"name": "A"},
        "actor_id": None,
        "created_at": _NOW,
        "marked": False,
    }
    prev_hash = overrides.pop("prev_hash", "0" * 64)
    sequence = overrides.pop("sequence", 1)
    return signer._chained_event(prev_hash, sequence, **{**values, **overrides})


def test_a_chained_event_carries_everything_the_outbox_needs(
    signer: SecureAuditService,
) -> None:
    event = _chain(signer, subject="events.user", version=4)

    assert event.aggregate_id == "00000000-0000-0000-0000-000000000005"
    assert event.aggregate_id_uuid == UUID("00000000-0000-0000-0000-000000000005")
    assert (event.status, event.subject, event.version) == (
        "pending",
        "events.user",
        4,
    )
    canonical = signer._canonicalize_stored_event(event)
    assert '"version":4' in canonical
    assert event.hash == signer.compute_event_hash(
        "0" * 64, canonical, _NOW.isoformat()
    )


def test_a_chained_event_defaults_to_version_one_and_the_utc_clock(
    signer: SecureAuditService,
) -> None:
    with patch("app.services.audit_service.datetime", _FixedClock):
        event = _chain(signer, created_at=None, aggregate_id="not-a-uuid")

    assert event.version == 1
    assert event.created_at == _NOW
    assert event.aggregate_id_uuid is None


def _prepare(signer: SecureAuditService, *, sqlite: bool = False, **entry: object):
    values = {"resource_type": "user", "action": "read", **entry}
    return signer._prepare_signed_log(values, sqlite=sqlite)


def test_a_row_without_a_time_is_stamped_in_utc(signer: SecureAuditService) -> None:
    with patch("app.services.audit_service.datetime", _FixedClock):
        row = _prepare(signer)

    assert row.created_at == _NOW


@pytest.mark.parametrize(
    "given",
    [
        _ThreeHoursAhead(2026, 3, 4, 5, 6, 7),
        _ThreeHoursAhead(2026, 3, 4, 8, 6, 7, tzinfo=timezone(timedelta(hours=3))),
    ],
    ids=["naive-is-utc", "aware-is-converted"],
)
def test_the_signed_time_does_not_depend_on_the_host_zone(
    signer: SecureAuditService, given: datetime
) -> None:
    stored = _prepare(signer, created_at=given).created_at

    assert stored.isoformat() == "2026-03-04T05:06:07+00:00"
    wall = _prepare(signer, sqlite=True, created_at=given).created_at
    assert wall.isoformat() == "2026-03-04T05:06:07"


def test_context_is_stored_in_its_json_form(signer: SecureAuditService) -> None:
    row = _prepare(
        signer,
        context={"id": UUID(int=1), "day": date(2026, 3, 4), "pair": (1, 2)},
    )

    assert row.context == {
        "id": "00000000-0000-0000-0000-000000000001",
        "day": "2026-03-04",
        "pair": [1, 2],
    }


def test_context_that_json_cannot_hold_is_refused_by_type_name(
    signer: SecureAuditService,
) -> None:
    with pytest.raises(
        TypeError, match=r"^Object of type set is not JSON serializable"
    ):
        _prepare(signer, context={"values": {1}})


# --- batch verification ------------------------------------------------------


@pytest.mark.parametrize(
    ("markers", "unchained"),
    [
        ({}, True),
        ({"metadata_": {"tenant_id": "t"}}, True),
        ({"sequence_number": 1}, False),
        ({"prev_hash": "p"}, False),
        ({"hash": "h"}, False),
        ({"metadata_": {"actor_id": None}}, False),
    ],
)
def test_only_a_row_without_any_chain_marker_is_outbox_data(
    markers: dict, unchained: bool
) -> None:
    assert _is_unchained_outbox_row(SimpleNamespace(**markers)) is unchained


def _linked(signer: SecureAuditService, count: int) -> list[StoredEvent]:
    events: list[StoredEvent] = []
    for number in range(1, count + 1):
        event = _chain(
            signer,
            sequence=number,
            prev_hash=events[-1].hash if events else "0" * 64,
        )
        event.id = UUID(int=number)
        events.append(event)
    return events


def test_a_chain_verifies_across_any_number_of_batches(
    signer: SecureAuditService,
) -> None:
    events = _linked(signer, 3)
    state: dict = {}

    for event in events:
        assert signer._verify_events_batch([event], state) == (True, None, None)

    assert state == {
        ("user", "00000000-0000-0000-0000-000000000005"): (4, events[-1].hash)
    }


@pytest.mark.parametrize(
    ("position", "field", "value", "message"),
    [
        (1, "sequence_number", 3, "Invalid chain sequence at index 1: expected 2"),
        (
            0,
            "prev_hash",
            "f" * 64,
            "Invalid chain root: first event must reference the zero hash",
        ),
        (0, "hash", "", "Invalid chain hash at index 0"),
        (0, "hash", 5, "Invalid chain hash at index 0"),
    ],
)
def test_a_broken_link_names_the_event_and_the_reason(
    signer: SecureAuditService,
    position: int,
    field: str,
    value: object,
    message: str,
) -> None:
    events = _linked(signer, 2)
    setattr(events[position], field, value)

    assert signer._verify_events_batch(events, {}) == (
        False,
        str(events[position].id),
        message,
    )


@pytest.mark.parametrize(
    ("failed_index", "failed_id"),
    [(1, str(UUID(int=2))), (-1, None), (2, None)],
)
def test_a_native_rejection_is_reported_with_the_event_it_names(
    signer: SecureAuditService,
    monkeypatch: pytest.MonkeyPatch,
    failed_index: int,
    failed_id: str | None,
) -> None:
    native = SimpleNamespace(
        verify_event_chain=lambda keys, prev, rows: (False, failed_index, "native")
    )
    monkeypatch.setitem(sys.modules, "rust_ext", native)

    assert signer._verify_events_batch(_linked(signer, 2), {}) == (
        False,
        failed_id,
        "native",
    )


def test_without_the_native_verifier_tampering_names_the_event(
    signer: SecureAuditService, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setitem(sys.modules, "rust_ext", None)
    events = _linked(signer, 2)
    events[1].payload = {"name": "B"}

    assert signer._verify_events_batch(events, {}) == (
        False,
        str(events[1].id),
        f"Payload or hash tampering detected at event {events[1].id} (USER_CREATED)",
    )


# --- chain verification against the database ----------------------------------


class _Pages:
    """Run the queries on a real session and remember the rows of every page."""

    def __init__(self, session) -> None:
        self._session = session
        self.pages: list[list[UUID]] = []

    async def execute(self, statement):
        assert len(self.pages) < 30, "the pages never end"
        result = await self._session.execute(statement)
        if statement.column_descriptions[0]["entity"] is AuditChainHead:
            return result
        rows = list(result.scalars().all())
        self.pages.append([row.id for row in rows])
        return SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: rows))


def _outbox_row(number: int, minute: int) -> StoredEvent:
    return StoredEvent(
        id=UUID(int=number),
        event_type="NOTIFY",
        aggregate_type="paged",
        aggregate_id="outbox",
        payload={},
        created_at=_NOW + timedelta(minutes=minute),
    )


async def _seed_pages(db_session, signer: SecureAuditService) -> list[UUID]:
    """Two chains and outbox rows with equal positions and times."""
    rows: dict[int, StoredEvent] = {}
    heads: dict[str, str] = {}
    for number, aggregate, sequence, minute in (
        (1, "a", 1, 2),
        (2, "b", 1, 2),
        (3, "c", 1, 3),
        (4, "a", 2, 1),
        (5, "b", 2, 4),
    ):
        event = _chain(
            signer,
            aggregate_type="paged",
            aggregate_id=aggregate,
            sequence=sequence,
            prev_hash=heads.get(aggregate, "0" * 64),
            created_at=_NOW + timedelta(minutes=minute),
        )
        event.id = UUID(int=number)
        heads[aggregate] = event.hash
        rows[number] = event
    for number, minute in ((6, 0), (7, 5), (8, 5), (9, 6)):
        rows[number] = _outbox_row(number, minute)
    for number in (9, 4, 7, 2, 5, 8, 1, 6, 3):
        db_session.add(rows[number])
    await db_session.flush()
    return [UUID(int=number) for number in range(1, 10)]


@pytest.mark.parametrize("batch_size", [1, 2, 3, 0, -5])
async def test_every_row_is_verified_exactly_once_in_chain_order(
    db_session, signer: SecureAuditService, batch_size: int
) -> None:
    expected = await _seed_pages(db_session, signer)
    pages = _Pages(db_session)

    result = await signer.verify_chain_integrity(
        pages, aggregate_type="paged", batch_size=batch_size
    )

    assert result == (True, None, None)
    size = max(1, batch_size)
    assert [row for page in pages.pages for row in page] == expected
    assert all(len(page) <= size for page in pages.pages)
    assert len(pages.pages[0]) == size


async def test_one_page_holds_a_thousand_rows_by_default(
    signer: SecureAuditService,
) -> None:
    statements = []

    async def execute(statement):
        statements.append(statement)
        return SimpleNamespace(all=list, scalars=lambda: SimpleNamespace(all=list))

    await signer.verify_chain_integrity(SimpleNamespace(execute=execute))

    # A page of records, then a page of head marks.
    assert [list(s.compile().params.values()) for s in statements] == [[1000], [1000]]


# --- writing into the chain ---------------------------------------------------


def _stored(
    aggregate_type: str, aggregate_id: str, number: int, sequence: int, minute: int
) -> StoredEvent:
    return StoredEvent(
        id=UUID(int=number),
        event_type="SEEDED",
        aggregate_type=aggregate_type,
        aggregate_id=aggregate_id,
        payload={},
        sequence_number=sequence,
        hash=f"{number:064d}",
        created_at=_NOW + timedelta(minutes=minute),
    )


async def _seed_heads(db_session) -> None:
    db_session.add_all(
        [
            _stored("head", "a", 1, 2, 1),
            _stored("head", "a", 2, 3, 0),
            _stored("head", "a", 3, 1, 9),
            _stored("head", "b", 4, 1, 1),
            _stored("head", "b", 5, 1, 2),
            _stored("head", "b", 6, 1, 0),
            _stored("head", "c", 8, 1, 1),
            _stored("head", "c", 9, 1, 1),
            _stored("head", "c", 7, 1, 1),
            _stored("other", "a", 10, 40, 40),
        ]
    )
    await db_session.flush()


_HEADS = {"a": (2, 4), "b": (5, 2), "c": (9, 2), "d": (None, 1)}


class _Recording:
    """The real session, remembering the statements it was given."""

    def __init__(self, session) -> None:
        self._session = session
        self.statements: list = []

    def __getattr__(self, name: str):
        return getattr(self._session, name)

    async def execute(self, statement, *parameters):
        self.statements.append(statement)
        return await self._session.execute(statement, *parameters)


@pytest.mark.parametrize("aggregate_id", sorted(_HEADS))
async def test_an_event_follows_the_newest_event_of_its_own_aggregate(
    db_session, signer: SecureAuditService, aggregate_id: str
) -> None:
    await _seed_heads(db_session)
    head, sequence = _HEADS[aggregate_id]
    database = _Recording(db_session)

    event = await signer.record_domain_event(
        database,
        event_type="ADDED",
        aggregate_type="head",
        aggregate_id=aggregate_id,
        payload={},
        subject="events.added",
    )

    assert event.sequence_number == sequence
    assert event.prev_hash == ("0" * 64 if head is None else f"{head:064d}")
    assert (event.version, event.subject) == (1, "events.added")
    # The head query locks the rows it returns: the head and nothing more.
    # Then the head mark is read and, the chain having none, written; before
    # that, a chain with records is asked whether it had one.
    head_query, mark_query, *lost_query, mark_write = database.statements
    assert len(lost_query) == (0 if head is None else 1)
    assert mark_query.column_descriptions[0]["entity"] is AuditChainHead
    assert mark_write.table is AuditChainHead.__table__
    await db_session.delete(event)
    await db_session.flush()
    locked = (await db_session.execute(head_query)).all()
    assert len(locked) == (0 if head is None else 1)


async def test_an_event_keeps_the_version_it_was_recorded_with(
    db_session, signer: SecureAuditService
) -> None:
    event = await signer.record_domain_event(
        db_session,
        event_type="ADDED",
        aggregate_type="head",
        aggregate_id="versioned",
        payload={},
        version=3,
    )

    assert event.version == 3


async def test_a_set_of_events_follows_the_same_heads(
    db_session, signer: SecureAuditService
) -> None:
    await _seed_heads(db_session)
    ids = sorted(_HEADS)
    # The set writer takes UUIDs; its ids are matched to rows by their text.
    await signer.record_domain_events(
        db_session,
        event_type="ADDED",
        aggregate_type="head",
        events=[(aggregate_id, {}) for aggregate_id in ids],
    )

    added = (
        await db_session.scalars(
            select(StoredEvent).where(StoredEvent.event_type == "ADDED")
        )
    ).all()
    assert {e.aggregate_id: (e.prev_hash, e.sequence_number) for e in added} == {
        key: ("0" * 64 if head is None else f"{head:064d}", sequence)
        for key, (head, sequence) in _HEADS.items()
    }


class _Postgres:
    """A PostgreSQL session with one transaction isolation and an empty chain."""

    def __init__(self, isolation: str) -> None:
        self._isolation = isolation
        self.locks: list[int] = []
        self.added: list[StoredEvent] = []

    def get_bind(self):
        return SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))

    async def scalar(self, statement):
        asked = list(statement.compile().params.values())
        return self._isolation if asked == ["transaction_isolation"] else None

    async def execute(self, statement, parameters=None):
        # The head marks are written with a list of rows, the locks with keys.
        if isinstance(parameters, dict):
            # The driver refuses a statement that asks for a value nobody gave.
            statement.compile(dialect=postgresql.dialect()).construct_params(parameters)
            self.locks.extend(parameters["keys"])
        return SimpleNamespace(all=list)

    def add_all(self, events) -> None:
        self.added.extend(events)

    async def flush(self) -> None:
        return None


@pytest.mark.parametrize("isolation", ["read committed", "read uncommitted"])
async def test_a_set_locks_every_aggregate_in_one_order(
    signer: SecureAuditService, isolation: str
) -> None:
    database = _Postgres(isolation)

    await signer.record_domain_events(
        database,
        event_type="ADDED",
        aggregate_type="grade",
        events=[("5", {}), ("1", {})],
    )

    assert database.locks == sorted([_GRADE_1_LOCK, _GRADE_5_LOCK])
    assert [event.aggregate_id for event in database.added] == ["5", "1"]


async def test_a_set_refuses_snapshot_isolation_before_any_lock(
    signer: SecureAuditService,
) -> None:
    database = _Postgres("repeatable read")

    with pytest.raises(
        ValueError,
        match=r"^Domain event writes require READ COMMITTED semantics$",
    ):
        await signer.record_domain_events(
            database,
            event_type="ADDED",
            aggregate_type="grade",
            events=[("1", {})],
        )

    assert database.locks == []
    assert database.added == []


# --- state reconstruction -----------------------------------------------------


def _event(event_type: str, payload: dict, *, version: int = 1, at=_NOW):
    return SimpleNamespace(
        event_type=event_type,
        payload=payload,
        version=version,
        created_at=at,
        aggregate_id="agg-1",
        sequence_number=version,
    )


async def _replay(signer: SecureAuditService, *events):
    class _Session:
        async def execute(self, statement):
            return SimpleNamespace(
                scalars=lambda: SimpleNamespace(all=lambda: list(events))
            )

    return await signer.reconstruct_state(
        _Session(), "user", "agg-1", _NOW, verify_chain=False
    )


@pytest.mark.parametrize(
    "event_type",
    [
        "SCHEDULE_CREATED",
        "ScheduleCreated",
        "GRADE_ASSIGNED",
        "GradeAssigned",
        "USER_CREATED",
        "UserCreated",
    ],
)
async def test_a_creation_event_starts_the_state_anew(
    signer: SecureAuditService, event_type: str
) -> None:
    state, replayed, valid = await _replay(
        signer,
        _event("USER_UPDATED", {"old": True}),
        _event(event_type, {"name": "A"}, version=2),
    )

    assert state == {
        "name": "A",
        "id": "agg-1",
        "_version": 2,
        "_created_at": _NOW.isoformat(),
    }
    assert (replayed, valid) == (2, False)


@pytest.mark.parametrize(
    "event_type",
    [
        "SCHEDULE_UPDATED",
        "ScheduleUpdated",
        "GRADE_MODIFIED",
        "GradeModified",
        "USER_UPDATED",
        "UserUpdated",
    ],
)
async def test_an_update_event_applies_changes_without_its_audit_fields(
    signer: SecureAuditService, event_type: str
) -> None:
    payload = {"score": 1, "old_score": 0, "reason": "r", "modified_by": "m"}

    state, _, _ = await _replay(signer, _event(event_type, payload, version=3))

    assert state == {"score": 1, "_version": 3, "_updated_at": _NOW.isoformat()}


async def test_a_change_list_stores_new_values_and_plain_values(
    signer: SecureAuditService,
) -> None:
    changes = {
        "room": {"old": "1", "new": "2"},
        "title": "renewal",
        "meta": {"note": "x"},
    }

    state, _, _ = await _replay(signer, _event("USER_UPDATED", {"changes": changes}))

    assert state is not None
    assert (state["room"], state["title"], state["meta"]) == (
        "2",
        "renewal",
        {"note": "x"},
    )


@pytest.mark.parametrize(
    "event_type",
    [
        "SCHEDULE_DELETED",
        "ScheduleDeleted",
        "GRADE_DELETED",
        "GradeDeleted",
        "USER_DELETED",
        "UserDeleted",
    ],
)
async def test_a_deletion_event_leaves_only_the_deletion(
    signer: SecureAuditService, event_type: str
) -> None:
    created = _event("USER_CREATED", {"name": "A"})

    state, _, _ = await _replay(signer, created, _event(event_type, {}, version=2))

    assert state == {"_deleted": True, "_deleted_at": _NOW.isoformat()}


async def test_a_deletion_without_a_time_says_so(signer: SecureAuditService) -> None:
    state, _, _ = await _replay(signer, _event("USER_DELETED", {}, at=None))

    assert state == {"_deleted": True, "_deleted_at": None}


async def test_an_unknown_event_is_merged_and_stamped(
    signer: SecureAuditService,
) -> None:
    state, _, _ = await _replay(
        signer,
        _event("IMPORTED", {"a": 1}),
        _event("TOUCHED", {"b": 2}, version=2),
    )

    assert state == {"a": 1, "b": 2, "_version": 2, "_updated_at": _NOW.isoformat()}


async def test_the_state_is_a_copy_of_the_stored_payload(
    signer: SecureAuditService,
) -> None:
    created = _event("USER_CREATED", {"tags": ["a"]})

    state, _, _ = await _replay(signer, created)
    assert state is not None
    state["tags"].append("b")

    assert created.payload == {"tags": ["a"]}


@pytest.mark.parametrize(
    "target",
    [
        datetime(2026, 3, 4, 5, 6, 7),
        datetime(2026, 3, 4, 8, 6, 7, tzinfo=timezone(timedelta(hours=3))),
    ],
    ids=["naive-is-utc", "aware-is-kept"],
)
async def test_the_requested_moment_is_the_one_queried(
    signer: SecureAuditService, target: datetime
) -> None:
    moments = []

    async def execute(statement):
        moments.extend(
            value
            for value in statement.compile().params.values()
            if isinstance(value, datetime)
        )
        return SimpleNamespace(all=list, scalars=lambda: SimpleNamespace(all=list))

    result = await signer.reconstruct_state(
        SimpleNamespace(execute=execute), "user", "agg-1", target
    )

    assert result == (None, 0, True)
    assert [moment.utcoffset() is not None for moment in moments] == [True]
    assert moments == [datetime(2026, 3, 4, 5, 6, 7, tzinfo=UTC)]


async def test_replay_takes_this_aggregate_up_to_the_moment_in_chain_order(
    db_session, signer: SecureAuditService
) -> None:
    def row(number, aggregate_type, sequence, minute, name):
        event = _stored(aggregate_type, "r", number, sequence, minute)
        event.event_type = "CHANGED"
        event.payload = {"name": name, name: True}
        return event

    db_session.add_all(
        [
            row(3, "replay", 2, 0, "third"),
            row(2, "replay", 1, 5, "second"),
            row(4, "replay", 2, 0, "fourth"),
            row(1, "replay", 1, 1, "first"),
            row(5, "replay", 3, 6, "late"),
            row(6, "unrelated", 9, 0, "foreign"),
        ]
    )
    await db_session.flush()

    state, replayed, _ = await signer.reconstruct_state(
        db_session,
        "replay",
        "r",
        _NOW + timedelta(minutes=5),
        verify_chain=False,
    )

    assert replayed == 4
    assert state is not None
    assert state["name"] == "fourth"
    assert "late" not in state
    assert "foreign" not in state


async def test_an_empty_set_of_events_touches_no_database(
    signer: SecureAuditService,
) -> None:
    database = MagicMock()

    await signer.record_domain_events(
        database, event_type="ADDED", aggregate_type="grade", events=[]
    )

    assert database.mock_calls == []
