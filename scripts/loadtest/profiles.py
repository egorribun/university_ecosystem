"""Load, validate and resolve the scenario profiles in ``profiles.json``.

``resolve`` is the only place that derives numbers (connections, rates, the
timeline, the report rules). The k6 script and the report code both consume its
output, so the scenario and its verdict cannot drift apart.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping
from pathlib import Path
from typing import Any

PROFILES_PATH = (
    Path(__file__).resolve().parents[2]
    / "tests"
    / "performance"
    / "ws_load"
    / "profiles.json"
)
RUN_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}$")
SOURCE_LABELS = frozenset({"plan", "existing", "proposal"})
OPERATORS = frozenset({"<=", "<", ">=", ">", "=="})
# Shortest content that still carries the marker built by helpers/core.js, whose
# longest form is 72 bytes: UEWSLOAD| + a 32-character run id + a room of up to 5
# digits + a sequence of up to 9 digits + a 13-digit time + 5 separators.
MIN_MESSAGE_BYTES = 96
SCHEMA_VERSION = 1

_COMMON_FIELDS = (
    "rooms",
    "receivers_per_room",
    "message_interval_ms",
    "message_bytes",
    "connect_spread_s",
    "warmup_s",
    "send_s",
    "settle_s",
    "source_ips",
)
_OPTIONAL_FIELDS = (
    "slow_per_room",
    "slow_delay_ms",
    "revoke_per_room",
    "revoke_at_s",
    "restart_at_s",
)
_KIND_REQUIRED = {
    "storm": (),
    "steady": (),
    "slow": ("slow_per_room", "slow_delay_ms"),
    "restart": ("restart_at_s",),
    "revocation": ("revoke_per_room", "revoke_at_s"),
}


class ProfileError(ValueError):
    """A profile is malformed or would exceed a documented stack limit."""


def _reject_duplicates(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ProfileError(f"duplicate JSON key {key!r}")
        result[key] = value
    return result


def _reject_constant(value: str) -> Any:
    raise ProfileError(f"non-finite JSON constant {value!r}")


def load_profiles(path: Path = PROFILES_PATH) -> dict[str, Any]:
    """Read ``profiles.json`` strictly and check its structure."""
    try:
        data = json.loads(
            path.read_text(encoding="utf-8"),
            object_pairs_hook=_reject_duplicates,
            parse_constant=_reject_constant,
        )
    except (OSError, json.JSONDecodeError) as exc:
        raise ProfileError(f"cannot read profiles: {exc}") from exc
    validate_profiles(data)
    return dict(data)


def _positive_int(owner: str, name: str, value: Any, *, minimum: int = 1) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        raise ProfileError(f"{owner}: {name} must be an integer >= {minimum}")
    return value


def _validate_rule(owner: str, rule: Any) -> None:
    if not isinstance(rule, Mapping):
        raise ProfileError(f"{owner}: a rule must be an object")
    for key in ("metric", "stat", "op", "source"):
        if not isinstance(rule.get(key), str) or not rule[key]:
            raise ProfileError(f"{owner}: rule needs a non-empty {key}")
    value = rule.get("value")
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise ProfileError(f"{owner}: rule {rule['metric']} needs a numeric value")
    if not math.isfinite(value):
        raise ProfileError(f"{owner}: rule {rule['metric']} value is not finite")
    if rule["op"] not in OPERATORS:
        raise ProfileError(
            f"{owner}: rule {rule['metric']} has operator {rule['op']!r}"
        )
    if rule["source"] not in SOURCE_LABELS:
        raise ProfileError(
            f"{owner}: rule {rule['metric']} has source {rule['source']!r}"
        )
    if rule["source"] != "proposal" and not rule.get("ref"):
        raise ProfileError(
            f"{owner}: non-proposal rule {rule['metric']} must cite a ref"
        )


def validate_profiles(data: Any) -> None:
    """Check the shape of the whole document; raise ``ProfileError`` otherwise."""
    if not isinstance(data, Mapping) or data.get("schema_version") != SCHEMA_VERSION:
        raise ProfileError("profiles.json must be an object with schema_version 1")
    for section in ("stack_limits", "client_behaviour", "timeline", "scenarios"):
        if not isinstance(data.get(section), Mapping):
            raise ProfileError(f"profiles.json lacks the {section} object")
    for index, rule in enumerate(data.get("common_rules", [])):
        _validate_rule(f"common_rules[{index}]", rule)
    scenarios = data["scenarios"]
    if not scenarios:
        raise ProfileError("profiles.json defines no scenario")
    for name, scenario in scenarios.items():
        if scenario.get("kind") not in _KIND_REQUIRED:
            raise ProfileError(f"{name}: unknown kind {scenario.get('kind')!r}")
        if "smoke" not in scenario.get("profiles", {}):
            raise ProfileError(f"{name}: every scenario needs a smoke profile")
        if not scenario.get("measurements"):
            raise ProfileError(f"{name}: a scenario must list its measurements")
        if not scenario.get("rules"):
            raise ProfileError(f"{name}: a scenario must define report rules")
        for index, rule in enumerate(scenario["rules"]):
            _validate_rule(f"{name}.rules[{index}]", rule)
        for excluded in scenario.get("exclude_common", []):
            if excluded not in {
                rule["metric"] for rule in data.get("common_rules", [])
            }:
                raise ProfileError(
                    f"{name}: exclude_common names unknown rule {excluded!r}"
                )


def scenario_ids(data: Mapping[str, Any]) -> list[str]:
    return list(data["scenarios"])


def profile_ids(data: Mapping[str, Any], scenario: str) -> list[str]:
    return list(data["scenarios"][scenario]["profiles"])


def cohort_of_member(topology: Mapping[str, int], member: int) -> str:
    """Cohort of a room member: member 0 is the sender, then healthy, slow, revoked."""
    if member == 0:
        return "sender"
    healthy = topology["healthy_receivers_per_room"]
    slow = topology["slow_per_room"]
    if member <= healthy:
        return "healthy"
    if member <= healthy + slow:
        return "slow"
    return "revoked"


def _admitted_upgrades(
    limits: Mapping[str, Any], source_ips: int, window_s: float
) -> float:
    per_minute = limits["ws_upgrade_rate_per_minute_per_ip"]
    # The limiter is a token bucket: burst equals the per-minute rate.
    return float(
        source_ips
        * (per_minute + per_minute * window_s / 60.0)
        * limits["budget_headroom"]
    )


def _resolve_numbers(owner: str, kind: str, raw: Mapping[str, Any]) -> dict[str, int]:
    for field in _COMMON_FIELDS + _KIND_REQUIRED[kind]:
        if field not in raw:
            raise ProfileError(f"{owner}: missing {field}")
    unknown = set(raw) - set(_COMMON_FIELDS) - set(_OPTIONAL_FIELDS)
    if unknown:
        raise ProfileError(f"{owner}: unknown fields {sorted(unknown)}")
    numbers: dict[str, int] = {}
    for field in _COMMON_FIELDS:
        minimum = 0 if field in {"warmup_s", "settle_s", "connect_spread_s"} else 1
        numbers[field] = _positive_int(owner, field, raw[field], minimum=minimum)
    for field in _OPTIONAL_FIELDS:
        default = 0 if field in {"slow_per_room", "revoke_per_room"} else None
        value = raw.get(field, default)
        if value is not None:
            minimum = 0 if field in {"slow_per_room", "revoke_per_room"} else 1
            numbers[field] = _positive_int(owner, field, value, minimum=minimum)
    return numbers


def _check_topology(
    owner: str, numbers: Mapping[str, int], limits: Mapping[str, Any]
) -> dict[str, int]:
    receivers = numbers["receivers_per_room"]
    slow = numbers.get("slow_per_room", 0)
    revoked = numbers.get("revoke_per_room", 0)
    healthy = receivers - slow - revoked
    if healthy < 1:
        raise ProfileError(
            f"{owner}: slow and revoked members leave no healthy receiver"
        )
    members = 1 + receivers
    if members > limits["group_members_max"]:
        raise ProfileError(
            f"{owner}: a room of {members} members exceeds the group limit"
        )
    if numbers["message_bytes"] < MIN_MESSAGE_BYTES:
        raise ProfileError(
            f"{owner}: message_bytes must be at least {MIN_MESSAGE_BYTES}"
        )
    if numbers["message_bytes"] > limits["message_bytes_max"]:
        raise ProfileError(f"{owner}: message_bytes exceeds the chat message limit")
    return {
        "rooms": numbers["rooms"],
        "receivers_per_room": receivers,
        "healthy_receivers_per_room": healthy,
        "slow_per_room": slow,
        "revoke_per_room": revoked,
        "members_per_room": members,
        "connections": numbers["rooms"] * members,
    }


def _check_rates(
    owner: str,
    kind: str,
    numbers: Mapping[str, int],
    topology: Mapping[str, int],
    limits: Mapping[str, Any],
) -> None:
    per_sender_per_minute = 60_000 / numbers["message_interval_ms"]
    budget = limits["chat_write_rate_per_minute_per_user"] * limits["budget_headroom"]
    if per_sender_per_minute > budget:
        raise ProfileError(
            f"{owner}: {per_sender_per_minute:.1f} sends per minute per sender exceed "
            f"{budget:.0f} (80 percent of the chat write limit)"
        )
    connections = topology["connections"]
    spread = numbers["connect_spread_s"]
    allowed = _admitted_upgrades(limits, numbers["source_ips"], spread)
    if connections > allowed:
        raise ProfileError(
            f"{owner}: {connections} connections in {spread} s need more source IPs "
            f"than {numbers['source_ips']} (the budget admits {allowed:.0f})"
        )
    if kind == "restart":
        burst = numbers["source_ips"] * limits["ws_upgrade_rate_per_minute_per_ip"]
        if connections > burst * limits["budget_headroom"]:
            raise ProfileError(
                f"{owner}: a simultaneous reconnect of {connections} clients exceeds the upgrade burst"
            )


def _timeline(
    owner: str, kind: str, numbers: Mapping[str, int], common: Mapping[str, Any]
) -> dict[str, int]:
    spread = numbers["connect_spread_s"] * 1000
    send_start = spread + common["admit_grace_s"] * 1000
    warmup_end = send_start + numbers["warmup_s"] * 1000
    send_end = warmup_end + numbers["send_s"] * 1000
    end = send_end + numbers["settle_s"] * 1000
    timeline = {
        "connect_spread_ms": spread,
        "send_start_ms": send_start,
        "warmup_end_ms": warmup_end,
        "send_end_ms": send_end,
        "end_ms": end,
    }
    if kind == "restart":
        restart = send_start + numbers["restart_at_s"] * 1000
        if not send_start < restart <= send_end - 20_000:
            raise ProfileError(
                f"{owner}: restart_at_s must leave 20 s of sending after the restart"
            )
        timeline["restart_at_ms"] = restart
    if kind == "revocation":
        revoke = send_start + numbers["revoke_at_s"] * 1000
        if not warmup_end <= revoke <= send_end - 20_000:
            raise ProfileError(
                f"{owner}: revoke_at_s must fall after the warm-up and 20 s before the end of sending"
            )
        timeline["revoke_at_ms"] = revoke
    if kind == "slow":
        timeline["slow_delay_ms"] = numbers["slow_delay_ms"]
    return timeline


def _merged_rules(
    data: Mapping[str, Any], scenario: Mapping[str, Any]
) -> list[dict[str, Any]]:
    excluded = set(scenario.get("exclude_common", []))
    common = [
        dict(rule)
        for rule in data.get("common_rules", [])
        if rule["metric"] not in excluded
    ]
    return [dict(rule) for rule in scenario["rules"]] + common


def resolve(
    data: Mapping[str, Any], scenario: str, profile: str, run_id: str
) -> dict[str, Any]:
    """Return the resolved configuration of one scenario/profile pair."""
    if not RUN_ID_RE.fullmatch(run_id):
        raise ProfileError(
            "run_id must be 1-32 characters of letters, digits, '_' or '-'"
        )
    scenarios = data["scenarios"]
    if scenario not in scenarios:
        raise ProfileError(f"unknown scenario {scenario!r}")
    definition = scenarios[scenario]
    if profile not in definition["profiles"]:
        raise ProfileError(f"{scenario} has no profile {profile!r}")
    owner = f"{scenario}/{profile}"
    limits = data["stack_limits"]
    kind = definition["kind"]
    numbers = _resolve_numbers(owner, kind, definition["profiles"][profile])
    topology = _check_topology(owner, numbers, limits)
    _check_rates(owner, kind, numbers, topology, limits)
    timeline = _timeline(owner, kind, numbers, data["timeline"])
    interval = numbers["message_interval_ms"]
    send_window = timeline["send_end_ms"] - timeline["send_start_ms"]
    planned_per_room = math.ceil(send_window / interval)
    return {
        "schema_version": SCHEMA_VERSION,
        "scenario": scenario,
        "profile": profile,
        "kind": kind,
        "run_id": run_id,
        "topology": topology,
        "traffic": {
            "message_interval_ms": interval,
            "message_bytes": numbers["message_bytes"],
            "planned_sends_per_room": planned_per_room,
            "planned_sends_total": planned_per_room * numbers["rooms"],
            "messages_per_second": numbers["rooms"] * 1000 / interval,
            "deliveries_per_second": numbers["rooms"]
            * 1000
            / interval
            * topology["healthy_receivers_per_room"],
        },
        "timeline_ms": timeline,
        "source_ips": numbers["source_ips"],
        "warmup_ms": numbers["warmup_s"] * 1000,
        "client_behaviour": dict(data["client_behaviour"]),
        "heartbeat_interval_ms": limits["heartbeat_interval_seconds"] * 1000,
        "probe": {
            "pre_start_s": data["timeline"]["pre_start_probe_s"],
            "post_stop_s": data["timeline"]["post_stop_probe_s"],
        },
        "k6_graceful_stop_s": data["timeline"]["k6_graceful_stop_s"],
        "stack_requirements": list(definition.get("stack_requirements", [])),
        "measurements": list(definition["measurements"]),
        "rules": _merged_rules(data, definition),
    }


def total_duration_s(resolved: Mapping[str, Any]) -> int:
    """Nominal seconds one run occupies: first probe sample to last."""
    return int(
        resolved["probe"]["pre_start_s"]
        + math.ceil(resolved["timeline_ms"]["end_ms"] / 1000)
        + resolved["probe"]["post_stop_s"]
    )
