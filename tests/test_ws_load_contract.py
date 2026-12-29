"""Source contracts for the ws-hub load scripts, overlay and protocol document.

k6 and a stand are not available to unit tests, so these checks read the files
and pin what the safety rules and the documented limits depend on.
"""

from __future__ import annotations

import ipaddress
import json
import re
from pathlib import Path

import pytest
import yaml

from scripts.loadtest import cli, profiles, seed
from tests.ws_load_support import resolved_plan

ROOT = Path(__file__).resolve().parents[1]
LOAD_DIR = ROOT / "tests" / "performance" / "ws_load"
SCRIPT = (LOAD_DIR / "ws_load.js").read_text(encoding="utf-8")
CORE = (LOAD_DIR / "helpers" / "core.js").read_text(encoding="utf-8")
RUNNER = (ROOT / "scripts" / "loadtest" / "run_scenario.sh").read_text(encoding="utf-8")
OVERLAY = (LOAD_DIR / "compose.metrics.yml").read_text(encoding="utf-8")
DOC = (ROOT / "docs" / "testing" / "performance-lab-protocol.md").read_text(
    encoding="utf-8"
)
DATA = profiles.load_profiles()
LIMITS = DATA["stack_limits"]


def _declared_k6_metrics() -> set[str]:
    names: set[str] = set()
    for block in re.findall(
        r"for \(const name of \[(.*?)\]\)", SCRIPT, flags=re.DOTALL
    ):
        names.update(f"ws_load_{name}" for name in re.findall(r'"([a-z0-9_]+)"', block))
    return names


def test_every_k6_metric_named_in_profiles_is_declared_by_the_script() -> None:
    declared = _declared_k6_metrics()
    assert len(declared) > 25
    named: set[str] = set()
    for scenario in DATA["scenarios"].values():
        named.update(scenario["measurements"])
        named.update(rule["metric"] for rule in scenario["rules"])
    named.update(rule["metric"] for rule in DATA["common_rules"])
    named.update(spec["id"] for spec in DATA["comparison"]["metrics"])
    k6_named = {name for name in named if name.startswith("ws_load_")}
    assert k6_named - declared == set()


def test_trends_end_in_ms_and_counters_do_not() -> None:
    # report._is_counter reads an unused ws_load_ metric as a counter unless it ends in _ms.
    blocks = re.findall(
        r"for \(const name of \[(.*?)\]\) \{\s*(counters|trends)\[name\] = new (Counter|Trend)\(",
        SCRIPT,
        flags=re.DOTALL,
    )
    assert {store for _, store, _ in blocks} == {"counters", "trends"}
    for body, store, kind in blocks:
        assert kind == ("Counter" if store == "counters" else "Trend")
        names = re.findall(r'"([a-z0-9_]+)"', body)
        assert names
        for name in names:
            assert name.endswith("_ms") == (kind == "Trend"), name
    assert "new Counter(" not in CORE and "new Trend(" not in CORE


def test_every_declared_metric_is_actually_used() -> None:
    used = set(re.findall(r"(?:counters|trends)\.([a-z0-9_]+)", SCRIPT))
    declared = {name.removeprefix("ws_load_") for name in _declared_k6_metrics()}
    assert declared - used == set()


def _key_paths(node: object, prefix: str = "") -> set[str]:
    paths: set[str] = set()
    if isinstance(node, dict):
        for key, value in node.items():
            paths.add(f"{prefix}{key}")
            paths |= _key_paths(value, f"{prefix}{key}.")
    return paths


def test_resolved_plans_carry_every_key_the_scripts_read() -> None:
    available: set[str] = set()
    for scenario in DATA["scenarios"]:
        available |= _key_paths(resolved_plan(scenario, "smoke"))
    read = set(re.findall(r"\bconfig\.([a-z0-9_]+(?:\.[a-z0-9_]+)*)", SCRIPT + CORE))
    assert len(read) > 15
    assert read - available == set()


def test_core_module_is_pure() -> None:
    assert "k6" not in re.findall(r'from "([^"]+)"', CORE)
    assert "console." not in CORE
    assert "Math.random()" not in CORE, (
        "randomness is injected so the helpers stay testable"
    )


def test_script_never_prints_secrets_or_deletes_data() -> None:
    logs = re.findall(r"console\.\w+\(([^)]*)\)", SCRIPT)
    assert logs == ['"WS_LOAD_STARTED"']
    assert "http.del(" not in SCRIPT and 'method: "DELETE"' not in SCRIPT
    assert "response.body" not in SCRIPT and "res.body" not in SCRIPT
    assert (
        "JSON.stringify(rooms" not in SCRIPT and "JSON.stringify(member" not in SCRIPT
    )
    assert '"url"' not in re.search(r"systemTags: \[[^\]]*\]", CORE).group(0)


def test_script_requires_a_disposable_target_before_any_traffic() -> None:
    setup = SCRIPT.split("export function setup()", maxsplit=1)[1].split(
        "function apiUrl", maxsplit=1
    )[0]
    assert "I_UNDERSTAND_SYNTHETIC_DATA" in setup
    assert "WS_LOAD_COMPOSE_PROJECT" in setup and "ue-wsload-" in setup
    assert "fixture users and tokens must be unique" in setup


def test_messages_are_sent_as_form_fields_not_json() -> None:
    send = SCRIPT.split("function sendMessage", maxsplit=1)[1].split(
        "function callLogout", maxsplit=1
    )[0]
    assert "{ content }" in send
    assert "JSON.stringify" not in send and "application/json" not in send
    assert "Idempotency-Key" in send
    assert "/api/v1/chats/${ctx.room.chat_id}/messages" in send


def test_clients_speak_the_documented_wire_protocol_only() -> None:
    assert '"join"' in CORE and "heartbeat_ping" in CORE and "admission_nonce" in CORE
    assert re.search(r'type: "message"|type:"message"', SCRIPT + CORE) is None
    assert (
        "/ws/ticket" in SCRIPT
        and "/ws?ticket=" in SCRIPT
        and "/api/v1/auth/logout" in SCRIPT
    )


def test_requests_carry_a_private_cookie_jar_so_bearer_calls_skip_csrf() -> None:
    assert "new http.CookieJar()" in SCRIPT
    assert re.search(r"jar:\s*ctx\.jar", SCRIPT)


def test_seeder_and_script_send_the_same_user_agent() -> None:
    # A session is bound to its login User-Agent; a different one revokes it.
    assert f'const CLIENT_USER_AGENT = "{seed.CLIENT_USER_AGENT}";' in SCRIPT
    assert '"User-Agent": CLIENT_USER_AGENT' in SCRIPT


def test_runner_checks_the_stack_settings_before_it_seeds_or_writes_anything() -> None:
    check = RUNNER.index('"${PY[@]}" stack ')
    assert check < RUNNER.index('if [ "$DRY_RUN" -eq 1 ]')
    assert check < RUNNER.index('mkdir -p "$RUN_DIR"')
    assert check < RUNNER.index('"${PY[@]}" seed ')


def test_every_accepted_stack_setting_is_documented() -> None:
    profile_text = (LOAD_DIR / "profiles.json").read_text(encoding="utf-8")
    for key in cli.STACK_KEYS:
        assert key in DOC and key in profile_text, key


def _strip_shell_comments(script: str) -> str:
    lines: list[str] = []
    for line in script.splitlines():
        if line.lstrip().startswith("#"):
            continue
        lines.append(re.sub(r"\s+#.*$", "", line))
    return "\n".join(lines)


def _assert_compose_ports_bind_loopback(compose_text: str) -> None:
    data = yaml.safe_load(compose_text)
    assert isinstance(data, dict)
    services = data.get("services")
    assert isinstance(services, dict)
    checked = 0
    for service_name, service in services.items():
        assert isinstance(service, dict), service_name
        ports = service.get("ports", [])
        assert isinstance(ports, list), service_name
        for entry in ports:
            checked += 1
            if isinstance(entry, str):
                normalized = re.sub(r"\$\{[^}]*\}", "0", entry)
                parts = normalized.split(":")
                assert len(parts) == 3 and parts[0] == "127.0.0.1" and all(parts), (
                    f"{service_name} port must bind 127.0.0.1: {entry!r}"
                )
            elif isinstance(entry, dict):
                assert entry.get("host_ip") == "127.0.0.1", (
                    f"{service_name} port must bind 127.0.0.1: {entry!r}"
                )
            else:
                raise AssertionError(
                    f"{service_name} port must be string or mapping: {entry!r}"
                )
    assert checked > 0, "expected at least one published port"


def test_runner_stops_what_it_starts_and_removes_the_fixture() -> None:
    runner_code = _strip_shell_comments(RUNNER)
    assert re.search(r"trap cleanup EXIT", runner_code)
    assert 'rm -rf "$PRIVATE_DIR"' in runner_code
    assert "--include-system-env-vars=false" in runner_code
    assert re.search(r"stop_pid \"\$K6_PID\"", runner_code) and re.search(
        r"stop_pid \"\$PROBE_PID\"", runner_code
    )
    assert "mktemp -d" in runner_code and "chmod 700" in runner_code
    assert "WS_LOAD_DISPOSABLE_TARGET_CONFIRMATION" in runner_code


def test_runner_touches_only_its_own_project() -> None:
    runner_code = _strip_shell_comments(RUNNER)
    assert r"^ue-wsload-[a-z0-9_-]{1,32}$" in runner_code
    assert 'docker compose -p "$PROJECT" down --volumes --remove-orphans' in runner_code
    assert "com.docker.compose.project=$PROJECT" in runner_code
    for forbidden in (
        "docker system prune",
        "docker volume rm",
        "docker rm -f $(",
        "kill -9 -1",
        "pkill",
        "killall",
    ):
        assert forbidden not in runner_code
    raw_full_compose = "docker compose -f " + "docker-compose.full.yml"
    assert raw_full_compose not in runner_code


def test_runner_never_starts_helper_processes_it_cannot_stop() -> None:
    assert ") &" not in RUNNER, "background subshells leave orphaned sleep processes"
    assert len(re.findall(r"\s&$", RUNNER, flags=re.MULTILINE)) == 2, (
        "only k6 and the sampler"
    )


def test_overlay_keeps_hub_defaults_and_binds_loopback_only() -> None:
    assert f"WS_LOAD_SEND_BUFFER_SIZE:-{LIMITS['send_buffer_size']}" in OVERLAY
    assert (
        f"WS_LOAD_UPGRADE_RATE_PER_MINUTE:-{LIMITS['ws_upgrade_rate_per_minute_per_ip']}"
        in OVERLAY
    )
    _assert_compose_ports_bind_loopback(OVERLAY)
    listener = re.search(r'WS_HUB_METRICS_ADDR: "([^"]+):9108"', OVERLAY)
    assert listener and ipaddress.ip_address(listener.group(1)).is_unspecified, (
        "the container listener must bind its interface; the host port stays on loopback"
    )


def test_compose_port_check_rejects_unquoted_wildcard_binding() -> None:
    unsafe = "services:\n  ws-hub:\n    ports:\n      - 0.0.0.0:9108:9108\n"
    with pytest.raises(AssertionError, match=r"127\.0\.0\.1"):
        _assert_compose_ports_bind_loopback(unsafe)


def test_stack_limits_match_the_sources_they_cite() -> None:
    config_go = (
        ROOT / "services" / "ws-hub" / "pkg" / "config" / "config.go"
    ).read_text(encoding="utf-8")
    assert (
        f"const DefaultWSUpgradeRatePerMinute = {LIMITS['ws_upgrade_rate_per_minute_per_ip']}"
        in config_go
    )
    assert (
        f'getEnvInt("WS_SEND_BUFFER_SIZE", {LIMITS["send_buffer_size"]})' in config_go
    )
    app_settings = (ROOT / "app" / "core" / "config" / "app_gen.py").read_text(
        encoding="utf-8"
    )
    assert f"ws_ticket_ttl_seconds: int = {LIMITS['ticket_ttl_seconds']}\n" in (
        app_settings
    )
    constants = (ROOT / "app" / "core" / "chat_constants.py").read_text(
        encoding="utf-8"
    )
    assert f"CHAT_MAX_MESSAGE_LENGTH = {LIMITS['message_bytes_max']:_}" in constants
    configuration = (ROOT / "CONFIGURATION.md").read_text(encoding="utf-8")
    row = re.search(
        r"\| `RATE_LIMIT_CHAT_WRITE` \|.*\| `(\d+)/minute` \|", configuration
    )
    assert row and int(row.group(1)) == LIMITS["chat_write_rate_per_minute_per_user"]
    hook = (ROOT / "frontend" / "src" / "hooks" / "useChatWebSocket.ts").read_text(
        encoding="utf-8"
    )
    behaviour = DATA["client_behaviour"]
    assert f"RECONNECT_BASE_DELAY_MS = {behaviour['reconnect_base_delay_ms']}" in hook
    assert f"RECONNECT_MAX_DELAY_MS = {behaviour['reconnect_max_delay_ms']}" in hook
    interval = LIMITS["heartbeat_interval_seconds"] * 1000
    assert f"CLIENT_HEARTBEAT_INTERVAL_MS = {interval:_}" in hook


def test_plan_targets_are_the_documented_ones() -> None:
    plan = (ROOT / "docs" / "superpowers" / "plans" / "MVP_MASTER_PLAN.md").read_text(
        encoding="utf-8"
    )
    assert (
        "1000 соединений, 500 пар, 100 сообщений/с в течение 30 минут, p95 ≤ 500 ms"
        in plan
    )
    assert "INP ≤200 ms при CPU4×/Slow4G" in plan


def test_protocol_document_covers_every_scenario_and_is_linked() -> None:
    for scenario in DATA["scenarios"]:
        assert f"`{scenario}`" in DOC
    for heading in (
        "## 1. Targets and where they come from",
        "## 5. Procedure",
        "## 6. Comparing two commits",
        "## 7. Clean stop",
        "## 8. What is recorded and where",
    ):
        assert heading in DOC
    assert "proposal" in DOC.lower()
    readme = (ROOT / "docs" / "README.md").read_text(encoding="utf-8")
    assert "(testing/performance-lab-protocol.md)" in readme


def test_comparison_settings_reuse_the_existing_threshold() -> None:
    from scripts.quality.compare_paired_benchmarks import THRESHOLD_RATIO

    assert DATA["comparison"]["threshold_ratio"] == THRESHOLD_RATIO
    assert json.dumps(
        DATA["comparison"]["noise_cv_limit"], sort_keys=True
    ) == json.dumps({"goroutines": 0.1, "latency": 0.2, "memory": 0.05})
    for number in ("20 percent", "5 percent", "10 percent", "1.10"):
        assert number in DOC


def test_protocol_scopes_reconnect_attempt_cap_to_load_script() -> None:
    normalized = " ".join(DOC.split())
    assert "(1 s base, 30 s cap, 10 attempts)" not in normalized
    assert "(1 s base, 30 s cap)" in normalized
    assert "10-attempt cap" in normalized
    assert "belongs only to the load script" in normalized
