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

_CATCHALL_IF_RE = re.compile(r"\bif\s*\((?P<cond>(?:[^()]|\([^()]*\))*)\)\s*\{")
_API_CATCHALL_COND_RE = re.compile(
    r"""\bnormPath\.(?:startsWith|includes)\(\s*["'`]api/["'`]\s*\)"""
)
_FULFILL_OPEN_RE = re.compile(r"\broute\.fulfill\s*\(\s*\{")


def _brace_block(text: str, start: int) -> str:
    depth = 1
    for pos in range(start, len(text)):
        if text[pos] == "{":
            depth += 1
        elif text[pos] == "}":
            depth -= 1
            if depth == 0:
                return text[start:pos]
    raise AssertionError(f"Unbalanced brace starting at {start}")


def _assert_fail_closed_api_catchall(source: str) -> None:
    active = strip_js_comments(source)
    catchalls = [
        match
        for match in _CATCHALL_IF_RE.finditer(active)
        if _API_CATCHALL_COND_RE.search(match.group("cond"))
        or "isBackendRequest"
        in [part.strip().strip("()") for part in match.group("cond").split("||")]
    ]
    assert catchalls, "Expected an active catch-all if block for unhandled API routes"

    for earlier in catchalls[:-1]:
        assert not re.search(
            r"\bstatus\s*:\s*200\b", _brace_block(active, earlier.end())
        ), f"Found active earlier API catch-all returning 200: {earlier.group('cond')}"

    catchall_body = _brace_block(active, catchalls[-1].end())
    assert not re.search(r"\bstatus\s*:\s*200\b", catchall_body)
    fulfill_match = _FULFILL_OPEN_RE.search(catchall_body)
    assert fulfill_match is not None, (
        "Expected catch-all if block to call route.fulfill({...})"
    )
    fulfill_body = _brace_block(catchall_body, fulfill_match.end())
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
