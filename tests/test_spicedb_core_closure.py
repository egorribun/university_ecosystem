"""Branch closure tests for the SpiceDB client provider."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

import app.core.spicedb as spicedb
from tests.helpers.log_events import captured_log_events


def test_channel_lock_double_check_uses_lock_created_by_guard(monkeypatch):
    created = MagicMock()

    class Guard:
        def __enter__(self):
            spicedb._global_channel_lock = created
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

    monkeypatch.setattr(spicedb, "_global_channel_lock", None)
    monkeypatch.setattr(spicedb, "_global_channel_alloc_lock", Guard())

    assert spicedb._get_channel_lock() is created


@pytest.mark.asyncio
async def test_async_channel_double_check_yields_channel_created_while_waiting(
    monkeypatch,
):
    channel = MagicMock()

    class AsyncGuard:
        async def __aenter__(self):
            spicedb._global_channel = channel
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

    monkeypatch.setattr(spicedb, "_global_channel", None)
    monkeypatch.setattr(spicedb, "_get_channel_lock", lambda: AsyncGuard())

    with patch("grpc.aio.secure_channel") as secure_channel:
        result = [item async for item in spicedb.get_async_spicedb_channel()]

    assert result == [channel]
    secure_channel.assert_not_called()


@pytest.mark.asyncio
async def test_close_global_channel_is_noop_when_channel_is_absent(monkeypatch):
    monkeypatch.setattr(spicedb, "_global_channel", None)

    with patch.object(spicedb.logger, "info") as info:
        assert (await spicedb.close_global_spicedb_channel()) is None

    assert spicedb._global_channel is None
    info.assert_not_called()


@pytest.mark.parametrize(
    ("endpoint", "insecure", "expected"),
    [
        ("https://:443", None, ("localhost", 443, True)),
        ("https://[::1]", None, ("::1", 443, True)),
        ("spicedb:50051", None, ("spicedb", 50051, True)),
        ("spicedb:50051", "TRUE", ("spicedb", 50051, False)),
        ("grpc://spicedb", "true", ("spicedb", 50051, False)),
        ("grpcs://spicedb", "true", ("spicedb", 50051, True)),
    ],
)
def test_transport_security_is_left_only_on_request(
    monkeypatch, endpoint, insecure, expected
):
    if insecure is None:
        monkeypatch.delenv("SPICEDB_INSECURE", raising=False)
    else:
        monkeypatch.setenv("SPICEDB_INSECURE", insecure)

    assert spicedb._parse_endpoint(endpoint) == expected


def test_the_insecure_switch_is_read_under_its_exact_name(monkeypatch):
    """Linux tells environment names apart by case; a plain mapping does everywhere."""
    environment = {"SPICEDB_INSECURE": "true"}
    monkeypatch.setattr(spicedb, "os", SimpleNamespace(getenv=environment.get))

    assert spicedb._parse_endpoint("spicedb:50051") == ("spicedb", 50051, False)


@pytest.mark.asyncio
async def test_closing_the_shared_channel_is_recorded(monkeypatch):
    channel = AsyncMock()
    monkeypatch.setattr(spicedb, "_global_channel", channel)
    monkeypatch.setattr(spicedb, "_global_channel_lock", None)

    with captured_log_events(spicedb) as events:
        await spicedb.close_global_spicedb_channel()

    channel.close.assert_awaited_once_with()
    assert events == [{"event": "SpiceDB shared channel closed", "log_level": "info"}]


@pytest.mark.asyncio
async def test_a_channel_that_could_not_be_opened_is_reported(monkeypatch):
    monkeypatch.setattr(spicedb, "_global_channel", None)
    monkeypatch.setattr(spicedb, "_global_channel_lock", None)
    monkeypatch.setattr(spicedb, "create_async_spicedb_channel", lambda *a, **k: None)

    with pytest.raises(RuntimeError, match=r"^SpiceDB async channel is unavailable$"):
        await spicedb.acquire_shared_spicedb_channel()
