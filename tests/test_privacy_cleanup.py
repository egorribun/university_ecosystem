"""Tests for privacy cleanup service (app/services/privacy_cleanup.py).

Validates retention cutoff calculation, config normalization, artifact cleanup
for sessions/MFA/failed logins, scheduler lifecycle, and metrics tracking.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from sqlalchemy import select

from app.core.config import settings
from app.models import (
    ActiveSession,
    FailedLoginAttempt,
    KnownLoginDevice,
    MfaChallenge,
    MfaTotpEnrollment,
    TrustedDevice,
)
from app.services import privacy_cleanup
from app.services.privacy_cleanup import (
    PrivacyCleanupConfig,
    _cutoff,
    cleanup_privacy_artifacts,
)
from app.tasks import cleanups

# ---------------------------------------------------------------------------
# _cutoff: correct calculation
# ---------------------------------------------------------------------------


class TestCutoff:
    """Tests for the _cutoff retention date helper."""

    def test_positive_retention_days(self):
        """Cutoff is now minus retention_days."""
        cutoff = _cutoff(30)
        expected = datetime.now(UTC) - timedelta(days=30)
        # Allow 2 seconds of clock drift
        assert abs((cutoff - expected).total_seconds()) < 2

    def test_zero_retention_days(self):
        """Zero retention_days means cutoff is approximately now."""
        cutoff = _cutoff(0)
        now = datetime.now(UTC)
        assert abs((cutoff - now).total_seconds()) < 2

    def test_negative_retention_days(self):
        """Negative retention_days is clamped to 0 via max(0, ...)."""
        cutoff = _cutoff(-10)
        now = datetime.now(UTC)
        # max(0, -10) == 0, so cutoff should be approximately now
        assert abs((cutoff - now).total_seconds()) < 2

    def test_large_retention_days(self):
        """Large retention_days produces a cutoff far in the past."""
        cutoff = _cutoff(365)
        expected = datetime.now(UTC) - timedelta(days=365)
        assert abs((cutoff - expected).total_seconds()) < 2


# ---------------------------------------------------------------------------
# PrivacyCleanupConfig
# ---------------------------------------------------------------------------


class TestPrivacyCleanupConfig:
    """Tests for the PrivacyCleanupConfig dataclass."""

    def test_default_values(self):
        """Verify default configuration values."""
        config = PrivacyCleanupConfig()
        assert config.session_retention_days == 90
        assert config.mfa_retention_days == 30
        assert config.failed_login_retention_days == 30
        assert config.audit_log_retention_days == 180
        assert config.interval_seconds == 86_400

    def test_custom_values(self):
        """Custom values override defaults."""
        config = PrivacyCleanupConfig(
            session_retention_days=7,
            mfa_retention_days=14,
            interval_seconds=3600,
        )
        assert config.session_retention_days == 7
        assert config.mfa_retention_days == 14
        assert config.interval_seconds == 3600

    def test_normalized_interval_above_minimum(self):
        """normalized_interval returns original value when >= 60."""
        config = PrivacyCleanupConfig(interval_seconds=120)
        assert config.normalized_interval() == 120

    def test_normalized_interval_below_minimum(self):
        """normalized_interval clamps to 60 seconds minimum."""
        config = PrivacyCleanupConfig(interval_seconds=10)
        assert config.normalized_interval() == 60

    def test_normalized_interval_exactly_60(self):
        """normalized_interval returns 60 when set to exactly 60."""
        config = PrivacyCleanupConfig(interval_seconds=60)
        assert config.normalized_interval() == 60

    def test_normalized_interval_zero(self):
        """normalized_interval clamps 0 to 60."""
        config = PrivacyCleanupConfig(interval_seconds=0)
        assert config.normalized_interval() == 60

    def test_normalized_interval_negative(self):
        """normalized_interval clamps negative values to 60."""
        config = PrivacyCleanupConfig(interval_seconds=-100)
        assert config.normalized_interval() == 60


# ---------------------------------------------------------------------------
# cleanup_privacy_artifacts
# ---------------------------------------------------------------------------


class TestCleanupPrivacyArtifacts:
    """Tests for the cleanup_privacy_artifacts function."""

    @pytest.mark.asyncio
    async def test_counts_returned_correctly(self):
        """All artifact types return their deletion counts."""
        config = PrivacyCleanupConfig()
        mock_db = AsyncMock()

        # Mock execute to return a result with rowcount
        mock_result = MagicMock()
        mock_result.rowcount = 5
        mock_db.execute = AsyncMock(return_value=mock_result)
        mock_db.commit = AsyncMock()

        with patch(
            "app.services.privacy_cleanup.cleanup_access_logs",
            new_callable=AsyncMock,
            return_value=3,
        ):
            counts = await cleanup_privacy_artifacts(db=mock_db, config=config)

        assert "sessions" in counts
        assert "mfa_challenges" in counts
        assert "mfa_enrollments" in counts
        assert "trusted_devices" in counts
        assert "failed_logins" in counts
        assert "access_logs" in counts
        assert counts["access_logs"] == 3
        # Each of the 4 DB operations returns rowcount=5
        assert counts["sessions"] == 5

    @pytest.mark.asyncio
    async def test_db_none_creates_own_session(self):
        """When db=None, cleanup_privacy_artifacts creates its own session."""
        config = PrivacyCleanupConfig()

        mock_session = AsyncMock()
        mock_result = MagicMock()
        mock_result.rowcount = 0
        mock_session.execute = AsyncMock(return_value=mock_result)
        mock_session.commit = AsyncMock()

        mock_context = AsyncMock()
        mock_context.__aenter__ = AsyncMock(return_value=mock_session)
        mock_context.__aexit__ = AsyncMock(return_value=None)

        with (
            patch(
                "app.services.privacy_cleanup.async_session",
                return_value=mock_context,
            ),
            patch(
                "app.services.privacy_cleanup.cleanup_access_logs",
                new_callable=AsyncMock,
                return_value=0,
            ),
        ):
            counts = await cleanup_privacy_artifacts(db=None, config=config)

        assert isinstance(counts, dict)

    @pytest.mark.asyncio
    async def test_metrics_tracking(self):
        """Metrics context manager is invoked during cleanup."""
        config = PrivacyCleanupConfig()
        mock_db = AsyncMock()

        mock_result = MagicMock()
        mock_result.rowcount = 2
        mock_db.execute = AsyncMock(return_value=mock_result)
        mock_db.commit = AsyncMock()

        mock_run = MagicMock()
        mock_run.observe_deleted = MagicMock()

        mock_track = AsyncMock()
        mock_track.__aenter__ = AsyncMock(return_value=mock_run)
        mock_track.__aexit__ = AsyncMock(return_value=None)

        mock_metrics = MagicMock()
        mock_metrics.track_execution.return_value = mock_track

        with (
            patch(
                "app.services.privacy_cleanup._METRICS",
                mock_metrics,
            ),
            patch(
                "app.services.privacy_cleanup.cleanup_access_logs",
                new_callable=AsyncMock,
                return_value=1,
            ),
        ):
            counts = await cleanup_privacy_artifacts(db=mock_db, config=config)

        # observe_deleted should be called with total count
        total = sum(counts.values())
        mock_run.observe_deleted.assert_called_once_with(total)

    @pytest.mark.asyncio
    async def test_zero_rowcount_handled(self):
        """When no records are deleted, rowcount=None is handled as 0."""
        config = PrivacyCleanupConfig()
        mock_db = AsyncMock()

        mock_result = MagicMock()
        mock_result.rowcount = None  # Some drivers return None for 0 rows
        mock_db.execute = AsyncMock(return_value=mock_result)
        mock_db.commit = AsyncMock()

        with patch(
            "app.services.privacy_cleanup.cleanup_access_logs",
            new_callable=AsyncMock,
            return_value=0,
        ):
            counts = await cleanup_privacy_artifacts(db=mock_db, config=config)

        for artifact_type, count in counts.items():
            assert count >= 0


# ---------------------------------------------------------------------------
# Trusted-device retention
# ---------------------------------------------------------------------------


class TestTrustedDeviceRetention:
    """Expired trusted-device rows are purged after the MFA retention window."""

    @pytest.mark.asyncio
    async def test_purges_only_devices_expired_beyond_retention(
        self, db_session, user_factory
    ):
        user = await user_factory()
        now = datetime.now(UTC)

        def _device(label: str, expires_at: datetime) -> TrustedDevice:
            return TrustedDevice(
                user_id=user.id,
                token_hash=f"retention-{label}",
                token_key_id="test-primary",
                binding_digest="0" * 64,
                expires_at=expires_at,
            )

        db_session.add_all(
            [
                _device("stale", now - timedelta(days=31)),
                _device("recent", now - timedelta(days=1)),
                _device("active", now + timedelta(days=1)),
            ]
        )
        await db_session.commit()

        with patch(
            "app.services.privacy_cleanup.cleanup_access_logs",
            new_callable=AsyncMock,
            return_value=0,
        ):
            counts = await cleanup_privacy_artifacts(
                db=db_session, config=PrivacyCleanupConfig(mfa_retention_days=30)
            )

        remaining = (
            (await db_session.execute(select(TrustedDevice.token_hash))).scalars().all()
        )
        assert counts["trusted_devices"] == 1
        assert sorted(remaining) == ["retention-active", "retention-recent"]

    @pytest.mark.asyncio
    async def test_none_rowcount_counts_as_zero(self):
        from app.services.privacy_cleanup import _cleanup_trusted_devices

        mock_db = AsyncMock()
        mock_db.execute = AsyncMock(return_value=MagicMock(rowcount=None))

        assert await _cleanup_trusted_devices(mock_db, retention_days=30) == 0


# ---------------------------------------------------------------------------
# start_privacy_cleanup_scheduler
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# Retention boundaries of every artifact
# ---------------------------------------------------------------------------


def _stop_the_clock(monkeypatch) -> datetime:
    """Freeze the module clock, so that a row can sit exactly on a boundary."""
    instant = datetime.now(UTC)

    class _Stopped(datetime):
        @classmethod
        def now(cls, tz=None):
            return instant

    monkeypatch.setattr(privacy_cleanup, "datetime", _Stopped)
    return instant


class TestRetentionBoundaries:
    """A row goes only once it is older than its own limit."""

    @pytest.mark.asyncio
    async def test_each_artifact_is_deleted_only_past_its_limit(
        self, db_session, user_factory, monkeypatch
    ):
        user = await user_factory()
        now = _stop_the_clock(monkeypatch)
        monkeypatch.setattr(settings, "auth_lockout_history_minutes", 1)
        cutoff = now - timedelta(days=30)
        older = cutoff - timedelta(seconds=1)
        window = now - timedelta(minutes=1)

        def session(label, expires_at, revoked_at):
            return ActiveSession(
                user_id=user.id,
                jti=label,
                expires_at=expires_at,
                revoked_at=revoked_at,
            )

        def challenge(label, expires_at):
            return MfaChallenge(
                user_id=user.id,
                challenge_type="otp",
                flow="login",
                session_identifier=label,
                client_fingerprint=label,
                method="totp",
                token_digest=label,
                token_key_id="test",
                expires_at=expires_at,
            )

        def enrollment(label, revoked_at):
            return MfaTotpEnrollment(
                user_id=user.id,
                secret=uuid4().hex,
                label=label,
                revoked_at=revoked_at,
            )

        def device(label, expires_at):
            return TrustedDevice(
                user_id=user.id,
                token_hash=label,
                token_key_id="test",
                binding_digest="0" * 64,
                expires_at=expires_at,
            )

        def known(label, expires_at):
            return KnownLoginDevice(
                user_id=user.id,
                token_hash=label,
                mfa_epoch=0,
                expires_at=expires_at,
            )

        def attempt(label, attempted_at, user_id):
            return FailedLoginAttempt(
                user_id=user_id,
                email=f"{label}@example.net",
                attempted_at=attempted_at,
            )

        db_session.add_all(
            [
                session("gone-unrevoked", older, None),
                session("gone-revoked", older, older),
                session("kept-just-revoked", older, cutoff),
                session("kept-on-limit", cutoff, None),
                challenge("gone", older),
                challenge("kept", cutoff),
                enrollment("gone", older),
                enrollment("kept", cutoff),
                enrollment("in-use", None),
                device("gone", older),
                device("kept", cutoff),
                known("gone", now - timedelta(seconds=1)),
                known("kept", now),
                attempt("gone-account", older, user.id),
                attempt("kept-account", cutoff, user.id),
                attempt("gone-stranger", window - timedelta(seconds=1), None),
                attempt("kept-stranger", window, None),
            ]
        )
        await db_session.commit()
        # Rows already read into this session must not disturb the deletion.
        loaded = []
        for model in (
            ActiveSession,
            MfaChallenge,
            MfaTotpEnrollment,
            TrustedDevice,
            KnownLoginDevice,
            FailedLoginAttempt,
        ):
            loaded += (
                await db_session.scalars(
                    select(model).execution_options(populate_existing=True)
                )
            ).all()

        with patch.object(
            privacy_cleanup, "cleanup_access_logs", AsyncMock(return_value=0)
        ) as access_logs:
            counts = await cleanup_privacy_artifacts(
                db=db_session,
                config=PrivacyCleanupConfig(
                    session_retention_days=30,
                    mfa_retention_days=30,
                    failed_login_retention_days=30,
                    audit_log_retention_days=7,
                ),
            )

        access_logs.assert_awaited_once_with(db=db_session, retention_days=7)
        assert counts == {
            "sessions": 2,
            "mfa_challenges": 1,
            "mfa_enrollments": 1,
            "trusted_devices": 1,
            "known_devices": 1,
            "failed_logins": 2,
            "access_logs": 0,
        }

        async def left(column):
            return sorted(await db_session.scalars(select(column)))

        assert await left(ActiveSession.jti) == ["kept-just-revoked", "kept-on-limit"]
        assert await left(MfaChallenge.session_identifier) == ["kept"]
        assert await left(MfaTotpEnrollment.label) == ["in-use", "kept"]
        assert await left(TrustedDevice.token_hash) == ["kept"]
        assert await left(KnownLoginDevice.token_hash) == ["kept"]
        assert await left(FailedLoginAttempt.email) == [
            "kept-account@example.net",
            "kept-stranger@example.net",
        ]

    @pytest.mark.asyncio
    async def test_nothing_to_delete_is_counted_as_zero(self, db_session):
        with patch.object(
            privacy_cleanup, "cleanup_access_logs", AsyncMock(return_value=0)
        ):
            counts = await cleanup_privacy_artifacts(
                db=db_session, config=PrivacyCleanupConfig()
            )

        assert set(counts.values()) == {0}


async def test_nightly_privacy_cleanup_also_removes_groups_without_members(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    abandoned = AsyncMock(return_value=0)
    monkeypatch.setattr(cleanups, "cleanup_privacy_artifacts", AsyncMock())
    monkeypatch.setattr(cleanups, "delete_abandoned_group_chats", abandoned)
    monkeypatch.setattr(settings, "cwv_rum_enabled", False)

    await cleanups.cleanup_privacy_artifacts_task()

    abandoned.assert_awaited_once_with()
