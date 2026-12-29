"""Behaviour checks for live-stand Temporal profile and proxy refresh flags."""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from scripts import live_stand


def test_compose_control_environment_forces_temporal_profile() -> None:
    env = live_stand.compose_control_environment(
        "ue-live-0123456789abcdef",
        base_environment={"COMPOSE_PROFILES": "other"},
    )

    assert env["COMPOSE_PROFILES"] == "temporal"


def test_temporal_launcher_arguments_and_proxy_refresh_match_stack_profile(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    assert live_stand._temporal_launcher_arguments(live_stand.LIVE_STACK_CORE) == ()
    assert live_stand._temporal_launcher_arguments(live_stand.LIVE_STACK_FULL) == (
        "-Temporal",
    )

    recorded: dict[str, list[str]] = {}

    def _fake_run(
        command: list[str], **_kwargs: object
    ) -> subprocess.CompletedProcess[str]:
        stack_index = command.index("-LiveAcceptanceStack") + 1
        recorded[command[stack_index]] = list(command)
        return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

    monkeypatch.setattr(live_stand, "IN_PLACE_MODE", False)
    monkeypatch.setattr(live_stand, "docker_daemon_fingerprint", lambda **_kw: "a" * 64)
    monkeypatch.setattr(
        live_stand,
        "choose_published_ports",
        lambda **_kw: {
            name: 20000 + index
            for index, (name, _service, _container_port) in enumerate(
                live_stand.LIVE_PORT_SPECS
            )
        },
    )
    monkeypatch.setattr(live_stand.shutil, "which", lambda _name: "pwsh")
    monkeypatch.setattr(live_stand.subprocess, "run", _fake_run)

    proxy_settings = {
        name: ("10.0.0.1/32",) for name in live_stand.LIVE_TRUSTED_PROXY_SETTINGS
    }
    for stack in (live_stand.LIVE_STACK_FULL, live_stand.LIVE_STACK_CORE):
        case_root = tmp_path / stack
        repository = case_root / "repository"
        (repository / ".git").mkdir(parents=True)
        worktree = case_root / live_stand.WORKTREE_NAME
        worktree.mkdir()
        (worktree / live_stand.OVERLAY).write_text("services: {}\n", encoding="utf-8")
        monkeypatch.setattr(live_stand, "REPO_ROOT", repository)
        monkeypatch.setattr(live_stand, "WORKTREE", worktree)

        owner = live_stand.create_stand_owner(worktree, stack=stack)
        live_stand._run_live_trusted_proxy_refresh(owner, {}, proxy_settings, "edge")

    assert "-Temporal" in recorded[live_stand.LIVE_STACK_FULL]
    assert "-Temporal" not in recorded[live_stand.LIVE_STACK_CORE]
