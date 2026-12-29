"""Contract tests confirming removal of the in-memory event DLQ."""

from __future__ import annotations

import ast
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]

_IN_MEMORY_FIELDS = (
    "in_memory_queue_depth",
    "in_memory_max_size",
    "in_memory_is_replaying",
    "in_memory_replayed",
    "in_memory_failed",
)


def _parse_module(relative_path: str) -> tuple[str, ast.Module]:
    """Read and parse a repository Python module."""
    source = (REPO_ROOT / relative_path).read_text(encoding="utf-8")
    return source, ast.parse(source, filename=relative_path)


def _find_top_level_function(
    tree: ast.Module, name: str
) -> ast.FunctionDef | ast.AsyncFunctionDef | None:
    """Return a top-level sync or async function by name."""
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and (
            node.name == name
        ):
            return node
    return None


def _find_top_level_class(tree: ast.Module, name: str) -> ast.ClassDef | None:
    """Return a top-level class definition by name."""
    for node in tree.body:
        if isinstance(node, ast.ClassDef) and node.name == name:
            return node
    return None


def _annotated_field_names(cls: ast.ClassDef) -> set[str]:
    """Collect annotated attribute names declared directly on a class."""
    fields: set[str] = set()
    for stmt in cls.body:
        if isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
            fields.add(stmt.target.id)
    return fields


def _imported_identifiers(tree: ast.Module) -> set[str]:
    """Collect module path segments, imported names, and aliases from imports."""
    identifiers: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                identifiers.update(alias.name.split("."))
                if alias.asname is not None:
                    identifiers.add(alias.asname)
        elif isinstance(node, ast.ImportFrom):
            if node.module is not None:
                identifiers.update(node.module.split("."))
            for alias in node.names:
                identifiers.add(alias.name)
                if alias.asname is not None:
                    identifiers.add(alias.asname)
    return identifiers


def test_event_dlq_module_is_removed() -> None:
    """The obsolete in-memory event DLQ module must not exist."""
    assert not (REPO_ROOT / "app" / "core" / "event_dlq.py").exists()


def test_events_module_has_no_dlq_hook_or_reference() -> None:
    """app/core/events.py must not define set_dlq or reference _dlq or event_dlq."""
    source, tree = _parse_module("app/core/events.py")

    defined_set_dlq = [
        node
        for node in ast.walk(tree)
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        and node.name == "set_dlq"
    ]
    dlq_attributes = [
        node
        for node in ast.walk(tree)
        if isinstance(node, ast.Attribute) and node.attr == "_dlq"
    ]
    dlq_names = [
        node
        for node in ast.walk(tree)
        if isinstance(node, ast.Name) and node.id in {"_dlq", "event_dlq"}
    ]

    assert defined_set_dlq == []
    assert dlq_attributes == []
    assert dlq_names == []
    assert "event_dlq" not in _imported_identifiers(tree)
    assert "set_dlq" not in source
    assert "_dlq" not in source
    assert "event_dlq" not in source


def test_lifespan_has_no_event_dlq_reference() -> None:
    """app/core/lifespan.py must not reference event_dlq or set_dlq."""
    source = (REPO_ROOT / "app" / "core" / "lifespan.py").read_text(encoding="utf-8")

    assert "event_dlq" not in source
    assert "set_dlq" not in source


def test_dlq_api_does_not_import_event_dlq_or_event_bus() -> None:
    """app/api/dlq.py must not import event_dlq or event_bus."""
    _, tree = _parse_module("app/api/dlq.py")
    imported = _imported_identifiers(tree)

    assert "event_dlq" not in imported
    assert "event_bus" not in imported


def test_dlq_api_does_not_expose_in_memory_fields() -> None:
    """app/api/dlq.py must not expose removed in-memory DLQ response fields."""
    source, tree = _parse_module("app/api/dlq.py")

    for class_name in ("DLQStatusResponse", "DLQReplayResponse"):
        cls = _find_top_level_class(tree, class_name)
        if cls is not None:
            fields = _annotated_field_names(cls)
            assert fields.isdisjoint(_IN_MEMORY_FIELDS)

    for field_name in _IN_MEMORY_FIELDS:
        assert field_name not in source


def test_dlq_api_trigger_replay_rejects_in_memory_target() -> None:
    """trigger_dlq_replay must not accept or advertise the in_memory target."""
    _, tree = _parse_module("app/api/dlq.py")
    replay_fn = _find_top_level_function(tree, "trigger_dlq_replay")
    assert replay_fn is not None

    fn_strings = [
        node.value
        for node in ast.walk(replay_fn)
        if isinstance(node, ast.Constant)
        and isinstance(node.value, str)
        and "in_memory" in node.value
    ]
    module_strings = [
        node.value
        for node in ast.walk(tree)
        if isinstance(node, ast.Constant)
        and isinstance(node.value, str)
        and "in_memory" in node.value
    ]

    assert fn_strings == []
    assert module_strings == []


def test_dlq_api_retains_durable_dead_letter_queue_endpoints() -> None:
    """app/api/dlq.py must keep status and replay endpoints on durable DLQ."""
    _, tree = _parse_module("app/api/dlq.py")

    status_fn = _find_top_level_function(tree, "get_dlq_status")
    replay_fn = _find_top_level_function(tree, "trigger_dlq_replay")
    assert status_fn is not None
    assert replay_fn is not None

    imports_durable_dlq = any(
        isinstance(node, ast.ImportFrom)
        and node.module == "app.workers.dead_letter_queue"
        and any(alias.name == "DeadLetterQueue" for alias in node.names)
        for node in tree.body
    )
    assert imports_durable_dlq

    for fn in (status_fn, replay_fn):
        uses_durable_dlq = any(
            isinstance(node, ast.Name) and node.id == "DeadLetterQueue"
            for node in ast.walk(fn)
        )
        assert uses_durable_dlq
