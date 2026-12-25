from __future__ import annotations

import hashlib
import itertools
import json
import math
import sys
from collections.abc import Iterator
from fractions import Fraction
from pathlib import Path
from types import SimpleNamespace

import pytest
from mutmut.mutation.file_mutation import mutate_file_contents

from scripts import plan_mutmut_shards as planner
from scripts.plan_mutmut_shards import (
    MutantEstimate,
    _mutant_line_ranges,
    _parse_args,
    estimate_mutant_times,
    normalize_source_path,
    parse_unified_diff_line_ranges,
    plan_mutant_shards,
    plan_mutant_shards_with_budget,
    write_shard_plan_bundle,
)


def test_normalize_source_path_matches_git_manifest_format() -> None:
    assert normalize_source_path(r".\app\auth\security.py") == "app/auth/security.py"


def test_parse_unified_diff_line_ranges_uses_new_file_lines() -> None:
    diff = """\
diff --git a/app/core/lifespan.py b/app/core/lifespan.py
--- a/app/core/lifespan.py
+++ b/app/core/lifespan.py
@@ -408,0 +409,4 @@ async def lifespan(app):
+one
+two
+three
+four
@@ -500,2 +504,1 @@ async def shutdown(app):
-old
+new
"""

    assert parse_unified_diff_line_ranges(diff) == {
        "app/core/lifespan.py": [(409, 412), (504, 504)]
    }


def test_mutant_line_ranges_match_mutmut_names_for_class_methods(
    tmp_path: Path,
) -> None:
    # mutmut runs clean tests from its already-trampolined ``mutants/`` copy.
    # Keep this fixture outside that tree so this regression test never asks
    # mutmut to instrument its own generated class-method names a second time.
    path = tmp_path / "class_method_fixture.py"
    source = """\
class FixtureClass:
    def method(self) -> bool:
        return True
"""
    path.write_text(source, encoding="utf-8")
    mutated_source = mutate_file_contents(str(path), source)
    bare_mutant_names = mutated_source.mutant_names
    cli = SimpleNamespace(get_mutant_name=lambda _path, name: f"fixture.module.{name}")

    assert set(bare_mutant_names) == {"xǁFixtureClassǁmethod__mutmut_1"}
    assert set(_mutant_line_ranges(cli, path)) == {
        f"fixture.module.{name}" for name in bare_mutant_names
    }


def test_estimate_mutant_times_uses_associated_test_durations() -> None:
    estimates = estimate_mutant_times(
        ["app.auth.security.x_login__mutmut_2", "app.auth.security.x_login__mutmut_1"],
        {"app.auth.security.x_login": ["test/fast.py::test_login", "missing"]},
        {"test/fast.py::test_login": 1.25, "missing": 0.75},
    )

    assert estimates == [
        MutantEstimate("app.auth.security.x_login__mutmut_1", 2.0),
        MutantEstimate("app.auth.security.x_login__mutmut_2", 2.0),
    ]


def test_estimate_mutant_times_rejects_mutants_without_mapped_tests() -> None:
    with pytest.raises(ValueError, match="no mapped tests"):
        estimate_mutant_times(
            ["app.core.lifespan.x_shutdown__mutmut_1"],
            {},
            {},
        )


def test_estimate_mutant_times_names_every_unmapped_function_with_its_count() -> None:
    with pytest.raises(ValueError) as error:
        estimate_mutant_times(
            [
                "app.core.lifespan.x_shutdown__mutmut_2",
                "app.core.lifespan.x_shutdown__mutmut_1",
                "app.auth.security.x_login__mutmut_1",
                "app.core.db.x_render__mutmut_1",
            ],
            {
                "app.auth.security.x_login": ["tests/test_security.py::test"],
                "app.core.db.x_render": [],
            },
            {"tests/test_security.py::test": 0.1},
        )

    assert str(error.value) == (
        "mutmut stats contain no mapped tests for planned mutants of "
        "2 function(s), 3 mutant(s):"
        "\n  'app.core.db.x_render': 1 planned mutant(s)"
        "\n  'app.core.lifespan.x_shutdown': 2 planned mutant(s)"
    )


def test_estimate_mutant_times_rejects_a_name_that_is_not_a_mutant() -> None:
    with pytest.raises(ValueError, match="without __mutmut_"):
        estimate_mutant_times(["app.core.lifespan.x_shutdown"], {}, {})


def test_budget_aware_planner_names_every_unmapped_function() -> None:
    with pytest.raises(ValueError) as error:
        plan_mutant_shards_with_budget(
            [
                MutantEstimate("app.core.db.x_render__mutmut_1", 1.0),
                MutantEstimate("app.core.db.x_compare__mutmut_1", 1.0),
            ],
            {},
            {},
            num_shards=1,
            max_children=1,
            control_cycle_reserve_seconds=1,
            metadata_and_startup_reserve_seconds=0,
            max_timeout_seconds=100,
        )

    assert str(error.value).splitlines()[1:] == [
        "  'app.core.db.x_compare': 1 planned mutant(s)",
        "  'app.core.db.x_render': 1 planned mutant(s)",
    ]


def test_estimate_mutant_times_rejects_missing_test_durations() -> None:
    with pytest.raises(ValueError, match="missing durations"):
        estimate_mutant_times(
            ["app.core.lifespan.x_shutdown__mutmut_1"],
            {"app.core.lifespan.x_shutdown": ["tests/test_lifespan.py::test"]},
            {},
        )


@pytest.mark.parametrize("duration", [True, -0.1, float("nan"), float("inf")])
def test_estimate_mutant_times_rejects_unsafe_test_durations(
    duration: bool | float,
) -> None:
    with pytest.raises(ValueError, match="finite non-negative"):
        estimate_mutant_times(
            ["app.core.lifespan.x_shutdown__mutmut_1"],
            {"app.core.lifespan.x_shutdown": ["tests/test_lifespan.py::test"]},
            {"tests/test_lifespan.py::test": duration},
        )


def test_plan_mutant_shards_balances_duration_and_preserves_all_mutants() -> None:
    estimates = [
        MutantEstimate("long", 10.0),
        MutantEstimate("medium", 9.0),
        MutantEstimate("next", 8.0),
        MutantEstimate("short", 7.0),
    ]

    shards = plan_mutant_shards(estimates, num_shards=2)

    assert {name for shard in shards for name in shard} == {
        "long",
        "medium",
        "next",
        "short",
    }
    assert [
        sum(item.estimated_seconds for item in estimates if item.name in shard)
        for shard in shards
    ] == [17.0, 17.0]


def test_plan_mutant_shards_balances_zero_duration_by_count() -> None:
    estimates = [MutantEstimate(name, 0.0) for name in ("a", "b", "c", "d", "e")]

    shards = plan_mutant_shards(estimates, num_shards=3)

    assert [len(shard) for shard in shards] == [2, 2, 1]


def test_plan_mutant_shards_rejects_invalid_shard_count() -> None:
    with pytest.raises(ValueError, match="num_shards"):
        plan_mutant_shards([], num_shards=0)


def test_budget_aware_planner_preserves_ids_and_is_deterministic() -> None:
    names = [
        "app.long.x_run__mutmut_1",
        "app.long.x_run__mutmut_2",
        *[f"app.short.x_run__mutmut_{index}" for index in range(1, 7)],
    ]
    tests_by_function = {
        "app.long.x_run": ["tests/test_long.py::test_run"],
        "app.short.x_run": ["tests/test_short.py::test_run"],
    }
    durations = {
        "tests/test_long.py::test_run": 100.0,
        "tests/test_short.py::test_run": 1.0,
    }
    estimates = estimate_mutant_times(names, tests_by_function, durations)
    kwargs = {
        "num_shards": 2,
        "max_children": 3,
        "control_cycle_reserve_seconds": 5,
        "metadata_and_startup_reserve_seconds": 120,
        "max_timeout_seconds": 2_100,
    }

    first = plan_mutant_shards_with_budget(
        estimates, tests_by_function, durations, **kwargs
    )
    second = plan_mutant_shards_with_budget(
        estimates, tests_by_function, durations, **kwargs
    )

    assert first == second
    assert {name for shard in first for name in shard} == set(names)
    assert all(shard for shard in first)


def test_budget_aware_planner_rejects_a_mutant_that_cannot_fit() -> None:
    estimates = [MutantEstimate("app.long.x_run__mutmut_1", 100.0)]

    with pytest.raises(ValueError, match="cannot fit"):
        plan_mutant_shards_with_budget(
            estimates,
            {"app.long.x_run": ["tests/test_long.py::test_run"]},
            {"tests/test_long.py::test_run": 100.0},
            num_shards=1,
            max_children=3,
            control_cycle_reserve_seconds=5,
            metadata_and_startup_reserve_seconds=120,
            max_timeout_seconds=1_000,
        )


def test_budget_aware_planner_rebalances_when_greedy_seed_blocks_feasible_plan() -> (
    None
):
    # The initial largest-first seeding can leave a late mutant without a
    # direct destination even though a one-mutant move yields a valid plan.
    durations = {
        f"tests/test_{index}.py::test_case": duration
        for index, duration in enumerate([32, 33, 40, 13, 20, 10, 23])
    }
    tests_by_function = {
        f"app.module_{index}.run": [test_name]
        for index, test_name in enumerate(durations)
    }
    names = [f"app.module_{index}.run__mutmut_1" for index in range(len(durations))]
    estimates = [
        MutantEstimate(name, durations[test_name])
        for name, test_name in zip(names, durations, strict=True)
    ]

    shards = plan_mutant_shards_with_budget(
        estimates,
        tests_by_function,
        durations,
        num_shards=3,
        max_children=1,
        control_cycle_reserve_seconds=1,
        metadata_and_startup_reserve_seconds=0,
        max_timeout_seconds=1_312,
    )

    assert {name for shard in shards for name in shard} == set(names)
    assert all(shard for shard in shards)

    from scripts.mutmut_shard_budget import calculate_shard_budget

    assert all(
        calculate_shard_budget(
            shard,
            tests_by_function,
            durations,
            max_children=1,
            control_cycle_reserve_seconds=1,
            metadata_and_startup_reserve_seconds=0,
        ).outer_timeout_seconds
        <= 1_312
        for shard in shards
    )


def test_write_shard_plan_bundle_persists_exact_audited_population(
    tmp_path: Path,
) -> None:
    estimates = [
        MutantEstimate("app.a.x_f__mutmut_1", 2.5),
        MutantEstimate("app.a.x_f__mutmut_2", 1.5),
        MutantEstimate("app.b.x_g__mutmut_1", 1.0),
    ]
    shards = [
        ["app.a.x_f__mutmut_1"],
        ["app.a.x_f__mutmut_2", "app.b.x_g__mutmut_1"],
    ]

    manifest = write_shard_plan_bundle(tmp_path, shards, estimates)

    assert (tmp_path / "shard-01.txt").read_text(encoding="utf-8") == (
        "app.a.x_f__mutmut_1\n"
    )
    assert (tmp_path / "shard-02.txt").read_text(encoding="utf-8") == (
        "app.a.x_f__mutmut_2\napp.b.x_g__mutmut_1\n"
    )
    persisted = json.loads(
        (tmp_path / "plan-manifest.json").read_text(encoding="utf-8")
    )
    assert persisted == manifest
    assert manifest["schema_version"] == 1
    assert manifest["num_shards"] == 2
    assert manifest["universe_count"] == 3
    assert len(manifest["universe_sha256"]) == 64
    assert manifest["shards"] == [
        {
            "estimated_load_seconds": 2.5,
            "path": "shard-01.txt",
            "selected_count": 1,
            "selection_sha256": manifest["shards"][0]["selection_sha256"],
            "shard_id": 1,
        },
        {
            "estimated_load_seconds": 2.5,
            "path": "shard-02.txt",
            "selected_count": 2,
            "selection_sha256": manifest["shards"][1]["selection_sha256"],
            "shard_id": 2,
        },
    ]
    assert all(len(item["selection_sha256"]) == 64 for item in manifest["shards"])


def test_write_shard_plan_bundle_can_preserve_explicit_empty_incremental_shards(
    tmp_path: Path,
) -> None:
    estimates = [MutantEstimate("app.a.x_f__mutmut_1", 2.5)]
    manifest = write_shard_plan_bundle(
        tmp_path,
        [["app.a.x_f__mutmut_1"], []],
        estimates,
        allow_empty_shards=True,
    )

    assert manifest["num_shards"] == 2
    assert manifest["universe_count"] == 1
    assert (tmp_path / "shard-02.txt").read_text(encoding="utf-8") == ""
    assert manifest["shards"][1]["selected_count"] == 0


@pytest.mark.parametrize(
    ("shards", "estimates", "message"),
    [
        ([[]], [], "must not be empty"),
        (
            [["app.a.x_f__mutmut_1"], ["app.a.x_f__mutmut_1"]],
            [MutantEstimate("app.a.x_f__mutmut_1", 1.0)],
            "duplicate",
        ),
        (
            [["app.a.x_f__mutmut_1"]],
            [
                MutantEstimate("app.a.x_f__mutmut_1", 1.0),
                MutantEstimate("app.a.x_f__mutmut_2", 1.0),
            ],
            "does not match",
        ),
    ],
)
def test_write_shard_plan_bundle_rejects_incomplete_or_ambiguous_plans(
    tmp_path: Path,
    shards: list[list[str]],
    estimates: list[MutantEstimate],
    message: str,
) -> None:
    with pytest.raises(ValueError, match=message):
        write_shard_plan_bundle(tmp_path, shards, estimates)


def test_plan_cli_accepts_all_shard_bundle_target(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    output_directory = tmp_path / "plan"
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "plan_mutmut_shards.py",
            "--changed-files",
            str(tmp_path / "changed.txt"),
            "--num-shards",
            "16",
            "--max-children",
            "8",
            "--output-directory",
            str(output_directory),
        ],
    )

    args = _parse_args()

    assert args.output_directory == output_directory
    assert args.output is None
    assert args.shard_id is None


def test_plan_cli_accepts_budget_contract(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "plan_mutmut_shards.py",
            "--changed-files",
            str(tmp_path / "changed.txt"),
            "--num-shards",
            "128",
            "--max-children",
            "3",
            "--control-cycle-reserve-seconds",
            "5",
            "--metadata-startup-reserve-seconds",
            "120",
            "--max-timeout-seconds",
            "20880",
            "--output-directory",
            str(tmp_path / "plan"),
        ],
    )

    args = _parse_args()

    assert args.max_children == 3
    assert args.control_cycle_reserve_seconds == 5
    assert args.metadata_startup_reserve_seconds == 120
    assert args.max_timeout_seconds == 20_880


def test_plan_cli_rejects_a_shard_id_with_bundle_output(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "plan_mutmut_shards.py",
            "--changed-files",
            str(tmp_path / "changed.txt"),
            "--shard-id",
            "1",
            "--num-shards",
            "2",
            "--output-directory",
            str(tmp_path / "plan"),
        ],
    )

    with pytest.raises(SystemExit, match="2"):
        _parse_args()


def test_budget_candidate_lower_bound_never_exceeds_exact_projection() -> None:
    from scripts import plan_mutmut_shards as planner

    durations = {
        "tests/shared.py::test_shared": 0.1,
        "tests/a.py::test_a": 0.125,
        "tests/b.py::test_b": 1.75,
    }
    tests_by_function = {
        "app.module_0.run": ["tests/shared.py::test_shared", "tests/a.py::test_a"],
        "app.module_1.run": ["tests/shared.py::test_shared", "tests/b.py::test_b"],
    }
    estimates = [
        MutantEstimate(f"app.module_{index % 2}.run__mutmut_{index}", 0.0)
        for index in range(1, 7)
    ]
    normalized = planner._budget_mutants(estimates, tests_by_function, durations)

    for max_children in (1, 2, 3):
        for assigned_count in range(4):
            bucket = planner._budget_bin_from_mutants(
                normalized[:assigned_count], durations
            )
            for candidate in normalized[assigned_count : assigned_count + 2]:
                lower_bound = planner._budget_bin_lower_bound(
                    bucket,
                    candidate,
                    durations=durations,
                    max_children=max_children,
                    control_cycle_reserve_seconds=3,
                    metadata_and_startup_reserve_seconds=17,
                )
                exact_projection = planner._budget_bin_upper_bound(
                    bucket,
                    candidate,
                    durations=durations,
                    max_children=max_children,
                    control_cycle_reserve_seconds=3,
                    metadata_and_startup_reserve_seconds=17,
                )
                assert lower_bound <= exact_projection


def test_budget_candidate_pruning_preserves_tie_choice_and_reduces_exact_calls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from scripts import plan_mutmut_shards as planner

    durations = {"tests/shared.py::test_same": 1.0}
    tests_by_function = {"app.shared.run": ["tests/shared.py::test_same"]}
    estimates = [
        MutantEstimate(f"app.shared.run__mutmut_{index}", 1.0)
        for index in range(1, 257)
    ]
    kwargs = {
        "num_shards": 8,
        "max_children": 3,
        "control_cycle_reserve_seconds": 1,
        "metadata_and_startup_reserve_seconds": 10,
        "max_timeout_seconds": 100_000,
    }

    def run(*, disable_pruning: bool) -> tuple[list[list[str]], int]:
        calls = 0
        exact_projection = planner._budget_bin_upper_bound

        def counted_projection(*args: object, **options: object) -> int:
            nonlocal calls
            calls += 1
            return exact_projection(*args, **options)

        with monkeypatch.context() as patcher:
            patcher.setattr(planner, "_budget_bin_upper_bound", counted_projection)
            if disable_pruning:
                patcher.setattr(
                    planner,
                    "_budget_bin_lower_bound",
                    lambda *args, **options: 0,
                )
            result = planner.plan_mutant_shards_with_budget(
                estimates, tests_by_function, durations, **kwargs
            )
        return result, calls

    exact_plan, exact_calls = run(disable_pruning=True)
    pruned_plan, pruned_calls = run(disable_pruning=False)
    assert pruned_plan == exact_plan
    assert pruned_calls < exact_calls


def test_budget_cost_projection_is_interned_and_reused(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from scripts import plan_mutmut_shards as planner

    durations = {
        "tests/shared.py::test_shared": 0.125,
        "tests/a.py::test_a": 0.25,
        "tests/b.py::test_b": 0.5,
        "tests/c.py::test_c": 0.75,
        "tests/unused.py::test_unused": 9.0,
    }
    tests_by_function = {
        "app.module_a.run": [
            "tests/shared.py::test_shared",
            "tests/a.py::test_a",
        ],
        "app.module_b.run": [
            "tests/shared.py::test_shared",
            "tests/b.py::test_b",
        ],
        "app.module_c.run": [
            "tests/shared.py::test_shared",
            "tests/c.py::test_c",
        ],
    }
    estimates = [
        MutantEstimate(f"app.module_{module}.run__mutmut_{index}", 1.0)
        for index, module in enumerate(("a", "b", "a", "c", "b", "a"), 1)
    ]

    from_float_calls: list[float] = []

    class CountingFraction(Fraction):
        @classmethod
        def from_float(cls, value: float) -> Fraction:
            from_float_calls.append(value)
            return super().from_float(value)

    monkeypatch.setattr(planner, "Fraction", CountingFraction)
    normalized = planner._budget_mutants(estimates, tests_by_function, durations)

    used_test_names = {
        test_name
        for test_names in tests_by_function.values()
        for test_name in test_names
    }
    assert len(from_float_calls) == len(used_test_names)
    bucket = planner._budget_bin_from_mutants(normalized[:2], durations)
    normalized_conversion_count = len(from_float_calls)

    for candidate in normalized[2:]:
        lower_bound = planner._budget_bin_lower_bound(
            bucket,
            candidate,
            durations=durations,
            max_children=2,
            control_cycle_reserve_seconds=2,
            metadata_and_startup_reserve_seconds=7,
        )
        upper_bound = planner._budget_bin_upper_bound(
            bucket,
            candidate,
            durations=durations,
            max_children=2,
            control_cycle_reserve_seconds=2,
            metadata_and_startup_reserve_seconds=7,
        )
        assert lower_bound <= upper_bound
        planner._add_budget_mutant(bucket, candidate, durations)

    assert len(from_float_calls) == normalized_conversion_count


def _replayed_upper_bound(
    bucket: object,
    candidate: object,
    *,
    durations: object,
    max_children: int,
    control_cycle_reserve_seconds: int,
    metadata_and_startup_reserve_seconds: int,
) -> int:
    """Reference bound: replay the whole fork schedule for every candidate.

    This is the planner's original arithmetic, kept to prove that the closed
    form selects exactly the same plans.
    """

    mutants = [*bucket.mutants, candidate]
    worker_loads = [0] * max_children
    for mutant in sorted(
        mutants, key=lambda item: (item.estimate_exact_seconds, item.name)
    ):
        worker_index = min(
            range(max_children), key=lambda index: (worker_loads[index], index)
        )
        worker_loads[worker_index] += mutant.watchdog_cap_seconds
    new_costs = [
        cost for cost in candidate.test_costs if cost.name not in bucket.test_names
    ]
    union_exact = bucket.union_exact_seconds + sum(
        (cost.exact_seconds for cost in new_costs), start=Fraction()
    )
    union_fsum = math.fsum(
        [bucket.union_fsum_seconds, *(cost.float_seconds for cost in new_costs)]
    )
    subset_controls = {mutant.test_names: mutant.control_seconds for mutant in mutants}
    return (
        metadata_and_startup_reserve_seconds
        + max(math.ceil(union_exact), math.ceil(union_fsum))
        + max(bucket.forced_fail_cap_seconds, candidate.forced_fail_cap_seconds)
        + max(worker_loads)
        + control_cycle_reserve_seconds * len(mutants)
        + sum(subset_controls.values())
    )


def _draws(seed: int) -> Iterator[float]:
    """Yield the same values in [0, 1) for a seed on every run and platform."""

    for index in itertools.count():
        digest = hashlib.sha256(f"{seed}:{index}".encode()).digest()
        yield int.from_bytes(digest[:8], "big") / 2**64


def _population(
    shape: str, *, size: int
) -> tuple[list[str], dict[str, list[str]], dict[str, float]]:
    """Return a seeded mutant population with two mapped tests per function."""

    draws = _draws(size)
    test_names = [f"tests/test_{index}.py::test_case" for index in range(90)]
    if shape == "ties":
        durations = dict.fromkeys(test_names, 0.25)
    elif shape == "zero":
        durations = dict.fromkeys(test_names, 0.0)
    else:
        durations = {name: next(draws) ** 4 * 3.0 for name in test_names}
        durations[test_names[0]] = 0.0
    tests_by_function: dict[str, list[str]] = {}
    for index in range(40):
        first = int(next(draws) * 90)
        second = (first + 1 + int(next(draws) * 89)) % 90
        tests_by_function[f"app.module.x_function_{index}"] = [
            test_names[first],
            test_names[second],
        ]
    functions = list(tests_by_function)
    names = [
        f"{functions[int(next(draws) * len(functions))]}__mutmut_{index}"
        for index in range(size)
    ]
    if shape == "dominant":
        durations["tests/test_dominant.py::test_case"] = 90.0
        tests_by_function["app.module.x_dominant"] = [
            "tests/test_dominant.py::test_case"
        ]
        names.append("app.module.x_dominant__mutmut_1")
    return names, tests_by_function, durations


@pytest.mark.parametrize("max_children", [3, 8])
@pytest.mark.parametrize("num_shards", [4, 16, 128])
@pytest.mark.parametrize("shape", ["mixed", "ties", "zero", "dominant"])
def test_budget_planner_matches_the_replayed_schedule_reference(
    monkeypatch: pytest.MonkeyPatch, shape: str, num_shards: int, max_children: int
) -> None:
    from scripts import plan_mutmut_shards as planner
    from scripts.mutmut_shard_budget import calculate_shard_budget

    names, tests_by_function, durations = _population(shape, size=500)
    estimates = estimate_mutant_times(names, tests_by_function, durations)
    reserves = {
        "max_children": max_children,
        "control_cycle_reserve_seconds": 1,
        "metadata_and_startup_reserve_seconds": 120,
    }

    def plan() -> tuple[list[list[str]], list[object]]:
        shards = planner.plan_mutant_shards_with_budget(
            estimates,
            tests_by_function,
            durations,
            num_shards=num_shards,
            max_timeout_seconds=20_970,
            **reserves,
        )
        return shards, [
            calculate_shard_budget(shard, tests_by_function, durations, **reserves)
            for shard in shards
            if shard
        ]

    planned = plan()
    monkeypatch.setattr(planner, "_budget_bin_upper_bound", _replayed_upper_bound)

    assert planned == plan()


@pytest.mark.parametrize("max_children", [1, 2, 3, 8])
def test_scheduled_makespan_equals_a_replay_for_any_candidate_position(
    max_children: int,
) -> None:
    from scripts import plan_mutmut_shards as planner

    draws = _draws(max_children)
    for size in range(30):
        caps = sorted(90 + int(next(draws) * 41) for _ in range(size))
        for candidate in (89, 90 + int(next(draws) * 41), 131):
            worker_loads = [0] * max_children
            for cap in sorted([*caps, candidate]):
                worker_loads[worker_loads.index(min(worker_loads))] += cap

            assert planner._scheduled_makespan(caps, candidate, max_children) == max(
                worker_loads
            )


class _WalkCountingList(list):
    """A shard's mutant list that records every pass over its members."""

    walks = 0

    def __iter__(self):
        type(self).walks += 1
        return super().__iter__()


def test_budget_planner_never_walks_a_shard_to_evaluate_a_candidate(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A walk per candidate is quadratic and does not fit the plan job."""

    from scripts import plan_mutmut_shards as planner

    names, tests_by_function, durations = _population("mixed", size=600)
    estimates = estimate_mutant_times(names, tests_by_function, durations)
    real_bin = planner._BudgetBin
    monkeypatch.setattr(
        planner,
        "_BudgetBin",
        lambda **fields: real_bin(
            **{**fields, "mutants": _WalkCountingList(fields["mutants"])}
        ),
    )

    def walks() -> int:
        _WalkCountingList.walks = 0
        planner.plan_mutant_shards_with_budget(
            estimates,
            tests_by_function,
            durations,
            num_shards=8,
            max_children=8,
            control_cycle_reserve_seconds=1,
            metadata_and_startup_reserve_seconds=120,
            max_timeout_seconds=20_970,
        )
        return _WalkCountingList.walks

    assert walks() == 0
    # The guard does see a replay: the reference walks a shard for each bound.
    monkeypatch.setattr(planner, "_budget_bin_upper_bound", _replayed_upper_bound)
    assert walks() >= len(estimates) - 8


def test_the_confirmation_cost_of_a_mutant_is_its_bounded_test_time() -> None:
    tests_by_function = {"app.m.x_hub": ["t1", "t2"], "app.m.x_leaf": ["t3"]}
    durations = {"t1": 25.0, "t2": 20.0, "t3": 1.0}

    assert planner.confirmation_costs(
        ["app.m.x_hub__mutmut_1", "app.m.x_leaf__mutmut_1"],
        tests_by_function,
        durations,
    ) == {"app.m.x_hub__mutmut_1": 20.0, "app.m.x_leaf__mutmut_1": 1.0}


def test_the_planner_spreads_the_confirmation_cost_over_the_shards() -> None:
    # Two expensive functions that the first pass sees as cheap as the rest.
    functions = ["slow_a", "slow_b", "quick_a", "quick_b"]
    names = [
        f"app.m.x_{function}__mutmut_{number}"
        for function in functions
        for number in (1, 2)
    ]
    reduced = {f"app.m.x_{function}": [function] for function in functions}
    durations = dict.fromkeys(functions, 0.5)
    costs = {name: 20.0 if "slow" in name else 1.0 for name in names}

    shards = planner.plan_mutant_shards_with_budget(
        planner.estimate_mutant_times(names, reduced, durations),
        reduced,
        durations,
        num_shards=2,
        max_children=2,
        control_cycle_reserve_seconds=1,
        metadata_and_startup_reserve_seconds=0,
        max_timeout_seconds=17_040,
        confirmation_seconds=costs,
    )

    assert sorted(name for shard in shards for name in shard) == sorted(names)
    assert [sum("slow" in name for name in shard) for shard in shards] == [2, 2]
