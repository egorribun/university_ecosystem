"""Observable deletion behavior for ``app.core.config._NamespaceView``."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from app.core.config import _NamespaceView


class _SampleMixin:
    """Minimal mixin stand-in for namespace view tests."""


def test_namespace_view_deletes_delegated_attribute_and_ignores_missing() -> None:
    parent = SimpleNamespace(removed="gone", kept="stay")
    view = _NamespaceView(parent, _SampleMixin)

    del view.removed

    assert not hasattr(parent, "removed")
    assert parent.kept == "stay"
    assert view.kept == "stay"

    # Deleting an attribute absent from the parent is silently accepted.
    del view.missing_attr

    assert not hasattr(parent, "missing_attr")
    assert parent.kept == "stay"


def test_namespace_view_deletes_slot_on_view_without_touching_parent() -> None:
    parent = SimpleNamespace(_mixin_cls="parent_marker", kept="stay")
    view = _NamespaceView(parent, _SampleMixin)

    assert view._mixin_cls is _SampleMixin

    del view._mixin_cls

    # Parent's same-named attribute survives untouched.
    assert parent._mixin_cls == "parent_marker"
    assert parent.kept == "stay"
    # The view lost its own slot: reading falls through to parent and repr fails.
    assert view._mixin_cls == "parent_marker"
    with pytest.raises(AttributeError):
        repr(view)
