"""Contracts for fail-closed browser assurance fixtures.

This check keeps the E2E harness from converting a missing mock response into a
green test.  An unhandled backend route must fail closed instead of fabricating
an apparently successful JSON response.
"""

from __future__ import annotations

import re
from pathlib import Path

from tests.helpers.comment_stripping import strip_js_comments

REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
E2E_ROOT = REPOSITORY_ROOT / "frontend" / "tests" / "e2e"

_IF_OPEN_RE = re.compile(r"\bif\s*\(")
_WS_BRACE_RE = re.compile(r"\s*\{")
_API_CATCHALL_COND_RE = re.compile(
    r"""\bnormPath\.(?:startsWith|includes)\(\s*["'`]api/["'`]\s*\)"""
)
_FULFILL_OPEN_RE = re.compile(r"\broute\.fulfill\s*\(\s*\{")
_JSON_STRINGIFY_OPEN_RE = re.compile(r"^JSON\.stringify\s*\(")
_KEY_RE = re.compile(
    r"""^(?:"([^"]+)"|'([^']+)'|([A-Za-z_$][\w$]*))\s*:(.*)$""",
    re.DOTALL,
)
_QUOTED_VALUE_RE = re.compile(r"""^(["'`])([^"'`\\]*)\1$""")


def _balanced_block(
    text: str,
    start: int,
    open_char: str,
    close_char: str,
) -> tuple[str, int]:
    depth = 1
    in_string: str | None = None
    escaped = False
    for pos in range(start, len(text)):
        char = text[pos]
        if in_string is not None:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == in_string:
                in_string = None
            continue
        if char in {"'", '"', "`"}:
            in_string = char
        elif char == open_char:
            depth += 1
        elif char == close_char:
            depth -= 1
            if depth == 0:
                return text[start:pos], pos + 1
    raise AssertionError(f"Unbalanced {open_char!r} starting at {start}")


def _brace_block(text: str, start: int) -> str:
    content, _ = _balanced_block(text, start, "{", "}")
    return content


def _paren_block(text: str, start: int) -> tuple[str, int]:
    return _balanced_block(text, start, "(", ")")


def _split_top_level(text: str, separator: str) -> list[str]:
    parts: list[str] = []
    start = 0
    in_string: str | None = None
    escaped = False
    brace_depth = 0
    paren_depth = 0
    bracket_depth = 0
    sep_len = len(separator)
    pos = 0
    length = len(text)
    while pos < length:
        char = text[pos]
        if in_string is not None:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == in_string:
                in_string = None
            pos += 1
            continue
        if char in {"'", '"', "`"}:
            in_string = char
        elif char == "{":
            brace_depth += 1
        elif char == "}":
            brace_depth -= 1
        elif char == "(":
            paren_depth += 1
        elif char == ")":
            paren_depth -= 1
        elif char == "[":
            bracket_depth += 1
        elif char == "]":
            bracket_depth -= 1
        elif (
            brace_depth == 0
            and paren_depth == 0
            and bracket_depth == 0
            and text[pos : pos + sep_len] == separator
        ):
            parts.append(text[start:pos])
            start = pos + sep_len
            pos += sep_len
            continue
        pos += 1
    parts.append(text[start:])
    return parts


def _strip_outer_parens(expr: str) -> str:
    cleaned = expr.strip()
    while cleaned.startswith("(") and cleaned.endswith(")"):
        inner, end = _paren_block(cleaned, 1)
        if end != len(cleaned):
            break
        cleaned = inner.strip()
    return cleaned


def _top_level_object_properties(body: str) -> dict[str, str]:
    properties: dict[str, str] = {}
    for entry in _split_top_level(body, ","):
        trimmed = entry.strip()
        if not trimmed:
            continue
        match = _KEY_RE.match(trimmed)
        if match is None:
            continue
        key = match.group(1) or match.group(2) or match.group(3)
        properties[key] = match.group(4).strip()
    return properties


def _unquote_literal(value: str) -> str | None:
    match = _QUOTED_VALUE_RE.match(value.strip())
    return match.group(2) if match is not None else None


def _is_api_catchall_condition(condition: str) -> bool:
    if _API_CATCHALL_COND_RE.search(condition):
        return True
    return any(
        _strip_outer_parens(part) == "isBackendRequest"
        for part in _split_top_level(condition, "||")
    )


def _find_catchall_ifs(source: str) -> list[tuple[str, str]]:
    matches: list[tuple[str, str]] = []
    for if_open in _IF_OPEN_RE.finditer(source):
        cond, cond_end = _paren_block(source, if_open.end())
        brace_open = _WS_BRACE_RE.match(source, cond_end)
        if brace_open is None:
            continue
        if _is_api_catchall_condition(cond):
            matches.append((cond, _brace_block(source, brace_open.end())))
    return matches


def _assert_fail_closed_api_catchall(source: str) -> None:
    active = strip_js_comments(source)
    catchalls = _find_catchall_ifs(active)
    assert catchalls, "Expected an active catch-all if block for unhandled API routes"

    for cond, body in catchalls[:-1]:
        assert not re.search(r"\bstatus\s*:\s*200\b", body), (
            f"Found active earlier API catch-all returning 200: {cond}"
        )

    _, catchall_body = catchalls[-1]
    assert not re.search(r"\bstatus\s*:\s*200\b", catchall_body)
    fulfill_match = _FULFILL_OPEN_RE.search(catchall_body)
    assert fulfill_match is not None, (
        "Expected catch-all if block to call route.fulfill({...})"
    )
    fulfill_body = _brace_block(catchall_body, fulfill_match.end())
    fulfill_props = _top_level_object_properties(fulfill_body)
    assert fulfill_props.get("status") == "501", (
        "Expected active catch-all route.fulfill to return top-level status: 501"
    )
    body_expr = fulfill_props.get("body", "")
    stringify_open = _JSON_STRINGIFY_OPEN_RE.match(body_expr)
    assert stringify_open is not None, (
        "Expected active catch-all route.fulfill body to call JSON.stringify({...})"
    )
    stringify_args, _ = _paren_block(body_expr, stringify_open.end())
    payload_expr = stringify_args.strip()
    assert payload_expr.startswith("{"), (
        "Expected JSON.stringify argument to be an object literal"
    )
    payload_props = _top_level_object_properties(_brace_block(payload_expr, 1))
    assert _unquote_literal(payload_props.get("detail", "")) == (
        "Unhandled E2E API mock route"
    ), 'Expected active catch-all detail to be "Unhandled E2E API mock route"'


def test_mock_api_does_not_return_success_for_unhandled_backend_routes() -> None:
    source = (E2E_ROOT / "utils" / "mockApi.ts").read_text(encoding="utf-8")
    _assert_fail_closed_api_catchall(source)
