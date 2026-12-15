"""Closed, redacted counters for a failed owned client-IP probe."""

from __future__ import annotations

import json
import re
import runpy
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest

from scripts import live_stand
from scripts import owned_client_ip_failure_evidence as evidence
from scripts.owned_client_ip_failure_evidence import (
    ACCESS_LOG_SERVICES,
    SERVICES,
    STATE_LABELS,
    STATUS_KEYS,
    NoCounters,
    ServiceEvidence,
    collect,
    count_statuses,
    render,
    state_label,
)
from scripts.owned_nats_process import (
    LocalCleanup,
    PrivateProcessResult,
    ProcessOutcome,
)

_ROOT = Path(__file__).resolve().parents[1]
_SINCE = "2026-12-14T03:14:10Z"
_IDS = {name: f"{index:x}" * 64 for index, name in enumerate(SERVICES, start=1)}
_LINE = re.compile(
    r"owned client-IP evidence "
    r"(window=(probe|unavailable)"
    r"|unavailable"
    r"|service=(caddy|gateway|backend|ws-hub|other)"
    rf" state=({'|'.join(STATE_LABELS)})"
    rf" statuses=({'|'.join(NoCounters)}|({'|'.join(STATUS_KEYS)}):[0-9]+"
    rf"(,({'|'.join(STATUS_KEYS)}):[0-9]+)*))\Z"
)
_SECRETS = (
    "tok3n-abcdef",
    "alice@example.test",
    "session=s3cret",
    "Bearer eyJhbGciOi",
    "10.250.0.9",
    "/api/v1/auth/reset?q=",
    "pw=hunter2",
)
_ZEROS = "200:0,401:0,403:0,404:0,422:0,429:0,500:0,502:0,503:0,504:0,other:0"


def _access(status: Any, uri: str = "/x", logger: Any = "http.log.access.log0") -> str:
    return json.dumps(
        {
            "level": "info",
            "logger": logger,
            "msg": "handled request",
            "request": {
                "remote_ip": "10.250.0.9",
                "uri": uri,
                "headers": {
                    "Cookie": ["session=s3cret"],
                    "Authorization": ["Bearer eyJhbGciOi"],
                    "X-User": ["alice@example.test"],
                },
            },
            "status": status,
        }
    )


def _record(
    service: str, state: str = "running", health: str | None = None
) -> dict[str, Any]:
    status: dict[str, Any] = {"Status": state}
    if health is not None:
        status["Health"] = {"Status": health}
    return {
        "Id": _IDS[service],
        "Config": {"Labels": {"com.docker.compose.service": service}},
        "State": status,
    }


def _owner() -> live_stand.StandOwner:
    return cast("live_stand.StandOwner", SimpleNamespace(project_name="ue-live-test"))


class _Source:
    def __init__(
        self,
        records: dict[str, dict[str, Any]],
        logs: dict[str, str | NoCounters] | None = None,
    ) -> None:
        self._records = records
        self._logs = logs or {}
        self.asked: list[tuple[str, str]] = []

    def records(self) -> dict[str, dict[str, object]]:
        return cast("dict[str, dict[str, object]]", self._records)

    def logs(self, container_id: str, since: str) -> str | NoCounters:
        self.asked.append((container_id, since))
        return self._logs.get(container_id, NoCounters.UNREADABLE)


def test_the_reported_services_are_exactly_the_trusted_proxy_services() -> None:
    assert len(set(SERVICES)) == len(SERVICES)
    assert set(SERVICES) == set(live_stand.LIVE_TRUSTED_PROXY_SERVICES)


def test_only_caddy_is_declared_to_write_access_logs() -> None:
    assert ACCESS_LOG_SERVICES == ("caddy",)
    assert set(ACCESS_LOG_SERVICES) <= set(SERVICES)


def test_the_declared_access_log_service_really_logs_json_to_stderr() -> None:
    caddyfile = (_ROOT / "services/caddy/Caddyfile").read_text(encoding="utf-8")

    assert re.search(r"^\tlog \{\n\t\toutput stderr\n", caddyfile, re.MULTILINE)


def test_the_no_counter_labels_are_closed() -> None:
    assert [label.value for label in NoCounters] == [
        "unavailable",
        "unreadable",
        "over_cap",
    ]


@pytest.mark.parametrize(
    ("record", "label"),
    [
        ({"State": {"Status": "running"}}, "running"),
        ({"State": {"Status": "running", "Health": {"Status": "healthy"}}}, "healthy"),
        (
            {"State": {"Status": "running", "Health": {"Status": "starting"}}},
            "running",
        ),
        (
            {"State": {"Status": "running", "Health": {"Status": "unhealthy"}}},
            "unhealthy",
        ),
        ({"State": {"Status": "restarting"}}, "restarting"),
        ({"State": {"Status": "exited"}}, "exited"),
        ({"State": {"Status": "dead"}}, "exited"),
        ({"State": {"Status": "paused"}}, "other"),
        ({"State": {"Status": "created"}}, "other"),
        ({"State": {"Status": "secret-state"}}, "other"),
        ({"State": {"Status": "exited", "Health": {"Status": "unhealthy"}}}, "exited"),
        ({"State": {"Status": "running", "Health": "healthy"}}, "running"),
        ({"State": "running"}, "other"),
        ({}, "other"),
        ([], "other"),
        (None, "other"),
    ],
)
def test_state_labels_are_closed(record: object, label: str) -> None:
    assert state_label(record) == label
    assert state_label(record) in STATE_LABELS


def test_only_caddy_access_entries_with_a_valid_status_are_counted() -> None:
    lines = [
        _access(200),
        _access(401),
        _access(429),
        _access(429, uri="/api/v1/auth/login?q=tok3n-abcdef"),
        _access(502, logger="http.log.access"),
        _access(418),
        _access(599),
        _access(99),
        _access(600),
        _access(True),
        _access("429"),
        _access(None),
        _access(429, logger="http.log.error"),
        _access(429, logger=7),
        json.dumps({"logger": "http.log.access", "msg": "no status"}),
        json.dumps(["not", "an", "object"]),
        '"a string"',
        "plain text 429 line with alice@example.test",
        "",
        "{not json",
        '{"a":' * 5000,
        '{"logger":"http.log.access.log0","status":429,"pad":"' + "x" * 70_000 + '"}',
    ]

    counts = count_statuses("\n".join(lines))

    assert counts == {
        "200": 1,
        "401": 1,
        "403": 0,
        "404": 0,
        "422": 0,
        "429": 2,
        "500": 0,
        "502": 1,
        "503": 0,
        "504": 0,
        "other": 2,
    }
    assert list(counts) == list(STATUS_KEYS)


def test_no_log_text_counts_nothing() -> None:
    assert count_statuses("") == dict.fromkeys(STATUS_KEYS, 0)


def test_the_count_cap_stops_runaway_values(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(evidence, "_MAX_COUNT", 2)

    assert count_statuses((_access(200) + "\n") * 5)["200"] == 2


def test_collect_reads_only_the_access_log_services_for_a_valid_window() -> None:
    records = {name: _record(name) for name in SERVICES}
    records["backend"] = _record("backend", "running", "healthy")
    records["ws-hub"] = _record("ws-hub", "restarting")
    logs: dict[str, str | NoCounters] = {
        _IDS["caddy"]: _access(429) + "\n" + _access(200),
        _IDS["gateway"]: _access(502),
        _IDS["backend"]: _access(502),
        _IDS["ws-hub"]: _access(502),
    }
    source = _Source(records, logs)

    result = collect(source, _SINCE)

    assert [(item.service, item.state) for item in result] == [
        ("caddy", "running"),
        ("gateway", "running"),
        ("backend", "healthy"),
        ("ws-hub", "restarting"),
    ]
    assert isinstance(result[0].counts, dict) and result[0].counts["429"] == 1
    # A service that writes no access log is never counted, even from stray lines.
    assert [item.counts for item in result[1:]] == [NoCounters.NO_ACCESS_LOG] * 3
    assert source.asked == [(_IDS[name], _SINCE) for name in ACCESS_LOG_SERVICES]


def test_zero_counters_mean_an_access_log_service_that_saw_no_requests() -> None:
    source = _Source(
        {name: _record(name) for name in SERVICES}, {_IDS["caddy"]: "no entries\n"}
    )

    lines = render(collect(source, _SINCE), _SINCE)

    assert lines[1] == (
        f"owned client-IP evidence service=caddy state=running statuses={_ZEROS}"
    )
    assert all(line.endswith("statuses=unavailable") for line in lines[2:])


@pytest.mark.parametrize("reason", [NoCounters.UNREADABLE, NoCounters.OVER_CAP])
def test_an_unreadable_or_oversized_access_log_is_named_not_counted(
    reason: NoCounters,
) -> None:
    source = _Source(
        {name: _record(name) for name in SERVICES}, {_IDS["caddy"]: reason}
    )

    result = collect(source, _SINCE)

    assert result[0].counts is reason
    assert render(result, _SINCE)[1].endswith(f"statuses={reason.value}")


@pytest.mark.parametrize(
    "since", ["", "now", "2026-12-14 03:14:10", "2026-12-14T03:14:10+02:00"]
)
def test_an_invalid_window_never_reads_logs(since: str) -> None:
    source = _Source({name: _record(name) for name in SERVICES})

    result = collect(source, since)

    assert source.asked == []
    assert [item.counts for item in result] == [
        NoCounters.UNREADABLE,
        NoCounters.NO_ACCESS_LOG,
        NoCounters.NO_ACCESS_LOG,
        NoCounters.NO_ACCESS_LOG,
    ]
    assert render(result, since)[0] == "owned client-IP evidence window=unavailable"


def test_a_missing_service_or_unusable_identity_is_other_without_counts() -> None:
    records: dict[str, dict[str, Any]] = {
        "caddy": {"State": {"Status": "running"}},
        "gateway": {**_record("gateway"), "Id": "not-an-id"},
        "backend": {**_record("backend"), "Id": 7},
    }
    source = _Source(records)

    result = collect(source, _SINCE)

    assert result == [
        ServiceEvidence("caddy", "running", NoCounters.UNREADABLE),
        ServiceEvidence("gateway", "running", NoCounters.NO_ACCESS_LOG),
        ServiceEvidence("backend", "running", NoCounters.NO_ACCESS_LOG),
        ServiceEvidence("ws-hub", "other", NoCounters.NO_ACCESS_LOG),
    ]
    assert source.asked == []


def test_a_missing_access_log_service_is_unreadable() -> None:
    result = collect(_Source({"gateway": _record("gateway")}), _SINCE)

    assert result[0] == ServiceEvidence("caddy", "other", NoCounters.UNREADABLE)


def test_render_emits_only_the_closed_schema() -> None:
    rendered = render(
        [
            ServiceEvidence("caddy", "running", count_statuses(_access(429))),
            ServiceEvidence("gateway", "healthy", NoCounters.NO_ACCESS_LOG),
            ServiceEvidence("secret-service", "secret-state", {"429": 5}),
            ServiceEvidence("ws-hub", "other", {"200": -4, "other": 10**9}),
            ServiceEvidence("backend", "running", NoCounters.OVER_CAP),
            ServiceEvidence("backend", "running", NoCounters.UNREADABLE),
            ServiceEvidence("backend", "running", cast("Any", "alice@example.test")),
        ],
        _SINCE,
    )

    assert rendered[0] == "owned client-IP evidence window=probe"
    assert rendered[1] == (
        "owned client-IP evidence service=caddy state=running statuses="
        + _ZEROS.replace("429:0", "429:1")
    )
    assert rendered[2] == (
        "owned client-IP evidence service=gateway state=healthy statuses=unavailable"
    )
    assert rendered[3] == (
        "owned client-IP evidence service=other state=other statuses="
        + _ZEROS.replace("429:0", "429:5")
    )
    assert rendered[4] == (
        "owned client-IP evidence service=ws-hub state=other statuses="
        + _ZEROS.replace("other:0", "other:1000000")
    )
    assert rendered[5:] == [
        "owned client-IP evidence service=backend state=running statuses=over_cap",
        "owned client-IP evidence service=backend state=running statuses=unreadable",
        "owned client-IP evidence service=backend state=running statuses=unreadable",
    ]
    assert all(_LINE.fullmatch(line) for line in rendered)


def test_secrets_in_log_lines_never_reach_the_output() -> None:
    noisy = "\n".join(
        [
            _access(429, uri="/api/v1/auth/reset?q=tok3n-abcdef&pw=hunter2"),
            _access(401),
            "Bearer eyJhbGciOi session=s3cret alice@example.test 10.250.0.9",
            json.dumps({"logger": "app", "msg": "alice@example.test tok3n-abcdef"}),
        ]
    )
    source = _Source(
        {name: _record(name) for name in SERVICES},
        {_IDS[name]: noisy for name in SERVICES},
    )

    output = "\n".join(render(collect(source, _SINCE), _SINCE))

    for secret in _SECRETS:
        assert secret not in output
    assert all(_LINE.fullmatch(line) for line in output.splitlines())
    assert "429:1" in output and "401:1" in output


def test_a_hostile_state_value_cannot_reach_the_output() -> None:
    record = _record("caddy")
    record["State"] = {"Status": "alice@example.test", "Health": {"Status": "tok3n"}}
    source = _Source({"caddy": record})

    output = "\n".join(render(collect(source, _SINCE), _SINCE))

    assert "alice" not in output and "tok3n" not in output
    assert "service=caddy state=other statuses=" in output


def test_the_live_source_selects_only_unique_trusted_proxy_services(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ids = ["a" * 64, "b" * 64, "c" * 64, "d" * 64, "e" * 64, "f" * 64]
    inspected: dict[str, dict[str, Any]] = {
        ids[0]: {**_record("caddy"), "Id": ids[0]},
        ids[1]: {**_record("backend"), "Id": ids[1]},
        ids[2]: {**_record("backend"), "Id": ids[2]},
        ids[3]: {
            "Id": ids[3],
            "Config": {"Labels": {"com.docker.compose.service": "postgres"}},
        },
        ids[4]: {"Id": ids[4], "Config": "not a mapping"},
        ids[5]: {"Id": ids[5], "Config": {"Labels": "not a mapping"}},
    }
    monkeypatch.setattr(
        live_stand, "_project_container_ids", lambda _project: tuple(ids)
    )
    monkeypatch.setattr(
        live_stand,
        "_docker_inspect_object",
        lambda arguments, _message: inspected[arguments[-1]],
    )

    assert evidence._LiveSource(_owner()).records() == {"caddy": inspected[ids[0]]}


def _process(**fields: Any) -> PrivateProcessResult:
    defaults: dict[str, Any] = {
        "outcome": ProcessOutcome.EXITED,
        "returncode": 0,
        "stdout": b"",
        "stderr": b"",
        "local_cleanup": LocalCleanup.CONFIRMED,
    }
    return PrivateProcessResult(**{**defaults, **fields})


def test_the_live_source_reads_stdout_and_stderr_of_one_bounded_docker_logs_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen: dict[str, Any] = {}

    def run(request: Any, *, deadline: Any) -> PrivateProcessResult:
        seen["request"] = request
        return _process(stdout=b"out\n", stderr=(_access(429) + "\n").encode())

    monkeypatch.setattr(evidence, "run_private_process", run)

    text = evidence._LiveSource(_owner()).logs("a" * 64, _SINCE)

    request = seen["request"]
    assert request.argv == (
        "docker",
        "logs",
        "--since",
        _SINCE,
        "--tail",
        "20000",
        "a" * 64,
    )
    assert request.stdout_limit == request.stderr_limit == 1_048_576
    assert set(request.env) <= {"PATH", "HOME"}
    assert text is not None
    assert count_statuses(text)["429"] == 1


@pytest.mark.parametrize(
    ("fields", "reason"),
    [
        ({"outcome": ProcessOutcome.TIMED_OUT, "returncode": None}, "unreadable"),
        ({"returncode": 1}, "unreadable"),
        ({"local_cleanup": LocalCleanup.UNPROVEN}, "unreadable"),
        ({"outcome": ProcessOutcome.OUTPUT_LIMIT, "returncode": None}, "over_cap"),
        ({"stdout": b"x\n" * 10_000, "stderr": b"x\n" * 10_000}, "over_cap"),
    ],
    ids=["timeout", "docker-error", "cleanup-unproven", "output-limit", "tail-full"],
)
def test_an_unreadable_or_oversized_log_is_named_not_empty(
    monkeypatch: pytest.MonkeyPatch, fields: dict[str, Any], reason: str
) -> None:
    monkeypatch.setattr(
        evidence,
        "run_private_process",
        lambda _request, *, deadline: _process(**fields),
    )

    result = evidence._LiveSource(_owner()).logs("a" * 64, _SINCE)

    assert result is NoCounters(reason)


def test_a_log_just_below_the_tail_cap_is_still_counted(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        evidence,
        "run_private_process",
        lambda _request, *, deadline: _process(
            stdout=b"x\n" * 9_999, stderr=b"x\n" * 10_000
        ),
    )

    assert isinstance(evidence._LiveSource(_owner()).logs("a" * 64, _SINCE), str)


def _stand(monkeypatch: pytest.MonkeyPatch, calls: list[str]) -> None:
    def note(name: str, value: object = None) -> object:
        calls.append(name)
        return value

    monkeypatch.setattr(live_stand, "_configure_state_mode", lambda _a: note("mode"))
    monkeypatch.setattr(live_stand, "_require_worktree", lambda: note("worktree"))
    monkeypatch.setattr(
        live_stand, "load_stand_owner", lambda _path: note("owner", _owner())
    )
    monkeypatch.setattr(
        live_stand, "_require_owned_docker_daemon", lambda _owner: note("daemon")
    )


def test_main_prints_the_closed_report_and_exits_zero(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    calls: list[str] = []
    _stand(monkeypatch, calls)
    records = {name: _record(name) for name in SERVICES}
    monkeypatch.setattr(
        evidence,
        "_LiveSource",
        lambda _owner: _Source(records, {_IDS["caddy"]: _access(429)}),
    )

    assert evidence.main(["--state-dir", "owned-state", "--since", _SINCE]) == 0

    out = capsys.readouterr().out.splitlines()
    assert calls == ["mode", "worktree", "owner", "daemon"]
    assert out[0] == "owned client-IP evidence window=probe"
    assert len(out) == 1 + len(SERVICES)
    assert all(_LINE.fullmatch(line) for line in out)
    assert "429:1" in out[1]
    assert all(line.endswith("statuses=unavailable") for line in out[2:])


def test_main_without_a_window_still_reports_states(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _stand(monkeypatch, [])
    monkeypatch.setattr(
        evidence,
        "_LiveSource",
        lambda _owner: _Source({name: _record(name) for name in SERVICES}),
    )

    assert evidence.main(["--state-dir", "owned-state"]) == 0

    out = capsys.readouterr().out.splitlines()
    assert out[0] == "owned client-IP evidence window=unavailable"
    assert out[1].endswith("service=caddy state=running statuses=unreadable")
    assert all(line.endswith("statuses=unavailable") for line in out[2:])


@pytest.mark.parametrize(
    "error",
    [
        live_stand.StandError("private detail 10.250.0.9"),
        OSError("alice@example.test"),
    ],
)
def test_main_reports_unavailable_without_the_error_text(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    error: Exception,
) -> None:
    def refuse(_args: object) -> None:
        raise error

    monkeypatch.setattr(live_stand, "_configure_state_mode", refuse)

    assert evidence.main(["--state-dir", "owned-state", "--since", _SINCE]) == 0

    assert capsys.readouterr().out == "owned client-IP evidence unavailable\n"


def test_the_module_entrypoint_exits_zero_even_when_the_stand_is_unreadable(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    def refuse(_args: object) -> None:
        raise live_stand.StandError("private detail")

    monkeypatch.setattr(live_stand, "_configure_state_mode", refuse)
    monkeypatch.setattr(sys, "argv", ["evidence", "--state-dir", "owned-state"])
    monkeypatch.delitem(
        sys.modules, "scripts.owned_client_ip_failure_evidence", raising=False
    )

    with pytest.raises(SystemExit) as caught:
        runpy.run_module(
            "scripts.owned_client_ip_failure_evidence", run_name="__main__"
        )

    assert caught.value.code == 0
    assert capsys.readouterr().out == "owned client-IP evidence unavailable\n"
