from __future__ import annotations

import asyncio
import base64
import inspect
import logging
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

import app.auth.mfa.email_otp as email_otp_module
from app.auth.constants import (
    MFA_METHOD_EMAIL_OTP,
    MFA_METHOD_RECOVERY_CODE,
    MFA_METHOD_TOTP,
)
from app.auth.mfa.email_otp import (
    EmailOtpService,
    MfaDeliveryError,
    MfaNotEmailChallenge,
    MfaOtpCooldown,
    MfaOtpRejected,
    MfaSecurityUnavailable,
    RuntimeMfaRateLimiter,
    build_configured_email_delivery_service,
)
from app.core.config import settings
from app.core.ratelimit import RateLimitExceeded, RateLimitInfo
from app.models import ChallengeState, MfaChallenge, MfaEmailDelivery, StoredEvent, User

NOW = datetime(2026, 8, 25, 9, 0, tzinfo=UTC)
FINGERPRINT = "f" * 64
SESSION = "login-session-nonce"
IP = "203.0.113.8"


class RecordingRateLimiter:
    def __init__(self, *, fail: bool = False) -> None:
        self.fail = fail
        self.calls: list[tuple[str, str]] = []

    async def enforce(self, *, action: str, identifier: str) -> None:
        self.calls.append((action, identifier))
        if self.fail:
            raise ConnectionError("rate limit backend unavailable")


class RecordingSender:
    def __init__(self, *, fail: bool = False) -> None:
        self.fail = fail
        self.messages: list[dict[str, str]] = []

    async def send(
        self,
        *,
        to_email: str,
        subject: str,
        plain: str,
        html: str,
        message_id: str,
    ) -> None:
        if self.fail:
            raise OSError("smtp unavailable")
        self.messages.append(
            {
                "to_email": to_email,
                "subject": subject,
                "plain": plain,
                "html": html,
                "message_id": message_id,
            }
        )


@pytest.fixture
def limiter() -> RecordingRateLimiter:
    return RecordingRateLimiter()


@pytest.fixture
def otp_service(limiter: RecordingRateLimiter) -> EmailOtpService:
    return EmailOtpService(
        hmac_keys={"hmac-2026-08": b"h" * 32, "hmac-old": b"o" * 32},
        active_hmac_key_id="hmac-2026-08",
        delivery_keks={"kek-2026-08": b"k" * 32, "kek-old": b"z" * 32},
        active_kek_id="kek-2026-08",
        rate_limiter=limiter,
    )


async def _issue(
    service: EmailOtpService,
    db: AsyncSession,
    user: User,
    *,
    now: datetime = NOW,
    display_name: str = "Student",
    locale: str = "en",
) -> Any:
    user.email_verified_at = NOW - timedelta(days=1)
    user.email_mfa_enabled_at = NOW - timedelta(hours=1)
    await db.flush()
    return await service.issue(
        db,
        user_id=user.id,
        expected_mfa_epoch=int(user.mfa_epoch or 0),
        flow="login",
        session_identifier=SESSION,
        client_fingerprint=FINGERPRINT,
        client_ip=IP,
        locale=locale,
        display_name=display_name,
        now=now,
    )


def test_public_mfa_method_contract_excludes_security_keys() -> None:
    assert {MFA_METHOD_TOTP, MFA_METHOD_EMAIL_OTP} == {"totp", "email_otp"}
    assert MFA_METHOD_RECOVERY_CODE == "recovery_code"


def test_key_ring_rejects_duplicate_key_ids() -> None:
    """Duplicate rotation identifiers must fail closed before service startup."""

    with pytest.raises(MfaSecurityUnavailable):
        email_otp_module._parse_key_ring("active:YWJj,active:ZGVm")


def test_key_ring_rejects_an_empty_decoded_key(monkeypatch: pytest.MonkeyPatch) -> None:
    """Defensive empty-decoder handling remains covered even if decoding changes."""

    monkeypatch.setattr(email_otp_module, "_b64decode", lambda _value: b"")
    with pytest.raises(MfaSecurityUnavailable):
        email_otp_module._parse_key_ring("active:YWJj")


@pytest.mark.asyncio
async def test_rate_limit_exceeded_is_not_downgraded_to_dependency_outage(
    db_session: AsyncSession, test_user: User
) -> None:
    class Limited:
        async def enforce(self, *, action: str, identifier: str) -> None:
            raise RateLimitExceeded(MagicMock())

    service = EmailOtpService(
        hmac_keys={"active": b"h" * 32},
        active_hmac_key_id="active",
        delivery_keks={"active": b"k" * 32},
        active_kek_id="active",
        rate_limiter=Limited(),
    )
    with pytest.raises(RateLimitExceeded):
        await _issue(service, db_session, test_user)


@pytest.mark.asyncio
async def test_issue_uses_exact_otp_contract_and_stores_no_plaintext(
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
    limiter: RecordingRateLimiter,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    original_digest = otp_service._digest
    pending_digests: list[str | None] = []

    def record_digest(
        *,
        key_id: str,
        purpose: str,
        challenge: MfaChallenge,
        secret_value: str,
        revision: int | None = None,
    ) -> str:
        pending_digests.append(challenge.token_digest)
        return original_digest(
            key_id=key_id,
            purpose=purpose,
            challenge=challenge,
            secret_value=secret_value,
            revision=revision,
        )

    monkeypatch.setattr(otp_service, "_digest", record_digest)
    issued = await _issue(otp_service, db_session, test_user)

    assert issued.otp.isdecimal() and len(issued.otp) == 6
    assert issued.expires_at == NOW + timedelta(seconds=600)
    assert issued.resend_available_at == NOW + timedelta(seconds=60)
    assert issued.revision == 1
    assert limiter.calls == [
        ("issue", f"user:{test_user.id}"),
        ("issue", f"ip:{IP}"),
    ]

    challenge = await db_session.get(MfaChallenge, issued.challenge_id)
    assert challenge is not None
    assert challenge.flow == "login"
    assert challenge.method == "email_otp"
    assert challenge.session_identifier == SESSION
    assert challenge.client_fingerprint == FINGERPRINT
    # A newly issued challenge is always usable and starts with a clean
    # attempt budget.  These are persisted invariants rather than ORM defaults.
    assert challenge.state == ChallengeState.PENDING
    assert challenge.attempt_count == 0
    assert len(pending_digests) == 2
    assert pending_digests[0] == email_otp_module._PENDING_DIGEST
    assert challenge.otp_key_id == "hmac-2026-08"
    assert challenge.token_key_id == "hmac-2026-08"
    assert len(challenge.recipient_digest) == 64
    assert test_user.email not in challenge.recipient_digest
    assert challenge.otp_digest != issued.otp
    assert challenge.token_digest != issued.challenge_token
    assert issued.otp not in repr(challenge.__dict__)

    delivery = (
        await db_session.execute(
            select(MfaEmailDelivery).where(
                MfaEmailDelivery.challenge_id == challenge.id
            )
        )
    ).scalar_one()
    assert delivery.kek_id == "kek-2026-08"
    assert delivery.created_at.replace(tzinfo=UTC) == NOW
    assert issued.otp not in repr(delivery.__dict__)
    assert test_user.email not in repr(delivery.__dict__)

    event = (
        await db_session.execute(
            select(StoredEvent).where(
                StoredEvent.event_type == "auth.mfa_email.requested"
            )
        )
    ).scalar_one()
    serialized = repr(event.payload)
    assert issued.otp not in serialized
    assert test_user.email not in serialized
    assert event.payload == {
        "delivery_id": str(delivery.id),
        "template": "mfa_email_otp",
        "locale": "en",
        "revision": 1,
    }
    assert event.subject == "auth.mfa.email.requested"


@pytest.mark.asyncio
async def test_issue_persists_requested_locale_in_delivery_and_outbox(
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
) -> None:
    issued = await _issue(otp_service, db_session, test_user, locale="ru")
    delivery = (
        await db_session.execute(
            select(MfaEmailDelivery).where(
                MfaEmailDelivery.challenge_id == issued.challenge_id
            )
        )
    ).scalar_one()
    assert delivery.locale == "ru"
    event = (
        await db_session.execute(
            select(StoredEvent).where(
                StoredEvent.event_type == "auth.mfa_email.requested",
                StoredEvent.aggregate_id_uuid == issued.challenge_id,
            )
        )
    ).scalar_one()
    assert event.payload["locale"] == "ru"


def _runtime_limited_service() -> EmailOtpService:
    return EmailOtpService(
        hmac_keys={"hmac-2026-08": b"h" * 32, "hmac-old": b"o" * 32},
        active_hmac_key_id="hmac-2026-08",
        delivery_keks={"kek-2026-08": b"k" * 32, "kek-old": b"z" * 32},
        active_kek_id="kek-2026-08",
        rate_limiter=RuntimeMfaRateLimiter(),
    )


@pytest.mark.asyncio
async def test_email_otp_start_api_translates_real_runtime_limit_to_429(
    db_session: AsyncSession, test_user: User
) -> None:
    from app.api.auth import mfa as mfa_api

    request = MagicMock()
    request.state.active_session = SimpleNamespace(id=SESSION)
    request.headers = {"user-agent": "test"}
    request.client.host = IP
    login_service = MagicMock()
    login_service.get_email_otp_service.return_value = _runtime_limited_service()
    limited = RateLimitExceeded(RateLimitInfo(False, 0, 17))
    with (
        patch("app.core.ratelimit.enforce_rate_limit", AsyncMock(side_effect=limited)),
        patch.object(mfa_api, "extract_request_fingerprint", return_value=FINGERPRINT),
        pytest.raises(HTTPException) as caught,
    ):
        await mfa_api._issue_email_challenge_for_session(
            flow="email_verification",
            request=request,
            db=db_session,
            login_service=login_service,
            user=test_user,
        )

    assert caught.value.status_code == 429
    assert caught.value.detail == "MFA request rejected"
    assert caught.value.headers == {"Retry-After": "17"}


@pytest.mark.asyncio
@pytest.mark.parametrize("boundary", ["verify", "resend"])
async def test_email_otp_existing_challenge_api_translates_real_runtime_limit_to_429(
    boundary: str,
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
) -> None:
    from app.api.auth import login as login_api
    from app.auth.schemas import EmailOtpResendIn, MfaVerifyIn

    issued = await _issue(otp_service, db_session, test_user)
    await db_session.commit()
    request = MagicMock()
    request.state.active_session = None
    request.cookies = {"mfa_pre_auth_v1": SESSION}
    request.headers = {"user-agent": "test"}
    request.client.host = IP
    login_service = MagicMock()
    login_service.get_email_otp_service.return_value = _runtime_limited_service()
    limited = RateLimitExceeded(RateLimitInfo(False, 0, 23))

    with (
        patch("app.core.ratelimit.enforce_rate_limit", AsyncMock(side_effect=limited)),
        patch.object(
            login_api, "extract_request_fingerprint", return_value=FINGERPRINT
        ),
        patch("app.core.ratelimit.resolve_client_ip", return_value=IP),
        pytest.raises(HTTPException) as caught,
    ):
        if boundary == "verify":
            await login_api.verify_mfa_challenge.__dishka_orig_func__(
                MfaVerifyIn(
                    method="email_otp",
                    challenge_token=issued.challenge_token,
                    code=issued.otp,
                ),
                MagicMock(),
                request,
                MagicMock(),
                login_service,
                db_session,
            )
        else:
            await login_api.resend_email_mfa_challenge.__dishka_orig_func__(
                EmailOtpResendIn(challenge_token=issued.challenge_token),
                request,
                login_service,
                db_session,
            )

    assert caught.value.status_code == 429
    assert caught.value.headers == {"Retry-After": "23"}


@pytest.mark.asyncio
async def test_email_change_invalidates_recipient_bound_otp(
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
) -> None:
    issued = await _issue(otp_service, db_session, test_user)
    test_user.email = "new-current-address@example.test"
    await db_session.commit()

    with pytest.raises(MfaOtpRejected):
        await otp_service.verify(
            db_session,
            challenge_token=issued.challenge_token,
            code=issued.otp,
            user_id=test_user.id,
            flow="login",
            session_identifier=SESSION,
            client_fingerprint=FINGERPRINT,
            client_ip=IP,
            now=NOW + timedelta(seconds=1),
        )


@pytest.mark.asyncio
async def test_opaque_loader_accepts_step_up_bound_to_active_session() -> None:
    service = EmailOtpService(
        hmac_keys={"active": b"h" * 32},
        active_hmac_key_id="active",
        delivery_keks={"active": b"k" * 32},
        active_kek_id="active",
        rate_limiter=RecordingRateLimiter(),
    )
    challenge = SimpleNamespace(
        id=uuid.uuid4(),
        method=MFA_METHOD_EMAIL_OTP,
        flow="step_up",
        token_key_id="active",
        token_digest="token-digest",
        client_fingerprint=FINGERPRINT,
        session_identifier=SESSION,
    )
    service._digest = MagicMock(return_value="token-digest")  # type: ignore[method-assign]
    result = MagicMock()
    result.scalar_one_or_none.return_value = challenge
    db = MagicMock()
    db.execute = AsyncMock(return_value=result)

    token = email_otp_module._generate_challenge_token(challenge.id)
    loaded = await service._load_opaque_challenge(
        db,
        challenge_token=token,
        client_fingerprint=FINGERPRINT,
        login_session_identifier=None,
        active_session_identifier=SESSION,
    )

    assert loaded is challenge

    with pytest.raises(MfaOtpRejected):
        await service._load_opaque_challenge(
            db,
            challenge_token=token,
            client_fingerprint=FINGERPRINT,
            login_session_identifier=None,
            active_session_identifier=f"{SESSION}\u00e9",
        )


@pytest.mark.asyncio
async def test_verify_is_one_time_bound_and_counts_cumulative_failures(
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
) -> None:
    issued = await _issue(otp_service, db_session, test_user)

    for attempt in range(1, 6):
        with pytest.raises(MfaOtpRejected, match="MFA verification failed"):
            await otp_service.verify(
                db_session,
                challenge_token=issued.challenge_token,
                code="000000" if issued.otp != "000000" else "111111",
                user_id=test_user.id,
                flow="login",
                session_identifier=SESSION,
                client_fingerprint=FINGERPRINT,
                client_ip=IP,
                now=NOW + timedelta(seconds=attempt),
            )

    challenge = await db_session.get(MfaChallenge, issued.challenge_id)
    assert challenge is not None
    assert challenge.attempt_count == 5
    assert challenge.state == ChallengeState.LOCKED
    assert ("verify", f"user:{test_user.id}") in otp_service._rate_limiter.calls

    with pytest.raises(MfaOtpRejected, match="MFA verification failed"):
        await otp_service.verify(
            db_session,
            challenge_token=issued.challenge_token,
            code=issued.otp,
            user_id=test_user.id,
            flow="login",
            session_identifier=SESSION,
            client_fingerprint=FINGERPRINT,
            client_ip=IP,
            now=NOW + timedelta(seconds=10),
        )


@pytest.mark.asyncio
async def test_verify_rejects_expiry_replay_and_binding_mismatch(
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
) -> None:
    issued = await _issue(otp_service, db_session, test_user)
    with pytest.raises(MfaOtpRejected):
        await otp_service.verify(
            db_session,
            challenge_token=issued.challenge_token,
            code=issued.otp,
            user_id=test_user.id,
            flow="login",
            session_identifier="different-session",
            client_fingerprint=FINGERPRINT,
            client_ip=IP,
            now=NOW + timedelta(seconds=1),
        )
    with pytest.raises(MfaOtpRejected):
        await otp_service.verify(
            db_session,
            challenge_token=issued.challenge_token,
            code=issued.otp,
            user_id=test_user.id,
            flow="login",
            session_identifier=SESSION,
            client_fingerprint="a" * 64,
            client_ip=IP,
            now=NOW + timedelta(seconds=1),
        )
    with pytest.raises(MfaOtpRejected):
        await otp_service.verify(
            db_session,
            challenge_token=issued.challenge_token,
            code=issued.otp,
            user_id=test_user.id,
            flow="login",
            session_identifier=SESSION,
            client_fingerprint=FINGERPRINT,
            client_ip=IP,
            now=NOW + timedelta(seconds=601),
        )

    fresh = await _issue(
        otp_service, db_session, test_user, now=NOW + timedelta(seconds=700)
    )
    await otp_service.verify(
        db_session,
        challenge_token=fresh.challenge_token,
        code=fresh.otp,
        user_id=test_user.id,
        flow="login",
        session_identifier=SESSION,
        client_fingerprint=FINGERPRINT,
        client_ip=IP,
        now=NOW + timedelta(seconds=701),
    )
    with pytest.raises(MfaOtpRejected):
        await otp_service.verify(
            db_session,
            challenge_token=fresh.challenge_token,
            code=fresh.otp,
            user_id=test_user.id,
            flow="login",
            session_identifier=SESSION,
            client_fingerprint=FINGERPRINT,
            client_ip=IP,
            now=NOW + timedelta(seconds=702),
        )


@pytest.mark.asyncio
async def test_resend_cooldown_rotates_revision_and_invalidates_old_code(
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
) -> None:
    with patch.object(
        email_otp_module, "_generate_otp", side_effect=["123456", "654321"]
    ):
        first = await _issue(otp_service, db_session, test_user)
        with pytest.raises(MfaOtpCooldown):
            await otp_service.resend(
                db_session,
                challenge_token=first.challenge_token,
                user_id=test_user.id,
                flow="login",
                session_identifier=SESSION,
                client_fingerprint=FINGERPRINT,
                client_ip=IP,
                locale="ru",
                now=NOW + timedelta(seconds=59),
            )

        rotated = await otp_service.resend(
            db_session,
            challenge_token=first.challenge_token,
            user_id=test_user.id,
            flow="login",
            session_identifier=SESSION,
            client_fingerprint=FINGERPRINT,
            client_ip=IP,
            locale="ru",
            now=NOW + timedelta(seconds=60),
        )
    assert rotated.challenge_id == first.challenge_id
    assert rotated.revision == 2
    assert rotated.challenge_token != first.challenge_token
    assert rotated.otp != first.otp
    assert rotated.expires_at == NOW + timedelta(seconds=660)
    challenge = await db_session.get(MfaChallenge, rotated.challenge_id)
    assert challenge is not None
    assert email_otp_module._aware(challenge.expires_at) == rotated.expires_at
    assert challenge.resend_available_at is not None
    assert (
        email_otp_module._aware(challenge.resend_available_at)
        == rotated.resend_available_at
    )

    with pytest.raises(MfaOtpRejected):
        await otp_service.verify(
            db_session,
            challenge_token=first.challenge_token,
            code=first.otp,
            user_id=test_user.id,
            flow="login",
            session_identifier=SESSION,
            client_fingerprint=FINGERPRINT,
            client_ip=IP,
            now=NOW + timedelta(seconds=61),
        )
    with pytest.raises(MfaOtpRejected):
        await otp_service.verify(
            db_session,
            challenge_token=rotated.challenge_token,
            code=first.otp,
            user_id=test_user.id,
            flow="login",
            session_identifier=SESSION,
            client_fingerprint=FINGERPRINT,
            client_ip=IP,
            now=NOW + timedelta(seconds=62),
        )
    await otp_service.verify(
        db_session,
        challenge_token=rotated.challenge_token,
        code=rotated.otp,
        user_id=test_user.id,
        flow="login",
        session_identifier=SESSION,
        client_fingerprint=FINGERPRINT,
        client_ip=IP,
        now=NOW + timedelta(seconds=63),
    )


@pytest.mark.asyncio
async def test_rate_limit_dependency_failure_is_fail_closed(
    db_session: AsyncSession,
    test_user: User,
) -> None:
    service = EmailOtpService(
        hmac_keys={"h": b"h" * 32},
        active_hmac_key_id="h",
        delivery_keks={"k": b"k" * 32},
        active_kek_id="k",
        rate_limiter=RecordingRateLimiter(fail=True),
    )
    with pytest.raises(MfaSecurityUnavailable, match="MFA service unavailable"):
        await _issue(service, db_session, test_user)
    assert (
        not (
            await db_session.execute(
                select(MfaChallenge).where(MfaChallenge.user_id == test_user.id)
            )
        )
        .scalars()
        .all()
    )


@pytest.mark.asyncio
async def test_delivery_decrypts_only_at_send_and_crypto_shreds_terminal_success(
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
) -> None:
    issued = await _issue(
        otp_service,
        db_session,
        test_user,
        display_name='<img src=x onerror="alert(1)">',
    )
    delivery = (
        await db_session.execute(
            select(MfaEmailDelivery).where(
                MfaEmailDelivery.challenge_id == issued.challenge_id
            )
        )
    ).scalar_one()
    sender = RecordingSender()
    await otp_service.deliver(
        db_session, delivery_id=delivery.id, sender=sender, now=NOW
    )
    await db_session.refresh(delivery)

    assert sender.messages[0]["to_email"] == test_user.email
    assert issued.otp in sender.messages[0]["plain"]
    assert "<img" not in sender.messages[0]["html"]
    assert "&lt;img" in sender.messages[0]["html"]
    assert delivery.status == "sent"
    assert delivery.lease_token is None
    assert delivery.lease_expires_at is None
    assert delivery.envelope_ciphertext is None
    assert delivery.wrapped_dek is None
    assert delivery.shredded_at is not None


@pytest.mark.asyncio
async def test_delivery_default_clock_validates_a_fresh_challenge(
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
) -> None:
    """The worker's implicit clock must remain a real UTC timestamp.

    This intentionally uses a freshly captured issue timestamp so the
    challenge is valid when ``deliver`` resolves its own default clock. It
    protects the validation-time fallback independently from deterministic
    tests that pass an explicit test clock.
    """

    issue_now = datetime.now(UTC)
    issued = await _issue(otp_service, db_session, test_user, now=issue_now)
    delivery = (
        await db_session.execute(
            select(MfaEmailDelivery).where(
                MfaEmailDelivery.challenge_id == issued.challenge_id
            )
        )
    ).scalar_one()
    sender = RecordingSender()

    await otp_service.deliver(db_session, delivery_id=delivery.id, sender=sender)

    assert len(sender.messages) == 1
    assert delivery.status == "sent"


@pytest.mark.asyncio
async def test_delivery_lease_covers_the_network_send_window(
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
) -> None:
    issued = await _issue(otp_service, db_session, test_user)
    delivery = (
        await db_session.execute(
            select(MfaEmailDelivery).where(
                MfaEmailDelivery.challenge_id == issued.challenge_id
            )
        )
    ).scalar_one()
    observed: list[datetime | None] = []

    class InspectingSender(RecordingSender):
        async def send(self, **kwargs: str) -> None:
            await db_session.refresh(delivery)
            observed.append(delivery.lease_expires_at)
            await super().send(**kwargs)

    await otp_service.deliver(
        db_session,
        delivery_id=delivery.id,
        sender=InspectingSender(),
        now=NOW,
    )
    assert observed[0] is not None
    assert observed[0].replace(tzinfo=UTC) == NOW + timedelta(minutes=2)


@pytest.mark.asyncio
async def test_active_delivery_lease_defers_outbox_until_it_can_be_reclaimed(
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
) -> None:
    issued = await _issue(otp_service, db_session, test_user)
    delivery = (
        await db_session.execute(
            select(MfaEmailDelivery).where(
                MfaEmailDelivery.challenge_id == issued.challenge_id
            )
        )
    ).scalar_one()
    delivery.status = "sending"
    delivery.lease_token = "interrupted-worker"
    delivery.lease_expires_at = NOW + timedelta(minutes=2)
    await db_session.commit()

    sender = RecordingSender()
    with pytest.raises(RuntimeError, match="Durable event deferred"):
        await otp_service.deliver(
            db_session, delivery_id=delivery.id, sender=sender, now=NOW
        )
    await db_session.refresh(delivery)
    assert delivery.status == "sending"
    assert sender.messages == []

    # A retry runs in a new worker session; avoid SQLite's in-memory timezone
    # evaluator acting on the prior session's refreshed lease timestamp.
    db_session.expunge(delivery)
    await otp_service.deliver(
        db_session,
        delivery_id=delivery.id,
        sender=sender,
        now=NOW + timedelta(minutes=2, seconds=1),
    )
    delivery = await db_session.get(MfaEmailDelivery, delivery.id)
    assert delivery is not None
    assert delivery.status == "sent"
    assert len(sender.messages) == 1
    assert sender.messages[0]["message_id"] == delivery.message_id


@pytest.mark.asyncio
async def test_worker_delivery_builder_needs_only_kek_ring_and_cannot_issue_otp(
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    issued = await _issue(otp_service, db_session, test_user)
    delivery = (
        await db_session.execute(
            select(MfaEmailDelivery).where(
                MfaEmailDelivery.challenge_id == issued.challenge_id
            )
        )
    ).scalar_one()
    encoded_kek = base64.urlsafe_b64encode(b"k" * 32).decode().rstrip("=")
    monkeypatch.setattr(
        settings, "mfa_email_delivery_keks", f"kek-2026-08:{encoded_kek}"
    )
    monkeypatch.setattr(settings, "mfa_email_otp_hmac_keys", "")
    monkeypatch.setattr(settings, "mfa_email_otp_active_hmac_key_id", "")
    monkeypatch.setattr(settings, "mfa_trusted_device_hmac_keys", "")
    monkeypatch.setattr(settings, "mfa_trusted_device_active_hmac_key_id", "")

    worker_service = build_configured_email_delivery_service()
    sender = RecordingSender()
    await worker_service.deliver(
        db_session, delivery_id=delivery.id, sender=sender, now=NOW
    )
    assert len(sender.messages) == 1
    with pytest.raises(MfaSecurityUnavailable):
        await _issue(
            worker_service, db_session, test_user, now=NOW + timedelta(seconds=1)
        )


@pytest.mark.asyncio
async def test_delivery_failure_preserves_retry_envelope_without_pii_logs(
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
    caplog: pytest.LogCaptureFixture,
) -> None:
    issued = await _issue(otp_service, db_session, test_user)
    delivery = (
        await db_session.execute(
            select(MfaEmailDelivery).where(
                MfaEmailDelivery.challenge_id == issued.challenge_id
            )
        )
    ).scalar_one()
    with (
        caplog.at_level(logging.ERROR),
        pytest.raises(MfaDeliveryError, match="MFA delivery failed"),
    ):
        await otp_service.deliver(
            db_session,
            delivery_id=delivery.id,
            sender=RecordingSender(fail=True),
            now=NOW,
        )

    assert delivery.envelope_ciphertext is not None
    assert delivery.wrapped_dek is not None
    assert delivery.status == "pending"
    assert delivery.lease_token is None
    assert delivery.lease_expires_at is None
    # Assert the structured event contract from the raw LogRecords rather
    # than renderer output.  Renderers are environment-specific (and may be
    # replaced by tests), while getMessage() is the stable stdlib contract.
    log_text = "\n".join(record.getMessage() for record in caplog.records)
    assert "mfa_email_delivery_failed" in log_text
    assert issued.otp not in log_text
    assert test_user.email not in log_text


@pytest.mark.asyncio
async def test_concurrent_verify_has_exactly_one_winner(
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
) -> None:
    issued = await _issue(otp_service, db_session, test_user)
    await db_session.commit()

    from app.core.database import async_session

    async def attempt() -> str:
        async with async_session() as isolated:
            try:
                await otp_service.verify(
                    isolated,
                    challenge_token=issued.challenge_token,
                    code=issued.otp,
                    user_id=test_user.id,
                    flow="login",
                    session_identifier=SESSION,
                    client_fingerprint=FINGERPRINT,
                    client_ip=IP,
                    now=NOW + timedelta(seconds=1),
                )
                await isolated.commit()
                return "won"
            except MfaOtpRejected:
                await isolated.rollback()
                return "rejected"

    assert sorted(await asyncio.gather(attempt(), attempt())) == ["rejected", "won"]


@pytest.mark.asyncio
async def test_concurrent_resend_has_one_monotonic_revision_winner(
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
) -> None:
    issued = await _issue(otp_service, db_session, test_user)
    await db_session.commit()

    from app.core.database import async_session

    async def resend() -> tuple[str, int | None]:
        async with async_session() as isolated:
            try:
                result = await otp_service.resend(
                    isolated,
                    challenge_token=issued.challenge_token,
                    user_id=test_user.id,
                    flow="login",
                    session_identifier=SESSION,
                    client_fingerprint=FINGERPRINT,
                    client_ip=IP,
                    locale="en",
                    now=NOW + timedelta(seconds=60),
                )
                await isolated.commit()
                return "won", result.revision
            except MfaOtpRejected:
                await isolated.rollback()
                return "rejected", None

    outcomes = await asyncio.gather(resend(), resend())
    assert sorted(status for status, _ in outcomes) == ["rejected", "won"]
    assert [revision for _, revision in outcomes if revision is not None] == [2]

    async with async_session() as check:
        challenge = await check.get(MfaChallenge, issued.challenge_id)
        deliveries = (
            (
                await check.execute(
                    select(MfaEmailDelivery).where(
                        MfaEmailDelivery.challenge_id == issued.challenge_id,
                        MfaEmailDelivery.status == "pending",
                    )
                )
            )
            .scalars()
            .all()
        )
    assert challenge is not None and challenge.revision == 2
    assert len(deliveries) == 1


@pytest.mark.asyncio
async def test_resend_rejects_lost_revision_cas_without_writing_delivery(
    otp_service: EmailOtpService,
) -> None:
    user = SimpleNamespace(id=uuid.uuid4(), email="student@example.edu")
    challenge = SimpleNamespace(
        id=uuid.uuid4(),
        user_id=user.id,
        payload={"mfa_epoch": 0},
        flow="login",
        session_identifier=SESSION,
        client_fingerprint=FINGERPRINT,
        method=MFA_METHOD_EMAIL_OTP,
        revision=4,
        token_key_id="hmac-2026-08",
        recipient_digest=otp_service._recipient_digest(
            key_id="hmac-2026-08", email=user.email
        ),
        state=ChallengeState.PENDING,
        attempt_count=0,
        expires_at=NOW + timedelta(seconds=600),
        resend_available_at=NOW - timedelta(seconds=1),
    )
    otp_service._rate_limit = AsyncMock()  # type: ignore[method-assign]
    otp_service._resolve_recipient = AsyncMock(  # type: ignore[method-assign]
        return_value=(user, user.email)
    )
    otp_service._load_bound_challenge = AsyncMock(  # type: ignore[method-assign]
        return_value=challenge
    )
    update_result = MagicMock()
    update_result.one_or_none.return_value = None
    db = MagicMock()
    db.execute = AsyncMock(return_value=update_result)
    db.add_all = MagicMock()
    db.flush = AsyncMock()

    with pytest.raises(MfaOtpRejected):
        await otp_service.resend(
            db,
            challenge_token="stale-challenge-token",
            user_id=user.id,
            flow="login",
            session_identifier=SESSION,
            client_fingerprint=FINGERPRINT,
            client_ip=IP,
            locale="en",
            now=NOW,
        )

    db.execute.assert_awaited_once()
    db.add_all.assert_not_called()
    db.flush.assert_not_awaited()
    assert challenge.revision == 4


@pytest.mark.asyncio
@pytest.mark.parametrize("elapsed_seconds", [600, 601])
async def test_resend_rejects_expired_challenge_without_extending_it(
    elapsed_seconds: int,
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
) -> None:
    issued = await _issue(otp_service, db_session, test_user, now=NOW)
    with pytest.raises(MfaOtpRejected):
        await otp_service.resend(
            db_session,
            challenge_token=issued.challenge_token,
            user_id=test_user.id,
            flow="login",
            session_identifier=SESSION,
            client_fingerprint=FINGERPRINT,
            client_ip=IP,
            locale="en",
            now=NOW + timedelta(seconds=elapsed_seconds),
        )
    db_session.expire_all()
    challenge = await db_session.get(MfaChallenge, issued.challenge_id)
    assert challenge is not None
    assert challenge.revision == issued.revision
    assert challenge.expires_at.replace(tzinfo=UTC) == issued.expires_at


@pytest.mark.asyncio
async def test_resend_rejects_challenge_expired_before_conditional_update(
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    issued = await _issue(otp_service, db_session, test_user, now=NOW)
    rotated_at = NOW + timedelta(seconds=120)
    original_load = otp_service._load_bound_challenge

    async def load_then_expire(db: AsyncSession, **kwargs: Any) -> MfaChallenge:
        loaded = await original_load(db, **kwargs)
        await db.execute(
            update(MfaChallenge)
            .where(MfaChallenge.id == loaded.id)
            .values(expires_at=rotated_at)
            .execution_options(synchronize_session=False)
        )
        return loaded

    monkeypatch.setattr(otp_service, "_load_bound_challenge", load_then_expire)

    with pytest.raises(MfaOtpRejected):
        await otp_service.resend(
            db_session,
            challenge_token=issued.challenge_token,
            user_id=test_user.id,
            flow="login",
            session_identifier=SESSION,
            client_fingerprint=FINGERPRINT,
            client_ip=IP,
            locale="en",
            now=rotated_at,
        )

    db_session.expire_all()
    challenge = await db_session.get(MfaChallenge, issued.challenge_id)
    delivery = await _delivery_of(db_session, issued)
    assert challenge is not None
    assert challenge.revision == issued.revision
    assert challenge.expires_at.replace(tzinfo=UTC) == rotated_at
    assert delivery.status == "pending"


@pytest.mark.asyncio
async def test_hmac_and_kek_rotation_verify_old_material(
    db_session: AsyncSession,
    test_user: User,
    limiter: RecordingRateLimiter,
) -> None:
    old = EmailOtpService(
        hmac_keys={"old-hmac": b"o" * 32},
        active_hmac_key_id="old-hmac",
        delivery_keks={"old-kek": b"d" * 32},
        active_kek_id="old-kek",
        rate_limiter=limiter,
    )
    issued = await _issue(old, db_session, test_user)
    rotated = EmailOtpService(
        hmac_keys={"new-hmac": b"n" * 32, "old-hmac": b"o" * 32},
        active_hmac_key_id="new-hmac",
        delivery_keks={"new-kek": b"e" * 32, "old-kek": b"d" * 32},
        active_kek_id="new-kek",
        rate_limiter=limiter,
    )
    delivery = (
        await db_session.execute(
            select(MfaEmailDelivery).where(
                MfaEmailDelivery.challenge_id == issued.challenge_id
            )
        )
    ).scalar_one()
    sender = RecordingSender()
    await rotated.deliver(db_session, delivery_id=delivery.id, sender=sender, now=NOW)
    assert issued.otp in sender.messages[0]["plain"]

    await rotated.verify(
        db_session,
        challenge_token=issued.challenge_token,
        code=issued.otp,
        user_id=test_user.id,
        flow="login",
        session_identifier=SESSION,
        client_fingerprint=FINGERPRINT,
        client_ip=IP,
        now=NOW + timedelta(seconds=1),
    )


@pytest.mark.asyncio
async def test_resend_rotates_recipient_digest_with_active_hmac_key(
    db_session: AsyncSession,
    test_user: User,
    limiter: RecordingRateLimiter,
) -> None:
    old = EmailOtpService(
        hmac_keys={"old-hmac": b"o" * 32},
        active_hmac_key_id="old-hmac",
        delivery_keks={"old-kek": b"d" * 32},
        active_kek_id="old-kek",
        rate_limiter=limiter,
    )
    issued = await _issue(old, db_session, test_user)
    rotated_service = EmailOtpService(
        hmac_keys={"new-hmac": b"n" * 32, "old-hmac": b"o" * 32},
        active_hmac_key_id="new-hmac",
        delivery_keks={"new-kek": b"e" * 32, "old-kek": b"d" * 32},
        active_kek_id="new-kek",
        rate_limiter=limiter,
    )
    resent = await rotated_service.resend(
        db_session,
        challenge_token=issued.challenge_token,
        user_id=test_user.id,
        flow="login",
        session_identifier=SESSION,
        client_fingerprint=FINGERPRINT,
        client_ip=IP,
        locale="en",
        now=NOW + timedelta(seconds=61),
    )
    verified = await rotated_service.verify(
        db_session,
        challenge_token=resent.challenge_token,
        code=resent.otp,
        user_id=test_user.id,
        flow="login",
        session_identifier=SESSION,
        client_fingerprint=FINGERPRINT,
        client_ip=IP,
        now=NOW + timedelta(seconds=62),
    )

    assert resent.revision == issued.revision + 1
    assert verified.id == issued.challenge_id
    assert verified.state == ChallengeState.CONSUMED
    assert verified.token_key_id == "new-hmac"
    assert verified.otp_key_id == "new-hmac"
    assert verified.recipient_digest == rotated_service._recipient_digest(
        key_id="new-hmac", email=test_user.email
    )


@pytest.mark.asyncio
async def test_domain_binding_prevents_cross_challenge_code_or_token_swap(
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
) -> None:
    first = await _issue(otp_service, db_session, test_user)
    second = await _issue(
        otp_service, db_session, test_user, now=NOW + timedelta(seconds=1)
    )
    with pytest.raises(MfaOtpRejected):
        await otp_service.verify(
            db_session,
            challenge_token=first.challenge_token,
            code=second.otp,
            user_id=test_user.id,
            flow="login",
            session_identifier=SESSION,
            client_fingerprint=FINGERPRINT,
            client_ip=IP,
            now=NOW + timedelta(seconds=2),
        )
    with pytest.raises(MfaOtpRejected):
        await otp_service.verify(
            db_session,
            challenge_token=second.challenge_token,
            code=first.otp,
            user_id=test_user.id,
            flow="login",
            session_identifier=SESSION,
            client_fingerprint=FINGERPRINT,
            client_ip=IP,
            now=NOW + timedelta(seconds=2),
        )


@pytest.mark.asyncio
async def test_delivery_tamper_is_generic_and_success_retry_is_idempotent(
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
) -> None:
    tampered_issue = await _issue(otp_service, db_session, test_user)
    tampered = (
        await db_session.execute(
            select(MfaEmailDelivery).where(
                MfaEmailDelivery.challenge_id == tampered_issue.challenge_id
            )
        )
    ).scalar_one()
    assert tampered.envelope_ciphertext is not None
    tampered.envelope_ciphertext = (
        bytes([tampered.envelope_ciphertext[0] ^ 1]) + tampered.envelope_ciphertext[1:]
    )
    with pytest.raises(MfaDeliveryError, match="MFA delivery failed"):
        await otp_service.deliver(
            db_session, delivery_id=tampered.id, sender=RecordingSender(), now=NOW
        )

    clean_issue = await _issue(
        otp_service, db_session, test_user, now=NOW + timedelta(seconds=2)
    )
    clean = (
        await db_session.execute(
            select(MfaEmailDelivery).where(
                MfaEmailDelivery.challenge_id == clean_issue.challenge_id
            )
        )
    ).scalar_one()
    sender = RecordingSender()
    await otp_service.deliver(db_session, delivery_id=clean.id, sender=sender, now=NOW)
    await otp_service.deliver(db_session, delivery_id=clean.id, sender=sender, now=NOW)
    assert len(sender.messages) == 1
    assert sender.messages[0]["message_id"] == clean.message_id


@pytest.mark.asyncio
@pytest.mark.parametrize("flow", ["email_verification", "email_mfa_enablement"])
async def test_recovery_code_is_rejected_for_email_only_flows(
    flow: str,
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
) -> None:
    test_user.email_verified_at = NOW - timedelta(days=1)
    await db_session.flush()
    issued = await otp_service.issue(
        db_session,
        user_id=test_user.id,
        expected_mfa_epoch=int(test_user.mfa_epoch or 0),
        flow=flow,
        session_identifier=SESSION,
        client_fingerprint=FINGERPRINT,
        client_ip=IP,
        locale="en",
        now=NOW,
    )
    with (
        patch(
            "app.auth.mfa.recovery.verify_recovery_code",
            AsyncMock(return_value=True),
        ) as verify_recovery,
        pytest.raises(MfaOtpRejected),
    ):
        await otp_service.consume_recovery_opaque(
            db_session,
            challenge_token=issued.challenge_token,
            code="RECOVERY-CODE",
            client_fingerprint=FINGERPRINT,
            client_ip=IP,
            login_session_identifier=None,
            active_session_identifier=SESSION,
            now=NOW,
        )

    verify_recovery.assert_not_awaited()


@pytest.mark.asyncio
async def test_recovery_opaque_uses_utc_for_default_consumption_time(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = EmailOtpService(
        hmac_keys={"active": b"h" * 32},
        active_hmac_key_id="active",
        delivery_keks={"active": b"k" * 32},
        active_kek_id="active",
        rate_limiter=RecordingRateLimiter(),
    )
    user = SimpleNamespace(id=uuid.uuid4(), email="student@example.edu")
    challenge = SimpleNamespace(
        id=uuid.uuid4(),
        user_id=user.id,
        payload={"mfa_epoch": 0},
        flow="step_up",
        method=MFA_METHOD_EMAIL_OTP,
        session_identifier=SESSION,
        client_fingerprint=FINGERPRINT,
        token_key_id="active",
        recipient_digest=service._recipient_digest(key_id="active", email=user.email),
        state=ChallengeState.PENDING,
        expires_at=NOW + timedelta(minutes=5),
        attempt_count=0,
        locked_at=None,
        consumed_at=None,
    )
    service._load_opaque_challenge = AsyncMock(return_value=challenge)  # type: ignore[method-assign]
    service._resolve_recipient = AsyncMock(return_value=(user, user.email))  # type: ignore[method-assign]
    service._load_bound_challenge = AsyncMock(return_value=challenge)  # type: ignore[method-assign]
    service._rate_limit = AsyncMock()  # type: ignore[method-assign]
    db = MagicMock()
    db.flush = AsyncMock()
    clock = MagicMock(wraps=datetime)
    clock.now.return_value = NOW
    monkeypatch.setattr(email_otp_module, "datetime", clock)

    with patch(
        "app.auth.mfa.recovery.verify_recovery_code",
        AsyncMock(return_value=True),
    ):
        consumed = await service.consume_recovery_opaque(
            db,
            challenge_token="opaque-token",
            code="RECOVERY-CODE",
            client_fingerprint=FINGERPRINT,
            client_ip=IP,
            login_session_identifier=None,
            active_session_identifier=SESSION,
        )

    assert consumed is challenge
    assert challenge.consumed_at == NOW
    clock.now.assert_called_once_with(UTC)


@pytest.mark.asyncio
async def test_leased_old_revision_is_shredded_and_retry_is_idempotent_without_smtp_send(
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
) -> None:
    issued = await _issue(otp_service, db_session, test_user)
    challenge = await db_session.get(MfaChallenge, issued.challenge_id)
    delivery = (
        await db_session.execute(
            select(MfaEmailDelivery).where(
                MfaEmailDelivery.challenge_id == issued.challenge_id
            )
        )
    ).scalar_one()
    assert challenge is not None
    challenge.revision = 2
    delivery.status = "sending"
    delivery.lease_token = "expired-lease"
    delivery.lease_expires_at = NOW - timedelta(seconds=1)
    await db_session.commit()

    sender = RecordingSender()
    await otp_service.deliver(
        db_session,
        delivery_id=delivery.id,
        sender=sender,
        now=NOW,
    )
    await db_session.refresh(delivery)

    assert sender.messages == []
    assert delivery.status == "cancelled"
    assert delivery.envelope_ciphertext is None
    assert delivery.wrapped_dek is None
    assert delivery.lease_token is None
    assert delivery.lease_expires_at is None
    assert delivery.shredded_at is not None
    assert delivery.shredded_at.replace(tzinfo=UTC) == NOW
    await otp_service.deliver(
        db_session,
        delivery_id=delivery.id,
        sender=sender,
        now=NOW + timedelta(seconds=1),
    )
    assert sender.messages == []


@pytest.mark.asyncio
async def test_delivery_rechecks_expiry_after_waiting_for_challenge_lock(
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    issued = await _issue(otp_service, db_session, test_user)
    challenge = await db_session.get(MfaChallenge, issued.challenge_id)
    delivery = (
        await db_session.execute(
            select(MfaEmailDelivery).where(
                MfaEmailDelivery.challenge_id == issued.challenge_id
            )
        )
    ).scalar_one()
    assert challenge is not None
    challenge.expires_at = NOW + timedelta(seconds=1)
    await db_session.commit()

    clock = MagicMock(wraps=datetime)
    clock.now.side_effect = [NOW, NOW + timedelta(seconds=2)]
    monkeypatch.setattr(email_otp_module, "datetime", clock)
    sender = RecordingSender()

    await otp_service.deliver(db_session, delivery_id=delivery.id, sender=sender)
    await db_session.refresh(delivery)

    assert clock.now.call_count == 2
    assert sender.messages == []
    assert delivery.status == "cancelled"
    assert delivery.envelope_ciphertext is None


def test_plaintext_otp_is_not_a_public_schema_field() -> None:
    from app.auth import schemas

    for schema_name in schemas.__all__:
        schema = getattr(schemas, schema_name)
        fields = getattr(schema, "model_fields", {})
        assert "otp" not in fields


def test_issue_and_resend_do_not_accept_a_caller_supplied_recipient() -> None:
    issue_parameters = inspect.signature(EmailOtpService.issue).parameters
    resend_parameters = inspect.signature(EmailOtpService.resend).parameters
    assert "email" not in issue_parameters
    assert "email" not in resend_parameters


@pytest.mark.asyncio
async def test_outbox_unknown_event_fails_closed_instead_of_marking_success() -> None:
    from app.models import StoredEvent
    from app.workers.outbox import OutboxWorker

    event = StoredEvent(
        event_type="unknown.security.event",
        aggregate_type="MfaChallenge",
        aggregate_id="unknown",
        payload={},
    )
    with patch("app.workers.outbox.logger.error") as log_error:
        with pytest.raises(RuntimeError, match="Unknown outbox event type"):
            await OutboxWorker()._dispatch_event(event)
    assert str(event.id) in " ".join(str(value) for value in log_error.call_args.args)
    assert event.error_count is None


async def _delivery_of(db: AsyncSession, issued: Any) -> MfaEmailDelivery:
    return (
        await db.execute(
            select(MfaEmailDelivery).where(
                MfaEmailDelivery.challenge_id == issued.challenge_id
            )
        )
    ).scalar_one()


_ID = "AAAAAAAAAAAAAAAAAAAAAA"
_SECRET = "a" * 32


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("token", "known", "error", "queries"),
    [
        ("", False, MfaOtpRejected, 0),
        (_ID + _SECRET, False, MfaOtpRejected, 0),
        (f".{_SECRET}", False, MfaOtpRejected, 0),
        (f"{_ID}.", False, MfaOtpRejected, 0),
        (f"{_ID}.{_SECRET[1:]}", False, MfaOtpRejected, 0),
        (f"a.b.{_SECRET}", False, MfaOtpRejected, 0),
        (f"{_ID[1:]}\u00e9.{_SECRET}", False, MfaOtpRejected, 0),
        (f"\u00e9{_SECRET}", False, MfaOtpRejected, 0),
        (f"{_ID}.{_SECRET}", False, MfaNotEmailChallenge, 1),
        (f"{_ID}.aaaa.{_SECRET}", False, MfaNotEmailChallenge, 1),
        (f"{_ID}..{_SECRET}", False, MfaNotEmailChallenge, 1),
        (f"{_ID}.\u00e9{_SECRET}", False, MfaNotEmailChallenge, 1),
        (f"{_ID}..{_SECRET}", True, MfaOtpRejected, 1),
        (f"{_ID}.\u00e9{_SECRET}", True, MfaOtpRejected, 1),
    ],
    ids=[
        "empty",
        "no-dot",
        "empty-id",
        "empty-secret",
        "short-secret",
        "dotted-bad-id",
        "non-ascii-id",
        "non-ascii-no-dot",
        "unknown-shortest",
        "unknown-dotted",
        "unknown-twice-dotted",
        "unknown-non-ascii",
        "known-twice-dotted",
        "known-non-ascii",
    ],
)
async def test_challenge_token_is_refused_by_its_shape_and_existence(
    token: str,
    known: bool,
    error: type[Exception],
    queries: int,
    otp_service: EmailOtpService,
) -> None:
    challenge = SimpleNamespace(
        id=uuid.UUID(int=1),
        user_id=uuid.UUID(int=2),
        flow="login",
        session_identifier=SESSION,
        client_fingerprint=FINGERPRINT,
        method=MFA_METHOD_EMAIL_OTP,
        revision=1,
        token_key_id="hmac-old",
    )
    challenge.token_digest = "0" * 64
    result = MagicMock()
    result.scalar_one_or_none.return_value = challenge if known else None
    db = MagicMock()
    db.execute = AsyncMock(return_value=result)

    with pytest.raises(MfaOtpRejected) as caught:
        await otp_service.verify_opaque(
            db,
            challenge_token=token,
            code="000000",
            client_fingerprint=FINGERPRINT,
            client_ip=IP,
            login_session_identifier=SESSION,
            now=NOW,
        )

    assert caught.type is error
    assert db.execute.await_count == queries


@pytest.mark.asyncio
async def test_delivery_counts_the_attempt_and_writes_in_the_requested_language(
    db_session: AsyncSession, test_user: User, otp_service: EmailOtpService
) -> None:
    issued = await _issue(otp_service, db_session, test_user, locale="ru")
    delivery = await _delivery_of(db_session, issued)
    sender = RecordingSender()

    await otp_service.deliver(
        db_session, delivery_id=delivery.id, sender=sender, now=NOW
    )
    await db_session.refresh(delivery)

    assert delivery.attempt_count == 1
    assert "Код подтверждения" in sender.messages[0]["plain"]


@pytest.mark.asyncio
async def test_challenge_issued_without_a_name_greets_nobody_by_name(
    db_session: AsyncSession, test_user: User, otp_service: EmailOtpService
) -> None:
    test_user.email_verified_at = NOW - timedelta(days=1)
    test_user.email_mfa_enabled_at = NOW - timedelta(hours=1)
    await db_session.flush()
    issued = await otp_service.issue(
        db_session,
        user_id=test_user.id,
        expected_mfa_epoch=int(test_user.mfa_epoch or 0),
        flow="login",
        session_identifier=SESSION,
        client_fingerprint=FINGERPRINT,
        client_ip=IP,
        locale="en",
        now=NOW,
    )
    delivery = await _delivery_of(db_session, issued)
    sender = RecordingSender()

    await otp_service.deliver(
        db_session, delivery_id=delivery.id, sender=sender, now=NOW
    )

    assert sender.messages[0]["plain"].splitlines()[0] == "Hello!"


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", [OSError, MfaDeliveryError])
async def test_failed_send_leaves_a_lease_taken_over_by_another_worker(
    failure: type[Exception],
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
) -> None:
    issued = await _issue(otp_service, db_session, test_user)
    delivery = await _delivery_of(db_session, issued)
    delivery_id = delivery.id

    class TakenOverSender:
        async def send(self, **_message: str) -> None:
            await db_session.execute(
                update(MfaEmailDelivery)
                .where(MfaEmailDelivery.id == delivery_id)
                .values(lease_token="other-worker")
            )
            raise failure()

    with pytest.raises(MfaDeliveryError):
        await otp_service.deliver(
            db_session, delivery_id=delivery_id, sender=TakenOverSender(), now=NOW
        )
    await db_session.refresh(delivery)

    assert delivery.status == "sending"
    assert delivery.lease_token == "other-worker"


@pytest.mark.asyncio
async def test_no_challenge_is_stored_when_its_code_digest_cannot_be_made(
    db_session: AsyncSession,
    test_user: User,
    otp_service: EmailOtpService,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_digest = otp_service._digest

    def failing_for_the_code(**arguments: Any) -> str:
        if arguments["purpose"] == "email-otp":
            raise MfaSecurityUnavailable()
        return real_digest(**arguments)

    monkeypatch.setattr(otp_service, "_digest", failing_for_the_code)

    with pytest.raises(MfaSecurityUnavailable):
        await _issue(otp_service, db_session, test_user)
    await db_session.flush()

    assert (await db_session.execute(select(MfaChallenge))).scalars().all() == []


@pytest.mark.asyncio
async def test_stored_challenge_without_a_code_digest_accepts_no_code(
    db_session: AsyncSession, test_user: User, otp_service: EmailOtpService
) -> None:
    issued = await _issue(otp_service, db_session, test_user)
    challenge = await db_session.get(MfaChallenge, issued.challenge_id)
    assert challenge is not None
    assert len(challenge.otp_digest or "") == 64
    challenge.otp_digest = None
    await db_session.flush()

    with pytest.raises(MfaOtpRejected):
        await otp_service.verify_opaque(
            db_session,
            challenge_token=issued.challenge_token,
            code=issued.otp,
            client_fingerprint=FINGERPRINT,
            client_ip=IP,
            login_session_identifier=SESSION,
            now=NOW,
        )
