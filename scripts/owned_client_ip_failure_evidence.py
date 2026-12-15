"""Counters and labels for a failed owned client-IP probe; nothing else.

After a refused probe attempt this reads the four trusted-proxy services of the
owned stand and prints, per service, a closed state label and per-status
counters from its container log for the probe window. Output is built only from
the fixed vocabularies below and from integers: no log line, URL, header,
cookie, body, address or identity is ever copied into it. Every value outside a
vocabulary becomes ``other``.

Only the services in ``ACCESS_LOG_SERVICES`` write per-request access lines on
the stand (Caddy). Their counters, zeros included, mean the service really saw
that many requests. Every other service is reported as ``statuses=unavailable``
and its log is never read, so a zero can never stand for a log that does not
exist. A service that should have a log but whose log cannot be read is
``unreadable``; one whose log exceeds the read caps is ``over_cap``.

It reports and never decides: it always exits 0 so a diagnostic problem cannot
hide the failure that triggered it.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from collections.abc import Sequence
from dataclasses import dataclass
from enum import StrEnum
from typing import Protocol

from scripts import live_stand, owned_nats_outage
from scripts.owned_nats_process import (
    LocalCleanup,
    PrivateProcessRequest,
    ProcessOutcome,
    run_private_process,
)

SERVICES = ("caddy", "gateway", "backend", "ws-hub")
# The one declaration of which services write per-request access lines. Caddy
# does (services/caddy/Caddyfile, JSON on stderr); the gateway, backend and
# ws-hub do not. Never infer this from whether log lines were found.
ACCESS_LOG_SERVICES = ("caddy",)
STATE_LABELS = ("running", "restarting", "exited", "unhealthy", "healthy", "other")
STATUS_KEYS = (
    "200",
    "401",
    "403",
    "404",
    "422",
    "429",
    "500",
    "502",
    "503",
    "504",
    "other",
)
_LOG_LIMIT_BYTES = 1_048_576
_LOG_TAIL_LINES = 20_000
_LOG_TIMEOUT_SECONDS = 30.0
_MAX_LINE_CHARS = 65_536
_MAX_COUNT = 1_000_000
_WINDOW = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z\Z")
_CONTAINER_ID = re.compile(r"[0-9a-f]{64}\Z")
_PREFIX = "owned client-IP evidence"


class NoCounters(StrEnum):
    """Why a service has no status counters; the value is the printed label."""

    NO_ACCESS_LOG = "unavailable"
    UNREADABLE = "unreadable"
    OVER_CAP = "over_cap"


_NO_COUNTER_LABELS = {label: label for label in NoCounters}


@dataclass(frozen=True, slots=True)
class ServiceEvidence:
    """One service's state label and its status counters or the reason for none."""

    service: str
    state: str
    counts: dict[str, int] | NoCounters


class EvidenceSource(Protocol):
    def records(self) -> dict[str, dict[str, object]]:
        """Return the inspect record of each trusted-proxy service that exists."""

    def logs(self, container_id: str, since: str) -> str | NoCounters:
        """Return the log text since ``since``, ``UNREADABLE`` or ``OVER_CAP``."""


def state_label(record: object) -> str:
    """Reduce a ``docker inspect`` record to one closed state label."""
    state = record.get("State") if isinstance(record, dict) else None
    if not isinstance(state, dict):
        return "other"
    health = state.get("Health")
    health_status = health.get("Status") if isinstance(health, dict) else None
    status = state.get("Status")
    if status == "restarting":
        return "restarting"
    if status in ("exited", "dead"):
        return "exited"
    if health_status == "unhealthy":
        return "unhealthy"
    if status == "running":
        return "healthy" if health_status == "healthy" else "running"
    return "other"


def count_statuses(text: str) -> dict[str, int]:
    """Count HTTP status codes of Caddy access entries; ignore everything else."""
    counts = dict.fromkeys(STATUS_KEYS, 0)
    for line in text.splitlines():
        if not line.startswith("{") or len(line) > _MAX_LINE_CHARS:
            continue
        try:
            entry = json.loads(line)
        except (ValueError, RecursionError):
            continue
        # A line that starts with "{" parses to an object or not at all.
        logger = entry.get("logger")
        status = entry.get("status")
        if (
            not isinstance(logger, str)
            or not logger.startswith("http.log.access")
            or type(status) is not int
            or not 100 <= status <= 599
        ):
            continue
        key = str(status) if str(status) in counts else "other"
        counts[key] = min(counts[key] + 1, _MAX_COUNT)
    return counts


def collect(source: EvidenceSource, since: str) -> list[ServiceEvidence]:
    """Read each service's state and, for access-log services, its status counters."""
    records = source.records()
    window = _WINDOW.fullmatch(since) is not None
    evidence: list[ServiceEvidence] = []
    for service in SERVICES:
        record = records.get(service)
        has_log = service in ACCESS_LOG_SERVICES
        if record is None:
            evidence.append(
                ServiceEvidence(
                    service,
                    "other",
                    NoCounters.UNREADABLE if has_log else NoCounters.NO_ACCESS_LOG,
                )
            )
            continue
        counts: dict[str, int] | NoCounters = NoCounters.NO_ACCESS_LOG
        if has_log:
            identity = record.get("Id")
            text = (
                source.logs(identity, since)
                if window
                and isinstance(identity, str)
                and _CONTAINER_ID.fullmatch(identity)
                else NoCounters.UNREADABLE
            )
            counts = text if isinstance(text, NoCounters) else count_statuses(text)
        evidence.append(ServiceEvidence(service, state_label(record), counts))
    return evidence


def render(evidence: Sequence[ServiceEvidence], since: str) -> list[str]:
    """Render the closed output schema; values come only from fixed vocabularies."""
    window = "probe" if _WINDOW.fullmatch(since) else "unavailable"
    lines = [f"{_PREFIX} window={window}"]
    for item in evidence:
        service = item.service if item.service in SERVICES else "other"
        state = item.state if item.state in STATE_LABELS else "other"
        counts = item.counts
        if isinstance(counts, dict):
            statuses = ",".join(
                f"{key}:{min(max(counts.get(key, 0), 0), _MAX_COUNT)}"
                for key in STATUS_KEYS
            )
        else:
            # A value outside the closed labels is reported as unreadable.
            statuses = _NO_COUNTER_LABELS.get(counts, NoCounters.UNREADABLE).value
        lines.append(f"{_PREFIX} service={service} state={state} statuses={statuses}")
    return lines


class _LiveSource:
    """Read the owned stand's containers through the checked stand helpers."""

    def __init__(self, owner: live_stand.StandOwner) -> None:
        self._owner = owner

    def records(self) -> dict[str, dict[str, object]]:
        found: dict[str, dict[str, object]] = {}
        duplicated: set[str] = set()
        for identity in live_stand._project_container_ids(self._owner.project_name):
            record = live_stand._docker_inspect_object(
                ["container", "inspect", identity], "owned client-IP inspect failed"
            )
            config = record.get("Config")
            labels = config.get("Labels") if isinstance(config, dict) else None
            service = (
                labels.get("com.docker.compose.service")
                if isinstance(labels, dict)
                else None
            )
            if service not in SERVICES:
                continue
            if service in found:
                duplicated.add(service)
            found[service] = record
        return {
            name: record for name, record in found.items() if name not in duplicated
        }

    def logs(self, container_id: str, since: str) -> str | NoCounters:
        request = PrivateProcessRequest(
            argv=(
                "docker",
                "logs",
                "--since",
                since,
                "--tail",
                str(_LOG_TAIL_LINES),
                container_id,
            ),
            cwd=str(live_stand.REPO_ROOT),
            env={
                name: os.environ[name]
                for name in ("PATH", "HOME")
                if name in os.environ
            },
            stdout_limit=_LOG_LIMIT_BYTES,
            stderr_limit=_LOG_LIMIT_BYTES,
        )
        deadline = owned_nats_outage.Deadline.after(
            _LOG_TIMEOUT_SECONDS, clock=time.monotonic
        )
        result = run_private_process(request, deadline=deadline)
        if result.outcome is ProcessOutcome.OUTPUT_LIMIT:
            return NoCounters.OVER_CAP
        if (
            result.outcome is not ProcessOutcome.EXITED
            or result.returncode != 0
            or result.local_cleanup is not LocalCleanup.CONFIRMED
        ):
            return NoCounters.UNREADABLE
        # A full tail means older lines were dropped, so the counters would be low.
        if result.stdout.count(b"\n") + result.stderr.count(b"\n") >= _LOG_TAIL_LINES:
            return NoCounters.OVER_CAP
        # Docker relays a container's stderr on its own stderr; Caddy logs there.
        return (result.stdout + b"\n" + result.stderr).decode("utf-8", "replace")


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state-dir", required=True)
    parser.add_argument("--since", default="")
    args = parser.parse_args(argv)
    args.in_place = True
    args.command = "client-ip-evidence"
    try:
        live_stand._configure_state_mode(args)
        live_stand._require_worktree()
        owner = live_stand.load_stand_owner(live_stand.WORKTREE)
        live_stand._require_owned_docker_daemon(owner)
        lines = render(collect(_LiveSource(owner), args.since), args.since)
    except (live_stand.StandError, OSError):
        lines = [f"{_PREFIX} unavailable"]
    for line in lines:
        print(line, flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
