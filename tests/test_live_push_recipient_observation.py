from __future__ import annotations

import subprocess
from itertools import product
from pathlib import Path

import pytest

from scripts import live_stand_playwright_evidence as evidence
from tests import test_live_stand as stand_tests


def test_push_probe_records_are_closed_bounded_and_keep_http_distinctions() -> None:
    parse = getattr(evidence, "_live_playwright_push_probe_observations", None)
    assert callable(parse)
    sent = (
        "UE_LIVE_PUSH_PROBE_V1 project=mobile retry=0 case=reply attempt=1 "
        "step=request1 outcome=sent http=200\n"
    )
    ended = (
        "UE_LIVE_PUSH_PROBE_V1 project=mobile retry=0 case=reply attempt=1 "
        "step=poll outcome=ended-empty http=none\n"
    )
    assert parse(sent + sent + ended) == [
        ("mobile", 0, "reply", 1, "request1", "sent", "200"),
        ("mobile", 0, "reply", 1, "poll", "ended-empty", "none"),
    ]
    for invalid in (
        sent[:-1],
        sent.rstrip() + " private-token\n",
        sent.replace("case=reply", "case=private"),
        sent.replace("retry=0", "retry=2"),
        sent.replace("attempt=1", "attempt=0"),
        sent.replace("attempt=1", "attempt=4"),
        sent.replace("http=200", "http=403"),
        sent.replace("outcome=sent", "outcome=private"),
        sent.replace("outcome=sent", "outcome=ended-empty"),
        sent.replace("outcome=sent", "outcome=unavailable"),
        ended.replace("http=none", "http=200"),
        ended.replace("outcome=ended-empty", "outcome=sent"),
        sent.rstrip() + "x" * 181 + "\n",
        "private " + sent,
    ):
        assert parse(invalid) == []


@pytest.mark.parametrize(
    ("step", "outcome", "http"),
    [
        ("request1", "started", "none"),
        ("request1", "sent", "200"),
        ("request1", "gone", "200"),
        ("request1", "failed", "200"),
        ("request1", "rate-limited", "429"),
        ("request1", "zero-results", "200"),
        ("request1", "unexpected-total", "200"),
        ("request1", "invalid-accounting", "200"),
        ("request2", "error", "none"),
        ("resend", "started", "none"),
        ("resend", "sent", "200"),
        ("resend", "rate-limited", "429"),
        ("resend", "error", "none"),
        *(
            ("request1", "unavailable", http)
            for http in ("csrf-missing", "401", "403", "other", "invalid")
        ),
        *(
            ("poll", outcome, "none")
            for outcome in (
                "started",
                "shown",
                "error",
                "ended-empty",
                "ended-pending",
                "ended-unknown",
            )
        ),
    ],
)
def test_push_probe_accepts_only_closed_transition_classes(
    step: str, outcome: str, http: str
) -> None:
    row = (
        "UE_LIVE_PUSH_PROBE_V1 project=desktop retry=1 case=chat attempt=2 "
        f"step={step} outcome={outcome} http={http}\r\n"
    )
    assert evidence._live_playwright_push_probe_observations(row) == [
        ("desktop", 1, "chat", 2, step, outcome, http)
    ]


@pytest.mark.parametrize(
    ("step", "outcome", "http"),
    [
        ("resend", "shown", "none"),
        ("resend", "ended-empty", "none"),
        ("resend", "sent", "none"),
        ("resend", "sent", "429"),
        ("resend", "started", "200"),
        ("resend-private", "started", "none"),
    ],
)
def test_push_probe_resend_rejects_poll_outcomes_and_unknown_steps(
    step: str, outcome: str, http: str
) -> None:
    row = (
        "UE_LIVE_PUSH_PROBE_V1 project=mobile retry=0 case=topics attempt=1 "
        f"step={step} outcome={outcome} http={http}\n"
    )
    assert evidence._live_playwright_push_probe_observations(row) == []


def test_push_probe_records_have_a_run_wide_cap() -> None:
    rows = [
        "UE_LIVE_PUSH_PROBE_V1 "
        f"project={project} retry={retry} case={case} attempt={attempt} "
        f"step={step} outcome={outcome} http={http}\n"
        for project, retry, case, attempt, step, (outcome, http) in product(
            ("desktop", "mobile"),
            (0, 1),
            ("topics", "chat", "reply"),
            (1, 2, 3),
            ("request1", "request2"),
            (("started", "none"), ("sent", "200"), ("gone", "200"), ("error", "none")),
        )
    ]
    assert len(evidence._live_playwright_push_probe_observations("".join(rows))) == 192


def test_live_runner_relays_only_closed_push_probe_stdout(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    sent = (
        "UE_LIVE_PUSH_PROBE_V1 project=mobile retry=0 case=reply attempt=1 "
        "step=request1 outcome=sent http=200\n"
    )
    ended = sent.replace(
        "step=request1 outcome=sent http=200", "step=poll outcome=ended-empty http=none"
    )
    private = "private endpoint user payload token"
    stand = stand_tests.live_stand
    result = subprocess.CompletedProcess(
        stand._live_e2e_command(mode="smoke"),
        1,
        stdout=(sent + ended + sent.rstrip() + " " + private + "\n").encode(),
        stderr=(sent + private + "\n").encode(),
    )
    stand_tests._patch_live_playwright_result(monkeypatch, result)
    with pytest.raises(stand.StandError, match="exit code 1"):
        stand._run_live_playwright(cwd=tmp_path, environment={}, mode="smoke")
    captured = capsys.readouterr()
    assert captured.out.count("live E2E push probe project=mobile") == 2
    assert "step=request1 outcome=sent http=200" in captured.out
    assert "step=poll outcome=ended-empty http=none" in captured.out
    assert private not in captured.out + captured.err
    assert captured.err == ""


def test_push_recipient_records_are_closed_bounded_and_deduplicated() -> None:
    parse = getattr(evidence, "_live_playwright_push_recipient_observations", None)
    assert callable(parse)
    valid = (
        "UE_LIVE_PUSH_RECIPIENT_V1 project=mobile retry=0 scenario=news "
        "check=session-owner-match subscription=same\n"
    )
    assert parse(valid + valid) == [
        ("mobile", 0, "news", "session-owner-match", "same")
    ]
    assert parse(valid.replace("session-owner-match", "session-owner-mismatch")) == [
        ("mobile", 0, "news", "session-owner-mismatch", "same")
    ]
    for row in (
        valid[:-1],
        valid[:-1] + " private-token\n",
        valid.replace("scenario=news", "scenario=private-user"),
        valid.replace(
            "check=session-owner-match", "check=https://private.example/token"
        ),
        valid.replace("check=session-owner-match", "check=match"),
        valid.replace("check=session-owner-match", "check=mismatch"),
        valid.replace("retry=0", "retry=2"),
        "private " + valid,
        valid.replace("subscription=same", "subscription=same\x1b"),
    ):
        assert parse(row) == []


def test_provider_rejections_that_forced_a_resubscribe_are_closed_classes() -> None:
    parse = evidence._live_playwright_push_recipient_observations
    rows = "".join(
        f"UE_LIVE_PUSH_RECIPIENT_V1 project=mobile retry=0 scenario={scenario} "
        "check=provider-gone subscription=changed\n"
        for scenario in ("setup", "chat", "reply")
    )
    assert parse(rows) == [
        ("mobile", 0, "setup", "provider-gone", "changed"),
        ("mobile", 0, "chat", "provider-gone", "changed"),
        ("mobile", 0, "reply", "provider-gone", "changed"),
    ]
    for row in (
        "UE_LIVE_PUSH_RECIPIENT_V1 project=mobile retry=0 scenario=topics "
        "check=provider-gone subscription=changed\n",
        "UE_LIVE_PUSH_RECIPIENT_V1 project=mobile retry=0 scenario=setup "
        "check=provider-410 subscription=changed\n",
    ):
        assert parse(row) == []


def test_live_runner_relays_a_provider_resubscribe(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    row = (
        "UE_LIVE_PUSH_RECIPIENT_V1 project=mobile retry=0 scenario=setup "
        "check=provider-gone subscription=changed\n"
    )
    stand = stand_tests.live_stand
    result = subprocess.CompletedProcess(
        stand._live_e2e_command(mode="smoke"),
        1,
        stdout=(row + "https://fcm.example/private-endpoint\n").encode(),
        stderr=b"",
    )
    stand_tests._patch_live_playwright_result(monkeypatch, result)
    with pytest.raises(stand.StandError, match="exit code 1"):
        stand._run_live_playwright(cwd=tmp_path, environment={}, mode="smoke")
    captured = capsys.readouterr()
    assert (
        "live E2E push recipient project=mobile retry=0 scenario=setup "
        "check=provider-gone subscription=changed"
    ) in captured.out
    assert "private-endpoint" not in captured.out + captured.err


def test_push_recipient_records_have_a_run_wide_cap() -> None:
    rows = [
        f"UE_LIVE_PUSH_RECIPIENT_V1 project={project} retry={retry} "
        f"scenario={scenario} check={check} subscription=same\n"
        for project, retry, scenario, check in product(
            ("desktop", "mobile"),
            (0, 1),
            ("chat", "reply", "news", "events", "schedule", "release"),
            ("session-owner-match", "none"),
        )
    ]
    records = evidence._live_playwright_push_recipient_observations("".join(rows))
    assert len(records) == 32


def test_live_runner_relays_only_valid_push_recipient_classes(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    row = (
        "UE_LIVE_PUSH_RECIPIENT_V1 project=mobile retry=0 scenario=news "
        "check=auth subscription=same\n"
    )
    private = "private endpoint user payload token"
    stand = stand_tests.live_stand
    result = subprocess.CompletedProcess(
        stand._live_e2e_command(mode="smoke"),
        1,
        stdout=(row + private + "\n" + row.rstrip() + " " + private + "\n").encode(),
        stderr=(row + private + "\n").encode(),
    )
    stand_tests._patch_live_playwright_result(monkeypatch, result)
    with pytest.raises(stand.StandError, match="exit code 1"):
        stand._run_live_playwright(cwd=tmp_path, environment={}, mode="smoke")
    captured = capsys.readouterr()
    assert captured.out.count("live E2E push recipient project=mobile") == 1
    assert "retry=0 scenario=news check=auth subscription=same" in captured.out
    assert private not in captured.out + captured.err
    assert captured.err == ""


def test_rotation_records_are_bounded_closed_and_reject_conflicting_ordinals() -> None:
    parse = evidence._live_playwright_push_rotation_observations
    valid = (
        "UE_LIVE_PUSH_ROTATION_V1 project=mobile retry=0 scenario=news "
        "phase=before-wait ordinal=2 endpoint_sha256=0123456789ab\n"
    )
    expected = ("mobile", 0, "news", "before-wait", 2, "0123456789ab")
    assert parse(valid + valid) == [expected]
    for row in (
        valid[:-1],
        valid.rstrip() + " private\n",
        valid.rstrip() + "x" * 181 + "\n",
        valid.replace("ordinal=2", "ordinal=2\x1b"),
        "private " + valid,
        valid.replace("mobile", "private"),
        valid.replace("retry=0", "retry=2"),
        valid.replace("scenario=news", "scenario=private"),
        valid.replace("phase=before-wait", "phase=opt-in"),
        valid.replace("ordinal=2", "ordinal=9"),
        valid.replace("0123456789ab", "https://private"),
        valid.replace("0123456789ab", "0123456789AB"),
    ):
        assert parse(row) == []
    assert parse(valid + valid.replace("0123456789ab", "aaaaaaaaaaaa") + valid) == []
    setup = valid.replace(
        "scenario=news phase=before-wait", "scenario=setup phase=opt-in"
    )
    assert parse(setup)[0][2:4] == ("setup", "opt-in")
    assert parse(valid.replace("0123456789ab", "missing"))[0][-1] == "missing"
    assert parse(valid.replace("0123456789ab", "unavailable"))[0][-1] == "unavailable"
    rows = [
        valid.replace("mobile", project)
        .replace("retry=0", f"retry={retry}")
        .replace("ordinal=2", f"ordinal={ordinal}")
        for project, retry, ordinal in product(
            ("desktop", "mobile"), (0, 1), range(1, 9)
        )
    ]
    assert len(parse("".join(rows))) == 32


def test_reply_rotation_preserves_topic_records_with_matching_ordinals() -> None:
    parse = evidence._live_playwright_push_rotation_observations
    topic = (
        "UE_LIVE_PUSH_ROTATION_V1 project=mobile retry=0 scenario=setup "
        "phase=opt-in ordinal=1 endpoint_sha256=0123456789ab\n"
    )
    reply = (
        "UE_LIVE_PUSH_ROTATION_V1 project=mobile retry=0 scenario=reply "
        "phase=opt-in ordinal=1 endpoint_sha256=aaaaaaaaaaaa\n"
    )
    expected_topic = ("mobile", 0, "setup", "opt-in", 1, "0123456789ab")
    expected_reply = ("mobile", 0, "reply", "opt-in", 1, "aaaaaaaaaaaa")
    assert parse(topic + reply + reply) == [expected_topic, expected_reply]
    assert parse(reply.replace("phase=opt-in", "phase=before-wait")) == [
        ("mobile", 0, "reply", "before-wait", 1, "aaaaaaaaaaaa")
    ]
    assert parse(reply.replace("phase=opt-in", "phase=failure")) == [
        ("mobile", 0, "reply", "failure", 1, "aaaaaaaaaaaa")
    ]
    conflict = reply.replace("aaaaaaaaaaaa", "bbbbbbbbbbbb")
    assert parse(topic + reply + conflict + reply) == [expected_topic]
    conflicting_topic = topic.replace("scenario=setup", "scenario=news").replace(
        "phase=opt-in", "phase=before-wait"
    )
    assert parse(topic + conflicting_topic + reply) == [expected_reply]
    for invalid in (
        reply[:-1],
        reply.rstrip() + " private\n",
        reply.replace("aaaaaaaaaaaa", "https://private"),
        reply.replace("aaaaaaaaaaaa", "AAAAAAAAAAAA"),
        reply.replace("project=mobile", "project=desktop"),
        reply.replace("scenario=reply", "scenario=private"),
        reply.replace("phase=opt-in", "phase=private"),
    ):
        assert parse(invalid) == []


def test_chat_rotation_is_separate_from_reply_and_topics() -> None:
    parse = evidence._live_playwright_push_rotation_observations
    base = (
        "UE_LIVE_PUSH_ROTATION_V1 project=mobile retry=0 scenario={} "
        "phase=opt-in ordinal=1 endpoint_sha256={}\n"
    )
    topic = base.format("setup", "0123456789ab")
    reply = base.format("reply", "aaaaaaaaaaaa")
    chat = base.format("chat", "bbbbbbbbbbbb")
    expected = [
        ("mobile", 0, "setup", "opt-in", 1, "0123456789ab"),
        ("mobile", 0, "reply", "opt-in", 1, "aaaaaaaaaaaa"),
        ("mobile", 0, "chat", "opt-in", 1, "bbbbbbbbbbbb"),
    ]
    assert parse(topic + reply + chat + chat) == expected
    assert (
        parse(topic + reply + chat + chat.replace("bbbbbbbbbbbb", "cccccccccccc"))
        == expected[:2]
    )
    for phase in ("before-wait", "failure"):
        assert parse(chat.replace("phase=opt-in", f"phase={phase}")) == [
            ("mobile", 0, "chat", phase, 1, "bbbbbbbbbbbb")
        ]
    desktop_chat = chat.replace("project=mobile", "project=desktop")
    assert parse(desktop_chat) == [("desktop", 0, "chat", "opt-in", 1, "bbbbbbbbbbbb")]
    for invalid in (
        chat[:-1],
        chat.rstrip() + " private\n",
        chat.replace("bbbbbbbbbbbb", "https://private"),
        chat.replace("bbbbbbbbbbbb", "BBBBBBBBBBBB"),
        chat.replace("scenario=chat", "scenario=private"),
        chat.replace("phase=opt-in", "phase=private"),
    ):
        assert parse(invalid) == []


def test_live_runner_relays_rotation_prefix_only_from_closed_stdout_records(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    tmp_path: Path,
) -> None:
    row = (
        "UE_LIVE_PUSH_ROTATION_V1 project=mobile retry=0 scenario=news "
        "phase=before-wait ordinal=2 endpoint_sha256=0123456789ab\n"
    )
    reply = row.replace("scenario=news", "scenario=reply").replace(
        "0123456789ab", "aaaaaaaaaaaa"
    )
    chat = row.replace("scenario=news", "scenario=chat").replace(
        "0123456789ab", "bbbbbbbbbbbb"
    )
    desktop_chat = chat.replace("project=mobile", "project=desktop")
    private = "private endpoint user payload token"
    stand = stand_tests.live_stand
    result = subprocess.CompletedProcess(
        stand._live_e2e_command(mode="smoke"),
        1,
        stdout=(
            row + reply + chat + desktop_chat + row.rstrip() + " " + private + "\n"
        ).encode(),
        stderr=(row + private + "\n").encode(),
    )
    stand_tests._patch_live_playwright_result(monkeypatch, result)
    with pytest.raises(stand.StandError, match="exit code 1"):
        stand._run_live_playwright(cwd=tmp_path, environment={}, mode="smoke")
    captured = capsys.readouterr()
    assert captured.out.count("live E2E push rotation project=mobile") == 3
    assert captured.out.count("live E2E push rotation project=desktop") == 1
    assert "phase=before-wait ordinal=2 endpoint_sha256=0123456789ab" in captured.out
    assert (
        "scenario=reply phase=before-wait ordinal=2 endpoint_sha256=aaaaaaaaaaaa"
        in (captured.out)
    )
    assert (
        "scenario=chat phase=before-wait ordinal=2 endpoint_sha256=bbbbbbbbbbbb"
        in captured.out
    )
    assert private not in captured.out + captured.err
    assert captured.err == ""


def _timing_marker(measurement: str, value: str) -> str:
    return (
        "UE_LIVE_PUSH_PROBE_TIMING_V1 project=mobile retry=0 case=reply attempt=1 "
        f"measurement={measurement} value={value}\n"
    )


def _failed_probe_marker() -> str:
    return (
        "UE_LIVE_PUSH_PROBE_V1 project=mobile retry=0 case=reply attempt=1 "
        "step=poll outcome=ended-empty http=none\n"
    )


@pytest.mark.parametrize(
    ("measurement", "value"),
    [
        ("elapsed", "lt55s"),
        ("elapsed", "55to60s"),
        ("elapsed", "ge60s"),
        ("elapsed", "unknown"),
        ("slot", "lt55s"),
        ("slot", "55to65s"),
        ("slot", "ge65s"),
        ("slot", "unknown"),
    ],
)
def test_push_probe_timing_is_closed_and_preserves_existing_records(
    measurement: str, value: str
) -> None:
    timing = _timing_marker(measurement, value)
    ended = _failed_probe_marker()
    expected = [
        ("mobile", 0, "reply", 1, "poll", "ended-empty", "none"),
        ("mobile", 0, "reply", 1, "timing", f"{measurement}-{value}", "none"),
    ]
    assert evidence._live_playwright_push_probe_observations(timing + ended) == expected


def test_push_probe_timing_rejects_private_malformed_and_ambiguous_records() -> None:
    parse = evidence._live_playwright_push_probe_observations
    ended = _failed_probe_marker()
    elapsed = _timing_marker("elapsed", "lt55s")
    for invalid in (
        elapsed[:-1],
        elapsed.rstrip() + " private-token\n",
        elapsed.replace("project=mobile", "project=private"),
        elapsed.replace("case=reply", "case=chat"),
        elapsed.replace("retry=0", "retry=1"),
        elapsed.replace("attempt=1", "attempt=2"),
        elapsed.replace("measurement=elapsed", "measurement=private"),
        elapsed.replace("value=lt55s", "value=private"),
        elapsed.replace("value=lt55s", "value=55to65s"),
        elapsed.rstrip() + "x" * 181 + "\n",
        "private " + elapsed,
    ):
        assert parse(ended + invalid) == parse(ended)
    assert parse(elapsed) == []
    assert parse(ended.replace("ended-empty", "shown") + elapsed) == [
        ("mobile", 0, "reply", 1, "poll", "shown", "none")
    ]
    assert parse(ended + ended.replace("ended-empty", "error") + elapsed) == parse(
        ended + ended.replace("ended-empty", "error")
    )
    conflicting = _timing_marker("elapsed", "ge60s")
    assert parse(ended + elapsed + conflicting) == parse(ended)
    assert parse(ended + _timing_marker("slot", "ge60s")) == parse(ended)


def test_push_probe_timing_cannot_displace_capped_v1_records() -> None:
    rows = [
        "UE_LIVE_PUSH_PROBE_V1 "
        f"project={project} retry={retry} case={case} attempt={attempt} "
        f"step={step} outcome={outcome} http={http}\n"
        for project, retry, case, attempt, step, (outcome, http) in product(
            ("desktop", "mobile"),
            (0, 1),
            ("topics", "chat", "reply"),
            (1, 2, 3),
            ("request1", "request2"),
            (("started", "none"), ("sent", "200"), ("gone", "200"), ("error", "none")),
        )
    ]
    before = evidence._live_playwright_push_probe_observations("".join(rows))
    after = evidence._live_playwright_push_probe_observations(
        _timing_marker("elapsed", "lt55s") + _failed_probe_marker() + "".join(rows)
    )
    v1_with_end = evidence._live_playwright_push_probe_observations(
        _failed_probe_marker() + "".join(rows)
    )
    assert len(before) == len(after) == 192
    assert after == v1_with_end
    assert all(row[4] != "timing" for row in after)


def test_live_runner_relays_only_valid_push_probe_timing(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    stand = stand_tests.live_stand
    private = "private endpoint user payload token"
    result = subprocess.CompletedProcess(
        stand._live_e2e_command(mode="smoke"),
        1,
        stdout=(
            _timing_marker("slot", "lt55s")
            + _failed_probe_marker()
            + _timing_marker("elapsed", "lt55s").rstrip()
            + " "
            + private
            + "\n"
        ).encode(),
        stderr=private.encode(),
    )
    stand_tests._patch_live_playwright_result(monkeypatch, result)
    with pytest.raises(stand.StandError, match="exit code 1"):
        stand._run_live_playwright(cwd=tmp_path, environment={}, mode="smoke")
    captured = capsys.readouterr()
    assert "step=poll outcome=ended-empty http=none" in captured.out
    assert "step=timing outcome=slot-lt55s http=none" in captured.out
    assert "step=timing outcome=elapsed-" not in captured.out
    assert private not in captured.out + captured.err
    assert captured.err == ""


def test_push_probe_timing_stops_at_the_shared_record_cap() -> None:
    rows = [
        "UE_LIVE_PUSH_PROBE_V1 "
        f"project={project} retry={retry} case={case} attempt={attempt} "
        f"step={step} outcome={outcome} http={http}\n"
        for project, retry, case, attempt, step, (outcome, http) in product(
            ("desktop", "mobile"),
            (0, 1),
            ("topics", "chat", "reply"),
            (1, 2, 3),
            ("request1", "request2"),
            (("started", "none"), ("sent", "200"), ("gone", "200"), ("error", "none")),
        )
    ]
    output = (
        _failed_probe_marker()
        + "".join(rows[:190])
        + _timing_marker("elapsed", "lt55s")
        + _timing_marker("slot", "ge65s")
    )
    records = evidence._live_playwright_push_probe_observations(output)
    assert len(records) == 192
    assert records[-1] == ("mobile", 0, "reply", 1, "timing", "elapsed-lt55s", "none")
    assert not any(record[5] == "slot-ge65s" for record in records)


@pytest.mark.parametrize(
    "outcome", ("error", "ended-empty", "ended-pending", "ended-unknown")
)
def test_push_probe_timing_rejects_duplicate_identical_terminal_before_v1_dedup(
    outcome: str,
) -> None:
    parse = evidence._live_playwright_push_probe_observations
    ended = _failed_probe_marker().replace("ended-empty", outcome)
    elapsed = _timing_marker("elapsed", "lt55s")
    # Both valid terminal occurrences count, even with mixed LF and CRLF.
    duplicate = ended.replace("\n", "\r\n")
    assert parse(ended + elapsed + duplicate) == parse(ended + duplicate)


@pytest.mark.parametrize("measurement", ("elapsed", "slot"))
def test_push_probe_timing_rejects_duplicate_identical_measurement(
    measurement: str,
) -> None:
    parse = evidence._live_playwright_push_probe_observations
    ended = _failed_probe_marker()
    timing = _timing_marker(measurement, "lt55s")
    assert parse(ended + timing + timing) == parse(ended)
    assert parse(timing + ended + timing + timing) == parse(ended)


def test_push_probe_timing_duplicate_suppression_is_scoped_and_ignores_invalid_lines() -> (
    None
):
    parse = evidence._live_playwright_push_probe_observations
    ended = _failed_probe_marker()
    other = ended.replace("case=reply", "case=chat")
    elapsed = _timing_marker("elapsed", "lt55s")
    slot = _timing_marker("slot", "ge65s")
    invalid_terminal = ended.replace("http=none", "http=200")
    invalid_timing = elapsed.rstrip() + " private-token\n"
    assert parse(
        other
        + other
        + ended
        + invalid_terminal
        + elapsed
        + invalid_timing
        + slot
        + slot
    ) == [
        ("mobile", 0, "chat", 1, "poll", "ended-empty", "none"),
        ("mobile", 0, "reply", 1, "poll", "ended-empty", "none"),
        ("mobile", 0, "reply", 1, "timing", "elapsed-lt55s", "none"),
    ]


def test_push_probe_timing_checks_duplicate_terminal_after_191_distinct_v1_records() -> (
    None
):
    parse = evidence._live_playwright_push_probe_observations
    rows = [
        "UE_LIVE_PUSH_PROBE_V1 "
        f"project={project} retry={retry} case={case} attempt={attempt} "
        f"step={step} outcome={outcome} http={http}\n"
        for project, retry, case, attempt, step, (outcome, http) in product(
            ("desktop", "mobile"),
            (0, 1),
            ("topics", "chat", "reply"),
            (1, 2, 3),
            ("request1", "request2"),
            (("started", "none"), ("sent", "200"), ("gone", "200"), ("error", "none")),
        )
    ]
    ended = _failed_probe_marker()
    v1 = ended + "".join(rows[:190]) + ended
    assert len(parse(v1)) == 191
    assert parse(v1 + _timing_marker("slot", "ge65s")) == parse(v1)


_LEDGER_SENT = (
    "row=current rows=1 status=sent code=201 attempted=2026-12-24T01:02:03Z "
    "after-ms=850 failure=none claim=held outbox=processed outbox-errors=0 "
    "sw=watched sw-push=1 sw-check=401 sw-show=0 sw-rejected=0"
)


def test_push_ledger_records_are_closed_bounded_and_deduplicated() -> None:
    parse = evidence._live_playwright_push_ledger_observations
    prefix = "UE_LIVE_PUSH_LEDGER_V1 project=mobile retry=0 scenario=reply "
    valid = f"{prefix}{_LEDGER_SENT}\n"
    unavailable = f"{prefix}row=unavailable reason=query sw=gone\n"
    assert parse(valid + valid + unavailable) == [
        ("mobile", 0, "reply", _LEDGER_SENT),
        ("mobile", 0, "reply", "row=unavailable reason=query sw=gone"),
    ]
    for row in (
        valid[:-1],
        valid[:-1] + " endpoint=https://private.example\n",
        valid.replace("status=sent", "status=private-user"),
        valid.replace("failure=none", "failure=https://private.example/token"),
        valid.replace("code=201", "code=private"),
        valid.replace("sw-check=401", "sw-check=private"),
        valid.replace("sw=watched", "sw=private"),
        valid.replace("scenario=reply", "scenario=news"),
        "private " + valid,
        unavailable.replace("reason=query", "reason=private-token"),
    ):
        assert parse(row) == []


def test_live_runner_relays_the_push_ledger_without_other_output(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    row = (
        f"UE_LIVE_PUSH_LEDGER_V1 project=desktop retry=1 scenario=chat {_LEDGER_SENT}\n"
    )
    private = "private endpoint user payload token"
    stand = stand_tests.live_stand
    result = subprocess.CompletedProcess(
        stand._live_e2e_command(mode="smoke"),
        1,
        stdout=(row + private + "\n").encode(),
        stderr=(row + private + "\n").encode(),
    )
    stand_tests._patch_live_playwright_result(monkeypatch, result)
    with pytest.raises(stand.StandError, match="exit code 1"):
        stand._run_live_playwright(cwd=tmp_path, environment={}, mode="smoke")
    captured = capsys.readouterr()
    assert (
        f"live E2E push ledger project=desktop retry=1 scenario=chat {_LEDGER_SENT}"
        in captured.out
    )
    assert private not in captured.out + captured.err
