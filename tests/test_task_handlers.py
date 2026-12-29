"""Behavioral tests for cleanup and email task handlers.

Calls each decorated task's inner logic directly, bypassing NATS dispatch.
"""

from __future__ import annotations

from unittest.mock import AsyncMock, patch

import pytest

# ---------------------------------------------------------------------------
# app/tasks/cleanups.py
# ---------------------------------------------------------------------------


class TestCleanupNotificationsTask:
    @pytest.mark.asyncio
    async def test_runs_when_retention_days_positive(self):
        """cleanup_notifications_task invokes service when retention > 0."""
        from app.tasks import cleanups

        with (
            patch("app.tasks.cleanups.settings") as mock_settings,
            patch(
                "app.tasks.cleanups.cleanup_stale_notifications", new_callable=AsyncMock
            ) as mock_cleanup,
        ):
            mock_settings.notifications_retention_days = 30

            # Call the inner function directly (unwrap the @broker.task decorator)
            inner = (
                cleanups.cleanup_notifications_task.__wrapped__
                if hasattr(cleanups.cleanup_notifications_task, "__wrapped__")
                else cleanups.cleanup_notifications_task.original_func
                if hasattr(cleanups.cleanup_notifications_task, "original_func")
                else cleanups.cleanup_notifications_task
            )

            # If it's still wrapped we call the coroutine function directly
            if callable(inner):
                await inner()
            mock_cleanup.assert_called_once_with(retention_days=30)

    @pytest.mark.asyncio
    async def test_skips_when_retention_days_zero(self):
        from app.tasks import cleanups

        with (
            patch("app.tasks.cleanups.settings") as mock_settings,
            patch(
                "app.tasks.cleanups.cleanup_stale_notifications", new_callable=AsyncMock
            ) as mock_cleanup,
        ):
            mock_settings.notifications_retention_days = 0
            inner = getattr(
                cleanups.cleanup_notifications_task,
                "__wrapped__",
                cleanups.cleanup_notifications_task,
            )
            if callable(inner):
                await inner()
            mock_cleanup.assert_not_called()


class TestCleanupSessionsTask:
    @pytest.mark.asyncio
    async def test_calls_cleanup_expired_sessions(self):
        from app.tasks import cleanups

        with patch(
            "app.tasks.cleanups.cleanup_expired_sessions", new_callable=AsyncMock
        ) as mock_cleanup:
            inner = getattr(
                cleanups.cleanup_sessions_task,
                "__wrapped__",
                cleanups.cleanup_sessions_task,
            )
            if callable(inner):
                await inner()
            mock_cleanup.assert_called_once()


class TestCleanupStoriesTask:
    @pytest.mark.asyncio
    async def test_runs_when_enabled(self):
        from app.tasks import cleanups

        with (
            patch("app.tasks.cleanups.settings") as mock_settings,
            patch(
                "app.tasks.cleanups.cleanup_expired_stories", new_callable=AsyncMock
            ) as mock_cleanup,
        ):
            mock_settings.stories_cleanup_enabled = True
            inner = getattr(
                cleanups.cleanup_stories_task,
                "__wrapped__",
                cleanups.cleanup_stories_task,
            )
            if callable(inner):
                await inner()
            mock_cleanup.assert_called_once()

    @pytest.mark.asyncio
    async def test_skips_when_disabled(self):
        from app.tasks import cleanups

        with (
            patch("app.tasks.cleanups.settings") as mock_settings,
            patch(
                "app.tasks.cleanups.cleanup_expired_stories", new_callable=AsyncMock
            ) as mock_cleanup,
        ):
            mock_settings.stories_cleanup_enabled = False
            inner = getattr(
                cleanups.cleanup_stories_task,
                "__wrapped__",
                cleanups.cleanup_stories_task,
            )
            if callable(inner):
                await inner()
            mock_cleanup.assert_not_called()


class TestCleanupPasswordResetTokensTask:
    @pytest.mark.asyncio
    async def test_calls_cleanup_stale_password_reset_tokens(self):
        from app.tasks import cleanups

        with (
            patch("app.tasks.cleanups.settings") as mock_settings,
            patch(
                "app.tasks.cleanups.cleanup_stale_password_reset_tokens",
                new_callable=AsyncMock,
            ) as mock_cleanup,
        ):
            mock_settings.password_reset_cleanup_retention_minutes = 60
            inner = getattr(
                cleanups.cleanup_password_reset_tokens_task,
                "__wrapped__",
                cleanups.cleanup_password_reset_tokens_task,
            )
            if callable(inner):
                await inner()
            mock_cleanup.assert_called_once_with(retention_minutes=60)


class TestCleanupEmailChangeTokensTask:
    @pytest.mark.asyncio
    async def test_calls_cleanup_stale_email_change_tokens(self):
        from app.tasks import cleanups

        with (
            patch("app.tasks.cleanups.settings") as mock_settings,
            patch(
                "app.tasks.cleanups.cleanup_stale_email_change_tokens",
                new_callable=AsyncMock,
            ) as mock_cleanup,
        ):
            mock_settings.email_change_cleanup_retention_minutes = 120
            inner = getattr(
                cleanups.cleanup_email_change_tokens_task,
                "__wrapped__",
                cleanups.cleanup_email_change_tokens_task,
            )
            if callable(inner):
                await inner()
            mock_cleanup.assert_called_once_with(retention_minutes=120)


class TestCleanupMfaChallengesTask:
    @pytest.mark.asyncio
    async def test_calls_cleanup_stale_mfa_challenges(self):
        from app.tasks import cleanups

        with patch(
            "app.tasks.cleanups.cleanup_stale_mfa_challenges", new_callable=AsyncMock
        ) as mock_cleanup:
            inner = getattr(
                cleanups.cleanup_mfa_challenges_task,
                "__wrapped__",
                cleanups.cleanup_mfa_challenges_task,
            )
            if callable(inner):
                await inner()
            mock_cleanup.assert_called_once()


class TestCleanupPrivacyArtifactsTask:
    @pytest.mark.asyncio
    async def test_calls_cleanup_privacy_artifacts(self):
        from app.tasks import cleanups

        with (
            patch("app.tasks.cleanups.settings") as mock_settings,
            patch(
                "app.tasks.cleanups.cleanup_privacy_artifacts", new_callable=AsyncMock
            ) as mock_cleanup,
        ):
            mock_settings.session_retention_days = 30
            mock_settings.mfa_retention_days = 90
            mock_settings.failed_login_retention_days = 14
            mock_settings.access_log_retention_days = 365
            inner = getattr(
                cleanups.cleanup_privacy_artifacts_task,
                "__wrapped__",
                cleanups.cleanup_privacy_artifacts_task,
            )
            if callable(inner):
                await inner()
            mock_cleanup.assert_called_once()


# ---------------------------------------------------------------------------
# app/tasks/email.py
# ---------------------------------------------------------------------------


class TestSendAuthEmail:
    @pytest.mark.asyncio
    async def test_builds_and_delivers_reset_message(self):
        from app.tasks import email as email_tasks

        with patch(
            "app.tasks.email._deliver_email_message", new_callable=AsyncMock
        ) as mock_send:
            await getattr(
                email_tasks.send_auth_email, "__wrapped__", email_tasks.send_auth_email
            )(
                "user@example.com",
                "https://example.com/reset",
                "John Doe",
                locale="en",
            )

        mock_send.assert_awaited_once()
        assert mock_send.call_args.kwargs["to_email"] == "user@example.com"
        assert mock_send.call_args.kwargs["insecure_event"] == (
            "password.reset_email.insecure_smtp"
        )
        message = mock_send.call_args.kwargs["message"]
        assert message["To"] == "user@example.com"


class TestSendLockoutAlert:
    @pytest.mark.asyncio
    async def test_builds_and_delivers_lockout_message(self):
        from app.tasks import email as email_tasks

        with patch(
            "app.tasks.email._deliver_email_message", new_callable=AsyncMock
        ) as mock_send:
            await getattr(
                email_tasks.send_lockout_alert,
                "__wrapped__",
                email_tasks.send_lockout_alert,
            )("user@example.com", "Jane Doe", locale="ru")

        mock_send.assert_awaited_once()
        assert mock_send.call_args.kwargs["to_email"] == "user@example.com"
        assert mock_send.call_args.kwargs["insecure_event"] == (
            "auth.lockout_email.insecure_smtp"
        )
        message = mock_send.call_args.kwargs["message"]
        assert message["To"] == "user@example.com"
