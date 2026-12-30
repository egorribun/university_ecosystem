"""One push send has one deadline, reads no answer body and has threads of its own.

The push service is a real socket here, so the limits are proved on the transport
that production uses and not on a stand-in of it.
"""

from __future__ import annotations

import asyncio
import base64
import os
import socket
import ssl
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import TYPE_CHECKING
from urllib.parse import urlparse
from uuid import uuid4

import pytest
import requests
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

import app.services.push_service as push_service
import app.services.webpush as webpush

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator
    from pathlib import Path

_PROVIDER_HOST = "push.example.test"
# Between two dripped bytes: far below every per-wait timeout used here, so only a
# limit on the whole exchange can end it.
_PAUSE_SECONDS = 0.1


@dataclass
class _Provider:
    port: int = 0
    connected: threading.Event = field(default_factory=threading.Event)
    completed: threading.Event = field(default_factory=threading.Event)
    stop: threading.Event = field(default_factory=threading.Event)

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}/push"


def _read_request(connection: socket.socket) -> None:
    received = b""
    while b"\r\n\r\n" not in received:
        received += connection.recv(65536)
    head, _, body = received.partition(b"\r\n\r\n")
    length = 0
    for line in head.lower().split(b"\r\n"):
        if line.startswith(b"content-length:"):
            length = int(line.split(b":", 1)[1])
    while len(body) < length:
        body += connection.recv(65536)


@contextmanager
def _provider(
    prompt: bytes,
    dripped: bytes,
    *,
    tls: ssl.SSLContext | None = None,
    before_response: Callable[[], None] | None = None,
) -> Iterator[_Provider]:
    """Answer one request: ``prompt`` at once, ``dripped`` one byte at a time.

    ``completed`` is set only when the whole answer went out.
    """
    provider = _Provider()
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    listener.settimeout(10)
    provider.port = listener.getsockname()[1]

    def answer() -> None:
        try:
            connection, _ = listener.accept()
            provider.connected.set()
            connection.settimeout(10)
            if tls is not None:
                connection = tls.wrap_socket(connection, server_side=True)
            with connection:
                _read_request(connection)
                if before_response is not None:
                    before_response()
                connection.sendall(prompt)
                for byte in dripped:
                    if provider.stop.wait(_PAUSE_SECONDS):
                        return
                    connection.sendall(bytes([byte]))
                provider.completed.set()
        except OSError:
            return  # The client gave up, or never came.

    server = threading.Thread(target=answer)
    server.start()
    try:
        yield provider
    finally:
        provider.stop.set()
        listener.close()
        server.join(timeout=15)
        assert not server.is_alive()


def _certificate(
    subject: str,
    public_key: ec.EllipticCurvePublicKey,
    issuer: str,
    issuer_key: ec.EllipticCurvePrivateKey,
    *,
    authority: bool,
) -> x509.Certificate:
    now = datetime.now(UTC)
    builder = (
        x509.CertificateBuilder()
        .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, subject)]))
        .issuer_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, issuer)]))
        .public_key(public_key)
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(days=1))
        .not_valid_after(now + timedelta(days=1))
        .add_extension(
            x509.BasicConstraints(ca=authority, path_length=None), critical=True
        )
        .add_extension(
            x509.SubjectKeyIdentifier.from_public_key(public_key), critical=False
        )
        .add_extension(
            x509.AuthorityKeyIdentifier.from_issuer_public_key(issuer_key.public_key()),
            critical=False,
        )
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                content_commitment=False,
                key_encipherment=False,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=authority,
                crl_sign=authority,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
    )
    if not authority:
        builder = builder.add_extension(
            x509.SubjectAlternativeName([x509.DNSName(subject)]), critical=False
        ).add_extension(
            x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False
        )
    return builder.sign(issuer_key, hashes.SHA256())


@pytest.fixture
def provider_tls(tmp_path: Path) -> tuple[ssl.SSLContext, str]:
    """A server context for the provider name and the authority that vouches for it."""
    authority_key = ec.generate_private_key(ec.SECP256R1())
    server_key = ec.generate_private_key(ec.SECP256R1())
    authority = _certificate(
        "test authority",
        authority_key.public_key(),
        "test authority",
        authority_key,
        authority=True,
    )
    server = _certificate(
        _PROVIDER_HOST,
        server_key.public_key(),
        "test authority",
        authority_key,
        authority=False,
    )
    authority_file = tmp_path / "authority.pem"
    authority_file.write_bytes(authority.public_bytes(serialization.Encoding.PEM))
    chain_file = tmp_path / "server.pem"
    chain_file.write_bytes(
        server.public_bytes(serialization.Encoding.PEM)
        + server_key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(chain_file)
    return context, str(authority_file)


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


@pytest.fixture
def local_provider_reachable(
    monkeypatch: pytest.MonkeyPatch, provider_tls: tuple[ssl.SSLContext, str]
) -> ssl.SSLContext:
    """Let the real send path reach a provider on this computer.

    Only the address checks, which rightly refuse the loopback, the trusted
    authority and the signing key differ from production.
    """
    context, authority_file = provider_tls
    monkeypatch.setattr(
        webpush, "_reject_non_global_resolved_addresses", lambda _addresses: None
    )
    monkeypatch.setattr(
        webpush,
        "validate_and_resolve",
        lambda url: [("127.0.0.1", urlparse(url).port)],
    )
    create = webpush._create_pinned_webpush_session

    def trusting(endpoint: str, address: tuple[str, int]) -> object:
        session = create(endpoint, address)
        session.verify = authority_file
        return session

    monkeypatch.setattr(webpush, "_create_pinned_webpush_session", trusting)
    signing_key = ec.generate_private_key(ec.SECP256R1())
    monkeypatch.setattr(
        webpush.settings,
        "VAPID_PRIVATE_KEY",
        _b64(signing_key.private_numbers().private_value.to_bytes(32, "big")),
    )
    monkeypatch.setattr(webpush.settings, "WEBPUSH_SUBJECT", "mailto:p@example.test")
    return context


def _device(port: int = 443) -> SimpleNamespace:
    browser_key = ec.generate_private_key(ec.SECP256R1()).public_key()
    return SimpleNamespace(
        id=uuid4(),
        user_id=uuid4(),
        endpoint=f"https://{_PROVIDER_HOST}:{port}/push",
        p256dh=_b64(
            browser_key.public_bytes(
                serialization.Encoding.X962,
                serialization.PublicFormat.UncompressedPoint,
            )
        ),
        auth=_b64(os.urandom(16)),
        user=None,
        created_at=None,
        binding_version=0,
    )


def _sent(device: SimpleNamespace) -> webpush.WebPushResult:
    return webpush.WebPushResult(device.id, device.endpoint, device.user_id, "sent")


@pytest.mark.parametrize(
    ("prompt", "dripped"),
    [
        (b"", b"HTTP/1.1 201 Created\r\n\r\n"),
        (b"HTTP/1.1 201 Created\r\n", b"X-Filler: aaaaaaaaaaaaaaaa\r\n\r\n"),
    ],
    ids=["status-line", "headers"],
)
def test_a_dripping_answer_head_is_cut_at_the_deadline(
    prompt: bytes, dripped: bytes
) -> None:
    with (
        _provider(prompt, dripped) as provider,
        webpush._NoRedirectWebPushSession() as session,
    ):
        with pytest.raises(requests.exceptions.Timeout):
            session.post(provider.url, data=b"message", timeout=0.5)
        assert not provider.completed.is_set()


@pytest.mark.parametrize(
    "status_and_headers",
    [
        b"HTTP/1.1 201 Created\r\n",
        b"HTTP/1.1 307 Temporary Redirect\r\n"
        b"Location: https://push.example.test/next\r\n",
    ],
    ids=["accepted", "redirect"],
)
def test_the_answer_body_is_never_read(status_and_headers: bytes) -> None:
    with (
        _provider(
            status_and_headers + b"Content-Length: 20\r\n\r\n", b"x" * 20
        ) as provider,
        webpush._NoRedirectWebPushSession() as session,
    ):
        response = session.post(provider.url, data=b"message", timeout=30)

        assert not provider.completed.is_set()
        assert response.status_code == int(status_and_headers.split()[1])
        assert response.content == b""


def test_a_prompt_provider_is_reported_as_sent_over_the_pinned_connection(
    local_provider_reachable: ssl.SSLContext,
) -> None:
    accepted = b"HTTP/1.1 201 Created\r\nContent-Length: 0\r\n\r\n"

    with _provider(accepted, b"", tls=local_provider_reachable) as provider:
        result = webpush.send_web_push(_device(provider.port), {"title": "Prompt"})

    assert (result.status, result.status_code, result.error) == ("sent", 201, None)
    assert not result.outcome_unknown


def test_a_send_cut_after_the_request_left_may_have_arrived(
    monkeypatch: pytest.MonkeyPatch, local_provider_reachable: ssl.SSLContext
) -> None:
    monkeypatch.setattr(webpush, "_PUSH_CALL_TIMEOUT_SECONDS", 0.5)

    with _provider(
        b"", b"HTTP/1.1 201 Created\r\n\r\n", tls=local_provider_reachable
    ) as provider:
        result = webpush.send_web_push(_device(provider.port), {"title": "Slow"})
        assert not provider.completed.is_set()

    assert (result.status, result.error) == ("error", "push delivery deadline exceeded")
    assert result.outcome_unknown


def test_an_address_lookup_that_used_the_whole_time_sends_nothing(
    monkeypatch: pytest.MonkeyPatch, local_provider_reachable: ssl.SSLContext
) -> None:
    elapsed = [0.0]
    monkeypatch.setattr(
        webpush,
        "time",
        SimpleNamespace(monotonic=lambda: elapsed[0]),
        raising=False,
    )
    lookup = webpush.validate_and_resolve

    def slow_lookup(url: str) -> object:
        elapsed[0] += 3600.0
        return lookup(url)

    monkeypatch.setattr(webpush, "validate_and_resolve", slow_lookup)
    accepted = b"HTTP/1.1 201 Created\r\nContent-Length: 0\r\n\r\n"

    with _provider(accepted, b"", tls=local_provider_reachable) as provider:
        result = webpush.send_web_push(_device(provider.port), {"title": "Late"})
        assert not provider.connected.is_set()

    assert result.status == "error"
    assert not result.outcome_unknown


def test_a_connection_drop_before_the_deadline_is_not_masked_as_a_deadline() -> None:
    with (
        _provider(b"", b"") as provider,
        webpush._NoRedirectWebPushSession() as session,
    ):
        with pytest.raises(requests.exceptions.ConnectionError) as exc_info:
            session.post(provider.url, data=b"message", timeout=30)

        assert not isinstance(exc_info.value, webpush.PushDeadlineExceeded)


def test_a_connection_drop_after_the_deadline_is_reported_as_deadline_exceeded(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    elapsed = [0.0]
    monkeypatch.setattr(
        webpush,
        "time",
        SimpleNamespace(monotonic=lambda: elapsed[0]),
    )

    def expire() -> None:
        elapsed[0] = 3600.0

    with (
        _provider(b"", b"", before_response=expire) as provider,
        webpush._NoRedirectWebPushSession() as session,
    ):
        with pytest.raises(webpush.PushDeadlineExceeded) as exc_info:
            session.post(provider.url, data=b"message", timeout=30)

        assert exc_info.value.request_sent is True


def test_exhausting_the_deadline_between_header_reads_cuts_the_exchange(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    elapsed = [0.0]
    monkeypatch.setattr(
        webpush,
        "time",
        SimpleNamespace(monotonic=lambda: elapsed[0]),
    )

    def expire() -> None:
        elapsed[0] = 3600.0

    with (
        _provider(
            b"HTTP/1.1 201 Created\r\n",
            b"X-Filler: a\r\n\r\n",
            before_response=expire,
        ) as provider,
        webpush._NoRedirectWebPushSession() as session,
    ):
        with pytest.raises(webpush.PushDeadlineExceeded) as exc_info:
            session.post(provider.url, data=b"message", timeout=30)

        assert exc_info.value.request_sent is True
        assert not provider.completed.is_set()


def test_stuck_pushes_leave_the_threads_of_other_work_free(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    release = threading.Event()

    async def exercise() -> str:
        loop = asyncio.get_running_loop()
        under_way = asyncio.Event()

        def stuck(device: SimpleNamespace, _payload: object) -> webpush.WebPushResult:
            loop.call_soon_threadsafe(under_way.set)
            release.wait()
            return _sent(device)

        monkeypatch.setattr(webpush, "send_web_push", stuck)
        loop.set_default_executor(ThreadPoolExecutor(max_workers=1))
        pushes = [
            asyncio.create_task(webpush._send_push_async(_device(), {}))
            for _ in range(3)
        ]
        try:
            async with asyncio.timeout(5):
                await under_way.wait()
                return await asyncio.to_thread(str, "done")
        finally:
            release.set()
            await asyncio.gather(*pushes)

    assert asyncio.run(exercise()) == "done"


async def test_a_broadcast_send_runs_on_the_push_threads(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    device = _device()
    threads: list[str] = []

    def record(subscription: SimpleNamespace, _payload: object) -> object:
        threads.append(threading.current_thread().name)
        return _sent(subscription)

    monkeypatch.setattr(push_service, "send_web_push", record)

    assert await push_service._deliver_to_subscription(device, {}) == _sent(device)
    assert threads[0].startswith("web-push")


async def test_push_threads_are_given_back_at_cleanup_and_made_again(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    device = _device()
    monkeypatch.setattr(
        webpush, "send_web_push", lambda subscription, _payload: _sent(subscription)
    )
    assert await webpush._send_push_async(device, {}) == _sent(device)
    first = webpush._get_push_executor()

    webpush.cleanup()

    with pytest.raises(RuntimeError):
        first.submit(str)
    assert await webpush._send_push_async(device, {}) == _sent(device)
    assert webpush._get_push_executor() is not first


async def test_a_send_under_way_is_waited_for_instead_of_reported_as_failed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    release = threading.Event()
    device = _device()

    def late(subscription: SimpleNamespace, _payload: object) -> object:
        release.wait()
        return _sent(subscription)

    waits: list[float] = []

    def wait_window(seconds: float) -> object:
        waits.append(seconds)
        if len(waits) == 1:
            return asyncio.timeout(0.05)  # Ends while the send is still out.
        release.set()
        return asyncio.timeout(5)

    monkeypatch.setattr(webpush, "send_web_push", late)
    monkeypatch.setattr(
        webpush,
        "asyncio",
        SimpleNamespace(**{**vars(asyncio), "timeout": wait_window}),
    )
    before = asyncio.all_tasks()
    try:
        result = await webpush._send_push_async(device, {})
    finally:
        release.set()
        await asyncio.gather(*(asyncio.all_tasks() - before))

    assert result == _sent(device)
    assert waits == [webpush._PUSH_CALL_TIMEOUT_SECONDS] * 2


@pytest.mark.parametrize("timeout", [False, True], ids=["false", "true"])
def test_bool_timeout_falls_back_to_default_deadline(
    monkeypatch: pytest.MonkeyPatch, timeout: bool
) -> None:
    monkeypatch.setattr(webpush, "time", SimpleNamespace(monotonic=lambda: 100.0))
    seen_timeouts: list[object] = []

    def fake_request(
        _self: requests.Session,
        _method: object,
        _url: object,
        **kwargs: object,
    ) -> requests.Response:
        seen_timeouts.append(kwargs.get("timeout"))
        response = requests.Response()
        response.status_code = 201
        return response

    monkeypatch.setattr(requests.Session, "request", fake_request)

    with webpush._NoRedirectWebPushSession() as session:
        response = session.post(
            "https://push.example.test/push", data=b"message", timeout=timeout
        )

    assert response.status_code == 201
    assert seen_timeouts == [webpush._PUSH_SEND_DEADLINE_SECONDS]
