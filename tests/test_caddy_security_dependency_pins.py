"""The locked Caddy build preserves upstream dependency security floors."""

import re
from pathlib import Path

import pytest

_CADDY_BUILD = Path(__file__).resolve().parents[1] / "services/caddy"

# Requirements from github.com/caddyserver/caddy/v2 v2.11.7/go.mod.
# Keep these release-scoped values synchronized when the pinned Caddy release changes.
_UPSTREAM_REQUIREMENTS = {
    "github.com/go-jose/go-jose/v4": "v4.1.5",
    "golang.org/x/net": "v0.59.0",
    "golang.org/x/text": "v0.42.0",
    "google.golang.org/grpc": "v1.83.2",
}

# Treat the selected dependency versions as minimum security floors.
# Future higher replacements remain compatible with these floors.
_SELECTED_VERSION_FLOORS = {
    "github.com/go-jose/go-jose/v4": "v4.1.7",
    "golang.org/x/net": "v0.64.0",
    "golang.org/x/text": "v0.42.0",
    # The OTLP exporters v1.48.0 require it.
    "google.golang.org/grpc": "v1.85.0",
}

# These were the old lower replacements. The require block selects x/crypto and
# OpenTelemetry instead, at or above the versions Caddy v2.11.7 asks for.
_NO_REPLACEMENT_MODULES = (
    "golang.org/x/crypto",
    "go.opentelemetry.io/otel/sdk",
    "go.opentelemetry.io/otel/sdk/log",
    "go.opentelemetry.io/otel/exporters/otlp/otlplog/otlploggrpc",
    "go.opentelemetry.io/otel/exporters/otlp/otlplog/otlploghttp",
    "go.opentelemetry.io/otel/exporters/stdout/stdoutlog",
    "go.opentelemetry.io/otel/exporters/otlp/otlptrace",
    "go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracegrpc",
    "go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp",
)


def _version_tuple(version: str) -> tuple[int, ...]:
    return tuple(int(part) for part in version.removeprefix("v").split("."))


_REPLACE_ENTRY_RE = re.compile(
    r"([A-Za-z0-9._~-]+(?:/[A-Za-z0-9._~-]+)*)\s+=>\s+"
    r"([A-Za-z0-9._~-]+(?:/[A-Za-z0-9._~-]+)*)\s+"
    r"(v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)"
)


def _parse_go_mod_replacements(go_mod: str) -> dict[str, str]:
    """Parse one strict replace block without allowing alternate directives."""
    assert len(re.findall(r"(?m)^\s*replace\b", go_mod)) == 1, (
        "the Caddy build module must declare exactly one replace block"
    )
    block = re.search(r"^replace \(\r?\n(.*?)^\)\s*$", go_mod, re.M | re.S)
    assert block is not None, "the Caddy build module must replace in one block"
    replacements: dict[str, str] = {}
    for raw_line in block.group(1).splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("//"):
            continue
        code = re.sub(r"\s+//.*$", "", stripped)
        match = _REPLACE_ENTRY_RE.fullmatch(code)
        assert match is not None, f"unexpected replace directive line: {raw_line!r}"
        module, _target, version = match.groups()
        assert module not in replacements, f"duplicate replace for {module}"
        replacements[module] = version
    return replacements


def _go_mod_replacements() -> dict[str, str]:
    """Return the locked replacement targets from the committed build module."""
    go_mod = (_CADDY_BUILD / "go.mod").read_text(encoding="utf-8")
    return _parse_go_mod_replacements(go_mod)


@pytest.mark.parametrize(
    "go_mod",
    [
        "module example.com/test\nreplace golang.org/x/net => golang.org/x/net v0.64.0\n",
        (
            "module example.com/test\n"
            "replace (\n"
            "\tgolang.org/x/net => golang.org/x/net v0.64.0\n"
            ")\n"
            "replace golang.org/x/text => golang.org/x/text v0.42.0\n"
        ),
        (
            "module example.com/test\n"
            "replace (\n"
            "\tgolang.org/x/net => golang.org/x/net v0.64.0\n"
            ")\n"
            "replace (\n"
            "\tgolang.org/x/text => golang.org/x/text v0.42.0\n"
            ")\n"
        ),
        (
            "module example.com/test\n"
            "replace (\n"
            '\tgolang.org/x/net => "golang.org/x/net" v0.64.0\n'
            ")\n"
        ),
        (
            "module example.com/test\n"
            "replace (\n"
            "\tgolang.org/x/net v0.59.0 => golang.org/x/net v0.64.0\n"
            ")\n"
        ),
    ],
)
def test_go_mod_replacements_rejects_ambiguous_replace_syntax(go_mod: str) -> None:
    with pytest.raises(AssertionError):
        _parse_go_mod_replacements(go_mod)


@pytest.mark.parametrize(
    ("module", "upstream_version", "selected_version"),
    [
        (module, upstream_version, _SELECTED_VERSION_FLOORS[module])
        for module, upstream_version in _UPSTREAM_REQUIREMENTS.items()
    ],
)
def test_caddy_replacements_preserve_upstream_dependency_floors(
    module: str, upstream_version: str, selected_version: str
) -> None:
    replacement_version = _go_mod_replacements()[module]
    assert _version_tuple(replacement_version) >= _version_tuple(upstream_version)
    assert _version_tuple(replacement_version) >= _version_tuple(selected_version)
    # A replacement pins the graph; it must never be compiled in as a plugin.
    main_package = (_CADDY_BUILD / "main.go").read_text(encoding="utf-8")
    assert f'"{module}' not in main_package


@pytest.mark.parametrize("module", _NO_REPLACEMENT_MODULES)
def test_caddy_does_not_override_upstream_crypto_or_otel_versions(
    module: str,
) -> None:
    assert module not in _go_mod_replacements()


def test_caddy_crypto_uses_official_openpgp_module_split() -> None:
    go_mod = (_CADDY_BUILD / "go.mod").read_text(encoding="utf-8")
    match = re.search(
        r"^\s*golang\.org/x/crypto (v0\.60\.0) // indirect$",
        go_mod,
        re.M,
    )
    # v0.60.0 is the release x/net v0.64.0 requires; like the reviewed
    # GO-2026-5932 pseudo-version before it, it no longer ships openpgp.
    assert match is not None, "pin the reviewed official GO-2026-5932 fixed release"
    assert not re.search(r"^\s*golang\.org/x/crypto/openpgp\s", go_mod, re.M)
    sums = (_CADDY_BUILD / "go.sum").read_text(encoding="utf-8")
    for suffix in ("", "/go.mod"):
        assert re.search(
            rf"^golang\.org/x/crypto {re.escape(match.group(1) + suffix)} h1:[A-Za-z0-9+/]{{43}}=$",
            sums,
            re.M,
        )
