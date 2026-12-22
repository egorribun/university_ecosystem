"""Mutant-killing behaviour tests for app/cqrs/bus.py."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass

import pytest
from structlog.testing import capture_logs

import app.cqrs.bus as cqrs_bus
from app.core.logging import get_logger
from app.cqrs.base import Command, CommandHandler, Query, QueryHandler
from app.cqrs.bus import CommandBus, LoggingMiddleware, QueryBus


@dataclass
class _SampleCommand(Command):
    value: str = "cmd"


@dataclass
class _SampleQuery(Query):
    value: str = "qry"


class _SampleCommandHandler(CommandHandler[_SampleCommand, str]):
    def __init__(self) -> None:
        self.calls: list[_SampleCommand] = []

    async def handle(self, command: _SampleCommand) -> str:
        self.calls.append(command)
        return "command-ok"


class _SampleQueryHandler(QueryHandler[_SampleQuery, str]):
    def __init__(self) -> None:
        self.calls: list[_SampleQuery] = []

    async def handle(self, query: _SampleQuery) -> str:
        self.calls.append(query)
        return "query-ok"


class _FakeContainer:
    def __init__(self, mapping: dict[type[object], object]) -> None:
        self._mapping = mapping

    async def get(self, dependency_type: type[object]) -> object:
        return self._mapping[dependency_type]


class _RecordingMiddleware:
    def __init__(self) -> None:
        self.events: list[str] = []

    async def __call__(
        self,
        message: Query | Command,
        next_handler: Callable[[Query | Command], Awaitable[object]],
    ) -> object:
        name = type(message).__name__
        self.events.append(f"before:{name}")
        result = await next_handler(message)
        self.events.append(f"after:{name}")
        return result


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("message", "kind"),
    [(_SampleCommand(), "Command"), (_SampleQuery(), "Query")],
)
async def test_logging_middleware_emits_exact_debug_entries(
    monkeypatch: pytest.MonkeyPatch, message: Query | Command, kind: str
) -> None:
    async def next_handler(msg: Query | Command) -> str:
        assert msg is message
        return "handled"

    with capture_logs() as logs:
        monkeypatch.setattr(cqrs_bus, "logger", get_logger(cqrs_bus.__name__))
        result = await LoggingMiddleware()(message, next_handler)

    assert result == "handled"
    assert logs == [
        {
            "event": "Executing %s: %s",
            "positional_args": (kind, type(message).__name__),
            "log_level": "debug",
        },
        {
            "event": "Finished %s: %s",
            "positional_args": (kind, type(message).__name__),
            "log_level": "debug",
        },
    ]


@pytest.mark.asyncio
async def test_query_bus_runs_configured_middleware() -> None:
    handler = _SampleQueryHandler()
    middleware = _RecordingMiddleware()
    bus = QueryBus(
        _FakeContainer({_SampleQueryHandler: handler}),
        middleware=[middleware],
    )
    bus.register(_SampleQuery, _SampleQueryHandler)

    result = await bus.execute(_SampleQuery())

    assert result == "query-ok"
    assert middleware.events == ["before:_SampleQuery", "after:_SampleQuery"]
    assert len(handler.calls) == 1


@pytest.mark.asyncio
async def test_query_bus_unregistered_error_includes_query_type_name() -> None:
    bus = QueryBus(_FakeContainer({}))
    with pytest.raises(ValueError) as exc_info:
        await bus.execute(_SampleQuery())
    assert str(exc_info.value) == "No handler registered for query: _SampleQuery"


@pytest.mark.asyncio
async def test_command_bus_runs_configured_middleware() -> None:
    handler = _SampleCommandHandler()
    middleware = _RecordingMiddleware()
    bus = CommandBus(
        _FakeContainer({_SampleCommandHandler: handler}),
        middleware=[middleware],
    )
    bus.register(_SampleCommand, _SampleCommandHandler)

    result = await bus.execute(_SampleCommand())

    assert result == "command-ok"
    assert middleware.events == ["before:_SampleCommand", "after:_SampleCommand"]
    assert len(handler.calls) == 1


@pytest.mark.asyncio
async def test_command_bus_unregistered_error_includes_command_type_name() -> None:
    bus = CommandBus(_FakeContainer({}))
    with pytest.raises(ValueError) as exc_info:
        await bus.execute(_SampleCommand())
    assert str(exc_info.value) == "No handler registered for command: _SampleCommand"
