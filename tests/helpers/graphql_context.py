"""The execution context Strawberry hands to a schema extension."""

from typing import Any

from strawberry.types import ExecutionContext


def execution_context(
    query: str | None, extensions: dict[str, Any] | None = None
) -> ExecutionContext:
    """Strawberry's own context object for ``query`` and the request extensions."""
    return ExecutionContext(
        query=query,
        schema=None,
        allowed_operations=(),
        operation_extensions=extensions,
    )
