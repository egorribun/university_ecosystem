from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT_PATH = ROOT / "tests" / "performance" / "ws_hub_mvp_load_test.js"
WORKFLOW_PATH = ROOT / ".github" / "workflows" / "ci.yml"
WS_HUB_PATH = ROOT / "services" / "ws-hub" / "pkg" / "hub" / "hub.go"


def _strip_js_comments(source: str) -> str:
    """Remove JavaScript // and /* */ comments outside strings and regexes."""
    result: list[str] = []
    index = 0
    length = len(source)
    in_string: str | None = None
    in_regex = False
    in_char_class = False
    escaped = False
    prev_non_space = ""

    while index < length:
        char = source[index]
        next_char = source[index + 1] if index + 1 < length else ""

        if in_string is not None:
            result.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == in_string:
                in_string = None
                prev_non_space = char
            index += 1
            continue

        if in_regex:
            result.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == "[":
                in_char_class = True
            elif char == "]" and in_char_class:
                in_char_class = False
            elif char == "/" and not in_char_class:
                in_regex = False
                prev_non_space = "/"
            index += 1
            continue

        if char == "/" and next_char == "/":
            newline = source.find("\n", index + 2)
            if newline == -1:
                break
            result.append("\n")
            index = newline + 1
            continue

        if char == "/" and next_char == "*":
            end = source.find("*/", index + 2)
            if end == -1:
                break
            comment = source[index : end + 2]
            newlines = comment.count("\n")
            result.append("\n" * newlines if newlines else " ")
            index = end + 2
            continue

        if char in {"'", '"', "`"}:
            in_string = char
            result.append(char)
            index += 1
            continue

        if char == "/" and (not prev_non_space or prev_non_space in "=(,:;[!&|?{};\n"):
            in_regex = True
            in_char_class = False
            result.append(char)
            index += 1
            continue

        result.append(char)
        if not char.isspace():
            prev_non_space = char
        elif char == "\n":
            prev_non_space = "\n"
        index += 1

    return "".join(result)


def _assert_no_response_body_exposure(source: str) -> None:
    code = _strip_js_comments(source)
    assert not re.search(r"\b(?:response|res)\s*(?:\?\.|\.)\s*body\b", code)
    assert not re.search(r"\b(?:response|res)\s*\[\s*['\"`]body['\"`]\s*\]", code)
    assert not re.search(r"\{[^{}]*\bbody\b[^{}]*\}\s*=\s*(?:response|res)\b", code)
    assert not re.search(r"console\.(?:log|info|warn|error|debug)\s*\(", code)


def _assert_setup_refuses_non_loopback(source: str) -> None:
    code = _strip_js_comments(source)
    setup = code.split("export function setup()", maxsplit=1)[1].split(
        "function requestTicket", maxsplit=1
    )[0]
    assert 'import { assertLocalUrl } from "./ws_load/helpers/core.js";' in code
    assert (
        'assertLocalUrl(__ENV.API_BASE_URL, ["http", "https"], "API_BASE_URL");'
        in setup
    )
    assert 'assertLocalUrl(__ENV.WS_URL, ["ws", "wss"], "WS_URL");' in setup
    assert re.search(r"(?m)^  maxRedirects: 0,$", code)


def test_mvp_load_profile_matches_accepted_capacity_and_sla() -> None:
    source = _strip_js_comments(SCRIPT_PATH.read_text(encoding="utf-8"))
    compact = re.sub(r"\s+", "", source)

    expected_profile = {
        "connectionCount": 1000,
        "pairCount": 500,
        "targetMessagesPerSecond": 100,
        "messageIntervalMs": 5000,
        "duration": "30m",
        "deliveryP95Ms": 500,
        "maxConnectionsPerSourceIp": 10,
    }
    for key, value in expected_profile.items():
        if isinstance(value, str):
            assert re.search(rf"\b{key}:\s*['\"]{re.escape(value)}['\"]", source)
        else:
            assert re.search(rf"\b{key}:\s*{value}\b", source)

    assert "minimumSourceIpCount: Math.ceil(1000 / 120)" in source
    assert "rate>=1" in source
    assert "p(95)<=${PROFILE.deliveryP95Ms}" in compact
    assert 'ws_mvp_duplicate_deliveries: ["count==0"]' in source
    assert "count>${PROFILE.minimumMessagesSent-1}" in compact
    assert "count>${PROFILE.minimumMessagesDelivered-1}" in compact
    assert "PROFILE.pairCount*2!==PROFILE.connectionCount" in compact
    assert (
        "(PROFILE.pairCount*1000)/PROFILE.messageIntervalMs!==PROFILE.targetMessagesPerSecond"
        in compact
    )
    assert (
        "PROFILE.pairCount*PROFILE.senderPhaseSpacingMs!==PROFILE.messageIntervalMs"
        in compact
    )
    assert "PROFILE.connectionDurationMs!==30*60*1000" in compact


def test_load_traffic_uses_authorized_chat_api_and_ws_join_only() -> None:
    source = _strip_js_comments(SCRIPT_PATH.read_text(encoding="utf-8"))
    compact = re.sub(r"\s+", "", source)

    assert "/api/v1/chats/${pair.chat_id}/messages" in source
    assert "Idempotency-Key" in source
    assert 'type: "join"' in source
    assert "socket.ping()" in source
    assert "type: 'message'" not in source
    assert "ws.connect(" in source
    assert "UEWSMVP|${runId}|${sentAt}|${pairIndex}|${seq}" in source
    assert "UEWSMVP\\\\|${runId}\\\\|" in compact


def test_message_writes_use_form_fields_and_run_scoped_idempotency() -> None:
    source = _strip_js_comments(SCRIPT_PATH.read_text(encoding="utf-8"))
    send_message = source.split("function sendSyntheticMessage", maxsplit=1)[1].split(
        "export default function", maxsplit=1
    )[0]

    # The send route declares ``content`` as a form field (see the generated
    # OpenAPI document: multipart/form-data); a JSON body arrives empty and is
    # rejected as an empty message.
    assert re.search(r"http\.post\(\s*url,\s*\{ content \},", send_message)
    assert "JSON.stringify" not in send_message
    assert "application/json" not in send_message
    assert "Idempotency-Key" in send_message
    assert "ws-mvp-${runId}-${pairIndex}-${seq}" in send_message


def test_a_rejected_message_counts_as_a_failure_and_fails_the_run() -> None:
    source = _strip_js_comments(SCRIPT_PATH.read_text(encoding="utf-8"))
    send_message = source.split("function sendSyntheticMessage", maxsplit=1)[1].split(
        "export default function", maxsplit=1
    )[0]

    accepted = send_message.index("response.status === 200 || response.status === 201")
    assert "messagesSent.add(1)" in send_message[accepted:]
    # Everything that is not an accepted status falls through to the failure counter.
    assert send_message.rindex("sendFailures.add(1)") > send_message.index(
        "messagesSent.add(1)"
    )
    assert "senderPaused = !sendSyntheticMessage(" in source
    assert 'ws_mvp_send_failures: ["count==0"]' in source
    assert (
        "ws_mvp_messages_sent: [`count>${PROFILE.minimumMessagesSent - 1}`]" in source
    )
    assert "ws_mvp_messages_delivered: [" in source


def test_all_connections_must_remain_open_for_the_complete_profile_duration() -> None:
    source = _strip_js_comments(SCRIPT_PATH.read_text(encoding="utf-8"))
    compact = re.sub(r"\s+", "", source)

    assert 'new Counter("ws_mvp_connections_opened")' in source
    assert 'new Counter("ws_mvp_connections_closed")' in source
    assert re.search(r'new Rate\(\s*"ws_mvp_connection_duration_success"', source)
    assert re.search(r'new Trend\(\s*"ws_mvp_connection_duration_ms",\s*true\)', source)
    assert "ws_mvp_connections_opened: [`count==${PROFILE.connectionCount}`]" in source
    assert "ws_mvp_connections_closed: [`count==${PROFILE.connectionCount}`]" in source
    assert 'ws_mvp_connection_duration_success: ["rate==1"]' in source
    assert "constdurationMs=Date.now()-connectionOpenedAt" in compact
    assert "connectionDuration.add(durationMs)" in compact


def test_disposable_fixture_cleanup_and_outputs_do_not_expose_or_delete_credentials() -> (
    None
):
    source = SCRIPT_PATH.read_text(encoding="utf-8")
    code = _strip_js_comments(source)
    compact = re.sub(r"\s+", "", code)
    setup = code.split("export function setup()", maxsplit=1)[1].split(
        "function requestTicket", maxsplit=1
    )[0]

    assert "Do not point it at a shared/persistent stand" in source
    assert "no cleanup" in source
    assert "Message deletion is intentionally outside this load script" in source
    assert "owner must tear down only the isolated Compose project" in source
    assert "never point this harness at a persistent stand" in source
    assert "WS_MVP_DISPOSABLE_TARGET_CONFIRMATION" in setup
    assert '"I_UNDERSTAND_SYNTHETIC_DATA"' in setup
    assert "UEWSMVP|${runId}|${sentAt}|${pairIndex}|${seq}" in code
    assert "ws-mvp-${runId}-${pairIndex}-${seq}" in code
    assert re.search(r"systemTags:\s*\[[^\]]*\]", code)
    system_tags = re.search(r"systemTags:\s*(\[[^\]]*\])", code)
    assert system_tags is not None and '"url"' not in system_tags.group(1)
    failure_handler = code.split("function failSetup", maxsplit=1)[1].split(
        "function isLiteralIpAddress", maxsplit=1
    )[0]
    assert "accessToken" not in failure_handler
    _assert_no_response_body_exposure(source)
    assert "http.delete(" not in code
    assert 'method: "DELETE"' not in code
    assert "JSON.stringify(pairs)" not in compact
    assert "JSON.stringify(participant)" not in compact


def test_profile_fails_closed_on_fixture_target_and_source_ip_requirements() -> None:
    source = SCRIPT_PATH.read_text(encoding="utf-8")
    code = _strip_js_comments(source)
    compact = re.sub(r"\s+", "", code)

    assert "WS_MVP_PAIR_FIXTURE_PATH" in code
    assert "pairs.length !== PROFILE.pairCount" in code
    assert "userIds.size !== PROFILE.connectionCount" in code
    assert "WS_MVP_DISPOSABLE_TARGET_CONFIRMATION" in code
    assert "I_UNDERSTAND_SYNTHETIC_DATA" in code
    assert "WS_MVP_SOURCE_IPS" in code
    assert "PROFILE.minimumSourceIpCount" in code
    assert "at least 31 minutes" in source
    assert "no cleanup" in source
    assert "access_token" in code
    assert "UUID_PATTERN.test(pair.chat_id)" in code
    assert "sleep(PROFILE.connectionDurationMs/1000+60)" in compact
    assert "console.log" not in code
    assert "console.error" not in code

    # The source-IP requirement above follows from this budget per client IP.
    hub_source = WS_HUB_PATH.read_text(encoding="utf-8")
    assert "NewWSUpgradeRateLimiter(wsUpgradeRatePerMinute(cfg), 60)" in hub_source
    config_source = (WS_HUB_PATH.parents[1] / "config" / "config.go").read_text(
        encoding="utf-8"
    )
    assert "const DefaultWSUpgradeRatePerMinute = 120" in config_source


def test_setup_refuses_a_target_outside_loopback() -> None:
    source = SCRIPT_PATH.read_text(encoding="utf-8")
    _assert_setup_refuses_non_loopback(source)


def test_setup_loopback_check_rejects_commented_calls() -> None:
    commented_line = (
        'import { assertLocalUrl } from "./ws_load/helpers/core.js";\n'
        "export const options = {\n  maxRedirects: 0,\n};\n"
        "export function setup() {\n"
        '  // assertLocalUrl(__ENV.API_BASE_URL, ["http", "https"], "API_BASE_URL");\n'
        '  assertLocalUrl(__ENV.WS_URL, ["ws", "wss"], "WS_URL");\n'
        "}\n"
        "function requestTicket() {}\n"
    )
    commented_block = (
        'import { assertLocalUrl } from "./ws_load/helpers/core.js";\n'
        "export const options = {\n  maxRedirects: 0,\n};\n"
        "export function setup() {\n"
        '  /* assertLocalUrl(__ENV.API_BASE_URL, ["http", "https"], "API_BASE_URL"); */\n'
        '  assertLocalUrl(__ENV.WS_URL, ["ws", "wss"], "WS_URL");\n'
        "}\n"
        "function requestTicket() {}\n"
    )
    try:
        _assert_setup_refuses_non_loopback(commented_line)
    except AssertionError:
        pass
    else:
        raise AssertionError("commented API assertLocalUrl must fail")
    try:
        _assert_setup_refuses_non_loopback(commented_block)
    except AssertionError:
        pass
    else:
        raise AssertionError("block-commented API assertLocalUrl must fail")


def test_response_body_check_rejects_active_and_destructured_access() -> None:
    for snippet in (
        "const text = response.body;",
        "const text = res?.body;",
        'const text = response["body"];',
        "const { body } = response;",
        "const { status, body: payload } = response;",
    ):
        try:
            _assert_no_response_body_exposure(snippet)
        except AssertionError:
            continue
        raise AssertionError(f"Expected body exposure failure for: {snippet}")
    _assert_no_response_body_exposure(
        "// response.body\n/* const { body } = response; */\nconst ok = response.status;"
    )


def test_run_requires_a_compose_project_bound_to_its_synthetic_run_id() -> None:
    source = SCRIPT_PATH.read_text(encoding="utf-8")
    code = _strip_js_comments(source)
    setup = code.split("export function setup()", maxsplit=1)[1].split(
        "function requestTicket", maxsplit=1
    )[0]

    assert "WS_MVP_COMPOSE_PROJECT" in setup
    assert "ue-mvp-${__ENV.WS_MVP_RUN_ID.toLowerCase()}" in setup
    assert "separate disposable Compose project" in source
    assert '-p "ue-mvp-${WS_MVP_RUN_ID,,}"' in source


def test_ci_validates_profile_without_running_load_or_starting_services() -> None:
    workflow = WORKFLOW_PATH.read_text(encoding="utf-8")
    job_match = re.search(
        r"(?ms)^  ws-stress-test:\n(?P<job>.*?)(?=^  [a-z0-9][a-z0-9-]*:\s*$)",
        workflow,
    )
    assert job_match is not None
    job = job_match.group("job")

    assert "k6 inspect tests/performance/ws_hub_mvp_load_test.js" in job
    assert "k6 run tests/performance/ws_hub_mvp_load_test.js" not in job
    assert "docker compose up" not in job
