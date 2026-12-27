import argparse
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID, uuid4

import pytest
from sqlalchemy import Integer, String
from sqlalchemy.orm import Mapped, declarative_base, mapped_column
from typer.testing import CliRunner

from app.cli.__main__ import app as root_app
from app.management.normalize_static import _normalize_path, _rename_files
from app.management.normalize_static import main as normalize_static_main
from app.management.reset_mfa import (
    _async_main,
    _audit_cli,
    _build_arg_parser,
    _load_user,
    _reset_user_mfa,
)
from app.management.reset_mfa import main as reset_mfa_main
from app.management.stories_cleanup import main as stories_cleanup_main
from app.management.weekly_cleanup import main as weekly_cleanup_main
from app.management.weekly_cleanup import run_weekly_cleanup
from app.models import User
from app.scripts.backfill_uuids import main as backfill_uuids_main

# Declarative models for backfill testing to mimic transition phase.  The name
# intentionally does not start with ``Test`` so pytest never treats the SQLAlchemy
# base as a test container.
MockBase = declarative_base()


class MockUser(MockBase):
    __tablename__ = "mock_users"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    uuid_id: Mapped[str] = mapped_column(String, nullable=True)
    created_at = None


class MockActiveSession(MockBase):
    __tablename__ = "mock_active_sessions"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    uuid_id: Mapped[str] = mapped_column(String, nullable=True)
    user_id: Mapped[int] = mapped_column(Integer)
    shadow_user_id: Mapped[str] = mapped_column(String, nullable=True)
    created_at = None


@pytest.fixture
def mock_db_session():
    mock_session = AsyncMock()
    mock_session.add = MagicMock()
    mock_session.get_bind = MagicMock(
        return_value=SimpleNamespace(dialect=SimpleNamespace(name="sqlite"))
    )
    mock_session.__aenter__.return_value = mock_session
    mock_session.__aexit__.return_value = None
    return mock_session


# ===========================================================================
# root cli app (__main__.py) tests
# ===========================================================================


def test_root_app_help() -> None:
    runner = CliRunner()
    result = runner.invoke(root_app, ["--help"])
    assert result.exit_code == 0
    assert "University Ecosystem Unified CLI" in result.stdout


# ===========================================================================
# normalize_static.py tests
# ===========================================================================


def test_normalize_path_not_file() -> None:
    path = MagicMock(spec=Path)
    path.is_file.return_value = False
    assert _normalize_path(path) is None


def test_normalize_path_no_normalization_needed() -> None:
    path = MagicMock(spec=Path)
    path.is_file.return_value = True
    path.stem = "safe-prefix_remainder"
    path.suffix = ".png"
    path.name = "safe-prefix_remainder.png"
    assert _normalize_path(path) is None


def test_normalize_path_needs_normalization() -> None:
    path = MagicMock(spec=Path)
    path.is_file.return_value = True
    path.stem = "Unsafe Prefix_remainder"
    path.suffix = ".png"
    path.name = "Unsafe Prefix_remainder.png"
    path.parent.name = "avatars"

    target_mock = MagicMock(spec=Path)
    target_mock.name = "unsafe-prefix_remainder.png"
    path.with_name.return_value = target_mock
    target_mock.exists.return_value = False

    result = _normalize_path(path)
    assert result is not None
    assert result[0] == target_mock
    assert result[1] == "/static/avatars/unsafe-prefix_remainder.png"


def test_rename_files_real_fs(tmp_path) -> None:
    avatars_dir = tmp_path / "avatars"
    avatars_dir.mkdir(parents=True)

    # Create a file that needs normalization
    old_file = avatars_dir / "Unsafe Name_123.png"
    old_file.write_text("dummy")

    # Create a file that already exists to trigger collision counter path
    collision_target = avatars_dir / "unsafe-name_123.png"
    collision_target.write_text("exists")

    avatar_mapping, _ = _rename_files(tmp_path)

    # It should normalize to "unsafe-name_123-1.png" because of collision!
    expected_new_file = avatars_dir / "unsafe-name_123-1.png"
    assert expected_new_file.exists()
    assert "/static/avatars/Unsafe Name_123.png" in avatar_mapping
    assert (
        avatar_mapping["/static/avatars/Unsafe Name_123.png"]
        == "/static/avatars/unsafe-name_123-1.png"
    )


@pytest.mark.asyncio
async def test_normalize_static_main(mock_db_session, tmp_path: Path) -> None:
    avatars_dir = tmp_path / "avatars"
    avatars_dir.mkdir()
    old_file = avatars_dir / "Unsafe Name_123.png"
    old_file.write_bytes(b"content")

    # Override session.begin to be a MagicMock so it behaves as a synchronous context manager
    mock_db_session.begin = MagicMock()
    mock_begin = MagicMock()
    mock_begin.__aenter__ = AsyncMock()
    mock_begin.__aexit__ = AsyncMock()
    mock_db_session.begin.return_value = mock_begin

    with (
        patch("app.management.normalize_static.settings") as mock_settings,
        patch(
            "app.management.normalize_static.async_session",
            return_value=mock_db_session,
        ),
    ):
        mock_settings.static_dir_path = tmp_path

        await normalize_static_main()
        mock_db_session.execute.assert_called_once()
        mock_db_session.flush.assert_awaited_once()
        assert (avatars_dir / "unsafe-name_123.png").exists()
        assert not old_file.exists()


# ===========================================================================
# reset_mfa.py tests
# ===========================================================================


def test_build_arg_parser() -> None:
    parser = _build_arg_parser()
    assert isinstance(parser, argparse.ArgumentParser)


def test_mfa_reset_parser_preserves_uuid_and_notification_choice() -> None:
    user_id = UUID(int=1)
    args = _build_arg_parser().parse_args(["--user-id", str(user_id), "--no-notify"])

    assert args.user_id == user_id
    assert isinstance(args.user_id, UUID)
    assert args.email is None
    assert args.no_notify is True
    assert "UUID" in _build_arg_parser().format_help()


@pytest.mark.parametrize("raw", ["1", "not-a-uuid", ""])
def test_mfa_reset_parser_rejects_non_uuid_ids(raw: str) -> None:
    with pytest.raises(SystemExit) as exc_info:
        _build_arg_parser().parse_args(["--user-id", raw])

    assert exc_info.value.code == 2


def test_mfa_reset_parser_keeps_email_and_mutual_exclusion() -> None:
    parser = _build_arg_parser()
    args = parser.parse_args(["--email", "user@example.com"])
    assert args.email == "user@example.com"
    assert args.user_id is None
    assert args.no_notify is False

    with pytest.raises(SystemExit) as exc_info:
        parser.parse_args(
            ["--email", "user@example.com", "--user-id", str(UUID(int=1))]
        )

    assert exc_info.value.code == 2


@pytest.mark.asyncio
async def test_load_user_by_id(mock_db_session) -> None:
    user = MagicMock()
    mock_db_session.get.return_value = user
    user_id = UUID(int=1)
    res = await _load_user(mock_db_session, user_id=user_id, email=None)
    assert res == user
    mock_db_session.get.assert_awaited_once_with(User, user_id)


@pytest.mark.asyncio
async def test_load_user_by_email(mock_db_session) -> None:
    user = MagicMock()
    mock_result = MagicMock()
    mock_result.scalar_one_or_none.return_value = user
    mock_db_session.execute.return_value = mock_result

    res = await _load_user(mock_db_session, user_id=None, email="TEST@example.com")
    assert res == user


@pytest.mark.asyncio
async def test_load_user_both_none(mock_db_session) -> None:
    res = await _load_user(mock_db_session, user_id=None, email=None)
    assert res is None


def test_audit_cli() -> None:
    with patch("app.management.reset_mfa.audit_logger") as mock_logger:
        _audit_cli("test_event", user_id=1, reason="test", extra={"foo": "bar"})
        mock_logger.info.assert_called_once()


@pytest.mark.asyncio
async def test_reset_user_mfa_not_found(mock_db_session) -> None:
    with patch("app.management.reset_mfa.async_session", return_value=mock_db_session):
        mock_db_session.get.return_value = None
        with pytest.raises(ValueError, match="User not found"):
            await _reset_user_mfa(user_id=999, email=None, notify=True)


@pytest.mark.asyncio
async def test_reset_user_mfa_success(mock_db_session) -> None:
    user = MagicMock()
    target_user = user
    user.id = 1
    user.tenant_id = uuid4()
    stats = MagicMock()
    stats.changed = True
    stats.totp_deleted = 1
    stats.challenges_revoked = 1
    stats.session_revocations = [MagicMock()]
    events: list[str] = []

    async def reset(*_args, **_kwargs):
        events.append("reset")
        return stats

    async def notify(*_args, **_kwargs):
        events.append("notification")
        return 1

    async def commit():
        events.append("commit")

    async def publish(_pending):
        events.append("publish")

    mock_db_session.commit.side_effect = commit

    with (
        patch("app.management.reset_mfa.async_session", return_value=mock_db_session),
        patch(
            "app.management.reset_mfa.mfa.reset_user_mfa",
            new=AsyncMock(side_effect=reset),
        ),
        patch(
            "app.management.reset_mfa.create_notifications_for_users",
            new=AsyncMock(side_effect=notify),
        ) as mock_notify,
        patch(
            "app.management.reset_mfa.resolve_locale",
            side_effect=lambda *, user: "ru" if user is target_user else "en",
        ) as resolve_locale_mock,
        patch(
            "app.management.reset_mfa.translate",
            side_effect=lambda key, *, locale: f"{key}:{locale}",
        ) as translate_mock,
        patch(
            "app.management.reset_mfa.mfa.publish_mfa_session_revocations",
            new=AsyncMock(side_effect=publish),
        ),
        patch("app.management.reset_mfa._audit_cli") as mock_audit,
    ):
        mock_db_session.get.return_value = user

        res_user, res_stats = await _reset_user_mfa(user_id=1, email=None, notify=True)
        assert res_user == user
        assert res_stats == stats
        mock_notify.assert_called_once()
        # The notification is part of the same transaction as the MFA reset;
        # keep both its session binding and security topic explicit so a
        # mutation cannot silently publish through an unrelated session/type.
        assert mock_notify.call_args.args[0] is mock_db_session
        assert mock_notify.call_args.kwargs["type"] == "security"
        assert (
            mock_notify.call_args.kwargs["title"] == "notifications.mfa.reset.title:ru"
        )
        assert mock_notify.call_args.kwargs["body"] == "notifications.mfa.reset.body:ru"
        assert mock_notify.call_args.kwargs["title_translations"] == {
            "en": "notifications.mfa.reset.title:en",
            "ru": "notifications.mfa.reset.title:ru",
        }
        assert mock_notify.call_args.kwargs["body_translations"] == {
            "en": "notifications.mfa.reset.body:en",
            "ru": "notifications.mfa.reset.body:ru",
        }
        resolve_locale_mock.assert_called_once_with(user=target_user)
        assert [
            (call.args[0], call.kwargs["locale"])
            for call in translate_mock.call_args_list
        ] == [
            ("notifications.mfa.reset.title", "en"),
            ("notifications.mfa.reset.title", "ru"),
            ("notifications.mfa.reset.body", "en"),
            ("notifications.mfa.reset.body", "ru"),
        ]
        mock_audit.assert_called_once()
        assert events == ["reset", "notification", "publish", "commit"]


@pytest.mark.asyncio
async def test_reset_user_mfa_commit_failure_rolls_back_retaining_redis_revocation(
    mock_db_session,
) -> None:
    user = MagicMock(id=1, tenant_id=uuid4())
    stats = MagicMock(changed=True, session_revocations=[MagicMock()])
    mock_db_session.get.return_value = user
    mock_db_session.commit.side_effect = RuntimeError("commit failed")

    with (
        patch("app.management.reset_mfa.async_session", return_value=mock_db_session),
        patch(
            "app.management.reset_mfa.mfa.reset_user_mfa",
            new=AsyncMock(return_value=stats),
        ),
        patch(
            "app.management.reset_mfa.create_notifications_for_users",
            new=AsyncMock(return_value=1),
        ) as notify,
        patch(
            "app.management.reset_mfa.mfa.publish_mfa_session_revocations",
            new=AsyncMock(),
        ) as publish,
        pytest.raises(RuntimeError, match="commit failed"),
    ):
        await _reset_user_mfa(user_id=1, email=None, notify=True)

    notify.assert_awaited_once()
    mock_db_session.rollback.assert_awaited_once()
    publish.assert_awaited_once()


@pytest.mark.asyncio
async def test_async_main_reset_mfa() -> None:
    user = MagicMock()
    user.id = 1
    user.tenant_id = uuid4()
    stats = MagicMock()
    stats.totp_deleted = 0
    stats.challenges_revoked = 0
    stats.fields_cleared = []

    args = argparse.Namespace(user_id=1, email=None, no_notify=True)

    with patch(
        "app.management.reset_mfa._reset_user_mfa", return_value=(user, stats)
    ) as mock_reset:
        await _async_main(args)
        mock_reset.assert_called_once_with(user_id=1, email=None, notify=False)


def test_reset_mfa_main() -> None:
    args = argparse.Namespace(user_id=1, email=None, no_notify=True)
    with (
        patch("app.management.reset_mfa._build_arg_parser") as mock_parser,
        patch("app.management.reset_mfa._async_main") as mock_async_main,
    ):
        mock_parser.return_value.parse_args.return_value = args
        reset_mfa_main()
        mock_async_main.assert_awaited_once_with(args)


# ===========================================================================
# stories_cleanup.py tests
# ===========================================================================


def test_stories_cleanup_main() -> None:
    with patch(
        "app.management.stories_cleanup.cleanup_expired_stories", new_callable=AsyncMock
    ) as mock_cleanup:
        mock_cleanup.return_value = 5
        stories_cleanup_main()
        mock_cleanup.assert_called_once()


# ===========================================================================
# weekly_cleanup.py tests
# ===========================================================================


@pytest.mark.asyncio
async def test_run_weekly_cleanup(mock_db_session) -> None:
    mock_engine = MagicMock()
    mock_engine.connect.side_effect = AssertionError(
        "weekly cleanup must not open an engine connection for REINDEX"
    )

    with (
        patch(
            "app.management.weekly_cleanup.async_session", return_value=mock_db_session
        ),
        patch("app.management.weekly_cleanup.engine", mock_engine, create=True),
    ):
        execution_sql: list[str] = []
        orphaned_calls = 0
        stale_calls = 0

        async def mock_execute(stmt):
            nonlocal orphaned_calls, stale_calls
            statement_sql = str(stmt).lower()
            execution_sql.append(statement_sql)
            mock_res = MagicMock()
            mock_res.scalars.return_value.fetchmany.return_value = []

            if "last_seen_at" in statement_sql:
                stale_calls += 1
                if stale_calls == 1:
                    mock_res.scalars.return_value.fetchmany.return_value = [2]
            elif "user_id not in" in statement_sql:
                orphaned_calls += 1
                if orphaned_calls == 1:
                    mock_res.scalars.return_value.fetchmany.return_value = [1]
            else:
                pytest.fail(f"unexpected weekly cleanup statement: {statement_sql}")
            return mock_res

        mock_db_session.execute = AsyncMock(side_effect=mock_execute)

        stats = await run_weekly_cleanup()
        assert stats["subscriptions_removed"] == 2
        assert stats["subscriptions_orphaned"] == 1
        assert stats["subscriptions_stale"] == 1

        assert len(execution_sql) == 4
        assert all(
            sql.startswith("delete from push_subscriptions") for sql in execution_sql
        )
        assert all("reindex" not in sql for sql in execution_sql)
        assert all("user_id not in" in sql for sql in execution_sql[:2])
        assert all("last_seen_at" in sql for sql in execution_sql[2:])
        mock_db_session.commit.assert_awaited()
        assert mock_db_session.commit.await_count == 2
        mock_engine.connect.assert_not_called()


def test_weekly_cleanup_main() -> None:
    with patch(
        "app.management.weekly_cleanup.run_weekly_cleanup", new_callable=AsyncMock
    ) as mock_run:
        mock_run.return_value = {"subscriptions_removed": 0}
        weekly_cleanup_main()
        mock_run.assert_called_once()


# ===========================================================================
# backfill_uuids.py tests
# ===========================================================================


@pytest.mark.asyncio
async def test_backfill_uuids_main(mock_db_session) -> None:
    with (
        patch("app.scripts.backfill_uuids.async_session", return_value=mock_db_session),
        patch("app.scripts.backfill_uuids.User", MockUser),
        patch("app.scripts.backfill_uuids.ActiveSession", MockActiveSession),
        patch("app.scripts.backfill_uuids.TABLES_OWN_ID", [(MockUser, "created_at")]),
        patch(
            "app.scripts.backfill_uuids.TABLES_USER_FK",
            [(MockActiveSession, "user_id", "shadow_user_id")],
        ),
    ):
        rec_own = MagicMock()
        rec_own.uuid_id = None
        rec_own.created_at = None

        mock_res_own_1 = MagicMock()
        mock_res_own_1.scalars.return_value.all.return_value = [rec_own]
        mock_res_own_2 = MagicMock()
        mock_res_own_2.scalars.return_value.all.return_value = []

        # Stream mapping
        row = MagicMock()
        row.id = 1
        row.uuid_id = "some-uuid"

        async def mock_stream_result():
            yield row

        mock_db_session.stream.return_value = mock_stream_result()

        # FK loop
        rec_fk = MagicMock()
        rec_fk.user_id = 1
        rec_fk.shadow_user_id = None

        mock_res_fk_1 = MagicMock()
        mock_res_fk_1.scalars.return_value.all.return_value = [rec_fk]
        mock_res_fk_2 = MagicMock()
        mock_res_fk_2.scalars.return_value.all.return_value = []

        mock_db_session.execute.side_effect = [
            mock_res_own_1,
            mock_res_own_2,
            mock_res_fk_1,
            mock_res_fk_2,
        ]

        await backfill_uuids_main()

        assert rec_own.uuid_id is not None
        assert rec_fk.shadow_user_id == "some-uuid"
        mock_db_session.commit.assert_called()


def test_mfa_audit_without_extra_retains_required_payload(monkeypatch) -> None:
    import json

    from app.management import reset_mfa

    messages = []
    monkeypatch.setattr(reset_mfa.audit_logger, "info", messages.append)
    reset_mfa._audit_cli("reset", user_id=UUID(int=1), reason="admin_reset")
    assert len(messages) == 1
    assert json.loads(messages[0]) == {
        "event": "reset",
        "user_id": str(UUID(int=1)),
        "reason": "admin_reset",
        "source": "management",
    }


def test_mfa_main_reports_reset_error_through_real_parser(monkeypatch, capsys) -> None:
    import sys

    from app.management import reset_mfa

    async def unavailable_target(_args):
        raise ValueError("User not found")

    monkeypatch.setattr(sys, "argv", ["reset_mfa", "--user-id", str(UUID(int=1))])
    monkeypatch.setattr(reset_mfa, "_async_main", unavailable_target)
    with pytest.raises(SystemExit) as stopped:
        reset_mfa.main()
    assert stopped.value.code == 2
    captured = capsys.readouterr()
    assert "error: User not found" in captured.err
    assert "usage:" in captured.err
    assert "MFA reset completed" not in captured.out


def test_mfa_module_entrypoint_help_exits_without_database(monkeypatch, capsys) -> None:
    import runpy
    import sys

    from app.management import reset_mfa

    monkeypatch.setattr(sys, "argv", ["reset_mfa", "--help"])
    with pytest.raises(SystemExit) as stopped:
        runpy.run_path(reset_mfa.__file__, run_name="__main__")
    assert stopped.value.code == 0
    captured = capsys.readouterr()
    assert "Reset all MFA methods for a specific user" in captured.out
    assert "--user-id" in captured.out
    assert "--no-notify" in captured.out
    assert captured.err == ""
