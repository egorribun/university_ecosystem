"""CDC outbox worker: WAL protocol decoding, dispatch, lag reporting and recovery."""

from __future__ import annotations

import contextlib
import struct
import uuid
from collections.abc import Awaitable, Callable, Iterator
from dataclasses import dataclass, field
from datetime import datetime
from typing import ClassVar, cast

import asyncpg
import pytest
from structlog.typing import EventDict

import app.workers.cdc_outbox as cdc
import app.workers.outbox as outbox_mod
from app.core.events import DomainEvent, EventMetadata, UserCreated
from app.core.nats_broker import NatsTaskBroker
from tests.helpers.log_events import captured_log_events

GaugeCall = tuple[str | None, int | float | None]


@pytest.fixture
def module_events() -> Iterator[list[EventDict]]:
    with captured_log_events(cdc) as events:
        yield events


def _records(
    events: list[EventDict], level: str
) -> list[tuple[tuple[object, ...], dict[str, object]]]:
    """Events of one level as ``((event, *arguments), fields)`` pairs."""
    reserved = {"event", "log_level", "positional_args"}
    return [
        (
            (item["event"], *item.get("positional_args", ())),
            {key: value for key, value in item.items() if key not in reserved},
        )
        for item in events
        if item["log_level"] == level
    ]


class _RecordingConn:
    def __init__(
        self,
        *,
        fetchval_results: list[object] | None = None,
        put_error: Exception | None = None,
        copy_error: Exception | None = None,
        copy_action: Callable[[], None] | None = None,
    ) -> None:
        self._fetchval_results = list(fetchval_results or [])
        self.fetchval_calls: list[tuple[str, tuple[object, ...]]] = []
        self.execute_calls: list[str] = []
        self.sent: list[bytes] = []
        self.put_calls = 0
        self.close_calls = 0
        self._put_error = put_error
        self._copy_error = copy_error
        self._copy_action = copy_action

    async def fetchval(self, query: str, *args: object) -> object:
        self.fetchval_calls.append((query, args))
        return self._fetchval_results.pop(0)

    async def execute(self, query: str) -> None:
        self.execute_calls.append(query)

    async def put_copy_data(self, data: bytes) -> None:
        self.put_calls += 1
        if self._put_error is not None:
            raise self._put_error
        self.sent.append(data)

    async def _copy_out(
        self,
        statement: str,
        writer: Callable[[bytes], Awaitable[None]],
        timeout: float | None = None,
    ) -> None:
        del statement, writer, timeout
        if self._copy_action is not None:
            self._copy_action()
        if self._copy_error is not None:
            raise self._copy_error

    async def close(self) -> None:
        self.close_calls += 1


class _LabeledGauge:
    def __init__(self, calls: list[GaugeCall], slot_name: str | None) -> None:
        self._calls = calls
        self._slot_name = slot_name

    def set(self, value: int | float | None) -> None:
        self._calls.append((self._slot_name, value))


class _FakeGauge:
    def __init__(self) -> None:
        self.calls: list[GaugeCall] = []

    def labels(self, *, slot_name: str | None = None) -> _LabeledGauge:
        return _LabeledGauge(self.calls, slot_name)


class _CounterChild:
    def __init__(
        self,
        labels: dict[str, str],
        records: list[tuple[dict[str, str], int]],
    ) -> None:
        self._labels = labels
        self._records = records

    def inc(self) -> None:
        self._records.append((self._labels, 1))


class _RecordingCounter:
    def __init__(self) -> None:
        self.calls: list[tuple[dict[str, str], int]] = []

    def labels(self, **kwargs: str) -> _CounterChild:
        return _CounterChild(dict(kwargs), self.calls)


class _HistogramChild:
    def __init__(
        self,
        labels: dict[str, str],
        records: list[tuple[dict[str, str], float]],
    ) -> None:
        self._labels = labels
        self._records = records

    def observe(self, amount: float) -> None:
        self._records.append((self._labels, amount))


class _RecordingHistogram:
    def __init__(self) -> None:
        self.calls: list[tuple[dict[str, str], float]] = []

    def labels(self, **kwargs: str) -> _HistogramChild:
        return _HistogramChild(dict(kwargs), self.calls)


class _RecordingSpan:
    def __init__(self) -> None:
        self.attributes: list[tuple[str, object]] = []

    def set_attribute(self, key: str, value: object) -> None:
        self.attributes.append((key, value))


class _RecordingTracer:
    def __init__(self) -> None:
        self.spans: list[tuple[str, _RecordingSpan]] = []

    @contextlib.contextmanager
    def start_as_current_span(self, name: str) -> Iterator[_RecordingSpan]:
        span = _RecordingSpan()
        self.spans.append((name, span))
        yield span


class _RecordingBroker:
    def __init__(
        self,
        *,
        is_connected: bool = True,
        connect_error: Exception | None = None,
        publish_error: Exception | None = None,
    ) -> None:
        self.is_connected = is_connected
        self._connect_error = connect_error
        self._publish_error = publish_error
        self.connect_calls = 0
        self.publish_calls: list[
            tuple[str, dict[str, object], dict[str, str] | None, str | None]
        ] = []

    async def connect(self) -> None:
        self.connect_calls += 1
        if self._connect_error is not None:
            raise self._connect_error

    async def publish(
        self,
        subject: str,
        payload: dict[str, object],
        headers: dict[str, str] | None = None,
        msg_id: str | None = None,
    ) -> None:
        self.publish_calls.append((subject, payload, headers, msg_id))
        if self._publish_error is not None:
            raise self._publish_error


class _FakeDecoder(cdc.PgOutputDecoder):
    def __init__(
        self,
        result: cdc.CDCInsertRecord | cdc.KeepaliveMessage | None = None,
        error: Exception | None = None,
    ) -> None:
        super().__init__()
        self._result = result
        self._error = error
        self.received_lsns: list[int | None] = []

    def decode(
        self, data: bytes, default_lsn: int | None = -1
    ) -> cdc.CDCInsertRecord | cdc.KeepaliveMessage | None:
        del data
        self.received_lsns.append(default_lsn)
        if self._error is not None:
            raise self._error
        return self._result


class _FakeOutboxWorker:
    started: ClassVar[list[bool]] = []

    async def run_forever(self) -> None:
        self.started.append(True)


@dataclass(frozen=True)
class _FakeSettings:
    database_url: str


@dataclass
class _StubDomainEvent(DomainEvent):
    EVENT_TYPE: ClassVar[str] = "test.stub"


@dataclass
class _NoOccurredAtEvent:
    event_id: str = "no-ts-id"
    event_type: str = "no_ts.event"
    metadata: EventMetadata = field(default_factory=EventMetadata)


@dataclass
class _NullOccurredAtEvent(DomainEvent):
    EVENT_TYPE: ClassVar[str] = "null_ts.event"
    occurred_at: datetime | None = None


def _direct_insert_bytes(rel_id: int = 42) -> bytes:
    return b"I" + struct.pack(">I", rel_id) + b"N" + struct.pack(">H", 0)


def _make_worker(
    *,
    dsn: str = "postgresql+asyncpg://u:p@localhost:5432/app",
    slot_name: str = "test_slot",
    broker: NatsTaskBroker | None = None,
) -> cdc.CdcOutboxWorker:
    return cdc.CdcOutboxWorker(
        dsn=dsn,
        slot_name=slot_name,
        nats_broker=broker if broker is not None else NatsTaskBroker(),
    )


def _install_gauges(
    monkeypatch: pytest.MonkeyPatch,
) -> tuple[_FakeGauge, _FakeGauge, _FakeGauge]:
    outbox_lag_bytes = _FakeGauge()
    cdc_lag_bytes = _FakeGauge()
    outbox_lag_seconds = _FakeGauge()
    monkeypatch.setattr(cdc, "OUTBOX_CDC_REPLICATION_LAG_BYTES", outbox_lag_bytes)
    monkeypatch.setattr(cdc, "CDC_WAL_REPLICATION_LAG_BYTES", cdc_lag_bytes)
    monkeypatch.setattr(cdc, "OUTBOX_CDC_REPLICATION_LAG_SECONDS", outbox_lag_seconds)
    return outbox_lag_bytes, cdc_lag_bytes, outbox_lag_seconds


def test_format_standby_status_update_exact_clock_and_unsigned_lsn(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(cdc.time, "time", lambda: 946684802.5)
    high_lsn = 1 << 63
    payload = cdc.format_standby_status_update(high_lsn, reply_requested=True)
    assert len(payload) == 34
    assert payload[0:1] == b"r"
    assert struct.unpack_from(">QQQQB", payload, 1) == (
        high_lsn,
        high_lsn,
        high_lsn,
        2_500_000,
        1,
    )


def test_decoder_xlogdata_and_keepalive_boundaries_and_logs(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    decoder = cdc.PgOutputDecoder()

    direct_default = decoder.decode(_direct_insert_bytes())
    assert isinstance(direct_default, cdc.CDCInsertRecord)
    assert direct_default.lsn == 0

    direct_explicit = decoder.decode(_direct_insert_bytes(), default_lsn=99)
    assert isinstance(direct_explicit, cdc.CDCInsertRecord)
    assert direct_explicit.lsn == 99

    assert decoder.decode(b"w" + b"\x00" * 23) is None
    assert _records(module_events, "warning") == [
        (("Truncated XLogData WAL envelope (len=%d < 25)", 24), {})
    ]

    module_events.clear()
    assert decoder.decode(b"w" + b"\x00" * 24) is None
    assert _records(module_events, "warning") == []

    high_lsn = 1 << 63
    xlog_high = b"w" + struct.pack(">QQq", high_lsn, 0, 0) + _direct_insert_bytes()
    high_record = decoder.decode(xlog_high, default_lsn=7)
    assert isinstance(high_record, cdc.CDCInsertRecord)
    assert high_record.lsn == high_lsn

    assert decoder.decode(b"k" + b"\x00" * 16) is None
    assert _records(module_events, "warning") == [
        (("Truncated Keepalive WAL envelope (len=%d < 18)", 17), {})
    ]

    keepalive_bytes = b"k" + struct.pack(">QqB", high_lsn, -42, 1)
    keepalive = decoder.decode(keepalive_bytes)
    assert keepalive == cdc.KeepaliveMessage(
        wal_end_lsn=high_lsn,
        server_clock=-42,
        reply_requested=True,
    )


def test_decode_relation_boundaries_unsigned_ids_utf8_and_schema_fields(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    decoder = cdc.PgOutputDecoder()

    # Length 4 logs header truncation; length 5 stops silently at missing null.
    assert decoder.decode(b"R\x00\x00\x00") is None
    assert _records(module_events, "warning") == [
        (("Truncated relation metadata header (len=%d < 5)", 4), {})
    ]
    module_events.clear()
    assert decoder.decode(b"R\x00\x00\x00\x01") is None
    assert _records(module_events, "warning") == []

    # Missing null terminator in namespace or relation_name must not store schema.
    assert decoder.decode(b"R" + struct.pack(">I", 1) + b"no_null_ns") is None
    assert 1 not in decoder.relations
    assert decoder.decode(b"R" + struct.pack(">I", 2) + b"pub\x00no_null_tbl") is None
    assert 2 not in decoder.relations

    # Truncated columns header logs exact warning; exact 3-byte header stores 0 cols.
    short_cols = b"R" + struct.pack(">I", 3) + b"p\x00r\x00d\x00"
    assert decoder.decode(short_cols) is None
    assert _records(module_events, "warning") == [
        (("Truncated relation metadata columns header",), {})
    ]

    module_events.clear()
    zero_cols = b"R" + struct.pack(">I", 3) + b"p\x00r\x00d" + struct.pack(">H", 0)
    assert decoder.decode(zero_cols) is None
    assert _records(module_events, "warning") == []
    assert decoder.relations[3] == cdc.RelationSchema(
        relation_id=3,
        namespace="p",
        relation_name="r",
        columns=[],
    )

    zero_cols_with_trailing = (
        b"R"
        + struct.pack(">I", 5)
        + b"p\x00r\x00d"
        + struct.pack(">H", 0)
        + b"\x00extra\x00"
        + struct.pack(">Ii", 25, -1)
    )
    assert decoder.decode(zero_cols_with_trailing) is None
    assert decoder.relations[5].columns == []

    # Non-UTF-8 bytes in namespace, relation_name, and column name decode with replacement.
    bad_utf8_rel = (
        b"R"
        + struct.pack(">I", 4)
        + b"ns\xff\x00tbl\xff\x00d"
        + struct.pack(">H", 1)
        + b"\x01col\xff\x00"
        + struct.pack(">Ii", 25, -1)
    )
    assert decoder.decode(bad_utf8_rel) is None
    assert decoder.relations[4] == cdc.RelationSchema(
        relation_id=4,
        namespace="ns\ufffd",
        relation_name="tbl\ufffd",
        columns=[cdc.ColumnSchema(name="col\ufffd", type_id=25, flags=1)],
    )

    # Unsigned 32-bit relation_id/type_id and unsigned 16-bit column count.
    high_id = 1 << 31
    high_rel = (
        b"R"
        + struct.pack(">I", high_id)
        + b"public\x00events\x00d"
        + struct.pack(">H", 0x8000)
        + b"\x01id\x00"
        + struct.pack(">Ii", high_id, -1)
    )
    assert decoder.decode(high_rel) is None
    assert decoder.relations[high_id] == cdc.RelationSchema(
        relation_id=high_id,
        namespace="public",
        relation_name="events",
        columns=[cdc.ColumnSchema(name="id", type_id=high_id, flags=1)],
    )


def test_decode_insert_boundaries_types_columns_and_error_log(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    decoder = cdc.PgOutputDecoder()

    # Length 7 warns; length 8 with 0 columns returns empty record silently.
    assert decoder.decode(b"I\x00\x00\x00\x01N\x00") is None
    assert _records(module_events, "warning") == [
        (("Truncated tuple insert header (len=%d < 8)", 7), {})
    ]

    module_events.clear()
    empty_insert = decoder.decode(b"I" + struct.pack(">I", 9) + b"N\x00\x00")
    assert empty_insert == cdc.CDCInsertRecord(
        relation_id=9, relation_name="", data={}, lsn=0
    )
    assert _records(module_events, "warning") == []

    # Unsigned relation_id and unsigned num_cols (0x8000 must not turn negative).
    high_id = 1 << 31
    assert decoder.decode(b"I" + struct.pack(">I", high_id) + b"N\x00\x00") == (
        cdc.CDCInsertRecord(relation_id=high_id, relation_name="", data={}, lsn=0)
    )
    assert (
        decoder.decode(b"I" + struct.pack(">I", 10) + b"N" + struct.pack(">H", 0x8000))
        is None
    )

    # Register 3 typed columns (trace_context, version, sequence_number).
    rel = (
        b"R"
        + struct.pack(">I", 20)
        + b"public\x00stored_events\x00d"
        + struct.pack(">H", 3)
        + b"\x00trace_context\x00"
        + struct.pack(">Ii", 114, -1)
        + b"\x00version\x00"
        + struct.pack(">Ii", 23, -1)
        + b"\x00sequence_number\x00"
        + struct.pack(">Ii", 20, -1)
    )
    assert decoder.decode(rel) is None

    # Include an extra 4th column (must fall back to col_3) and invalid UTF-8 bytes.
    trace_raw = b'{"traceparent":"00-1"}'
    extra_raw = b"bad\xff"
    ins = (
        b"I"
        + struct.pack(">I", 20)
        + b"N"
        + struct.pack(">H", 4)
        + b"t"
        + struct.pack(">I", len(trace_raw))
        + trace_raw
        + b"t"
        + struct.pack(">I", 1)
        + b"7"
        + b"t"
        + struct.pack(">I", 1)
        + b"9"
        + b"t"
        + struct.pack(">I", len(extra_raw))
        + extra_raw
    )
    assert decoder.decode(ins, default_lsn=5) == cdc.CDCInsertRecord(
        relation_id=20,
        relation_name="stored_events",
        data={
            "trace_context": {"traceparent": "00-1"},
            "version": 7,
            "sequence_number": 9,
            "col_3": "bad\ufffd",
        },
        lsn=5,
    )

    # Exact length boundary for text field: 0-length string works; 3 bytes rejects;
    # unsigned 32-bit val_len (0x80000000) rejects instead of going negative.
    zero_text = b"I" + struct.pack(">I", 21) + b"N\x00\x01t" + struct.pack(">I", 0)
    assert decoder.decode(zero_text) == cdc.CDCInsertRecord(
        relation_id=21, relation_name="", data={"col_0": ""}, lsn=0
    )
    short_len = b"I" + struct.pack(">I", 21) + b"N\x00\x01t\x00\x00\x00"
    assert decoder.decode(short_len) is None
    assert _records(module_events, "error") == []
    huge_len = (
        b"I" + struct.pack(">I", 21) + b"N\x00\x01t" + struct.pack(">I", 1 << 31) + b"x"
    )
    assert decoder.decode(huge_len) is None

    # Inner exception logs exact format, exception instance, and exc_info=True.


def test_cdc_worker_init_uses_settings_database_url_when_dsn_omitted(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    expected_dsn = "postgresql+asyncpg://cfg-host/cfg_db"
    monkeypatch.setattr(cdc, "settings", _FakeSettings(database_url=expected_dsn))
    worker = cdc.CdcOutboxWorker(nats_broker=NatsTaskBroker())
    assert worker.dsn == expected_dsn


@pytest.mark.asyncio
async def test_provision_replication_resources_checks_slot_query_and_log(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    worker = _make_worker(
        dsn="postgresql+asyncpg://db/test", slot_name="outbox_cdc_slot"
    )

    existing_conn = _RecordingConn(fetchval_results=[1, 1])
    await worker.provision_replication_resources(
        conn=cast(asyncpg.Connection, existing_conn)
    )
    assert [call[1] for call in existing_conn.fetchval_calls] == [
        ("outbox_pub",),
        ("outbox_cdc_slot",),
    ]
    assert existing_conn.execute_calls == []
    assert existing_conn.close_calls == 0
    assert _records(module_events, "info") == []

    missing_slot_conn = _RecordingConn(fetchval_results=[1, None, "outbox_cdc_slot"])
    await worker.provision_replication_resources(
        conn=cast(asyncpg.Connection, missing_slot_conn)
    )
    assert [call[1] for call in missing_slot_conn.fetchval_calls] == [
        ("outbox_pub",),
        ("outbox_cdc_slot",),
        ("outbox_cdc_slot",),
    ]
    assert missing_slot_conn.execute_calls == []
    assert missing_slot_conn.close_calls == 0
    assert _records(module_events, "info") == [
        (
            (
                "Provisioned logical replication slot '%s' with pgoutput",
                "outbox_cdc_slot",
            ),
            {},
        )
    ]


@pytest.mark.asyncio
async def test_dispatch_insert_record_unknown_event_logs_exact_warning(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = _RecordingBroker()
    counter = _RecordingCounter()
    monkeypatch.setattr(cdc, "OUTBOX_CDC_EVENTS_DISPATCHED", counter)
    worker = _make_worker(
        dsn="postgresql+asyncpg://db/test",
        broker=cast(NatsTaskBroker, broker),
    )
    stored_id = str(uuid.uuid4())
    record = cdc.CDCInsertRecord(
        relation_id=1,
        relation_name="stored_events",
        data={"id": stored_id, "event_type": "NoSuchEvent", "payload": {}},
        lsn=10,
    )

    result = await worker.dispatch_insert_record(record)
    assert result is None
    assert broker.publish_calls == []
    assert counter.calls == []
    assert _records(module_events, "warning") == [
        (
            (
                "CdcOutboxWorker: unknown event_type %r in stored event %s — skipping",
                "NoSuchEvent",
                stored_id,
            ),
            {},
        )
    ]


@pytest.mark.asyncio
async def test_dispatch_insert_record_filters_reserved_payload_fields(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = _RecordingBroker()
    monkeypatch.setattr(cdc, "OUTBOX_CDC_EVENTS_DISPATCHED", _RecordingCounter())
    monkeypatch.setattr(cdc, "OUTBOX_CDC_DISPATCH_DURATION", _RecordingHistogram())
    worker = _make_worker(
        dsn="postgresql+asyncpg://db/test",
        broker=cast(NatsTaskBroker, broker),
    )
    user_id = uuid.uuid4()
    raw_payload: dict[str, object] = {
        "event_id": "payload-id",
        "occurred_at": "not-a-datetime",
        "metadata": {"bad": 1},
        "user_id": str(user_id),
        "email": "safe@example.test",
        "extra": "ignored",
    }
    record = cdc.CDCInsertRecord(
        relation_id=1,
        relation_name="stored_events",
        data={
            "id": "stored-reserved",
            "event_type": "UserCreated",
            "payload": raw_payload,
            "metadata_": {},
        },
        lsn=20,
    )

    event = await worker.dispatch_insert_record(record)
    assert isinstance(event, UserCreated)
    assert event.event_id != "payload-id"
    assert isinstance(event.occurred_at, datetime)
    assert isinstance(event.metadata, EventMetadata)
    assert event.email == "safe@example.test"
    assert broker.publish_calls[0][1]["payload"] == raw_payload


@pytest.mark.asyncio
async def test_dispatch_insert_record_handles_invalid_and_missing_user_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = _RecordingBroker()
    monkeypatch.setattr(cdc, "OUTBOX_CDC_EVENTS_DISPATCHED", _RecordingCounter())
    monkeypatch.setattr(cdc, "OUTBOX_CDC_DISPATCH_DURATION", _RecordingHistogram())
    worker = _make_worker(
        dsn="postgresql+asyncpg://db/test",
        broker=cast(NatsTaskBroker, broker),
    )

    invalid_event = await worker.dispatch_insert_record(
        cdc.CDCInsertRecord(
            relation_id=1,
            relation_name="stored_events",
            data={
                "id": "stored-invalid-uid",
                "event_type": "UserCreated",
                "payload": {},
                "metadata_": {
                    "event_id": "meta-invalid",
                    "correlation_id": "corr-bad-uid",
                    "user_id": "not-a-uuid",
                },
            },
            lsn=30,
        )
    )
    assert isinstance(invalid_event, UserCreated)
    assert invalid_event.metadata.user_id is None
    assert broker.publish_calls[0][1]["metadata"] == {
        "correlation_id": "corr-bad-uid",
        "user_id": None,
    }

    missing_event = await worker.dispatch_insert_record(
        cdc.CDCInsertRecord(
            relation_id=1,
            relation_name="stored_events",
            data={
                "id": "stored-missing-uid",
                "event_type": "UserCreated",
                "payload": {},
                "metadata_": {"correlation_id": "corr-no-uid"},
            },
            lsn=31,
        )
    )
    assert isinstance(missing_event, UserCreated)
    assert missing_event.metadata.user_id is None
    assert broker.publish_calls[1][1]["metadata"] == {
        "correlation_id": "corr-no-uid",
        "user_id": None,
    }


@pytest.mark.asyncio
async def test_dispatch_insert_record_emits_span_payload_metrics_and_debug_log(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = _RecordingBroker()
    counter = _RecordingCounter()
    histogram = _RecordingHistogram()
    recorder_tracer = _RecordingTracer()
    ticks = iter((10.0, 10.004))
    monkeypatch.setattr(cdc, "OUTBOX_CDC_EVENTS_DISPATCHED", counter)
    monkeypatch.setattr(cdc, "OUTBOX_CDC_DISPATCH_DURATION", histogram)
    monkeypatch.setattr(cdc, "tracer", recorder_tracer)
    monkeypatch.setattr(cdc.time, "perf_counter", lambda: next(ticks))

    worker = _make_worker(
        dsn="postgresql+asyncpg://db/test",
        broker=cast(NatsTaskBroker, broker),
    )
    stored_id = str(uuid.uuid4())
    user_id = uuid.uuid4()
    raw_payload: dict[str, object] = {
        "user_id": str(user_id),
        "email": "alice@example.test",
    }
    record = cdc.CDCInsertRecord(
        relation_id=1,
        relation_name="stored_events",
        data={
            "id": stored_id,
            "event_type": "UserCreated",
            "payload": raw_payload,
            "metadata_": {
                "event_id": "meta-evt-1",
                "correlation_id": "corr-1",
                "user_id": str(user_id),
            },
        },
        lsn=40,
    )

    event = await worker.dispatch_insert_record(record)
    assert isinstance(event, UserCreated)
    assert len(recorder_tracer.spans) == 1
    span_name, span = recorder_tracer.spans[0]
    assert span_name == "cdc_outbox.dispatch_event"
    assert span.attributes == [
        ("cdc_outbox.event_type", "UserCreated"),
        ("cdc_outbox.stored_event_id", stored_id),
    ]
    assert broker.publish_calls == [
        (
            "outbox.events.UserCreated",
            {
                "event_id": "meta-evt-1",
                "event_type": "user.created",
                "stored_event_id": stored_id,
                "payload": raw_payload,
                "metadata": {
                    "correlation_id": "corr-1",
                    "user_id": str(user_id),
                },
                "occurred_at": event.occurred_at.isoformat(),
            },
            {"Nats-Msg-Id": stored_id},
            stored_id,
        )
    ]
    assert histogram.calls == [({"event_type": "UserCreated"}, pytest.approx(0.004))]
    assert counter.calls == [({"event_type": "UserCreated", "status": "success"}, 1)]
    assert len(_records(module_events, "debug")) == 1
    debug_args, debug_kwargs = _records(module_events, "debug")[0]
    assert debug_kwargs == {}
    assert len(debug_args) == 4
    assert debug_args[0] == "CDC Outbox: dispatched event %s (type: %s) in %.3fms"
    assert debug_args[1] == stored_id
    assert debug_args[2] == "UserCreated"
    assert debug_args[3] == pytest.approx(4.0)


@pytest.mark.asyncio
async def test_dispatch_insert_record_handles_missing_and_null_occurred_at(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = _RecordingBroker()
    monkeypatch.setattr(cdc, "OUTBOX_CDC_EVENTS_DISPATCHED", _RecordingCounter())
    monkeypatch.setattr(cdc, "OUTBOX_CDC_DISPATCH_DURATION", _RecordingHistogram())
    monkeypatch.setitem(
        cdc._EVENT_REGISTRY,
        "NoOccurredAtEvent",
        cast(type[DomainEvent], _NoOccurredAtEvent),
    )
    monkeypatch.setitem(
        cdc._EVENT_REGISTRY,
        "NullOccurredAtEvent",
        _NullOccurredAtEvent,
    )
    worker = _make_worker(
        dsn="postgresql+asyncpg://db/test",
        broker=cast(NatsTaskBroker, broker),
    )

    no_ts_result = await worker.dispatch_insert_record(
        cdc.CDCInsertRecord(
            relation_id=1,
            relation_name="stored_events",
            data={"id": "s-no-ts", "event_type": "NoOccurredAtEvent", "payload": {}},
            lsn=50,
        )
    )
    assert isinstance(no_ts_result, _NoOccurredAtEvent)
    assert broker.publish_calls[0][1]["occurred_at"] is None

    null_ts_result = await worker.dispatch_insert_record(
        cdc.CDCInsertRecord(
            relation_id=1,
            relation_name="stored_events",
            data={
                "id": "s-null-ts",
                "event_type": "NullOccurredAtEvent",
                "payload": {},
            },
            lsn=51,
        )
    )
    assert isinstance(null_ts_result, _NullOccurredAtEvent)
    assert broker.publish_calls[1][1]["occurred_at"] is None


@pytest.mark.asyncio
async def test_dispatch_insert_record_failure_records_metric_and_error_log(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    publish_exc = RuntimeError("broker down")
    broker = _RecordingBroker(publish_error=publish_exc)
    counter = _RecordingCounter()
    histogram = _RecordingHistogram()
    monkeypatch.setattr(cdc, "OUTBOX_CDC_EVENTS_DISPATCHED", counter)
    monkeypatch.setattr(cdc, "OUTBOX_CDC_DISPATCH_DURATION", histogram)
    worker = _make_worker(
        dsn="postgresql+asyncpg://db/test",
        broker=cast(NatsTaskBroker, broker),
    )
    stored_id = str(uuid.uuid4())
    record = cdc.CDCInsertRecord(
        relation_id=1,
        relation_name="stored_events",
        data={"id": stored_id, "event_type": "UserCreated", "payload": {}},
        lsn=60,
    )

    result = await worker.dispatch_insert_record(record)
    assert result is None
    assert histogram.calls == []
    assert counter.calls == [({"event_type": "UserCreated", "status": "failed"}, 1)]
    assert len(_records(module_events, "error")) == 1
    error_args, error_kwargs = _records(module_events, "error")[0]
    assert error_args == (
        "Failed to dispatch CDC event %s: %s",
        stored_id,
        publish_exc,
    )
    assert error_args[2] is publish_exc
    assert error_kwargs == {"exc_info": True}


def test_send_status_update_defaults_reply_requested_to_false() -> None:
    worker = _make_worker(
        dsn="postgresql+asyncpg://db/test", slot_name="outbox_cdc_slot"
    )
    packet = worker.send_status_update(100)
    assert len(packet) == 34
    assert packet[0:1] == b"r"
    assert struct.unpack_from(">QQQ", packet, 1) == (100, 100, 100)
    assert packet[33] == 0


@pytest.mark.asyncio
async def test_process_wal_message_default_lsn_and_passthrough() -> None:
    worker = _make_worker()
    decoder = _FakeDecoder(result=None)
    worker._decoder = decoder

    assert await worker.process_wal_message(b"a") == []
    assert await worker.process_wal_message(b"b", lsn=42) == []
    assert decoder.received_lsns == [0, 42]


@pytest.mark.asyncio
async def test_process_wal_message_logs_decode_error_with_exc_info(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    worker = _make_worker()
    decode_exc = ValueError("bad frame")
    worker._decoder = _FakeDecoder(error=decode_exc)

    assert await worker.process_wal_message(b"bad") == []
    assert len(_records(module_events, "error")) == 1
    error_args, error_kwargs = _records(module_events, "error")[0]
    assert error_args == (
        "CdcOutboxWorker: malformed WAL payload decoding failed: %s",
        decode_exc,
    )
    assert error_args[1] is decode_exc
    assert error_kwargs == {"exc_info": True}


@pytest.mark.asyncio
async def test_process_wal_message_relation_matching_and_lsn_boundaries(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    evt = _StubDomainEvent()
    dispatched_records: list[cdc.CDCInsertRecord] = []

    async def fake_dispatch(record: cdc.CDCInsertRecord) -> cdc.DomainEvent | None:
        dispatched_records.append(record)
        return evt

    w1 = _make_worker()
    c1 = _RecordingConn()
    rec1 = cdc.CDCInsertRecord(1, "public.stored_events", {}, lsn=1)
    w1._decoder = _FakeDecoder(result=rec1)
    monkeypatch.setattr(w1, "dispatch_insert_record", fake_dispatch)
    assert await w1.process_wal_message(b"x", conn=cast(asyncpg.Connection, c1)) == [
        evt
    ]
    assert dispatched_records == [rec1]
    assert w1._last_acknowledged_lsn == 1
    assert len(c1.sent) == 1
    assert struct.unpack_from(">Q", c1.sent[0], 1)[0] == 1

    dispatched_records.clear()
    w2 = _make_worker()
    c2 = _RecordingConn()
    rec2 = cdc.CDCInsertRecord(2, "STORED_EVENTS", {}, lsn=1)
    w2._decoder = _FakeDecoder(result=rec2)
    monkeypatch.setattr(w2, "dispatch_insert_record", fake_dispatch)
    assert await w2.process_wal_message(b"x", conn=cast(asyncpg.Connection, c2)) == []
    assert dispatched_records == []
    assert w2._last_acknowledged_lsn == 1
    assert len(c2.sent) == 1
    assert struct.unpack_from(">Q", c2.sent[0], 1)[0] == 1

    dispatched_records.clear()
    w3 = _make_worker()
    c3 = _RecordingConn()
    rec3 = cdc.CDCInsertRecord(3, "stored_events", {}, lsn=0)
    w3._decoder = _FakeDecoder(result=rec3)
    monkeypatch.setattr(w3, "dispatch_insert_record", fake_dispatch)
    assert await w3.process_wal_message(b"x", conn=cast(asyncpg.Connection, c3)) == [
        evt
    ]
    assert dispatched_records == [rec3]
    assert w3._last_acknowledged_lsn == 0
    assert c3.sent == []


@pytest.mark.asyncio
async def test_process_wal_message_keepalive_zero_and_one_boundaries(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    outbox_lag_bytes, cdc_lag_bytes, outbox_lag_seconds = _install_gauges(monkeypatch)
    monkeypatch.setattr(cdc.time, "time", lambda: 946684902.5)

    w1 = _make_worker()
    c1 = _RecordingConn()
    w1._decoder = _FakeDecoder(
        result=cdc.KeepaliveMessage(
            wal_end_lsn=0, server_clock=100_000_000, reply_requested=True
        )
    )
    assert await w1.process_wal_message(b"k", conn=cast(asyncpg.Connection, c1)) == []
    assert outbox_lag_bytes.calls == []
    assert cdc_lag_bytes.calls == []
    assert outbox_lag_seconds.calls == []
    assert c1.sent == []

    w2 = _make_worker()
    c2 = _RecordingConn()
    w2._decoder = _FakeDecoder(
        result=cdc.KeepaliveMessage(
            wal_end_lsn=1, server_clock=0, reply_requested=False
        )
    )
    assert await w2.process_wal_message(b"k", conn=cast(asyncpg.Connection, c2)) == []
    assert outbox_lag_bytes.calls == [("test_slot", 1)]
    assert cdc_lag_bytes.calls == [("test_slot", 1)]
    assert outbox_lag_seconds.calls == []
    assert len(c2.sent) == 1


@pytest.mark.asyncio
async def test_process_wal_message_keepalive_lag_values_and_clamping(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    outbox_lag_bytes, cdc_lag_bytes, outbox_lag_seconds = _install_gauges(monkeypatch)

    monkeypatch.setattr(cdc.time, "time", lambda: 946684902.5)
    w1 = _make_worker()
    w1._last_acknowledged_lsn = 40
    c1 = _RecordingConn()
    w1._decoder = _FakeDecoder(
        result=cdc.KeepaliveMessage(
            wal_end_lsn=100, server_clock=100_000_000, reply_requested=True
        )
    )
    await w1.process_wal_message(b"k", conn=cast(asyncpg.Connection, c1))
    assert outbox_lag_bytes.calls == [("test_slot", 60)]
    assert cdc_lag_bytes.calls == [("test_slot", 60)]
    assert len(outbox_lag_seconds.calls) == 1
    slot_name, lag_s = outbox_lag_seconds.calls[0]
    assert slot_name == "test_slot"
    assert isinstance(lag_s, float)
    assert abs(lag_s - 2.5) < 1e-6
    assert len(c1.sent) == 1
    assert struct.unpack_from(">Q", c1.sent[0], 1)[0] == 40
    assert c1.sent[0][33] == 1

    monkeypatch.setattr(cdc.time, "time", lambda: 946684900.0)
    w2 = _make_worker()
    w2._last_acknowledged_lsn = 150
    w2._decoder = _FakeDecoder(
        result=cdc.KeepaliveMessage(
            wal_end_lsn=100, server_clock=100_000_000, reply_requested=False
        )
    )
    await w2.process_wal_message(b"k", conn=cast(asyncpg.Connection, _RecordingConn()))
    assert outbox_lag_bytes.calls[-1] == ("test_slot", 0)
    assert cdc_lag_bytes.calls[-1] == ("test_slot", 0)
    assert outbox_lag_seconds.calls[-1] == ("test_slot", 0.0)

    monkeypatch.setattr(cdc.time, "time", lambda: 946684802.0)
    w3 = _make_worker()
    w3._decoder = _FakeDecoder(
        result=cdc.KeepaliveMessage(
            wal_end_lsn=100, server_clock=1, reply_requested=False
        )
    )
    await w3.process_wal_message(b"k", conn=cast(asyncpg.Connection, _RecordingConn()))
    assert len(outbox_lag_seconds.calls) == 3
    small_slot, small_lag = outbox_lag_seconds.calls[-1]
    assert small_slot == "test_slot"
    assert isinstance(small_lag, float)
    assert abs(small_lag - 1.999999) < 1e-6


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error",
    [OSError("io"), ConnectionError("drop"), asyncpg.PostgresError("pg")],
)
async def test_process_wal_message_suppresses_status_update_errors(
    monkeypatch: pytest.MonkeyPatch, error: Exception
) -> None:
    _install_gauges(monkeypatch)
    worker = _make_worker()
    worker._decoder = _FakeDecoder(
        result=cdc.KeepaliveMessage(
            wal_end_lsn=10, server_clock=0, reply_requested=False
        )
    )
    conn = _RecordingConn(put_error=error)

    assert (
        await worker.process_wal_message(b"k", conn=cast(asyncpg.Connection, conn))
        == []
    )
    assert conn.put_calls == 1


@pytest.mark.asyncio
async def test_run_forever_connects_suppresses_broker_error_and_retries(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = _RecordingBroker(is_connected=False, connect_error=RuntimeError("boom"))
    worker = _make_worker(broker=cast(NatsTaskBroker, broker))
    lost_exc = asyncpg.PostgresError("link dropped")
    conn = _RecordingConn(copy_error=lost_exc)
    connect_calls: list[tuple[tuple[str | None, ...], dict[str, str | None]]] = []
    sleep_calls: list[float] = []
    provision_calls = 0

    async def fake_provision(conn_arg: asyncpg.Connection | None = None) -> None:
        nonlocal provision_calls
        del conn_arg
        provision_calls += 1

    async def fake_connect(*args: str | None, **kwargs: str | None) -> _RecordingConn:
        connect_calls.append((args, kwargs))
        return conn

    async def fake_sleep(seconds: float) -> None:
        sleep_calls.append(seconds)
        worker._is_running = False

    monkeypatch.setattr(cdc, "require_supported_cdc_transport", lambda: None)
    monkeypatch.setattr(worker, "provision_replication_resources", fake_provision)
    monkeypatch.setattr(cdc.asyncpg, "connect", fake_connect)
    monkeypatch.setattr(cdc.asyncio, "sleep", fake_sleep)

    await worker.run_forever()

    assert broker.connect_calls == 1
    assert provision_calls == 1
    assert connect_calls == [
        (("postgresql://u:p@localhost:5432/app",), {"replication": "database"})
    ]
    assert sleep_calls == [5]
    assert conn.close_calls == 1
    assert (("CdcOutboxWorker starting (Zero-Latency CDC Mode)",), {}) in _records(
        module_events, "info"
    )
    assert (
        (
            "CdcOutboxWorker connected to WAL logical replication slot '%s'",
            "test_slot",
        ),
        {},
    ) in _records(module_events, "info")
    warning_record = (
        ("CdcOutboxWorker replication connection lost, retrying in 5s: %s", lost_exc),
        {},
    )
    assert warning_record in _records(module_events, "warning")
    assert (
        _records(module_events, "warning")[
            _records(module_events, "warning").index(warning_record)
        ][0][1]
        is lost_exc
    )
    assert (("CdcOutboxWorker replication loop exited",), {}) in _records(
        module_events, "info"
    )


@pytest.mark.asyncio
async def test_run_forever_logs_provisioning_failure_and_falls_back(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    worker = _make_worker(broker=cast(NatsTaskBroker, _RecordingBroker()))
    prov_exc = asyncpg.PostgresError("no slot")
    fallback_calls: list[bool] = []

    async def fake_provision(conn_arg: asyncpg.Connection | None = None) -> None:
        del conn_arg
        raise prov_exc

    async def fake_fallback() -> None:
        fallback_calls.append(True)

    monkeypatch.setattr(cdc, "require_supported_cdc_transport", lambda: None)
    monkeypatch.setattr(worker, "provision_replication_resources", fake_provision)
    monkeypatch.setattr(worker, "_run_fallback_worker", fake_fallback)

    await worker.run_forever()

    assert fallback_calls == [True]
    warning_record = (
        (
            "CdcOutboxWorker: logical replication provisioning failed (%s). "
            "Falling back to OutboxWorker.",
            prov_exc,
        ),
        {},
    )
    assert warning_record in _records(module_events, "warning")
    assert (
        _records(module_events, "warning")[
            _records(module_events, "warning").index(warning_record)
        ][0][1]
        is prov_exc
    )


@pytest.mark.asyncio
async def test_run_forever_breaks_and_logs_exit_when_stopped_during_copy_out(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    worker = _make_worker(broker=cast(NatsTaskBroker, _RecordingBroker()))
    sleep_calls: list[float] = []

    def stop_worker() -> None:
        worker._is_running = False

    conn = _RecordingConn(
        copy_error=asyncpg.PostgresError("stopped"),
        copy_action=stop_worker,
    )

    async def fake_provision(conn_arg: asyncpg.Connection | None = None) -> None:
        del conn_arg

    async def fake_connect(*args: str | None, **kwargs: str | None) -> _RecordingConn:
        del args, kwargs
        return conn

    async def fake_sleep(seconds: float) -> None:
        sleep_calls.append(seconds)

    monkeypatch.setattr(cdc, "require_supported_cdc_transport", lambda: None)
    monkeypatch.setattr(worker, "provision_replication_resources", fake_provision)
    monkeypatch.setattr(cdc.asyncpg, "connect", fake_connect)
    monkeypatch.setattr(cdc.asyncio, "sleep", fake_sleep)

    await worker.run_forever()

    assert sleep_calls == []
    assert conn.close_calls == 1
    assert (("CdcOutboxWorker replication loop exited",), {}) in _records(
        module_events, "info"
    )


@pytest.mark.asyncio
async def test_run_fallback_worker_logs_and_clears_reference(
    module_events: list[EventDict],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _FakeOutboxWorker.started = []
    monkeypatch.setattr(outbox_mod, "OutboxWorker", _FakeOutboxWorker)
    worker = _make_worker()

    await worker._run_fallback_worker()

    assert _FakeOutboxWorker.started == [True]
    assert worker._fallback_worker is None
    assert _records(module_events, "info") == [
        (("CdcOutboxWorker: launching fallback OutboxWorker",), {})
    ]


@pytest.mark.asyncio
async def test_stop_logs_stopped_message(
    module_events: list[EventDict], monkeypatch: pytest.MonkeyPatch
) -> None:
    worker = _make_worker()
    worker._is_running = True

    await worker.stop()

    assert worker._is_running is False
    assert _records(module_events, "info") == [(("CdcOutboxWorker stopped",), {})]
