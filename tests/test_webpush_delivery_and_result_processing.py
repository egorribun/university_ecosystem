"""Observable behavior tests for Web Push delivery and result processing."""

from __future__ import annotations

import asyncio
import json
import logging
import socket
import threading
import uuid
from contextlib import asynccontextmanager, contextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import TYPE_CHECKING, Literal, cast
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
import requests
from pywebpush import WebPushException
from sqlalchemy.exc import DBAPIError
from sqlalchemy.sql.dml import Delete, Update

import app.services.webpush as webpush
from app.models import PushSubscription
from app.services.webpush import WebPushResult
from tests.helpers.log_events import captured_log_events

if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Awaitable, Callable

    from sqlalchemy.ext.asyncio import AsyncSession
    from structlog.typing import EventDict

    from app.models import User

_DEFAULT_USER_ID = object()

_TEST_ENDPOINT = "https://push.example/device-one"
_MASKED_ENDPOINT = "https://push.example/…#d05ea53118"
_TEST_P256DH = "a" * 87
_TEST_AUTH = "b" * 22
_TEST_VAPID_KEY = "test-vapid-key"
_TEST_SUBJECT = "mailto:push@example.test"
_PUBLIC_RESOLVED_IP = "93.184.216.34"
_NON_GLOBAL_DOC_IP = "192.0.2.1"
_MAX_SIGNED_BIGINT = 2**63 - 1
_OVERFLOW_BIGINT = 2**63


class _RawMessageWebPushException(WebPushException):
    def __init__(self, message: str, *, include_response: bool = True) -> None:
        Exception.__init__(self, message)
        self._raw_message = message
        if include_response:
            self.response = None

    def __str__(self) -> str:
        return self._raw_message


class _FakeSession:
    def __init__(self) -> None:
        self.closed = False

    def close(self) -> None:
        self.closed = True


class _CapturingAsyncSession:
    def __init__(self) -> None:
        self.statements: list[object] = []
        self.commits = 0

    async def execute(self, statement: object) -> None:
        self.statements.append(statement)

    async def commit(self) -> None:
        self.commits += 1


class _BlockingSemaphore:
    def __init__(
        self,
        *,
        entered: asyncio.Event,
        gate: asyncio.Event,
        cleanup_done: asyncio.Event,
        cleanup_error: Exception | None = None,
    ) -> None:
        self._entered = entered
        self._gate = gate
        self._cleanup_done = cleanup_done
        self._cleanup_error = cleanup_error
        self.worker_task: asyncio.Task[object] | None = None

    async def __aenter__(self) -> _BlockingSemaphore:
        self.worker_task = asyncio.current_task()
        self._entered.set()
        try:
            await self._gate.wait()
        finally:
            await asyncio.sleep(0)
            self._cleanup_done.set()
            if self._cleanup_error is not None:
                raise self._cleanup_error
        return self

    async def __aexit__(
        self,
        _exc_type: type[BaseException] | None,
        _exc: BaseException | None,
        _tb: object,
    ) -> None:
        return None


def _build_subscription(
    *,
    endpoint: str = _TEST_ENDPOINT,
    user_id: uuid.UUID | None | object = _DEFAULT_USER_ID,
    user: object = None,
    binding_version: int | None = 3,
    created_at: datetime | None = None,
) -> SimpleNamespace:
    fields: dict[str, object] = {
        "id": uuid.uuid4(),
        "endpoint": endpoint,
        "p256dh": _TEST_P256DH,
        "auth": _TEST_AUTH,
        "user": user,
        "binding_version": binding_version,
    }
    if user_id is _DEFAULT_USER_ID:
        fields["user_id"] = uuid.uuid4()
    else:
        fields["user_id"] = user_id
    if created_at is not None:
        fields["created_at"] = created_at
    return SimpleNamespace(**fields)


def _as_subscription(sub: SimpleNamespace) -> PushSubscription:
    return cast("PushSubscription", sub)


def _response_with_status(status_code: int) -> requests.Response:
    response = requests.Response()
    response.__dict__["status_code"] = status_code
    response._content = b""
    return response


def _webpush_records(
    events: list[EventDict],
) -> list[tuple[str, str, dict[str, object]]]:
    return [
        (
            item["log_level"],
            item["event"] % item.get("positional_args", ()),
            item["extra"],
        )
        for item in events
    ]


def _split_error_records(
    events: list[EventDict],
) -> tuple[tuple[str, str, dict[str, object]], tuple[str, str, dict[str, object]]]:
    parsed = _webpush_records(events)
    assert len(parsed) == 2
    event_records = [row for row in parsed if "event" in row[2]]
    detail_records = [row for row in parsed if "event" not in row[2]]
    assert len(event_records) == 1
    assert len(detail_records) == 1
    return event_records[0], detail_records[0]


def _make_deadlock_error() -> DBAPIError:
    return DBAPIError(
        "update push_subscriptions",
        {},
        cast("BaseException", SimpleNamespace(sqlstate="40P01")),
        connection_invalidated=False,
    )


def _same_session_factory(
    db_session: AsyncSession,
) -> Callable[[], AsyncIterator[AsyncSession]]:
    @asynccontextmanager
    async def _open() -> AsyncIterator[AsyncSession]:
        yield db_session

    return _open


class TestSendWebPushDelivery:
    @pytest.fixture(autouse=True)
    def _configure_hermetic_transport(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(
            webpush,
            "settings",
            SimpleNamespace(
                VAPID_PRIVATE_KEY=_TEST_VAPID_KEY,
                WEBPUSH_SUBJECT=_TEST_SUBJECT,
            ),
        )
        monkeypatch.setattr(
            webpush,
            "validate_and_resolve",
            lambda _endpoint: [(_PUBLIC_RESOLVED_IP, 443)],
        )
        monkeypatch.setattr(
            webpush,
            "_create_pinned_webpush_session",
            lambda _endpoint, _addr: _FakeSession(),
        )

    @pytest.mark.parametrize(
        ("preferred_locale", "expected_title"),
        [("ru", "Уведомление"), ("en", "Notification")],
    )
    def test_default_title_uses_subscription_user_locale(
        self,
        monkeypatch: pytest.MonkeyPatch,
        preferred_locale: str,
        expected_title: str,
    ) -> None:
        captured: dict[str, object] = {}

        def _fake_webpush(**kwargs: object) -> requests.Response:
            captured.update(kwargs)
            return _response_with_status(201)

        monkeypatch.setattr(webpush, "webpush", _fake_webpush)
        sub = _build_subscription(
            user=SimpleNamespace(preferred_locale=preferred_locale)
        )

        result = webpush.send_web_push(_as_subscription(sub), {})

        assert result.status == "sent"
        assert result.status_code == 201
        raw_data = captured["data"]
        assert isinstance(raw_data, str)
        payload = json.loads(raw_data)
        assert payload["title"] == expected_title

    def test_missing_user_and_user_id_attributes_default_safely_on_send(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        captured: dict[str, object] = {}

        def _fake_webpush(**kwargs: object) -> requests.Response:
            captured.update(kwargs)
            return _response_with_status(201)

        monkeypatch.setattr(webpush, "webpush", _fake_webpush)
        sub = SimpleNamespace(
            id=uuid.uuid4(),
            endpoint=_TEST_ENDPOINT,
            p256dh=_TEST_P256DH,
            auth=_TEST_AUTH,
            binding_version=4,
        )

        with captured_log_events(webpush) as events:
            result = webpush.send_web_push(_as_subscription(sub), {})

        assert result.status == "sent"
        assert result.status_code == 201
        assert result.user_id is None
        assert result.endpoint == _TEST_ENDPOINT
        assert result._binding_version == 4
        raw_data = captured["data"]
        assert isinstance(raw_data, str)
        assert json.loads(raw_data)["title"] == "Notification"
        records = _webpush_records(events)
        assert records == [
            (
                "info",
                "webpush.send",
                {
                    "event": "send",
                    "endpoint": _MASKED_ENDPOINT,
                    "status": "sent",
                    "status_code": 201,
                },
            )
        ]

    @pytest.mark.parametrize(
        ("raw_code", "expected_code"),
        [(99, None), (100, 100), (599, 599), (600, None)],
    )
    def test_success_status_code_boundaries(
        self,
        monkeypatch: pytest.MonkeyPatch,
        raw_code: int,
        expected_code: int | None,
    ) -> None:
        monkeypatch.setattr(
            webpush,
            "webpush",
            lambda **_kwargs: _response_with_status(raw_code),
        )
        user_id = uuid.uuid4()
        sub = _build_subscription(user_id=user_id, binding_version=2)

        with captured_log_events(webpush) as events:
            result = webpush.send_web_push(_as_subscription(sub), {"title": "Hi"})

        assert result.status == "sent"
        assert result.status_code == expected_code
        assert result.user_id == user_id
        assert result.endpoint == _TEST_ENDPOINT
        assert result._binding_version == 2
        expected_extra: dict[str, object] = {
            "event": "send",
            "user_id": user_id,
            "endpoint": _MASKED_ENDPOINT,
            "status": "sent",
        }
        if expected_code is not None:
            expected_extra["status_code"] = expected_code
        assert _webpush_records(events) == [("info", "webpush.send", expected_extra)]

    @pytest.mark.parametrize("user_mode", ["valid", "none", "missing"])
    def test_success_handles_user_id_variants(
        self,
        monkeypatch: pytest.MonkeyPatch,
        user_mode: str,
    ) -> None:
        monkeypatch.setattr(
            webpush, "webpush", lambda **_kwargs: _response_with_status(200)
        )
        expected_user_id = uuid.uuid4() if user_mode == "valid" else None
        if user_mode == "missing":
            sub = SimpleNamespace(
                id=uuid.uuid4(),
                endpoint=_TEST_ENDPOINT,
                p256dh=_TEST_P256DH,
                auth=_TEST_AUTH,
                user=None,
                binding_version=1,
            )
        else:
            sub = _build_subscription(user_id=expected_user_id, binding_version=1)

        with captured_log_events(webpush) as events:
            result = webpush.send_web_push(_as_subscription(sub), {"title": "Hi"})

        assert result.status == "sent"
        assert result.user_id == expected_user_id
        assert result.status_code == 200
        expected_extra: dict[str, object] = {
            "event": "send",
            "endpoint": _MASKED_ENDPOINT,
            "status": "sent",
            "status_code": 200,
        }
        if expected_user_id is not None:
            expected_extra["user_id"] = expected_user_id
        assert _webpush_records(events) == [("info", "webpush.send", expected_extra)]

    @pytest.mark.parametrize("user_mode", ["valid", "none", "missing"])
    def test_gone_exception_logs_full_event_and_returns_safe_detail(
        self,
        monkeypatch: pytest.MonkeyPatch,
        user_mode: str,
    ) -> None:
        def _raise_gone(**_kwargs: object) -> object:
            raise WebPushException(
                "subscription expired",
                response=SimpleNamespace(status_code=410),
            )

        monkeypatch.setattr(webpush, "webpush", _raise_gone)
        expected_user_id = uuid.uuid4() if user_mode == "valid" else None
        created_at = datetime.now(UTC) - timedelta(seconds=1)
        if user_mode == "missing":
            sub = SimpleNamespace(
                id=uuid.uuid4(),
                endpoint="https://push.example/device-gone",
                p256dh=_TEST_P256DH,
                auth=_TEST_AUTH,
                user=None,
                binding_version=5,
                created_at=created_at,
            )
        else:
            sub = _build_subscription(
                endpoint="https://push.example/device-gone",
                user_id=expected_user_id,
                binding_version=5,
                created_at=created_at,
            )

        with captured_log_events(webpush) as events:
            result = webpush.send_web_push(_as_subscription(sub), {"title": "Gone"})

        assert result.subscription_id == sub.id
        assert result.endpoint == "https://push.example/device-gone"
        assert result.user_id == expected_user_id
        assert result.status == "gone"
        assert result.status_code == 410
        assert result.error == "push provider rejected delivery"
        assert result._binding_version == 5
        expected_extra: dict[str, object] = {
            "event": "send",
            "endpoint": webpush._mask_endpoint("https://push.example/device-gone"),
            "status": "gone",
            "status_code": 410,
            "error_stage": "webpush_request",
            "subscription_age": "lt_10s",
        }
        if expected_user_id is not None:
            expected_extra["user_id"] = expected_user_id
        assert _webpush_records(events) == [("info", "webpush.send", expected_extra)]

    @pytest.mark.parametrize("user_mode", ["valid", "none", "missing"])
    def test_non_gone_webpush_exception_logs_event_and_preserves_fields(
        self,
        monkeypatch: pytest.MonkeyPatch,
        user_mode: str,
    ) -> None:
        def _raise_provider_error(**_kwargs: object) -> object:
            raise WebPushException(
                "provider temporarily unavailable",
                response=SimpleNamespace(status_code=503),
            )

        monkeypatch.setattr(webpush, "webpush", _raise_provider_error)
        expected_user_id = uuid.uuid4() if user_mode == "valid" else None
        if user_mode == "missing":
            sub = SimpleNamespace(
                id=uuid.uuid4(),
                endpoint=_TEST_ENDPOINT,
                p256dh=_TEST_P256DH,
                auth=_TEST_AUTH,
                user=None,
                binding_version=6,
            )
        else:
            sub = _build_subscription(user_id=expected_user_id, binding_version=6)

        with captured_log_events(webpush) as events:
            result = webpush.send_web_push(_as_subscription(sub), {"title": "Retry"})

        assert result.subscription_id == sub.id
        assert result.endpoint == _TEST_ENDPOINT
        assert result.user_id == expected_user_id
        assert result.status == "error"
        assert result.status_code == 503
        assert result.error == "push provider rejected delivery"
        assert result._binding_version == 6
        expected_extra: dict[str, object] = {
            "event": "send",
            "endpoint": _MASKED_ENDPOINT,
            "status": "error",
            "status_code": 503,
            "error_stage": "webpush_request",
        }
        if expected_user_id is not None:
            expected_extra["user_id"] = expected_user_id
        assert _webpush_records(events) == [("info", "webpush.send", expected_extra)]

    def test_webpush_exception_without_response_attribute_and_empty_message(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        def _raise_without_response(**_kwargs: object) -> object:
            raise _RawMessageWebPushException("", include_response=False)

        monkeypatch.setattr(webpush, "webpush", _raise_without_response)
        user_id = uuid.uuid4()
        sub = _build_subscription(user_id=user_id, binding_version=2)

        with captured_log_events(webpush) as events:
            result = webpush.send_web_push(_as_subscription(sub), {"title": "Empty"})

        assert result.status == "error"
        assert result.status_code is None
        assert result.error is None
        assert result.user_id == user_id
        assert result._binding_version == 2
        assert _webpush_records(events) == [
            (
                "info",
                "webpush.send",
                {
                    "event": "send",
                    "user_id": user_id,
                    "endpoint": _MASKED_ENDPOINT,
                    "status": "error",
                    "error_stage": "webpush_request",
                },
            )
        ]

    @pytest.mark.parametrize(
        ("message", "use_raw_str"),
        [
            ("https://push.example/token 410 gone", False),
            ("webpushexception: http 410", True),
            ("WEBPUSHEXCEPTION: HTTP 404", True),
        ],
    )
    def test_gone_status_prefix_handles_stripped_urls_and_any_casing(
        self,
        monkeypatch: pytest.MonkeyPatch,
        message: str,
        use_raw_str: bool,
    ) -> None:
        def _raise_gone_message(**_kwargs: object) -> object:
            if use_raw_str:
                raise _RawMessageWebPushException(message)
            raise WebPushException(message)

        monkeypatch.setattr(webpush, "webpush", _raise_gone_message)
        sub = _build_subscription(binding_version=8)

        result = webpush.send_web_push(_as_subscription(sub), {"title": "Gone"})

        assert result.status == "gone"
        assert result.status_code is None
        assert result.error == "push provider rejected delivery"
        assert result._binding_version == 8

    @pytest.mark.parametrize(
        ("stage", "endpoint", "expected_error_type", "expected_error"),
        [
            (
                "endpoint_url_validation",
                "http://push.example/device-one",
                "ValueError",
                "URL must use https scheme",
            ),
            (
                "endpoint_host_validation",
                f"https://{_NON_GLOBAL_DOC_IP}/device-one",
                "ValueError",
                "URL host must be a globally routable address",
            ),
            (
                "dns_resolution",
                _TEST_ENDPOINT,
                "OSError",
                "resolver unavailable",
            ),
            (
                "resolved_address_validation",
                _TEST_ENDPOINT,
                "ValueError",
                "DNS resolver returned an invalid address list",
            ),
            (
                "resolved_address_validation",
                _TEST_ENDPOINT,
                "ValueError",
                "DNS resolver returned no addresses",
            ),
            (
                "resolved_address_validation",
                _TEST_ENDPOINT,
                "ValueError",
                "URL resolved to a non-global address",
            ),
            (
                "pinned_session_creation",
                _TEST_ENDPOINT,
                "ValueError",
                "pinned transport rejected",
            ),
            (
                "webpush_request",
                _TEST_ENDPOINT,
                "ConnectionError",
                f"socket reset at {_MASKED_ENDPOINT}",
            ),
        ],
    )
    def test_error_stages_emit_structured_event_and_detail_logs(
        self,
        monkeypatch: pytest.MonkeyPatch,
        stage: str,
        endpoint: str,
        expected_error_type: str,
        expected_error: str,
    ) -> None:
        if stage == "dns_resolution":

            def _fail_dns(_endpoint: str) -> list[tuple[str, int]]:
                raise OSError("resolver unavailable")

            monkeypatch.setattr(webpush, "validate_and_resolve", _fail_dns)
        elif expected_error == "DNS resolver returned an invalid address list":
            monkeypatch.setattr(webpush, "validate_and_resolve", lambda _endpoint: None)
        elif expected_error == "DNS resolver returned no addresses":
            monkeypatch.setattr(webpush, "validate_and_resolve", lambda _endpoint: [])
        elif expected_error == "URL resolved to a non-global address":
            monkeypatch.setattr(
                webpush,
                "validate_and_resolve",
                lambda _endpoint: [(_NON_GLOBAL_DOC_IP, 443)],
            )
        elif stage == "pinned_session_creation":

            def _fail_session(_endpoint: str, _addr: tuple[str, int]) -> _FakeSession:
                raise ValueError("pinned transport rejected")

            monkeypatch.setattr(
                webpush, "_create_pinned_webpush_session", _fail_session
            )
        elif stage == "webpush_request":

            def _fail_request(**_kwargs: object) -> object:
                raise ConnectionError(f"socket reset at {endpoint}")

            monkeypatch.setattr(webpush, "webpush", _fail_request)
        else:
            monkeypatch.setattr(
                webpush, "webpush", lambda **_kwargs: _response_with_status(201)
            )

        user_id = uuid.uuid4()
        sub = _build_subscription(
            endpoint=endpoint, user_id=user_id, binding_version=11
        )
        masked_endpoint = webpush._mask_endpoint(endpoint)

        with captured_log_events(webpush) as events:
            result = webpush.send_web_push(_as_subscription(sub), {"title": "Alert"})

        assert result.subscription_id == sub.id
        assert result.endpoint == endpoint
        assert result.user_id == user_id
        assert result.status == "error"
        assert result.status_code is None
        assert result.error == expected_error
        assert result._binding_version == 11

        event_record, detail_record = _split_error_records(events)
        assert event_record == (
            "error",
            "webpush.send",
            {
                "event": "send",
                "user_id": user_id,
                "endpoint": masked_endpoint,
                "status": "error",
                "error_type": expected_error_type,
                "error_stage": stage,
            },
        )
        assert detail_record == (
            "error",
            "webpush.send",
            {
                "user_id": user_id,
                "endpoint": masked_endpoint,
                "error_type": expected_error_type,
                "error_stage": stage,
                "error": expected_error,
            },
        )

    @pytest.mark.parametrize("user_mode", ["none", "missing"])
    def test_transport_error_handles_absent_user_id(
        self,
        monkeypatch: pytest.MonkeyPatch,
        user_mode: str,
    ) -> None:
        def _fail_request(**_kwargs: object) -> object:
            raise TimeoutError("provider timed out")

        monkeypatch.setattr(webpush, "webpush", _fail_request)
        if user_mode == "missing":
            sub = SimpleNamespace(
                id=uuid.uuid4(),
                endpoint=_TEST_ENDPOINT,
                p256dh=_TEST_P256DH,
                auth=_TEST_AUTH,
                user=None,
                binding_version=12,
            )
        else:
            sub = _build_subscription(user_id=None, binding_version=12)
        masked_endpoint = _MASKED_ENDPOINT

        with captured_log_events(webpush) as events:
            result = webpush.send_web_push(_as_subscription(sub), {"title": "Alert"})

        assert result.endpoint == _TEST_ENDPOINT
        assert result.user_id is None
        assert result.status == "error"
        assert result.error == "provider timed out"
        assert result._binding_version == 12

        event_record, detail_record = _split_error_records(events)
        assert event_record == (
            "error",
            "webpush.send",
            {
                "event": "send",
                "endpoint": masked_endpoint,
                "status": "error",
                "error_type": "TimeoutError",
                "error_stage": "webpush_request",
            },
        )
        assert detail_record == (
            "error",
            "webpush.send",
            {
                "user_id": None,
                "endpoint": masked_endpoint,
                "error_type": "TimeoutError",
                "error_stage": "webpush_request",
                "error": "provider timed out",
            },
        )


class TestSendPushAsync:
    @pytest.mark.asyncio
    @pytest.mark.parametrize("user_mode", ["valid", "none", "missing"])
    async def test_timeout_before_slot_cancels_and_drains_worker_and_logs_warning(
        self,
        monkeypatch: pytest.MonkeyPatch,
        user_mode: str,
    ) -> None:
        entered = asyncio.Event()
        gate = asyncio.Event()
        cleanup_done = asyncio.Event()
        semaphore = _BlockingSemaphore(
            entered=entered,
            gate=gate,
            cleanup_done=cleanup_done,
            cleanup_error=RuntimeError("cleanup failure"),
        )
        monkeypatch.setattr(webpush, "_get_push_semaphore", lambda: semaphore)

        async def _timeout_after_entry(_awaitable: object) -> WebPushResult:
            await entered.wait()
            raise TimeoutError("push wait exceeded")

        asyncio_proxy = SimpleNamespace(
            Event=asyncio.Event,
            create_task=asyncio.create_task,
            timeout=asyncio.timeout,
            shield=_timeout_after_entry,
            gather=asyncio.gather,
            to_thread=asyncio.to_thread,
            CancelledError=asyncio.CancelledError,
        )
        monkeypatch.setattr(webpush, "asyncio", asyncio_proxy)

        expected_user_id = uuid.uuid4() if user_mode == "valid" else None
        endpoint = "https://push.example/device-timeout"
        if user_mode == "missing":
            sub = SimpleNamespace(id=uuid.uuid4(), endpoint=endpoint)
        else:
            sub = SimpleNamespace(
                id=uuid.uuid4(), endpoint=endpoint, user_id=expected_user_id
            )

        try:
            with captured_log_events(webpush) as events:
                result = await webpush._send_push_async(
                    _as_subscription(sub), {"title": "Slow"}
                )

            assert cleanup_done.is_set()
            assert semaphore.worker_task is not None and semaphore.worker_task.done()
            assert result.subscription_id == sub.id
            assert result.endpoint == endpoint
            assert result.user_id == expected_user_id
            assert result.status == "error"
            assert result.status_code is None
            assert result.error == "push delivery timed out"

            expected_extra: dict[str, object] = {
                "event": "send",
                "endpoint": webpush._mask_endpoint(endpoint),
                "status": "error",
                "error": "push_timeout",
            }
            if expected_user_id is not None:
                expected_extra["user_id"] = expected_user_id
            assert _webpush_records(events) == [
                ("warning", "webpush.send", expected_extra)
            ]
        finally:
            gate.set()
            if semaphore.worker_task is not None and not semaphore.worker_task.done():
                semaphore.worker_task.cancel()
                await asyncio.gather(semaphore.worker_task, return_exceptions=True)

    @pytest.mark.asyncio
    async def test_cancellation_before_slot_drains_worker_and_preserves_cancellation(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        entered = asyncio.Event()
        gate = asyncio.Event()
        cleanup_done = asyncio.Event()
        semaphore = _BlockingSemaphore(
            entered=entered,
            gate=gate,
            cleanup_done=cleanup_done,
            cleanup_error=RuntimeError("cleanup failure"),
        )
        monkeypatch.setattr(webpush, "_get_push_semaphore", lambda: semaphore)
        sub = _build_subscription()
        caller = asyncio.create_task(
            webpush._send_push_async(_as_subscription(sub), {"title": "Cancel"})
        )
        try:
            await entered.wait()
            caller.cancel()
            with pytest.raises(asyncio.CancelledError):
                await caller
            assert cleanup_done.is_set()
            assert semaphore.worker_task is not None and semaphore.worker_task.done()
        finally:
            gate.set()
            if not caller.done():
                caller.cancel()
            await asyncio.gather(caller, return_exceptions=True)
            if semaphore.worker_task is not None and not semaphore.worker_task.done():
                semaphore.worker_task.cancel()
                await asyncio.gather(semaphore.worker_task, return_exceptions=True)


class TestDeadlockDetection:
    def test_missing_pgcode_when_sqlstate_is_none_returns_false(self) -> None:
        error = DBAPIError(
            "select 1",
            {},
            cast("BaseException", SimpleNamespace(sqlstate=None)),
            connection_invalidated=False,
        )
        assert webpush._is_postgres_deadlock(error) is False


class TestCoalescePushResults:
    @pytest.mark.parametrize("invalid_status", ["queued", "ERROR", "pending"])
    def test_invalid_status_normalizes_to_error_and_preserves_metadata(
        self, invalid_status: str
    ) -> None:
        sub_id = uuid.uuid4()
        user_id = uuid.uuid4()
        malformed = WebPushResult(
            subscription_id=sub_id,
            endpoint=_TEST_ENDPOINT,
            user_id=user_id,
            status=cast("Literal['sent', 'gone', 'error']", invalid_status),
            status_code=422,
            error="provider payload invalid",
            _binding_version=7,
        )

        coalesced = webpush.coalesce_push_results([malformed])

        assert len(coalesced) == 1
        item = coalesced[0]
        assert item.subscription_id == sub_id
        assert item.endpoint == _TEST_ENDPOINT
        assert item.user_id == user_id
        assert item.status == "error"
        assert item.status_code == 422
        assert item.error == "provider payload invalid"
        assert item._binding_version == 7

    def test_invalid_status_after_sent_keeps_sent_result(self) -> None:
        sub_id = uuid.uuid4()
        sent = WebPushResult(
            subscription_id=sub_id,
            endpoint=_TEST_ENDPOINT,
            user_id=uuid.uuid4(),
            status="sent",
            status_code=201,
            _binding_version=3,
        )
        malformed = WebPushResult(
            subscription_id=sub_id,
            endpoint=_TEST_ENDPOINT,
            user_id=sent.user_id,
            status=cast("Literal['sent', 'gone', 'error']", "queued"),
            status_code=422,
            _binding_version=3,
        )

        assert webpush.coalesce_push_results([sent, malformed]) == [sent]

    def test_string_subscription_id_preserves_error_status_code_and_binding(
        self,
    ) -> None:
        sub_id = uuid.uuid4()
        user_id = uuid.uuid4()
        raw = WebPushResult(
            subscription_id=cast("uuid.UUID", str(sub_id)),
            endpoint=_TEST_ENDPOINT,
            user_id=user_id,
            status="error",
            status_code=503,
            error="temporary outage",
            _binding_version=9,
        )

        coalesced = webpush.coalesce_push_results([raw])

        assert len(coalesced) == 1
        item = coalesced[0]
        assert isinstance(item.subscription_id, uuid.UUID)
        assert item.subscription_id == sub_id
        assert item.endpoint == _TEST_ENDPOINT
        assert item.user_id == user_id
        assert item.status == "error"
        assert item.status_code == 503
        assert item.error == "temporary outage"
        assert item._binding_version == 9

    @pytest.mark.parametrize("status", ["error", "sent", "gone"])
    def test_equal_priority_duplicate_keeps_first_result(
        self, status: Literal["error", "sent", "gone"]
    ) -> None:
        sub_id = uuid.uuid4()
        user_id = uuid.uuid4()
        first = WebPushResult(
            subscription_id=sub_id,
            endpoint=_TEST_ENDPOINT,
            user_id=user_id,
            status=status,
            status_code=201,
            error="first",
        )
        second = WebPushResult(
            subscription_id=sub_id,
            endpoint=_TEST_ENDPOINT,
            user_id=user_id,
            status=status,
            status_code=202,
            error="second",
        )

        coalesced = webpush.coalesce_push_results([first, second])

        assert coalesced == [first]
        assert coalesced[0] is first


class TestProcessPushResults:
    @pytest.mark.asyncio
    async def test_skips_non_result_and_malformed_entries_and_processes_later_valid(
        self,
        db_session: AsyncSession,
        user_factory: Callable[..., Awaitable[User]],
        push_subscription_factory: Callable[..., Awaitable[PushSubscription]],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        owner = await user_factory()
        sub = await push_subscription_factory(user=owner, last_seen_at=None)
        sub_id = sub.id
        owner_id = owner.id
        valid = WebPushResult(
            subscription_id=sub_id,
            endpoint=sub.endpoint,
            user_id=owner_id,
            status="sent",
            _binding_version=sub.binding_version or 0,
        )
        negative_version = WebPushResult(
            subscription_id=uuid.uuid4(),
            endpoint="https://push.example/invalid-version",
            user_id=owner_id,
            status="sent",
            _binding_version=-1,
        )
        monkeypatch.setattr(webpush, "async_session", _same_session_factory(db_session))

        await webpush.process_push_results(
            [cast("WebPushResult", object()), negative_version, valid]
        )

        await db_session.rollback()
        refreshed = await db_session.get(PushSubscription, sub_id)
        assert refreshed is not None
        assert refreshed.last_seen_at is not None

    @pytest.mark.asyncio
    @pytest.mark.parametrize("malformed_kind", ["missing_user_id", "non_str_endpoint"])
    async def test_skips_result_with_only_one_invalid_identity_field(
        self,
        monkeypatch: pytest.MonkeyPatch,
        malformed_kind: str,
    ) -> None:
        session = _CapturingAsyncSession()

        @asynccontextmanager
        async def _capture() -> AsyncIterator[_CapturingAsyncSession]:
            yield session

        monkeypatch.setattr(webpush, "async_session", _capture)
        result = WebPushResult(
            subscription_id=uuid.uuid4(),
            endpoint=(
                cast("str", 12345)
                if malformed_kind == "non_str_endpoint"
                else _TEST_ENDPOINT
            ),
            user_id=None if malformed_kind == "missing_user_id" else uuid.uuid4(),
            status="sent",
            _binding_version=0,
        )

        await webpush.process_push_results([result])

        assert session.statements == []
        assert session.commits == 0

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("binding_version", "should_persist"),
        [(_MAX_SIGNED_BIGINT, True), (_OVERFLOW_BIGINT, False)],
    )
    async def test_binding_version_signed_bigint_upper_boundary(
        self,
        db_session: AsyncSession,
        user_factory: Callable[..., Awaitable[User]],
        push_subscription_factory: Callable[..., Awaitable[PushSubscription]],
        monkeypatch: pytest.MonkeyPatch,
        binding_version: int,
        should_persist: bool,
    ) -> None:
        owner = await user_factory()
        sub = await push_subscription_factory(
            user=owner,
            last_seen_at=None,
            binding_version=_MAX_SIGNED_BIGINT,
        )
        sub_id = sub.id
        owner_id = owner.id
        result = WebPushResult(
            subscription_id=sub_id,
            endpoint=sub.endpoint,
            user_id=owner_id,
            status="sent",
            _binding_version=binding_version,
        )
        monkeypatch.setattr(webpush, "async_session", _same_session_factory(db_session))

        await webpush.process_push_results([result])

        await db_session.rollback()
        refreshed = await db_session.get(PushSubscription, sub_id)
        assert refreshed is not None
        assert (refreshed.last_seen_at is not None) is should_persist

    @pytest.mark.asyncio
    async def test_deadlock_retries_wait_exact_linear_delays(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        recorded_delays: list[float] = []
        attempts = 0
        observed_batches: list[tuple[list[WebPushResult], list[WebPushResult]]] = []

        async def _record_sleep(delay: float) -> None:
            recorded_delays.append(delay)

        async def _fail_twice_then_succeed(
            gone_results: list[WebPushResult], sent_results: list[WebPushResult]
        ) -> None:
            nonlocal attempts
            attempts += 1
            observed_batches.append((gone_results, sent_results))
            if attempts < 3:
                raise _make_deadlock_error()

        monkeypatch.setattr(webpush.asyncio, "sleep", _record_sleep)
        monkeypatch.setattr(
            webpush, "_apply_push_result_side_effects", _fail_twice_then_succeed
        )
        sent = WebPushResult(
            subscription_id=uuid.uuid4(),
            endpoint=_TEST_ENDPOINT,
            user_id=uuid.uuid4(),
            status="sent",
            _binding_version=0,
        )

        await webpush.process_push_results([sent])

        assert attempts == 3
        assert recorded_delays == [0.05, 0.1]
        assert observed_batches == [([], [sent])] * 3


class TestApplyPushResultSideEffects:
    @pytest.mark.asyncio
    @pytest.mark.parametrize("status", ["gone", "sent"])
    async def test_batches_are_chunked_at_150_rows_without_overlap(
        self,
        monkeypatch: pytest.MonkeyPatch,
        status: Literal["gone", "sent"],
    ) -> None:
        session = _CapturingAsyncSession()

        @asynccontextmanager
        async def _capture() -> AsyncIterator[_CapturingAsyncSession]:
            yield session

        monkeypatch.setattr(webpush, "async_session", _capture)
        results = [
            WebPushResult(
                subscription_id=uuid.uuid4(),
                endpoint=f"https://push.example/device-{index}",
                user_id=uuid.uuid4(),
                status=status,
                _binding_version=0,
            )
            for index in range(151)
        ]
        all_ids = [item.subscription_id for item in results]
        id_set = set(all_ids)
        gone_results = results if status == "gone" else []
        sent_results = results if status == "sent" else []

        before = datetime.now(UTC)
        await webpush._apply_push_result_side_effects(gone_results, sent_results)
        after = datetime.now(UTC)

        assert session.commits == 1
        assert len(session.statements) == 2
        expected_type = Delete if status == "gone" else Update
        batch_id_groups: list[list[uuid.UUID]] = []
        for statement in session.statements:
            assert isinstance(statement, expected_type)
            compiled = statement.compile()
            matched_ids = [
                value
                for value in compiled.params.values()
                if isinstance(value, uuid.UUID) and value in id_set
            ]
            batch_id_groups.append(matched_ids)
            if status == "sent":
                written_at = compiled.params["last_seen_at"]
                assert isinstance(written_at, datetime)
                assert written_at.tzinfo is UTC
                assert before <= written_at <= after

        assert len(batch_id_groups[0]) == 150
        assert len(batch_id_groups[1]) == 1
        assert set(batch_id_groups[0]) == set(all_ids[:150])
        assert batch_id_groups[1] == all_ids[150:]

    @pytest.mark.asyncio
    @pytest.mark.parametrize("status", ["gone", "sent"])
    async def test_side_effects_require_matching_subscription_id(
        self,
        db_session: AsyncSession,
        user_factory: Callable[..., Awaitable[User]],
        push_subscription_factory: Callable[..., Awaitable[PushSubscription]],
        monkeypatch: pytest.MonkeyPatch,
        status: Literal["gone", "sent"],
    ) -> None:
        owner = await user_factory()
        sub = await push_subscription_factory(
            user=owner,
            endpoint=_TEST_ENDPOINT,
            last_seen_at=None,
            binding_version=5,
        )
        sub_id = sub.id
        owner_id = owner.id
        mismatched = WebPushResult(
            subscription_id=uuid.uuid4(),
            endpoint=sub.endpoint,
            user_id=owner_id,
            status=status,
            _binding_version=5,
        )
        matching = WebPushResult(
            subscription_id=sub_id,
            endpoint=sub.endpoint,
            user_id=owner_id,
            status=status,
            _binding_version=5,
        )
        monkeypatch.setattr(webpush, "async_session", _same_session_factory(db_session))

        await webpush._apply_push_result_side_effects(
            [mismatched] if status == "gone" else [],
            [mismatched] if status == "sent" else [],
        )

        await db_session.rollback()
        kept = await db_session.get(PushSubscription, sub_id)
        assert kept is not None
        assert kept.last_seen_at is None
        assert kept.endpoint == _TEST_ENDPOINT

        await webpush._apply_push_result_side_effects(
            [matching] if status == "gone" else [],
            [matching] if status == "sent" else [],
        )

        await db_session.rollback()
        after = await db_session.get(PushSubscription, sub_id)
        if status == "gone":
            assert after is None
        else:
            assert after is not None
            assert after.last_seen_at is not None


# Exact request, result and event of one delivery.


_OWNER = uuid.UUID("0190d1c2-6c1a-7b3d-8e4f-1234567890ab")
_ENDPOINT = "https://push.example.test/device"


def _device(**overrides: object) -> SimpleNamespace:
    values: dict[str, object] = {
        "id": uuid.UUID(int=7),
        "endpoint": f"  {_ENDPOINT}  ",
        "p256dh": "synthetic-p256dh",
        "auth": "synthetic-auth",
        "user": None,
        "user_id": _OWNER,
        "binding_version": 4,
        "created_at": None,
    }
    return SimpleNamespace(**(values | overrides))


@contextmanager
def _provider(**overrides: object):
    session = MagicMock()
    response = requests.Response()
    response.status_code = 201
    doubles = SimpleNamespace(
        session=session,
        validate=MagicMock(),
        resolve=MagicMock(return_value=[("93.184.216.34", 443)]),
        pin=MagicMock(return_value=session),
        send=MagicMock(return_value=response),
        events=MagicMock(),
    )
    for name, value in overrides.items():
        setattr(doubles, name, value)
    with (
        patch.object(webpush, "validate_public_https_url", doubles.validate),
        patch.object(webpush, "validate_and_resolve", doubles.resolve),
        patch.object(webpush, "_create_pinned_webpush_session", doubles.pin),
        patch.object(webpush, "webpush", doubles.send),
        patch.object(webpush, "_log_event", doubles.events),
    ):
        yield doubles


def test_an_accepted_delivery_sends_the_exact_request() -> None:
    data = {"title": "Привет", "ttl": 30, "urgency": "high", "topic": "news"}
    with _provider() as provider:
        result = webpush.send_web_push(_device(), data)

    provider.validate.assert_called_once_with(_ENDPOINT)
    provider.resolve.assert_called_once_with(_ENDPOINT)
    provider.pin.assert_called_once_with(_ENDPOINT, ("93.184.216.34", 443))
    sent = provider.send.call_args.kwargs
    assert sent == {
        "subscription_info": {
            "endpoint": _ENDPOINT,
            "keys": {"p256dh": "synthetic-p256dh", "auth": "synthetic-auth"},
        },
        "data": sent["data"],
        "vapid_private_key": webpush.settings.VAPID_PRIVATE_KEY,
        "vapid_claims": {"sub": webpush.settings.WEBPUSH_SUBJECT},
        "headers": {"TTL": "30", "Urgency": "high", "Topic": "news"},
        "timeout": 15.0,
        "ttl": 30,
        "requests_session": provider.session,
    }
    assert "Привет" in sent["data"]
    provider.session.close.assert_called_once_with()
    assert result == webpush.WebPushResult(
        subscription_id=uuid.UUID(int=7),
        endpoint=f"  {_ENDPOINT}  ",
        user_id=_OWNER,
        status="sent",
        status_code=201,
    )
    assert result._binding_version == 4
    provider.events.assert_called_once_with(
        "send",
        user_id=_OWNER,
        endpoint=f"  {_ENDPOINT}  ",
        status="sent",
        status_code=201,
    )


@pytest.mark.parametrize(
    ("stored", "generation"), [(None, 0), (0, 0), ("4", None), (True, None)]
)
def test_the_binding_generation_is_taken_only_from_a_loaded_integer(
    stored: object, generation: int | None
) -> None:
    with _provider():
        result = webpush.send_web_push(_device(binding_version=stored), {})

    assert result._binding_version == generation


def test_a_row_without_owner_or_generation_still_delivers() -> None:
    device = _device(user_id=None)
    del device.binding_version
    with _provider() as provider:
        result = webpush.send_web_push(device, {})

    assert (result.user_id, result._binding_version) == (None, None)
    assert provider.send.call_args.kwargs["headers"] == {"TTL": "3600"}


@pytest.mark.parametrize(
    ("overrides", "stage", "message"),
    [
        (
            {"validate": MagicMock(side_effect=ValueError("bad"))},
            "endpoint_url_validation",
            "bad",
        ),
        (
            {"resolve": MagicMock(side_effect=ValueError("no name"))},
            "dns_resolution",
            "no name",
        ),
        (
            {"resolve": MagicMock(return_value=("93.184.216.34",))},
            "resolved_address_validation",
            "DNS resolver returned an invalid address list",
        ),
        (
            {"resolve": MagicMock(return_value=[])},
            "resolved_address_validation",
            "DNS resolver returned no addresses",
        ),
        (
            {"pin": MagicMock(side_effect=OSError("no socket"))},
            "pinned_session_creation",
            "no socket",
        ),
        (
            {"send": MagicMock(side_effect=TimeoutError("late"))},
            "webpush_request",
            "late",
        ),
    ],
)
def test_a_local_failure_names_the_stage_it_happened_in(
    overrides: dict[str, object], stage: str, message: str
) -> None:
    with _provider(**overrides) as provider, patch.object(webpush, "logger") as log:
        result = webpush.send_web_push(_device(), {})

    assert (result.status, result.error, result.status_code) == (
        "error",
        message,
        None,
    )
    assert (result.user_id, result._binding_version) == (_OWNER, 4)
    assert result.subscription_id == uuid.UUID(int=7)
    assert result.endpoint == f"  {_ENDPOINT}  "
    error_type = next(iter(overrides.values())).side_effect
    name = type(error_type).__name__ if error_type else "ValueError"
    provider.events.assert_called_once_with(
        "send",
        level=logging.ERROR,
        user_id=_OWNER,
        endpoint=f"  {_ENDPOINT}  ",
        status="error",
        error_type=name,
        error_stage=stage,
    )
    log.error.assert_called_once_with(
        "webpush.send",
        extra={
            "user_id": _OWNER,
            "endpoint": webpush._mask_endpoint(_ENDPOINT),
            "error_type": name,
            "error_stage": stage,
            "error": message,
        },
    )


@pytest.mark.parametrize(
    ("code", "message", "status"),
    [
        (404, "failed", "gone"),
        (410, "failed", "gone"),
        (None, "410 Gone", "gone"),
        (None, "HTTP 404 Not Found", "gone"),
        (500, "failed", "error"),
        (None, "see https://push.test/410 later", "error"),
    ],
)
def test_a_provider_rejection_is_classified_without_keeping_its_body(
    code: int | None, message: str, status: str
) -> None:
    response = None if code is None else SimpleNamespace(status_code=code)
    failure = WebPushException(message, response=response)
    with _provider(send=MagicMock(side_effect=failure)) as provider:
        result = webpush.send_web_push(_device(), {})

    assert result == webpush.WebPushResult(
        subscription_id=uuid.UUID(int=7),
        endpoint=f"  {_ENDPOINT}  ",
        user_id=_OWNER,
        status=status,
        status_code=code,
        error="push provider rejected delivery",
    )
    assert result._binding_version == 4
    expected: dict[str, object] = {
        "user_id": _OWNER,
        "endpoint": f"  {_ENDPOINT}  ",
        "status": status,
        "status_code": code,
        "error_stage": "webpush_request",
    }
    if status == "gone":
        expected["subscription_age"] = "unknown"
    provider.events.assert_called_once_with("send", **expected)
    provider.session.close.assert_called_once_with()


@pytest.mark.parametrize(
    ("response", "code"),
    [
        (100, 100),
        (599, 599),
        (99, None),
        (600, None),
        ("201", None),
    ],
)
def test_only_a_real_http_status_is_reported(
    response: object, code: int | None
) -> None:
    answer = requests.Response()
    answer.status_code = response
    with _provider(send=MagicMock(return_value=answer)):
        result = webpush.send_web_push(_device(), {})

    assert result.status_code == code


# Waiting, logging and engine set-up around a delivery.


@pytest.mark.asyncio
async def test_a_delivery_that_outlives_the_wait_is_reported_as_timed_out(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    release = threading.Event()
    device = _device()

    def slow(sub: object, prepared: object) -> webpush.WebPushResult:
        release.wait()
        return webpush.WebPushResult(device.id, device.endpoint, _OWNER, "sent")

    monkeypatch.setattr(webpush, "send_web_push", slow)
    monkeypatch.setattr(webpush, "_PUSH_CALL_TIMEOUT_SECONDS", 0.01)
    events = MagicMock()
    monkeypatch.setattr(webpush, "_log_event", events)
    before = asyncio.all_tasks()
    try:
        result = await webpush._send_push_async(device, {})
    finally:
        release.set()
        await asyncio.gather(*(asyncio.all_tasks() - before))

    assert result == webpush.WebPushResult(
        subscription_id=device.id,
        endpoint=device.endpoint,
        user_id=_OWNER,
        status="error",
        error="push delivery timed out",
    )
    events.assert_called_once_with(
        "send",
        level=logging.WARNING,
        user_id=_OWNER,
        endpoint=device.endpoint,
        status="error",
        error="push_timeout",
    )


def test_an_event_is_logged_without_empty_fields_or_the_endpoint_path() -> None:
    with patch.object(webpush, "logger") as log:
        webpush._log_event(
            "send", endpoint="https://push.example.test/secret", status_code=None
        )
        webpush._log_event("cleanup", level=logging.ERROR, count=0)

    first, second = log.log.call_args_list
    assert first.args == (logging.INFO, "webpush.%s", "send")
    assert first.kwargs == {
        "extra": {
            "endpoint": webpush._mask_endpoint("https://push.example.test/secret"),
            "event": "send",
        }
    }
    assert second.args == (logging.ERROR, "webpush.%s", "cleanup")
    assert second.kwargs == {"extra": {"count": 0, "event": "cleanup"}}


def test_the_synchronous_engine_is_created_once_with_safe_options(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = object()
    create = MagicMock(return_value=engine)
    factory = MagicMock()
    monkeypatch.setattr(webpush, "_Session", None)
    monkeypatch.setattr(webpush, "_sync_engine", None)
    monkeypatch.setattr(webpush, "create_engine", create)
    monkeypatch.setattr(webpush, "sessionmaker", factory)
    monkeypatch.setattr(webpush, "_get_sync_url", lambda: "sqlite:///synthetic.db")

    webpush._initialize_sync_resources()
    webpush._initialize_sync_resources()

    create.assert_called_once_with(
        "sqlite:///synthetic.db",
        pool_pre_ping=True,
        future=True,
        hide_parameters=True,
    )
    factory.assert_called_once_with(bind=engine, autocommit=False, autoflush=False)
    assert webpush._sync_engine is engine
    assert webpush._Session is factory.return_value


@pytest.mark.parametrize(
    ("invalidated", "original", "expected"),
    [
        (False, SimpleNamespace(sqlstate="40P01"), True),
        (False, SimpleNamespace(pgcode="40P01"), True),
        (False, SimpleNamespace(sqlstate="40001"), False),
        (False, object(), False),
        (True, SimpleNamespace(sqlstate="40P01"), False),
    ],
)
def test_only_a_live_deadlock_is_recognised(
    invalidated: bool, original: object, expected: bool
) -> None:
    error = DBAPIError(None, None, Exception("synthetic"))
    error.orig = original
    error.connection_invalidated = invalidated

    assert webpush._is_postgres_deadlock(error) is expected


@pytest.mark.parametrize(
    ("answers", "message"),
    [
        ([], "DNS resolver returned no addresses"),
        (["junk"], "DNS resolver returned an invalid address"),
        ([(1, 2, 3, 4)], "DNS resolver returned an invalid address"),
        (
            [(1, 2, 3, 4, ("93.184.216.34",))],
            "DNS resolver returned an invalid address",
        ),
        ([(1, 2, 3, 4, (5, 443))], "DNS resolver returned an invalid address"),
        ([(1, 2, 3, 4, ("10.0.0.1", 443))], "URL resolved to a non-global address"),
        ([(1, 2, 3, 4, ("::", 443))], "URL resolved to an unspecified address"),
    ],
)
@pytest.mark.asyncio
async def test_a_bad_resolver_answer_is_refused_with_its_reason(
    answers: list, message: str
) -> None:
    loop = asyncio.get_running_loop()
    with (
        patch.object(loop, "getaddrinfo", AsyncMock(return_value=answers)),
        pytest.raises(ValueError) as caught,
    ):
        await webpush._validate_public_endpoint_dns(_ENDPOINT)

    assert str(caught.value) == message


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("endpoint", "port"), [(_ENDPOINT, 443), (f"{_ENDPOINT[:-7]}:8443/d", 8443)]
)
async def test_the_endpoint_is_resolved_for_tcp_on_its_port(
    endpoint: str, port: int
) -> None:
    loop = asyncio.get_running_loop()
    resolve = AsyncMock(return_value=[(1, 2, 3, 4, ("93.184.216.34", port))])
    with patch.object(loop, "getaddrinfo", resolve):
        await webpush._validate_public_endpoint_dns(endpoint)

    resolve.assert_awaited_once_with(
        "push.example.test",
        port,
        type=socket.SOCK_STREAM,
        proto=socket.IPPROTO_TCP,
    )


@pytest.mark.asyncio
async def test_resolution_failure_and_missing_host_are_named() -> None:
    loop = asyncio.get_running_loop()
    with (
        patch.object(loop, "getaddrinfo", AsyncMock(side_effect=socket.gaierror)),
        pytest.raises(ValueError) as failed,
    ):
        await webpush._validate_public_endpoint_dns(_ENDPOINT)
    with pytest.raises(ValueError) as missing:
        await webpush._validate_public_endpoint_dns("https:///path")

    assert str(failed.value) == "DNS resolution failed for push.example.test"
    assert str(missing.value) == "URL has no hostname"
