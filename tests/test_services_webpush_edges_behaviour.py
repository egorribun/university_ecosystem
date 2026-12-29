"""Edge behaviours of Web Push transport, pool cleanup, and result persistence."""

from __future__ import annotations

import io
import threading
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta, timezone, tzinfo
from types import SimpleNamespace

import pytest
import requests
from requests.adapters import BaseAdapter
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

import app.services.webpush as webpush
from app.models import PushSubscription
from app.models.users import User
from app.services.webpush import (
    PushDeadlineExceeded,
    WebPushResult,
    coalesce_push_results,
    process_push_results,
)

UserFactory = Callable[..., Awaitable[User]]
SubscriptionFactory = Callable[..., Awaitable[PushSubscription]]

_PUSH_URL = "https://push.example.test/send"
_ALT_PUSH_URL = "https://push.example.test/different"
_OLD_TIME = datetime(2025, 1, 2, 3, 4, 5, tzinfo=UTC)
_OLD_TIME_NAIVE = datetime(2025, 1, 2, 3, 4, 5)
_NEW_TIME_NAIVE = datetime(2031, 6, 7, 8, 9, 10)
_MAX_BINDING_VERSION = 2**63 - 1


class _FixedClockDatetime(datetime):
    """Fixed UTC instant with a +3h local offset to distinguish naive now() calls."""

    INSTANT = datetime(2031, 6, 7, 8, 9, 10, tzinfo=UTC)

    @classmethod
    def now(cls, tz: tzinfo | None = None) -> datetime:
        if tz is None:
            return cls.INSTANT.astimezone(timezone(timedelta(hours=3))).replace(
                tzinfo=None
            )
        return cls.INSTANT.astimezone(tz)


class _RecordingAdapter(BaseAdapter):
    """Requests adapter that records outgoing transport arguments without I/O."""

    def __init__(
        self,
        *,
        response_factory: Callable[[requests.PreparedRequest], requests.Response]
        | None = None,
        error_factory: Callable[[requests.PreparedRequest], BaseException]
        | None = None,
    ) -> None:
        super().__init__()
        self._response_factory = response_factory
        self._error_factory = error_factory
        self.calls: list[dict[str, object]] = []
        self.opened_raws: list[io.BytesIO] = []

    def send(
        self,
        request: requests.PreparedRequest,
        stream: bool = False,
        timeout: float | tuple[float, float] | tuple[float, None] | None = None,
        verify: bool | str = True,
        cert: bytes | str | tuple[bytes | str, bytes | str] | None = None,
        proxies: Mapping[str, str] | None = None,
    ) -> requests.Response:
        self.calls.append(
            {
                "method": request.method,
                "url": request.url,
                "stream": stream,
                "timeout": timeout,
            }
        )
        if self._error_factory is not None:
            raise self._error_factory(request)
        if self._response_factory is not None:
            response = self._response_factory(request)
        else:
            response = requests.Response()
            response.status_code = 201
            response.url = request.url or ""
            response.raw = io.BytesIO(b"unread-response-body")
        if isinstance(response.raw, io.BytesIO):
            self.opened_raws.append(response.raw)
        return response

    def close(self) -> None:
        pass


def _bind_session(monkeypatch: pytest.MonkeyPatch, db_session: AsyncSession) -> None:
    @asynccontextmanager
    async def _session_context() -> AsyncIterator[AsyncSession]:
        yield db_session

    monkeypatch.setattr(webpush, "async_session", _session_context)


async def _create_subscription(
    push_subscription_factory: SubscriptionFactory,
    user_id: uuid.UUID,
    *,
    binding_version: int | None,
    last_seen_at: datetime | None,
) -> tuple[uuid.UUID, str]:
    sub = await push_subscription_factory(
        user_id=user_id,
        binding_version=binding_version,
        last_seen_at=last_seen_at,
    )
    return sub.id, sub.endpoint


async def _fetch_subscription(
    db_session: AsyncSession, subscription_id: uuid.UUID
) -> PushSubscription | None:
    return (
        await db_session.execute(
            select(PushSubscription)
            .where(PushSubscription.id == subscription_id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()


def _raw_result(
    *,
    subscription_id: object,
    endpoint: object,
    user_id: object,
    status: object,
    status_code: int | None = None,
    error: str | None = None,
    binding_version: object = None,
    outcome_unknown: bool = False,
) -> WebPushResult:
    return WebPushResult(
        subscription_id=subscription_id,
        endpoint=endpoint,
        user_id=user_id,
        status=status,
        status_code=status_code,
        error=error,
        _binding_version=binding_version,
        outcome_unknown=outcome_unknown,
    )


def _set_monotonic(monkeypatch: pytest.MonkeyPatch, start: float) -> list[float]:
    clock = [start]
    monkeypatch.setattr(webpush, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    return clock


# ── _NoRedirectWebPushSession.request ────────────────────────────────────────


@pytest.mark.parametrize(
    ("given_timeout", "session_ends_at"),
    [
        (0, None),
        (0.0, None),
        (-2.5, None),
        (None, 100.0),
        (30.0, 99.5),
        (0, 120.0),
    ],
)
def test_request_refuses_exhausted_deadline_without_sending(
    monkeypatch: pytest.MonkeyPatch,
    given_timeout: float | None,
    session_ends_at: float | None,
) -> None:
    _set_monotonic(monkeypatch, 100.0)
    adapter = _RecordingAdapter()
    with webpush._NoRedirectWebPushSession() as session:
        session.mount("https://", adapter)
        session.ends_at = session_ends_at

        with pytest.raises(PushDeadlineExceeded) as exc_info:
            if given_timeout is None:
                session.post(_PUSH_URL, data=b"payload")
            else:
                session.post(_PUSH_URL, data=b"payload", timeout=given_timeout)

    assert exc_info.value.request_sent is False
    assert adapter.calls == []


@pytest.mark.parametrize(
    ("given_timeout", "session_ends_at", "expected_timeout"),
    [
        (None, None, 10.0),
        (25.0, None, 10.0),
        (3.5, None, 3.5),
        (4, None, 4.0),
        (3.5, 101.25, 1.25),
        (3.5, 120.0, 3.5),
        (None, 104.0, 4.0),
        ("not-a-number", None, 10.0),
    ],
)
def test_request_forwards_bounded_timeout_and_suppresses_body(
    monkeypatch: pytest.MonkeyPatch,
    given_timeout: object,
    session_ends_at: float | None,
    expected_timeout: float,
) -> None:
    _set_monotonic(monkeypatch, 100.0)
    adapter = _RecordingAdapter()
    with webpush._NoRedirectWebPushSession() as session:
        session.mount("https://", adapter)
        session.ends_at = session_ends_at

        if given_timeout is None:
            response = session.post(_PUSH_URL, data=b"payload")
        else:
            response = session.post(_PUSH_URL, data=b"payload", timeout=given_timeout)

    assert len(adapter.calls) == 1
    recorded = adapter.calls[0]
    assert recorded["method"] == "POST"
    assert recorded["url"] == _PUSH_URL
    assert recorded["stream"] is True
    assert recorded["timeout"] == expected_timeout
    assert response.status_code == 201
    assert response.content == b""
    assert adapter.opened_raws[0].closed is True


def test_request_returns_redirect_without_following(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _set_monotonic(monkeypatch, 100.0)

    def redirect_response(request: requests.PreparedRequest) -> requests.Response:
        response = requests.Response()
        response.status_code = 307
        response.url = request.url or ""
        response.headers["Location"] = "https://other.example.test/next"
        response.raw = io.BytesIO(b"redirect-body")
        return response

    adapter = _RecordingAdapter(response_factory=redirect_response)
    with webpush._NoRedirectWebPushSession() as session:
        session.mount("https://", adapter)
        response = session.post(
            _PUSH_URL, data=b"payload", allow_redirects=True, timeout=5.0
        )

    assert response.status_code == 307
    assert len(adapter.calls) == 1
    assert response.content == b""
    assert adapter.opened_raws[0].closed is True


def test_request_wraps_timeout_and_expired_errors_only(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = _set_monotonic(monkeypatch, 100.0)
    timeout_adapter = _RecordingAdapter(
        error_factory=lambda _req: requests.exceptions.ReadTimeout("slow")
    )
    with webpush._NoRedirectWebPushSession() as session:
        session.mount("https://", timeout_adapter)
        with pytest.raises(PushDeadlineExceeded) as timeout_exc:
            session.post(_PUSH_URL, data=b"payload", timeout=5.0)
        assert timeout_exc.value.request_sent is False

        def expire_and_drop(_req: requests.PreparedRequest) -> BaseException:
            clock[0] = 105.0
            return requests.exceptions.ConnectionError("reset")

        session.mount("https://", _RecordingAdapter(error_factory=expire_and_drop))
        with pytest.raises(PushDeadlineExceeded) as expired_exc:
            session.post(_PUSH_URL, data=b"payload", timeout=5.0)
        assert expired_exc.value.request_sent is False

        clock[0] = 100.0
        session.mount(
            "https://",
            _RecordingAdapter(
                error_factory=lambda _req: requests.exceptions.ConnectionError("reset")
            ),
        )
        with pytest.raises(requests.exceptions.ConnectionError) as drop_exc:
            session.post(_PUSH_URL, data=b"payload", timeout=5.0)
        assert not isinstance(drop_exc.value, PushDeadlineExceeded)

        session.mount("https://", _RecordingAdapter())
        assert session.post(_PUSH_URL, data=b"payload", timeout=5.0).status_code == 201


# ── cleanup ──────────────────────────────────────────────────────────────────


def test_cleanup_returns_without_waiting_for_blocked_send() -> None:
    webpush.cleanup()
    first = webpush._get_push_executor()
    started = threading.Event()
    release = threading.Event()

    def blocked() -> str:
        started.set()
        release.wait()
        return "released"

    future = first.submit(blocked)
    try:
        started.wait()
        webpush.cleanup()

        assert not release.is_set()
        assert not future.done()
        with pytest.raises(RuntimeError):
            first.submit(str)
        second = webpush._get_push_executor()
        assert second is not first
        assert second.submit(str, "ok").result() == "ok"
    finally:
        release.set()
        future.result()
        webpush.cleanup()


def test_cleanup_when_idle_is_a_noop() -> None:
    webpush.cleanup()
    webpush.cleanup()
    try:
        executor = webpush._get_push_executor()
        assert executor.submit(str, "ready").result() == "ready"
    finally:
        webpush.cleanup()


# ── coalesce_push_results ────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("first_status", "second_status", "expected_status", "keep_first"),
    [
        ("error", "sent", "sent", False),
        ("sent", "error", "sent", True),
        ("error", "gone", "gone", False),
        ("gone", "error", "gone", True),
        ("sent", "gone", "gone", False),
        ("gone", "sent", "gone", True),
        ("queued", "sent", "sent", False),
        ("sent", "queued", "sent", True),
        ("queued", "gone", "gone", False),
        ("gone", "queued", "gone", True),
        ("error", "error", "error", True),
        ("sent", "sent", "sent", True),
        ("gone", "gone", "gone", True),
    ],
)
def test_coalesce_push_results_applies_priority_and_keeps_first_on_tie(
    first_status: str,
    second_status: str,
    expected_status: str,
    keep_first: bool,
) -> None:
    subscription_id = uuid.uuid4()
    user_id = uuid.uuid4()
    first = _raw_result(
        subscription_id=subscription_id,
        endpoint=_PUSH_URL,
        user_id=user_id,
        status=first_status,
        status_code=501,
        error="first-detail",
        binding_version=1,
        outcome_unknown=True,
    )
    second = _raw_result(
        subscription_id=subscription_id,
        endpoint=_PUSH_URL,
        user_id=user_id,
        status=second_status,
        status_code=502,
        error="second-detail",
        binding_version=2,
        outcome_unknown=False,
    )

    output = coalesce_push_results([first, second])

    assert len(output) == 1
    chosen = output[0]
    expected_source = first if keep_first else second
    assert chosen.subscription_id == subscription_id
    assert chosen.status == expected_status
    assert chosen.status_code == expected_source.status_code
    assert chosen.error == expected_source.error
    assert chosen._binding_version == expected_source._binding_version
    assert chosen.outcome_unknown is expected_source.outcome_unknown


def test_coalesce_push_results_preserves_first_seen_order() -> None:
    sub_a = uuid.uuid4()
    sub_b = uuid.uuid4()
    sub_c = uuid.uuid4()
    user_id = uuid.uuid4()

    output = coalesce_push_results(
        [
            WebPushResult(sub_a, _PUSH_URL, user_id, "error", error="retry"),
            WebPushResult(sub_b, _PUSH_URL, user_id, "sent", status_code=201),
            WebPushResult(sub_a, _PUSH_URL, user_id, "sent", status_code=200),
            WebPushResult(sub_c, _PUSH_URL, user_id, "gone", status_code=410),
            WebPushResult(sub_b, _PUSH_URL, user_id, "gone", status_code=404),
        ]
    )

    assert [item.subscription_id for item in output] == [sub_a, sub_b, sub_c]
    assert [item.status for item in output] == ["sent", "gone", "gone"]
    assert coalesce_push_results([]) == []


def test_coalesce_push_results_normalizes_invalid_status_and_string_id() -> None:
    class _BrokenId:
        def __str__(self) -> str:
            raise TypeError("cannot format id")

    sub_none_error = uuid.uuid4()
    sub_empty_error = uuid.uuid4()
    sub_non_string_status = uuid.uuid4()
    sub_string_sent = uuid.uuid4()
    sub_string_error = uuid.uuid4()
    user_id = uuid.uuid4()

    entries: list[object] = [
        object(),
        _raw_result(
            subscription_id="not-a-uuid",
            endpoint=_PUSH_URL,
            user_id=user_id,
            status="sent",
        ),
        _raw_result(
            subscription_id=None,
            endpoint=_PUSH_URL,
            user_id=user_id,
            status="sent",
        ),
        _raw_result(
            subscription_id=_BrokenId(),
            endpoint=_PUSH_URL,
            user_id=user_id,
            status="sent",
        ),
        _raw_result(
            subscription_id=sub_none_error,
            endpoint="https://push.example.test/one",
            user_id=user_id,
            status="queued",
            status_code=422,
            error=None,
            binding_version=9,
            outcome_unknown=True,
        ),
        _raw_result(
            subscription_id=sub_empty_error,
            endpoint="https://push.example.test/two",
            user_id=user_id,
            status="unknown",
            status_code=500,
            error="",
            binding_version=2,
            outcome_unknown=True,
        ),
        _raw_result(
            subscription_id=str(sub_non_string_status),
            endpoint="https://push.example.test/three",
            user_id=user_id,
            status=123,
            status_code=503,
            error="custom failure",
            binding_version=4,
            outcome_unknown=False,
        ),
        _raw_result(
            subscription_id=str(sub_string_sent),
            endpoint="https://push.example.test/four",
            user_id=user_id,
            status="sent",
            status_code=201,
            error=None,
            binding_version=7,
            outcome_unknown=True,
        ),
        _raw_result(
            subscription_id=str(sub_string_error),
            endpoint="https://push.example.test/five",
            user_id=user_id,
            status="error",
            status_code=502,
            error="provider reset",
            binding_version=5,
            outcome_unknown=False,
        ),
    ]

    output = coalesce_push_results(entries)

    assert len(output) == 5
    first, second, third, fourth, fifth = output

    assert (first.subscription_id, first.status, first.status_code) == (
        sub_none_error,
        "error",
        422,
    )
    assert first.endpoint == "https://push.example.test/one"
    assert first.user_id == user_id
    assert first.error == "invalid push result status"
    assert first._binding_version == 9
    assert first.outcome_unknown is True

    assert (second.subscription_id, second.status, second.status_code) == (
        sub_empty_error,
        "error",
        500,
    )
    assert second.error == "invalid push result status"
    assert second._binding_version == 2
    assert second.outcome_unknown is True

    assert type(third.subscription_id) is uuid.UUID
    assert (third.subscription_id, third.status, third.status_code) == (
        sub_non_string_status,
        "error",
        503,
    )
    assert third.error == "custom failure"
    assert third._binding_version == 4
    assert third.outcome_unknown is False

    assert type(fourth.subscription_id) is uuid.UUID
    assert (fourth.subscription_id, fourth.status, fourth.status_code) == (
        sub_string_sent,
        "sent",
        201,
    )
    assert fourth.endpoint == "https://push.example.test/four"
    assert fourth.user_id == user_id
    assert fourth.error is None
    assert fourth._binding_version == 7
    assert fourth.outcome_unknown is True

    assert type(fifth.subscription_id) is uuid.UUID
    assert (fifth.subscription_id, fifth.status, fifth.status_code) == (
        sub_string_error,
        "error",
        502,
    )
    assert fifth.error == "provider reset"
    assert fifth._binding_version == 5
    assert fifth.outcome_unknown is False


# ── process_push_results ─────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_process_push_results_skips_malformed_results_before_valid_one(
    db_session: AsyncSession,
    user_factory: UserFactory,
    push_subscription_factory: SubscriptionFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner_id = (await user_factory()).id
    spared_none_id, spared_none_endpoint = await _create_subscription(
        push_subscription_factory,
        owner_id,
        binding_version=None,
        last_seen_at=_OLD_TIME,
    )
    spared_v1_id, spared_v1_endpoint = await _create_subscription(
        push_subscription_factory,
        owner_id,
        binding_version=1,
        last_seen_at=_OLD_TIME,
    )
    spared_v0_id, spared_v0_endpoint = await _create_subscription(
        push_subscription_factory,
        owner_id,
        binding_version=0,
        last_seen_at=_OLD_TIME,
    )
    spared_neg_id, spared_neg_endpoint = await _create_subscription(
        push_subscription_factory,
        owner_id,
        binding_version=-1,
        last_seen_at=_OLD_TIME,
    )
    target_v0_id, target_v0_endpoint = await _create_subscription(
        push_subscription_factory,
        owner_id,
        binding_version=0,
        last_seen_at=None,
    )
    target_max_id, target_max_endpoint = await _create_subscription(
        push_subscription_factory,
        owner_id,
        binding_version=_MAX_BINDING_VERSION,
        last_seen_at=None,
    )
    target_gone_id, target_gone_endpoint = await _create_subscription(
        push_subscription_factory,
        owner_id,
        binding_version=2,
        last_seen_at=_OLD_TIME,
    )

    results: list[object] = [
        object(),
        _raw_result(
            subscription_id=spared_none_id,
            endpoint=spared_none_endpoint,
            user_id=owner_id,
            status="gone",
            binding_version=None,
        ),
        _raw_result(
            subscription_id=spared_v0_id,
            endpoint=spared_v0_endpoint,
            user_id=owner_id,
            status="gone",
            binding_version="bad",
        ),
        _raw_result(
            subscription_id=spared_v1_id,
            endpoint=spared_v1_endpoint,
            user_id=owner_id,
            status="gone",
            binding_version=True,
        ),
        _raw_result(
            subscription_id=spared_v0_id,
            endpoint=spared_v0_endpoint,
            user_id=owner_id,
            status="gone",
            binding_version=False,
        ),
        _raw_result(
            subscription_id=spared_neg_id,
            endpoint=spared_neg_endpoint,
            user_id=owner_id,
            status="gone",
            binding_version=-1,
        ),
        _raw_result(
            subscription_id=target_max_id,
            endpoint=target_max_endpoint,
            user_id=owner_id,
            status="gone",
            binding_version=_MAX_BINDING_VERSION + 1,
        ),
        _raw_result(
            subscription_id=spared_v0_id,
            endpoint=spared_v0_endpoint,
            user_id=str(owner_id),
            status="gone",
            binding_version=0,
        ),
        _raw_result(
            subscription_id=spared_v0_id,
            endpoint=123,
            user_id=owner_id,
            status="gone",
            binding_version=0,
        ),
        WebPushResult(
            subscription_id=target_v0_id,
            endpoint=target_v0_endpoint,
            user_id=owner_id,
            status="sent",
            _binding_version=0,
        ),
        WebPushResult(
            subscription_id=target_max_id,
            endpoint=target_max_endpoint,
            user_id=owner_id,
            status="sent",
            _binding_version=_MAX_BINDING_VERSION,
        ),
        WebPushResult(
            subscription_id=target_gone_id,
            endpoint=target_gone_endpoint,
            user_id=owner_id,
            status="gone",
            _binding_version=2,
        ),
    ]

    _bind_session(monkeypatch, db_session)
    monkeypatch.setattr(webpush, "datetime", _FixedClockDatetime)
    await process_push_results(results)

    assert await _fetch_subscription(db_session, target_gone_id) is None
    updated_v0 = await _fetch_subscription(db_session, target_v0_id)
    updated_max = await _fetch_subscription(db_session, target_max_id)
    assert updated_v0 is not None and updated_v0.last_seen_at is not None
    assert updated_v0.last_seen_at.replace(tzinfo=None) == _NEW_TIME_NAIVE
    assert updated_max is not None and updated_max.last_seen_at is not None
    assert updated_max.last_seen_at.replace(tzinfo=None) == _NEW_TIME_NAIVE

    for kept_id in (spared_none_id, spared_v1_id, spared_v0_id, spared_neg_id):
        kept = await _fetch_subscription(db_session, kept_id)
        assert kept is not None and kept.last_seen_at is not None
        assert kept.last_seen_at.replace(tzinfo=None) == _OLD_TIME_NAIVE


@pytest.mark.asyncio
async def test_process_push_results_coalesces_per_binding_independently(
    db_session: AsyncSession,
    user_factory: UserFactory,
    push_subscription_factory: SubscriptionFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner_id = (await user_factory()).id
    sub_id, endpoint = await _create_subscription(
        push_subscription_factory,
        owner_id,
        binding_version=2,
        last_seen_at=None,
    )

    _bind_session(monkeypatch, db_session)
    monkeypatch.setattr(webpush, "datetime", _FixedClockDatetime)
    await process_push_results(
        [
            WebPushResult(
                subscription_id=sub_id,
                endpoint=endpoint,
                user_id=owner_id,
                status="gone",
                _binding_version=1,
            ),
            WebPushResult(
                subscription_id=sub_id,
                endpoint=endpoint,
                user_id=owner_id,
                status="sent",
                _binding_version=2,
            ),
        ]
    )

    stored = await _fetch_subscription(db_session, sub_id)
    assert stored is not None and stored.last_seen_at is not None
    assert stored.last_seen_at.replace(tzinfo=None) == _NEW_TIME_NAIVE


@pytest.mark.asyncio
async def test_process_push_results_with_only_malformed_or_error_skips_db(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _unexpected_session() -> None:
        raise AssertionError("database session should not be opened")

    monkeypatch.setattr(webpush, "async_session", _unexpected_session)
    await process_push_results(
        [
            _raw_result(
                subscription_id=uuid.uuid4(),
                endpoint=_PUSH_URL,
                user_id=uuid.uuid4(),
                status="gone",
                binding_version="bad",
            ),
            WebPushResult(
                subscription_id=uuid.uuid4(),
                endpoint=_PUSH_URL,
                user_id=uuid.uuid4(),
                status="error",
                _binding_version=0,
            ),
        ]
    )


# ── _apply_push_result_side_effects ──────────────────────────────────────────


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "mismatch",
    ["endpoint", "user_id", "binding_version", "subscription_id"],
)
async def test_apply_gone_deletes_only_exact_binding_match(
    mismatch: str,
    db_session: AsyncSession,
    user_factory: UserFactory,
    push_subscription_factory: SubscriptionFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner_id = (await user_factory()).id
    other_id = (await user_factory()).id
    spared_id, spared_endpoint = await _create_subscription(
        push_subscription_factory,
        owner_id,
        binding_version=5,
        last_seen_at=_OLD_TIME,
    )
    matched_id, matched_endpoint = await _create_subscription(
        push_subscription_factory,
        owner_id,
        binding_version=5,
        last_seen_at=_OLD_TIME,
    )

    mismatched_result = WebPushResult(
        subscription_id=uuid.uuid4() if mismatch == "subscription_id" else spared_id,
        endpoint=_ALT_PUSH_URL if mismatch == "endpoint" else spared_endpoint,
        user_id=other_id if mismatch == "user_id" else owner_id,
        status="gone",
        _binding_version=6 if mismatch == "binding_version" else 5,
    )
    matching_result = WebPushResult(
        subscription_id=matched_id,
        endpoint=matched_endpoint,
        user_id=owner_id,
        status="gone",
        _binding_version=5,
    )

    _bind_session(monkeypatch, db_session)
    await webpush._apply_push_result_side_effects(
        [mismatched_result, matching_result], []
    )

    assert await _fetch_subscription(db_session, matched_id) is None
    kept = await _fetch_subscription(db_session, spared_id)
    assert kept is not None and kept.last_seen_at is not None
    assert kept.last_seen_at.replace(tzinfo=None) == _OLD_TIME_NAIVE


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "mismatch",
    ["endpoint", "user_id", "binding_version", "subscription_id"],
)
async def test_apply_sent_updates_only_exact_binding_match(
    mismatch: str,
    db_session: AsyncSession,
    user_factory: UserFactory,
    push_subscription_factory: SubscriptionFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner_id = (await user_factory()).id
    other_id = (await user_factory()).id
    spared_id, spared_endpoint = await _create_subscription(
        push_subscription_factory,
        owner_id,
        binding_version=5,
        last_seen_at=_OLD_TIME,
    )
    matched_id, matched_endpoint = await _create_subscription(
        push_subscription_factory,
        owner_id,
        binding_version=5,
        last_seen_at=None,
    )

    mismatched_result = WebPushResult(
        subscription_id=uuid.uuid4() if mismatch == "subscription_id" else spared_id,
        endpoint=_ALT_PUSH_URL if mismatch == "endpoint" else spared_endpoint,
        user_id=other_id if mismatch == "user_id" else owner_id,
        status="sent",
        _binding_version=6 if mismatch == "binding_version" else 5,
    )
    matching_result = WebPushResult(
        subscription_id=matched_id,
        endpoint=matched_endpoint,
        user_id=owner_id,
        status="sent",
        _binding_version=5,
    )

    _bind_session(monkeypatch, db_session)
    monkeypatch.setattr(webpush, "datetime", _FixedClockDatetime)
    await webpush._apply_push_result_side_effects(
        [], [mismatched_result, matching_result]
    )

    updated = await _fetch_subscription(db_session, matched_id)
    assert updated is not None and updated.last_seen_at is not None
    assert updated.last_seen_at.replace(tzinfo=None) == _NEW_TIME_NAIVE
    kept = await _fetch_subscription(db_session, spared_id)
    assert kept is not None and kept.last_seen_at is not None
    assert kept.last_seen_at.replace(tzinfo=None) == _OLD_TIME_NAIVE


@pytest.mark.asyncio
async def test_apply_side_effects_treats_null_binding_version_as_zero(
    db_session: AsyncSession,
    user_factory: UserFactory,
    push_subscription_factory: SubscriptionFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner_id = (await user_factory()).id
    gone_match_id, gone_match_endpoint = await _create_subscription(
        push_subscription_factory,
        owner_id,
        binding_version=None,
        last_seen_at=_OLD_TIME,
    )
    gone_miss_id, gone_miss_endpoint = await _create_subscription(
        push_subscription_factory,
        owner_id,
        binding_version=None,
        last_seen_at=_OLD_TIME,
    )
    sent_match_id, sent_match_endpoint = await _create_subscription(
        push_subscription_factory,
        owner_id,
        binding_version=None,
        last_seen_at=None,
    )
    sent_miss_id, sent_miss_endpoint = await _create_subscription(
        push_subscription_factory,
        owner_id,
        binding_version=None,
        last_seen_at=_OLD_TIME,
    )

    _bind_session(monkeypatch, db_session)
    monkeypatch.setattr(webpush, "datetime", _FixedClockDatetime)
    await webpush._apply_push_result_side_effects(
        [
            WebPushResult(
                subscription_id=gone_match_id,
                endpoint=gone_match_endpoint,
                user_id=owner_id,
                status="gone",
                _binding_version=0,
            ),
            WebPushResult(
                subscription_id=gone_miss_id,
                endpoint=gone_miss_endpoint,
                user_id=owner_id,
                status="gone",
                _binding_version=1,
            ),
        ],
        [
            WebPushResult(
                subscription_id=sent_match_id,
                endpoint=sent_match_endpoint,
                user_id=owner_id,
                status="sent",
                _binding_version=0,
            ),
            WebPushResult(
                subscription_id=sent_miss_id,
                endpoint=sent_miss_endpoint,
                user_id=owner_id,
                status="sent",
                _binding_version=1,
            ),
        ],
    )

    assert await _fetch_subscription(db_session, gone_match_id) is None
    kept_gone = await _fetch_subscription(db_session, gone_miss_id)
    assert kept_gone is not None and kept_gone.last_seen_at is not None
    assert kept_gone.last_seen_at.replace(tzinfo=None) == _OLD_TIME_NAIVE

    updated_sent = await _fetch_subscription(db_session, sent_match_id)
    assert updated_sent is not None and updated_sent.last_seen_at is not None
    assert updated_sent.last_seen_at.replace(tzinfo=None) == _NEW_TIME_NAIVE

    kept_sent = await _fetch_subscription(db_session, sent_miss_id)
    assert kept_sent is not None and kept_sent.last_seen_at is not None
    assert kept_sent.last_seen_at.replace(tzinfo=None) == _OLD_TIME_NAIVE
