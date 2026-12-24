from pathlib import Path

import pytest
import structlog
from fastapi import HTTPException
from structlog.testing import LogCapture, ReturnLogger

from app.utils import sanitization
from app.utils.sanitization import (
    sanitize_email,
    sanitize_filename,
    sanitize_html,
    sanitize_optional_text,
    sanitize_path,
    sanitize_rich_text,
    sanitize_url,
    strip_control_chars,
    truncate,
)


def test_sanitize_html_basic():
    assert sanitize_html("<script>alert(1)</script>hello") == "hello"
    assert sanitize_html("<b>bold</b>", allow_basic_tags=True) == "<b>bold</b>"
    assert sanitize_html("<b>bold</b>", allow_basic_tags=False) == "bold"
    assert sanitize_html(None) == ""


def test_sanitize_rich_text():
    html = '<p>Hello <a href="https://example.com" onclick="bad()">World</a></p><script>alert(1)</script>'
    sanitized = sanitize_rich_text(html)
    assert "<p>Hello " in sanitized
    assert 'href="https://example.com"' in sanitized
    assert "onclick" not in sanitized
    assert "script" not in sanitized
    assert 'rel="noopener noreferrer"' in sanitized
    assert sanitize_rich_text(None) == ""


def test_sanitize_filename():
    # NFKD normalization decomposes ë into e + combining diaeresis
    assert sanitize_filename("hello/world.txt") == "hello_world.txt"
    assert sanitize_filename("../etc/passwd") == "_etc_passwd"
    assert sanitize_filename('invalid:"*?<>|chars.txt') == "invalid_______chars.txt"
    assert sanitize_filename("") == "unnamed"


def test_sanitize_path():
    # Use a relative-to-root path that resolves consistently in the test environment
    base = Path("C:/safe_dir") if Path("C:/").exists() else Path("/safe_dir")
    # Wrap in Path to ensure same type for comparison
    assert sanitize_path("file.txt", base) == base / "file.txt"
    assert sanitize_path("../../etc/passwd", base) is None
    assert sanitize_path("/absolute/path", base) is None


def test_sanitize_email():
    assert sanitize_email("  User@Example.COM  ") == "user@example.com"
    assert sanitize_email(None) == ""


def test_sanitize_url():
    assert sanitize_url("https://google.com") == "https://google.com"
    assert sanitize_url("javascript:alert(1)") is None
    assert sanitize_url("https://127.0.0.1") is None
    assert sanitize_url("https://user:pass@google.com") is None
    assert sanitize_url("https://[::1]") is None
    assert sanitize_url("") is None


def test_strip_control_chars():
    assert strip_control_chars("hello\x00world\n") == "helloworld\n"
    assert strip_control_chars("") == ""


def test_truncate():
    assert truncate("1234567890", 5) == "12..."
    assert truncate("short", 10) == "short"


def test_sanitize_optional_text():
    assert sanitize_optional_text(None) is None
    assert sanitize_optional_text(b"bytes") == "bytes"
    assert sanitize_optional_text("   ") is None
    assert sanitize_optional_text(123) == "123"


def test_sanitize_rich_text_exceptions(monkeypatch):
    import nh3
    import pytest
    from fastapi import HTTPException

    def mock_clean(*args, **kwargs):
        raise Exception("nh3 fail")

    monkeypatch.setattr(nh3, "clean", mock_clean)
    with pytest.raises(HTTPException) as exc_info:
        sanitize_rich_text("<p>Hello</p>")
    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == "Invalid payload signature"


def test_sanitize_filename_max_length():
    assert sanitize_filename("hello.txt", max_length=3) == "hel"
    assert sanitize_filename("hellotxt", max_length=4) == "hell"


def test_sanitize_path_edge_cases(monkeypatch):
    from pathlib import Path

    base = Path("/safe_dir")
    assert sanitize_path("file\x00.txt", base) is None

    def mock_resolve(*args, **kwargs):
        raise OSError("mock resolve error")

    monkeypatch.setattr(Path, "resolve", mock_resolve)
    assert sanitize_path("file.txt", base) is None


def test_sanitize_url_edge_cases():
    # Empty netloc/hostname
    assert sanitize_url("https://:8080") is None
    # IDN homograph attack
    assert sanitize_url("https://привет.рф") is None
    # IDN homograph starting with xn-- (has cyrillic) must be blocked
    assert sanitize_url("https://xn--привет") is None
    # Punycode allowed
    assert (
        sanitize_url("https://xn--e1afmkfd.xn--p1ai") == "https://xn--e1afmkfd.xn--p1ai"
    )
    # Private / Local IP blocks
    assert sanitize_url("https://192.168.1.1") is None
    assert sanitize_url("https://10.0.0.1") is None
    assert sanitize_url("https://169.254.1.1") is None
    # Public IP allowed
    assert sanitize_url("https://8.8.8.8") == "https://8.8.8.8"
    # Value/UnicodeError
    assert sanitize_url("https://[invalid-ipv6-port") is None
    # Empty netloc branches
    assert sanitize_url("https:///path") is None
    assert sanitize_url("https:") is None


def test_rich_text_links_keep_their_allowed_attributes_and_schemes():
    link = (
        '<a href="https://example.com/a" title="Docs" target="_blank" hreflang="ru">'
        "go</a>"
    )

    assert sanitize_rich_text(link) == (
        '<a href="https://example.com/a" title="Docs" target="_blank"'
        ' rel="noopener noreferrer">go</a>'
    )
    assert sanitize_rich_text('<a href="mailto:a@example.com">m</a>') == (
        '<a rel="noopener noreferrer">m</a>'
    )
    assert sanitize_rich_text('<ol start="3"><li>y</li></ol>') == (
        "<ol><li>y</li></ol>"
    )


def test_inline_formatting_is_stripped_unless_it_is_asked_for():
    assert sanitize_html("<b>bold</b> <img src=x>text") == "bold text"


def test_rich_text_failure_is_refused_and_logged(monkeypatch):
    capture = LogCapture()

    def named_logger(name):
        return structlog.wrap_logger(
            ReturnLogger(),
            processors=[capture],
            wrapper_class=structlog.stdlib.BoundLogger,
            context_class=dict,
            cache_logger_on_first_use=False,
        ).bind(logger=name)

    def broken(*args, **kwargs):
        raise ValueError("parser broke")

    monkeypatch.setattr(structlog, "get_logger", named_logger)
    monkeypatch.setattr(sanitization.nh3, "clean", broken)

    with pytest.raises(HTTPException) as refused:
        sanitize_rich_text("<p>text</p>")

    assert (refused.value.status_code, refused.value.detail) == (
        400,
        "Invalid payload signature",
    )
    assert capture.entries == [
        {
            "logger": "app.utils.sanitization",
            "event": "sanitization_failed",
            "log_level": "error",
            "error": "parser broke",
            "exc_info": True,
        }
    ]


@pytest.mark.parametrize(
    ("name", "max_length", "expected"),
    [
        ("Xerox X.txt", 255, "Xerox X.txt"),
        ("...hidden", 255, "hidden"),
        ("a..b...c", 255, "a.b.c"),
        ("abc.def.txt", 9, "abc.d.txt"),
        ("abcdefgh.txt", 8, "abcd.txt"),
        ("abc.txt", 5, "a.txt"),
        ("abc.txt", 4, "abc."),
        ("abcdefgh", 3, "abc"),
    ],
)
def test_filename_is_made_safe_and_cut_before_its_extension(name, max_length, expected):
    assert sanitize_filename(name, max_length=max_length) == expected


@pytest.mark.parametrize("scheme", ["javascript:", "data:", "vbscript:", "file:"])
@pytest.mark.parametrize("upper", [False, True], ids=["lower", "upper"])
def test_url_carrying_a_script_scheme_anywhere_is_refused(scheme, upper):
    carried = scheme.upper() if upper else scheme

    assert sanitize_url(f"https://example.com/go?next={carried}x") is None


@pytest.mark.parametrize(
    "url",
    [
        "https://[4000::1]/reserved",
        "https://10.0.0.1",
        "https://169.254.1.1",
        "https://224.0.0.1",
        "https://0.0.0.0",
        "https://localhost:8443",
        "ftp://example.com",
        "https:///path",
        "https://пример.рф",
    ],
)
def test_url_to_an_unsafe_or_unusable_target_is_refused(url):
    assert sanitize_url(url) is None


def test_public_addresses_are_accepted():
    for url in ("https://8.8.8.8/x", "http://[2001:4860:4860::8888]/"):
        assert sanitize_url(f"  {url} ") == url


class _Printed:
    def __init__(self, text):
        self.text = text

    def __str__(self):
        return self.text


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (_Printed("shown"), "shown"),
        (_Printed("   "), None),
        (bytearray(b"raw"), "raw"),
        (b"ok\xff", "ok"),
        (b"  ", None),
        (" kept ", " kept "),
    ],
    ids=["object", "blank-object", "bytearray", "broken-bytes", "blank-bytes", "text"],
)
def test_optional_text_is_text_or_nothing(value, expected):
    assert sanitize_optional_text(value) == expected
