"""Behavior tests for Web Push pinned HTTPS transport and sync engine lifecycle."""

from __future__ import annotations

import asyncio
import socket
from types import SimpleNamespace
from typing import TYPE_CHECKING, cast
from unittest.mock import AsyncMock, MagicMock

import pytest
import requests

import app.services.webpush as webpush
from tests.helpers.log_events import captured_log_events

if TYPE_CHECKING:
    from pathlib import Path

    from sqlalchemy.engine import Engine
    from sqlalchemy.orm import Session, sessionmaker

_TEST_HOST = "push.example.test"
_TEST_ENDPOINT = f"https://{_TEST_HOST}/subscription"
_TEST_PORTED_ENDPOINT = f"https://{_TEST_HOST}:8443/subscription"
_PUBLIC_IP = "93.184.216.34"
_COLON_USERINFO_ENDPOINT = "https://" + ":" + "sample" + f"@{_TEST_HOST}/subscription"
_NO_HOSTNAME_ENDPOINT = "https:///push"


def _get_pinned_adapter(
    session: webpush._PinnedWebPushSession, endpoint: str
) -> webpush._PinnedHTTPSAdapter:
    adapter = session.get_adapter(endpoint)
    assert isinstance(adapter, webpush._PinnedHTTPSAdapter)
    return adapter


def _fake_event_loop(resolver: AsyncMock) -> asyncio.AbstractEventLoop:
    return cast("asyncio.AbstractEventLoop", SimpleNamespace(getaddrinfo=resolver))


class TestPinnedHTTPSAdapterPoolKey:
    """Origin validation and TLS forwarding for pinned HTTPS connections."""

    @pytest.mark.parametrize(
        "target",
        [
            pytest.param(f"http://{_TEST_HOST}/subscription", id="scheme"),
            pytest.param("https://other.example.test/subscription", id="hostname"),
            pytest.param(f"https://{_TEST_HOST}:8443/subscription", id="port_only"),
            pytest.param(
                f"https://alice@{_TEST_HOST}/subscription", id="username_only"
            ),
            pytest.param(_COLON_USERINFO_ENDPOINT, id="userinfo_with_colon"),
        ],
    )
    def test_rejects_mismatched_origin_with_exact_message(self, target: str) -> None:
        with webpush._create_pinned_webpush_session(
            _TEST_ENDPOINT, (_PUBLIC_IP, 443)
        ) as session:
            adapter = _get_pinned_adapter(session, _TEST_ENDPOINT)
            request = requests.Request("POST", target).prepare()
            with pytest.raises(ValueError) as exc_info:
                adapter.build_connection_pool_key_attributes(request, verify=True)

        assert str(exc_info.value) == "Request does not match the pinned HTTPS origin"

    def test_rejects_disabled_tls_verification_with_exact_message(self) -> None:
        with webpush._create_pinned_webpush_session(
            _TEST_ENDPOINT, (_PUBLIC_IP, 443)
        ) as session:
            adapter = _get_pinned_adapter(session, _TEST_ENDPOINT)
            request = requests.Request("POST", _TEST_ENDPOINT).prepare()
            with pytest.raises(ValueError) as exc_info:
                adapter.build_connection_pool_key_attributes(request, verify=False)

        assert str(exc_info.value) == "Pinned HTTPS delivery requires TLS verification"

    def test_forwards_custom_ca_bundle_and_client_certificate(
        self, tmp_path: Path
    ) -> None:
        ca_bundle = tmp_path / "ca-bundle.pem"
        client_cert = tmp_path / "client.pem"
        client_key = tmp_path / "client.key"
        ca_bundle.touch()
        client_cert.touch()
        client_key.touch()

        with webpush._create_pinned_webpush_session(
            _TEST_ENDPOINT, (_PUBLIC_IP, 443)
        ) as session:
            adapter = _get_pinned_adapter(session, _TEST_ENDPOINT)
            request = requests.Request("POST", _TEST_ENDPOINT).prepare()
            host_params, pool_kwargs = adapter.build_connection_pool_key_attributes(
                request,
                verify=str(ca_bundle),
                cert=(str(client_cert), str(client_key)),
            )

        assert host_params == {
            "scheme": "https",
            "host": _PUBLIC_IP,
            "port": 443,
        }
        assert pool_kwargs == {
            "ca_certs": str(ca_bundle),
            "cert_reqs": "CERT_REQUIRED",
            "cert_file": str(client_cert),
            "key_file": str(client_key),
            "assert_hostname": _TEST_HOST,
            "server_hostname": _TEST_HOST,
        }


class TestPinnedHTTPSAdapterHeaders:
    """Host header preservation and casing on pinned HTTPS requests."""

    def test_preserves_exact_host_header_key_on_prepared_request(self) -> None:
        request = requests.Request("POST", _TEST_PORTED_ENDPOINT).prepare()

        with webpush._create_pinned_webpush_session(
            _TEST_PORTED_ENDPOINT, (_PUBLIC_IP, 8443)
        ) as session:
            adapter = _get_pinned_adapter(session, _TEST_PORTED_ENDPOINT)
            adapter.add_headers(request)

        assert request.headers["Host"] == f"{_TEST_HOST}:8443"
        assert "Host" in list(request.headers.keys())


class TestNonGlobalEndpointHostValidation:
    """Rejection of non-global IP literal hosts."""

    @pytest.mark.parametrize(
        "endpoint",
        ["https://192.0.2.1/push", "https://127.0.0.1/push"],
    )
    def test_rejects_non_global_ip_literal_with_exact_message(
        self, endpoint: str
    ) -> None:
        with pytest.raises(ValueError) as exc_info:
            webpush._reject_non_global_endpoint_host(endpoint)

        assert str(exc_info.value) == "URL host must be a globally routable address"


class TestNonGlobalResolvedAddressValidation:
    """Rejection of invalid, unspecified, and non-global DNS answers."""

    @pytest.mark.parametrize(
        "invalid_entry",
        [
            pytest.param(123, id="non_string_non_tuple"),
            pytest.param((), id="empty_tuple"),
            pytest.param((123, 443), id="non_string_tuple_host"),
        ],
    )
    def test_rejects_non_string_and_non_tuple_entries_with_exact_message(
        self, invalid_entry: object
    ) -> None:
        entries = cast("list[tuple[str, int] | str]", [invalid_entry])
        with pytest.raises(ValueError) as exc_info:
            webpush._reject_non_global_resolved_addresses(entries)

        assert str(exc_info.value) == "DNS resolver returned an invalid address"

    @pytest.mark.parametrize(
        "entries",
        [
            pytest.param(["not-an-ip"], id="string_entry"),
            pytest.param([("not-an-ip", 443)], id="tuple_entry"),
        ],
    )
    def test_rejects_unparseable_address_with_exact_message(
        self, entries: list[tuple[str, int] | str]
    ) -> None:
        with pytest.raises(ValueError) as exc_info:
            webpush._reject_non_global_resolved_addresses(entries)

        assert str(exc_info.value) == "DNS resolver returned an invalid address"

    @pytest.mark.parametrize(
        "entries",
        [
            pytest.param(["192.0.2.1"], id="documentation_ipv4"),
            pytest.param(["10.0.0.1"], id="private_ipv4"),
            pytest.param([("192.0.2.1", 443)], id="tuple_non_global_ipv4"),
        ],
    )
    def test_rejects_non_global_resolved_address_with_exact_message(
        self, entries: list[tuple[str, int] | str]
    ) -> None:
        with pytest.raises(ValueError) as exc_info:
            webpush._reject_non_global_resolved_addresses(entries)

        assert str(exc_info.value) == "URL resolved to a non-global address"

    def test_rejects_unspecified_resolved_address_with_exact_message(self) -> None:
        with pytest.raises(ValueError) as exc_info:
            webpush._reject_non_global_resolved_addresses(["::"])

        assert str(exc_info.value) == "URL resolved to an unspecified address"


class TestValidatePublicEndpointDns:
    """Async endpoint hostname and getaddrinfo response validation."""

    @pytest.mark.asyncio
    async def test_rejects_endpoint_without_hostname_with_exact_message(self) -> None:
        with pytest.raises(ValueError) as exc_info:
            await webpush._validate_public_endpoint_dns(_NO_HOSTNAME_ENDPOINT)

        assert str(exc_info.value) == "URL has no hostname"

    @pytest.mark.asyncio
    async def test_rejects_non_global_ip_literal_endpoint_with_exact_message(
        self,
    ) -> None:
        with pytest.raises(ValueError) as exc_info:
            await webpush._validate_public_endpoint_dns("https://192.0.2.1/push")

        assert str(exc_info.value) == "URL host must be a globally routable address"

    @pytest.mark.asyncio
    async def test_rejects_empty_dns_answer_with_exact_message(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        resolver = AsyncMock(return_value=[])
        monkeypatch.setattr(
            asyncio, "get_running_loop", lambda: _fake_event_loop(resolver)
        )

        with pytest.raises(ValueError) as exc_info:
            await webpush._validate_public_endpoint_dns(_TEST_ENDPOINT)

        assert str(exc_info.value) == "DNS resolver returned no addresses"
        resolver.assert_awaited_once_with(
            _TEST_HOST,
            443,
            type=socket.SOCK_STREAM,
            proto=socket.IPPROTO_TCP,
        )

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "malformed_entry",
        [
            pytest.param(
                [
                    socket.AF_INET,
                    socket.SOCK_STREAM,
                    socket.IPPROTO_TCP,
                    "",
                    (_PUBLIC_IP, 443),
                ],
                id="list_of_length_five",
            ),
            pytest.param(
                (
                    socket.AF_INET,
                    socket.SOCK_STREAM,
                    socket.IPPROTO_TCP,
                    (_PUBLIC_IP, 443),
                ),
                id="tuple_of_length_four",
            ),
        ],
    )
    async def test_rejects_malformed_getaddrinfo_entry_with_exact_message(
        self, monkeypatch: pytest.MonkeyPatch, malformed_entry: object
    ) -> None:
        resolver = AsyncMock(return_value=[malformed_entry])
        monkeypatch.setattr(
            asyncio, "get_running_loop", lambda: _fake_event_loop(resolver)
        )

        with pytest.raises(ValueError) as exc_info:
            await webpush._validate_public_endpoint_dns(_TEST_ENDPOINT)

        assert str(exc_info.value) == "DNS resolver returned an invalid address"

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "sockaddr",
        [
            pytest.param(_PUBLIC_IP, id="non_tuple_sockaddr"),
            pytest.param((_PUBLIC_IP,), id="short_sockaddr"),
            pytest.param((123, 443), id="non_string_host"),
        ],
    )
    async def test_rejects_malformed_sockaddr_with_exact_message(
        self, monkeypatch: pytest.MonkeyPatch, sockaddr: object
    ) -> None:
        entry = (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", sockaddr)
        resolver = AsyncMock(return_value=[entry])
        monkeypatch.setattr(
            asyncio, "get_running_loop", lambda: _fake_event_loop(resolver)
        )

        with pytest.raises(ValueError) as exc_info:
            await webpush._validate_public_endpoint_dns(_TEST_ENDPOINT)

        assert str(exc_info.value) == "DNS resolver returned an invalid address"


class TestInitializeSyncResources:
    """Lazy creation and idempotency of the synchronous engine and sessionmaker."""

    def test_is_noop_when_sessionmaker_already_initialized(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        original_engine = webpush._sync_engine
        original_session = webpush._Session
        existing_sessionmaker = cast("sessionmaker[Session]", MagicMock())
        engine_factory = MagicMock()
        session_factory = MagicMock()

        monkeypatch.setattr(webpush, "create_engine", engine_factory)
        monkeypatch.setattr(webpush, "sessionmaker", session_factory)
        webpush._sync_engine = None
        webpush._Session = existing_sessionmaker
        try:
            webpush._initialize_sync_resources()

            engine_factory.assert_not_called()
            session_factory.assert_not_called()
            assert webpush._sync_engine is None
            assert webpush._Session is existing_sessionmaker
        finally:
            webpush._sync_engine = original_engine
            webpush._Session = original_session


class TestCleanup:
    """Reset, disposal, lock ordering, and error logging during cleanup."""

    def test_noop_when_engine_and_sessionmaker_are_absent(self) -> None:
        original_engine = webpush._sync_engine
        original_session = webpush._Session
        webpush._sync_engine = None
        webpush._Session = None
        try:
            webpush.cleanup()

            assert webpush._sync_engine is None
            assert webpush._Session is None
        finally:
            webpush._sync_engine = original_engine
            webpush._Session = original_session

    def test_resets_sessionmaker_when_only_sessionmaker_is_present(self) -> None:
        original_engine = webpush._sync_engine
        original_session = webpush._Session
        webpush._sync_engine = None
        webpush._Session = cast("sessionmaker[Session]", MagicMock())
        try:
            webpush.cleanup()

            assert webpush._sync_engine is None
            assert webpush._Session is None
        finally:
            webpush._sync_engine = original_engine
            webpush._Session = original_session

    def test_disposes_engine_and_resets_when_only_engine_is_present(self) -> None:
        original_engine = webpush._sync_engine
        original_session = webpush._Session
        mock_engine = MagicMock()
        webpush._sync_engine = cast("Engine", mock_engine)
        webpush._Session = None
        try:
            webpush.cleanup()

            assert webpush._sync_engine is None
            assert webpush._Session is None
            mock_engine.dispose.assert_called_once_with()
        finally:
            webpush._sync_engine = original_engine
            webpush._Session = original_session

    @pytest.mark.parametrize(
        "error",
        [
            pytest.param(OSError("disk error"), id="os_error"),
            pytest.param(ConnectionError("socket reset"), id="connection_error"),
        ],
    )
    def test_logs_error_and_keeps_state_cleared_when_dispose_fails(
        self, error: OSError
    ) -> None:
        original_engine = webpush._sync_engine
        original_session = webpush._Session
        mock_engine = MagicMock()
        mock_engine.dispose.side_effect = error
        webpush._sync_engine = cast("Engine", mock_engine)
        webpush._Session = cast("sessionmaker[Session]", MagicMock())
        try:
            with captured_log_events(webpush) as events:
                webpush.cleanup()

            assert webpush._sync_engine is None
            assert webpush._Session is None
            mock_engine.dispose.assert_called_once_with()
            assert [(e["event"], e["log_level"]) for e in events] == [
                ("Failed to dispose webpush engine", "error")
            ]
        finally:
            webpush._sync_engine = original_engine
            webpush._Session = original_session
