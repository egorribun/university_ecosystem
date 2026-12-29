"""Coverage tests for app/tasks/ — NATS broker task functions and setup.

All external I/O (database sessions, service calls, broker NATS connections)
is patched so the tests run fully in-process with no infrastructure.

Coverage targets
----------------
app/tasks/cleanups.py  — 10 broker tasks + setup_periodic_cleanups
app/tasks/email.py     — 1 broker task (if present)
"""

from __future__ import annotations

from unittest.mock import AsyncMock, patch

import pytest

# ---------------------------------------------------------------------------
# app/tasks/cleanups.py
# ---------------------------------------------------------------------------


class TestCleanupTasks:
    """Drive each task's wrapped coroutine directly to reach every branch."""

    @pytest.mark.asyncio
    async def test_cleanup_notifications_enabled(self) -> None:
        """Task body executes cleanup_stale_notifications when retention > 0."""
        with (
            patch("app.tasks.cleanups.settings") as mock_settings,
            patch(
                "app.tasks.cleanups.cleanup_stale_notifications", new_callable=AsyncMock
            ) as mock_cleanup,
        ):
            mock_settings.notifications_retention_days = 30
            # Import the coroutine function from the task object.
            from app.tasks.cleanups import cleanup_notifications_task

            await cleanup_notifications_task()
            mock_cleanup.assert_awaited_once_with(retention_days=30)

    @pytest.mark.asyncio
    async def test_cleanup_notifications_disabled(self) -> None:
        """Task body is a no-op when retention_days == 0."""
        with (
            patch("app.tasks.cleanups.settings") as mock_settings,
            patch(
                "app.tasks.cleanups.cleanup_stale_notifications", new_callable=AsyncMock
            ) as mock_cleanup,
        ):
            mock_settings.notifications_retention_days = 0
            from app.tasks.cleanups import cleanup_notifications_task

            await cleanup_notifications_task()
            mock_cleanup.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_cleanup_sessions_task(self) -> None:
        with patch(
            "app.tasks.cleanups.cleanup_expired_sessions", new_callable=AsyncMock
        ) as mock_cleanup:
            from app.tasks.cleanups import cleanup_sessions_task

            await cleanup_sessions_task()
            mock_cleanup.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_cleanup_stories_task_enabled(self) -> None:
        with (
            patch("app.tasks.cleanups.settings") as mock_settings,
            patch(
                "app.tasks.cleanups.cleanup_expired_stories", new_callable=AsyncMock
            ) as mock_cleanup,
        ):
            mock_settings.stories_cleanup_enabled = True
            from app.tasks.cleanups import cleanup_stories_task

            await cleanup_stories_task()
            mock_cleanup.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_cleanup_stories_task_disabled(self) -> None:
        with (
            patch("app.tasks.cleanups.settings") as mock_settings,
            patch(
                "app.tasks.cleanups.cleanup_expired_stories", new_callable=AsyncMock
            ) as mock_cleanup,
        ):
            mock_settings.stories_cleanup_enabled = False
            from app.tasks.cleanups import cleanup_stories_task

            await cleanup_stories_task()
            mock_cleanup.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_cleanup_password_reset_tokens_task(self) -> None:
        with (
            patch("app.tasks.cleanups.settings") as mock_settings,
            patch(
                "app.tasks.cleanups.cleanup_stale_password_reset_tokens",
                new_callable=AsyncMock,
            ) as mock_cleanup,
        ):
            mock_settings.password_reset_cleanup_retention_minutes = 60
            from app.tasks.cleanups import cleanup_password_reset_tokens_task

            await cleanup_password_reset_tokens_task()
            mock_cleanup.assert_awaited_once_with(retention_minutes=60)

    @pytest.mark.asyncio
    async def test_cleanup_email_change_tokens_task(self) -> None:
        with (
            patch("app.tasks.cleanups.settings") as mock_settings,
            patch(
                "app.tasks.cleanups.cleanup_stale_email_change_tokens",
                new_callable=AsyncMock,
            ) as mock_cleanup,
        ):
            mock_settings.email_change_cleanup_retention_minutes = 60
            from app.tasks.cleanups import cleanup_email_change_tokens_task

            await cleanup_email_change_tokens_task()
            mock_cleanup.assert_awaited_once_with(retention_minutes=60)

    @pytest.mark.asyncio
    async def test_cleanup_mfa_challenges_task(self) -> None:
        with patch(
            "app.tasks.cleanups.cleanup_stale_mfa_challenges", new_callable=AsyncMock
        ) as mock_cleanup:
            from app.tasks.cleanups import cleanup_mfa_challenges_task

            await cleanup_mfa_challenges_task()
            mock_cleanup.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_cleanup_privacy_artifacts_task(self) -> None:
        with (
            patch("app.tasks.cleanups.settings") as mock_settings,
            patch(
                "app.tasks.cleanups.cleanup_privacy_artifacts", new_callable=AsyncMock
            ) as mock_cleanup,
        ):
            mock_settings.session_retention_days = 90
            mock_settings.mfa_retention_days = 30
            mock_settings.failed_login_retention_days = 14
            mock_settings.access_log_retention_days = 180
            from app.tasks.cleanups import cleanup_privacy_artifacts_task

            await cleanup_privacy_artifacts_task()
            mock_cleanup.assert_awaited_once()
