"""Synthetic seeding for the ws-hub load tooling; no stand, no network."""

from __future__ import annotations

import http.client
import json
import os
import stat
import uuid
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import pytest

from scripts.loadtest import cli, seed


class FakeApi:
    """Answers the endpoints the seeder uses and records every call."""

    def __init__(self, *, fail: dict[str, list[int]] | None = None) -> None:
        self.calls: list[dict[str, Any]] = []
        self.users: dict[str, str] = {}
        self._fail = fail or {}

    def __call__(
        self,
        method: str,
        path: str,
        headers: Mapping[str, str],
        cookies: Mapping[str, str],
        body: bytes | None,
    ) -> seed.HttpResult:
        payload = json.loads(body) if body else None
        self.calls.append(
            {
                "method": method,
                "path": path,
                "headers": dict(headers),
                "cookies": dict(cookies),
                "body": payload,
            }
        )
        queued = self._fail.get(path)
        if queued:
            return seed.HttpResult(queued.pop(0))
        if path == "/api/v1/auth/csrf-cookie":
            # The real route sets the token and its anonymous nonce cookie.
            return seed.HttpResult(
                200, b"{}", {"csrf_token": "csrf-1", "_csrf_anon_nonce": "a" * 32}
            )
        if path == "/api/v1/auth/register":
            user_id = str(uuid.uuid4())
            self.users[payload["email"]] = user_id
            return seed.HttpResult(200, b'{"status":"ok"}')
        if path == "/api/v1/auth/login/json":
            user_id = self.users[payload["email"]]
            token = f"session-{user_id[:8]}"
            return seed.HttpResult(
                200,
                json.dumps({"user": {"id": user_id}}).encode(),
                {"access_token_v2": token},
            )
        if path in {"/api/v1/chats", "/api/v1/chats/groups"}:
            return seed.HttpResult(200, json.dumps({"id": str(uuid.uuid4())}).encode())
        return seed.HttpResult(404)


def _seeder(api: FakeApi, sleeps: list[float] | None = None) -> seed.Seeder:
    counter = {"n": 0}

    def token_factory(_: int) -> str:
        counter["n"] += 1
        return f"p{counter['n']:04d}"

    return seed.Seeder(
        api,
        "Unit1",
        sleep=(sleeps.append if sleeps is not None else lambda _: None),
        token_factory=token_factory,
    )


def test_two_member_rooms_are_direct_chats() -> None:
    api = FakeApi()
    fixture = _seeder(api).seed(rooms=2, members_per_room=2)
    assert seed.fixture_counts(fixture) == {"rooms": 2, "users": 4}
    creates = [call for call in api.calls if call["path"].startswith("/api/v1/chats")]
    assert [call["path"] for call in creates] == ["/api/v1/chats", "/api/v1/chats"]
    first_room = fixture["rooms"][0]
    assert creates[0]["body"] == {"participant_id": first_room["members"][1]["user_id"]}


def test_larger_rooms_are_groups_created_by_the_sender() -> None:
    api = FakeApi()
    fixture = _seeder(api).seed(rooms=1, members_per_room=4)
    group = next(call for call in api.calls if call["path"] == "/api/v1/chats/groups")
    members = fixture["rooms"][0]["members"]
    assert group["body"]["participant_ids"] == [m["user_id"] for m in members[1:]]
    assert group["headers"]["Authorization"] == f"Bearer {members[0]['access_token']}"
    assert group["cookies"] == {}, (
        "Bearer calls must not carry cookies, so CSRF is skipped"
    )


def test_each_user_follows_the_browser_login_sequence() -> None:
    api = FakeApi()
    _seeder(api).seed(rooms=1, members_per_room=2)
    first_user = [call["path"] for call in api.calls[:3]]
    assert first_user == [
        "/api/v1/auth/csrf-cookie",
        "/api/v1/auth/register",
        "/api/v1/auth/login/json",
    ]
    register = api.calls[1]
    assert register["headers"]["X-CSRF-Token"] == "csrf-1"
    assert register["cookies"] == {
        "csrf_token": "csrf-1",
        "_csrf_anon_nonce": "a" * 32,
    }
    assert register["body"]["email"] == "wsload-unit1-00000@example.com"
    assert register["body"]["email"].endswith("@example.com")


def test_every_call_sends_the_fixed_client_user_agent() -> None:
    api = FakeApi()
    _seeder(api).seed(rooms=1, members_per_room=3)
    assert {call["headers"]["User-Agent"] for call in api.calls} == {
        seed.CLIENT_USER_AGENT
    }


def test_users_and_tokens_are_unique_and_passwords_never_stored() -> None:
    api = FakeApi()
    fixture = _seeder(api).seed(rooms=3, members_per_room=3)
    members = [m for room in fixture["rooms"] for m in room["members"]]
    assert len({m["user_id"] for m in members}) == len(members) == 9
    assert len({m["access_token"] for m in members}) == 9
    dumped = json.dumps(fixture)
    assert "password" not in dumped
    passwords = {
        call["body"]["password"]
        for call in api.calls
        if call["path"].endswith("register")
    }
    assert len(passwords) == 9
    assert not any(password in dumped for password in passwords)


def test_transient_statuses_are_retried_then_succeed() -> None:
    sleeps: list[float] = []
    api = FakeApi(fail={"/api/v1/auth/register": [429, 503]})
    fixture = _seeder(api, sleeps).seed(rooms=1, members_per_room=2)
    assert seed.fixture_counts(fixture)["users"] == 2
    assert sleeps == [1.0, 2.0]


def test_a_rejected_request_raises_without_leaking_the_body() -> None:
    api = FakeApi(fail={"/api/v1/auth/login/json": [401]})
    with pytest.raises(seed.SeedError) as error:
        _seeder(api).seed(rooms=1, members_per_room=2)
    assert "login/json" in str(error.value) and "401" in str(error.value)
    assert "csrf-1" not in str(error.value)


def test_exhausted_retries_fail() -> None:
    api = FakeApi(fail={"/api/v1/auth/csrf-cookie": [503, 503, 503]})
    with pytest.raises(seed.SeedError, match="503"):
        _seeder(api).seed(rooms=1, members_per_room=2)


def test_a_login_without_the_session_cookie_is_an_error() -> None:
    class NoCookie(FakeApi):
        def __call__(
            self, method: str, path: str, headers: Any, cookies: Any, body: Any
        ) -> seed.HttpResult:
            result = super().__call__(method, path, headers, cookies, body)
            if path.endswith("login/json"):
                return seed.HttpResult(result.status, result.body, {})
            return result

    with pytest.raises(seed.SeedError, match="session cookie"):
        _seeder(NoCookie()).seed(rooms=1, members_per_room=2)


def test_a_room_needs_a_sender_and_a_receiver() -> None:
    with pytest.raises(seed.SeedError, match="sender"):
        _seeder(FakeApi()).seed(rooms=1, members_per_room=1)
    with pytest.raises(seed.SeedError, match="sender"):
        _seeder(FakeApi()).seed(rooms=0, members_per_room=2)


def test_fixture_is_exclusive_private_and_purgeable(tmp_path: Path) -> None:
    fixture = {"schema_version": 1, "run_id": "x", "rooms": []}
    target = tmp_path / "private" / "fixture.json"
    seed.write_fixture(target, fixture)
    assert json.loads(target.read_text(encoding="utf-8")) == fixture
    if os.name == "posix":
        assert stat.S_IMODE(target.stat().st_mode) == 0o600
    with pytest.raises(FileExistsError):
        seed.write_fixture(target, fixture)
    assert seed.purge_fixture(target) is True
    assert seed.purge_fixture(target) is False
    assert not target.exists()


def test_http_transport_rejects_unusable_base_urls() -> None:
    for bad in ("ftp://host", "localhost:8000", "http://"):
        with pytest.raises(seed.SeedError, match="http"):
            seed.HttpTransport(bad)


class _RecordedResponse:
    status = 204
    msg = http.client.HTTPMessage()

    def read(self, _limit: int) -> bytes:
        return b""


class _RecordedConnection:
    """Stands in for http.client connections and records where they point."""

    def __init__(
        self,
        opened: list[tuple[str, str, int | None]],
        scheme: str,
        host: str,
        port: int | None,
    ) -> None:
        opened.append((scheme, host, port))

    def request(self, *_args: object, **_kwargs: object) -> None:
        return None

    def getresponse(self) -> _RecordedResponse:
        return _RecordedResponse()

    def close(self) -> None:
        return None


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        ("http://127.0.0.1:18000", ("http", "127.0.0.1", 18000)),
        ("http://localhost:8000", ("http", "localhost", 8000)),
        ("http://[::1]:8000", ("http", "::1", 8000)),
        ("http://10.1.2.3", ("http", "10.1.2.3", None)),
        ("http://192.168.0.5:8000", ("http", "192.168.0.5", 8000)),
        ("https://api.example.com", ("https", "api.example.com", None)),
    ],
)
def test_transport_accepts_lab_hosts_and_any_https_host(
    url: str, expected: tuple[str, str, int | None], monkeypatch: pytest.MonkeyPatch
) -> None:
    opened: list[tuple[str, str, int | None]] = []

    def plain(host: str, port: int | None, timeout: float) -> _RecordedConnection:
        return _RecordedConnection(opened, "http", host, port)

    def tls(host: str, port: int | None, timeout: float) -> _RecordedConnection:
        return _RecordedConnection(opened, "https", host, port)

    monkeypatch.setattr(http.client, "HTTPConnection", plain)
    monkeypatch.setattr(http.client, "HTTPSConnection", tls)

    result = seed.HttpTransport(url)("GET", "/healthz", {}, {}, None)

    assert result.status == 204
    assert opened == [expected]


@pytest.mark.parametrize(
    "url",
    [
        "http://api.example.com",
        "http://backend:8000",
        "http://8.8.8.8",
        "http://0.0.0.0:8000",
    ],
)
def test_transport_refuses_plain_http_to_other_hosts(url: str) -> None:
    with pytest.raises(seed.SeedError, match="https"):
        seed.HttpTransport(url)


def test_stack_settings_accept_the_documented_keys_with_whole_numbers() -> None:
    items = [f"{key}=120" for key in sorted(cli.STACK_KEYS)]
    assert cli.parse_stack(items) == dict.fromkeys(sorted(cli.STACK_KEYS), "120")
    # A token lifetime is a setting, not a secret.
    assert cli.parse_stack(["ACCESS_TOKEN_EXPIRE_MINUTES=120"]) == {
        "ACCESS_TOKEN_EXPIRE_MINUTES": "120"
    }


def test_stack_settings_refuse_unknown_keys_secrets_and_other_values() -> None:
    for bad in (
        "lower=1",
        "WS_HUB_INTERNAL_SECRET=abc",
        "NATS_PASSWORD=x",
        "ACCESS_TOKEN=abc",
        "WS_SEND_BUFFER_SIZE=16",
        "X=has space",
        "NOEQUALS",
    ):
        with pytest.raises(Exception, match="--stack"):
            cli.parse_stack([bad])
    for value in ("", "abc", "1 2", "-1", "1" * 10):
        with pytest.raises(Exception, match="whole number"):
            cli.parse_stack([f"WS_LOAD_SEND_BUFFER_SIZE={value}"])


def test_a_repeated_stack_key_is_refused_not_overwritten(
    capsys: pytest.CaptureFixture[str],
) -> None:
    for second in ("16", "32"):
        args = ["--stack", "WS_LOAD_SEND_BUFFER_SIZE=16"]
        args += ["--stack", f"WS_LOAD_SEND_BUFFER_SIZE={second}"]
        assert cli.main(["stack", *args]) == cli.EXIT_INVALID
        assert "more than once" in capsys.readouterr().err
    with pytest.raises(Exception, match="more than once"):
        cli.parse_stack(["WS_LOAD_SEND_BUFFER_SIZE=1", "WS_LOAD_SEND_BUFFER_SIZE=2"])


def test_the_stack_command_checks_settings_before_a_run(
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert cli.main(["stack"]) == cli.EXIT_OK
    capsys.readouterr()
    args = ["stack", "--stack", "ACCESS_TOKEN_EXPIRE_MINUTES=120"]
    assert cli.main(args) == cli.EXIT_OK
    assert json.loads(capsys.readouterr().out) == {"ACCESS_TOKEN_EXPIRE_MINUTES": "120"}
    assert cli.main(["stack", "--stack", "NATS_PASSWORD=1"]) == cli.EXIT_INVALID
    assert "--stack" in capsys.readouterr().err
