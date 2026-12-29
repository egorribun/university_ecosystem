"""Ensure mutmut's isolated tree contains every repository-contract input."""

from __future__ import annotations

import ast
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

REQUIRED_ALSO_COPY = {
    ".env.docker.example",
    ".env.example",
    ".semgrep.yml",
    "CONFIGURATION.md",
    ".gitleaks.toml",
    "SECURITY.md",
    "security",
    "security/audit-allowlist.yaml",
    ".agents/hooks",
    ".agents/hooks/stop_quality_gate.py",
    "verify_harness.py",
    ".secrets.baseline",
    ".husky",
    "start-docker.ps1",
    "alembic.ini",
    "schema.zed",
    "charts/revocation-store",
    "config",
    "docker-compose.runtime-app.allowlist",
    "docker-compose.runtime-worker.allowlist",
    "frontend/openapi.json",
    "frontend/vendor",
    "frontend/src",
    "frontend/tests",
    "frontend/public",
    "frontend/index.html",
    "frontend/AGENTS.md",
    "frontend/.npmrc",
    "frontend/package-lock.json",
    "frontend/playwright.config.ts",
    "frontend/src/__tests__",
    "frontend/src/api",
    "frontend/src/api/generated",
    "frontend/src/hooks",
    "frontend/src/hooks/useChatWebSocket.ts",
    "frontend/src/setupTests.ts",
    "frontend/src/styles",
    "frontend/src/theme",
    "frontend/src/utils",
    "frontend/src/tests/mocks",
    "frontend/src/tests/mocks/generated",
    "frontend/tests/e2e/accessibility.spec.ts",
    "frontend/tests/e2e/a11y-cdn-axe.spec.ts",
    "frontend/tests/e2e/a11y-enhanced.spec.ts",
    "frontend/tests/e2e/a11y-messenger.spec.ts",
    "frontend/tests/e2e/a11y-public.spec.ts",
    "frontend/tests/e2e/events-history-scroll-restoration.spec.ts",
    "frontend/tests/e2e/schedule-view.spec.ts",
    "k8s/gateway-api",
    "k8s/chaos",
    "k8s/monitoring",
    "k8s/README.md",
    "native/rust_ext/fuzz/fuzz_targets",
    "native/rust_ext/Cargo.toml",
    "native/rust_ext/Cargo.lock",
    "native/rust_ext/deny.toml",
    "native/rust_ext/pyproject.toml",
    "native/rust_ext/.cargo",
    "native/rust_ext/benches",
    "native/rust_ext/fuzz/Cargo.toml",
    "native/rust_ext/fuzz/Cargo.lock",
    "frontend/wasm-sanitizer/fuzz/fuzz_targets",
    "frontend/wasm-sanitizer/fuzz/Cargo.toml",
    "frontend/wasm-sanitizer/Cargo.lock",
    "frontend/rust-crypto/fuzz/fuzz_targets",
    "frontend/rust-crypto/fuzz/Cargo.toml",
    "frontend/rust-crypto/Cargo.lock",
    "frontend/rust-crypto/Cargo.toml",
    "frontend/rust-crypto/src",
    "frontend/rust-crypto/pkg",
    "frontend/wasm-sanitizer/Cargo.toml",
    "frontend/wasm-sanitizer/src",
    "frontend/wasm-sanitizer/pkg",
    "frontend/WASM_SOURCE_PROVENANCE.json",
    # Repository-root and tooling inputs of contract tests (nightly run
    # 49317539948 failed the mutmut stats pass on each of them).
    "README.md",
    "README.ru.md",
    ".gitleaksignore",
    ".semgrepignore",
    ".squawk.toml",
    ".trivyignore",
    ".zap",
    "zizmor.yml",
    "frontend.Dockerfile",
    "go.mod",
    "go.sum",
    "go.work",
    "gen/go",
    "tools/oasdiff",
}


def test_mutmut_also_copy_covers_contract_inputs() -> None:
    """Contract tests must not fail collection inside mutmut's sandbox."""

    with (ROOT / "pyproject.toml").open("rb") as project_file:
        project = tomllib.load(project_file)

    configured = set(project["tool"]["mutmut"]["also_copy"])
    assert REQUIRED_ALSO_COPY <= configured
    # Copy only the manifests needed by the fuzz contract. Copying the whole
    # native/rust_ext tree would pull ignored target/ build outputs into every
    # isolated mutmut checkout and make the mutation lane needlessly huge.
    assert "native/rust_ext" not in configured
    assert "native/rust_ext/fuzz" not in configured

    missing = sorted(path for path in REQUIRED_ALSO_COPY if not (ROOT / path).exists())
    assert not missing, f"also_copy contract inputs are missing: {missing}"


def test_mutmut_also_copy_covers_every_root_compose_file() -> None:
    """Compose contract tests read root overlays inside mutmut's sandbox."""

    with (ROOT / "pyproject.toml").open("rb") as project_file:
        project = tomllib.load(project_file)

    configured = set(project["tool"]["mutmut"]["also_copy"])
    # docker-compose.override.yml is Compose's git-ignored local override.
    compose_files = {path.name for path in ROOT.glob("docker-compose*.yml")}
    compose_files.discard("docker-compose.override.yml")
    assert compose_files
    assert sorted(compose_files - configured) == []


def test_mutmut_also_copy_creates_file_parents_before_exact_files() -> None:
    """The mutmut copier requires a configured directory before ``copy2``."""

    with (ROOT / "pyproject.toml").open("rb") as project_file:
        project = tomllib.load(project_file)

    configured = list(project["tool"]["mutmut"]["also_copy"])
    # ``k8s/kyverno`` creates the shared ``k8s`` destination before the two
    # root-level files are copied; it is therefore the parent provider for
    # them even though ``k8s`` itself is not an ``also_copy`` entry.
    parent_providers = {
        "security/audit-allowlist.yaml": "security",
        ".agents/hooks/stop_quality_gate.py": ".agents/hooks",
        "frontend/src/hooks/useChatWebSocket.ts": "frontend/src/hooks",
        "frontend/src/setupTests.ts": "frontend/src/api",
        "frontend/tests/e2e/accessibility.spec.ts": "frontend/tests/e2e/utils",
        "frontend/tests/e2e/a11y-cdn-axe.spec.ts": "frontend/tests/e2e/utils",
        "frontend/tests/e2e/a11y-enhanced.spec.ts": "frontend/tests/e2e/utils",
        "frontend/tests/e2e/a11y-messenger.spec.ts": "frontend/tests/e2e/utils",
        "frontend/tests/e2e/a11y-public.spec.ts": "frontend/tests/e2e/utils",
        "frontend/tests/e2e/events-history-scroll-restoration.spec.ts": "frontend/tests/e2e/utils",
        "frontend/tests/e2e/schedule-view.spec.ts": "frontend/tests/e2e/utils",
        "frontend/package-lock.json": "frontend/scripts",
        "frontend/playwright.config.ts": "frontend/scripts",
        "k8s/README.md": "k8s/kyverno",
        "native/rust_ext/Cargo.toml": "native/rust_ext/fuzz/fuzz_targets",
        "native/rust_ext/Cargo.lock": "native/rust_ext/src",
        "native/rust_ext/deny.toml": "native/rust_ext/src",
        "native/rust_ext/pyproject.toml": "native/rust_ext/src",
        "native/rust_ext/fuzz/Cargo.lock": "native/rust_ext/fuzz/fuzz_targets",
        "frontend/rust-crypto/Cargo.lock": "frontend/rust-crypto/fuzz/fuzz_targets",
        "frontend/wasm-sanitizer/Cargo.lock": "frontend/wasm-sanitizer/fuzz/fuzz_targets",
        "frontend/.npmrc": "frontend/scripts",
        "frontend/WASM_SOURCE_PROVENANCE.json": "frontend/scripts",
        "frontend/rust-crypto/Cargo.toml": "frontend/rust-crypto/fuzz/fuzz_targets",
        "frontend/wasm-sanitizer/Cargo.toml": "frontend/wasm-sanitizer/fuzz/fuzz_targets",
        "frontend/index.html": "frontend/scripts",
        "frontend/AGENTS.md": "frontend/scripts",
        "native/rust_ext/fuzz/Cargo.toml": "native/rust_ext/fuzz/fuzz_targets",
        "frontend/wasm-sanitizer/fuzz/Cargo.toml": "frontend/wasm-sanitizer/fuzz/fuzz_targets",
        "frontend/rust-crypto/fuzz/Cargo.toml": "frontend/rust-crypto/fuzz/fuzz_targets",
    }
    for file_path, parent in parent_providers.items():
        assert configured.index(parent) < configured.index(file_path), file_path


def test_mutmut_asset_directories_remain_narrow_regular_inputs() -> None:
    """Copy only the reviewed assets, never an unrelated file or symlink."""

    expected_directories = {
        "frontend/vendor": {"react-compiler-zod-compat-1.0.0.tgz"},
        "k8s/monitoring": {"prometheus-rules.yaml"},
    }
    for relative, expected_names in expected_directories.items():
        directory = ROOT / relative
        assert directory.is_dir()
        assert not directory.is_symlink()
        children = list(directory.iterdir())
        assert {child.name for child in children} == expected_names
        assert all(child.is_file() and not child.is_symlink() for child in children)

    for relative in (
        ".env.docker.example",
        ".semgrep.yml",
        "docker-compose.runtime-app.allowlist",
        "docker-compose.runtime-worker.allowlist",
    ):
        path = ROOT / relative
        assert path.is_file()
        assert not path.is_symlink()


def test_mutmut_also_copy_keeps_redis_compat_chart_closed() -> None:
    """Keep the standalone Helm chart available without copying all charts."""

    with (ROOT / "pyproject.toml").open("rb") as project_file:
        project = tomllib.load(project_file)

    configured = set(project["tool"]["mutmut"]["also_copy"])
    assert "charts/redis-compat" in configured
    assert "charts" not in configured

    chart = ROOT / "charts" / "redis-compat"
    templates = chart / "templates"
    for directory in (chart.parent, chart, templates):
        assert directory.is_dir() and not directory.is_symlink()

    chart_files = {"Chart.yaml", "values.yaml", "values.schema.json"}
    template_files = {"_helpers.tpl", "redis.yaml"}
    assert {child.name for child in chart.iterdir()} == chart_files | {"templates"}
    assert {child.name for child in templates.iterdir()} == template_files

    for directory, names in ((chart, chart_files), (templates, template_files)):
        for name in names:
            path = directory / name
            assert path.is_file() and not path.is_symlink(), path


def _configured_entries() -> list[str]:
    with (ROOT / "pyproject.toml").open("rb") as project_file:
        mutmut = tomllib.load(project_file)["tool"]["mutmut"]
    return [
        entry.strip("/")
        for entry in (*mutmut["source_paths"], "tests", *mutmut["also_copy"])
    ]


def test_mutmut_also_copy_directories_precede_the_files_they_contain() -> None:
    """Every exact file entry needs an earlier directory entry that creates its parent.

    ``copytree`` of a directory creates its own parents, so an earlier directory
    that is the parent, an ancestor of it or a descendant of it provides it.
    """

    configured = _configured_entries()
    for index, entry in enumerate(configured):
        path = ROOT / entry
        if not path.is_file() or "/" not in entry:
            continue
        parent = entry.rsplit("/", 1)[0]
        providers = [
            earlier
            for earlier in configured[:index]
            if (ROOT / earlier).is_dir()
            and (
                parent == earlier
                or parent.startswith(f"{earlier}/")
                or earlier.startswith(f"{parent}/")
            )
        ]
        assert providers, f"{entry} has no earlier directory entry for {parent}"


# Paths that tests read from the repository but that are deliberately absent
# from mutmut's isolated tree. Each reader skips itself there, or reads the path
# only through git, which sees nothing inside the isolated copy.
NOT_COPIED_BY_DESIGN = {
    ".agents/plugins": "test_quality_configuration skips when the plugin is absent",
    ".env.docker": (
        "git-ignored local file with the developer's secrets; test_ci_scripts_hardening "
        "runs its Compose teardown check only where the file exists"
    ),
    "cspell.json": "test_cspell_gate_contract skips when the spelling gate assets are absent",
    "frontend/visual-baselines": (
        "approved PNG baseline archive omitted from mutmut's isolated copy; "
        "test_removed_e2e_specs_contract returns cleanly when the directory is absent"
    ),
    "frontend/visual-baselines/live": (
        "approved PNG baseline archive omitted from mutmut's isolated copy; "
        "test_removed_e2e_specs_contract returns cleanly when the directory is absent"
    ),
    "frontend/visual-baselines/live/home-empty": (
        "approved PNG baseline archive omitted from mutmut's isolated copy; "
        "test_removed_e2e_specs_contract returns cleanly when the directory is absent"
    ),
    "frontend/visual-baselines/live/home-empty/README.md": (
        "approved PNG baseline archive omitted from mutmut's isolated copy; "
        "test_removed_e2e_specs_contract returns cleanly when the directory is absent"
    ),
}


def _anchor_of(expression: ast.expr, test: Path, root: Path) -> str | None:
    """Return the repository-relative directory a module-level expression names.

    Only expressions built from ``Path(__file__)`` count, so temporary
    directories named ``root`` inside test bodies are never mistaken for the
    repository.
    """

    def file_directory(node: ast.expr) -> bool:
        while (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr in {"resolve", "absolute"}
        ):
            node = node.func.value
        return (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == "Path"
            and len(node.args) == 1
            and isinstance(node.args[0], ast.Name)
            and node.args[0].id == "__file__"
        )

    steps = None
    inner: ast.expr = expression
    if (
        isinstance(expression, ast.Subscript)
        and isinstance(expression.value, ast.Attribute)
        and expression.value.attr == "parents"
        and isinstance(expression.slice, ast.Constant)
        and isinstance(expression.slice.value, int)
    ):
        steps = expression.slice.value + 1
        inner = expression.value.value
    else:
        count = 0
        while isinstance(inner, ast.Attribute) and inner.attr == "parent":
            count += 1
            inner = inner.value
        steps = count or None
    if steps is None or not file_directory(inner):
        return None
    directory = test
    for _ in range(steps):
        directory = directory.parent
    try:
        return (
            directory.resolve().relative_to(root.resolve()).as_posix().removeprefix(".")
        )
    except ValueError:
        return None


def _joined(node: ast.expr) -> tuple[ast.expr, list[str]] | None:
    parts: list[str] = []
    while isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
        if not (
            isinstance(node.right, ast.Constant) and isinstance(node.right.value, str)
        ):
            return None
        parts.append(node.right.value)
        node = node.left
    return (node, parts[::-1]) if parts else None


def repository_reads(root: Path) -> dict[str, set[str]]:
    """Map every repository path that a test joins onto ``Path(__file__)``'s root."""

    reads: dict[str, set[str]] = {}
    for test in sorted((root / "tests").rglob("*.py")):
        try:
            tree = ast.parse(test.read_text(encoding="utf-8"))
        except SyntaxError:
            continue
        anchors: dict[str, str] = {}
        for statement in tree.body:
            if not (
                isinstance(statement, ast.Assign)
                and len(statement.targets) == 1
                and isinstance(statement.targets[0], ast.Name)
            ):
                continue
            name = statement.targets[0].id
            directory = _anchor_of(statement.value, test, root)
            if directory is not None:
                anchors[name] = directory
                continue
            joined = _joined(statement.value)
            if joined and isinstance(joined[0], ast.Name) and joined[0].id in anchors:
                anchors[name] = "/".join(
                    part for part in (anchors[joined[0].id], *joined[1]) if part
                )
        for node in ast.walk(tree):
            joined = _joined(node) if isinstance(node, ast.BinOp) else None
            if not joined or not isinstance(joined[0], ast.Name):
                continue
            if joined[0].id not in anchors:
                continue
            relative = (
                "/".join(part for part in (anchors[joined[0].id], *joined[1]) if part)
                .replace("\\", "/")
                .strip("/")
            )
            if not relative or ".." in relative or any(c in relative for c in "*?[{$"):
                continue
            reads.setdefault(relative, set()).add(test.relative_to(root).as_posix())
    return reads


def uncopied_reads(
    root: Path, entries: list[str], reads: dict[str, set[str]]
) -> dict[str, list[str]]:
    """Return existing paths that tests read but the isolated tree would lack."""

    def copied(relative: str) -> bool:
        return any(relative == e or relative.startswith(f"{e}/") for e in entries)

    missing: dict[str, list[str]] = {}
    for relative, readers in reads.items():
        path = root / relative
        if relative.split("/")[0] == ".git" or not path.exists() or copied(relative):
            continue
        if path.is_dir() and any(e.startswith(f"{relative}/") for e in entries):
            continue
        missing[relative] = sorted(readers)
    return missing


def test_every_repository_path_the_tests_read_is_copied_or_explained() -> None:
    """A new test input must reach mutmut's tree before the nightly finds it."""

    reads = repository_reads(ROOT)
    assert len(reads) > 100  # the scan really sees the suite's repository reads
    missing = uncopied_reads(ROOT, _configured_entries(), reads)

    unexplained = {
        path: readers
        for path, readers in sorted(missing.items())
        if path not in NOT_COPIED_BY_DESIGN
    }
    assert not unexplained, (
        "tests read repository paths that [tool.mutmut] also_copy does not provide; "
        f"add them to also_copy (or explain them in NOT_COPIED_BY_DESIGN): {unexplained}"
    )


def test_not_copied_by_design_entries_are_still_read_and_still_not_copied() -> None:
    reads = repository_reads(ROOT)
    entries = _configured_entries()

    for path, reason in NOT_COPIED_BY_DESIGN.items():
        assert reason
        assert path in reads, f"{path} is no longer read by any test"
        assert not any(
            path == entry or path.startswith(f"{entry}/") for entry in entries
        ), f"{path} is copied now; remove it from NOT_COPIED_BY_DESIGN"


def test_the_scan_finds_reads_through_aliases_and_ignores_temporary_roots(
    tmp_path: Path,
) -> None:
    (tmp_path / "tests" / "contracts").mkdir(parents=True)
    (tmp_path / "k8s" / "chaos").mkdir(parents=True)
    (tmp_path / "k8s" / "chaos" / "a.yaml").write_text("a", encoding="utf-8")
    (tmp_path / "tools").mkdir()
    (tmp_path / "tools" / "x.json").write_text("x", encoding="utf-8")
    (tmp_path / "README.md").write_text("r", encoding="utf-8")
    (tmp_path / "covered.txt").write_text("c", encoding="utf-8")
    (tmp_path / "tests" / "test_a.py").write_text(
        "from pathlib import Path\n"
        "ROOT = Path(__file__).resolve().parents[1]\n"
        "CHAOS = ROOT / 'k8s' / 'chaos'\n"
        "def test_a(tmp_path):\n"
        "    (CHAOS / 'a.yaml').read_text()\n"
        "    (ROOT / 'README.md').read_text()\n"
        "    (ROOT / 'covered.txt').read_text()\n"
        "    (ROOT / 'k8s' / '*.yaml')\n"
        "    root = tmp_path\n"
        "    (root / 'tools' / 'x.json').write_text('x')\n",
        encoding="utf-8",
    )
    (tmp_path / "tests" / "contracts" / "test_b.py").write_text(
        "from pathlib import Path\n"
        "REPO = Path(__file__).resolve().parent.parent.parent\n"
        "OTHER = Path(__file__).parents[5]\n"
        "UNKNOWN = Path('x').parents[1]\n"
        "def test_b():\n"
        "    (REPO / 'tools' / 'x.json').read_text()\n"
        "    (OTHER / 'tools').exists()\n"
        "    (UNKNOWN / 'tools' / 'x.json')\n"
        "    ('plain' / 'x')\n",
        encoding="utf-8",
    )
    (tmp_path / "tests" / "test_broken.py").write_text("def (", encoding="utf-8")

    reads = repository_reads(tmp_path)

    assert reads == {
        "k8s": {"tests/test_a.py"},
        "k8s/chaos": {"tests/test_a.py"},
        "k8s/chaos/a.yaml": {"tests/test_a.py"},
        "README.md": {"tests/test_a.py"},
        "covered.txt": {"tests/test_a.py"},
        "tools": {"tests/contracts/test_b.py"},
        "tools/x.json": {"tests/contracts/test_b.py"},
    }
    everything = {
        "README.md": ["tests/test_a.py"],
        "k8s": ["tests/test_a.py"],
        "k8s/chaos": ["tests/test_a.py"],
        "k8s/chaos/a.yaml": ["tests/test_a.py"],
        "tools": ["tests/contracts/test_b.py"],
        "tools/x.json": ["tests/contracts/test_b.py"],
    }
    assert uncopied_reads(tmp_path, ["tests", "covered.txt"], reads) == everything
    partial = uncopied_reads(tmp_path, ["tests", "k8s/chaos/a.yaml"], reads)
    assert sorted(partial) == ["README.md", "covered.txt", "tools", "tools/x.json"]
    assert (
        uncopied_reads(tmp_path, ["README.md", "k8s", "tools", "covered.txt"], reads)
        == {}
    )
