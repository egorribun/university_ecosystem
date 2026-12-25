"""What each outcome of TOTP enrollment and verification leaves behind.

Errors in the language of the caller, rows, the account lock and the trace span.
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import unquote
from uuid import uuid4

import pyotp
import pytest
from fastapi import HTTPException
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)
from opentelemetry.trace import StatusCode
from sqlalchemy import String, event, literal, select, update
from sqlalchemy.orm.attributes import set_committed_value

from app.auth.mfa import challenge as challenge_module
from app.auth.mfa import totp
from app.core.config import settings
from app.core.localization import translate
from app.core.ratelimit.strategies.memory import MemorySlidingWindowStrategy
from app.models import MfaChallenge, MfaTotpEnrollment, TrustedDevice, User
from app.models.auth import ChallengeState
from app.utils import encryption
from tests.helpers.log_events import captured_log_events

_FINGERPRINT = "c" * 64
_FLOW = "totp-outcomes"
_NOW = 2_000_000_000


@pytest.fixture(autouse=True)
def fixed_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(totp.time, "time", lambda: _NOW)


@pytest.fixture
def spans(monkeypatch: pytest.MonkeyPatch) -> Iterator[InMemorySpanExporter]:
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    monkeypatch.setattr(totp, "_tracer", provider.get_tracer(__name__))
    yield exporter
    provider.shutdown()


@pytest.fixture
def locked(db_session) -> Iterator[defaultdict[type, list[list[Any]]]]:
    """Per model, the rows that every locking read returned."""
    seen: defaultdict[type, list[list[Any]]] = defaultdict(list)

    def record(state: Any) -> Any:
        statement = state.statement
        if not (state.is_select and statement._for_update_arg is not None):
            return None
        frozen = state.invoke_statement().freeze()
        entity = statement.column_descriptions[0]["entity"]
        seen[entity].append([row[0].id for row in frozen().all()])
        return frozen()

    event.listen(db_session.sync_session, "do_orm_execute", record)
    yield seen
    event.remove(db_session.sync_session, "do_orm_execute", record)


def _span(exporter: InMemorySpanExporter, name: str) -> Any:
    (span,) = [item for item in exporter.get_finished_spans() if item.name == name]
    return span


def _wrong_code(secret: str) -> str:
    valid = {pyotp.TOTP(secret).at(_NOW + step * 30) for step in range(-2, 3)}
    return next(code for code in ("000000", "111111", "222222") if code not in valid)


async def _enrollment(
    db_session, user: User, *, confirmed: bool = True, label: str | None = None
) -> MfaTotpEnrollment:
    row = MfaTotpEnrollment(
        user_id=user.id,
        secret=pyotp.random_base32(),
        label=label,
        is_active=confirmed,
        confirmed_at=datetime.now(UTC) if confirmed else None,
    )
    db_session.add(row)
    await db_session.flush()
    return row


async def _blank_secret(db_session, row: MfaTotpEnrollment) -> None:
    """An empty legacy ciphertext: the column is filled but cannot be read."""
    await db_session.execute(
        update(MfaTotpEnrollment)
        .where(MfaTotpEnrollment.id == row.id)
        .values(secret=literal("", type_=String()))
        .execution_options(synchronize_session=False)
    )
    await db_session.refresh(row)


async def _challenge(db_session, user: User) -> str:
    issued = await totp.start_totp_verification(
        db_session,
        user=user,
        flow="login",
        session_identifier=_FLOW,
        client_fingerprint=_FINGERPRINT,
    )
    return issued.challenge_token


async def _verify(db_session, user: User, code: str, token: str, **extra: Any) -> Any:
    return await totp.verify_totp_for_user(
        db_session,
        user=user,
        code=code,
        challenge_token=token,
        client_fingerprint=_FINGERPRINT,
        login_session_identifier=_FLOW,
        **extra,
    )


async def _row(db_session, token_user: User) -> MfaChallenge:
    return await db_session.scalar(
        select(MfaChallenge)
        .where(MfaChallenge.user_id == token_user.id)
        .execution_options(populate_existing=True)
    )


def _outcome(user: User, result: str) -> dict[str, str]:
    return {"user.id": str(user.id), "mfa.method": "totp", "mfa.result": result}


@pytest.mark.asyncio
async def test_a_right_code_consumes_the_challenge_and_marks_the_code_used(
    db_session, user_factory, spans, locked
) -> None:
    user = await user_factory()
    enrollment = await _enrollment(db_session, user)
    token = await _challenge(db_session, user)
    code = pyotp.TOTP(enrollment.secret).at(_NOW)

    accepted, challenge = await _verify(db_session, user, code, token)

    assert accepted.id == enrollment.id
    assert accepted.last_used_timecode == _NOW // 30
    assert len(accepted.last_used_code_hash) == 64
    assert code not in accepted.last_used_code_hash
    assert accepted.last_used_at is not None
    assert challenge.state == ChallengeState.CONSUMED
    assert (await _row(db_session, user)).consumed_at is not None
    assert locked[User] == [[user.id]]
    assert locked[MfaChallenge] == [[challenge.id]]
    span = _span(spans, "mfa.totp.verify")
    assert dict(span.attributes) == _outcome(user, "success")
    assert span.status.status_code is StatusCode.OK


@pytest.mark.asyncio
async def test_the_mark_of_a_used_code_differs_between_accounts(
    db_session, user_factory
) -> None:
    marks = []
    secret = pyotp.random_base32()
    for _ in range(2):
        user = await user_factory()
        enrollment = await _enrollment(db_session, user)
        enrollment.secret = secret
        await db_session.flush()
        token = await _challenge(db_session, user)
        accepted, _challenge_row = await _verify(
            db_session, user, pyotp.TOTP(secret).at(_NOW), token
        )
        marks.append(accepted.last_used_code_hash)

    assert marks[0] != marks[1]


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", [None, "ru"])
async def test_a_wrong_code_is_counted_and_answered_in_the_callers_language(
    db_session, user_factory, spans, locale: str | None
) -> None:
    user = await user_factory()
    enrollment = await _enrollment(db_session, user)
    token = await _challenge(db_session, user)

    with pytest.raises(HTTPException) as rejected:
        await _verify(
            db_session, user, _wrong_code(enrollment.secret), token, locale=locale
        )

    assert rejected.value.status_code == 400
    assert rejected.value.detail == translate(
        "errors.mfa.invalid_code", locale=locale or "en"
    )
    assert (await _row(db_session, user)).attempt_count == 1
    span = _span(spans, "mfa.totp.verify")
    assert dict(span.attributes) == _outcome(user, "invalid_code")
    assert span.status.status_code is StatusCode.ERROR


@pytest.mark.asyncio
async def test_a_code_used_once_is_refused_the_second_time(
    db_session, user_factory, spans
) -> None:
    user = await user_factory()
    enrollment = await _enrollment(db_session, user)
    code = pyotp.TOTP(enrollment.secret).at(_NOW)
    await _verify(db_session, user, code, await _challenge(db_session, user))
    spans.clear()
    token = await _challenge(db_session, user)

    with pytest.raises(HTTPException) as rejected:
        await _verify(db_session, user, code, token, locale="ru")

    assert rejected.value.detail == translate(
        "errors.mfa.code_already_used", locale="ru"
    )
    span = _span(spans, "mfa.totp.verify")
    assert dict(span.attributes) == _outcome(user, "code_already_used")
    assert span.status.status_code is StatusCode.ERROR


@pytest.mark.asyncio
async def test_an_account_without_a_confirmed_factor_is_refused(
    db_session, user_factory, spans
) -> None:
    user = await user_factory()
    await _enrollment(db_session, user, confirmed=False)

    with pytest.raises(HTTPException) as rejected:
        await _verify(db_session, user, "000000", "unused", locale="ru")

    assert rejected.value.detail == translate("errors.mfa.no_enrollment", locale="ru")
    span = _span(spans, "mfa.totp.verify")
    assert dict(span.attributes) == _outcome(user, "no_enrollment")
    assert span.status.status_code is StatusCode.ERROR


@pytest.mark.asyncio
async def test_verification_without_a_challenge_is_a_programming_error(
    db_session, user_factory, spans
) -> None:
    user = await user_factory()
    enrollment = await _enrollment(db_session, user)

    with pytest.raises(ValueError) as raised:
        await totp.verify_totp_for_user(
            db_session, user=user, code=pyotp.TOTP(enrollment.secret).at(_NOW)
        )

    assert str(raised.value) == (
        "challenge_token is required for TOTP verification "
        "(prevents replay attacks within the 90-second TOTP window). "
        "Call issue_challenge() first and pass the resulting token."
    )
    assert _span(spans, "mfa.totp.verify").status.status_code is StatusCode.ERROR


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "change", ["type", "owner", "session"], ids=["type", "owner", "session"]
)
async def test_a_challenge_that_is_not_for_this_check_is_refused(
    db_session, user_factory, spans, change: str
) -> None:
    user = await user_factory()
    enrollment = await _enrollment(db_session, user)
    await _challenge(db_session, user)
    challenge = await _row(db_session, user)
    session_id = uuid4() if change == "session" else None
    if change == "type":
        challenge.challenge_type = "email-otp-verify"
    if change == "owner":
        challenge.user_id = (await user_factory()).id

    with pytest.raises(HTTPException) as rejected:
        await totp.verify_totp_for_user(
            db_session,
            user=user,
            code=pyotp.TOTP(enrollment.secret).at(_NOW),
            challenge=challenge,
            session_id=session_id,
            client_fingerprint=_FINGERPRINT,
            login_session_identifier=_FLOW,
            locale="ru",
        )

    assert rejected.value.status_code == 400
    assert rejected.value.detail == translate(
        "errors.mfa.invalid_challenge", locale="ru"
    )
    span = _span(spans, "mfa.totp.verify")
    assert dict(span.attributes) == _outcome(user, "invalid_code")


@pytest.mark.asyncio
async def test_a_challenge_at_its_limit_is_locked(db_session, user_factory) -> None:
    user = await user_factory()
    enrollment = await _enrollment(db_session, user)
    token = await _challenge(db_session, user)
    challenge = await _row(db_session, user)
    challenge.attempt_count = settings.mfa_totp_attempt_limit
    await db_session.flush()

    with pytest.raises(HTTPException) as rejected:
        await _verify(
            db_session,
            user,
            pyotp.TOTP(enrollment.secret).at(_NOW),
            token,
            locale="ru",
        )

    assert rejected.value.status_code == 429
    assert rejected.value.detail == translate(
        "errors.auth.mfa_challenge_locked", locale="ru"
    )
    assert challenge.state == ChallengeState.LOCKED


@pytest.mark.asyncio
async def test_a_spent_account_budget_is_answered_in_the_callers_language(
    db_session, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    monkeypatch.setattr(settings, "rate_limit_storage_backend", "memory")
    monkeypatch.setattr(settings, "mfa_totp_attempt_limit", 1)
    user = await user_factory()
    enrollment = await _enrollment(db_session, user)
    wrong = _wrong_code(enrollment.secret)
    with pytest.raises(HTTPException):
        await _verify(db_session, user, wrong, await _challenge(db_session, user))
    token = await _challenge(db_session, user)

    with pytest.raises(HTTPException) as blocked:
        await _verify(db_session, user, wrong, token, locale="ru")

    assert blocked.value.status_code == 429
    assert blocked.value.detail == translate("errors.rate_limit.generic", locale="ru")
    with pytest.raises(HTTPException) as still_blocked:
        await _verify(db_session, user, pyotp.TOTP(enrollment.secret).at(_NOW), token)

    assert still_blocked.value.status_code == 429
    await db_session.refresh(enrollment)
    assert enrollment.last_used_timecode is None
    consumed = await db_session.scalars(
        select(MfaChallenge.consumed_at).where(MfaChallenge.user_id == user.id)
    )
    assert list(consumed) == [None, None]
    other = await user_factory()
    theirs = await _enrollment(db_session, other)
    accepted, _used = await _verify(
        db_session,
        other,
        pyotp.TOTP(theirs.secret).at(_NOW),
        await _challenge(db_session, other),
    )
    assert accepted.id == theirs.id


@pytest.mark.asyncio
async def test_the_first_of_two_matching_factors_is_the_one_used(
    db_session, user_factory
) -> None:
    user = await user_factory()
    first = await _enrollment(db_session, user)
    second = await _enrollment(db_session, user)
    second.secret = first.secret
    await db_session.flush()
    token = await _challenge(db_session, user)

    await _verify(db_session, user, pyotp.TOTP(first.secret).at(_NOW), token)

    await db_session.refresh(first)
    await db_session.refresh(second)
    assert first.last_used_timecode == _NOW // 30
    assert second.last_used_timecode is None


async def _device(db_session, user: User) -> None:
    db_session.add(
        TrustedDevice(
            user_id=user.id,
            token_hash=uuid4().hex,
            token_key_id="k1",
            binding_digest="d" * 64,
            expires_at=datetime.now(UTC) + timedelta(days=1),
        )
    )
    await db_session.flush()


@pytest.mark.asyncio
@pytest.mark.parametrize("epoch", [0, 4])
async def test_confirming_advances_the_epoch_and_forgets_only_own_devices(
    db_session, user_factory, spans, locked, epoch: int
) -> None:
    user = await user_factory()
    other = await user_factory()
    user.mfa_epoch = epoch
    await _device(db_session, user)
    await _device(db_session, other)
    enrollment = await _enrollment(db_session, user, confirmed=False)

    confirmed = await totp.complete_totp_enrollment(
        db_session,
        enrollment=enrollment,
        code=pyotp.TOTP(enrollment.secret).at(_NOW),
        locale="en",
    )

    assert confirmed.is_active is True
    assert confirmed.confirmed_at is not None
    assert user.mfa_epoch == epoch + 1
    owners = (await db_session.scalars(select(TrustedDevice.user_id))).all()
    assert list(owners) == [other.id]
    assert locked[User] == [[user.id]]
    assert locked[MfaTotpEnrollment] == [[enrollment.id]]
    span = _span(spans, "mfa.totp.enroll.complete")
    assert dict(span.attributes) == {"mfa.method": "totp", "mfa.result": "success"}
    assert span.status.status_code is StatusCode.OK


@pytest.mark.asyncio
async def test_a_wrong_confirmation_code_changes_nothing(
    db_session, user_factory, spans
) -> None:
    user = await user_factory()
    await _device(db_session, user)
    enrollment = await _enrollment(db_session, user, confirmed=False)

    with pytest.raises(HTTPException) as rejected:
        await totp.complete_totp_enrollment(
            db_session,
            enrollment=enrollment,
            code=_wrong_code(enrollment.secret),
            locale="ru",
        )

    assert rejected.value.detail == translate("errors.mfa.invalid_code", locale="ru")
    assert enrollment.is_active is False
    assert len((await db_session.scalars(select(TrustedDevice.id))).all()) == 1
    span = _span(spans, "mfa.totp.enroll.complete")
    assert dict(span.attributes) == {
        "mfa.method": "totp",
        "mfa.result": "invalid_code",
    }
    assert span.status.status_code is StatusCode.ERROR


async def _unusable_secret(
    db_session,
    monkeypatch: pytest.MonkeyPatch,
    row: MfaTotpEnrollment,
    kind: str,
) -> str:
    """Make the stored secret unusable and return the code an empty key gives."""
    empty_key_code = pyotp.TOTP("").at(_NOW)
    if kind == "unreadable":
        await _blank_secret(db_session, row)
        assert row.secret is None
    else:
        monkeypatch.setattr(encryption, "decrypt_totp_string", lambda _value: "")
        await db_session.refresh(row)
        assert row.secret == ""
    return empty_key_code


_UNUSABLE = pytest.mark.parametrize("kind", ["unreadable", "empty"])


@_UNUSABLE
@pytest.mark.asyncio
async def test_an_unusable_secret_cannot_be_confirmed(
    db_session, user_factory, spans, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    user = await user_factory()
    enrollment = await _enrollment(db_session, user, confirmed=False)
    code = await _unusable_secret(db_session, monkeypatch, enrollment, kind)

    with captured_log_events(totp) as events, pytest.raises(HTTPException) as rejected:
        await totp.complete_totp_enrollment(
            db_session, enrollment=enrollment, code=code, locale="ru"
        )

    assert rejected.value.detail == translate("errors.mfa.invalid_code", locale="ru")
    assert enrollment.is_active is False
    span = _span(spans, "mfa.totp.enroll.complete")
    assert span.attributes["mfa.result"] == "invalid_code"
    assert events == [
        {
            "event": "Cannot complete TOTP enrollment: decryption failed",
            "log_level": "warning",
            "extra": {
                "event": "mfa.totp.enroll_failed",
                "reason": "decryption_failed",
            },
        }
    ]


@_UNUSABLE
@pytest.mark.asyncio
async def test_an_unusable_secret_accepts_no_code_at_sign_in(
    db_session, user_factory, spans, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    user = await user_factory()
    enrollment = await _enrollment(db_session, user)
    token = await _challenge(db_session, user)
    code = await _unusable_secret(db_session, monkeypatch, enrollment, kind)

    with captured_log_events(totp) as events, pytest.raises(HTTPException) as rejected:
        await _verify(db_session, user, code, token, locale="ru")

    assert rejected.value.detail == translate("errors.mfa.invalid_code", locale="ru")
    assert _span(spans, "mfa.totp.verify").attributes["mfa.result"] == "invalid_code"
    assert {
        "event": "Skipping TOTP enrollment: decryption failed",
        "log_level": "warning",
        "extra": {
            "event": "mfa.totp.enrollment_skipped",
            "reason": "decryption_failed",
        },
    } in events


@pytest.mark.asyncio
async def test_a_missing_enrollment_cannot_be_confirmed(
    db_session, user_factory
) -> None:
    user = await user_factory()
    unsaved = MfaTotpEnrollment(id=uuid4(), user_id=user.id, secret="A" * 32)

    with pytest.raises(HTTPException) as rejected:
        await totp.complete_totp_enrollment(
            db_session, enrollment=unsaved, code="000000", locale="ru"
        )

    assert rejected.value.detail == translate("errors.mfa.no_enrollment", locale="ru")


@pytest.mark.asyncio
async def test_a_second_factor_cannot_be_confirmed(db_session, user_factory) -> None:
    user = await user_factory()
    await _enrollment(db_session, user)
    pending = await _enrollment(db_session, user, confirmed=False)

    with pytest.raises(HTTPException) as rejected:
        await totp.complete_totp_enrollment(
            db_session,
            enrollment=pending,
            code=pyotp.TOTP(pending.secret).at(_NOW),
            locale="ru",
        )

    assert rejected.value.status_code == 400
    assert rejected.value.detail == translate(
        "errors.mfa.totp_limit_reached", locale="ru"
    )


@pytest.mark.asyncio
async def test_starting_creates_one_pending_factor_under_the_account_lock(
    db_session, user_factory, locked
) -> None:
    user = await user_factory()

    enrollment, secret, url = await totp.start_totp_enrollment(
        db_session, user=user, locale="en"
    )

    assert locked[User] == [[user.id]]
    assert enrollment.user_id == user.id
    assert enrollment.label == user.email
    assert enrollment.is_active is False
    assert secret == enrollment.secret
    assert user.email in unquote(url)
    assert f"secret={secret}" in url


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "ru"])
async def test_a_pending_factor_is_not_replaced_unless_asked(
    db_session, user_factory, locale: str
) -> None:
    user = await user_factory()
    await _enrollment(db_session, user, confirmed=False)

    with pytest.raises(HTTPException) as rejected:
        await totp.start_totp_enrollment(db_session, user=user, locale=locale)

    assert rejected.value.detail == translate(
        "errors.mfa.totp_enrollment_pending", locale=locale
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("stored", "given", "kept", "shown"),
    [
        ("Old phone", None, "Old phone", "Old phone"),
        ("Old phone", "New phone", "New phone", "New phone"),
        (None, None, None, None),
    ],
    ids=["kept", "renamed", "unnamed"],
)
async def test_a_pending_factor_is_reused_with_its_secret(
    db_session,
    user_factory,
    stored: str | None,
    given: str | None,
    kept: str | None,
    shown: str | None,
) -> None:
    user = await user_factory()
    pending = await _enrollment(db_session, user, confirmed=False, label=stored)

    reused, secret, url = await totp.start_totp_enrollment(
        db_session, user=user, label=given, reuse_existing=True, locale="en"
    )

    assert reused.id == pending.id
    assert secret == pending.secret
    assert reused.label == kept
    assert f":{shown or user.email}?" in unquote(url)
    assert f"secret={pending.secret}" in url


@pytest.mark.asyncio
async def test_the_newest_pending_factor_is_the_one_reused(
    db_session, user_factory
) -> None:
    user = await user_factory()
    rows = [await _enrollment(db_session, user, confirmed=False) for _ in range(3)]
    for row, day in zip(rows, (2, 3, 1), strict=True):
        row.created_at = datetime(2026, 1, day, tzinfo=UTC)
    await db_session.flush()

    reused, _secret, _url = await totp.start_totp_enrollment(
        db_session, user=user, reuse_existing=True, locale="en"
    )

    assert reused.id == rows[1].id


@pytest.mark.asyncio
async def test_a_confirmed_factor_blocks_a_new_one(db_session, user_factory) -> None:
    user = await user_factory()
    await _enrollment(db_session, user)

    with pytest.raises(HTTPException) as rejected:
        await totp.start_totp_enrollment(db_session, user=user, locale="ru")

    assert rejected.value.status_code == 400
    assert rejected.value.detail == translate(
        "errors.mfa.totp_limit_reached", locale="ru"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("token", [None, "not-a-challenge"])
async def test_a_challenge_given_by_the_caller_is_the_one_checked(
    db_session, user_factory, token: str | None
) -> None:
    user = await user_factory()
    enrollment = await _enrollment(db_session, user)
    await _challenge(db_session, user)
    challenge = await _row(db_session, user)

    _accepted, used = await totp.verify_totp_for_user(
        db_session,
        user=user,
        code=pyotp.TOTP(enrollment.secret).at(_NOW),
        challenge_token=token,
        challenge=challenge,
        client_fingerprint=_FINGERPRINT,
        login_session_identifier=_FLOW,
    )

    assert used is challenge
    assert challenge.state == ChallengeState.CONSUMED


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["unknown", "another account", "another session"])
async def test_a_token_that_finds_no_challenge_of_the_caller_loads_nothing(
    db_session, user_factory, spans, case: str
) -> None:
    user = await user_factory()
    enrollment = await _enrollment(db_session, user)
    token = await _challenge(db_session, user)
    if case == "unknown":
        token = "not-a-challenge"
    if case == "another account":
        other = await user_factory()
        token = await _challenge(db_session, other)

    with pytest.raises(HTTPException) as rejected:
        await _verify(
            db_session,
            user,
            pyotp.TOTP(enrollment.secret).at(_NOW),
            token,
            session_id=uuid4() if case == "another session" else None,
            locale="ru",
        )

    assert rejected.value.detail == translate(
        "errors.mfa.invalid_challenge", locale="ru"
    )
    span = _span(spans, "mfa.totp.verify")
    assert dict(span.attributes) == {"user.id": str(user.id), "mfa.method": "totp"}


@pytest.mark.asyncio
async def test_a_step_up_challenge_is_bound_to_the_active_session(
    db_session, user_factory
) -> None:
    user = await user_factory()
    enrollment = await _enrollment(db_session, user)
    issued = await totp.start_totp_verification(
        db_session,
        user=user,
        flow="step_up",
        session_identifier=_FLOW,
        client_fingerprint=_FINGERPRINT,
    )

    accepted, _used = await totp.verify_totp_for_user(
        db_session,
        user=user,
        code=pyotp.TOTP(enrollment.secret).at(_NOW),
        challenge_token=issued.challenge_token,
        client_fingerprint=_FINGERPRINT,
        active_session_identifier=_FLOW,
    )

    assert accepted.id == enrollment.id


@pytest.mark.asyncio
async def test_a_challenge_of_another_client_is_refused(
    db_session, user_factory
) -> None:
    user = await user_factory()
    enrollment = await _enrollment(db_session, user)
    token = await _challenge(db_session, user)

    with pytest.raises(HTTPException) as rejected:
        await totp.verify_totp_for_user(
            db_session,
            user=user,
            code=pyotp.TOTP(enrollment.secret).at(_NOW),
            challenge_token=token,
            client_fingerprint="e" * 64,
            login_session_identifier=_FLOW,
            locale="ru",
        )

    assert rejected.value.detail == translate(
        "errors.mfa.invalid_challenge", locale="ru"
    )


@pytest.mark.asyncio
async def test_the_accepted_factor_is_read_again_from_the_database(
    db_session, user_factory
) -> None:
    user = await user_factory()
    enrollment = await _enrollment(db_session, user, label="Phone")
    token = await _challenge(db_session, user)
    set_committed_value(enrollment, "label", "stale")

    accepted, _used = await _verify(
        db_session, user, pyotp.TOTP(enrollment.secret).at(_NOW), token
    )

    assert accepted.label == "Phone"


@pytest.mark.asyncio
async def test_a_challenge_of_a_session_is_accepted_for_that_session(
    db_session, user_factory
) -> None:
    user = await user_factory()
    enrollment = await _enrollment(db_session, user)
    code = pyotp.TOTP(enrollment.secret).at(_NOW)
    await _challenge(db_session, user)
    challenge = await _row(db_session, user)
    session_id = uuid4()
    set_committed_value(challenge, "session_id", session_id)

    accepted, _used = await totp.verify_totp_for_user(
        db_session,
        user=user,
        code=code,
        challenge=challenge,
        session_id=session_id,
        client_fingerprint=_FINGERPRINT,
        login_session_identifier=_FLOW,
    )

    assert accepted.id == enrollment.id


@pytest.mark.asyncio
@pytest.mark.parametrize("own_limit", [1, None], ids=["own", "default"])
async def test_the_attempt_limit_of_the_challenge_decides_the_lock(
    db_session, user_factory, own_limit: int | None
) -> None:
    user = await user_factory()
    enrollment = await _enrollment(db_session, user)
    token = await _challenge(db_session, user)
    challenge = await _row(db_session, user)
    payload = dict(challenge.payload or {})
    payload.pop("attempt_limit", None)
    if own_limit:
        payload["attempt_limit"] = own_limit
    challenge.payload = payload
    challenge.attempt_count = own_limit or settings.mfa_totp_attempt_limit
    await db_session.flush()

    with pytest.raises(HTTPException) as rejected:
        await _verify(db_session, user, pyotp.TOTP(enrollment.secret).at(_NOW), token)

    assert rejected.value.status_code == 429


@pytest.mark.asyncio
async def test_an_unreadable_factor_does_not_hide_the_next_one(
    db_session, user_factory
) -> None:
    user = await user_factory()
    broken = await _enrollment(db_session, user)
    readable = await _enrollment(db_session, user)
    code = pyotp.TOTP(readable.secret).at(_NOW)
    token = await _challenge(db_session, user)
    await _blank_secret(db_session, broken)

    accepted, _used = await _verify(db_session, user, code, token)

    assert accepted.id == readable.id


@pytest.mark.asyncio
async def test_a_revoked_enrollment_cannot_be_confirmed_from_a_stale_copy(
    db_session, user_factory
) -> None:
    user = await user_factory()
    enrollment = await _enrollment(db_session, user, confirmed=False)
    code = pyotp.TOTP(enrollment.secret).at(_NOW)
    enrollment.revoked_at = datetime.now(UTC)
    await db_session.flush()
    set_committed_value(enrollment, "revoked_at", None)

    with pytest.raises(HTTPException) as rejected:
        await totp.complete_totp_enrollment(
            db_session, enrollment=enrollment, code=code, locale="ru"
        )

    assert rejected.value.detail == translate("errors.mfa.no_enrollment", locale="ru")


@pytest.mark.asyncio
async def test_confirming_advances_the_epoch_stored_now(
    db_session, user_factory
) -> None:
    user = await user_factory()
    enrollment = await _enrollment(db_session, user, confirmed=False)
    await db_session.execute(
        update(User)
        .where(User.id == user.id)
        .values(mfa_epoch=7)
        .execution_options(synchronize_session=False)
    )

    await totp.complete_totp_enrollment(
        db_session,
        enrollment=enrollment,
        code=pyotp.TOTP(enrollment.secret).at(_NOW),
        locale="en",
    )

    assert user.mfa_epoch == 8


class _RecordingStrategy(MemorySlidingWindowStrategy):
    def __init__(self, keys: list[str]) -> None:
        super().__init__("mfa")
        self.keys = keys

    async def check(self, key: str, limit: int, window_seconds: int) -> Any:
        self.keys.append(key)
        return await super().check(key, limit, window_seconds)


@pytest.mark.asyncio
async def test_confirmation_guesses_have_a_budget_of_their_own(
    db_session, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    keys: list[str] = []
    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    monkeypatch.setattr(settings, "mfa_totp_attempt_limit", 1)
    monkeypatch.setattr(
        challenge_module,
        "get_default_strategy",
        lambda _namespace: _RecordingStrategy(keys),
    )
    user = await user_factory()
    enrollment = await _enrollment(db_session, user, confirmed=False)
    wrong = _wrong_code(enrollment.secret)
    with pytest.raises(HTTPException):
        await totp.complete_totp_enrollment(
            db_session, enrollment=enrollment, code=wrong, locale="en"
        )

    with pytest.raises(HTTPException) as blocked:
        await totp.complete_totp_enrollment(
            db_session, enrollment=enrollment, code=wrong, locale="ru"
        )

    assert blocked.value.status_code == 429
    assert blocked.value.detail == translate("errors.rate_limit.generic", locale="ru")
    assert set(keys) == {
        f"mfa:totp-enroll-attempts:{user.id}",
        f"mfa:totp-enroll-attempts-hourly:{user.id}",
    }


@pytest.mark.asyncio
async def test_the_wrong_code_that_reaches_the_limit_locks_the_challenge(
    db_session, user_factory
) -> None:
    user = await user_factory()
    enrollment = await _enrollment(db_session, user)
    token = await _challenge(db_session, user)
    challenge = await _row(db_session, user)
    challenge.attempt_count = settings.mfa_totp_attempt_limit - 1
    await db_session.flush()

    with pytest.raises(HTTPException) as rejected:
        await _verify(
            db_session, user, _wrong_code(enrollment.secret), token, locale="ru"
        )

    assert rejected.value.status_code == 429
    assert rejected.value.detail == translate(
        "errors.auth.mfa_challenge_locked", locale="ru"
    )
