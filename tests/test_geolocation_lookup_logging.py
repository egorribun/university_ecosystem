"""Privacy contract for GeoIP lookup diagnostics."""

from pathlib import Path
from unittest.mock import patch

import maxminddb
import pytest
from maxminddb.errors import InvalidDatabaseError
from structlog.testing import capture_logs

import app.services.geolocation as geo
from app.core.logging import get_logger

_VALID_DATABASE = (
    Path(__file__).parent / "fixtures" / "geoip" / "MaxMind-DB-test-ipv4-24.mmdb"
)


async def test_lookup_failure_logs_class_without_client_ip_or_reader_details(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = geo.GeolocationService(db_path=str(_VALID_DATABASE))
    await service.initialize()
    client_ip = "192.0.2.27"
    failure = InvalidDatabaseError("synthetic lookup diagnostic")

    try:
        with capture_logs() as logs:
            monkeypatch.setattr(geo, "logger", get_logger(geo.__name__))
            with patch.object(maxminddb.Reader, "get", side_effect=failure):
                assert service.resolve(client_ip) == geo.LocationInfo()
    finally:
        service.close()

    assert len(logs) == 1
    assert client_ip not in str(logs)
    assert str(failure) not in str(logs)
    assert logs[0] == {
        "event": "GeoIP lookup failed",
        "exception_type": "InvalidDatabaseError",
        "log_level": "error",
    }
