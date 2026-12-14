"""Closed footer-console protocol and sanitized live-run reporting."""

from __future__ import annotations

from pathlib import Path

import pytest

from scripts import live_stand
from scripts import live_stand_playwright_evidence as evidence

_PREFIX = "UE_LIVE_FOOTER_CONSOLE_V2"
_PHASES = ("burst", "repeat", "drawer-open", "drawer-route", "back", "forward")
_KINDS = ("http-4xx", "http-5xx", "network", "csp", "react-418", "other", "unavailable")
_ROUTES = (
    "dashboard",
    "news",
    "events",
    "schedule",
    "messenger",
    "settings",
    "profile",
    "auth",
    "api-users",
    "api-news",
    "api-events",
    "api-schedule",
    "api-notifications",
    "api-img",
    "api-other",
    "ws",
    "asset",
    "other",
)
_RESOURCES = ("document", "script", "style", "image", "font", "data", "socket", "other")
_DEFAULT_STATUS = {"http-4xx": "429", "http-5xx": "503"}


def _row(
    project: str = "desktop",
    phase: str = "burst",
    kind: str = "http-4xx",
    count: str = "1",
    status: str | None = None,
    route: str = "api-notifications",
    resource: str = "data",
) -> str:
    status = _DEFAULT_STATUS.get(kind, "none") if status is None else status
    return (
        f"{_PREFIX} project={project} phase={phase} kind={kind} status={status} "
        f"route={route} resource={resource} count={count}\n"
    )


def _clause(
    kind: str = "http-4xx",
    status: str | None = None,
    route: str = "api-notifications",
    resource: str = "data",
) -> str:
    status = _DEFAULT_STATUS.get(kind, "none") if status is None else status
    return f"{kind} status={status} route={route} resource={resource}"


def _parser():
    return getattr(
        evidence, "_live_playwright_footer_console_diagnostics", lambda _: []
    )


@pytest.mark.parametrize("project", ("desktop", "mobile"))
@pytest.mark.parametrize("phase", _PHASES)
@pytest.mark.parametrize("kind", _KINDS)
def test_footer_console_accepts_only_closed_labels(
    project: str, phase: str, kind: str
) -> None:
    assert _parser()(_row(project, phase, kind)) == [(project, phase, _clause(kind), 1)]


@pytest.mark.parametrize("route", _ROUTES)
@pytest.mark.parametrize("resource", _RESOURCES)
def test_footer_console_accepts_every_route_class_and_resource_type(
    route: str, resource: str
) -> None:
    assert _parser()(_row(route=route, resource=resource)) == [
        ("desktop", "burst", _clause(route=route, resource=resource), 1)
    ]


@pytest.mark.parametrize(
    ("kind", "status"),
    [
        ("http-4xx", "400"),
        ("http-4xx", "499"),
        ("http-5xx", "500"),
        ("http-5xx", "599"),
    ],
)
def test_footer_console_accepts_the_full_http_status_range(
    kind: str, status: str
) -> None:
    assert _parser()(_row(kind=kind, status=status)) == [
        ("desktop", "burst", _clause(kind, status), 1)
    ]


@pytest.mark.parametrize(
    "row",
    [
        _row(project="other"),
        _row(phase="unknown"),
        _row(kind="other-value"),
        _row(count="0"),
        _row(count="1000"),
        _row(count="01"),
        _row(count="-1"),
        _row(count="1.0"),
        _row().replace("_V2", "_V1"),
        _row().replace("_V2", "_V3"),
        _row().replace(" phase=burst", ""),
        _row().replace(" phase=burst", " phase=burst phase=repeat"),
        _row().replace(" status=429", ""),
        _row().replace(" route=api-notifications", ""),
        _row().replace(" resource=data", ""),
        _row().replace("\n", " message=private-details\n"),
        _row().replace("\n", " " + "x" * 500 + "\n"),
        _row().replace("\n", "\x00\n"),
        _row().replace("project=desktop", "project=desktop\rprivate"),
        "private " + _row(),
        _row().removesuffix("\n"),
        # Status, route and resource come from closed vocabularies only.
        _row(status="399"),
        _row(status="600"),
        _row(status="4040"),
        _row(status="04"),
        _row(status="42"),
        _row(status="none-ish"),
        _row(route="/api/v1/users/42"),
        _row(route="api-users?token=private"),
        _row(route="user@example.com"),
        _row(route="Dashboard"),
        _row(route="api-chat"),
        _row(resource="xhr"),
        _row(resource="Data"),
        _row(resource="https://example.com/a.js"),
        # The status belongs to an HTTP failure and to nothing else.
        _row(kind="http-4xx", status="none"),
        _row(kind="http-5xx", status="none"),
        _row(kind="http-4xx", status="503"),
        _row(kind="http-5xx", status="429"),
        _row(kind="network", status="404"),
        _row(kind="csp", status="500"),
        _row(kind="other", status="418"),
    ],
)
def test_footer_console_rejects_invalid_or_private_frames(row: str) -> None:
    assert _parser()(row) == []


def test_footer_console_deduplicates_and_caps_completed_records() -> None:
    rows = (
        _row(count="999").replace("\n", "\r\n")
        + _row(count="999")
        + _row("mobile", "repeat", "network", "2", route="asset", resource="script")
        + _row("desktop", "drawer-open", "csp", "3", route="ws", resource="socket")
        + _row("mobile", "back", "other", "4")
        + _row("desktop", "forward", "react-418", "5")
    )
    assert _parser()(rows) == [
        ("desktop", "burst", _clause("http-4xx"), 999),
        ("mobile", "repeat", _clause("network", route="asset", resource="script"), 2),
        ("desktop", "drawer-open", _clause("csp", route="ws", resource="socket"), 3),
        ("mobile", "back", _clause("other"), 4),
    ]


@pytest.mark.parametrize("exit_code", [0, 1])
def test_runner_reports_only_closed_stdout_records_and_preserves_exit(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    tmp_path: Path,
    exit_code: int,
) -> None:
    valid = _row(
        "mobile", "drawer-route", "network", "2", route="asset", resource="script"
    )
    private = "private-footer-console-message"
    stdout = (
        valid
        + valid
        + _row(kind=private)
        + _row(route=private)
        + _row(resource=private)
        + f"{private}\n"
    )
    stderr = _row("desktop", "back", "csp", "1") + f"{private}\n"

    def run_check(check, **_kwargs):
        return live_stand.fast_preflight.CheckResult(
            name=check.name,
            command=tuple(check.command),
            status="passed" if exit_code == 0 else "failed",
            exit_code=exit_code,
            duration_seconds=0.0,
            stdout=stdout,
            stderr=stderr,
        )

    monkeypatch.setattr(live_stand.fast_preflight, "run_check", run_check)
    if exit_code:
        with pytest.raises(live_stand.StandError, match="exit code 1"):
            live_stand._run_live_playwright(cwd=tmp_path, environment={}, mode="smoke")
    else:
        live_stand._run_live_playwright(cwd=tmp_path, environment={}, mode="smoke")

    printed = capsys.readouterr()
    assert (
        printed.out.splitlines().count(
            "live E2E footer console project=mobile phase=drawer-route "
            "kind=network status=none route=asset resource=script count=2"
        )
        == 1
    )
    assert "project=desktop phase=back" not in printed.out
    assert private not in printed.out + printed.err
    assert printed.err == ""
    assert (
        f"live E2E outcome={'failed' if exit_code else 'passed'} exit_code={exit_code}"
        in printed.out
    )
