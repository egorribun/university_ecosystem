"""What leaves for Sentry when a sign-in fails inside the server.

The SDK is real and initialised by the application's own code; only the
transport is replaced, so the assertions read what would have been sent.
"""

from __future__ import annotations

import copy
import json
import re
from uuid import uuid4

import fakeredis.aioredis
import httpx
import pytest
import sentry_sdk
from sentry_sdk.transport import Transport

from app.auth.security import get_password_hash
from app.core import observability
from app.core.config import settings
from app.services.auth.known_devices import COOKIE_NAME, KnownDevices
from tests.fixtures.infrastructure.infrastructure import _configure_csrf_client
from tests.helpers.synthetic_credentials import make_test_password

# Three base64url parts: any signed token the server issues or receives.
_JWT = re.compile(r"eyJ[\w-]+\.[\w-]+\.[\w-]+")


class _RecordingTransport(Transport):
    """Keeps every envelope item instead of sending it."""

    def __init__(self) -> None:
        super().__init__()
        self.payloads: list[tuple[str, str]] = []

    def capture_envelope(self, envelope) -> None:
        for item in envelope.items:
            if item.payload.json is not None:
                self.payloads.append((item.type, json.dumps(item.payload.json)))


@pytest.fixture
def sentry_events(monkeypatch):
    """Start Sentry the way the application does and record what it sends."""

    transport = _RecordingTransport()
    real_init = observability.sentry_init

    def init_with_recording_transport(**options):
        real_init(**options, transport=transport)

    monkeypatch.setattr(observability, "sentry_init", init_with_recording_transport)
    monkeypatch.setattr(
        settings, "sentry_dsn", f"https://{uuid4().hex}@example.invalid/1"
    )
    monkeypatch.setattr(settings, "sentry_traces_sample_rate", 1.0)
    monkeypatch.setattr(settings, "sentry_profiles_sample_rate", 0.0)
    observability._configure_sentry(None)
    try:
        yield transport.payloads
    finally:
        sentry_sdk.get_client().close()
        sentry_sdk.get_global_scope().set_client(None)


async def test_a_failing_sign_in_sends_no_password_token_or_cookie(
    app, prepare_database, user_factory, sentry_events, monkeypatch
):
    password = make_test_password()
    user = await user_factory(hashed_password=await get_password_hash(password))
    sent = {
        "password": password,
        "presented device mark": uuid4().hex,
        "stale access cookie": uuid4().hex,
        "bearer value": uuid4().hex,
        "internal signature": uuid4().hex,
        "query ticket": uuid4().hex,
        "referer token": uuid4().hex,
    }

    async def _fail_after_the_tokens_exist(self, presented, issued):
        sent["new device mark"] = issued.token
        raise RuntimeError("the device mark could not be stored")

    monkeypatch.setattr(KnownDevices, "_replace", _fail_after_the_tokens_exist)

    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    async with httpx.AsyncClient(
        transport=transport, base_url="http://testserver/api/v1"
    ) as client:
        await _configure_csrf_client(client, "/auth/csrf-cookie")
        client.cookies.set(COOKIE_NAME, sent["presented device mark"])
        client.cookies.set("access_token_v2", sent["stale access cookie"])
        sent["csrf token"] = client.headers["x-csrf-token"]
        response = await client.post(
            "/auth/login/json",
            params={"ticket": sent["query ticket"]},
            json={"email": user.email, "password": password},
            headers={
                "Authorization": f"Bearer {sent['bearer value']}",
                "X-Internal-Signature": sent["internal signature"],
                "Referer": f"http://testserver/confirm?token={sent['referer token']}",
            },
        )
    sentry_sdk.flush()

    assert response.status_code == 500
    assert "new device mark" in sent
    errors = [body for kind, body in sentry_events if kind == "event"]
    assert any("the device mark could not be stored" in body for body in errors)
    leaked = {
        (kind, name)
        for kind, body in sentry_events
        for name, value in sent.items()
        if value in body
    }
    assert not leaked
    assert not [kind for kind, body in sentry_events if _JWT.search(body)]


@pytest.mark.parametrize(
    "event",
    [
        {"message": "worker task failed"},
        {"request": {"method": "POST", "url": "http://testserver/api/v1/x"}},
    ],
)
def test_an_event_with_nothing_to_drop_is_sent_as_it_is(event):
    expected = copy.deepcopy(event)

    assert observability._without_request_secrets(event, {}) == expected


async def test_a_cache_key_holding_a_token_reaches_no_event(sentry_events):
    # The one-time WebSocket ticket is part of its cache key.
    ticket = uuid4().hex
    cache = fakeredis.aioredis.FakeRedis()

    with sentry_sdk.start_transaction(name="issue a ticket"):
        await cache.set(f"ws:ticket:{ticket}", "holder", ex=15)
        sentry_sdk.capture_message("after the ticket was stored")
    await cache.aclose()
    sentry_sdk.flush()

    assert {kind for kind, _body in sentry_events} >= {"event", "transaction"}
    assert not [kind for kind, body in sentry_events if ticket in body]
