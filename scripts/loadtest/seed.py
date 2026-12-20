"""Seed synthetic users and rooms for a load run through the public API.

Only the endpoints a browser uses are called (CSRF cookie, register, login,
create chat, create group), so the seeded state is what the product creates.
The fixture holds access tokens: it is written once, readable by its owner
only, and removed by ``purge_fixture`` when the run ends. Passwords exist only
in memory and are never written or printed.
"""

from __future__ import annotations

import http.client
import ipaddress
import json
import os
import secrets
import time
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from http.cookies import SimpleCookie
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

DEFAULT_TIMEOUT_S = 30.0
RETRYABLE_STATUSES = frozenset({429, 502, 503, 504})
MAX_ATTEMPTS = 3
FIXTURE_SCHEMA_VERSION = 1
# The backend binds a session to the User-Agent of its login and revokes it on a
# change outside development and testing, so seeding and ws_load.js must send the
# same value (tests/test_ws_load_contract.py pins both).
CLIENT_USER_AGENT = "ue-wsload/1"


class SeedError(RuntimeError):
    """Seeding failed; the message never carries a response body or a token."""


@dataclass(frozen=True)
class HttpResult:
    status: int
    body: bytes = b""
    cookies: Mapping[str, str] = field(default_factory=dict)


# method, path, headers, cookies sent, body -> result
Transport = Callable[
    [str, str, Mapping[str, str], Mapping[str, str], bytes | None], HttpResult
]


def _require_lab_host_or_https(scheme: str, host: str) -> None:
    """Passwords and tokens cross this transport: plain http only stays on a lab host."""
    if scheme == "https" or host == "localhost":
        return
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        address = None
    if address is None or address.is_unspecified or not address.is_private:
        raise SeedError(
            "plain http is allowed only for localhost or a loopback or private "
            "IP address; use https for any other host"
        )


class HttpTransport:
    """Plain http.client transport bound to one base URL."""

    def __init__(self, base_url: str, timeout_s: float = DEFAULT_TIMEOUT_S) -> None:
        parts = urlsplit(base_url)
        if parts.scheme not in {"http", "https"} or not parts.hostname:
            raise SeedError("API base URL must be http(s)://host[:port]")
        _require_lab_host_or_https(parts.scheme, parts.hostname)
        self._scheme = parts.scheme
        self._host = parts.hostname
        self._port = parts.port
        self._prefix = parts.path.rstrip("/")
        self._timeout = timeout_s

    def __call__(
        self,
        method: str,
        path: str,
        headers: Mapping[str, str],
        cookies: Mapping[str, str],
        body: bytes | None,
    ) -> HttpResult:
        factory = (
            http.client.HTTPSConnection
            if self._scheme == "https"
            else http.client.HTTPConnection
        )
        connection = factory(self._host, self._port, timeout=self._timeout)
        sent = dict(headers)
        if cookies:
            sent["Cookie"] = "; ".join(
                f"{name}={value}" for name, value in cookies.items()
            )
        try:
            connection.request(method, self._prefix + path, body=body, headers=sent)
            response = connection.getresponse()
            payload = response.read(4_000_000)
            received: dict[str, str] = {}
            for header in response.msg.get_all("Set-Cookie") or []:
                jar: SimpleCookie = SimpleCookie()
                jar.load(header)
                received.update({name: morsel.value for name, morsel in jar.items()})
            return HttpResult(response.status, payload, received)
        except (OSError, http.client.HTTPException) as exc:
            raise SeedError(f"{method} {path} failed: {type(exc).__name__}") from exc
        finally:
            connection.close()


def _json_body(payload: Mapping[str, Any]) -> bytes:
    return json.dumps(payload, separators=(",", ":")).encode("utf-8")


def _json_headers(extra: Mapping[str, str] | None = None) -> dict[str, str]:
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": CLIENT_USER_AGENT,
    }
    headers.update(extra or {})
    return headers


def _uuid_field(payload: Any, *path: str) -> str:
    node = payload
    for key in path:
        if not isinstance(node, Mapping) or key not in node:
            raise SeedError(f"response lacks {'.'.join(path)}")
        node = node[key]
    try:
        return str(uuid.UUID(str(node)))
    except ValueError as exc:
        raise SeedError(f"{'.'.join(path)} is not a UUID") from exc


class Seeder:
    """Registers users, logs them in and creates one chat or group per room."""

    def __init__(
        self,
        transport: Transport,
        run_id: str,
        *,
        sleep: Callable[[float], None] = time.sleep,
        token_factory: Callable[[int], str] = secrets.token_urlsafe,
    ) -> None:
        self._transport = transport
        self._run_id = run_id
        self._sleep = sleep
        self._token_factory = token_factory

    def _call(
        self,
        method: str,
        path: str,
        *,
        payload: Mapping[str, Any] | None = None,
        headers: Mapping[str, str] | None = None,
        cookies: Mapping[str, str] | None = None,
        accepted: tuple[int, ...] = (200, 201),
    ) -> HttpResult:
        body = _json_body(payload) if payload is not None else None
        for attempt in range(MAX_ATTEMPTS):
            result = self._transport(
                method, path, _json_headers(headers), cookies or {}, body
            )
            if result.status in accepted:
                return result
            if result.status in RETRYABLE_STATUSES and attempt + 1 < MAX_ATTEMPTS:
                self._sleep(1.0 * (attempt + 1))
                continue
            break
        raise SeedError(f"{method} {path} answered HTTP {result.status}")

    def _credentials(self, index: int) -> tuple[str, str, str]:
        email = f"wsload-{self._run_id.lower()}-{index:05d}@example.com"
        # The suffix satisfies a typical complexity rule; the random part carries the entropy.
        password = self._token_factory(18) + "Aa1!"
        return email, password, f"WS Load {index:05d}"

    def create_user(self, index: int) -> dict[str, str]:
        """Register and sign in one synthetic user; return its id and access token."""
        email, password, full_name = self._credentials(index)
        cookies: dict[str, str] = {}
        cookies.update(self._call("GET", "/api/v1/auth/csrf-cookie").cookies)
        csrf = {"X-CSRF-Token": cookies.get("csrf_token", "")}
        self._call(
            "POST",
            "/api/v1/auth/register",
            payload={"email": email, "password": password, "full_name": full_name},
            headers=csrf,
            cookies=cookies,
        )
        login = self._call(
            "POST",
            "/api/v1/auth/login/json",
            payload={"email": email, "password": password},
            headers=csrf,
            cookies=cookies,
        )
        token = login.cookies.get("access_token_v2", "")
        if not token:
            raise SeedError("login did not set the session cookie")
        try:
            profile = json.loads(login.body)
        except json.JSONDecodeError as exc:
            raise SeedError("login answered with a non-JSON body") from exc
        return {"user_id": _uuid_field(profile, "user", "id"), "access_token": token}

    def create_room(self, room: int, members: list[dict[str, str]]) -> str:
        """Create the DM (two members) or group (three or more); the sender creates it."""
        sender, others = members[0], members[1:]
        headers = {"Authorization": f"Bearer {sender['access_token']}"}
        if len(members) == 2:
            result = self._call(
                "POST",
                "/api/v1/chats",
                payload={"participant_id": others[0]["user_id"]},
                headers=headers,
            )
        else:
            result = self._call(
                "POST",
                "/api/v1/chats/groups",
                payload={
                    "name": f"wsload {self._run_id} room {room}",
                    "participant_ids": [member["user_id"] for member in others],
                },
                headers=headers,
            )
        try:
            return _uuid_field(json.loads(result.body), "id")
        except json.JSONDecodeError as exc:
            raise SeedError("chat creation answered with a non-JSON body") from exc

    def seed(self, rooms: int, members_per_room: int) -> dict[str, Any]:
        """Return the fixture: rooms of members, member 0 being the sender."""
        if rooms < 1 or members_per_room < 2:
            raise SeedError("a room needs at least a sender and one receiver")
        fixture_rooms: list[dict[str, Any]] = []
        index = 0
        for room in range(rooms):
            members = []
            for _ in range(members_per_room):
                members.append(self.create_user(index))
                index += 1
            fixture_rooms.append(
                {"chat_id": self.create_room(room, members), "members": members}
            )
        return {
            "schema_version": FIXTURE_SCHEMA_VERSION,
            "run_id": self._run_id,
            "rooms": fixture_rooms,
        }


def write_fixture(path: Path, fixture: Mapping[str, Any]) -> None:
    """Create the fixture exclusively, readable by its owner only (POSIX modes)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
        json.dump(fixture, handle, separators=(",", ":"))


def purge_fixture(path: Path) -> bool:
    """Remove the fixture; return whether a file was deleted."""
    try:
        path.unlink()
    except FileNotFoundError:
        return False
    return True


def fixture_counts(fixture: Mapping[str, Any]) -> dict[str, int]:
    """Counts only; safe to print."""
    rooms = fixture.get("rooms", [])
    return {"rooms": len(rooms), "users": sum(len(room["members"]) for room in rooms)}
