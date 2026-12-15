"""Pure, bounded contracts for owned client-IP acceptance.

These interfaces do not authenticate ownership or execute probes. A separately
reviewed adapter must obtain pins from existing signed-owner/daemon/resource
verification, execute only the fixed probe, and revalidate after its remote-close
marker. Local child reaping alone is not remote completion evidence.
No Docker, HTTP, Redis, credentials, deployment, or audit-ledger wiring belongs
to this module. Deployment acceptance remains explicitly unassessed; the gateway
verdict covers only per-client bucket keying observed through Caddy.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from ipaddress import IPv4Address, IPv4Network
from typing import Any

from scripts.owned_nats_process import (
    LocalCleanup,
    PrivateProcessResult,
    ProcessOutcome,
)

_HEX = re.compile(r"[0-9a-f]+\Z")
_PRIVATE_NETWORKS = tuple(
    IPv4Network(value) for value in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")
)
_SOURCE_LABELS = ("public", "frontend_net")
_CASES = ("login", "register", "mfa", "forgot", "ws_hub")
_LIMITS = (60, 5, 60, 3, 120)
_EXPECTED_STATUSES = (422, 422, 422, 422, 401)
_CASE_BUDGETS_MS = (45000, 45000, 45000, 45000, 5000)
_TOTAL_BUDGET_MS = 120000
_MAX_OUTPUT_BYTES = 4096
_SETUP_REQUESTS = 2
_GATEWAY_BURST = 60
_GATEWAY_BLOCK = 12
_GATEWAY_REQUESTS = 9 + 2 * _GATEWAY_BURST + 6 * _GATEWAY_BLOCK
# Subject, expectation and consumed-token count for each gateway window, in the
# order the probe emits them: four bursts, then six spoof blocks.
_GATEWAY_EXPECTED = (
    ("a", "moved", _GATEWAY_BURST),
    ("b", "unmoved", _GATEWAY_BURST),
    ("b", "moved", _GATEWAY_BURST),
    ("a", "unmoved", _GATEWAY_BURST + 1),
    *(("a", "moved", _GATEWAY_BLOCK) for _ in range(6)),
)
_HTTP_REQUESTS = (
    _SETUP_REQUESTS + sum(_LIMITS) + 6 * len(_CASES) + 4 + _GATEWAY_REQUESTS
)
# 120-token capacity, 120/60 tokens per second, at most five seconds.
_WS_MAX_ALLOWED = _LIMITS[4] + _LIMITS[4] * _CASE_BUDGETS_MS[4] // 60000
_MAX_HTTP_REQUESTS = _HTTP_REQUESTS + _WS_MAX_ALLOWED - _LIMITS[4]


_BACKEND_COMMAND = (
    "gunicorn",
    "app.main:app",
    "--worker-class",
    "app.server.spiffe_worker.BackendWorker",
    "--workers",
    "2",
    "--bind",
    "0.0.0.0:8000",
    "--graceful-timeout",
    "30",
    "--timeout",
    "60",
    "--keep-alive",
    "5",
    "--error-logfile",
    "-",
)
_ROOT_KEYS = frozenset(
    {
        "schema",
        "source_sha",
        "run_id",
        "closed",
        "sources_verified",
        "anonymous",
        "source_labels",
        "csrf_ready",
        "setup_requests",
        "http_requests",
        "elapsed_ms",
        "cases",
        "gateway",
    }
)
_GATEWAY_KEYS = frozenset({"rate_limit", "requests", "checks"})
_GATEWAY_CHECK_KEYS = frozenset({"subject", "expect", "k", "drop", "window_ms"})
_CASE_KEYS = frozenset(
    {
        "case",
        "allowed",
        "blocked",
        "other_client",
        "spoofed",
        "direct_untrusted",
        "backend_direct_untrusted",
        "elapsed_ms",
    }
)


@dataclass(frozen=True, slots=True, repr=False)
class ClientRoute:
    network: str
    network_id: str
    subnet: str
    source_ip: str
    caddy_ip: str


@dataclass(frozen=True, slots=True, repr=False)
class AdmissionPins:
    source_sha: str
    owner_identity: str
    daemon_identity: str
    resource_identity: str
    # Ordered backend, Caddy, gateway, ws-hub, obtained from verified inventory.
    container_ids: tuple[str, ...]
    image_ids: tuple[str, ...]
    routes: tuple[ClientRoute, ...]
    # Ordered backend, gateway, ws-hub. Each retains its independent peer list.
    trusted_proxies: tuple[tuple[str, ...], ...]
    # Login, register, MFA, forgot-password and ws-hub; never changed by probes.
    limits: tuple[int, ...]
    backend_command: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class GatewayCheck:
    subject: str
    expect: str
    k: int
    drop: int
    window_ms: int


@dataclass(frozen=True, slots=True)
class GatewayObservation:
    rate_limit: int
    requests: int
    checks: tuple[GatewayCheck, ...]


@dataclass(frozen=True, slots=True)
class CaseObservation:
    case: str
    allowed: tuple[int, ...]
    blocked: int
    other_client: int
    spoofed: tuple[int, ...]
    direct_untrusted: int
    backend_direct_untrusted: int | None
    elapsed_ms: int


@dataclass(frozen=True, slots=True, repr=False)
class ProbeObservations:
    source_sha: str
    run_id: str
    cases: tuple[CaseObservation, ...]
    gateway: GatewayObservation
    http_requests: int
    elapsed_ms: int


@dataclass(frozen=True, slots=True)
class SubsetVerdict:
    backend: bool
    ws_hub: bool
    gateway: bool = False
    deployment: str = "not_assessed"


# The probe raises only ProbeError, whose messages are these fixed literals. A
# pin test compares this set with the probe source so the two cannot drift.
_PROBE_ERRORS = frozenset(
    {
        "ambiguous response",
        "anonymous CSRF setup failed",
        "deadline expired",
        "encoded response",
        "incomplete observation",
        "inconsistent gateway limit",
        "interim response limit",
        "invalid address",
        "invalid gateway observation",
        "invalid observation frame",
        "invalid producer input",
        "invalid request",
        "invalid response",
        "invalid response chunk",
        "invalid response header",
        "invalid response length",
        "invalid response line",
        "invalid response status",
        "invalid timeout",
        "invalid topology",
        "missing response",
        "non-anonymous response",
        "request budget exhausted",
        "request failed",
        "response body limit",
        "response chunk count",
        "response header count",
        "response header limit",
        "response trailers not supported",
        "response wire limit",
        "socket attribution failed",
        "socket closure failed",
        "socket closure unconfirmed",
        "transport failed",
        "truncated response",
        "unexpected response bytes",
        "unsupported interim response",
        "unsupported response framing",
        "websocket bucket did not exhaust",
        "wrong backend responder",
        "wrong gateway responder",
        "wrong websocket responder",
    }
)
_STDERR_TAIL_BYTES = 2048
_STDERR_PREFIX = "ProbeError: "


def _error_label(message: str) -> str:
    return message.lower().replace("-", "_").replace(" ", "_")


_CASE_REASONS = (
    "keys",
    "name",
    "elapsed",
    "allowed_count",
    "allowed_status",
    "blocked",
    "other_client",
    "spoofed",
    "direct",
    "backend_direct",
)
_ROOT_REASONS = (
    "keys",
    "identity",
    "flags",
    "setup",
    "counts",
    "elapsed",
    "cases",
)
_GATEWAY_REASONS = ("shape", *(f"check_{index}" for index in range(10)))
# Every step and detail a refused probe attempt may name. Nothing else is ever
# printed, so a label can never carry probe output, an address or an identity.
PROBE_FAILURE_STEPS = frozenset(
    {
        "budget",
        "identity",
        "process_shape",
        "process_outcome",
        "exit_nonzero",
        "stderr_nonempty",
        "cleanup",
        "stdout_shape",
        "json",
        "frame_root",
        *(f"frame_case_{name}" for name in _CASES),
        "frame_gateway",
        "frame_count",
    }
)
PROBE_FAILURE_DETAILS = frozenset(
    {
        *(outcome.value for outcome in ProcessOutcome),
        "no_stderr",
        "unclassified",
        *(_error_label(message) for message in _PROBE_ERRORS),
        *_CASE_REASONS,
        *_ROOT_REASONS,
        *_GATEWAY_REASONS,
    }
)


@dataclass(frozen=True, slots=True)
class ProbeFailure:
    """Why one probe attempt was refused, as closed labels and a numeric status."""

    step: str
    detail: str | None = None
    exit_code: int | None = None


def _hex_identity(value: object, length: int) -> bool:
    return (
        type(value) is str
        and len(value) == length
        and _HEX.fullmatch(value) is not None
    )


def _live(now_ms: int, deadline_ms: int) -> bool:
    return (
        type(now_ms) is int
        and type(deadline_ms) is int
        and 0 <= now_ms < deadline_ms
        and deadline_ms - now_ms <= _TOTAL_BUDGET_MS
    )


def _private_address(value: object) -> IPv4Address | None:
    if type(value) is not str:
        return None
    try:
        address = IPv4Address(value)
    except ValueError:
        return None
    if str(address) != value or not any(
        address in network for network in _PRIVATE_NETWORKS
    ):
        return None
    return address


def _route_network(route: ClientRoute) -> IPv4Network | None:
    if (
        type(route) is not ClientRoute
        or not _hex_identity(route.network_id, 64)
        or type(route.subnet) is not str
    ):
        return None
    try:
        network = IPv4Network(route.subnet)
    except ValueError:
        return None
    if str(network) != route.subnet or not any(
        network.subnet_of(private) for private in _PRIVATE_NETWORKS
    ):
        return None
    source = _private_address(route.source_ip)
    target = _private_address(route.caddy_ip)
    if source is None or target is None or source == target:
        return None
    for address in (source, target):
        if address not in network or address in (
            network.network_address,
            network.broadcast_address,
        ):
            return None
    return network


def _valid_pins(pins: AdmissionPins) -> bool:
    if type(pins) is not AdmissionPins or not _hex_identity(pins.source_sha, 40):
        return False
    if not all(
        _hex_identity(value, 64)
        for value in (
            pins.owner_identity,
            pins.daemon_identity,
            pins.resource_identity,
        )
    ):
        return False
    if (
        type(pins.container_ids) is not tuple
        or len(pins.container_ids) != 4
        or not all(_hex_identity(value, 64) for value in pins.container_ids)
        or len(set(pins.container_ids)) != 4
        or type(pins.image_ids) is not tuple
        or len(pins.image_ids) != 4
        or not all(
            type(value) is str
            and value.startswith("sha256:")
            and _hex_identity(value[7:], 64)
            for value in pins.image_ids
        )
        or type(pins.limits) is not tuple
        or any(type(value) is not int for value in pins.limits)
        or pins.limits != _LIMITS
        or type(pins.backend_command) is not tuple
        or pins.backend_command != _BACKEND_COMMAND
    ):
        return False
    if (
        type(pins.routes) is not tuple
        or len(pins.routes) != 2
        or any(type(route) is not ClientRoute for route in pins.routes)
        or tuple(route.network for route in pins.routes) != _SOURCE_LABELS
    ):
        return False
    first, second = pins.routes
    first_network = _route_network(first)
    second_network = _route_network(second)
    if (
        first_network is None
        or second_network is None
        or first_network.overlaps(second_network)
        or first.network_id == second.network_id
    ):
        return False
    if type(pins.trusted_proxies) is not tuple or len(pins.trusted_proxies) != 3:
        return False
    sources = {first.source_ip, second.source_ip}
    for peers in pins.trusted_proxies:
        if (
            type(peers) is not tuple
            or not 1 <= len(peers) <= 16
            or any(_private_address(peer) is None for peer in peers)
            or len(set(peers)) != len(peers)
            or sources.intersection(peers)
        ):
            return False
    return True


def validate_admission(
    expected: AdmissionPins,
    current: AdmissionPins,
    *,
    now_ms: int,
    deadline_ms: int,
) -> bool:
    """Require valid, unchanged private pins; never infer ownership from them."""
    return (
        _live(now_ms, deadline_ms)
        and _valid_pins(expected)
        and _valid_pins(current)
        and current == expected
    )


def _unique_object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate observation key")
        result[key] = value
    return result


def _reject_constant(value: str) -> None:
    raise ValueError("Non-finite observation number")


def _bounded_integer(value: object, maximum: int) -> bool:
    return type(value) is int and 0 <= value <= maximum


def _status(value: object) -> bool:
    return type(value) is int and 100 <= value <= 599


def _valid_allowed_count(count: int, index: int, elapsed_ms: int) -> bool:
    # Reported milliseconds are truncated: actual elapsed is below ms + 1.
    # A full extra request needs a whole refilled token. The upper endpoint
    # is conservative, including when it falls exactly on a token boundary.
    maximum = min(_WS_MAX_ALLOWED, _LIMITS[4] + _LIMITS[4] * (elapsed_ms + 1) // 60000)
    return _LIMITS[index] <= count <= maximum if index == 4 else count == _LIMITS[index]


def _case_from_row(row: object, index: int) -> CaseObservation | str:
    """Return the observation, or the closed reason this case row was refused."""
    if type(row) is not dict or row.keys() != _CASE_KEYS:
        return "keys"
    allowed = row["allowed"]
    spoofed = row["spoofed"]
    if row["case"] != _CASES[index]:
        return "name"
    if not _bounded_integer(row["elapsed_ms"], _CASE_BUDGETS_MS[index]):
        return "elapsed"
    if type(allowed) is not list or not _valid_allowed_count(
        len(allowed), index, row["elapsed_ms"]
    ):
        return "allowed_count"
    if not all(_status(status) for status in allowed):
        return "allowed_status"
    if not _status(row["blocked"]):
        return "blocked"
    if not _status(row["other_client"]):
        return "other_client"
    if (
        type(spoofed) is not list
        or len(spoofed) != 3
        or not all(_status(status) for status in spoofed)
    ):
        return "spoofed"
    if not _status(row["direct_untrusted"]):
        return "direct"
    if (
        not _status(row["backend_direct_untrusted"])
        if index < 4
        else row["backend_direct_untrusted"] is not None
    ):
        return "backend_direct"
    return CaseObservation(
        case=row["case"],
        allowed=tuple(allowed),
        blocked=row["blocked"],
        other_client=row["other_client"],
        spoofed=tuple(spoofed),
        direct_untrusted=row["direct_untrusted"],
        backend_direct_untrusted=row["backend_direct_untrusted"],
        elapsed_ms=row["elapsed_ms"],
    )


def _gateway_from_row(row: object) -> GatewayObservation | str:
    """Return the observation, or the closed reason the gateway block was refused."""
    if type(row) is not dict or row.keys() != _GATEWAY_KEYS:
        return "shape"
    rate = row["rate_limit"]
    checks = row["checks"]
    if (
        not _bounded_integer(rate, 1_000_000)
        or rate < 1
        or row["requests"] != _GATEWAY_REQUESTS
        or type(checks) is not list
        or len(checks) != len(_GATEWAY_EXPECTED)
    ):
        return "shape"
    parsed: list[GatewayCheck] = []
    for index, (check, (subject, expect, count)) in enumerate(
        zip(checks, _GATEWAY_EXPECTED, strict=True)
    ):
        if (
            type(check) is not dict
            or check.keys() != _GATEWAY_CHECK_KEYS
            or check["subject"] != subject
            or check["expect"] != expect
            or check["k"] != count
            or type(check["drop"]) is not int
            or not -1_000_000 <= check["drop"] <= 1_000_000
            or not _bounded_integer(check["window_ms"], _TOTAL_BUDGET_MS)
        ):
            return f"check_{index}"
        parsed.append(
            GatewayCheck(
                subject=subject,
                expect=expect,
                k=count,
                drop=check["drop"],
                window_ms=check["window_ms"],
            )
        )
    return GatewayObservation(
        rate_limit=rate,
        requests=_GATEWAY_REQUESTS,
        checks=tuple(parsed),
    )


def _gateway_check_passes(check: GatewayCheck, rate_limit: int) -> bool:
    # Refill can lower a drop but never raise it, so a drop of at least
    # k - refill - 1 proves the k requests were charged to this bucket. For an
    # unmoved bucket, a drop above one proves other traffic was charged to it.
    # The window must be long enough that a shared bucket could not hide.
    refill = (rate_limit * (check.window_ms + 1) + 999) // 1000
    slack = check.k - refill - 1
    if slack < 2:
        return False
    if check.expect == "moved":
        return check.drop >= slack
    return check.drop <= 1


def _gateway_passes(gateway: GatewayObservation) -> bool:
    return all(
        _gateway_check_passes(check, gateway.rate_limit) for check in gateway.checks
    )


def _root_failure(
    wire: dict[str, Any], expected_source_sha: str, expected_run_id: str
) -> str | None:
    if wire.keys() != _ROOT_KEYS:
        return "keys"
    if (
        wire["schema"] != "ue-owned-client-ip-v4"
        or wire["source_sha"] != expected_source_sha
        or wire["run_id"] != expected_run_id
    ):
        return "identity"
    if (
        wire["closed"] is not True
        or wire["sources_verified"] is not True
        or wire["anonymous"] is not True
    ):
        return "flags"
    if (
        wire["source_labels"] != list(_SOURCE_LABELS)
        or type(wire["csrf_ready"]) is not list
        or len(wire["csrf_ready"]) != 2
        or any(ready is not True for ready in wire["csrf_ready"])
    ):
        return "setup"
    if (
        type(wire["setup_requests"]) is not int
        or wire["setup_requests"] != _SETUP_REQUESTS
        or type(wire["http_requests"]) is not int
        or not _HTTP_REQUESTS <= wire["http_requests"] <= _MAX_HTTP_REQUESTS
    ):
        return "counts"
    if not _bounded_integer(wire["elapsed_ms"], _TOTAL_BUDGET_MS):
        return "elapsed"
    if type(wire["cases"]) is not list or len(wire["cases"]) != len(_CASES):
        return "cases"
    return None


def _decode_frame(
    wire: object, expected_source_sha: str, expected_run_id: str
) -> ProbeObservations | ProbeFailure:
    if type(wire) is not dict:
        return ProbeFailure("frame_root", "keys")
    reason = _root_failure(wire, expected_source_sha, expected_run_id)
    if reason is not None:
        return ProbeFailure("frame_root", reason)
    cases: list[CaseObservation] = []
    for index, row in enumerate(wire["cases"]):
        case = _case_from_row(row, index)
        if isinstance(case, str):
            return ProbeFailure(f"frame_case_{_CASES[index]}", case)
        cases.append(case)
    gateway = _gateway_from_row(wire["gateway"])
    if isinstance(gateway, str):
        return ProbeFailure("frame_gateway", gateway)
    expected_count = (
        _SETUP_REQUESTS
        + sum(len(case.allowed) + 6 for case in cases)
        + 4
        + _GATEWAY_REQUESTS
    )
    if (
        wire["http_requests"] != expected_count
        or sum(case.elapsed_ms for case in cases) > wire["elapsed_ms"]
    ):
        return ProbeFailure("frame_count")
    return ProbeObservations(
        source_sha=expected_source_sha,
        run_id=expected_run_id,
        cases=tuple(cases),
        gateway=gateway,
        http_requests=wire["http_requests"],
        elapsed_ms=wire["elapsed_ms"],
    )


def _classify_stderr(stderr: bytes) -> str:
    """Name the probe's own closed failure; never echo any stderr content."""
    lines = [
        line.strip()
        for line in stderr[-_STDERR_TAIL_BYTES:].decode("utf-8", "replace").splitlines()
        if line.strip()
    ]
    if not lines:
        return "no_stderr"
    last = lines[-1]
    if last.startswith(_STDERR_PREFIX) and last[len(_STDERR_PREFIX) :] in _PROBE_ERRORS:
        return _error_label(last[len(_STDERR_PREFIX) :])
    return "unclassified"


def _process_failure(
    result: PrivateProcessResult,
    expected_source_sha: str,
    expected_run_id: str,
    now_ms: int,
    deadline_ms: int,
) -> ProbeFailure | None:
    """Check the attempt's process-level contract in a fixed order."""
    if not _live(now_ms, deadline_ms):
        return ProbeFailure("budget")
    if not _hex_identity(expected_source_sha, 40) or not _hex_identity(
        expected_run_id, 64
    ):
        return ProbeFailure("identity")
    if type(result) is not PrivateProcessResult:
        return ProbeFailure("process_shape")
    if result.outcome is not ProcessOutcome.EXITED:
        outcome = result.outcome
        return ProbeFailure(
            "process_outcome",
            outcome.value if isinstance(outcome, ProcessOutcome) else "unclassified",
        )
    if (
        type(result.returncode) is not int
        or type(result.stdout) is not bytes
        or type(result.stderr) is not bytes
    ):
        return ProbeFailure("process_shape")
    if result.returncode != 0:
        return ProbeFailure(
            "exit_nonzero", _classify_stderr(result.stderr), result.returncode
        )
    if result.stderr:
        return ProbeFailure("stderr_nonempty", _classify_stderr(result.stderr), 0)
    if not 0 < len(result.stdout) <= _MAX_OUTPUT_BYTES:
        return ProbeFailure("stdout_shape")
    if result.local_cleanup is not LocalCleanup.CONFIRMED:
        return ProbeFailure("cleanup")
    if not result.stdout.endswith(b"\n") or result.stdout.count(b"\n") != 1:
        return ProbeFailure("stdout_shape")
    return None


def diagnose_observations(
    result: PrivateProcessResult,
    *,
    expected_source_sha: str,
    expected_run_id: str,
    now_ms: int,
    deadline_ms: int,
) -> ProbeObservations | ProbeFailure:
    """Decode one source-bound, private, closed frame or say why it was refused.

    A refusal names only fixed labels, the exit status and the matched probe
    error literal; stdout and stderr content are never returned or echoed.
    """
    failure = _process_failure(
        result, expected_source_sha, expected_run_id, now_ms, deadline_ms
    )
    if failure is not None:
        return failure
    try:
        wire = json.loads(
            result.stdout.decode("utf-8"),
            object_pairs_hook=_unique_object,
            parse_constant=_reject_constant,
        )
    except (UnicodeError, ValueError, RecursionError):
        return ProbeFailure("json")
    return _decode_frame(wire, expected_source_sha, expected_run_id)


def decode_observations(
    result: PrivateProcessResult,
    *,
    expected_source_sha: str,
    expected_run_id: str,
    now_ms: int,
    deadline_ms: int,
) -> ProbeObservations | None:
    """Decode one source-bound, private, closed frame without echoing bad input."""
    decoded = diagnose_observations(
        result,
        expected_source_sha=expected_source_sha,
        expected_run_id=expected_run_id,
        now_ms=now_ms,
        deadline_ms=deadline_ms,
    )
    return decoded if isinstance(decoded, ProbeObservations) else None


def _case_passes(case: CaseObservation, index: int) -> bool:
    expected = _EXPECTED_STATUSES[index]
    return (
        case.case == _CASES[index]
        and _valid_allowed_count(len(case.allowed), index, case.elapsed_ms)
        and case.allowed == (expected,) * len(case.allowed)
        and case.blocked == 429
        and case.other_client == expected
        and case.spoofed == (429, 429, 429)
        and case.direct_untrusted == 429
        and (
            case.backend_direct_untrusted == 429
            if index < 4
            else case.backend_direct_untrusted is None
        )
    )


def evaluate_observations(observed: ProbeObservations) -> SubsetVerdict:
    """Evaluate decoded statuses independently; never grant gateway/deploy credit."""
    passed = tuple(
        _case_passes(case, index) for index, case in enumerate(observed.cases)
    )
    return SubsetVerdict(
        backend=all(passed[:4]),
        ws_hub=passed[4],
        gateway=_gateway_passes(observed.gateway),
    )
