"""Answer each restore question of the secrets policy chain once per traversal.

A restore layer asks the newer layers for their predecessor, and asks them again
from inside its own restore. Each layer that binds a file therefore doubled the
work of all newer layers, and one test came to ask more than a million times.

Nothing can change a pin, a reversal or a file while one outermost call runs, so
the answers are kept for exactly that long. The next call starts empty and sees
whatever a test has patched in the meantime.
"""

from __future__ import annotations

import functools
import inspect
from collections.abc import Callable, Hashable
from types import FunctionType, ModuleType

__all__ = ["once_per_traversal", "restore_layers"]

Restorer = Callable[[str, bytes], bytes]


class _Traversal:
    answers: dict[Hashable, bytes] | None = None


def once_per_traversal(restorer: Restorer) -> Restorer:
    """Wrap ``restorer(path, actual)``; a refusal is raised and never kept."""

    @functools.wraps(restorer)
    def answer(path: str, actual: bytes) -> bytes:
        answers = _Traversal.answers
        outermost = answers is None
        if answers is None:
            answers = _Traversal.answers = {}
        try:
            # A projected digest carries its predecessor beside the bytes.
            beside = tuple(getattr(actual, "__dict__", {}).items())
            question = (restorer, path, type(actual), actual, beside)
            if question not in answers:
                answers[question] = restorer(path, actual)
            return answers[question]
        finally:
            if outermost:
                _Traversal.answers = None

    return answer


def restore_layers(module: ModuleType) -> dict[str, FunctionType]:
    """Return the functions of ``module`` that restore ``actual`` bytes of ``path``."""

    return {
        name: value
        for name, value in vars(module).items()
        if isinstance(value, FunctionType)
        and value.__module__ == module.__name__
        and list(inspect.signature(value).parameters) == ["path", "actual"]
    }
