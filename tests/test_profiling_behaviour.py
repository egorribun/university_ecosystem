"""Behaviour of ``app.core.profiling``."""

from __future__ import annotations

import logging
import sys
from types import SimpleNamespace

import pytest

from app.core import profiling
from app.core.profiling import PyroscopeProfiler


def _logged(caplog: pytest.LogCaptureFixture, name: str) -> list[tuple[int, str]]:
    return [
        (level, text) for logger, level, text in caplog.record_tuples if logger == name
    ]


def test_pyroscope_configure_logs_application_and_server_address(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    configured: list[tuple[str, str]] = []

    def fake_configure(*, application_name: str, server_address: str) -> None:
        configured.append((application_name, server_address))

    logger = logging.getLogger("test.mut.be1.profiling.success")
    monkeypatch.setattr(profiling, "_logger", logger)
    monkeypatch.setitem(
        sys.modules,
        "pyroscope",
        SimpleNamespace(configure=fake_configure),
    )

    with caplog.at_level(logging.DEBUG, logger=logger.name):
        PyroscopeProfiler(
            application_name="university-api",
            server_address="http://pyroscope.internal:4040",
        ).configure()

    assert configured == [("university-api", "http://pyroscope.internal:4040")]
    assert _logged(caplog, logger.name) == [
        (
            logging.INFO,
            "Pyroscope profiling configured for university-api at "
            "http://pyroscope.internal:4040",
        )
    ]


def test_pyroscope_configure_logs_exact_warning_when_package_is_missing(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    logger = logging.getLogger("test.mut.be1.profiling.missing")
    monkeypatch.setattr(profiling, "_logger", logger)
    monkeypatch.setitem(sys.modules, "pyroscope", None)

    with caplog.at_level(logging.DEBUG, logger=logger.name):
        PyroscopeProfiler().configure()

    assert _logged(caplog, logger.name) == [
        (
            logging.WARNING,
            "Pyroscope is enabled but the 'pyroscope-io' package is not installed. "
            "Profiling will be disabled.",
        )
    ]


@pytest.mark.parametrize(("value", "enabled"), [("TRUE", True), ("no", False)])
def test_profiler_follows_the_environment(
    monkeypatch: pytest.MonkeyPatch, value, enabled
) -> None:
    monkeypatch.setenv("ENABLE_PROFILING", value)

    result = profiling.get_profiler()

    assert isinstance(result, profiling.PyroscopeProfiler) is enabled


@pytest.mark.parametrize(
    ("configured", "address"),
    [(None, "http://pyroscope:4040"), ("http://other:1", "http://other:1")],
)
def test_profiler_address_and_name(
    monkeypatch: pytest.MonkeyPatch, configured, address
) -> None:
    monkeypatch.delenv("PYROSCOPE_SERVER_ADDRESS", raising=False)
    if configured:
        monkeypatch.setenv("PYROSCOPE_SERVER_ADDRESS", configured)

    profiler = profiling.PyroscopeProfiler()

    assert profiler.application_name == "university-backend"
    assert profiler.server_address == address


def test_failed_profiler_start_is_reported_and_not_fatal(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    def refuse(**_kwargs: object) -> None:
        raise RuntimeError("no server")

    monkeypatch.setitem(sys.modules, "pyroscope", SimpleNamespace(configure=refuse))

    logger = logging.getLogger("test.profiling.failed")
    monkeypatch.setattr(profiling, "_logger", logger)

    with caplog.at_level(logging.DEBUG, logger=logger.name):
        PyroscopeProfiler().configure()

    assert _logged(caplog, logger.name) == [
        (logging.ERROR, "Failed to initialize Pyroscope: no server")
    ]
