"""Behaviour tests for surviving mutants in ``app.core.uvloop_setup``."""

from __future__ import annotations

import asyncio
import logging
import sys
import warnings
from types import SimpleNamespace

import pytest

from app.core import uvloop_setup


class _ListHandler(logging.Handler):
    def __init__(self) -> None:
        super().__init__()
        self.records: list[tuple[int, str]] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.records.append((record.levelno, record.getMessage()))


def _isolated_logger(name: str) -> tuple[logging.Logger, _ListHandler]:
    logger = logging.getLogger(name)
    logger.handlers.clear()
    logger.setLevel(logging.DEBUG)
    logger.propagate = False
    handler = _ListHandler()
    logger.addHandler(handler)
    return logger, handler


def test_configure_uvloop_suppresses_only_deprecation_warning_and_logs_info(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    policy = object()
    installed: list[object] = []

    def make_policy() -> object:
        warnings.warn("policy deprecation", DeprecationWarning, stacklevel=1)
        warnings.warn("non-deprecation notice", UserWarning, stacklevel=1)
        return policy

    def fake_set_policy(chosen: object) -> None:
        installed.append(chosen)

    logger, handler = _isolated_logger("test.mut.be1.uvloop.installed")
    monkeypatch.setattr(uvloop_setup, "logger", logger)
    monkeypatch.setitem(
        sys.modules,
        "uvloop",
        SimpleNamespace(EventLoopPolicy=make_policy),
    )
    monkeypatch.setattr(asyncio, "set_event_loop_policy", fake_set_policy)

    try:
        with warnings.catch_warnings(record=True) as captured:
            warnings.simplefilter("always")
            result = uvloop_setup.configure_uvloop()
    finally:
        logger.removeHandler(handler)

    assert result is True
    assert installed == [policy]
    assert [(item.category, str(item.message)) for item in captured] == [
        (UserWarning, "non-deprecation notice")
    ]
    assert handler.records == [(logging.INFO, "uvloop installed as default event loop")]


def test_configure_uvloop_logs_exact_debug_message_when_missing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    logger, handler = _isolated_logger("test.mut.be1.uvloop.missing")
    monkeypatch.setattr(uvloop_setup, "logger", logger)
    monkeypatch.setitem(sys.modules, "uvloop", None)

    try:
        result = uvloop_setup.configure_uvloop()
    finally:
        logger.removeHandler(handler)

    assert result is False
    assert handler.records == [
        (logging.DEBUG, "uvloop not installed, using default asyncio loop")
    ]
