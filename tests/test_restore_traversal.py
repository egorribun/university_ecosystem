"""The secrets policy chain asks each restore question once and keeps no stale one."""

from __future__ import annotations

import sys
from collections import Counter
from types import FrameType, ModuleType
from typing import Any

import pytest

from tests import test_verify_secrets_baseline as policy_tests
from tests.helpers.restore_traversal import once_per_traversal, restore_layers

PATH = "quality/semgrep-dispositions.json"


def test_one_question_about_a_live_file_reaches_each_layer_once() -> None:
    layers = restore_layers(policy_tests)
    unwrapped = {
        getattr(layer, "__wrapped__", layer).__code__ for layer in layers.values()
    }
    live = (policy_tests._CLEANUP1212_ROOT / PATH).read_bytes()
    asked: Counter[tuple[str, str, bytes]] = Counter()

    def count(frame: FrameType, event: str, _arg: Any) -> None:
        if event == "call" and frame.f_code in unwrapped:
            question = frame.f_locals["path"], frame.f_locals["actual"]
            asked[(frame.f_code.co_name, *question)] += 1

    with pytest.MonkeyPatch.context() as patch:
        for name, layer in layers.items():
            patch.setattr(policy_tests, name, once_per_traversal(layer))
        previous = sys.getprofile()
        sys.setprofile(count)
        try:
            policy_tests._rumsender_source_if_current(PATH, live)
        finally:
            sys.setprofile(previous)

    # Several layers and several generations of the file took part.
    assert len({name for name, _path, _actual in asked}) > 3
    assert len({actual for _name, _path, actual in asked}) > 1
    assert max(asked.values()) == 1


def _layered(depth: int, pins: dict[int, bytes]) -> tuple[Any, list[int]]:
    """A chain shaped like the policy layers: each one asks the newer one twice."""

    asked: list[int] = []

    def newest(path: str, actual: bytes) -> bytes:
        asked.append(0)
        return actual

    layer = once_per_traversal(newest)
    for index in range(1, depth):

        def restore(
            path: str, actual: bytes, index: int = index, newer: Any = layer
        ) -> bytes:
            asked.append(index)
            restored = newer(path, newer(path, actual))
            assert restored != pins.get(index), f"refused by layer {index}"
            return restored

        layer = once_per_traversal(restore)
    return layer, asked


def test_the_work_grows_with_the_layers_and_not_with_their_square() -> None:
    oldest, asked = _layered(40, {})

    assert oldest(PATH, b"live") == b"live"

    assert sorted(asked) == list(range(40))


def test_the_next_call_sees_what_a_test_patched_in_between() -> None:
    pins: dict[int, bytes] = {}
    oldest, asked = _layered(4, pins)
    assert oldest(PATH, b"live") == b"live"

    pins[2] = b"live"
    with pytest.raises(AssertionError, match="refused by layer 2"):
        oldest(PATH, b"live")

    # A refusal is not kept, and it does not leave the traversal open.
    pins.clear()
    asked.clear()
    assert oldest(PATH, b"live") == b"live"
    assert sorted(asked) == list(range(4))


class _Carrying(bytes):
    """Bytes with something beside them, like a projected digest."""

    note: str


def _carrying(note: str) -> _Carrying:
    value = _Carrying(b"digest")
    value.note = note
    return value


def test_equal_bytes_that_carry_something_else_are_another_question() -> None:
    notes: list[str] = []

    def layer(path: str, actual: bytes) -> bytes:
        notes.append(getattr(actual, "note", "plain"))
        return actual

    asked = once_per_traversal(layer)

    def both(path: str, actual: bytes) -> bytes:
        for content in (_carrying("a"), _carrying("b"), b"digest", _carrying("a")):
            assert asked(path, content) is not None
        return actual

    once_per_traversal(both)(PATH, b"live")

    assert notes == ["a", "b", "plain"]


def test_only_the_restore_functions_of_the_module_itself_are_picked() -> None:
    module = ModuleType("layers")

    def source_layer(path: str, actual: bytes) -> bytes:
        return actual

    def live_bytes(path: str) -> bytes:
        return b""

    def policy_layer(policy: bytes) -> bytes:
        return policy

    def imported(path: str, actual: bytes) -> bytes:
        return actual

    for function in (source_layer, live_bytes, policy_layer):
        function.__module__ = module.__name__
    for function in (source_layer, live_bytes, policy_layer, imported):
        setattr(module, function.__name__, function)

    assert set(restore_layers(module)) == {"source_layer"}
