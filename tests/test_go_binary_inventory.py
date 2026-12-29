"""Contract tests for the committed Caddy build graph."""

from __future__ import annotations

import re
import shutil
from pathlib import Path

import pytest

from tests.test_caddy_build_scan_contract import _command_args

ROOT = Path(__file__).resolve().parents[1]

CADDY_BUILD = ROOT / "services/caddy"


def _required_module_versions(go_mod: str) -> set[tuple[str, str]]:
    """Return every module version named in the committed require blocks."""
    blocks = re.findall(r"^require \(\n(.*?)^\)", go_mod, re.M | re.S)
    assert blocks, "the Caddy build module must require its graph"
    return {
        required
        for block in blocks
        for required in re.findall(r"^\t(\S+) (v\S+?)(?: // indirect)?$", block, re.M)
    }


def test_caddy_required_module_versions_include_both_require_blocks() -> None:
    go_mod = (CADDY_BUILD / "go.mod").read_text(encoding="utf-8")
    required = _required_module_versions(go_mod)

    assert ("github.com/caddyserver/caddy/v2", "v2.11.7") in required
    assert ("cel.dev/cel-go", "v0.32.0") in required


def test_caddy_graph_test_rejects_a_missing_indirect_checksum(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for name in ("Dockerfile", "go.mod", "main.go"):
        shutil.copyfile(CADDY_BUILD / name, tmp_path / name)
    sums = (CADDY_BUILD / "go.sum").read_text(encoding="utf-8")
    sums, removed = re.subn(
        r"^cel\.dev/cel-go v0\.32\.0 h1:[^\n]+\n", "", sums, flags=re.M
    )
    assert removed == 1
    (tmp_path / "go.sum").write_text(sums, encoding="utf-8")
    monkeypatch.setitem(globals(), "CADDY_BUILD", tmp_path)

    with pytest.raises(AssertionError, match=re.escape("cel.dev/cel-go")):
        test_caddy_build_graph_is_committed_and_read_only_during_the_image_build()


def test_caddy_build_graph_is_committed_and_read_only_during_the_image_build() -> None:
    dockerfile = (CADDY_BUILD / "Dockerfile").read_text(encoding="utf-8")
    go_mod = (CADDY_BUILD / "go.mod").read_text(encoding="utf-8")
    go_sum = (CADDY_BUILD / "go.sum").read_text(encoding="utf-8")
    main_package = (CADDY_BUILD / "main.go").read_text(encoding="utf-8")

    # The image build reads only the committed module files and may not rewrite
    # the graph: no xcaddy, no implicit go get/install, no tidy, no latest tags.
    assert "COPY go.mod go.sum main.go ./" in dockerfile
    assert "GOTOOLCHAIN=local" in dockerfile
    build_args = _command_args(dockerfile, ("go", "build"), docker=True)
    mod_flags = [arg for arg in build_args if arg == "-mod" or arg.startswith("-mod=")]
    assert mod_flags == ["-mod=readonly"]
    for forbidden in ("xcaddy", "go get", "go install", "go mod tidy", "@latest"):
        assert forbidden not in dockerfile
    assert "\ngo 1.26.10\n" in go_mod
    assert "caddycmd.Main()" in main_package
    assert '_ "github.com/mholt/caddy-ratelimit"' in main_package

    required = _required_module_versions(go_mod)
    assert ("github.com/caddyserver/caddy/v2", "v2.11.7") in required
    assert ("github.com/mholt/caddy-ratelimit", "v0.1.0") in required

    # Every module the build resolves needs a zip and go.mod hash. Replacements
    # use their target checksums; the superseded requirement is not fetched.
    replacements = dict(re.findall(r"^\t(\S+) => \S+ (v\S+)$", go_mod, re.M))
    assert replacements["golang.org/x/net"] == "v0.64.0"
    for module, version in sorted(required):
        if module in replacements:
            continue
        assert f"{module} {version} h1:" in go_sum, module
        assert f"{module} {version}/go.mod h1:" in go_sum, module
    for module, version in sorted(replacements.items()):
        assert f"{module} {version} h1:" in go_sum, module
        assert f"{module} {version}/go.mod h1:" in go_sum, module
