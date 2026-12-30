"""Edge-case behavioural tests for filename and rich-text sanitization."""

from __future__ import annotations

import nh3
import pytest
import structlog
from fastapi import HTTPException
from structlog.testing import LogCapture

from app.utils.sanitization import (
    escape_text_angles,
    sanitize_filename,
    sanitize_rich_text,
)


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("dir\\sub/file.txt", "dir_sub_file.txt"),
        ("a\\b\\c.txt", "a_b_c.txt"),
        ("\\leading.txt", "_leading.txt"),
        ("trailing\\", "trailing_"),
        ("..\\..\\dir\\file.txt", "_._dir_file.txt"),
        ('...a..b\\c/d:e*f?g"h<i>j|k.txt', "a.b_c_d_e_f_g_h_i_j_k.txt"),
        ("  ...file.txt  ", ".file.txt"),
        ("  spaced name.txt  ", "spaced name.txt"),
        ("...", "unnamed"),
        ("   ", "unnamed"),
        ("a\x00b\x01c\x08d\x1fe\x7ff.txt", "abcdef.txt"),
        ("\x00\x1f\x7f", "unnamed"),
        ("".join(chr(code) for code in range(0x20)) + "x\x7fy.txt", "xy.txt"),
        ("caf\u00e9\\r\u00e9sum\u00e9.txt", "cafe\u0301_re\u0301sume\u0301.txt"),
    ],
)
def test_sanitize_filename_normalizes_separators_and_characters(
    raw: str, expected: str
) -> None:
    assert sanitize_filename(raw) == expected


@pytest.mark.parametrize(
    ("raw", "max_length", "expected"),
    [
        ("ab.cd", 5, "ab.cd"),
        ("abc.de", 5, "ab.de"),
        ("abc.de", 4, "a.de"),
        ("abc.de", 3, "abc"),
        ("abc.", 3, "abc"),
        ("abcdef", 4, "abcd"),
    ],
)
def test_sanitize_filename_truncates_at_extension_boundaries(
    raw: str, max_length: int, expected: str
) -> None:
    assert sanitize_filename(raw, max_length=max_length) == expected


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("", ""),
        ("a\x00b\x01c\x08d\x0be\x0cf\x0eg\x1fh\x7fi\ufeffj", "abcdefghij"),
        ("<p>\x00hi\ufeff</p>", "<p>hi</p>"),
        ("a\tb\nc", "a\tb\nc"),
        ("a\u0080b", "ab"),
        ("<\u0080y", "<y"),
        ("<x\u0080>", "<x>"),
        ("<\u0080script>alert(1)</script>", ""),
        ("x <y", "x <y"),
        ("<name@host>", "<name@host>"),
        ("<unknown>", "<unknown>"),
        ('<foo onclick="alert(1)"', '&lt;foo onclick="alert(1)"'),
        ('<q title="hi"', '&lt;q title="hi"'),
        ('<q <img src="x">', "&lt;q "),
        ("<x <y onclick=1", "&lt;x &lt;y onclick=1"),
        (
            '<p><b>hi</b> <a href="https://example.com">link</a></p> '
            '<name@host> <q <img src="x">',
            '<p><b>hi</b> <a href="https://example.com" rel="noopener noreferrer">'
            "link</a></p> <name@host> &lt;q ",
        ),
    ],
)
def test_sanitize_rich_text_handles_controls_markers_and_angles(
    raw: str, expected: str
) -> None:
    assert sanitize_rich_text(raw) == expected


def test_sanitize_rich_text_keeps_controls_and_bom_away_from_nh3(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen: list[str] = []
    real_clean = nh3.clean

    def record_clean(value: str, **kwargs: object) -> str:
        seen.append(value)
        return real_clean(value, **kwargs)

    monkeypatch.setattr(nh3, "clean", record_clean)

    result = sanitize_rich_text('<foo onclick="alert(1)" <y\x00\ufeff')

    assert result == '&lt;foo onclick="alert(1)" <y'
    assert seen
    assert not {"\x00", "\ufeff"} & set("".join(seen))


@pytest.mark.parametrize(
    ("outputs", "expected_result", "expected_passes"),
    [
        (
            ["<p>step-1</p>", "<p>step-2</p>", "<p>step-2</p>", "<p>step-4</p>"],
            "<p>step-2</p>",
            3,
        ),
        (
            [
                "<p>step-1</p>",
                "<p>step-2</p>",
                "<p>step-3</p>",
                "<p>step-4</p>",
                "<p>step-5</p>",
                "<p>step-6</p>",
                "<p>step-7</p>",
                "<p>step-7</p>",
                "<p>step-9</p>",
            ],
            "<p>step-7</p>",
            8,
        ),
        ([f"<p>step-{index}</p>" for index in range(1, 13)], "<p>step-8</p>", 8),
        (["\x00<p>done\ufeff</p>", "<p>done</p>"], "<p>done</p>", 2),
    ],
    ids=[
        "converges-early",
        "converges-on-eighth-pass",
        "stops-after-eight-passes",
        "strips-controls-between-passes",
    ],
)
def test_sanitize_rich_text_cleaning_loop_is_bounded(
    monkeypatch: pytest.MonkeyPatch,
    outputs: list[str],
    expected_result: str,
    expected_passes: int,
) -> None:
    calls: list[str] = []

    def scripted_clean(value: str, **kwargs: object) -> str:
        calls.append(value)
        index = len(calls) - 1
        return outputs[index]

    monkeypatch.setattr(nh3, "clean", scripted_clean)

    result = sanitize_rich_text("<p>start</p>")

    assert result == expected_result
    assert len(calls) == expected_passes


def test_sanitize_rich_text_logs_failure_with_module_logger(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fail_clean(*args: object, **kwargs: object) -> str:
        raise ValueError("private <p>text</p>")

    monkeypatch.setattr(nh3, "clean", fail_clean)
    capture = LogCapture()
    was_configured = structlog.is_configured()
    previous_config = structlog.get_config()
    try:
        structlog.configure(
            processors=[structlog.stdlib.add_logger_name, capture],
            logger_factory=structlog.stdlib.LoggerFactory(),
            wrapper_class=structlog.stdlib.BoundLogger,
            context_class=dict,
            cache_logger_on_first_use=False,
        )
        with pytest.raises(HTTPException) as exc_info:
            sanitize_rich_text("<p>private text</p>")
    finally:
        if was_configured:
            structlog.configure(**previous_config)
        else:
            structlog.reset_defaults()

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == {
        "error": "text_processing_failed",
        "message": (
            "The text could not be processed. Remove unusual formatting and try again."
        ),
    }
    assert capture.entries == [
        {
            "event": "sanitization_failed",
            "log_level": "error",
            "error_type": "ValueError",
            "logger": "app.utils.sanitization",
        }
    ]


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("<!-->List<Q> text", "List<Q> text"),
        ("<!-->List<B> text", "List<B> text"),
        ("<!--->List<Q> text", "List<Q> text"),
        ("<!----!>List<Q> text", "List<Q> text"),
        ("<!-- note --!>List<Q> text", "List<Q> text"),
        ("<!---!>List<Q> text", ""),
        ("<!--a--!-->List<Q> text", "List<Q> text"),
    ],
)
def test_sanitize_rich_text_handles_html5_comment_closers(
    raw: str, expected: str
) -> None:
    assert sanitize_rich_text(raw) == expected


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("<!-->List<A>", "<!-->List&lt;A>"),
        ("<!--->List<A>", "<!--->List&lt;A>"),
        ("<!-- note --!>List<A>", "<!-- note --!>List&lt;A>"),
        ("<div title=<!--x><b>ok</b> List<B>", "<div title=<!--x><b>ok</b> List&lt;B>"),
    ],
)
def test_escape_text_angles_handles_html5_comment_closers(
    raw: str, expected: str
) -> None:
    assert escape_text_angles(raw) == expected


def test_sanitize_rich_text_unquoted_attribute_angle_does_not_open_comment() -> None:
    assert sanitize_rich_text("<div title=<!--x>List<B>hello") == "List<B>hello"


@pytest.mark.parametrize(
    "raw",
    [
        "<div title=<!--x\n\n>List<B>hello",
        '<div title="a<!--x"\n\n>List<B>hello',
        "<div title=a\n\n<!--x>List<B>hello",
    ],
)
def test_sanitize_rich_text_comment_marker_in_attribute_does_not_hide_blank_line(
    raw: str,
) -> None:
    assert "<b>" not in sanitize_rich_text(raw)
