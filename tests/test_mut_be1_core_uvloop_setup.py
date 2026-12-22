"""Behaviour tests for surviving mutants in ``app.core.uvloop_setup``."""

from __future__ import annotations

import asyncio
import logging
import sys
import warnings
from types import SimpleNamespace

import pytest

from app.core import uvloop_setup


def _logged(caplog: pytest.LogCaptureFixture, name: str) -> list[tuple[int, str]]:
    return [
        (level, text) for logger, level, text in caplog.record_tuples if logger == name
    ]


def test_configure_uvloop_suppresses_only_deprecation_warning_and_logs_info(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    policy = object()
    installed: list[object] = []

    def make_policy() -> object:
        warnings.warn("policy deprecation", DeprecationWarning, stacklevel=1)
        warnings.warn("non-deprecation notice", UserWarning, stacklevel=1)
        return policy

    def fake_set_policy(chosen: object) -> None:
        installed.append(chosen)

    logger = logging.getLogger("test.mut.be1.uvloop.installed")
    monkeypatch.setattr(uvloop_setup, "logger", logger)
    monkeypatch.setitem(
        sys.modules,
        "uvloop",
        SimpleNamespace(EventLoopPolicy=make_policy),
    )
    monkeypatch.setattr(asyncio, "set_event_loop_policy", fake_set_policy)

    with (
        caplog.at_level(logging.DEBUG, logger=logger.name),
        warnings.catch_warnings(record=True) as captured,
    ):
        warnings.simplefilter("always")
        result = uvloop_setup.configure_uvloop()

    assert result is True
    assert installed == [policy]
    assert [(item.category, str(item.message)) for item in captured] == [
        (UserWarning, "non-deprecation notice")
    ]
    assert _logged(caplog, logger.name) == [
        (logging.INFO, "uvloop installed as default event loop")
    ]


def test_configure_uvloop_logs_exact_debug_message_when_missing(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    logger = logging.getLogger("test.mut.be1.uvloop.missing")
    monkeypatch.setattr(uvloop_setup, "logger", logger)
    monkeypatch.setitem(sys.modules, "uvloop", None)

    with caplog.at_level(logging.DEBUG, logger=logger.name):
        result = uvloop_setup.configure_uvloop()

    assert result is False
    assert _logged(caplog, logger.name) == [
        (logging.DEBUG, "uvloop not installed, using default asyncio loop")
    ]
