"""Scenario resolution for the ws-hub load tooling; runs without a stand."""

from __future__ import annotations

import copy
import json
import re
from pathlib import Path
from typing import Any

import pytest

from scripts.loadtest import cli, profiles
from tests.ws_load_support import resolved_plan

ROOT = Path(__file__).resolve().parents[1]
SLOT_CASES = ROOT / "tests" / "performance" / "ws_load" / "helpers" / "slot_cases.json"


def _data() -> dict[str, Any]:
    return copy.deepcopy(profiles.load_profiles())


def _all_pairs() -> list[tuple[str, str]]:
    data = profiles.load_profiles()
    return [
        (scenario, profile)
        for scenario in profiles.scenario_ids(data)
        for profile in profiles.profile_ids(data, scenario)
    ]


def test_five_scenarios_each_with_a_smoke_profile() -> None:
    data = profiles.load_profiles()
    assert profiles.scenario_ids(data) == [
        "connect_storm",
        "steady_fanout",
        "slow_consumers",
        "reconnect_after_restart",
        "revocation_under_load",
    ]
    for scenario in profiles.scenario_ids(data):
        assert "smoke" in profiles.profile_ids(data, scenario)


@pytest.mark.parametrize(("scenario", "profile"), _all_pairs())
def test_every_profile_resolves_within_the_documented_limits(
    scenario: str, profile: str
) -> None:
    resolved = resolved_plan(scenario, profile)
    limits = profiles.load_profiles()["stack_limits"]
    topology = resolved["topology"]
    assert topology["connections"] == topology["rooms"] * topology["members_per_room"]
    assert topology["healthy_receivers_per_room"] >= 1
    assert topology["members_per_room"] <= limits["group_members_max"]
    per_sender_per_minute = 60_000 / resolved["traffic"]["message_interval_ms"]
    assert per_sender_per_minute <= limits["chat_write_rate_per_minute_per_user"] * 0.8
    timeline = resolved["timeline_ms"]
    ordered = [
        "connect_spread_ms",
        "send_start_ms",
        "warmup_end_ms",
        "send_end_ms",
        "end_ms",
    ]
    assert [timeline[name] for name in ordered] == sorted(
        timeline[name] for name in ordered
    )
    assert resolved["rules"], "every scenario must carry report rules"


def test_smoke_profiles_fit_a_developer_machine() -> None:
    for scenario, profile in _all_pairs():
        if profile != "smoke":
            continue
        resolved = resolved_plan(scenario, profile)
        assert resolved["topology"]["connections"] <= 25
        assert resolved["source_ips"] == 1
        assert profiles.total_duration_s(resolved) <= 360


def test_full_steady_profile_is_the_v11_plan_profile() -> None:
    resolved = resolved_plan("steady_fanout", "full")
    assert resolved["topology"]["connections"] == 1000
    assert resolved["topology"]["rooms"] == 500
    assert resolved["traffic"]["messages_per_second"] == 100
    assert resolved["timeline_ms"]["send_end_ms"] - resolved["timeline_ms"][
        "warmup_end_ms"
    ] == (30 * 60 * 1000)
    p95 = [
        r
        for r in resolved["rules"]
        if r["metric"] == "ws_load_delivery_ms" and r["stat"] == "p(95)"
    ]
    assert [(r["value"], r["source"]) for r in p95] == [(500, "plan")]


def test_restart_and_revocation_timelines_sit_inside_the_send_window() -> None:
    restart = resolved_plan("reconnect_after_restart")["timeline_ms"]
    assert (
        restart["send_start_ms"]
        < restart["restart_at_ms"]
        <= restart["send_end_ms"] - 20_000
    )
    revoke = resolved_plan("revocation_under_load")["timeline_ms"]
    assert (
        revoke["warmup_end_ms"]
        <= revoke["revoke_at_ms"]
        <= revoke["send_end_ms"] - 20_000
    )


def test_slot_mapping_agrees_with_the_javascript_golden_table() -> None:
    golden = json.loads(SLOT_CASES.read_text(encoding="utf-8"))
    topology = golden["topology"]
    members = topology["receivers_per_room"] + 1
    for case in golden["cases"]:
        if case["room"] is None:
            continue
        index = case["vu"] - 1
        assert (index // members, index % members) == (case["room"], case["member"])
        assert profiles.cohort_of_member(topology, case["member"]) == case["cohort"]


def test_cohorts_follow_sender_healthy_slow_revoked() -> None:
    topology = {"healthy_receivers_per_room": 2, "slow_per_room": 1}
    cohorts = [profiles.cohort_of_member(topology, member) for member in range(5)]
    assert cohorts == ["sender", "healthy", "healthy", "slow", "revoked"]


def test_exclude_common_drops_only_the_named_rule() -> None:
    reconnect = resolved_plan("reconnect_after_restart")
    steady = resolved_plan("steady_fanout")
    assert "ws_load_duplicate_deliveries" not in {
        r["metric"] for r in reconnect["rules"]
    }
    assert "ws_load_duplicate_deliveries" in {r["metric"] for r in steady["rules"]}
    assert "probe.connections_after_stop" in {r["metric"] for r in reconnect["rules"]}


def test_every_non_proposal_rule_cites_its_source() -> None:
    for scenario, profile in _all_pairs():
        for rule in resolved_plan(scenario, profile)["rules"]:
            if rule["source"] != "proposal":
                assert rule.get("ref"), (scenario, rule["metric"])


@pytest.mark.parametrize("run_id", ["", "has space", "x" * 33, "a|b", "../x"])
def test_run_id_must_be_a_short_safe_label(run_id: str) -> None:
    with pytest.raises(profiles.ProfileError, match="run_id"):
        resolved_plan("steady_fanout", run_id=run_id)


def test_unknown_scenario_and_profile_are_rejected() -> None:
    with pytest.raises(profiles.ProfileError, match="unknown scenario"):
        resolved_plan("nope")
    with pytest.raises(profiles.ProfileError, match="no profile"):
        resolved_plan("steady_fanout", "gigantic")


def _mutate(path: tuple[str, ...], value: Any) -> dict[str, Any]:
    data = _data()
    node = data
    for key in path[:-1]:
        node = node[key]
    node[path[-1]] = value
    return data


@pytest.mark.parametrize(
    ("path", "value", "message"),
    [
        (
            ("scenarios", "steady_fanout", "profiles", "smoke", "message_interval_ms"),
            500,
            "sends per minute",
        ),
        (
            ("scenarios", "steady_fanout", "profiles", "smoke", "receivers_per_room"),
            100,
            "group limit",
        ),
        (
            ("scenarios", "steady_fanout", "profiles", "full", "source_ips"),
            1,
            "source IPs",
        ),
        (
            ("scenarios", "steady_fanout", "profiles", "smoke", "message_bytes"),
            10,
            "message_bytes",
        ),
        (
            ("scenarios", "steady_fanout", "profiles", "smoke", "message_bytes"),
            40_000,
            "message limit",
        ),
        (
            ("scenarios", "slow_consumers", "profiles", "smoke", "slow_per_room"),
            4,
            "no healthy receiver",
        ),
        (
            (
                "scenarios",
                "reconnect_after_restart",
                "profiles",
                "smoke",
                "restart_at_s",
            ),
            400,
            "restart_at_s",
        ),
        (
            ("scenarios", "revocation_under_load", "profiles", "smoke", "revoke_at_s"),
            5,
            "revoke_at_s",
        ),
        (("scenarios", "steady_fanout", "profiles", "smoke", "rooms"), 0, "rooms"),
    ],
)
def test_profiles_that_break_a_documented_limit_are_rejected(
    path: tuple[str, ...], value: Any, message: str
) -> None:
    data = _mutate(path, value)
    scenario, profile = path[1], path[3]
    with pytest.raises(profiles.ProfileError, match=message):
        profiles.resolve(data, scenario, profile, "unit1")


def test_simultaneous_reconnect_is_checked_against_the_upgrade_burst() -> None:
    data = _data()
    smoke = data["scenarios"]["reconnect_after_restart"]["profiles"]["smoke"]
    smoke.update(rooms=30, receivers_per_room=4, connect_spread_s=300)
    with pytest.raises(profiles.ProfileError, match="simultaneous reconnect"):
        profiles.resolve(data, "reconnect_after_restart", "smoke", "unit1")


def test_missing_and_unknown_fields_are_rejected() -> None:
    data = _data()
    del data["scenarios"]["steady_fanout"]["profiles"]["smoke"]["send_s"]
    with pytest.raises(profiles.ProfileError, match="missing send_s"):
        profiles.resolve(data, "steady_fanout", "smoke", "unit1")
    data = _data()
    data["scenarios"]["steady_fanout"]["profiles"]["smoke"]["surprise"] = 1
    with pytest.raises(profiles.ProfileError, match="unknown fields"):
        profiles.resolve(data, "steady_fanout", "smoke", "unit1")


def test_structural_validation_rejects_bad_documents() -> None:
    data = _data()
    data["scenarios"]["steady_fanout"]["rules"][0]["op"] = "!="
    with pytest.raises(profiles.ProfileError, match="operator"):
        profiles.validate_profiles(data)
    data = _data()
    data["scenarios"]["steady_fanout"]["rules"][0]["source"] = "folklore"
    with pytest.raises(profiles.ProfileError, match="source"):
        profiles.validate_profiles(data)
    data = _data()
    del data["scenarios"]["steady_fanout"]["rules"][0]["ref"]
    with pytest.raises(profiles.ProfileError, match="must cite a ref"):
        profiles.validate_profiles(data)
    data = _data()
    del data["scenarios"]["connect_storm"]["profiles"]["smoke"]
    with pytest.raises(profiles.ProfileError, match="smoke profile"):
        profiles.validate_profiles(data)
    data = _data()
    data["scenarios"]["reconnect_after_restart"]["exclude_common"] = ["nothing"]
    with pytest.raises(profiles.ProfileError, match="unknown rule"):
        profiles.validate_profiles(data)
    with pytest.raises(profiles.ProfileError, match="schema_version"):
        profiles.validate_profiles({"schema_version": 2})


def test_load_profiles_rejects_duplicate_keys_and_non_finite_numbers(
    tmp_path: Path,
) -> None:
    duplicate = tmp_path / "duplicate.json"
    duplicate.write_text('{"schema_version": 1, "schema_version": 1}', encoding="utf-8")
    with pytest.raises(profiles.ProfileError, match="duplicate JSON key"):
        profiles.load_profiles(duplicate)
    nan = tmp_path / "nan.json"
    nan.write_text('{"schema_version": NaN}', encoding="utf-8")
    with pytest.raises(profiles.ProfileError, match="non-finite"):
        profiles.load_profiles(nan)
    with pytest.raises(profiles.ProfileError, match="cannot read"):
        profiles.load_profiles(tmp_path / "missing.json")


def test_shell_plan_prints_only_integers(capsys: pytest.CaptureFixture[str]) -> None:
    exit_code = cli.main(
        [
            "plan",
            "--scenario",
            "reconnect_after_restart",
            "--run-id",
            "unit1",
            "--shell",
        ]
    )
    lines = capsys.readouterr().out.splitlines()
    assert exit_code == 0
    values = dict(line.split("=") for line in lines)
    assert all(re.fullmatch(r"PLAN_[A-Z0-9_]+", key) for key in values)
    assert all(re.fullmatch(r"\d+", value) for value in values.values())
    assert int(values["PLAN_RESTART_AT_MS"]) == 65_000
    assert int(values["PLAN_VUS"]) == 20


def test_plan_writes_the_resolved_file(tmp_path: Path) -> None:
    target = tmp_path / "plan.json"
    assert (
        cli.main(
            [
                "plan",
                "--scenario",
                "steady_fanout",
                "--run-id",
                "unit1",
                "--out",
                str(target),
            ]
        )
        == 0
    )
    assert json.loads(target.read_text(encoding="utf-8"))["run_id"] == "unit1"
    assert (
        cli.main(["plan", "--scenario", "nope", "--run-id", "unit1"])
        == cli.EXIT_INVALID
    )


def test_list_shows_every_pair(capsys: pytest.CaptureFixture[str]) -> None:
    assert cli.main(["list"]) == 0
    assert len(json.loads(capsys.readouterr().out)) == len(_all_pairs())


def test_the_smallest_message_holds_the_longest_marker() -> None:
    core = (SLOT_CASES.parent / "core.js").read_text(encoding="utf-8")
    assert "`${MARKER_PREFIX}|${runId}|${room}|${seq}|${sentAtMs}|`" in core
    longest = f"UEWSLOAD|{'r' * 32}|{'9' * 5}|{'9' * 9}|{'9' * 13}|"
    assert len(longest) <= profiles.MIN_MESSAGE_BYTES
