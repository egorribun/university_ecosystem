"""The operator command shows unreferenced event images and deletes on request."""

from __future__ import annotations

import argparse
import asyncio
import re
import runpy
import sys
import uuid
from collections.abc import Callable, Coroutine
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.management import reclaim_event_images as command
from app.models import Event, News, Story
from app.models.logs import DataAccessLog
from app.services.event_image_cleanup import EVENT_IMAGE_PREFIX
from app.services.storage import StoredObject
from tests.helpers.log_events import captured_log_events

NOW = datetime(2030, 1, 10, 12, 0, tzinfo=UTC)
OLD = NOW - timedelta(hours=30)
OLDEST = NOW - timedelta(days=9)


def _key() -> str:
    return f"{EVENT_IMAGE_PREFIX}event_{uuid.uuid4()}_{uuid.uuid4().hex}.jpg"


def _event(image_url: str | None) -> Event:
    return Event(
        title="Open day",
        starts_at=NOW + timedelta(days=3),
        ends_at=NOW + timedelta(days=3, hours=1),
        image_url=image_url,
    )


def _event_with(**fields: str) -> Event:
    event = _event(None)
    for name, value in fields.items():
        setattr(event, name, value)
    return event


class _Storage:
    def __init__(self, *objects: StoredObject) -> None:
        self.objects = {item.key: item for item in objects}
        self.deleted: list[str] = []
        self.stuck: set[str] = set()
        # Set to the number of deletions after which the store stops answering.
        self.answers_for: int | None = None

    async def list_objects(
        self, prefix: str, *, limit: int, start_after: str | None = None
    ) -> list[StoredObject]:
        if limit <= 0:
            return []
        items = list(self.objects.values())
        if start_after is not None:
            items = [obj for obj in items if obj.key > start_after]
        return items[:limit]

    async def delete_file(self, file_url: str) -> None:
        self.deleted.append(file_url)
        if file_url not in self.stuck and not self._silent():
            del self.objects[file_url]

    def _silent(self) -> bool:
        return self.answers_for is not None and len(self.deleted) > self.answers_for

    async def exists(self, file_url: str) -> bool:
        if self._silent():
            raise TimeoutError("storage.internal.invalid did not answer")
        return file_url in self.objects


class _Scene:
    """Two orphans, one referenced object and one upload inside the grace period."""

    def __init__(self) -> None:
        self.first, self.second, self.used, self.recent = (
            _key(),
            _key(),
            _key(),
            _key(),
        )
        self.storage = _Storage(
            StoredObject(self.first, OLDEST, 100),
            StoredObject(self.second, OLD, 20),
            StoredObject(self.used, OLDEST, 7),
            StoredObject(self.recent, NOW - timedelta(hours=1), 3),
        )


async def _scene(db_session: AsyncSession) -> _Scene:
    scene = _Scene()
    db_session.add(_event(f"/api/v1/img/{scene.used}"))
    await db_session.commit()
    return scene


def _args(*argv: str) -> argparse.Namespace:
    return command._build_parser().parse_args(list(argv))


async def _code(db_session: AsyncSession, storage: _Storage, capsys) -> str:
    """The code a dry run prints for the list it shows."""
    assert await command.run(_args(), db_session, storage, now=NOW) == 0
    found = re.search(r"--delete --confirm (\S+)", capsys.readouterr().out)
    assert found is not None
    return found[1]


async def _delete(db_session: AsyncSession, storage: _Storage, capsys) -> int:
    code = await _code(db_session, storage, capsys)
    return await command.run(
        _args("--delete", "--confirm", code), db_session, storage, now=NOW
    )


async def _audit(db_session: AsyncSession) -> list[tuple[str, dict[str, object]]]:
    rows = await db_session.execute(
        select(DataAccessLog)
        .where(DataAccessLog.resource_type == "event_image_storage")
        .order_by(DataAccessLog.created_at, DataAccessLog.id)
    )
    return [(row.action, row.context) for row in rows.scalars()]


def _terminal(monkeypatch: pytest.MonkeyPatch, *, answer: str | None) -> list[str]:
    prompts: list[str] = []
    monkeypatch.setattr(command.sys.stdin, "isatty", lambda: answer is not None)

    def _input(prompt: str) -> str:
        prompts.append(prompt)
        assert answer is not None
        return answer

    monkeypatch.setattr("builtins.input", _input)
    return prompts


@pytest.mark.asyncio
async def test_default_run_only_reports(
    db_session: AsyncSession, capsys: pytest.CaptureFixture[str]
) -> None:
    scene = await _scene(db_session)

    assert await command.run(_args(), db_session, scene.storage, now=NOW) == 0

    output = capsys.readouterr().out
    assert "older than 24 h: 2 object(s), 120 bytes." in output
    assert f"Oldest upload: {OLDEST.isoformat(timespec='seconds')}" in output
    assert "Dry run: nothing was deleted." in output
    assert scene.first not in output
    assert scene.storage.deleted == []
    assert await _audit(db_session) == []


@pytest.mark.asyncio
async def test_listing_names_the_objects_oldest_first(
    db_session: AsyncSession, capsys: pytest.CaptureFixture[str]
) -> None:
    scene = await _scene(db_session)

    await command.run(_args("--list"), db_session, scene.storage, now=NOW)

    lines = [
        line.strip()
        for line in capsys.readouterr().out.splitlines()
        if line.startswith("  ")
    ]
    assert lines == [f"{scene.first}  100 bytes", f"{scene.second}  20 bytes"]


@pytest.mark.asyncio
async def test_grace_period_is_the_operators_to_widen(
    db_session: AsyncSession, capsys: pytest.CaptureFixture[str]
) -> None:
    scene = await _scene(db_session)

    await command.run(_args("--grace-hours", "48"), db_session, scene.storage, now=NOW)

    assert "older than 48 h: 1 object(s), 100 bytes." in capsys.readouterr().out


@pytest.mark.asyncio
async def test_confirmed_deletion_removes_only_orphans_and_is_audited(
    db_session: AsyncSession, capsys: pytest.CaptureFixture[str]
) -> None:
    scene = await _scene(db_session)

    with captured_log_events(command) as events:
        code = await _delete(db_session, scene.storage, capsys)

    assert code == 0
    assert scene.storage.deleted == [scene.first, scene.second]
    assert set(scene.storage.objects) == {scene.used, scene.recent}
    assert "Deleted 2 object(s); kept 0" in capsys.readouterr().out
    assert await _audit(db_session) == [
        (
            "reclaim_started",
            {"objects": 2, "bytes": 120, "keys": [scene.first, scene.second]},
        ),
        (
            "reclaim_finished",
            {
                "deleted": 2,
                "kept_now_referenced": 0,
                "failed": 0,
                "not_attempted": 0,
                "deleted_keys": [scene.first, scene.second],
                "failed_keys": [],
            },
        ),
    ]
    assert [(e["event"], e.get("key")) for e in events] == [
        ("event_image_reclaimed", scene.first),
        ("event_image_reclaimed", scene.second),
        ("event_image_reclaim_finished", None),
    ]


@pytest.mark.asyncio
async def test_typed_number_confirms_on_a_terminal(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    scene = await _scene(db_session)
    prompts = _terminal(monkeypatch, answer=" 2 ")

    code = await command.run(_args("--delete"), db_session, scene.storage, now=NOW)

    assert code == 0
    assert prompts == ["Type 2 to delete these objects: "]
    assert scene.storage.deleted == [scene.first, scene.second]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("argv", "answer", "message"),
    (
        (("--delete",), "yes", "Confirmation does not match the 2 object(s)"),
        (("--delete",), "3", "Confirmation does not match the 2 object(s)"),
        (("--delete",), None, "No terminal: run without --delete first"),
        (("--delete", "--confirm", "2"), None, "not the list that code was made"),
    ),
    ids=("word", "wrong-number", "no-terminal", "the-count-is-no-code"),
)
async def test_deletion_without_the_right_number_changes_nothing(
    argv: tuple[str, ...],
    answer: str | None,
    message: str,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    scene = await _scene(db_session)
    _terminal(monkeypatch, answer=answer)

    code = await command.run(_args(*argv), db_session, scene.storage, now=NOW)

    assert code == 1
    assert message in capsys.readouterr().err
    assert scene.storage.deleted == []
    assert await _audit(db_session) == []


@pytest.mark.asyncio
async def test_nothing_to_delete_needs_no_confirmation(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    db_session.add(_event(None))
    await db_session.commit()
    prompts = _terminal(monkeypatch, answer="0")

    code = await command.run(_args("--delete"), db_session, _Storage(), now=NOW)

    assert code == 0
    assert prompts == []
    assert await _audit(db_session) == []


@pytest.mark.asyncio
async def test_a_login_that_cannot_see_every_event_is_refused_before_listing(
    db_session: AsyncSession, capsys: pytest.CaptureFixture[str]
) -> None:
    scene = _Scene()

    code = await command.run(
        _args("--delete", "--confirm", "3"), db_session, scene.storage, now=NOW
    )

    assert code == 2
    assert "Refused: not a single event is visible." in capsys.readouterr().err
    assert scene.storage.deleted == []


@pytest.mark.asyncio
async def test_an_object_referenced_after_the_report_is_kept(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    scene = await _scene(db_session)
    code = await _code(db_session, scene.storage, capsys)
    delete_file = scene.storage.delete_file

    async def _attach_then_delete(file_url: str) -> None:
        # An event takes the second image while the first one is being removed.
        db_session.add(_event(f"/api/v1/img/{scene.second.upper()}"))
        await db_session.commit()
        await delete_file(file_url)

    monkeypatch.setattr(scene.storage, "delete_file", _attach_then_delete)

    finished = await command.run(
        _args("--delete", "--confirm", code), db_session, scene.storage, now=NOW
    )

    assert finished == 0
    assert scene.storage.deleted == [scene.first]
    assert scene.second in scene.storage.objects
    assert "Deleted 1 object(s); kept 1" in capsys.readouterr().out


@pytest.mark.asyncio
async def test_a_deletion_the_store_swallowed_is_reported_as_failed(
    db_session: AsyncSession, capsys: pytest.CaptureFixture[str]
) -> None:
    scene = await _scene(db_session)
    scene.storage.stuck.add(scene.first)

    with captured_log_events(command) as events:
        code = await _delete(db_session, scene.storage, capsys)

    assert code == 1
    assert "1 could not be deleted." in capsys.readouterr().out
    finished = (await _audit(db_session))[-1][1]
    assert finished["deleted_keys"] == [scene.second]
    assert finished["failed_keys"] == [scene.first]
    assert (finished["deleted"], finished["failed"]) == (1, 1)
    assert [e["key"] for e in events if e["event"] == "event_image_reclaimed"] == [
        scene.second
    ]


def _many(count: int) -> _Storage:
    return _Storage(*(StoredObject(_key(), OLD, 1) for _ in range(count)))


@pytest.mark.asyncio
async def test_a_store_that_stops_answering_ends_the_run(
    db_session: AsyncSession, capsys: pytest.CaptureFixture[str]
) -> None:
    db_session.add(_event(None))
    await db_session.commit()
    storage = _many(5)
    first, second = list(storage.objects)[:2]
    code = await _code(db_session, storage, capsys)
    storage.answers_for = 1

    with captured_log_events(command) as events:
        finished = await command.run(
            _args("--delete", "--confirm", code), db_session, storage, now=NOW
        )

    assert finished == 1
    assert storage.deleted == [first, second]
    errors = capsys.readouterr().err
    assert "Stopped early (TimeoutError): 3 object(s) were not attempted." in errors
    assert "storage.internal.invalid" not in errors
    assert (await _audit(db_session))[-1][1] == {
        "deleted": 1,
        "kept_now_referenced": 0,
        "failed": 1,
        "not_attempted": 3,
        "deleted_keys": [first],
        "failed_keys": [second],
    }
    assert [e["key"] for e in events if e["event"] == "event_image_reclaimed"] == [
        first
    ]


@pytest.mark.asyncio
async def test_three_deletions_in_a_row_without_effect_end_the_run(
    db_session: AsyncSession, capsys: pytest.CaptureFixture[str]
) -> None:
    db_session.add(_event(None))
    await db_session.commit()
    storage = _many(8)
    keys = list(storage.objects)
    # Failures with a success between them never end a run: the count starts over.
    storage.stuck.update([keys[0], keys[1], *keys[3:6]])

    assert await _delete(db_session, storage, capsys) == 1

    assert storage.deleted == keys[:6]
    finished = (await _audit(db_session))[-1][1]
    assert finished["deleted_keys"] == [keys[2]]
    assert finished["failed_keys"] == [keys[0], keys[1], *keys[3:6]]
    assert finished["not_attempted"] == 2
    assert "Stopped early (repeated_failure): 2" in capsys.readouterr().err


@pytest.mark.asyncio
async def test_the_code_stands_for_the_exact_list_the_dry_run_showed(
    db_session: AsyncSession, capsys: pytest.CaptureFixture[str]
) -> None:
    db_session.add(_event(None))
    await db_session.commit()
    kept, replaced, aged = (
        f"tmp/event_images/event_{digit * 8}-0000-0000-0000-000000000000_{digit * 32}.png"
        for digit in "19f"
    )
    storage = _Storage(StoredObject(kept, OLD, 1), StoredObject(replaced, OLD, 1))
    shown = await _code(db_session, storage, capsys)
    assert await _code(db_session, storage, capsys) == shown
    # As many objects as before and the same first one: only the second is new.
    db_session.add(_event(f"/api/v1/img/{replaced}"))
    await db_session.commit()
    storage.objects[aged] = StoredObject(aged, OLD, 1)

    code = await command.run(
        _args("--delete", "--confirm", shown), db_session, storage, now=NOW
    )

    assert code == 1
    assert "not the list that code was made" in capsys.readouterr().err
    assert storage.deleted == []
    assert await _audit(db_session) == []
    assert await _code(db_session, storage, capsys) != shown


@pytest.mark.asyncio
async def test_a_failing_reference_check_stops_and_records_what_happened(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    scene = await _scene(db_session)
    asked: list[str] = []

    async def _fails_the_second_time(db: AsyncSession, key: str) -> bool:
        asked.append(key)
        if len(asked) > 1:
            raise ConnectionError("database gone")
        return False

    code = await _code(db_session, scene.storage, capsys)
    monkeypatch.setattr(command, "is_referenced", _fails_the_second_time)

    with pytest.raises(ConnectionError):
        await command.run(
            _args("--delete", "--confirm", code), db_session, scene.storage, now=NOW
        )

    assert scene.storage.deleted == [scene.first]
    action, finished = (await _audit(db_session))[-1]
    assert action == "reclaim_finished"
    assert finished["deleted_keys"] == [scene.first]
    assert (finished["deleted"], finished["not_attempted"]) == (1, 1)


@pytest.mark.asyncio
async def test_the_command_reads_through_its_own_connection(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    key = _key()
    db_session.add(_event(None))
    await db_session.commit()
    storage = _Storage(StoredObject(key, datetime.now(UTC) - timedelta(days=3), 5))
    monkeypatch.setattr(command, "_get_storage_backend", lambda: storage)

    assert await command._run_cli(_args("--list")) == 0

    assert f"{key}  5 bytes" in capsys.readouterr().out


@pytest.mark.asyncio
async def test_a_failing_query_deletes_nothing_and_shows_no_driver_text(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    async def _fails(db: AsyncSession) -> str | None:
        raise OSError("connect to db.internal.invalid refused")

    storage = _Storage(StoredObject(_key(), OLD, 1))
    monkeypatch.setattr(command, "why_references_cannot_be_trusted", _fails)
    monkeypatch.setattr(command, "_get_storage_backend", lambda: storage)

    with captured_log_events(command) as events:
        code = await command._run_cli(_args("--delete", "--confirm", "1"))

    errors = capsys.readouterr().err
    assert code == 1
    assert "Stopped by OSError; no further object was deleted." in errors
    assert "db.internal.invalid" not in errors
    assert [(e["event"], e["error_type"]) for e in events] == [
        ("event_image_reclaim_failed", "OSError")
    ]
    assert storage.deleted == []


@pytest.mark.parametrize("hours", ("0", "-1"))
def test_a_grace_period_below_one_hour_is_refused(
    hours: str, capsys: pytest.CaptureFixture[str]
) -> None:
    with pytest.raises(SystemExit) as stopped:
        command.main(["--grace-hours", hours])

    assert stopped.value.code == 2
    assert "--grace-hours must be at least 1" in capsys.readouterr().err


def test_main_returns_the_exit_code_of_the_run(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen: list[argparse.Namespace] = []

    async def _run_cli(args: argparse.Namespace) -> int:
        seen.append(args)
        return 2

    monkeypatch.setattr(command, "_run_cli", _run_cli)
    monkeypatch.setattr(command, "configure_logging", lambda: None)

    assert command.main(["--delete"]) == 2
    assert [(args.delete, args.confirm, args.grace_hours) for args in seen] == [
        (True, None, 24)
    ]


@pytest.mark.parametrize("status", (0, 1, 2))
def test_the_started_module_ends_with_the_status_of_the_run(
    status: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    started: list[str] = []

    def _run(coroutine: Coroutine[object, object, int]) -> int:
        started.append(coroutine.__qualname__)
        coroutine.close()
        return status

    monkeypatch.setattr(asyncio, "run", _run)
    monkeypatch.setattr("app.core.logging.configure_logging", lambda: None)
    monkeypatch.setattr(sys, "argv", ["reclaim_event_images"])

    with pytest.raises(SystemExit) as stopped:
        runpy.run_path(command.__file__, run_name="__main__")

    assert stopped.value.code == status
    assert started == ["_run_cli"]


def _story(**fields: str) -> Story:
    values = {"title": "Week", "short_text": "Plan", **fields}
    return Story(expires_at=NOW + timedelta(days=1), **values)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "holder",
    (
        lambda key: News(title="News", content=f'<img src="/static/{key}">'),
        lambda key: News(title="News", content="Text", content_en=f"![a](/{key})"),
        lambda key: News(title="News", content="Text", image_url=f"/static/{key}"),
        lambda key: _event_with(description=f"Poster: https://cdn.invalid/{key}"),
        lambda key: _event_with(about_en=f"<a href='/api/v1/img/{key}'>map</a>"),
        lambda key: _story(short_text=f"See /static/{key}"),
        lambda key: _story(cover_url=f"/static/{key.upper()}"),
        lambda key: _story(cta_url=f"https://cdn.invalid/{key}?w=200"),
    ),
    ids=(
        "news-text",
        "news-text-en",
        "news-cover",
        "event-description",
        "event-about-en",
        "story-text",
        "story-cover",
        "story-link",
    ),
)
async def test_an_address_anywhere_in_published_content_keeps_the_image(
    holder: Callable[[str], News | Event | Story],
    db_session: AsyncSession,
    capsys: pytest.CaptureFixture[str],
) -> None:
    key = _key()
    db_session.add_all([_event(None), holder(key)])
    await db_session.commit()
    storage = _Storage(StoredObject(key, OLD, 9))

    await command.run(_args(), db_session, storage, now=NOW)

    assert "24 h: 0 object(s), 0 bytes." in capsys.readouterr().out
    assert await command.is_referenced(db_session, key)
