"""Production regressions for security-sensitive Caddy routing invariants.

Caddy `handle /path/*` blocks are MUTUALLY EXCLUSIVE and matched in
DECLARATION ORDER (per Caddy 2.x docs). Three exception routes MUST appear
BEFORE the general `handle /ws/*` block:

1. `handle /ws/ticket { reverse_proxy gateway:8080 }`.
   /ws/ticket is an HTTP POST endpoint on backend (issues OTT for
   WS upgrade per RZ--01 + app/api/ws/ticket.py), NOT a WS upgrade.
   ws-hub Go service has no /ticket route. Without this exception,
   POST /ws/ticket → ws-hub:8081 → 404 → chat WS flow breaks.

2. `handle /ws/chat* { rewrite * /ws; reverse_proxy ws-hub:8081 }`.
   Frontend constructs `/ws/chat?ticket=<hex>`
   but ws-hub Go service serves WS at plain `/ws` (Go net/http
   Handle("/ws", ...) matches exact only — no trailing slash).
   Rewrite translates the frontend URL to ws-hub's canonical path.

3. `handle /.well-known/* { reverse_proxy backend:8000 }`.
   This keeps the JWKS endpoint (/.well-known/jwks.json) reachable from
   external clients per RFC 8615.

Together these tests protect OTT acquisition, chat WebSocket upgrades, and
public JWKS discovery whenever Caddy route ordering changes.
"""

from __future__ import annotations

import re
import subprocess
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from tests import test_caddy_emitted_log_redaction_docker as proof
from tests.helpers.comment_stripping import strip_hash_comments

REPO_ROOT = Path(__file__).resolve().parent.parent
CADDYFILE = REPO_ROOT / "infrastructure" / "Caddyfile"


def _read_caddyfile() -> str:
    """Read the dev-compose-mounted Caddyfile. Returns full text content."""
    assert CADDYFILE.exists(), f"Expected Caddyfile at {CADDYFILE}"
    return CADDYFILE.read_text(encoding="utf-8")


def _uncommented_lines(content: str) -> list[str]:
    return [line.strip() for line in strip_hash_comments(content).splitlines()]


def _site_block(content: str, site_header: str = ":80") -> str:
    """Return active (uncommented) lines inside the named Caddy site block."""
    lines = _uncommented_lines(content)
    header_rx = re.compile(rf"^{re.escape(site_header)}\s*\{{$")
    for start, line in enumerate(lines):
        if header_rx.match(line):
            depth = line.count("{") - line.count("}")
            body: list[str] = []
            for current in lines[start + 1 :]:
                depth += current.count("{") - current.count("}")
                if depth == 0:
                    return "\n".join(body)
                body.append(current)
            raise AssertionError(f"Site block {site_header!r} is unterminated")
    raise AssertionError(f"Site block {site_header!r} not found in Caddyfile")


def _line_of(content: str, pattern: str) -> int:
    """Return the 1-indexed line number of the FIRST active match of pattern.
    Blank and '#'-comment lines are ignored; raises AssertionError if absent."""
    rx = re.compile(pattern)
    for idx, line in enumerate(content.splitlines(), start=1):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if rx.search(line):
            return idx
    raise AssertionError(f"Pattern {pattern!r} not found in Caddyfile")


def _assert_ws_ticket_route(content: str) -> None:
    site = _site_block(content)
    assert re.search(
        r"handle\s+/ws/ticket\s*\{[^}]*reverse_proxy\s+gateway:8080",
        site,
        re.DOTALL,
    ), "W173 SW1 Fix A regression: /ws/ticket must route to gateway:8080"


def test_ws_ticket_handle_exists_and_routes_to_gateway() -> None:
    """Fix A: handle /ws/ticket → gateway:8080 must exist."""
    _assert_ws_ticket_route(_read_caddyfile())


def test_ws_chat_handle_exists_with_rewrite_to_ws_hub() -> None:
    """A: handle /ws/chat* { rewrite * /ws; reverse_proxy ws-hub:8081 }."""
    site = _site_block(_read_caddyfile())
    # Use DOTALL so . matches newlines inside the handle block
    assert re.search(
        r"handle\s+/ws/chat\*\s*\{[^}]*rewrite\s+\*\s+/ws[^}]*reverse_proxy\s+ws-hub:8081",
        site,
        re.DOTALL,
    ), (
        "W173 polish-v1 Fix A regression: /ws/chat* must rewrite to /ws + proxy to ws-hub:8081"
    )


def test_well_known_handle_exists_and_routes_to_backend() -> None:
    """C: handle /.well-known/* → backend:8000."""
    site = _site_block(_read_caddyfile())
    assert re.search(
        r"handle\s+/\.well-known/\*\s*\{[^}]*reverse_proxy\s+backend:8000",
        site,
        re.DOTALL,
    ), (
        "W173 polish-v1 Fix C regression: /.well-known/* must route to backend:8000 (JWKS)"
    )


def test_general_ws_block_routes_to_ws_hub() -> None:
    """Sanity: the general /ws/* block (after exceptions) routes to ws-hub:8081."""
    site = _site_block(_read_caddyfile())
    assert re.search(
        r"handle\s+/ws/\*\s*\{[^}]*reverse_proxy\s+ws-hub:8081",
        site,
        re.DOTALL,
    ), "General /ws/* must route to ws-hub:8081"


def test_s3_proxy_allows_only_public_media_prefixes() -> None:
    """Only public media prefixes reach S3; unknown/private keys fail closed.

    Caddy sorts top-level ``handle`` before ``respond`` regardless of source
    order, so the deny must be inside the ordered storage route.
    """
    for relative_path in ("infrastructure/Caddyfile", "services/caddy/Caddyfile"):
        content = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
        assert re.search(
            r"handle\s+/storage/\*\s*\{\s*"
            r"@non_public_storage\s*\{\s*not\s*\{\s*"
            r"method\s+GET\s+HEAD\s+path\s+"
            r"/storage/uploads/avatars/\*\s+/storage/uploads/covers/\*\s+"
            r"/storage/uploads/news_images/\*\s+"
            r"/storage/uploads/story_covers/\*\s+"
            r"/storage/uploads/tmp/event_images/\*\s*\}\s*\}\s*"
            r"route\s*\{\s*respond\s+@non_public_storage\s+404\s*"
            r"uri\s+strip_prefix\s+/storage\s*"
            # The upstream carries only the empty-by-default production TLS hook.
            r"reverse_proxy\s+minio:9000\s*\{\s*"
            r"transport\s+http\s*\{\s*\{\$STORAGE_UPSTREAM_TLS\}\s*\}\s*\}"
            r"\s*\}\s*\}",
            content,
        ), f"Public S3 allowlist must precede proxy in {relative_path}"


def _caddy_uri_filter_blocks(content: str) -> list[list[tuple[str, str]]]:
    """Read configured sequential URI redactors for static contract checks."""
    blocks = re.findall(
        r"request>uri\s+multi_regexp\s*\{(.*?)(?=\n[ \t]*\})",
        content,
        re.DOTALL,
    )
    assert len(blocks) == 2, "Expected separate runtime-error and access URI filters"
    parsed = [
        re.findall(r"^\s*regexp\s+(\S+)\s+(\S+)\s*$", block, re.MULTILINE)
        for block in blocks
    ]
    assert all(len(operations) == 17 for operations in parsed)
    return parsed


def _apply_caddy_uri_filter(operations: list[tuple[str, str]], uri: str) -> str:
    """Apply the RE2-compatible rules as a static config test, not a Caddy proof."""
    result = uri
    for pattern, replacement in operations:
        python_replacement = re.sub(
            r"\$\{(\d+)\}",
            lambda match: rf"\g<{match.group(1)}>",
            replacement,
        )
        result = re.sub(pattern, python_replacement, result)
    return result


def _one_encoded_character(word: str, index: int) -> str:
    char = word[index]
    return f"{word[:index]}%{ord(char):02x}{word[index + 1 :]}"


def _one_encoded_uppercase_character(word: str, index: int) -> str:
    char = word[index].upper()
    return f"{word[:index]}%{ord(char):02x}{word[index + 1 :]}"


def test_reset_password_uri_filter_covers_encoded_route_characters_and_separators() -> (
    None
):
    """Configured rules must hide reset tokens across supported URL spellings."""
    from uuid import uuid4

    marker = f"audit-redaction-{uuid4().hex}"
    encoded_routes = [
        _one_encoded_character("reset-password", index)
        for index in range(len("reset-password"))
    ]
    route_paths = [
        f"/reset-password/{marker}",
        f"/app/reset-password/{marker}",
        *(f"/app/{route}/{marker}" for route in encoded_routes),
        f"/app/%2f%72eset-password%2f{marker}",
        f"/app\\reset-password\\{marker}",
        f"/app%5creset-password%5c{marker}",
        f"/app\\reset-password%5c{marker}",
        f"/app%5creset-password\\{marker}",
        f"\\app\\reset-password\\{marker}",
        f"/reset-password//{marker}",
        f"/reset-password/%2F/{marker}",
        f"/reset-password%2/{marker}",
        f"/app/reset-password?token={marker}",
    ]
    for relative_path in ("infrastructure/Caddyfile", "services/caddy/Caddyfile"):
        content = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
        for operations in _caddy_uri_filter_blocks(content):
            for uri in route_paths:
                assert marker not in _apply_caddy_uri_filter(operations, uri), (
                    f"Reset marker leaked for {uri!r} in {relative_path}"
                )


def test_query_uri_filter_redacts_each_encoded_credential_key_character() -> None:
    """Configured rules redact known query credentials despite malformed siblings."""
    from uuid import uuid4

    marker = f"audit-redaction-{uuid4().hex}"
    cases: list[tuple[str, str]] = []
    names = ("token", "ticket", "code", "password", "state")
    for name in (*names, "q", "search", "query", "full_name", "location", "loc"):
        variants = [_one_encoded_character(name, index) for index in range(len(name))]
        variants.append("".join(f"%{ord(char):02x}" for char in name))
        for encoded_name in variants:
            uri = f"/dashboard?tab=calendar&{encoded_name}={marker}&theme=dark&bad=%2"
            expected = f"/dashboard?tab=calendar&{name}=REDACTED&theme=dark&bad=%2"
            cases.append((uri, expected))
    cases.extend(
        (
            (
                f"/ws/chat?token={marker}&token={marker}",
                "/ws/chat?token=REDACTED&token=REDACTED",
            ),
            (
                f"/dashboard?not_token={marker}&tab=calendar",
                f"/dashboard?not_token={marker}&tab=calendar",
            ),
        )
    )
    for relative_path in ("infrastructure/Caddyfile", "services/caddy/Caddyfile"):
        content = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
        for operations in _caddy_uri_filter_blocks(content):
            for uri, expected in cases:
                assert _apply_caddy_uri_filter(operations, uri) == expected, (
                    f"Unexpected query redaction for {uri!r} in {relative_path}"
                )


def test_uri_filter_preserves_ordinary_non_reset_diagnostics() -> None:
    """Ordinary navigation URIs and similarly named non-reset routes stay useful."""
    from uuid import uuid4

    marker = f"ordinary-uri-{uuid4().hex}"
    safe_uris = (
        f"/dashboard?tab=events&marker={marker}",
        f"/reset-password-help/{marker}?tab=events",
        f"/dashboard?tab=events&state_hint={marker}",
    )
    for relative_path in ("infrastructure/Caddyfile", "services/caddy/Caddyfile"):
        content = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
        for operations in _caddy_uri_filter_blocks(content):
            for uri in safe_uris:
                assert _apply_caddy_uri_filter(operations, uri) == uri


def test_tls_edge_sets_the_shared_browser_security_headers() -> None:
    """The public TLS edge must protect frontend SSR and proxied responses."""
    content = (REPO_ROOT / "services" / "caddy" / "Caddyfile").read_text(
        encoding="utf-8"
    )
    _global_options, separator, site_config = content.partition("\n}\n")
    assert separator, "Expected the TLS site after Caddy's global options"

    required_headers = (
        r"^\s*header\s+X-Content-Type-Options\s+nosniff\s*$",
        r"^\s*header\s+X-Frame-Options\s+DENY\s*$",
        r'^\s*header\s+X-XSS-Protection\s+"0"\s*$',
        r"^\s*header\s+>Referrer-Policy\s+no-referrer\s*$",
    )
    for pattern in required_headers:
        assert re.search(pattern, site_config, re.MULTILINE), (
            f"TLS Caddy site is missing required browser security header matching {pattern!r}"
        )

    for relative_path in ("services/caddy/Caddyfile", "infrastructure/Caddyfile"):
        edge_config = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
        assert re.search(
            r"^\s*header\s+>Referrer-Policy\s+no-referrer\s*$",
            edge_config,
            re.MULTILINE,
        ), f"{relative_path} must not override the reset page's no-referrer policy"

    assert re.search(
        r'^\s*header\s+Strict-Transport-Security\s+"max-age=31536000; includeSubDomains; preload"\s*$',
        site_config,
        re.MULTILINE,
    ), "TLS Caddy site must retain its HSTS policy"


@pytest.mark.parametrize(
    "relative_path", ["services/caddy/Caddyfile", "infrastructure/Caddyfile"]
)
def test_edges_reject_trace_track_and_connect_before_any_route(
    relative_path: str,
) -> None:
    """No route may echo TRACE requests or reach Node SSR with them.

    Fetch cannot represent CONNECT, TRACE or TRACK, so Node SSR answered 500,
    and a TRACE echo through the proxy chain discloses the proxies (ZAP 40025).
    """
    content = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
    matcher = _line_of(
        content, r"^\s*@unsupported_method\s+method\s+TRACE\s+TRACK\s+CONNECT\s*$"
    )
    handler = _line_of(content, r"^\s*handle\s+@unsupported_method\s*\{\s*$")
    block = content.splitlines()[handler : handler + 3]
    assert [line.strip() for line in block] == [
        'header Allow "GET, HEAD, OPTIONS, POST, PUT, PATCH, DELETE"',
        "respond 405",
        "}",
    ]
    first_route = _line_of(content, r"^\s*handle(?:_path)?\s+/")
    assert matcher < handler < first_route, (
        f"{relative_path} must reject unsupported methods before its first route"
    )


@pytest.mark.parametrize(
    ("relative_path", "patterns"),
    [
        (
            "services/caddy/Caddyfile",
            (r"^\s*header\s+-Server\s*$", r"^\s*header\s+-Via\s*$"),
        ),
        ("infrastructure/Caddyfile", (r"^\s*-Server\s*$", r"^\s*-Via\s*$")),
    ],
)
def test_edges_do_not_fingerprint_the_proxy(
    relative_path: str, patterns: tuple[str, str]
) -> None:
    """Responses carry neither Server nor the Via header Caddy adds."""
    content = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
    for pattern in patterns:
        assert re.search(pattern, content, re.MULTILINE), (
            f"{relative_path} must remove the header matching {pattern!r}"
        )


def test_ws_ticket_precedes_general_ws_block() -> None:
    """Critical invariant: /ws/ticket exception MUST appear BEFORE /ws/*.

    Caddy matches handle blocks in declaration order; if /ws/* came
    first, /ws/ticket would never match (routed to ws-hub → 404).
    """
    site = _site_block(_read_caddyfile())
    ticket_line = _line_of(site, r"handle\s+/ws/ticket")
    general_ws_line = _line_of(site, r"handle\s+/ws/\*")
    assert ticket_line < general_ws_line, (
        f"W173 SW1 invariant violated: /ws/ticket (line {ticket_line}) must "
        f"appear BEFORE /ws/* (line {general_ws_line})"
    )


def test_ws_chat_precedes_general_ws_block() -> None:
    """/ws/chat* must appear BEFORE /ws/*."""
    site = _site_block(_read_caddyfile())
    chat_line = _line_of(site, r"handle\s+/ws/chat\*")
    general_ws_line = _line_of(site, r"handle\s+/ws/\*")
    assert chat_line < general_ws_line, (
        f"W173 polish-v1 invariant violated: /ws/chat* (line {chat_line}) must "
        f"appear BEFORE /ws/* (line {general_ws_line})"
    )


def test_caddy_uri_redaction_rules_keep_path_first_and_sensitive_keys_ordered() -> None:
    """Both log filters redact reset paths before each known query credential."""
    expected_replacements = (
        "${1}token=REDACTED",
        "${1}ticket=REDACTED",
        "${1}code=REDACTED",
        "${1}password=REDACTED",
        "${1}state=REDACTED",
        "${1}q=REDACTED",
        "${1}search=REDACTED",
        "${1}query=REDACTED",
        "${1}full_name=REDACTED",
        "${1}location=REDACTED",
        "${1}loc=REDACTED",
        "${1}legacy-token=REDACTED",
    )
    # One rule for every search parameter inside an encoded return address.
    encoded_rule = (
        "(?i)((?:[?&]|%(?:25){0,3}(?:3f|26))(?:"
        "(?:q|%(?:25){0,3}(?:71|51))"
        "|(?:s|%(?:25){0,3}(?:73|53))(?:e|%(?:25){0,3}(?:65|45))"
        "(?:a|%(?:25){0,3}(?:61|41))(?:r|%(?:25){0,3}(?:72|52))"
        "(?:c|%(?:25){0,3}(?:63|43))(?:h|%(?:25){0,3}(?:68|48))"
        "|(?:q|%(?:25){0,3}(?:71|51))(?:u|%(?:25){0,3}(?:75|55))"
        "(?:e|%(?:25){0,3}(?:65|45))(?:r|%(?:25){0,3}(?:72|52))"
        "(?:y|%(?:25){0,3}(?:79|59))"
        "|(?:f|%(?:25){0,3}(?:66|46))(?:u|%(?:25){0,3}(?:75|55))"
        "(?:l|%(?:25){0,3}(?:6c|4c))(?:l|%(?:25){0,3}(?:6c|4c))"
        "(?:_|%(?:25){0,3}5f)(?:n|%(?:25){0,3}(?:6e|4e))"
        "(?:a|%(?:25){0,3}(?:61|41))(?:m|%(?:25){0,3}(?:6d|4d))"
        "(?:e|%(?:25){0,3}(?:65|45))"
        "|(?:l|%(?:25){0,3}(?:6c|4c))(?:o|%(?:25){0,3}(?:6f|4f))"
        "(?:c|%(?:25){0,3}(?:63|43))(?:a|%(?:25){0,3}(?:61|41))"
        "(?:t|%(?:25){0,3}(?:74|54))(?:i|%(?:25){0,3}(?:69|49))"
        "(?:o|%(?:25){0,3}(?:6f|4f))(?:n|%(?:25){0,3}(?:6e|4e))"
        "|(?:l|%(?:25){0,3}(?:6c|4c))(?:o|%(?:25){0,3}(?:6f|4f))"
        "(?:c|%(?:25){0,3}(?:63|43))"
        ")(?:%(?:25){0,3}3d|=))(?:[^&#%]|%[^2&#]|%2[^36&#])*",
        "${1}REDACTED",
    )
    # Two rules for the credentials there: Caddy limits the length of a pattern.
    encoded_token_rule = (
        "(?i)((?:[?&](?:#|%(?:25){0,3}23)?"
        "|%(?:25){0,3}(?:(?:3f|26)(?:#|%(?:25){0,3}23)?|23))(?:"
        "(?:t|%(?:25){0,3}(?:74|54))(?:o|%(?:25){0,3}(?:6f|4f))"
        "(?:k|%(?:25){0,3}(?:6b|4b))(?:e|%(?:25){0,3}(?:65|45))"
        "(?:n|%(?:25){0,3}(?:6e|4e))"
        "|(?:t|%(?:25){0,3}(?:74|54))(?:i|%(?:25){0,3}(?:69|49))"
        "(?:c|%(?:25){0,3}(?:63|43))(?:k|%(?:25){0,3}(?:6b|4b))"
        "(?:e|%(?:25){0,3}(?:65|45))(?:t|%(?:25){0,3}(?:74|54))"
        "|(?:c|%(?:25){0,3}(?:63|43))(?:o|%(?:25){0,3}(?:6f|4f))"
        "(?:d|%(?:25){0,3}(?:64|44))(?:e|%(?:25){0,3}(?:65|45))"
        ")(?:%(?:25){0,3}3d|=))(?:[^&#%]|%[^2&#]|%2[^36&#])*",
        "${1}REDACTED",
    )
    encoded_password_rule = (
        "(?i)((?:[?&](?:#|%(?:25){0,3}23)?"
        "|%(?:25){0,3}(?:(?:3f|26)(?:#|%(?:25){0,3}23)?|23))(?:"
        "(?:p|%(?:25){0,3}(?:70|50))(?:a|%(?:25){0,3}(?:61|41))"
        "(?:s|%(?:25){0,3}(?:73|53))(?:s|%(?:25){0,3}(?:73|53))"
        "(?:w|%(?:25){0,3}(?:77|57))(?:o|%(?:25){0,3}(?:6f|4f))"
        "(?:r|%(?:25){0,3}(?:72|52))(?:d|%(?:25){0,3}(?:64|44))"
        "|(?:s|%(?:25){0,3}(?:73|53))(?:t|%(?:25){0,3}(?:74|54))"
        "(?:a|%(?:25){0,3}(?:61|41))(?:t|%(?:25){0,3}(?:74|54))"
        "(?:e|%(?:25){0,3}(?:65|45))"
        "|(?:l|%(?:25){0,3}(?:6c|4c))(?:e|%(?:25){0,3}(?:65|45))"
        "(?:g|%(?:25){0,3}(?:67|47))(?:a|%(?:25){0,3}(?:61|41))"
        "(?:c|%(?:25){0,3}(?:63|43))(?:y|%(?:25){0,3}(?:79|59))"
        "(?:-|%(?:25){0,3}2d)"
        "(?:t|%(?:25){0,3}(?:74|54))(?:o|%(?:25){0,3}(?:6f|4f))"
        "(?:k|%(?:25){0,3}(?:6b|4b))(?:e|%(?:25){0,3}(?:65|45))"
        "(?:n|%(?:25){0,3}(?:6e|4e))"
        ")(?:%(?:25){0,3}3d|=))(?:[^&#%]|%[^2&#]|%2[^36&#])*",
        "${1}REDACTED",
    )
    encoded_reset_path_rule = (
        "(?i)((?:=|%(?:25){0,3}3d|\\?|%(?:25){0,3}3f|&|%(?:25){0,3}26"
        "|/|%(?:25){0,3}2f|\\x5c|%(?:25){0,3}5c)"
        "(?:r|%(?:25){0,3}(?:72|52))(?:e|%(?:25){0,3}(?:65|45))"
        "(?:s|%(?:25){0,3}(?:73|53))(?:e|%(?:25){0,3}(?:65|45))"
        "(?:t|%(?:25){0,3}(?:74|54))(?:-|%(?:25){0,3}2d)"
        "(?:p|%(?:25){0,3}(?:70|50))(?:a|%(?:25){0,3}(?:61|41))"
        "(?:s|%(?:25){0,3}(?:73|53))(?:s|%(?:25){0,3}(?:73|53))"
        "(?:w|%(?:25){0,3}(?:77|57))(?:o|%(?:25){0,3}(?:6f|4f))"
        "(?:r|%(?:25){0,3}(?:72|52))(?:d|%(?:25){0,3}(?:64|44))"
        "(?:/|%(?:25){0,3}2f|\\x5c|%(?:25){0,3}5c))"
        "(?:[^&#%]|%[^2&#]|%2[^36&#])*",
        "${1}REDACTED",
    )
    for relative_path in ("infrastructure/Caddyfile", "services/caddy/Caddyfile"):
        content = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
        for operations in _caddy_uri_filter_blocks(content):
            path_pattern, path_replacement = operations[0]
            assert path_pattern.startswith("(?i)^")
            assert path_replacement == "[REDACTED]"

            # Caddy refuses to start with a pattern above 1000 characters.
            assert all(len(pattern) <= 1000 for pattern, _ in operations)

            assert operations[-4] == encoded_rule
            assert operations[-3] == encoded_token_rule
            assert operations[-2] == encoded_password_rule
            assert operations[-1] == encoded_reset_path_rule
            query_operations = operations[1:-4]
            assert (
                tuple(replacement for _, replacement in query_operations)
                == expected_replacements
            )
            for pattern, _replacement in query_operations:
                assert pattern.startswith("(?i)([?&])")
                assert pattern.endswith("=[^&]*")


EDGE_CADDYFILES = ("infrastructure/Caddyfile", "services/caddy/Caddyfile")


def _squashed_caddyfile(relative_path: str) -> str:
    """Return the Caddyfile with every whitespace run collapsed to one space."""
    return " ".join((REPO_ROOT / relative_path).read_text(encoding="utf-8").split())


def test_oauth_callback_uri_redacts_code_and_state_in_access_logs() -> None:
    """OAuth callback code and state never persist as URI diagnostics."""
    from uuid import uuid4

    marker = f"oauth-redaction-{uuid4().hex}"
    path = "/api/v1/oauth/callback"
    cases = (
        (
            f"{path}?code={marker}&state={marker}&scope=user-read",
            f"{path}?code=REDACTED&state=REDACTED&scope=user-read",
        ),
        (
            f"{path}?%63ode={marker}&%73%74%61%74%65={marker}",
            f"{path}?code=REDACTED&state=REDACTED",
        ),
    )
    for relative_path in EDGE_CADDYFILES:
        content = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
        for operations in _caddy_uri_filter_blocks(content):
            for uri, expected in cases:
                assert _apply_caddy_uri_filter(operations, uri) == expected, (
                    f"OAuth callback parameters leaked for {uri!r} in {relative_path}"
                )


def test_search_text_is_redacted_from_access_log_uris() -> None:
    """What a user types into search (names, chat titles) never reaches the logs."""
    from uuid import uuid4

    marker = f"search-text-{uuid4().hex}"
    path = "/api/v1/search"
    cases = (
        (f"{path}?q={marker}", f"{path}?q=REDACTED"),
        (f"{path}?type=all&q={marker}+{marker}", f"{path}?type=all&q=REDACTED"),
        (f"{path}?Q={marker}&limit=5", f"{path}?q=REDACTED&limit=5"),
        (f"{path}?Search={marker}&page=2", f"{path}?search=REDACTED&page=2"),
        (f"/api/v1/news/search?query={marker}", "/api/v1/news/search?query=REDACTED"),
        (
            f"/api/v1/users?role=any&full_name={marker}%20{marker}",
            "/api/v1/users?role=any&full_name=REDACTED",
        ),
        (
            f"/api/v1/events?Location={marker}&loc={marker}",
            "/api/v1/events?location=REDACTED&loc=REDACTED",
        ),
        (
            f"/login?redirect=%2Fnews%3Fq%3DO%2527{marker}%2526b%26page%3D2",
            "/login?redirect=%2Fnews%3Fq%3DREDACTED%26page%3D2",
        ),
        (
            f"/login?redirect=%2fnews%3fpage%3d2%26full_name%3d{marker}+p%23a",
            "/login?redirect=%2fnews%3fpage%3d2%26full_name%3dREDACTED%23a",
        ),
        # A return address encoded twice and four times over.
        (
            f"/login?redirect=%252Fnews%253Fq%253D{marker}%252526b%2526page%253D2",
            "/login?redirect=%252Fnews%253Fq%253DREDACTED",
        ),
        (
            f"/login?redirect=%2525252Fnews%2525253Floc%2525253D{marker}%26page%3D2",
            "/login?redirect=%2525252Fnews%2525253Floc%2525253DREDACTED%26page%3D2",
        ),
        # The "=" may have stayed as it is inside a return address.
        (
            f"/login?redirect=%2Fnews%3Fq={marker}%26page%3D2",
            "/login?redirect=%2Fnews%3Fq=REDACTED%26page%3D2",
        ),
        (f"{path}?seq=7&faq=open", f"{path}?seq=7&faq=open"),
        (
            f"{path}?research=a&subquery=b&nickname=c",
            f"{path}?research=a&subquery=b&nickname=c",
        ),
    )
    for relative_path in EDGE_CADDYFILES:
        content = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
        for operations in _caddy_uri_filter_blocks(content):
            for uri, expected in cases:
                assert _apply_caddy_uri_filter(operations, uri) == expected, (
                    f"Search text leaked for {uri!r} in {relative_path}"
                )


@pytest.mark.parametrize("relative_path", EDGE_CADDYFILES)
@pytest.mark.parametrize(
    "uri_template",
    [
        "/login?redirect=%2Fws%2Fchat%3Fticket%3D{first}",
        "/login?redirect=%2Freset-password%2F{first}",
        "/other?legacy-token={first}",
        "/other?%23legacy-token={first}",
        "/login?redirect=%2Fauth%2Fcallback%3Fcode%3D{first}%26state%3D{second}",
        "/login?redirect=%2Freset%3Ftoken%3D{first}",
        "/login?next=%2Fsettings%3Ftab%3Dsecurity%26password%3D{first}",
        "/login?next=%2Fauth%2Fcallback%3Fok%3D1%26state%3D{first}",
        "/login?redirect=%2Freset%3Fok%3D1%26legacy-token%3D{first}",
    ],
)
def test_uri_filter_redacts_nested_and_legacy_token_parameters(
    relative_path: str,
    uri_template: str,
) -> None:
    """Configured rules redact nested redirect credentials and legacy token keys."""
    from uuid import uuid4

    first = f"diag-{uuid4().hex}"
    second = f"diag-alt-{uuid4().hex}"
    uri = uri_template.format(first=first, second=second)
    expected_removed = [first]
    if "{second}" in uri_template:
        expected_removed.append(second)
    content = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
    for operations in _caddy_uri_filter_blocks(content):
        filtered = _apply_caddy_uri_filter(operations, uri)
        for marker in expected_removed:
            assert marker not in filtered, (
                f"Credential marker leaked for {uri!r} in {relative_path}"
            )


@pytest.mark.parametrize("relative_path", EDGE_CADDYFILES)
def test_uri_filter_preserves_safe_navigation_and_redirect_uris(
    relative_path: str,
) -> None:
    """Non-sensitive routes and encoded dashboard redirects stay untouched."""
    safe_uris = (
        "/reset-password-help/guide",
        "/items?seq=7&faq=open",
        "/search?research=a&subquery=b",
        "/login?redirect=%2Fdashboard%3Ftab%3Doverview",
    )
    content = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
    for operations in _caddy_uri_filter_blocks(content):
        for uri in safe_uris:
            assert _apply_caddy_uri_filter(operations, uri) == uri, (
                f"Safe URI unexpectedly altered for {uri!r} in {relative_path}"
            )


@pytest.mark.parametrize("relative_path", EDGE_CADDYFILES)
def test_reset_password_uri_filter_covers_uppercase_encoded_characters(
    relative_path: str,
) -> None:
    """Configured rules hide reset tokens when route letters use uppercase hex codes."""
    from uuid import uuid4

    marker = f"diag-{uuid4().hex}"
    encoded_routes = [
        _one_encoded_uppercase_character("reset-password", index)
        for index in range(len("reset-password"))
    ]
    full_encoded = "".join(f"%{ord(char.upper()):02X}" for char in "reset-password")
    route_paths = [
        f"/%52eset-password/{marker}",
        *(f"/app/{route}/{marker}" for route in encoded_routes),
        f"/app/{full_encoded}/{marker}",
        f"/app/%2f%52eset-password%2f{marker}",
    ]
    content = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
    for operations in _caddy_uri_filter_blocks(content):
        for uri in route_paths:
            assert marker not in _apply_caddy_uri_filter(operations, uri), (
                f"Reset marker leaked for {uri!r} in {relative_path}"
            )


@pytest.mark.parametrize("relative_path", EDGE_CADDYFILES)
def test_query_uri_filter_redacts_uppercase_encoded_credential_keys(
    relative_path: str,
) -> None:
    """Configured rules redact query keys encoded as uppercase ASCII bytes."""
    from uuid import uuid4

    marker = f"diag-{uuid4().hex}"
    cases: list[tuple[str, str]] = []
    for name in (
        "token",
        "ticket",
        "code",
        "password",
        "state",
        "legacy-token",
        "q",
        "search",
        "query",
        "full_name",
        "location",
        "loc",
    ):
        variants = [
            _one_encoded_uppercase_character(name, index) for index in range(len(name))
        ]
        variants.append("".join(f"%{ord(char.upper()):02X}" for char in name))
        for encoded_name in variants:
            cases.append((f"/other?{encoded_name}={marker}", f"/other?{name}=REDACTED"))
            cases.append(
                (
                    f"/dashboard?tab=calendar&{encoded_name}={marker}&theme=dark&bad=%2",
                    f"/dashboard?tab=calendar&{name}=REDACTED&theme=dark&bad=%2",
                )
            )
    content = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
    for operations in _caddy_uri_filter_blocks(content):
        for uri, expected in cases:
            assert _apply_caddy_uri_filter(operations, uri) == expected, (
                f"Unexpected uppercase query redaction for {uri!r} in {relative_path}"
            )


@pytest.mark.parametrize("relative_path", EDGE_CADDYFILES)
@pytest.mark.parametrize(
    "uri_template",
    [
        "/login?redirect=%2Fws%2Fchat%3F%54icket%3D{first}",
        "/login?redirect=%2F%52eset-password%2F{first}",
        "/login?redirect=%2Fauth%2Fcallback%3F%43ode%3D{first}%26%53tate%3D{second}",
        "/login?redirect=%2Freset%3F%54oken%3D{first}",
        "/login?next=%2Fsettings%3Ftab%3Dsecurity%26%50assword%3D{first}",
        "/login?redirect=%2Freset%3Fok%3D1%26%4cegacy-token%3D{first}",
        "/login?redirect=%2Fnews%3F%51%3D{first}%26page%3D2",
        "/login?redirect=%2Fusers%3F%46ull_name%3D{first}",
        "/login?redirect=%2Fevents%3F%4cocation%3D{first}",
    ],
)
def test_uri_filter_redacts_uppercase_encoded_nested_redirect_parameters(
    relative_path: str,
    uri_template: str,
) -> None:
    """Configured rules redact uppercase-encoded nested credentials and search keys."""
    from uuid import uuid4

    first = f"diag-{uuid4().hex}"
    second = f"diag-alt-{uuid4().hex}"
    uri = uri_template.format(first=first, second=second)
    expected_removed = [first]
    if "{second}" in uri_template:
        expected_removed.append(second)
    content = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
    for operations in _caddy_uri_filter_blocks(content):
        filtered = _apply_caddy_uri_filter(operations, uri)
        for marker in expected_removed:
            assert marker not in filtered, (
                f"Credential marker leaked for {uri!r} in {relative_path}"
            )


@pytest.mark.parametrize("relative_path", EDGE_CADDYFILES)
@pytest.mark.parametrize(
    "uri_template",
    [
        "/login?redirect=/ws/chat?ticket%3D{first}",
        "/other?token%3D{first}&ok=1",
        "/login?redirect=%2Fapp%3Freset-password%2F{first}",
        "/login?redirect=foo%3Fbar%3D1%26reset-password%2F{first}",
        "/login?redirect=%2F%2552eset-password%2F{first}",
        "/login?redirect=%2Fitems%3F%2551%3D{first}%26page%3D2",
        "/login?redirect=%2Fitems%253F%2554oken%253D{first}",
    ],
)
def test_uri_filter_redacts_mixed_and_double_encoded_nested_markers(
    relative_path: str,
    uri_template: str,
) -> None:
    """Configured rules scrub mixed delimiters, nested resets, and %25xx letters."""
    from uuid import uuid4

    first = f"diag-{uuid4().hex}"
    uri = uri_template.format(first=first)
    content = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
    for operations in _caddy_uri_filter_blocks(content):
        filtered = _apply_caddy_uri_filter(operations, uri)
        assert first not in filtered, (
            f"Credential marker leaked for {uri!r} in {relative_path}"
        )


@pytest.mark.parametrize("relative_path", EDGE_CADDYFILES)
def test_uri_filter_redacts_mixed_nested_search_query_value(
    relative_path: str,
) -> None:
    """Mixed literal '?' and encoded '%3D' still redact nested search text."""
    from uuid import uuid4

    first = f"diag-{uuid4().hex}"
    uri = f"/login?redirect=/search?q%3D{first}%26page%3D2"
    content = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
    for operations in _caddy_uri_filter_blocks(content):
        filtered = _apply_caddy_uri_filter(operations, uri)
        assert first not in filtered, (
            f"Search marker leaked for {uri!r} in {relative_path}"
        )
        assert "page%3D2" in filtered, (
            f"Trailing parameter dropped for {uri!r} in {relative_path}"
        )


@pytest.mark.parametrize("relative_path", EDGE_CADDYFILES)
def test_uri_filter_preserves_safe_prefixed_and_suffixed_query_keys(
    relative_path: str,
) -> None:
    """Lookalike safe parameter names and help paths remain untouched."""
    safe_uris = (
        "/login?redirect=%2Fitems%3Freset-password-help%3D1",
        "/other?location_id=42&code_version=2&state_id=5&tokenized=yes",
    )
    content = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
    for operations in _caddy_uri_filter_blocks(content):
        for uri in safe_uris:
            assert _apply_caddy_uri_filter(operations, uri) == uri, (
                f"Safe URI unexpectedly altered for {uri!r} in {relative_path}"
            )


def test_legacy_reset_links_redirect_to_fragment_form_before_any_document() -> None:
    """Legacy-only fragments preserve edge privacy and client cleanup."""
    for relative_path in EDGE_CADDYFILES:
        squashed = _squashed_caddyfile(relative_path)
        assert (
            '@legacy_reset_query { path /reset-password expression {query.token} != "" }'
            in squashed
        ), f"{relative_path} must match the legacy query-string reset link"
        assert (
            'handle @legacy_reset_query { header Cache-Control "no-store" '
            "route { rewrite * ?legacy-token={query.token} "
            "redir * /reset-password#{http.request.uri.query} 302 } }"
        ) in squashed, f"{relative_path} must redirect the query form to the fragment"
        assert (
            "@legacy_reset_path { path_regexp legacy_reset ^/reset-password/([^/]+)$ }"
            in squashed
        ), f"{relative_path} must match the legacy path-form reset link"
        assert (
            'handle @legacy_reset_path { header Cache-Control "no-store" '
            "route { rewrite * ?legacy-token={re.legacy_reset.1} "
            "redir * /reset-password#{http.request.uri.query} 302 } }"
        ) in squashed, f"{relative_path} must redirect the path form to the fragment"
        assert squashed.index("handle @legacy_reset_path") < squashed.index(
            "handle { reverse_proxy frontend:3000"
        ), f"{relative_path} must declare the reset redirects before the SSR default"


def test_rewrite_debug_uri_uses_the_same_bounded_redaction_as_request_uri() -> None:
    """The new rewrite target is a separate top-level debug field, not request.uri."""
    from uuid import uuid4

    marker = f"rewrite-redaction-{uuid4().hex}"
    reset_uris = (
        f"/reset-password?legacy-token={marker}",
        f"/reset-password?legacy-token=prefix%26token%3D{marker}",
        f"/reset-password/{marker}?legacy-token={marker}",
        f"/reset-password/prefix%26token%3D{marker}?legacy-token={marker}",
    )
    ordinary_uri = f"/dashboard?tab=events&marker={marker}"
    for relative_path in EDGE_CADDYFILES:
        content = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
        global_options, separator, _sites = content.partition("\n}\n")
        assert separator
        blocks = re.findall(
            r"^[ \t]+uri\s+multi_regexp\s*\{(.*?)(?=\n[ \t]*\})",
            global_options,
            re.MULTILINE | re.DOTALL,
        )
        assert len(blocks) == 1, "The runtime logger must filter its rewrite URI"
        operations = re.findall(
            r"^\s*regexp\s+(\S+)\s+(\S+)\s*$", blocks[0], re.MULTILINE
        )
        assert operations == _caddy_uri_filter_blocks(content)[0]
        for uri in reset_uris:
            assert _apply_caddy_uri_filter(operations, uri) == "[REDACTED]"
        assert _apply_caddy_uri_filter(operations, ordinary_uri) == ordinary_uri


def test_access_logs_drop_headers_that_can_carry_a_reset_token() -> None:
    """Referer and Location are never persisted by either edge's logs.

    The access log records request and response headers. A reset page reached with
    the token in its URL would otherwise copy that URL into Referer, and the edge
    redirect would copy the fragment-form Location into resp_headers.
    """
    for relative_path in EDGE_CADDYFILES:
        squashed = _squashed_caddyfile(relative_path)
        assert squashed.count("request>headers>Referer delete") == 2, (
            f"{relative_path} must drop Referer from the runtime and access logs"
        )
        assert squashed.count("resp_headers>Location delete") == 2, (
            f"{relative_path} must drop Location from the runtime and access logs"
        )


def test_static_bundle_access_rows_are_the_only_skipped_access_logs() -> None:
    """Only public hashed-bundle access rows are skipped; login, API and proxy rows stay.

    Hashed Vite bundles under /assets/ carry no credential-bearing URI. Only their
    access rows may be skipped; the login, API, WebSocket and proxy rows that carry
    credential-bearing URIs must keep the redacted logging.
    """
    for relative_path in EDGE_CADDYFILES:
        squashed = _squashed_caddyfile(relative_path)
        assert squashed.count("log_skip") == 1, (
            f"{relative_path} may declare exactly one access-log skip"
        )
        assert "@static_bundles path /assets/* log_skip @static_bundles" in squashed, (
            f"{relative_path} must skip access rows for the hashed bundle prefix only"
        )


def test_infrastructure_edge_keeps_certificate_management_for_internal_jwks() -> None:
    """The:80 edge disables redirects only, so caddy:8443 gets its local cert."""
    squashed = _squashed_caddyfile("infrastructure/Caddyfile")
    assert "auto_https disable_redirects" in squashed
    assert "auto_https off" not in squashed


def test_temporal_jwks_listener_is_internal_tls_and_serves_only_jwks() -> None:
    """Temporal fetches its JWKS over TLS from an internal-only listener."""
    for relative_path in EDGE_CADDYFILES:
        squashed = _squashed_caddyfile(relative_path)
        assert (
            "caddy:8443 { tls internal handle /.well-known/jwks.json "
            "{ reverse_proxy backend:8000 { header_up Host {upstream_hostport} } } "
            "handle { respond 404 } }"
        ) in squashed, f"{relative_path} must expose only the JWKS over internal TLS"
        assert "http://backend:8000/.well-known" not in squashed


def test_ws_upgrade_rate_limit_matches_connection_header_case_insensitively() -> None:
    """GO-002: RFC 9110 Connection tokens are case-insensitive; prevent lowercase bypass."""
    for relative_path in EDGE_CADDYFILES:
        squashed = _squashed_caddyfile(relative_path)
        assert (
            "@ws_upgrade { path /ws/* header_regexp Connection (?i)\\bupgrade\\b }"
            in squashed
        ), f"{relative_path} must match WS Connection upgrade header case-insensitively"
        assert "header Connection *Upgrade*" not in squashed, (
            f"{relative_path} must not use case-sensitive Connection *Upgrade* matcher"
        )


def test_edges_enable_zstd_and_gzip_response_compression() -> None:
    """Both Caddy edge configs must enable zstd/gzip compression."""
    for relative_path in EDGE_CADDYFILES:
        content = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
        assert re.search(r"^\s*encode\s+zstd\s+gzip\s*$", content, re.MULTILINE), (
            f"{relative_path} must declare `encode zstd gzip`"
        )


def test_tls_edge_keeps_optional_acme_email_as_one_caddyfile_token() -> None:
    """An unset or empty ACME contact must not remove the email argument."""
    content = (REPO_ROOT / "services/caddy/Caddyfile").read_text(encoding="utf-8")
    global_options, separator, _sites = content.partition("\n}\n")
    assert separator
    email_lines = [
        line.strip()
        for line in global_options.splitlines()
        if line.strip().startswith("email ")
    ]
    assert email_lines == ['email "{$ACME_EMAIL}"']


@pytest.mark.parametrize("scheme", ["http", "https"])
def test_readiness_polls_the_real_handler_with_bounded_curl(
    monkeypatch: pytest.MonkeyPatch, scheme: str
) -> None:
    run = MagicMock(return_value=subprocess.CompletedProcess([], 0, "200", ""))
    monkeypatch.setattr(proof.subprocess, "run", run)
    monkeypatch.setattr(proof, "_docker_executable", lambda: "docker")

    proof._wait_until_serving(scheme, "owned-edge")

    run.assert_called_once_with(
        [
            "docker",
            "exec",
            "owned-edge",
            "curl",
            "--insecure",
            "--fail",
            "--silent",
            "--show-error",
            "--output",
            "/dev/null",
            "--write-out",
            "%{http_code}",
            "--retry",
            "90",
            "--retry-all-errors",
            "--retry-delay",
            "1",
            "--retry-max-time",
            "80",
            "--connect-timeout",
            "3",
            "--max-time",
            "5",
            f"{scheme}://localhost/healthz",
        ],
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=90,
    )


@pytest.mark.parametrize("status", ["204", "301", "500", "", "200200"])
def test_readiness_rejects_non_200_or_malformed_status(
    monkeypatch: pytest.MonkeyPatch, status: str
) -> None:
    monkeypatch.setattr(proof, "_docker", MagicMock(return_value=status))
    with pytest.raises(AssertionError, match="did not serve /healthz"):
        proof._wait_until_serving("https", "owned-edge")


@pytest.mark.parametrize(
    "failure",
    [
        subprocess.TimeoutExpired("docker", 90),
        subprocess.CalledProcessError(7, "docker"),
    ],
)
def test_readiness_failure_propagates_and_removes_owned_container(
    monkeypatch: pytest.MonkeyPatch,
    failure: subprocess.TimeoutExpired | subprocess.CalledProcessError,
) -> None:
    run = MagicMock(
        side_effect=[
            subprocess.CompletedProcess([], 0, "a" * 64, ""),
            subprocess.CompletedProcess([], 0, "a" * 64, ""),
            subprocess.CompletedProcess([], 0, "127.0.0.1:49152\n", ""),
            failure,
            subprocess.CompletedProcess([], 0, "", ""),
        ]
    )
    monkeypatch.setattr(proof.subprocess, "run", run)
    monkeypatch.setattr(proof, "_docker_executable", lambda: "docker")
    monkeypatch.setattr(proof.secrets, "token_hex", lambda _: "a1b2c3d4")

    with pytest.raises(type(failure)) as caught:
        with proof._edge_container("edge:test", Path("Caddyfile"), 443, []) as (
            container,
            port,
        ):
            assert port == 49152
            proof._wait_until_serving("https", container)

    assert caught.value is failure
    assert run.call_count == 5
    assert run.call_args_list[1].args[0] == ["docker", "start", "a" * 64]
    assert run.call_args_list[2].args[0] == ["docker", "port", "a" * 64, "443/tcp"]
    assert run.call_args_list[3].args[0][:3] == ["docker", "exec", "a" * 64]
    cleanup = run.call_args_list[-1]
    assert cleanup.args[0] == [
        "docker",
        "rm",
        "-f",
        "-v",
        "a" * 64,
    ]
    assert cleanup.kwargs["timeout"] == 120
    assert cleanup.kwargs["check"] is True


def test_edge_image_ships_the_readiness_probe() -> None:
    dockerfile = proof.ROOT / "services" / "caddy" / "Dockerfile"
    # The edge image installs curl from the verified Alpine mirror (ADR-059).
    assert '"/tmp/alpine-apk/${zlib_arch}/curl-8.23.0-r0.apk"' in dockerfile.read_text(
        encoding="utf-8"
    )


@pytest.mark.parametrize("identity", ["", "owned-edge", "a" * 63, "g" * 64])
def test_unacknowledged_container_is_never_removed(
    monkeypatch: pytest.MonkeyPatch, identity: str
) -> None:
    docker = MagicMock(return_value=identity)
    monkeypatch.setattr(proof, "_docker", docker)
    with pytest.raises(AssertionError, match="valid owned container ID"):
        with proof._edge_container("edge:test", Path("Caddyfile"), 443, []):
            pytest.fail("invalid ownership must not yield a container")
    assert docker.call_count == 1
    assert docker.call_args.args[0] == "create"


def test_name_collision_never_triggers_cleanup(monkeypatch: pytest.MonkeyPatch) -> None:
    failure = subprocess.CalledProcessError(1, "docker create")
    docker = MagicMock(side_effect=failure)
    monkeypatch.setattr(proof, "_docker", docker)
    with pytest.raises(subprocess.CalledProcessError) as caught:
        with proof._edge_container("edge:test", Path("Caddyfile"), 443, []):
            pytest.fail("failed creation must not yield a container")
    assert caught.value is failure
    assert docker.call_count == 1


@pytest.mark.parametrize("stage", ["start", "port"])
def test_acknowledged_container_is_removed_on_setup_timeout(
    monkeypatch: pytest.MonkeyPatch, stage: str
) -> None:
    identity = "b" * 64
    failure = subprocess.TimeoutExpired(f"docker {stage}", 120)
    responses = [identity]
    if stage == "port":
        responses.append(identity)
    docker = MagicMock(side_effect=[*responses, failure, ""])
    monkeypatch.setattr(proof, "_docker", docker)
    with pytest.raises(subprocess.TimeoutExpired) as caught:
        with proof._edge_container("edge:test", Path("Caddyfile"), 443, []):
            pytest.fail("failed setup must not yield a container")
    assert caught.value is failure
    assert docker.call_args.args == ("rm", "-f", "-v", identity)


def test_cleanup_failure_is_not_silenced(monkeypatch: pytest.MonkeyPatch) -> None:
    failure = subprocess.CalledProcessError(1, "docker rm")
    docker = MagicMock(side_effect=["c" * 64, "", "127.0.0.1:49152", failure])
    monkeypatch.setattr(proof, "_docker", docker)
    with pytest.raises(subprocess.CalledProcessError) as caught:
        with proof._edge_container("edge:test", Path("Caddyfile"), 443, []):
            pass
    assert caught.value is failure
    assert docker.call_args.args == ("rm", "-f", "-v", "c" * 64)
