"""Ensure mutmut's isolated tree contains every repository-contract input."""

from __future__ import annotations

import ast
import tomllib
from dataclasses import dataclass, field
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
    ".agents/plugins": (
        "test_quality_configuration skips when the plugin is absent; "
        "test_ci_scripts_hardening and test_docs_source_alignment_static "
        "walk up to the checkout that holds it"
    ),
    ".env.docker": (
        "git-ignored local file with the developer's secrets; test_ci_scripts_hardening "
        "runs its Compose teardown check only where the file exists"
    ),
    "cspell.json": "test_cspell_gate_contract skips when the spelling gate assets are absent",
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


@dataclass(frozen=True)
class _HelperJoin:
    base: str
    position: int | None
    name: str | None


@dataclass
class _Scope:
    anchors: dict[str, str] = field(default_factory=dict)
    strings: dict[str, tuple[str, ...]] = field(default_factory=dict)
    sequences: dict[str, tuple[str, ...]] = field(default_factory=dict)
    params: dict[str, str] = field(default_factory=dict)
    helpers: dict[str, tuple[_HelperJoin, ...]] = field(default_factory=dict)

    def copy(self) -> _Scope:
        return _Scope(
            anchors=dict(self.anchors),
            strings=dict(self.strings),
            sequences=dict(self.sequences),
            params=dict(self.params),
            helpers=dict(self.helpers),
        )

    def shadow(self, name: str) -> None:
        self.anchors.pop(name, None)
        self.strings.pop(name, None)
        self.sequences.pop(name, None)
        self.params.pop(name, None)
        self.helpers.pop(name, None)


@dataclass(frozen=True)
class _ScanContext:
    test: Path
    root: Path
    test_rel: str
    reads: dict[str, set[str]]
    helper_joins: list[_HelperJoin] | None = None
    param_specs: dict[str, tuple[int | None, str | None]] | None = None


def _div_chain(node: ast.BinOp) -> tuple[ast.expr, list[ast.expr]]:
    parts: list[ast.expr] = []
    current: ast.expr = node
    while isinstance(current, ast.BinOp) and isinstance(current.op, ast.Div):
        parts.append(current.right)
        current = current.left
    return current, parts[::-1]


def _string_values(node: ast.expr, scope: _Scope) -> tuple[str, ...] | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return (node.value,)
    if isinstance(node, ast.Name):
        return scope.strings.get(node.id)
    return None


def _string_sequence(node: ast.expr, scope: _Scope) -> tuple[str, ...] | None:
    if isinstance(node, ast.Name):
        return scope.sequences.get(node.id)
    if not isinstance(node, (ast.Tuple, ast.List, ast.Set)) or not node.elts:
        return None
    items: list[str] = []
    for element in node.elts:
        values = _string_values(element, scope)
        if values is None:
            return None
        items.extend(values)
    return tuple(dict.fromkeys(items))


def _normalize_relative(parts: tuple[str, ...] | list[str]) -> str | None:
    joined = "/".join(part for part in parts if part).replace("\\", "/")
    if joined.startswith("/") or any(c in joined for c in "*?[{$"):
        return None
    segments = [segment for segment in joined.split("/") if segment and segment != "."]
    if ".." in segments:
        return None
    return "/".join(segments)


def _joined_anchor(node: ast.expr, scope: _Scope) -> str | None:
    if not isinstance(node, ast.BinOp) or not isinstance(node.op, ast.Div):
        return None
    base_node, parts = _div_chain(node)
    if not isinstance(base_node, ast.Name) or base_node.id not in scope.anchors:
        return None
    segments = [scope.anchors[base_node.id]]
    for part in parts:
        values = _string_values(part, scope)
        if values is None or len(values) != 1:
            return None
        segments.append(values[0])
    return _normalize_relative(segments)


def _record_read(
    reads: dict[str, set[str]], test_rel: str, base: str, value: str
) -> None:
    relative = _normalize_relative((base, value))
    if not relative:
        return
    reads.setdefault(relative, set()).add(test_rel)


def _record_binop_join(node: ast.BinOp, scope: _Scope, ctx: _ScanContext) -> None:
    if not isinstance(node.op, ast.Div):
        return
    base_node, parts = _div_chain(node)
    if not isinstance(base_node, ast.Name) or base_node.id not in scope.anchors:
        return
    bases = (scope.anchors[base_node.id],)
    for part in parts[:-1]:
        values = _string_values(part, scope)
        if values is None:
            return
        bases = tuple(
            "/".join(segment for segment in (base, value) if segment)
            for base in bases
            for value in values
        )
    last = parts[-1]
    last_values = _string_values(last, scope)
    if last_values is not None:
        for base in bases:
            for value in last_values:
                _record_read(ctx.reads, ctx.test_rel, base, value)
        return
    if (
        ctx.helper_joins is not None
        and ctx.param_specs is not None
        and isinstance(last, ast.Name)
        and last.id in scope.params
    ):
        position, name = ctx.param_specs[scope.params[last.id]]
        for base in bases:
            ctx.helper_joins.append(
                _HelperJoin(base=base, position=position, name=name)
            )


def _record_helper_call(node: ast.Call, scope: _Scope, ctx: _ScanContext) -> None:
    if not isinstance(node.func, ast.Name) or node.func.id not in scope.helpers:
        return
    positional: list[ast.expr] = []
    for arg in node.args:
        if isinstance(arg, ast.Starred):
            break
        positional.append(arg)
    keywords = {kw.arg: kw.value for kw in node.keywords if kw.arg is not None}
    for join in scope.helpers[node.func.id]:
        arg_expr: ast.expr | None = None
        if join.position is not None and join.position < len(positional):
            arg_expr = positional[join.position]
        elif join.name is not None and join.name in keywords:
            arg_expr = keywords[join.name]
        if arg_expr is None:
            continue
        values = _string_values(arg_expr, scope)
        if values is not None:
            for value in values:
                _record_read(ctx.reads, ctx.test_rel, join.base, value)


def _target_names(target: ast.expr) -> list[str]:
    if isinstance(target, ast.Name):
        return [target.id]
    if isinstance(target, (ast.Tuple, ast.List)):
        names: list[str] = []
        for element in target.elts:
            names.extend(_target_names(element))
        return names
    if isinstance(target, ast.Starred):
        return _target_names(target.value)
    return []


def _arg_names(args: ast.arguments) -> list[str]:
    names = [arg.arg for arg in (*args.posonlyargs, *args.args, *args.kwonlyargs)]
    if args.vararg is not None:
        names.append(args.vararg.arg)
    if args.kwarg is not None:
        names.append(args.kwarg.arg)
    return names


def _param_specs(
    fn: ast.FunctionDef | ast.AsyncFunctionDef,
) -> dict[str, tuple[int | None, str | None]]:
    specs: dict[str, tuple[int | None, str | None]] = {}
    for index, arg in enumerate(fn.args.posonlyargs):
        specs[arg.arg] = (index, None)
    offset = len(fn.args.posonlyargs)
    for index, arg in enumerate(fn.args.args):
        specs[arg.arg] = (offset + index, arg.arg)
    for arg in fn.args.kwonlyargs:
        specs[arg.arg] = (None, arg.arg)
    return specs


def _assign_name(name: str, value: ast.expr, scope: _Scope, ctx: _ScanContext) -> None:
    directory = _anchor_of(value, ctx.test, ctx.root)
    anchor_path = _joined_anchor(value, scope)
    strings = _string_values(value, scope)
    sequences = _string_sequence(value, scope)
    scope.shadow(name)
    if directory is not None:
        scope.anchors[name] = directory
    elif anchor_path is not None:
        scope.anchors[name] = anchor_path
    elif strings is not None:
        scope.strings[name] = strings
    elif sequences is not None:
        scope.sequences[name] = sequences


def _terminates(body: list[ast.stmt]) -> bool:
    return bool(body) and isinstance(
        body[-1], (ast.Return, ast.Raise, ast.Break, ast.Continue)
    )


def _merge_into(target: _Scope, branches: list[_Scope]) -> None:
    if not branches:
        return
    anchor_keys = {name for branch in branches for name in branch.anchors}
    target.anchors = {
        name: value
        for name in anchor_keys
        if (value := branches[0].anchors.get(name)) is not None
        and all(branch.anchors.get(name) == value for branch in branches[1:])
    }
    helper_keys = {name for branch in branches for name in branch.helpers}
    target.helpers = {
        name: value
        for name in helper_keys
        if (value := branches[0].helpers.get(name)) is not None
        and all(branch.helpers.get(name) == value for branch in branches[1:])
    }
    string_keys = {name for branch in branches for name in branch.strings}
    target.strings = {
        name: tuple(
            dict.fromkeys(
                item for branch in branches for item in branch.strings.get(name, ())
            )
        )
        for name in string_keys
    }
    sequence_keys = {name for branch in branches for name in branch.sequences}
    target.sequences = {
        name: tuple(
            dict.fromkeys(
                item for branch in branches for item in branch.sequences.get(name, ())
            )
        )
        for name in sequence_keys
    }
    merged_params: dict[str, str] = {}
    for branch in branches:
        merged_params.update(branch.params)
    target.params = merged_params


def _visit_expr(node: ast.expr, scope: _Scope, ctx: _ScanContext) -> None:
    if isinstance(node, ast.BinOp):
        _record_binop_join(node, scope, ctx)
        _visit_expr(node.left, scope, ctx)
        _visit_expr(node.right, scope, ctx)
        return
    if isinstance(node, ast.Call):
        _record_helper_call(node, scope, ctx)
        _visit_expr(node.func, scope, ctx)
        for arg in node.args:
            _visit_expr(arg, scope, ctx)
        for keyword in node.keywords:
            _visit_expr(keyword.value, scope, ctx)
        return
    if isinstance(node, ast.Lambda):
        for default in (*node.args.defaults, *node.args.kw_defaults):
            if default is not None:
                _visit_expr(default, scope, ctx)
        lambda_scope = scope.copy()
        lambda_scope.params.clear()
        for name in _arg_names(node.args):
            lambda_scope.shadow(name)
        _visit_expr(node.body, lambda_scope, ctx)
        return
    if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
        comp_scope = scope.copy()
        for generator in node.generators:
            _visit_expr(generator.iter, comp_scope, ctx)
            iter_strings = _string_sequence(generator.iter, comp_scope)
            for name in _target_names(generator.target):
                comp_scope.shadow(name)
            if isinstance(generator.target, ast.Name) and iter_strings is not None:
                comp_scope.strings[generator.target.id] = iter_strings
            for condition in generator.ifs:
                _visit_expr(condition, comp_scope, ctx)
        if isinstance(node, ast.DictComp):
            _visit_expr(node.key, comp_scope, ctx)
            _visit_expr(node.value, comp_scope, ctx)
        else:
            _visit_expr(node.elt, comp_scope, ctx)
        return
    if isinstance(node, ast.NamedExpr):
        _visit_expr(node.value, scope, ctx)
        _assign_name(node.target.id, node.value, scope, ctx)
        return
    for child in ast.iter_child_nodes(node):
        if isinstance(child, ast.expr):
            _visit_expr(child, scope, ctx)


def _visit_function(
    stmt: ast.FunctionDef | ast.AsyncFunctionDef,
    body_base_scope: _Scope,
    sig_scope: _Scope,
    ctx: _ScanContext,
) -> None:
    for decorator in stmt.decorator_list:
        _visit_expr(decorator, sig_scope, ctx)
    for default in (*stmt.args.defaults, *stmt.args.kw_defaults):
        if default is not None:
            _visit_expr(default, sig_scope, ctx)
    fn_scope = body_base_scope.copy()
    fn_scope.params.clear()
    for name in _arg_names(stmt.args):
        fn_scope.shadow(name)
    inner_ctx = _ScanContext(
        test=ctx.test, root=ctx.root, test_rel=ctx.test_rel, reads=ctx.reads
    )
    _visit_block(stmt.body, fn_scope, inner_ctx)


def _visit_class(
    stmt: ast.ClassDef,
    method_base_scope: _Scope,
    exec_scope: _Scope,
    ctx: _ScanContext,
) -> None:
    for base in stmt.bases:
        _visit_expr(base, exec_scope, ctx)
    for keyword in stmt.keywords:
        _visit_expr(keyword.value, exec_scope, ctx)
    for decorator in stmt.decorator_list:
        _visit_expr(decorator, exec_scope, ctx)
    class_scope = exec_scope.copy()
    class_scope.params.clear()
    inner_ctx = _ScanContext(
        test=ctx.test, root=ctx.root, test_rel=ctx.test_rel, reads=ctx.reads
    )
    for item in stmt.body:
        if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
            _visit_function(item, method_base_scope, class_scope, inner_ctx)
        elif isinstance(item, ast.ClassDef):
            _visit_class(item, method_base_scope, class_scope, inner_ctx)
        else:
            _visit_stmt(item, class_scope, inner_ctx)


def _visit_block(body: list[ast.stmt], scope: _Scope, ctx: _ScanContext) -> None:
    for statement in body:
        _visit_stmt(statement, scope, ctx)


def _visit_stmt(stmt: ast.stmt, scope: _Scope, ctx: _ScanContext) -> None:
    if isinstance(stmt, ast.Assign):
        _visit_expr(stmt.value, scope, ctx)
        if len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
            _assign_name(stmt.targets[0].id, stmt.value, scope, ctx)
        else:
            for target in stmt.targets:
                _visit_expr(target, scope, ctx)
                for name in _target_names(target):
                    scope.shadow(name)
        return
    if isinstance(stmt, ast.AnnAssign):
        if stmt.value is not None:
            _visit_expr(stmt.value, scope, ctx)
            if isinstance(stmt.target, ast.Name):
                _assign_name(stmt.target.id, stmt.value, scope, ctx)
            else:
                _visit_expr(stmt.target, scope, ctx)
                for name in _target_names(stmt.target):
                    scope.shadow(name)
        return
    if isinstance(stmt, ast.AugAssign):
        _visit_expr(stmt.value, scope, ctx)
        _visit_expr(stmt.target, scope, ctx)
        for name in _target_names(stmt.target):
            scope.shadow(name)
        return
    if isinstance(stmt, ast.Delete):
        for target in stmt.targets:
            _visit_expr(target, scope, ctx)
            for name in _target_names(target):
                scope.shadow(name)
        return
    if isinstance(stmt, (ast.For, ast.AsyncFor)):
        _visit_expr(stmt.iter, scope, ctx)
        iter_strings = _string_sequence(stmt.iter, scope)
        loop_scope = scope.copy()
        for name in _target_names(stmt.target):
            loop_scope.shadow(name)
            scope.shadow(name)
        if isinstance(stmt.target, ast.Name) and iter_strings is not None:
            loop_scope.strings[stmt.target.id] = iter_strings
        _visit_block(stmt.body, loop_scope, ctx)
        _visit_block(stmt.orelse, scope, ctx)
        _merge_into(scope, [loop_scope, scope])
        return
    if isinstance(stmt, (ast.With, ast.AsyncWith)):
        for item in stmt.items:
            _visit_expr(item.context_expr, scope, ctx)
            if item.optional_vars is not None:
                for name in _target_names(item.optional_vars):
                    scope.shadow(name)
        _visit_block(stmt.body, scope, ctx)
        return
    if isinstance(stmt, ast.If):
        _visit_expr(stmt.test, scope, ctx)
        then_scope = scope.copy()
        else_scope = scope.copy()
        _visit_block(stmt.body, then_scope, ctx)
        _visit_block(stmt.orelse, else_scope, ctx)
        live = [
            branch
            for body, branch in ((stmt.body, then_scope), (stmt.orelse, else_scope))
            if not _terminates(body)
        ]
        _merge_into(scope, live)
        return
    if isinstance(stmt, ast.While):
        _visit_expr(stmt.test, scope, ctx)
        body_scope = scope.copy()
        _visit_block(stmt.body, body_scope, ctx)
        _visit_block(stmt.orelse, scope, ctx)
        _merge_into(scope, [body_scope, scope])
        return
    if isinstance(stmt, (ast.Try, ast.TryStar)):
        try_scope = scope.copy()
        _visit_block(stmt.body, try_scope, ctx)
        live = []
        if not _terminates(stmt.body):
            else_scope = try_scope.copy()
            _visit_block(stmt.orelse, else_scope, ctx)
            if not _terminates(stmt.orelse):
                live.append(else_scope)
        for handler in stmt.handlers:
            handler_scope = scope.copy()
            if handler.type is not None:
                _visit_expr(handler.type, handler_scope, ctx)
            if handler.name is not None:
                handler_scope.shadow(handler.name)
            _visit_block(handler.body, handler_scope, ctx)
            if not _terminates(handler.body):
                live.append(handler_scope)
        _merge_into(scope, live)
        _visit_block(stmt.finalbody, scope, ctx)
        return
    if isinstance(stmt, ast.Match):
        _visit_expr(stmt.subject, scope, ctx)
        live_cases: list[_Scope] = []
        has_irrefutable = False
        for case in stmt.cases:
            if (
                case.guard is None
                and isinstance(case.pattern, ast.MatchAs)
                and case.pattern.pattern is None
            ):
                has_irrefutable = True
            case_scope = scope.copy()
            if case.guard is not None:
                _visit_expr(case.guard, case_scope, ctx)
            _visit_block(case.body, case_scope, ctx)
            if not _terminates(case.body):
                live_cases.append(case_scope)
        if not has_irrefutable:
            live_cases.append(scope)
        _merge_into(scope, live_cases)
        return
    if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
        _visit_function(stmt, scope, scope, ctx)
        scope.shadow(stmt.name)
        return
    if isinstance(stmt, ast.ClassDef):
        _visit_class(stmt, scope, scope, ctx)
        scope.shadow(stmt.name)
        return
    for child in ast.iter_child_nodes(stmt):
        if isinstance(child, ast.expr):
            _visit_expr(child, scope, ctx)


def repository_reads(root: Path) -> dict[str, set[str]]:
    """Map every repository path that a test joins onto ``Path(__file__)``'s root."""

    reads: dict[str, set[str]] = {}
    for test in sorted((root / "tests").rglob("*.py")):
        try:
            tree = ast.parse(test.read_text(encoding="utf-8"))
        except SyntaxError:
            continue
        test_rel = test.relative_to(root).as_posix()
        module_scope = _Scope()
        functions: dict[str, ast.FunctionDef | ast.AsyncFunctionDef] = {}
        collect_ctx = _ScanContext(test=test, root=root, test_rel=test_rel, reads={})
        for statement in tree.body:
            if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef)):
                functions[statement.name] = statement
            elif isinstance(statement, ast.ClassDef):
                functions.pop(statement.name, None)
            else:
                _visit_stmt(statement, module_scope, collect_ctx)
                if isinstance(statement, ast.Assign):
                    for target in statement.targets:
                        for name in _target_names(target):
                            functions.pop(name, None)
                elif (
                    isinstance(statement, ast.AnnAssign) and statement.value is not None
                ):
                    for name in _target_names(statement.target):
                        functions.pop(name, None)
                elif isinstance(statement, ast.Delete):
                    for target in statement.targets:
                        for name in _target_names(target):
                            functions.pop(name, None)
        helpers: dict[str, tuple[_HelperJoin, ...]] = {}
        for fn_name, fn in functions.items():
            specs = _param_specs(fn)
            joins: list[_HelperJoin] = []
            fn_scope = module_scope.copy()
            for name in _arg_names(fn.args):
                fn_scope.shadow(name)
            fn_scope.params = {name: name for name in specs}
            helper_ctx = _ScanContext(
                test=test,
                root=root,
                test_rel=test_rel,
                reads={},
                helper_joins=joins,
                param_specs=specs,
            )
            _visit_block(fn.body, fn_scope, helper_ctx)
            if joins:
                helpers[fn_name] = tuple(dict.fromkeys(joins))
        module_scope.helpers = helpers
        exec_scope = _Scope(helpers=dict(helpers))
        scan_ctx = _ScanContext(test=test, root=root, test_rel=test_rel, reads=reads)
        for statement in tree.body:
            if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef)):
                _visit_function(statement, module_scope, exec_scope, scan_ctx)
            elif isinstance(statement, ast.ClassDef):
                _visit_class(statement, module_scope, exec_scope, scan_ctx)
            else:
                _visit_stmt(statement, exec_scope, scan_ctx)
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


def test_the_scan_finds_variable_loop_and_helper_reads(tmp_path: Path) -> None:
    (tmp_path / "tests").mkdir()
    (tmp_path / "docs").mkdir()
    for filename in (
        "mod.md",
        "skill.md",
        "typed.md",
        "a.md",
        "b.md",
        "c.md",
        "d.md",
        "h.md",
        "kw.md",
        "v.md",
        "l1.md",
        "l2.md",
        "s1.md",
        "s2.md",
        "comp.md",
        "sub.md",
        "still_repo.md",
        "fixed.md",
        "caller_rel.md",
    ):
        (tmp_path / "docs" / filename).write_text(filename, encoding="utf-8")
    (tmp_path / "tests" / "test_extended.py").write_text(
        "from pathlib import Path\n"
        "ROOT = Path(__file__).resolve().parents[1]\n"
        "root = Path(__file__).resolve().parents[1]\n"
        "DOCS = ROOT / 'docs'\n"
        "MODULE_DOC = 'docs/mod.md'\n"
        "rel = 'docs/mod_rel.md'\n"
        "PATHS = ('docs/c.md', 'docs/d.md')\n"
        "def _read(rel: str) -> str:\n"
        "    return (ROOT / rel).read_text(encoding='utf-8')\n"
        "def _read_sub(name: str) -> str:\n"
        "    return (ROOT / 'docs' / name).read_text(encoding='utf-8')\n"
        "def _compose(path: str) -> Path:\n"
        "    return ROOT / path\n"
        "def _read_other(path: Path) -> str:\n"
        "    return path.read_text(encoding='utf-8')\n"
        "def _read_fixed(rel: str) -> str:\n"
        "    rel = 'docs/fixed.md'\n"
        "    return (ROOT / rel).read_text(encoding='utf-8')\n"
        "def _read_dynamic(rel: str) -> str:\n"
        "    rel = str(rel).strip()\n"
        "    return (ROOT / rel).read_text(encoding='utf-8')\n"
        "def test_reads(tmp_path: Path) -> None:\n"
        "    _read_other(ROOT / MODULE_DOC)\n"
        "    skill_path = 'docs/skill.md'\n"
        "    _read_other(ROOT / skill_path)\n"
        "    typed_doc: str = 'docs/typed.md'\n"
        "    (ROOT / typed_doc).read_text()\n"
        "    for p in ('docs/a.md', 'docs/b.md'):\n"
        "        (ROOT / p).read_text()\n"
        "    for p in PATHS:\n"
        "        (ROOT / p).read_text()\n"
        "    local_set = {'docs/s1.md', 'docs/s2.md'}\n"
        "    for p in local_set:\n"
        "        (ROOT / p).read_text()\n"
        "    _read('docs/h.md')\n"
        "    _read(rel='docs/kw.md')\n"
        "    var_path = 'docs/v.md'\n"
        "    _read(var_path)\n"
        "    for item in ['docs/l1.md', 'docs/l2.md']:\n"
        "        _read(item)\n"
        "    _compose('docs/comp.md')\n"
        "    _read_sub('sub.md')\n"
        "    _read('docs/caller_rel.md')\n"
        "    _read_fixed('docs/not_read.md')\n"
        "    _read_dynamic('docs/not_read_dyn.md')\n"
        "    (ROOT / '.').exists()\n"
        "    (ROOT / './docs/mod.md').read_text()\n"
        "    root = tmp_path\n"
        "    _read_other(root / 'x')\n"
        "def test_shadowed_anchor_and_helper(tmp_path: Path) -> None:\n"
        "    ROOT = tmp_path\n"
        "    (ROOT / 'local.md').read_text()\n"
        "    _read('docs/still_repo.md')\n"
        "    _read = lambda value: value\n"
        "    _read('docs/shadow_fn.md')\n",
        encoding="utf-8",
    )

    reads = repository_reads(tmp_path)

    expected = {
        "docs",
        "docs/mod.md",
        "docs/skill.md",
        "docs/typed.md",
        "docs/a.md",
        "docs/b.md",
        "docs/c.md",
        "docs/d.md",
        "docs/h.md",
        "docs/kw.md",
        "docs/v.md",
        "docs/l1.md",
        "docs/l2.md",
        "docs/s1.md",
        "docs/s2.md",
        "docs/comp.md",
        "docs/sub.md",
        "docs/still_repo.md",
        "docs/fixed.md",
        "docs/caller_rel.md",
    }
    assert reads == {path: {"tests/test_extended.py"} for path in expected}
