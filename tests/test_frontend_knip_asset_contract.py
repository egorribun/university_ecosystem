"""Keep every Knip exception tied to a concrete frontend tool or generated file.

The exceptions are deliberately exact: command-line tools invoked through
config strings, a required peer dependency, generated outputs, and platform
binaries. Knip follows the local axe-core rule catalog and CSS and MDX imports.
Vitest source tests and handwritten MSW fixtures stay in Knip's graph so new
unused code is still reported.
"""

from __future__ import annotations

import fnmatch
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FRONTEND = ROOT / "frontend"
_AXE_CORE_PATH_JOIN = re.compile(
    r"""
    path\.join\(
        \s* PROJECT_ROOT \s* ,
        \s* ["'] node_modules ["'] \s* ,
        \s* ["'] axe-core ["'] \s* ,
        \s* ["'] axe \. min \. js ["'] \s*
    \)
    """,
    re.VERBOSE,
)


def _uses_local_axe_core_asset(source: str) -> bool:
    return (
        "node_modules/axe-core/axe.min.js" in source
        or _AXE_CORE_PATH_JOIN.search(source) is not None
    )


def _read_frontend(relative_path: str) -> str:
    return (FRONTEND / relative_path).read_text(encoding="utf-8")


def test_vitest_source_tests_and_setup_keep_fixture_handlers_discoverable() -> None:
    knip = json.loads((FRONTEND / "knip.json").read_text(encoding="utf-8"))
    root_workspace = knip["workspaces"]["."]

    # Only globs that match real files: Knip reports unmatched entries as
    # configuration hints, and treatConfigHintsAsErrors makes those fatal.
    source_test_globs = ["src/**/*.test.ts", "src/**/*.test.tsx"]
    assert all(pattern in root_workspace["entry"] for pattern in source_test_globs)
    assert not any(".spec." in pattern for pattern in root_workspace["entry"])
    assert "wasm-sanitizer/tests/**/*.js" in root_workspace["entry"]
    assert "src/**/*.{ts,tsx,css,mdx}" in root_workspace["project"]

    # Vitest loads setupTests before every source test (Knip's Vitest plugin
    # adds it as an entry). That setup imports the handwritten handlers, which
    # in turn keeps their fixture graph visible.
    setup = _read_frontend("src/setupTests.ts")
    handlers = "src/tests/mocks/handlers.ts"
    assert 'setupFiles: ["src/setupTests.ts"]' in _read_frontend("vitest.config.ts")
    assert 'from "./tests/mocks/handlers"' in setup
    assert (FRONTEND / handlers).is_file()
    assert not any(fnmatch.fnmatchcase(handlers, pattern) for pattern in knip["ignore"])
    assert not any(
        fnmatch.fnmatchcase(handlers, pattern)
        for pattern in knip.get("ignoreIssues", {})
    )


def test_boundary_adapter_uses_its_own_manifest_without_disabling_checks() -> None:
    knip = json.loads((FRONTEND / "knip.json").read_text(encoding="utf-8"))
    adapter = "scripts/boundary-micromatch-compat"

    # Root-level patterns are ignored once workspaces are enabled. The local
    # package must own its imports, rather than ignoring its picomatch usage.
    assert "entry" not in knip
    assert "project" not in knip
    assert set(knip["workspaces"]) == {
        ".",
        adapter,
        "scripts/react-compiler-zod-compat",
    }
    assert knip["workspaces"][adapter] == {}
    manifest = json.loads(_read_frontend(f"{adapter}/package.json"))
    assert manifest["dependencies"] == {"picomatch": "2.3.2"}
    assert (FRONTEND / adapter / manifest["main"]).is_file()


def test_compiler_adapter_uses_its_own_manifest_without_disabling_checks() -> None:
    knip = json.loads(_read_frontend("knip.json"))
    package = json.loads(_read_frontend("package.json"))
    adapter = "scripts/react-compiler-zod-compat"

    assert knip["workspaces"][adapter] == {}
    manifest = json.loads(_read_frontend(f"{adapter}/package.json"))
    package_name = "@university-ecosystem/react-compiler-zod-compat"
    package_tarball = "vendor/react-compiler-zod-compat-1.0.0.tgz"

    assert manifest["name"] == package_name
    assert manifest["version"] == "1.0.0"
    assert manifest["private"] is True
    assert manifest["dependencies"] == {"patched-zod": "npm:zod@4.6.7"}
    assert package["devDependencies"][package_name] == f"file:./{package_tarball}"
    assert (FRONTEND / package_tarball).is_file()
    for section in ("dependencies", "optionalDependencies", "peerDependencies"):
        dependencies = package.get(section, {})
        assert package_name not in dependencies
        assert "react-compiler-zod-compat" not in dependencies
    assert "react-compiler-zod-compat" not in package.get("devDependencies", {})
    assert (FRONTEND / adapter / manifest["main"]).is_file()


def test_each_file_ignore_is_exact_and_points_to_generated_output() -> None:
    package = json.loads((FRONTEND / "package.json").read_text(encoding="utf-8"))
    knip = json.loads((FRONTEND / "knip.json").read_text(encoding="utf-8"))
    expected_ignored_paths = [
        "src/api/generated/**",
        "src/tests/mocks/generated/**",
    ]

    assert knip["ignore"] == expected_ignored_paths
    assert "openapi-ts" in package["scripts"]["generate:api"]
    assert "src/tests/mocks/generated" in package["scripts"]["generate:api"]
    assert "auto-generated by @hey-api/openapi-ts" in _read_frontend(
        "src/api/generated/index.ts"
    )
    assert "AUTO GENERATED by [msw-auto-mock]" in _read_frontend(
        "src/tests/mocks/generated/handlers.ts"
    )
    # src/routeTree.gen.ts needs no ignore: Knip's TanStack plugin follows it.


def test_generated_theme_tokens_ignore_only_path_scoped_export_issues() -> None:
    knip = json.loads((FRONTEND / "knip.json").read_text(encoding="utf-8"))

    assert knip["ignoreIssues"] == {"src/theme/tokens.ts": ["exports"]}
    assert (FRONTEND / "src/theme/tokens.ts").is_file()
    assert 'path.resolve(__dirname, "../src/theme/tokens.ts")' in _read_frontend(
        "scripts/sync-tokens.mjs"
    )


def test_dependency_ignores_are_limited_to_known_required_dependencies() -> None:
    package = json.loads((FRONTEND / "package.json").read_text(encoding="utf-8"))
    knip = json.loads((FRONTEND / "knip.json").read_text(encoding="utf-8"))
    expected_ignored_dependencies = [
        "@lhci/cli",
        "^@stryker-mutator/\\*$",
        "openapi-types",
    ]
    asset_users = {
        "scripts/authenticated-visual-audit.mjs",
        "tests/e2e/a11y-enhanced.spec.ts",
        "tests/e2e/a11y-messenger.spec.ts",
        "tests/e2e/a11y-cdn-axe.spec.ts",
        "tests/e2e/accessibility.spec.ts",
        "tests/e2e/a11y-public.spec.ts",
        "tests/e2e/schedule-view.spec.ts",
        "tests/e2e/visual-regression.spec.ts",
    }

    assert knip["ignoreDependencies"] == expected_ignored_dependencies
    declared_ignored_dependencies = {
        dependency
        for dependency in expected_ignored_dependencies
        if dependency != "^@stryker-mutator/\\*$"
    }
    assert declared_ignored_dependencies <= set(package["devDependencies"])

    # The dependency is declared to satisfy swagger-parser's required peer,
    # which msw-auto-mock loads for its OpenAPI generation command.
    lock_packages = json.loads(
        (FRONTEND / "package-lock.json").read_text(encoding="utf-8")
    )["packages"]
    msw_auto_mock = lock_packages["node_modules/msw-auto-mock"]
    swagger_parser = lock_packages["node_modules/@apidevtools/swagger-parser"]
    assert msw_auto_mock["dependencies"]["@apidevtools/swagger-parser"]
    assert swagger_parser["peerDependencies"]["openapi-types"] == ">=7"
    assert "openapi-types" not in swagger_parser.get("peerDependenciesMeta", {})

    # Stryker loads the package namespace dynamically, so Knip sees its glob
    # as an unresolved dependency string. The exact escaped-star ignore above
    # matches only that one config token.
    assert '"@stryker-mutator/*"' in _read_frontend("stryker.config.mjs")

    # The rule catalog makes the dependency discoverable to Knip. The audits
    # still inject the installed browser asset by path.
    assert "axe-core" in package["devDependencies"]
    assert 'requireFromProject("axe-core")' in _read_frontend(
        "scripts/authenticated-visual-audit.mjs"
    )
    actual_asset_users = {
        path.relative_to(FRONTEND).as_posix()
        for root in (FRONTEND / "scripts", FRONTEND / "tests")
        for path in root.rglob("*")
        if path.is_file()
        and path.suffix in {".js", ".mjs", ".ts", ".tsx"}
        and _uses_local_axe_core_asset(path.read_text(encoding="utf-8"))
    }
    assert actual_asset_users == asset_users

    # The LHCI CLI still needs accounting for its opaque command strings.
    # cross-env is now directly invoked by a package script, so Knip discovers
    # it without an ignore. Tailwind and trusted-types also need no exception.
    assert (
        'process.platform === "win32" ? ["exec", "--yes", "lhci", "--"] : ["lhci"]'
        in (_read_frontend("scripts/run-lhci.mjs"))
    )
    assert 'from "trusted-types/lib"' in _read_frontend("src/utils/trustedTypes.ts")
    assert 'from "trusted-types/lib"' in _read_frontend("src/utils/sanitize.ts")
    assert "npx cross-env" in _read_frontend("playwright.config.ts")
    live_contract_command = package["scripts"]["test:e2e:live:contract"]
    assert "cross-env SKIP_WEBSERVER=true" in live_contract_command
    assert '@import "tailwindcss";' in _read_frontend("src/styles/tailwind.css")


def test_ignored_binaries_are_exact_and_have_authored_call_sites() -> None:
    knip = json.loads((FRONTEND / "knip.json").read_text(encoding="utf-8"))

    # Knip 6.48 recognizes mkfifo as a global binary; retain its default
    # handling and keep explicit ignores exact so unknown binaries are reported.
    assert knip["ignoreBinaries"] == ["taskkill.exe"]
    assert knip.get("ignoreGlobalBinaries", True) is True
    assert 'spawn("taskkill.exe"' in _read_frontend("scripts/build-orchestrated.mjs")
    assert 'execFileSync("mkfifo"' in _read_frontend(
        "scripts/stryker-progress-monitor.test.mjs"
    )


def test_knip_reports_configuration_hints_and_keeps_them_blocking() -> None:
    package = json.loads(_read_frontend("package.json"))
    knip = json.loads(_read_frontend("knip.json"))

    command = package["scripts"]["lint:knip"]
    assert command == "knip --reporter symbols --no-progress"
    assert knip["treatConfigHintsAsErrors"] is True
