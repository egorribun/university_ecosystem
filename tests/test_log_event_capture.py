"""The shared log-event capture works whatever earlier tests did to logging."""

import logging
from collections.abc import Iterator
from types import ModuleType
from typing import Any

import pytest
import structlog

from tests.helpers.log_events import captured_log_events


@pytest.fixture
def restored_logging() -> Iterator[None]:
    saved = structlog.get_config()
    yield
    structlog.configure(**saved)


def _drop_everything(*_args: Any) -> Any:
    raise structlog.DropEvent


def _module_with_cached_logger() -> ModuleType:
    """A module whose logger was bound under one configuration and then kept."""
    structlog.configure(processors=[_drop_everything], cache_logger_on_first_use=True)
    module = ModuleType("logging_user")
    module.__dict__["logger"] = structlog.get_logger("logging_user")
    module.logger.warning("bound before the capture")
    structlog.configure(
        processors=[_drop_everything],
        wrapper_class=structlog.make_filtering_bound_logger(logging.CRITICAL),
    )
    return module


def test_events_are_captured_after_logging_was_reconfigured_and_cached(
    restored_logging: None,
) -> None:
    module = _module_with_cached_logger()
    original = module.logger
    configured = structlog.get_config()

    with captured_log_events(module) as events:
        module.logger.debug("first %s", "value", detail=1)
        module.logger.log(logging.INFO, "second")

    assert events == [
        {
            "event": "first %s",
            "positional_args": ("value",),
            "detail": 1,
            "log_level": "debug",
        },
        {"event": "second", "log_level": "info"},
    ]
    assert module.logger is original
    assert structlog.get_config() == configured
