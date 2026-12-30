from __future__ import annotations

import ast
import textwrap
from pathlib import Path

VERSIONS = Path(__file__).resolve().parents[1] / "alembic" / "versions"


def _inside_autocommit(node: ast.AST, parents: dict[ast.AST, ast.AST]) -> bool:
    current = parents.get(node)
    while current is not None:
        if isinstance(current, ast.With):
            for item in current.items:
                expression = item.context_expr
                if (
                    isinstance(expression, ast.Call)
                    and isinstance(expression.func, ast.Attribute)
                    and expression.func.attr == "autocommit_block"
                ):
                    return True
        current = parents.get(current)
    return False


def _docstring_constants(tree: ast.AST) -> set[ast.AST]:
    docstrings: set[ast.AST] = set()
    for node in ast.walk(tree):
        if (
            isinstance(
                node,
                (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef),
            )
            and node.body
            and isinstance(node.body[0], ast.Expr)
            and isinstance(node.body[0].value, ast.Constant)
            and isinstance(node.body[0].value.value, str)
        ):
            docstrings.add(node.body[0].value)
    return docstrings


def _find_unwrapped_concurrent_index_operations(
    source: str, filename: str
) -> list[str]:
    tree = ast.parse(source)
    parents = {
        child: parent
        for parent in ast.walk(tree)
        for child in ast.iter_child_nodes(parent)
    }
    docstrings = _docstring_constants(tree)
    findings: list[str] = []
    for node in ast.walk(tree):
        if node in docstrings:
            continue
        raw_concurrent = (
            isinstance(node, ast.Constant)
            and isinstance(node.value, str)
            and (
                "CREATE INDEX CONCURRENTLY" in node.value
                or "DROP INDEX CONCURRENTLY" in node.value
            )
        )
        kw_concurrent = (
            isinstance(node, ast.keyword)
            and node.arg == "postgresql_concurrently"
            and not (isinstance(node.value, ast.Constant) and node.value.value is False)
        )
        if (raw_concurrent or kw_concurrent) and not _inside_autocommit(node, parents):
            findings.append(f"{filename}:{getattr(node, 'lineno', 0)}")
    return findings


def test_every_concurrent_index_operation_uses_alembic_autocommit_block() -> None:
    findings: list[str] = []
    for path in VERSIONS.glob("*.py"):
        findings.extend(
            _find_unwrapped_concurrent_index_operations(
                path.read_text(encoding="utf-8"),
                path.name,
            )
        )
    assert findings == []


def test_docstrings_are_ignored_for_all_scopes() -> None:
    source = textwrap.dedent(
        '''\
        """CREATE INDEX CONCURRENTLY idx_mod ON t (c)
        DROP INDEX CONCURRENTLY idx_mod
        """


        class MigrationHelper:
            """CREATE INDEX CONCURRENTLY idx_cls ON t (c)
            DROP INDEX CONCURRENTLY idx_cls
            """


        def upgrade() -> None:
            """CREATE INDEX CONCURRENTLY idx_fn ON t (c)
            DROP INDEX CONCURRENTLY idx_fn
            """


        async def async_helper() -> None:
            """CREATE INDEX CONCURRENTLY idx_async ON t (c)
            DROP INDEX CONCURRENTLY idx_async
            """
        '''
    )
    assert _find_unwrapped_concurrent_index_operations(source, "docs.py") == []
    assert _find_unwrapped_concurrent_index_operations("", "empty.py") == []


def test_non_docstring_expressions_and_statements_remain_checked() -> None:
    source = textwrap.dedent(
        """\
        def first_non_str() -> None:
            123
            "CREATE INDEX CONCURRENTLY idx_a ON t (c)"


        def first_pass() -> None:
            pass
            "DROP INDEX CONCURRENTLY idx_b"


        def duplicate_text() -> None:
            "CREATE INDEX CONCURRENTLY idx_c ON t (c)"
            "CREATE INDEX CONCURRENTLY idx_c ON t (c)"


        def first_fstring(name: str) -> None:
            f"CREATE INDEX CONCURRENTLY {name} ON t (c)"
        """
    )
    assert _find_unwrapped_concurrent_index_operations(source, "edge.py") == [
        "edge.py:3",
        "edge.py:8",
        "edge.py:13",
        "edge.py:17",
    ]


def test_unwrapped_concurrent_index_operations_are_flagged() -> None:
    source = textwrap.dedent(
        """\
        _SQL = "CREATE INDEX CONCURRENTLY idx_var ON t (c)"
        op.execute("CREATE INDEX CONCURRENTLY idx_create ON t (c)")
        op.execute("DROP INDEX CONCURRENTLY idx_drop")
        op.create_index("idx_kw", "t", ["c"], postgresql_concurrently=True)
        """
    )
    assert _find_unwrapped_concurrent_index_operations(source, "sample.py") == [
        "sample.py:1",
        "sample.py:2",
        "sample.py:3",
        "sample.py:4",
    ]


def test_autocommit_block_and_false_flag_are_allowed() -> None:
    source = textwrap.dedent(
        """\
        def upgrade() -> None:
            with op.get_context().autocommit_block():
                _SQL = "CREATE INDEX CONCURRENTLY idx_var ON t (c)"
                op.execute(_SQL)
                op.execute("CREATE INDEX CONCURRENTLY idx_create ON t (c)")
                op.execute("DROP INDEX CONCURRENTLY idx_drop")
                op.create_index("idx_kw", "t", ["c"], postgresql_concurrently=True)
            op.create_index("idx_false", "t", ["c"], postgresql_concurrently=False)
        """
    )
    assert _find_unwrapped_concurrent_index_operations(source, "ok.py") == []
