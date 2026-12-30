"""Canonical explicit-order main-feed cursors, independent of database I/O."""

import base64
import hashlib
import json
import uuid
from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.services import attendance_tokens
from app.services import event_service as service
from tests.helpers.issued_token import read_issued_token

_ORDER = "starts_at_asc"
_USER_ID = uuid.UUID("00000000-0000-0000-0000-000000000123")
_EVENT_ID = uuid.UUID("abcdefab-1234-5678-9abc-def012345678")
_STARTS_AT = datetime(2027, 1, 2, 3, 4, 5, tzinfo=UTC)


def _context(**changes):
    values = {
        "user_id": _USER_ID,
        "locale": "ru",
        "limit": 20,
        "search": "",
        "event_type": "",
        "location": "",
        "is_active": True,
        "order": _ORDER,
    }
    values.update(changes)
    return service._events_cursor_binding(**values)


def _token(raw):
    return "e2:" + base64.urlsafe_b64encode(raw).decode().rstrip("=")


def _payload():
    return {
        "v": 2,
        "order": _ORDER,
        "filter": _context(),
        "key": {"starts_at": _STARTS_AT.isoformat(), "id": str(_EVENT_ID)},
    }


def _canonical(payload):
    return json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()


@pytest.mark.parametrize(
    "starts_at",
    [
        _STARTS_AT,
        _STARTS_AT.replace(tzinfo=None),
        _STARTS_AT.astimezone(timezone(timedelta(hours=3))),
    ],
    ids=["utc", "sqlite-naive", "offset"],
)
def test_explicit_event_cursor_round_trip_is_canonical(starts_at):
    binding = _context()
    cursor = service._encode_events_cursor(
        order=_ORDER, binding=binding, starts_at=starts_at, event_id=_EVENT_ID
    )
    assert cursor == _token(_canonical(_payload()))
    assert service._decode_events_cursor(cursor, order=_ORDER, binding=binding) == (
        _STARTS_AT,
        _EVENT_ID,
    )


def test_absent_explicit_event_cursor_starts_a_first_page():
    assert service._decode_events_cursor(None, order=_ORDER, binding=_context()) is None


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("user_id", uuid.UUID("00000000-0000-0000-0000-000000000789")),
        ("locale", "en"),
        ("limit", 21),
        ("search", "seminar"),
        ("event_type", "conference"),
        ("location", "Main Hall"),
        ("is_active", False),
        ("order", "starts_at_desc"),
    ],
)
def test_explicit_event_cursor_binds_every_query_context_field(field, value):
    binding = _context()
    changed = _context(**{field: value})
    assert changed != binding
    cursor = _token(_canonical(_payload()))
    with pytest.raises(service.InvalidEventsCursor):
        service._decode_events_cursor(cursor, order=_ORDER, binding=changed)


@pytest.mark.parametrize("user_id", [None, _USER_ID])
def test_explicit_event_cursor_binding_is_deterministic(user_id):
    assert _context(user_id=user_id) == _context(user_id=user_id)


def test_explicit_event_cursor_rejects_opposite_direction():
    cursor = _token(_canonical(_payload()))
    with pytest.raises(service.InvalidEventsCursor):
        service._decode_events_cursor(
            cursor, order="starts_at_desc", binding=_context()
        )


@pytest.mark.parametrize(
    "payload",
    [
        None,
        [],
        {**_payload(), "v": True},
        {**_payload(), "v": "2"},
        {**_payload(), "v": 3},
        {**_payload(), "unknown": "field"},
        {**_payload(), "key": []},
        {**_payload(), "key": {"id": str(_EVENT_ID)}},
        {**_payload(), "key": {"starts_at": 12, "id": str(_EVENT_ID)}},
        {**_payload(), "key": {"starts_at": _STARTS_AT.isoformat(), "id": 12}},
        {**_payload(), "key": {"starts_at": "not-a-date", "id": str(_EVENT_ID)}},
        {
            **_payload(),
            "key": {"starts_at": "2027-01-02T03:04:05", "id": str(_EVENT_ID)},
        },
        {
            **_payload(),
            "key": {"starts_at": "2027-01-02T03:04:05Z", "id": str(_EVENT_ID)},
        },
        {
            **_payload(),
            "key": {"starts_at": "2027-01-02T06:04:05+03:00", "id": str(_EVENT_ID)},
        },
        {
            **_payload(),
            "key": {"starts_at": _STARTS_AT.isoformat(), "id": "not-a-uuid"},
        },
        {
            **_payload(),
            "key": {"starts_at": _STARTS_AT.isoformat(), "id": str(_EVENT_ID).upper()},
        },
        {
            **_payload(),
            "key": {"starts_at": _STARTS_AT.isoformat(), "id": _EVENT_ID.hex},
        },
    ],
)
def test_explicit_event_cursor_rejects_invalid_payload(payload):
    with pytest.raises(service.InvalidEventsCursor):
        service._decode_events_cursor(
            _token(_canonical(payload)), order=_ORDER, binding=_context()
        )


@pytest.mark.parametrize(
    "cursor",
    [
        "",
        "legacy-cursor",
        "e2:" + "A" * 1024,
        "e2:",
        "e2:A",
        "e2:bad!base64",
        "e2:Zh",
        "e2:Zg==",
        _token(b"\xff"),
        _token(b"{"),
        _token(json.dumps(_payload()).encode()),
        _token(_canonical(_payload()).replace(b'"v":2', b'"v":2,"v":2')),
    ],
)
def test_explicit_event_cursor_rejects_malformed_or_noncanonical_encoding(cursor):
    with pytest.raises(service.InvalidEventsCursor):
        service._decode_events_cursor(cursor, order=_ORDER, binding=_context())


def test_explicit_event_cursor_does_not_hide_unrelated_parser_errors(monkeypatch):
    def unexpected_failure(_raw):
        raise RuntimeError("synthetic unrelated failure")

    cursor = _token(_canonical(_payload()))
    monkeypatch.setattr(service.json, "loads", unexpected_failure)
    with pytest.raises(RuntimeError, match="synthetic unrelated failure"):
        service._decode_events_cursor(cursor, order=_ORDER, binding=_context())


@pytest.mark.asyncio
async def test_invalid_explicit_cursor_is_rejected_before_the_database():
    repository = SimpleNamespace(
        search_events=AsyncMock(), count_search_events=AsyncMock()
    )
    events = service.EventService(SimpleNamespace(events=repository))

    with pytest.raises(service.InvalidEventsCursor):
        await events.get_events(
            search="seminar", cursor="invalid", order="starts_at_desc"
        )

    repository.search_events.assert_not_awaited()
    repository.count_search_events.assert_not_awaited()


def _unsorted(payload):
    return json.dumps(
        dict(reversed(list(payload.items()))), separators=(",", ":")
    ).encode()


def _with_key(**changes):
    payload = _payload()
    payload["key"] = {**payload["key"], **changes}
    return _token(_canonical(payload))


@pytest.mark.parametrize(
    "cursor",
    [
        "legacy-cursor",
        "e2:",
        "e2:bad!base64",
        "e2:Zh",
        _token(json.dumps(_payload()).encode()),
        _token(_unsorted(_payload())),
        _token(_canonical({**_payload(), "v": 3})),
        _with_key(id=12),
        _with_key(extra=1),
        _with_key(id=str(_EVENT_ID).upper()),
        _with_key(starts_at="2027-01-02T03:04:05"),
        _with_key(starts_at="2027-01-02T03:04:05Z"),
    ],
)
def test_rejected_event_cursor_is_refused_with_one_public_message(cursor):
    with pytest.raises(service.InvalidEventsCursor) as caught:
        service._decode_events_cursor(cursor, order=_ORDER, binding=_context())

    assert str(caught.value) == "Invalid events cursor"


def test_event_cursor_longer_than_the_limit_is_refused_even_when_well_formed():
    payload = {**_payload(), "filter": ""}
    binding = "f" * (766 - len(_canonical(payload)))
    cursor = _token(_canonical({**payload, "filter": binding}))
    assert len(cursor) == 1025

    with pytest.raises(service.InvalidEventsCursor):
        service._decode_events_cursor(cursor, order=_ORDER, binding=binding)


@pytest.mark.parametrize(
    ("user_id", "user"),
    [(None, b"null"), (_USER_ID, b'"00000000-0000-0000-0000-000000000123"')],
)
def test_event_cursor_binding_is_the_digest_of_the_canonical_query(user_id, user):
    canonical = (
        b'{"is_active":true,"limit":20,"locale":"ru","location":"",'
        b'"order":"starts_at_asc","search":"","type":"","user":' + user + b"}"
    )

    assert _context(user_id=user_id) == hashlib.sha256(canonical).hexdigest()


@pytest.mark.asyncio
async def test_cursor_without_its_order_is_refused_by_name():
    events = service.EventService(SimpleNamespace(events=None))

    with pytest.raises(service.InvalidEventsCursor) as caught:
        await events.get_events(cursor="e2:AA")

    assert str(caught.value) == "Explicit-order cursor requires its order"


def test_explicit_event_cursor_binding_is_stable_across_releases():
    # Cursors held by clients must survive a deployment.
    canonical = (
        b'{"is_active":true,"limit":20,"locale":"ru","location":"",'
        b'"order":"starts_at_asc","search":"","type":"",'
        b'"user":"00000000-0000-0000-0000-000000000123"}'
    )

    assert _context() == hashlib.sha256(canonical).hexdigest()


@pytest.mark.parametrize(("length", "accepted"), [(1023, True), (1025, False)])
def test_explicit_event_cursor_length_limit(length, accepted):
    payload = _payload()
    payload["filter"] = ""
    # Base64 without padding writes three bytes as four characters.
    raw_length = (length - len("e2:")) * 3 // 4
    payload["filter"] = "b" * (raw_length - len(_canonical(payload)))
    cursor = _token(_canonical(payload))
    assert len(cursor) == length

    if accepted:
        assert service._decode_events_cursor(
            cursor, order=_ORDER, binding=payload["filter"]
        ) == (_STARTS_AT, _EVENT_ID)
    else:
        with pytest.raises(service.InvalidEventsCursor):
            service._decode_events_cursor(
                cursor, order=_ORDER, binding=payload["filter"]
            )


def _feed_service():
    repository = AsyncMock()
    repository.search_events.return_value = [
        SimpleNamespace(
            event=SimpleNamespace(
                id=uuid.UUID(int=number),
                title="Название",
                title_en="Title",
                description="",
                description_en="",
                location="",
                location_en="",
                event_type="",
                event_type_en="",
                starts_at=_STARTS_AT,
                ends_at=_STARTS_AT + timedelta(hours=1),
                created_by=_USER_ID,
                created_at=_STARTS_AT,
                is_active=True,
                speaker="",
                image_url="",
                about="",
                about_en="",
            ),
            participant_count=0,
            user_attendance=None,
            rank=None,
        )
        for number in (1, 2)
    ]
    repository.count_search_events.return_value = 2
    uow = SimpleNamespace(events=repository, session=AsyncMock())
    return service.EventService(uow), repository


@pytest.mark.parametrize(
    "changed",
    [
        {"user_id": uuid.UUID(int=789)},
        {"user_id": None},
        {"locale": "en"},
        {"limit": 2},
        {"location": "Main Hall"},
        {"type": "conference"},
        {"is_active": False},
    ],
)
@pytest.mark.asyncio
async def test_explicit_order_page_cursor_belongs_to_its_query(changed):
    events, _ = _feed_service()
    query = {"user_id": _USER_ID, "locale": "ru", "limit": 1, "order": _ORDER}

    page = await events.get_events(**query)

    assert page.has_more is True
    assert page.next_cursor is not None
    again = await events.get_events(**query, cursor=page.next_cursor)
    assert again.cursor == page.next_cursor
    with pytest.raises(service.InvalidEventsCursor):
        await events.get_events(**{**query, **changed}, cursor=page.next_cursor)


@pytest.mark.asyncio
async def test_explicit_order_cursor_is_refused_without_its_order():
    events, repository = _feed_service()
    cursor = _token(_canonical(_payload()))

    with pytest.raises(
        service.InvalidEventsCursor,
        match=r"^Explicit-order cursor requires its order$",
    ):
        await events.get_events(cursor=cursor)

    repository.search_events.assert_not_awaited()


@pytest.mark.asyncio
async def test_feed_reads_one_extra_row_and_counts_at_the_same_instant():
    events, repository = _feed_service()

    page = await events.get_events(limit=2, locale="en")

    search = repository.search_events.await_args.kwargs
    count = repository.count_search_events.await_args.kwargs
    assert search["limit"] == 3
    assert search["now"].tzinfo is UTC
    assert count["now"] == search["now"]
    assert page.has_more is False
    assert [item.is_registered for item in page.items] == [None, None]


@pytest.mark.asyncio
async def test_feed_issues_a_check_in_token_for_the_callers_registration():
    events, repository = _feed_service()
    attendance = SimpleNamespace(
        event_id=uuid.UUID(int=1),
        user_id=_USER_ID,
        qr_secret=attendance_tokens.generate_secret(),
    )
    attendance.qr_hmac = attendance_tokens.compute_secret_hmac(attendance.qr_secret)
    repository.search_events.return_value[0].user_attendance = attendance

    page = await events.get_events(user_id=_USER_ID, limit=2)

    registered, other = page.items
    assert registered.is_registered is True
    read_issued_token(registered.my_qr_token, attendance)
    assert other.is_registered is False
    assert other.my_qr_token is None


@pytest.mark.asyncio
@pytest.mark.parametrize("cursor", ["opaque", "12:", "r1:oops", "r1:nan:12:abc"])
async def test_a_cursor_that_cannot_be_read_is_refused_and_is_not_page_one(cursor):
    events, repository = _feed_service()

    with pytest.raises(service.InvalidEventsCursor):
        await events.get_events(cursor=cursor)

    repository.search_events.assert_not_awaited()
