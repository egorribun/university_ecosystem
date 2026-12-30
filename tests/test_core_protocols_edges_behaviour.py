"""Conformance to the analytics protocol and user ID extraction."""

import importlib.util
import sys
import uuid
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

from app.core.protocols import UserAnalyticsServiceProtocol, extract_user_id


def test_user_analytics_protocol_runtime_checkable_conformance() -> None:
    from app.services.user.analytics_service import UserAnalyticsService

    class CompleteAnalytics:
        async def get_attendance_stats(
            self,
            *,
            user_id: uuid.UUID | str,
            period_days: int,
            period_key: str | None = None,
            cache: Any | None = None,
            skip_cache: bool = False,
        ) -> dict[str, Any]:
            return {"kind": "attendance", "skip_cache": skip_cache}

        async def get_grade_stats(
            self,
            *,
            user_id: uuid.UUID | str,
            period_days: int,
            period_key: str | None = None,
            cache: Any | None = None,
            skip_cache: bool = False,
        ) -> dict[str, Any]:
            return {"kind": "grades", "skip_cache": skip_cache}

        async def get_participation_stats(
            self,
            *,
            user_id: uuid.UUID | str,
            period_days: int,
            period_key: str | None = None,
            cache: Any | None = None,
            skip_cache: bool = False,
        ) -> dict[str, Any]:
            return {"kind": "participation", "skip_cache": skip_cache}

    class IncompleteAnalytics:
        async def get_attendance_stats(
            self,
            *,
            user_id: uuid.UUID | str,
            period_days: int,
            period_key: str | None = None,
            cache: Any | None = None,
            skip_cache: bool = False,
        ) -> dict[str, Any]:
            return {}

        async def get_grade_stats(
            self,
            *,
            user_id: uuid.UUID | str,
            period_days: int,
            period_key: str | None = None,
            cache: Any | None = None,
            skip_cache: bool = False,
        ) -> dict[str, Any]:
            return {}

    assert issubclass(UserAnalyticsService, UserAnalyticsServiceProtocol)
    assert isinstance(UserAnalyticsService(db=object()), UserAnalyticsServiceProtocol)
    assert isinstance(CompleteAnalytics(), UserAnalyticsServiceProtocol)
    assert not isinstance(IncompleteAnalytics(), UserAnalyticsServiceProtocol)


def test_extract_user_id_accepts_uuid_formats_and_objects() -> None:
    expected = uuid.UUID("00000000-0000-0000-0000-0000000000ab")

    class UserWithId:
        def __init__(self, user_id: uuid.UUID) -> None:
            self.id = user_id

    assert extract_user_id(expected) is expected
    assert extract_user_id("00000000-0000-0000-0000-0000000000ab") == expected
    assert extract_user_id("00000000-0000-0000-0000-0000000000AB") == expected
    assert extract_user_id("{00000000-0000-0000-0000-0000000000ab}") == expected
    assert extract_user_id("000000000000000000000000000000ab") == expected
    assert extract_user_id(UserWithId(expected)) is expected


@pytest.mark.parametrize(
    ("raw_value", "expected_message"),
    [
        ("not-a-uuid", "extract_user_id: 'not-a-uuid' is not a valid UUID string"),
        ("", "extract_user_id: '' is not a valid UUID string"),
        ("caf\u00e9", "extract_user_id: 'caf\u00e9' is not a valid UUID string"),
    ],
)
def test_extract_user_id_rejects_invalid_strings(
    raw_value: str, expected_message: str
) -> None:
    with pytest.raises(ValueError) as exc_info:
        extract_user_id(raw_value)

    assert str(exc_info.value) == expected_message
    assert isinstance(exc_info.value.__cause__, ValueError)


def _load_mutated_module(tmp_path: Path, name: str, code: str) -> ModuleType:
    module_path = tmp_path / f"{name}.py"
    module_path.write_text(code, encoding="utf-8")
    spec = importlib.util.spec_from_file_location(name, module_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    try:
        spec.loader.exec_module(module)
    finally:
        sys.modules.pop(name, None)
    return module


def _mutated_source(rel_path: str, source: str) -> str:
    if "mutmut.mutation.trampoline" in source or "__mutmut_orig" in source:
        return source
    from mutmut.mutation import file_mutation as fm

    return fm.mutate_file_contents(rel_path, source).code


def test_runtime_checkable_protocols_stay_clean_under_mutmut(tmp_path: Path) -> None:
    import ast

    repo_root = Path(__file__).resolve().parents[1]
    app_dir = repo_root / "app"

    offenders: dict[str, list[str]] = {}
    mutated_sources: dict[str, str] = {}

    for py_file in sorted(app_dir.rglob("*.py")):
        source = py_file.read_text(encoding="utf-8")
        if "Protocol" not in source:
            continue

        tree = ast.parse(source, filename=str(py_file))
        proto_names = {
            node.name
            for node in ast.walk(tree)
            if isinstance(node, ast.ClassDef)
            and any("Protocol" in ast.unparse(base) for base in node.bases)
            and any(
                ast.unparse(dec).split(".")[-1] == "runtime_checkable"
                for dec in node.decorator_list
            )
        }
        if not proto_names:
            continue

        rel_path = py_file.relative_to(repo_root).as_posix()
        mutated_code = _mutated_source(rel_path, source)
        mutated_sources[rel_path] = mutated_code

        mutated_tree = ast.parse(mutated_code, filename=rel_path)
        for node in ast.walk(mutated_tree):
            if isinstance(node, ast.ClassDef) and node.name in proto_names:
                injected = [
                    stmt.name
                    for stmt in node.body
                    if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef))
                    and "__mutmut_" in stmt.name
                ]
                if injected:
                    offenders[f"{rel_path}:{node.name}"] = injected

    assert not offenders, (
        f"mutmut injected methods into runtime_checkable protocols: {offenders}"
    )

    proto_rel = "app/core/protocols.py"
    proto_mod = _load_mutated_module(
        tmp_path, "mutated_protocols", mutated_sources[proto_rel]
    )

    analytics_rel = "app/services/user/analytics_service.py"
    analytics_source = (repo_root / analytics_rel).read_text(encoding="utf-8")
    analytics_code = _mutated_source(analytics_rel, analytics_source)
    analytics_mod = _load_mutated_module(
        tmp_path, "mutated_analytics_service", analytics_code
    )

    mutated_proto_cls = vars(proto_mod)["UserAnalyticsServiceProtocol"]
    mutated_service_cls = vars(analytics_mod)["UserAnalyticsService"]
    assert issubclass(mutated_service_cls, mutated_proto_cls)
    assert isinstance(mutated_service_cls(db=object()), mutated_proto_cls)

    rl_rel = "app/core/ratelimit/contract.py"
    rl_mod = _load_mutated_module(
        tmp_path, "mutated_ratelimit_contract", mutated_sources[rl_rel]
    )

    from app.core.ratelimit.strategies.memory import MemorySlidingWindowStrategy
    from app.core.ratelimit.strategies.redis import RedisSlidingWindowStrategy

    memory_rel = "app/core/ratelimit/strategies/memory.py"
    memory_source = (repo_root / memory_rel).read_text(encoding="utf-8")
    memory_code = _mutated_source(memory_rel, memory_source)
    memory_mod = _load_mutated_module(tmp_path, "mutated_memory_strategy", memory_code)

    mutated_rl_proto = vars(rl_mod)["RateLimitStrategy"]
    assert issubclass(MemorySlidingWindowStrategy, mutated_rl_proto)
    assert issubclass(vars(memory_mod)["MemorySlidingWindowStrategy"], mutated_rl_proto)
    assert issubclass(RedisSlidingWindowStrategy, mutated_rl_proto)
