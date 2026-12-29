"""Closed, redacted reasons for a refused client-IP probe attempt.

The decoder names only fixed labels, the exit status and a matched probe error
literal. Stdout and stderr content never leave it.
"""

from __future__ import annotations

import ast
import json
from pathlib import Path
from typing import Any

import pytest

from scripts.owned_client_ip_acceptance import (
    _PROBE_ERRORS,
    PROBE_FAILURE_DETAILS,
    PROBE_FAILURE_STEPS,
    ProbeFailure,
    ProbeObservations,
    diagnose_observations,
)
from scripts.owned_nats_process import (
    LocalCleanup,
    PrivateProcessResult,
    ProcessOutcome,
)
from tests.test_owned_client_ip_acceptance_v2 import _RUN, _SOURCE, _frame

_PROBE_SOURCE = Path(__file__).resolve().parents[1] / "scripts/owned_client_ip_probe.py"


def _result(
    stdout: bytes = b"",
    stderr: bytes = b"",
    *,
    outcome: Any = ProcessOutcome.EXITED,
    returncode: Any = 0,
    cleanup: LocalCleanup = LocalCleanup.CONFIRMED,
) -> PrivateProcessResult:
    return PrivateProcessResult(outcome, returncode, stdout, stderr, cleanup)


def _wire(frame: dict[str, object]) -> bytes:
    return (json.dumps(frame, separators=(",", ":")) + "\n").encode()


def _diagnose(
    result: Any, *, source: str = _SOURCE, run: str = _RUN, now_ms: int = 1000
) -> ProbeObservations | ProbeFailure:
    return diagnose_observations(
        result,
        expected_source_sha=source,
        expected_run_id=run,
        now_ms=now_ms,
        deadline_ms=121000,
    )


def _decode_observations(
    result: PrivateProcessResult,
    *,
    expected_source_sha: str,
    expected_run_id: str,
    now_ms: int,
    deadline_ms: int,
) -> ProbeObservations | None:
    decoded = diagnose_observations(
        result,
        expected_source_sha=expected_source_sha,
        expected_run_id=expected_run_id,
        now_ms=now_ms,
        deadline_ms=deadline_ms,
    )
    return decoded if isinstance(decoded, ProbeObservations) else None


def _failure(result: Any, **kwargs: Any) -> ProbeFailure:
    diagnosed = _diagnose(result, **kwargs)
    assert isinstance(diagnosed, ProbeFailure)
    assert diagnosed.step in PROBE_FAILURE_STEPS
    assert diagnosed.detail is None or diagnosed.detail in PROBE_FAILURE_DETAILS
    assert (
        _decode_observations(
            result,
            expected_source_sha=kwargs.get("source", _SOURCE),
            expected_run_id=kwargs.get("run", _RUN),
            now_ms=kwargs.get("now_ms", 1000),
            deadline_ms=121000,
        )
        is None
    )
    return diagnosed


def _frame_failure(frame: Any) -> ProbeFailure:
    raw = (
        _wire(frame) if isinstance(frame, dict) else json.dumps(frame).encode() + b"\n"
    )
    return _failure(_result(raw))


def test_a_valid_frame_is_decoded_and_never_reported_as_a_failure() -> None:
    diagnosed = _diagnose(_result(_wire(_frame())))

    assert isinstance(diagnosed, ProbeObservations)
    assert (
        _decode_observations(
            _result(_wire(_frame())),
            expected_source_sha=_SOURCE,
            expected_run_id=_RUN,
            now_ms=1000,
            deadline_ms=121000,
        )
        == diagnosed
    )


def test_the_probe_error_vocabulary_is_exactly_what_the_probe_can_raise() -> None:
    tree = ast.parse(_PROBE_SOURCE.read_text(encoding="utf-8"))
    raised: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Raise) and node.exc is not None:
            call = node.exc
            assert isinstance(call, ast.Call)
            assert isinstance(call.func, ast.Name)
            assert call.func.id == "ProbeError"
            argument = call.args[0]
            assert isinstance(argument, ast.Constant)
            raised.add(argument.value)

    assert raised == set(_PROBE_ERRORS)


@pytest.mark.parametrize("now_ms", [-1, 121000, 240001])
def test_an_attempt_outside_the_budget_is_a_budget_failure(now_ms: int) -> None:
    assert _failure(_result(_wire(_frame())), now_ms=now_ms) == ProbeFailure("budget")


@pytest.mark.parametrize(
    ("source", "run"), [("A" * 40, _RUN), ("a" * 39, _RUN), (_SOURCE, "b" * 63)]
)
def test_malformed_expected_identities_are_an_identity_failure(
    source: str, run: str
) -> None:
    result = _result(_wire(_frame()))

    assert _failure(result, source=source, run=run) == ProbeFailure("identity")


@pytest.mark.parametrize(
    "result",
    [
        object(),
        _result(returncode=None),
        _result(b"{}\n", returncode="1"),
        _result("{}\n"),
        _result(b"{}\n", stderr="warning"),
    ],
    ids=["not-a-result", "no-exit-code", "text-exit", "text-stdout", "text-stderr"],
)
def test_an_unusable_process_result_is_a_process_shape_failure(result: Any) -> None:
    assert _failure(result) == ProbeFailure("process_shape")


@pytest.mark.parametrize(
    "outcome", [value for value in ProcessOutcome if value is not ProcessOutcome.EXITED]
)
def test_a_process_that_did_not_exit_names_only_its_outcome(
    outcome: ProcessOutcome,
) -> None:
    failure = _failure(_result(outcome=outcome, returncode=None))

    assert failure == ProbeFailure("process_outcome", outcome.value)


def test_an_unknown_outcome_value_is_not_echoed() -> None:
    failure = _failure(_result(outcome="secret-outcome", returncode=None))

    assert failure == ProbeFailure("process_outcome", "unclassified")


def _traceback(last_line: str) -> bytes:
    return (
        "Traceback (most recent call last):\n"
        '  File "<stdin>", line 900, in <module>\n'
        f"{last_line}\n"
    ).encode()


@pytest.mark.parametrize("literal", sorted(_PROBE_ERRORS))
def test_every_probe_error_literal_is_named_by_a_closed_label(literal: str) -> None:
    failure = _failure(
        _result(stderr=_traceback(f"ProbeError: {literal}"), returncode=1)
    )

    assert failure.step == "exit_nonzero"
    assert failure.exit_code == 1
    assert failure.detail == literal.lower().replace("-", "_").replace(" ", "_")
    assert " " not in str(failure.detail)


def test_the_exit_status_is_reported_with_the_matched_error() -> None:
    failure = _failure(
        _result(stderr=_traceback("ProbeError: wrong backend responder"), returncode=1)
    )

    assert failure == ProbeFailure("exit_nonzero", "wrong_backend_responder", 1)


@pytest.mark.parametrize(
    "stderr",
    [
        _traceback("KeyError: 'token 10.250.0.9 sk-private'"),
        _traceback("ProbeError: wrong backend responder for 10.250.0.9"),
        _traceback("ProbeError: not a closed literal"),
        _traceback("ProbeError:wrong backend responder"),
        _traceback("scripts.owned_client_ip_probe.ProbeError: wrong backend responder"),
        b"ProbeError: wrong backend responder\nthen more private output\n",
        b"\xff\xfe\x00 binary \x80",
    ],
    ids=[
        "other-exception",
        "literal-with-suffix",
        "unknown-literal",
        "no-space",
        "module-qualified",
        "not-last-line",
        "binary",
    ],
)
def test_unknown_stderr_is_unclassified_and_never_echoed(stderr: bytes) -> None:
    failure = _failure(_result(stderr=stderr, returncode=1))

    assert failure == ProbeFailure("exit_nonzero", "unclassified", 1)
    rendered = repr(failure)
    for private in ("10.250.0.9", "sk-private", "private output", "binary"):
        assert private not in rendered


@pytest.mark.parametrize("stderr", [b"", b"\n  \n\t\n"])
def test_a_failure_without_stderr_text_says_so(stderr: bytes) -> None:
    failure = _failure(_result(stderr=stderr, returncode=137))

    assert failure == ProbeFailure("exit_nonzero", "no_stderr", 137)


def test_only_the_stderr_tail_is_classified_and_blank_lines_are_skipped() -> None:
    suffix = _traceback("ProbeError: transport failed") + b"\n\n  \n"
    body = b"\xe2\x82\xac" * 1000
    if (2048 - len(suffix)) % 3 == 0:
        body = b"x" + body
    stderr = body + suffix
    # The 2 KiB tail starts inside a multibyte character.
    assert stderr[-2048:][0] & 0xC0 == 0x80

    failure = _failure(_result(stderr=stderr, returncode=1))

    assert failure == ProbeFailure("exit_nonzero", "transport_failed", 1)


def test_unexpected_stderr_after_a_clean_exit_is_named_without_its_text() -> None:
    failure = _failure(
        _result(_wire(_frame()), stderr=b"warning: 10.250.0.9 leaked\n", returncode=0)
    )

    assert failure == ProbeFailure("stderr_nonempty", "unclassified", 0)


@pytest.mark.parametrize(
    "stdout",
    [b"", b"{}", b"{}\n{}\n", b"x" * 5000 + b"\n"],
    ids=["empty", "no-newline", "two-lines", "oversize"],
)
def test_a_badly_shaped_stdout_is_a_stdout_shape_failure(stdout: bytes) -> None:
    assert _failure(_result(stdout)) == ProbeFailure("stdout_shape")


def test_unconfirmed_local_cleanup_is_a_cleanup_failure() -> None:
    result = _result(_wire(_frame()), cleanup=LocalCleanup.UNPROVEN)

    assert _failure(result) == ProbeFailure("cleanup")


@pytest.mark.parametrize(
    "stdout",
    [
        b"not json\n",
        b'{"a":1,"a":2}\n',
        b'{"elapsed_ms":NaN}\n',
        b"\xff\xfe\n",
        b"[" * 4000 + b"\n",
    ],
    ids=["text", "duplicate-key", "nan", "not-utf8", "too-deep"],
)
def test_an_unreadable_frame_is_a_json_failure_and_is_not_echoed(
    stdout: bytes,
) -> None:
    failure = _failure(_result(stdout))

    assert failure == ProbeFailure("json")


def _mutated(path: list[object], value: object) -> dict[str, object]:
    frame = _frame()
    target: Any = frame
    for key in path[:-1]:
        target = target[key]
    target[path[-1]] = value
    return frame


@pytest.mark.parametrize(
    ("frame", "reason"),
    [
        ([], "keys"),
        ({"schema": "ue-owned-client-ip-v4"}, "keys"),
        (_mutated(["schema"], "ue-owned-client-ip-v3"), "identity"),
        (_mutated(["source_sha"], "c" * 40), "identity"),
        (_mutated(["run_id"], "d" * 64), "identity"),
        (_mutated(["closed"], False), "flags"),
        (_mutated(["sources_verified"], 1), "flags"),
        (_mutated(["anonymous"], None), "flags"),
        (_mutated(["source_labels"], ["frontend_net", "public"]), "setup"),
        (_mutated(["csrf_ready"], [True]), "setup"),
        (_mutated(["csrf_ready"], [True, False]), "setup"),
        (_mutated(["setup_requests"], 3), "counts"),
        (_mutated(["http_requests"], 1), "counts"),
        (_mutated(["http_requests"], "485"), "counts"),
        (_mutated(["elapsed_ms"], 120001), "elapsed"),
        (_mutated(["cases"], []), "cases"),
        (_mutated(["cases"], "none"), "cases"),
    ],
)
def test_a_wrong_root_names_the_root_reason(frame: Any, reason: str) -> None:
    assert _frame_failure(frame) == ProbeFailure("frame_root", reason)


_CASE_NAMES = ("login", "register", "mfa", "forgot", "ws_hub")


@pytest.mark.parametrize(
    ("changes", "reason"),
    [
        ({"extra": 1}, "keys"),
        ({"case": "other"}, "name"),
        ({"elapsed_ms": 45001}, "elapsed"),
        ({"allowed": "none"}, "allowed_count"),
        ({"allowed": [422] * 59}, "allowed_count"),
        ({"blocked": "429"}, "blocked"),
        ({"other_client": 99}, "other_client"),
        ({"spoofed": [429, 429]}, "spoofed"),
        ({"spoofed": "429"}, "spoofed"),
        ({"spoofed": [429, 429, 600]}, "spoofed"),
        ({"direct_untrusted": 0}, "direct"),
        ({"backend_direct_untrusted": None}, "backend_direct"),
    ],
)
def test_a_wrong_api_case_names_its_case_and_the_reason(
    changes: dict[str, object], reason: str
) -> None:
    frame = _frame()
    cases: Any = frame["cases"]
    cases[0].update(changes)
    failure = _frame_failure(frame)

    assert failure.step == "frame_case_login"
    assert failure.detail == reason


def test_a_bad_status_inside_a_full_allowed_list_is_named() -> None:
    frame = _frame()
    cases: Any = frame["cases"]
    cases[0]["allowed"] = [422] * 59 + [99]

    assert _frame_failure(frame) == ProbeFailure("frame_case_login", "allowed_status")


@pytest.mark.parametrize("index", range(5))
def test_every_case_is_named_by_its_own_step(index: int) -> None:
    frame = _frame()
    cases: Any = frame["cases"]
    cases[index]["case"] = "other"

    assert _frame_failure(frame) == ProbeFailure(
        f"frame_case_{_CASE_NAMES[index]}", "name"
    )


def test_the_websocket_case_refuses_refill_beyond_its_elapsed_time() -> None:
    frame = _frame()
    cases: Any = frame["cases"]
    cases[4]["allowed"] = [401] * 121  # a refilled token needs half a second

    assert _frame_failure(frame) == ProbeFailure("frame_case_ws_hub", "allowed_count")


def test_the_websocket_case_refuses_a_direct_backend_observation() -> None:
    frame = _frame()
    cases: Any = frame["cases"]
    cases[4]["backend_direct_untrusted"] = 429

    assert _frame_failure(frame) == ProbeFailure("frame_case_ws_hub", "backend_direct")


def test_a_row_that_is_not_an_object_is_a_keys_failure() -> None:
    frame = _frame()
    cases: Any = frame["cases"]
    cases[2] = "private row"

    assert _frame_failure(frame) == ProbeFailure("frame_case_mfa", "keys")


@pytest.mark.parametrize(
    ("changes", "reason"),
    [
        ({"extra": 1}, "shape"),
        ({"rate_limit": 0}, "shape"),
        ({"requests": 200}, "shape"),
        ({"checks": []}, "shape"),
        ({"checks": "none"}, "shape"),
    ],
)
def test_a_wrong_gateway_block_is_a_shape_failure(
    changes: dict[str, object], reason: str
) -> None:
    frame = _frame()
    gateway: Any = frame["gateway"]
    gateway.update(changes)

    assert _frame_failure(frame) == ProbeFailure("frame_gateway", reason)


def test_a_gateway_block_that_is_not_an_object_is_a_shape_failure() -> None:
    frame = _frame()
    frame["gateway"] = []

    assert _frame_failure(frame) == ProbeFailure("frame_gateway", "shape")


@pytest.mark.parametrize("index", range(10))
def test_a_wrong_gateway_window_names_its_index(index: int) -> None:
    frame = _frame()
    gateway: Any = frame["gateway"]
    gateway["checks"][index]["window_ms"] = 120001

    assert _frame_failure(frame) == ProbeFailure("frame_gateway", f"check_{index}")


def test_a_gateway_window_that_is_not_an_object_names_its_index() -> None:
    frame = _frame()
    gateway: Any = frame["gateway"]
    gateway["checks"][3] = "private window"

    assert _frame_failure(frame) == ProbeFailure("frame_gateway", "check_3")


def test_an_inconsistent_request_count_is_a_count_failure() -> None:
    assert _frame_failure(_mutated(["http_requests"], 486)) == ProbeFailure(
        "frame_count"
    )


def test_case_time_beyond_the_total_is_a_count_failure() -> None:
    frame = _frame()
    cases: Any = frame["cases"]
    cases[0]["elapsed_ms"] = 21
    frame["elapsed_ms"] = 20

    assert _frame_failure(frame) == ProbeFailure("frame_count")


def test_every_label_a_failure_can_carry_is_in_the_closed_vocabulary() -> None:
    assert "unclassified" in PROBE_FAILURE_DETAILS
    assert "no_stderr" in PROBE_FAILURE_DETAILS
    assert {outcome.value for outcome in ProcessOutcome} <= PROBE_FAILURE_DETAILS
    assert {f"frame_case_{name}" for name in _CASE_NAMES} <= PROBE_FAILURE_STEPS
    assert all(label == label.lower() for label in PROBE_FAILURE_DETAILS)
    assert all(
        " " not in label for label in PROBE_FAILURE_DETAILS | PROBE_FAILURE_STEPS
    )
