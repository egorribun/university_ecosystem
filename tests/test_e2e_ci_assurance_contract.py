"""Contracts for fail-closed browser assurance fixtures.

This check keeps the E2E harness from converting a missing mock response into a
green test.  An unhandled backend route must fail closed instead of fabricating
an apparently successful JSON response.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
E2E_ROOT = REPOSITORY_ROOT / "frontend" / "tests" / "e2e"

_JS_TOKEN_RE = re.compile(
    r'"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'|`(?:\\.|[^`\\])*`|//[^\n]*|/\*[\s\S]*?\*/'
)
_API_CATCHALL_COND_RE = re.compile(
    r"""\bnormPath\.(?:startsWith|includes)\(\s*["'`]api/["'`]\s*\)"""
)
_FULFILL_OPEN_RE = re.compile(r"\broute\.fulfill\s*\(\s*\{")


def _strip_js_comments(source: str) -> str:
    def _replace(match: re.Match[str]) -> str:
        token = match.group(0)
        if token.startswith("//"):
            return ""
        if token.startswith("/*"):
            return " "
        return token

    return _JS_TOKEN_RE.sub(_replace, source)


def _matching_close(text: str, open_index: int, open_char: str, close_char: str) -> int:
    depth = 0
    quote: str | None = None
    escaped = False
    for index in range(open_index, len(text)):
        ch = text[index]
        if quote is not None:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in {'"', "'", "`"}:
            quote = ch
        elif ch == open_char:
            depth += 1
        elif ch == close_char:
            depth -= 1
            if depth == 0:
                return index
    raise AssertionError(f"Unbalanced {open_char}{close_char} starting at {open_index}")


def _iter_if_blocks(code: str) -> list[tuple[str, str]]:
    blocks: list[tuple[str, str]] = []
    quote: str | None = None
    escaped = False
    i = 0
    length = len(code)
    while i < length:
        ch = code[i]
        if quote is not None:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            i += 1
            continue
        if ch in {'"', "'", "`"}:
            quote = ch
            i += 1
            continue
        if (
            code.startswith("if", i)
            and (i == 0 or not (code[i - 1].isalnum() or code[i - 1] in {"_", "$"}))
            and (
                i + 2 < length
                and not (code[i + 2].isalnum() or code[i + 2] in {"_", "$"})
            )
        ):
            j = i + 2
            while j < length and code[j].isspace():
                j += 1
            if j < length and code[j] == "(":
                close_paren = _matching_close(code, j, "(", ")")
                cond = code[j + 1 : close_paren].strip()
                k = close_paren + 1
                while k < length and code[k].isspace():
                    k += 1
                if k < length and code[k] == "{":
                    close_brace = _matching_close(code, k, "{", "}")
                    body = code[k + 1 : close_brace]
                    blocks.append((cond, body))
                    i = close_brace + 1
                    continue
        i += 1
    return blocks


def _is_api_catchall_condition(cond: str) -> bool:
    if _API_CATCHALL_COND_RE.search(cond):
        return True
    branches = [part.strip().strip("()") for part in cond.split("||")]
    return "isBackendRequest" in branches


def _assert_fail_closed_api_catchall(source: str) -> None:
    active = _strip_js_comments(source)
    catchalls = [
        (cond, body)
        for cond, body in _iter_if_blocks(active)
        if _is_api_catchall_condition(cond)
    ]
    assert catchalls, "Expected an active catch-all if block for unhandled API routes"

    for earlier_cond, earlier_body in catchalls[:-1]:
        assert not re.search(r"\bstatus\s*:\s*200\b", earlier_body), (
            f"Found active earlier API catch-all returning 200: {earlier_cond}"
        )

    _catchall_cond, catchall_body = catchalls[-1]
    assert not re.search(r"\bstatus\s*:\s*200\b", catchall_body)
    fulfill_match = _FULFILL_OPEN_RE.search(catchall_body)
    assert fulfill_match is not None, (
        "Expected catch-all if block to call route.fulfill({...})"
    )
    open_brace = fulfill_match.end() - 1
    close_brace = _matching_close(catchall_body, open_brace, "{", "}")
    fulfill_body = catchall_body[open_brace + 1 : close_brace]
    assert re.search(r"\bstatus\s*:\s*501\b", fulfill_body), (
        "Expected active catch-all route.fulfill to return status: 501"
    )
    assert re.search(
        r"""\bdetail\s*:\s*["'`]Unhandled E2E API mock route["'`]""",
        fulfill_body,
    ), 'Expected active catch-all detail to be "Unhandled E2E API mock route"'


def test_mock_api_does_not_return_success_for_unhandled_backend_routes() -> None:
    source = (E2E_ROOT / "utils" / "mockApi.ts").read_text(encoding="utf-8")
    _assert_fail_closed_api_catchall(source)


def test_catchall_parser_rejects_commented_out_501_and_earlier_200() -> None:
    commented_status = """
    if (normPath.startsWith("api/") || normPath.startsWith("auth/")) {
      await route.fulfill({
        // status: 501,
        status: 200,
        body: JSON.stringify({ detail: "Unhandled E2E API mock route" }),
      })
      return
    }
    """
    commented_block = """
    /*
    if (normPath.startsWith("api/") || normPath.startsWith("auth/")) {
      await route.fulfill({
        status: 501,
        body: JSON.stringify({ detail: "Unhandled E2E API mock route" }),
      })
      return
    }
    */
    """
    earlier_200 = """
    if (normPath.startsWith("api/")) {
      await route.fulfill({ status: 200, body: "{}" })
      return
    }
    if (normPath.startsWith("api/") || normPath.startsWith("auth/")) {
      await route.fulfill({
        status: 501,
        body: JSON.stringify({ detail: "Unhandled E2E API mock route" }),
      })
      return
    }
    """
    with pytest.raises(AssertionError):
        _assert_fail_closed_api_catchall(commented_status)
    with pytest.raises(AssertionError):
        _assert_fail_closed_api_catchall(commented_block)
    with pytest.raises(AssertionError):
        _assert_fail_closed_api_catchall(earlier_200)
