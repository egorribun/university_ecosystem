"""Behavioral coverage for runtime entrypoints and optional integrations."""

from __future__ import annotations

import argparse
import asyncio
import importlib
import inspect
import runpy
import sys
import tomllib
from collections.abc import Coroutine
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import Mock

import pytest

from app import worker
from app.deps.cache import BaseCache

pytestmark = pytest.mark.filterwarnings(
    "ignore:.*found in sys.modules after import.*:RuntimeWarning"
)


def test_runtime_entrypoints_are_part_of_the_coverage_universe() -> None:
    config = tomllib.loads(
        (Path(__file__).resolve().parents[1] / "pyproject.toml").read_text(
            encoding="utf-8"
        )
    )
    omitted = set(config["tool"]["coverage"]["run"].get("omit", ()))

    assert omitted.isdisjoint(
        {
            "app/worker.py",
            "app/__main__.py",
        }
    )


def test_worker_run_executes_async_main(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    received: list[Coroutine[Any, Any, None]] = []
    main_factory = Mock(wraps=worker.main)

    def run_coroutine(coroutine: Coroutine[Any, Any, None]) -> None:
        received.append(coroutine)
        coroutine.close()

    monkeypatch.setattr(asyncio, "run", run_coroutine)
    monkeypatch.setattr(worker, "main", main_factory)

    worker.run()

    main_factory.assert_called_once_with()
    assert len(received) == 1
    assert inspect.iscoroutine(received[0])


def test_worker_run_treats_keyboard_interrupt_as_clean_shutdown(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    received: list[Coroutine[Any, Any, None]] = []

    def interrupt(coroutine: Coroutine[Any, Any, None]) -> None:
        received.append(coroutine)
        coroutine.close()
        raise KeyboardInterrupt

    monkeypatch.setattr(asyncio, "run", interrupt)

    worker.run()

    assert len(received) == 1
    assert inspect.getcoroutinestate(received[0]) == inspect.CORO_CLOSED


def test_root_module_main_delegates_to_typer_app(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root_module = importlib.import_module("app.__main__")
    typer_app = Mock()
    monkeypatch.setattr(root_module, "app", typer_app)

    root_module.main()

    typer_app.assert_called_once_with()


def test_root_module_executes_its_script_entrypoint(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cli_module = importlib.import_module("app.cli.__main__")
    typer_app = Mock()
    monkeypatch.setattr(cli_module, "app", typer_app)

    runpy.run_module("app.__main__", run_name="__main__")

    typer_app.assert_called_once_with()


def test_cli_module_executes_its_script_entrypoint(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import typer

    invoke = Mock()
    monkeypatch.setattr(typer.Typer, "__call__", invoke)

    runpy.run_module("app.cli.__main__", run_name="__main__")

    invoke.assert_called_once_with()


@pytest.mark.parametrize(
    "module_name",
    [
        "app.management.weekly_cleanup",
        "app.services.email_change_cleanup",
        "app.services.mfa_challenge_cleanup",
        "app.services.password_reset_cleanup",
        "app.services.session_cleanup",
        "app.services.story_cleanup",
        "app.worker",
        "app.workers.notifications",
        "app.workers.outbox",
    ],
)
def test_asyncio_modules_execute_their_script_entrypoints(
    module_name: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    received: list[Coroutine[Any, Any, object]] = []

    def close_coroutine(coroutine: Coroutine[Any, Any, object]) -> None:
        received.append(coroutine)
        coroutine.close()

    monkeypatch.setattr(asyncio, "run", close_coroutine)

    runpy.run_module(module_name, run_name="__main__")

    assert len(received) == 1


def test_reset_mfa_executes_its_script_entrypoint(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    received: list[Coroutine[Any, Any, object]] = []

    def close_coroutine(coroutine: Coroutine[Any, Any, object]) -> None:
        received.append(coroutine)
        coroutine.close()

    monkeypatch.setattr(asyncio, "run", close_coroutine)
    monkeypatch.setattr(
        argparse.ArgumentParser,
        "parse_args",
        Mock(return_value=SimpleNamespace()),
    )

    runpy.run_module("app.management.reset_mfa", run_name="__main__")

    assert len(received) == 1


@pytest.mark.asyncio
async def test_base_cache_requires_concrete_data_operations() -> None:
    cache = BaseCache()

    with pytest.raises(NotImplementedError):
        await cache.get("key")
    with pytest.raises(NotImplementedError):
        await cache.set("key", {"value": 1})
    with pytest.raises(NotImplementedError):
        await cache.invalidate("key")
    assert await cache.close() is None


def test_worker_registers_cleanup_and_email_tasks() -> None:
    broker = worker.broker
    saved_tasks = dict(broker._tasks)
    saved_modules = {
        name: sys.modules.pop(name)
        for name in ("app.worker", "app.tasks", "app.tasks.cleanups", "app.tasks.email")
        if name in sys.modules
    }
    try:
        broker._tasks.clear()
        fresh_worker = importlib.import_module("app.worker")
        registered = set(fresh_worker.broker._tasks)
    finally:
        broker._tasks.clear()
        broker._tasks.update(saved_tasks)
        sys.modules.update(saved_modules)

    expected = {
        "app.tasks.cleanups.cleanup_email_change_tokens_task",
        "app.tasks.cleanups.cleanup_event_images_task",
        "app.tasks.cleanups.cleanup_mfa_challenges_task",
        "app.tasks.cleanups.cleanup_notifications_task",
        "app.tasks.cleanups.cleanup_password_reset_tokens_task",
        "app.tasks.cleanups.cleanup_privacy_artifacts_task",
        "app.tasks.cleanups.cleanup_sessions_task",
        "app.tasks.cleanups.cleanup_stories_task",
        "app.tasks.email.send_auth_email",
        "app.tasks.email.send_lockout_alert",
        "app.tasks.email.send_mfa_reset_notice",
    }
    assert expected <= registered
