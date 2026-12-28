from __future__ import annotations

import asyncio
import json
import struct
import uuid
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

import app.workers.cdc_outbox as cdc
from app.core.events import EventUpdated
from app.workers.cdc_outbox import (
    CDCInsertRecord,
    CdcOutboxWorker,
    KeepaliveMessage,
    PgOutputDecoder,
    format_standby_status_update,
    int_to_lsn,
    lsn_to_int,
)


@pytest.mark.asyncio
async def test_cdc_worker_fallback_delegates_to_outbox_worker(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Keep the logical-replication fallback path mapped in mutmut."""

    fallback_run = AsyncMock()

    class FakeOutboxWorker:
        async def run_forever(self) -> None:
            await fallback_run()

    monkeypatch.setattr("app.workers.outbox.OutboxWorker", FakeOutboxWorker)

    await CdcOutboxWorker(nats_broker=AsyncMock())._run_fallback_worker()

    fallback_run.assert_awaited_once_with()


def test_cdc_worker_stop_requested_tracks_running_state() -> None:
    """Shutdown checks must be observable without entering a real worker loop."""
    worker = CdcOutboxWorker(nats_broker=AsyncMock())

    assert worker._stop_requested() is True

    worker._is_running = True
    assert worker._stop_requested() is False


# ── Helpers for Building Test Binary Payloads ─────────────────────────────────


def _build_relation_msg(
    rel_id: int = 10001,
    namespace: str = "public",
    rel_name: str = "stored_events",
    columns: list[tuple[str, int]] | None = None,
) -> bytes:
    if columns is None:
        columns = [
            ("id", 2950),
            ("event_type", 1043),
            ("aggregate_type", 1043),
            ("aggregate_id", 1043),
            ("payload", 114),
            ("metadata_", 114),
        ]
    buf = (
        b"R"
        + struct.pack(">I", rel_id)
        + namespace.encode()
        + b"\x00"
        + rel_name.encode()
        + b"\x00d"
        + struct.pack(">H", len(columns))
    )
    for name, oid in columns:
        buf += b"\x00" + name.encode() + b"\x00" + struct.pack(">Ii", oid, -1)
    return buf


def _build_insert_msg(rel_id: int = 10001, values: list[str] | None = None) -> bytes:
    if values is None:
        payload_str = json.dumps(
            {"event_id_entity": "usr-123", "title": "cdc@test.com"}
        )
        meta_str = json.dumps({"correlation_id": "corr-456"})
        values = [
            str(uuid.uuid4()),
            "EventUpdated",
            "User",
            "usr-123",
            payload_str,
            meta_str,
        ]

    buf = b"I" + struct.pack(">I", rel_id) + b"N" + struct.pack(">H", len(values))
    for val in values:
        val_bytes = val.encode()
        buf += b"t" + struct.pack(">I", len(val_bytes)) + val_bytes
    return buf


def _wrap_xlogdata(
    wal_payload: bytes, start_lsn: int = 1000, end_lsn: int = 2000
) -> bytes:
    return b"w" + struct.pack(">QQq", start_lsn, end_lsn, 0) + wal_payload


def _build_keepalive_msg(
    wal_end_lsn: int = 5000, reply_requested: bool = True
) -> bytes:
    return (
        b"k"
        + struct.pack(">QQ", wal_end_lsn, 0)
        + (b"\x01" if reply_requested else b"\x00")
    )


# ── LSN Conversion Tests ──────────────────────────────────────────────────────


def test_lsn_to_int_and_int_to_lsn() -> None:
    lsn_str = "16/B374D88"
    lsn_val = lsn_to_int(lsn_str)
    assert lsn_val == (0x16 << 32) + 0xB374D88
    back_to_str = int_to_lsn(lsn_val)
    assert back_to_str == lsn_str

    # Zero & fallback handling
    assert lsn_to_int("0/0") == 0
    assert lsn_to_int("1000") == 0x1000
    assert lsn_to_int("") == 0


def test_format_standby_status_update() -> None:
    lsn = 123456789
    payload = format_standby_status_update(lsn, reply_requested=True)
    assert len(payload) == 34
    assert payload[0:1] == b"r"

    write_lsn, flush_lsn, apply_lsn, clock, reply_req = struct.unpack_from(
        ">QQQQB", payload, 1
    )
    assert write_lsn == lsn
    assert flush_lsn == lsn
    assert apply_lsn == lsn
    assert clock > 0
    assert reply_req == 1


# ── PgOutputDecoder Unit Tests ────────────────────────────────────────────────


def test_pgoutput_decoder_keepalive() -> None:
    decoder = PgOutputDecoder()
    msg_bytes = _build_keepalive_msg(wal_end_lsn=987654, reply_requested=True)
    res = decoder.decode(msg_bytes)
    assert isinstance(res, KeepaliveMessage)
    assert res.wal_end_lsn == 987654
    assert res.reply_requested is True


def test_pgoutput_decoder_relation_and_insert() -> None:
    decoder = PgOutputDecoder()
    rel_bytes = _wrap_xlogdata(_build_relation_msg(rel_id=5001))
    res1 = decoder.decode(rel_bytes)
    assert res1 is None
    assert 5001 in decoder.relations

    schema = decoder.relations[5001]
    assert schema.relation_name == "stored_events"
    assert len(schema.columns) == 6

    event_id = str(uuid.uuid4())
    payload_str = json.dumps({"event_id_entity": "u-777", "title": "unit@test.com"})
    meta_str = json.dumps({"correlation_id": "corr-777"})
    values = [event_id, "EventUpdated", "User", "u-777", payload_str, meta_str]

    ins_bytes = _wrap_xlogdata(
        _build_insert_msg(rel_id=5001, values=values), start_lsn=4500
    )
    res2 = decoder.decode(ins_bytes)
    assert isinstance(res2, CDCInsertRecord)
    assert res2.relation_id == 5001
    assert res2.relation_name == "stored_events"
    assert res2.lsn == 4500
    assert res2.data["event_type"] == "EventUpdated"
    assert res2.data["payload"]["event_id_entity"] == "u-777"
    assert res2.data["payload"]["title"] == "unit@test.com"
    assert res2.data["metadata_"]["correlation_id"] == "corr-777"


# ── CdcOutboxWorker Unit Tests ────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_cdc_outbox_worker_dispatch_insert_record_records_latency() -> None:
    mock_broker = AsyncMock()
    mock_broker.is_connected = True
    mock_broker.publish = AsyncMock()

    worker = CdcOutboxWorker(nats_broker=mock_broker)

    event_id = str(uuid.uuid4())
    record = CDCInsertRecord(
        relation_id=10001,
        relation_name="stored_events",
        data={
            "id": event_id,
            "event_type": "EventUpdated",
            "aggregate_type": "User",
            "aggregate_id": "usr-888",
            "payload": {"event_id_entity": "usr-888", "title": "latency@test.com"},
            "metadata_": {
                "correlation_id": "corr-sub5ms",
                "user_id": str(uuid.uuid4()),
            },
        },
        lsn=10050,
    )

    with (
        patch(
            "app.workers.cdc_outbox.time.perf_counter",
            side_effect=(100.0, 100.004),
        ),
        patch("app.workers.cdc_outbox.OUTBOX_CDC_DISPATCH_DURATION") as latency,
    ):
        domain_event = await worker.dispatch_insert_record(record)

    latency.labels.assert_called_once_with(event_type="EventUpdated")
    latency.labels.return_value.observe.assert_called_once_with(pytest.approx(0.004))
    assert domain_event is not None
    assert isinstance(domain_event, EventUpdated)
    assert domain_event.title == "latency@test.com"
    assert domain_event.metadata.correlation_id == "corr-sub5ms"

    # Verify NATS publish call and headers
    mock_broker.publish.assert_called_once()
    call_kwargs = mock_broker.publish.call_args.kwargs
    assert call_kwargs["subject"] == "outbox.events.EventUpdated"
    assert call_kwargs["msg_id"] == event_id
    assert call_kwargs["headers"]["Nats-Msg-Id"] == event_id


@pytest.mark.asyncio
async def test_cdc_outbox_worker_send_status_update_advances_lsn() -> None:
    worker = CdcOutboxWorker()
    assert worker._last_acknowledged_lsn == 0

    status_bytes = worker.send_status_update(543210, reply_requested=False)
    assert worker._last_acknowledged_lsn == 543210
    assert len(status_bytes) == 34
    assert status_bytes[0:1] == b"r"

    # Does not regress LSN
    worker.send_status_update(100, reply_requested=False)
    assert worker._last_acknowledged_lsn == 543210


@pytest.mark.asyncio
async def test_cdc_outbox_worker_process_wal_message_pipeline() -> None:
    mock_broker = AsyncMock()
    mock_broker.is_connected = True
    mock_broker.publish = AsyncMock()

    worker = CdcOutboxWorker(nats_broker=mock_broker)

    # 1. Feed relation metadata message
    rel_payload = _wrap_xlogdata(_build_relation_msg(rel_id=7001))
    events1 = await worker.process_wal_message(rel_payload, lsn=100)
    assert len(events1) == 0

    # 2. Feed insert tuple message
    event_id = str(uuid.uuid4())
    ins_payload = _wrap_xlogdata(
        _build_insert_msg(
            rel_id=7001,
            values=[
                event_id,
                "EventUpdated",
                "User",
                "u-1",
                json.dumps({"event_id_entity": "u-1", "title": "pipeline@test.com"}),
                json.dumps({"correlation_id": "corr-pipe"}),
            ],
        ),
        start_lsn=500,
    )
    events2 = await worker.process_wal_message(ins_payload, lsn=500)
    assert len(events2) == 1
    assert isinstance(events2[0], EventUpdated)
    assert worker._last_acknowledged_lsn == 500
    mock_broker.publish.assert_called_once()


@pytest.mark.asyncio
async def test_cdc_outbox_worker_unknown_event_type_skip() -> None:
    mock_broker = AsyncMock()
    worker = CdcOutboxWorker(nats_broker=mock_broker)

    record = CDCInsertRecord(
        relation_id=10001,
        relation_name="stored_events",
        data={
            "id": str(uuid.uuid4()),
            "event_type": "UnknownNonExistentEvent",
            "payload": {},
        },
        lsn=900,
    )

    domain_event = await worker.dispatch_insert_record(record)
    assert domain_event is None
    mock_broker.publish.assert_not_called()


@pytest.mark.asyncio
async def test_cdc_outbox_worker_provision_replication_resources() -> None:
    mock_conn = AsyncMock()
    mock_conn.fetchval = AsyncMock(side_effect=[None, None, "outbox_cdc_slot"])
    mock_conn.execute = AsyncMock()

    worker = CdcOutboxWorker()
    await worker.provision_replication_resources(conn=mock_conn)

    mock_conn.execute.assert_called_once_with(
        'CREATE PUBLICATION "outbox_pub" FOR TABLE stored_events;'
    )
    mock_conn.fetchval.assert_called_with(
        "SELECT pg_create_logical_replication_slot($1, 'pgoutput')",
        "outbox_cdc_slot",
    )


@pytest.mark.asyncio
async def test_cdc_publication_name_is_quoted_without_changing_its_identity() -> None:
    conn = AsyncMock()
    conn.fetchval = AsyncMock(side_effect=[None, "existing_slot"])

    worker = CdcOutboxWorker(publication_name="custom_pub")
    await worker.provision_replication_resources(conn=conn)

    conn.execute.assert_awaited_once_with(
        'CREATE PUBLICATION "custom_pub" FOR TABLE stored_events;'
    )
    conn.fetchval.assert_any_await(
        "SELECT 1 FROM pg_publication WHERE pubname = $1", "custom_pub"
    )


@pytest.mark.parametrize(
    "publication_name",
    ["", "bad;DROP TABLE stored_events", "MixedCase", "a" * 64],
)
def test_cdc_publication_name_rejects_invalid_identifiers(
    publication_name: str,
) -> None:
    with pytest.raises(ValueError, match="publication_name"):
        CdcOutboxWorker(publication_name=publication_name)


@pytest.mark.parametrize(
    "slot_name",
    ["", "slot;DROP TABLE stored_events", "MixedCase", "s" * 64],
)
def test_cdc_slot_name_rejects_invalid_replication_identifiers(slot_name: str) -> None:
    with pytest.raises(ValueError, match="slot_name"):
        CdcOutboxWorker(slot_name=slot_name)


@pytest.mark.asyncio
async def test_cdc_slot_name_passes_to_parameterized_slot_creation() -> None:
    conn = AsyncMock()
    conn.fetchval = AsyncMock(side_effect=[1, None, "custom_slot_9"])

    worker = CdcOutboxWorker(slot_name="custom_slot_9")
    await worker.provision_replication_resources(conn=conn)

    conn.fetchval.assert_any_await(
        "SELECT pg_create_logical_replication_slot($1, 'pgoutput')",
        "custom_slot_9",
    )


@pytest.mark.asyncio
@patch("app.workers.cdc_outbox.require_supported_cdc_transport", new=lambda: None)
async def test_cdc_outbox_worker_fallback_on_provision_failure() -> None:
    mock_broker = AsyncMock()
    worker = CdcOutboxWorker(nats_broker=mock_broker)

    with patch.object(
        worker,
        "provision_replication_resources",
        side_effect=OSError("Replication unsupported"),
    ):
        with patch.object(
            worker, "_run_fallback_worker", new=AsyncMock()
        ) as mock_fallback:
            task = asyncio.create_task(worker.run_forever())
            await asyncio.sleep(0.01)
            await worker.stop()
            await task
            mock_fallback.assert_called_once()


@pytest.mark.asyncio
async def test_cdc_outbox_worker_dispatch_failure_does_not_advance_lsn() -> None:
    mock_broker = AsyncMock()
    mock_broker.is_connected = True
    worker = CdcOutboxWorker(nats_broker=mock_broker)

    # First register relation metadata for stored_events
    rel_payload = _wrap_xlogdata(
        _build_relation_msg(rel_id=10001, rel_name="stored_events")
    )
    await worker.process_wal_message(rel_payload)

    # Mock dispatch_insert_record to simulate dispatch failure (returns None)
    with patch.object(worker, "dispatch_insert_record", return_value=None):
        ins_payload = _wrap_xlogdata(
            _build_insert_msg(
                rel_id=10001,
                values=[
                    str(uuid.uuid4()),
                    "EventUpdated",
                    "User",
                    "u-1",
                    json.dumps({"event_id_entity": "u-1"}),
                    json.dumps({}),
                ],
            ),
            start_lsn=99999,
        )
        events = await worker.process_wal_message(ins_payload, lsn=99999)
        assert len(events) == 0
        # LSN must NOT advance on dispatch failure
        assert worker._last_acknowledged_lsn == 0


def test_pgoutput_decoder_malformed_binary_safety() -> None:
    decoder = PgOutputDecoder()

    # 1. Truncated XLogData header
    truncated_xlog = b"w\x00\x00\x00"
    assert decoder.decode(truncated_xlog) is None

    # 2. Truncated Keepalive header
    truncated_keepalive = b"k\x00\x00"
    assert decoder.decode(truncated_keepalive) is None

    # 3. Corrupted relation metadata payload with invalid struct bounds
    corrupted_relation = b"R\x00\x00\x00\x01public\x00stored_events\x00"
    assert decoder.decode(corrupted_relation) is None

    # 4. Truncated insert payload
    corrupted_insert = b"I\x00\x00"
    assert decoder.decode(corrupted_insert) is None


@pytest.mark.asyncio
@patch("app.workers.cdc_outbox.require_supported_cdc_transport", new=lambda: None)
async def test_cdc_outbox_worker_retries_on_interface_error() -> None:
    import asyncpg

    mock_broker = AsyncMock()
    mock_broker.is_connected = True
    worker = CdcOutboxWorker(nats_broker=mock_broker)

    retry_count = 0

    async def mock_connect(*args: Any, **kwargs: Any) -> Any:
        nonlocal retry_count
        retry_count += 1
        if retry_count == 1:
            raise asyncpg.InterfaceError("Connection reset by peer socket drop")
        # On second call, stop worker
        worker._is_running = False
        raise asyncpg.InterfaceError("Stopping test loop")

    with (
        patch.object(worker, "provision_replication_resources", new=AsyncMock()),
        patch("asyncpg.connect", side_effect=mock_connect),
        patch("asyncio.sleep", new=AsyncMock()) as mock_sleep,
    ):
        await worker.run_forever()
        assert retry_count >= 2
        mock_sleep.assert_called_with(5)


@pytest.mark.asyncio
@patch("app.workers.cdc_outbox.require_supported_cdc_transport", new=lambda: None)
async def test_cdc_outbox_worker_stop_closes_active_replication_stream() -> None:
    """Stopping CDC must interrupt and close an in-flight replication stream."""
    broker = AsyncMock()
    broker.is_connected = True
    worker = CdcOutboxWorker(nats_broker=broker)
    worker.provision_replication_resources = AsyncMock()
    stream_entered = asyncio.Event()
    stream_released = asyncio.Event()
    conn = AsyncMock()

    async def copy_out(statement: str, writer: object, timeout: object) -> None:
        del statement, writer, timeout
        stream_entered.set()
        await stream_released.wait()

    async def close_connection() -> None:
        stream_released.set()

    conn._copy_out.side_effect = copy_out
    conn.close.side_effect = close_connection

    with patch.object(cdc.asyncpg, "connect", new=AsyncMock(return_value=conn)):
        task = asyncio.create_task(worker.run_forever())
        try:
            await asyncio.wait_for(stream_entered.wait(), timeout=1)
            await worker.stop()
            await asyncio.wait_for(task, timeout=1)
        finally:
            if not task.done():
                task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    conn.close.assert_awaited_once_with()


@pytest.mark.asyncio
@patch("app.workers.cdc_outbox.require_supported_cdc_transport", new=lambda: None)
async def test_cdc_outbox_worker_closes_connection_when_stopped_during_connect() -> (
    None
):
    """A connection completed after shutdown must not start a WAL stream."""
    broker = AsyncMock()
    broker.is_connected = True
    worker = CdcOutboxWorker(nats_broker=broker)
    worker.provision_replication_resources = AsyncMock()
    conn = AsyncMock()

    async def connect_after_stop(*args: object, **kwargs: object) -> AsyncMock:
        del args, kwargs
        worker._is_running = False
        return conn

    with patch.object(cdc.asyncpg, "connect", new=connect_after_stop):
        with patch.object(cdc.logger, "info") as log_info:
            await worker.run_forever()

    conn._copy_out.assert_not_awaited()
    conn.close.assert_awaited_once_with()
    assert any(
        call.args == ("CdcOutboxWorker replication loop exited",)
        for call in log_info.call_args_list
    )


@pytest.mark.asyncio
@patch("app.workers.cdc_outbox.require_supported_cdc_transport", new=lambda: None)
async def test_cdc_outbox_worker_stop_stops_fallback_worker(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """CDC fallback must remain lifecycle-owned and stop with its parent."""
    fallback_started = asyncio.Event()
    fallback_stopped = asyncio.Event()
    fallback_instances: list[object] = []

    class FakeOutboxWorker:
        def __init__(self) -> None:
            fallback_instances.append(self)

        async def run_forever(self) -> None:
            fallback_started.set()
            await fallback_stopped.wait()

        async def stop(self) -> None:
            fallback_stopped.set()

    monkeypatch.setattr("app.workers.outbox.OutboxWorker", FakeOutboxWorker)
    broker = AsyncMock()
    broker.is_connected = True
    worker = CdcOutboxWorker(nats_broker=broker)
    worker.provision_replication_resources = AsyncMock(
        side_effect=OSError("logical replication unavailable")
    )

    task = asyncio.create_task(worker.run_forever())
    try:
        await asyncio.wait_for(fallback_started.wait(), timeout=1)
        await worker.stop()
        await asyncio.wait_for(task, timeout=1)
    finally:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    assert len(fallback_instances) == 1


@pytest.mark.asyncio
@patch("app.workers.cdc_outbox.require_supported_cdc_transport", new=lambda: None)
async def test_cdc_outbox_worker_stop_during_failed_provisioning_skips_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A provisioning failure after shutdown must not launch a new poller."""
    provisioning_started = asyncio.Event()
    release_provisioning = asyncio.Event()
    fallback_started = asyncio.Event()

    async def fail_provisioning() -> None:
        provisioning_started.set()
        await release_provisioning.wait()
        raise OSError("logical replication unavailable")

    class FakeOutboxWorker:
        async def run_forever(self) -> None:
            fallback_started.set()

        async def stop(self) -> None:
            return None

    monkeypatch.setattr("app.workers.outbox.OutboxWorker", FakeOutboxWorker)
    broker = AsyncMock()
    broker.is_connected = True
    worker = CdcOutboxWorker(nats_broker=broker)
    worker.provision_replication_resources = fail_provisioning

    task = asyncio.create_task(worker.run_forever())
    try:
        await asyncio.wait_for(provisioning_started.wait(), timeout=1)
        await worker.stop()
        release_provisioning.set()
        await asyncio.wait_for(task, timeout=1)
    finally:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    assert not fallback_started.is_set()


# ── Remediation Tests for Reviewer 2 Feedback ───────────────────────────────


@pytest.mark.asyncio
async def test_cdc_outbox_worker_status_update_byte_transmission() -> None:
    """Verify status update bytes are transmitted back to Postgres via conn.put_copy_data."""
    mock_broker = AsyncMock()
    mock_broker.is_connected = True
    mock_broker.publish = AsyncMock()
    worker = CdcOutboxWorker(nats_broker=mock_broker)

    mock_conn = AsyncMock()

    # 1. Feed Keepalive message with conn
    keepalive_bytes = _build_keepalive_msg(wal_end_lsn=88888, reply_requested=True)
    await worker.process_wal_message(keepalive_bytes, conn=mock_conn)

    mock_conn.put_copy_data.assert_called_once()
    status_bytes = mock_conn.put_copy_data.call_args[0][0]
    assert isinstance(status_bytes, bytes)
    assert len(status_bytes) == 34
    assert status_bytes[0:1] == b"r"
    assert worker._last_acknowledged_lsn == 0
    assert struct.unpack_from(">QQQ", status_bytes, 1) == (0, 0, 0)

    # 2. Feed insert record message with conn
    mock_conn.reset_mock()
    rel_payload = _wrap_xlogdata(_build_relation_msg(rel_id=9001))
    await worker.process_wal_message(rel_payload, lsn=90000, conn=mock_conn)

    event_id = str(uuid.uuid4())
    ins_payload = _wrap_xlogdata(
        _build_insert_msg(
            rel_id=9001,
            values=[
                event_id,
                "EventUpdated",
                "User",
                "u-trans",
                json.dumps({"event_id_entity": "u-trans", "title": "trans@test.com"}),
                json.dumps({"correlation_id": "corr-trans"}),
            ],
        ),
        start_lsn=95000,
    )
    events = await worker.process_wal_message(ins_payload, lsn=95000, conn=mock_conn)
    assert len(events) == 1
    mock_conn.put_copy_data.assert_called_once()
    status_bytes2 = mock_conn.put_copy_data.call_args[0][0]
    assert status_bytes2[0:1] == b"r"
    assert worker._last_acknowledged_lsn == 95000


def test_pgoutput_decoder_struct_error_gracefulness() -> None:
    """Verify decoder gracefully handles struct.error and binary corruption returning None."""
    decoder = PgOutputDecoder()

    # Force struct.error by patching struct.unpack_from
    with patch("struct.unpack_from", side_effect=struct.error("unpack error")):
        valid_keepalive = _build_keepalive_msg(wal_end_lsn=1000)
        assert decoder.decode(valid_keepalive) is None

    # Invalid frame bytes that cause struct / index bounds failures
    corrupted_frames = [
        b"w\x00\x00",  # Truncated XLogData
        b"k\x00\x00\x00\x00",  # Truncated Keepalive
        b"R\x00\x00\x00\x01\x00",  # Malformed relation
        b"I\x00\x00\x00\x01N\x00\x05",  # Truncated insert header (< 8 bytes offset)
        b"I\x00",  # Truncated Insert byte length < 8
    ]
    for frame in corrupted_frames:
        assert decoder.decode(frame) is None


def test_lsn_to_int_exception_safety() -> None:
    """Verify lsn_to_int gracefully handles invalid inputs catching ValueError, AttributeError, IndexError."""
    # Invalid hex format
    assert lsn_to_int("INVALID/HEX") == 0
    assert lsn_to_int("16/ZZZZZZ") == 0
    assert lsn_to_int("ZZZZ/16") == 0

    # Invalid slash split counts
    assert lsn_to_int("1/2/3") == 0
    assert lsn_to_int("1/2/3/4") == 0
    assert lsn_to_int("///") == 0

    # Partial / boundary slashes
    assert lsn_to_int("/100") == 0
    assert lsn_to_int("100/") == 0
    assert lsn_to_int("/") == 0

    # Non-string types (AttributeError / TypeError handled)
    assert lsn_to_int(None) == 0  # type: ignore[arg-type]
    assert lsn_to_int(12345) == 0  # type: ignore[arg-type]
    assert lsn_to_int(["1/2"]) == 0  # type: ignore[arg-type]
    assert lsn_to_int({"lsn": "1/2"}) == 0  # type: ignore[arg-type]


@pytest.mark.asyncio
async def test_cdc_outbox_worker_unmapped_insert_record_dispatch_failure_does_not_advance_lsn() -> (
    None
):
    mock_broker = AsyncMock()
    mock_broker.is_connected = True
    worker = CdcOutboxWorker(nats_broker=mock_broker)

    # Process insert WAL message for unmapped relation (relation_name is "") without prior R msg
    with patch.object(worker, "dispatch_insert_record", return_value=None):
        ins_payload = _wrap_xlogdata(
            _build_insert_msg(
                rel_id=8888,
                values=[
                    str(uuid.uuid4()),
                    "EventUpdated",
                    "User",
                    "u-unmapped",
                    json.dumps({"event_id_entity": "u-unmapped"}),
                    json.dumps({}),
                ],
            ),
            start_lsn=88888,
        )
        events = await worker.process_wal_message(ins_payload, lsn=88888)
        assert len(events) == 0
        # LSN must NOT advance when dispatch returns None
        assert worker._last_acknowledged_lsn == 0


def test_status_packet_clock_counts_microseconds_since_2000(monkeypatch) -> None:
    # 946684800 is 2000-01-01 UTC, the PostgreSQL replication epoch.
    monkeypatch.setattr("app.workers.cdc_outbox.time.time", lambda: 946684802.5)

    packet = format_standby_status_update(1 << 63)

    assert struct.unpack_from(">QQQQ", packet, 1) == (
        1 << 63,
        1 << 63,
        1 << 63,
        2_500_000,
    )


def test_relation_identifiers_above_the_signed_range_stay_unsigned() -> None:
    relation_id = 1 << 31
    decoder = PgOutputDecoder()
    decoder.decode(_wrap_xlogdata(_build_relation_msg(rel_id=relation_id)))

    record = decoder.decode(
        _wrap_xlogdata(
            _build_insert_msg(rel_id=relation_id, values=["id-1", "EventUpdated"])
        )
    )

    assert isinstance(record, CDCInsertRecord)
    assert (record.relation_id, record.relation_name) == (relation_id, "stored_events")


@pytest.mark.asyncio
async def test_stored_payload_cannot_replace_the_event_identity() -> None:
    broker = AsyncMock()
    worker = CdcOutboxWorker(nats_broker=broker)
    payload = {
        "event_id": "from-payload",
        "occurred_at": "from-payload",
        "metadata": "from-payload",
        "title": "safe@example.test",
        "unknown_field": "ignored",
    }

    event = await worker.dispatch_insert_record(
        CDCInsertRecord(
            1,
            "stored_events",
            {
                "id": "stored-1",
                "event_type": "EventUpdated",
                "payload": payload,
                "metadata_": {"user_id": "not-a-uuid", "correlation_id": "corr-1"},
            },
            20,
        )
    )

    assert event is not None
    published = broker.publish.await_args.kwargs["payload"]
    assert published["event_id"] != "from-payload"
    assert published["occurred_at"] != "from-payload"
    assert published["payload"] == payload
    assert published["metadata"] == {"correlation_id": "corr-1", "user_id": None}


@pytest.mark.asyncio
@pytest.mark.parametrize(("acknowledged", "lag"), [(40, 60), (150, 0)])
async def test_keepalive_publishes_the_unconfirmed_wal_bytes(
    monkeypatch, acknowledged: int, lag: int
) -> None:
    gauge = MagicMock()
    monkeypatch.setattr(
        "app.workers.cdc_outbox.OUTBOX_CDC_REPLICATION_LAG_BYTES", gauge
    )
    worker = CdcOutboxWorker(nats_broker=AsyncMock())
    worker.send_status_update(acknowledged)

    await worker.process_wal_message(b"k" + struct.pack(">QqB", 100, 0, 0))

    gauge.labels.return_value.set.assert_called_once_with(lag)
