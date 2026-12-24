from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from app.services import geolocation
from app.services.geolocation import (
    GeolocationService,
    LocationInfo,
    get_geolocation_service_instance,
    shutdown_geolocation_service,
)
from tests.helpers.log_events import captured_log_events


@pytest.mark.anyio
async def test_geolocation_service_init_no_path():
    service = GeolocationService(db_path="")
    await service.initialize()
    assert service._initialized is True
    assert service.reader is None


@pytest.mark.anyio
async def test_geolocation_service_init_success():
    fixture_path = (
        Path(__file__).parent / "fixtures" / "geoip" / "MaxMind-DB-test-ipv4-24.mmdb"
    )
    service = GeolocationService(db_path=str(fixture_path))

    await service.initialize()

    assert service._initialized is True
    assert service.reader is not None
    try:
        assert service.reader.get("1.1.1.1") == {"ip": "1.1.1.1"}
    finally:
        service.close()


@pytest.mark.anyio
async def test_geolocation_service_init_file_not_found():
    service = GeolocationService(db_path="/mock/nonexistent.mmdb")

    with patch("aiofiles.open", side_effect=FileNotFoundError()):
        await service.initialize()
        assert service._initialized is True
        assert service.reader is None


@pytest.mark.anyio
async def test_geolocation_service_resolve():
    service = GeolocationService(db_path="/mock/path.mmdb")
    mock_reader = MagicMock()
    service.reader = mock_reader

    # Case 1: Empty IP or missing reader
    service.reader = None
    assert service.resolve("") == LocationInfo()
    assert service.resolve("8.8.8.8") == LocationInfo()

    service.reader = mock_reader

    # Case 2: No record found
    mock_reader.get.return_value = None
    assert service.resolve("8.8.8.8") == LocationInfo()

    # Case 3: Successful record resolved
    mock_reader.get.return_value = {
        "country": {"iso_code": "US"},
        "city": {"names": {"en": "Mountain View"}},
        "location": {"latitude": 37.4, "longitude": -122.0},
    }
    info = service.resolve("8.8.8.8")
    assert info.country == "US"
    assert info.city == "Mountain View"
    assert info.latitude == "37.4"
    assert info.longitude == "-122.0"

    # Case 4: Exception handled in get
    mock_reader.get.side_effect = ValueError("invalid IP")
    assert service.resolve("invalid-ip") == LocationInfo()


@pytest.mark.anyio
async def test_geolocation_service_close():
    service = GeolocationService()
    mock_reader = MagicMock()
    service.reader = mock_reader

    service.close()
    mock_reader.close.assert_called_once()


@pytest.mark.anyio
async def test_geolocation_singleton_and_shutdown():
    async def mock_init(self):
        self._initialized = True

    with patch.object(GeolocationService, "initialize", mock_init):
        # Get instance
        inst1 = await get_geolocation_service_instance()
        inst2 = await get_geolocation_service_instance()

        assert inst1 is inst2

        # Shutdown
        with patch.object(inst1, "close") as mock_close:
            shutdown_geolocation_service()
            mock_close.assert_called_once()
            # Next call creates a new instance
            inst3 = await get_geolocation_service_instance()
            assert inst3 is not inst1
            shutdown_geolocation_service()


class _RecordReader:
    """A reader that knows the records of exactly the addresses it is given."""

    def __init__(self, records: dict[str, object]) -> None:
        self._records = records

    def get(self, ip_address: str) -> object:
        return self._records[ip_address]


_FULL_RECORD = {
    "country": {"iso_code": "RU"},
    "city": {"names": {"en": "Moscow", "ru": "Москва"}},
    "location": {"latitude": 55.75, "longitude": 37.61},
}


@pytest.mark.parametrize(
    ("record", "expected"),
    [
        (
            _FULL_RECORD,
            LocationInfo(
                country="RU", city="Moscow", latitude="55.75", longitude="37.61"
            ),
        ),
        ({"country": {"iso_code": "RU"}}, LocationInfo(country="RU")),
        ({"city": {"names": {"en": "Moscow"}}}, LocationInfo(city="Moscow")),
        ({"city": {"geoname_id": 1}}, LocationInfo()),
        ({"location": {"latitude": 0.0}}, LocationInfo(latitude="0.0")),
        ({"location": {"longitude": 0.0}}, LocationInfo(longitude="0.0")),
        ({"continent": {"code": "EU"}}, LocationInfo()),
        ({}, LocationInfo()),
        (None, LocationInfo()),
    ],
)
def test_resolve_reads_each_part_of_a_record_without_reporting_an_error(
    record: object, expected: LocationInfo
) -> None:
    service = GeolocationService(db_path="")
    service.reader = _RecordReader({"192.0.2.1": record})

    with captured_log_events(geolocation) as events:
        assert service.resolve("192.0.2.1") == expected

    assert events == []


def test_resolve_of_an_empty_address_does_not_ask_the_reader() -> None:
    service = GeolocationService(db_path="")
    service.reader = _RecordReader({"": _FULL_RECORD})

    assert service.resolve("") == LocationInfo()


def test_resolve_reports_only_the_error_class_of_a_failed_lookup() -> None:
    service = GeolocationService(db_path="")
    service.reader = _RecordReader({})

    with captured_log_events(geolocation) as events:
        assert service.resolve("192.0.2.1") == LocationInfo()

    assert events == [
        {
            "event": "GeoIP lookup failed",
            "exception_type": "KeyError",
            "log_level": "error",
        }
    ]


def test_resolve_of_an_address_the_reader_rejects_is_silent() -> None:
    service = GeolocationService(db_path="")
    service.reader = MagicMock()
    service.reader.get.side_effect = ValueError("not an address")

    with captured_log_events(geolocation) as events:
        assert service.resolve("nonsense") == LocationInfo()

    assert events == []


async def test_initialize_reports_an_unreadable_database_with_its_path(
    tmp_path: Path,
) -> None:
    missing = str(tmp_path / "missing.mmdb")
    service = GeolocationService(db_path=missing)

    with captured_log_events(geolocation) as events:
        await service.initialize()

    assert service.reader is None
    assert len(events) == 1
    assert events[0]["event"] == "GeoIP database not found or invalid at %s: %s"
    assert events[0]["log_level"] == "warning"
    path, error = events[0]["positional_args"]
    assert path == missing
    assert isinstance(error, FileNotFoundError)


async def test_initialize_reports_an_invalid_database(tmp_path: Path) -> None:
    database = tmp_path / "invalid.mmdb"
    database.write_bytes(b"not a database")
    service = GeolocationService(db_path=str(database))

    with captured_log_events(geolocation) as events:
        await service.initialize()

    assert service.reader is None
    assert events == [
        {
            "event": "GeoIP database is invalid; geolocation disabled",
            "log_level": "warning",
        }
    ]


def test_closing_or_shutting_down_without_a_database_does_nothing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = GeolocationService(db_path="")
    monkeypatch.setattr(geolocation, "_geolocation_service_instance", None)

    service.close()
    shutdown_geolocation_service()

    assert service.reader is None


async def test_the_service_built_while_waiting_for_the_lock_is_kept(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    other = GeolocationService(db_path="")

    class _LockTakenAfterAnotherBuilder:
        def __enter__(self) -> None:
            geolocation._geolocation_service_instance = other

        def __exit__(self, *exc: object) -> None:
            return None

    monkeypatch.setattr(geolocation, "_geolocation_service_instance", None)
    monkeypatch.setattr(
        geolocation, "_geolocation_service_lock", _LockTakenAfterAnotherBuilder()
    )

    assert await get_geolocation_service_instance() is other
