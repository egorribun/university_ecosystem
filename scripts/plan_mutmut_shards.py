"""Plan exact mutmut mutants into duration-balanced CI shards.

The helper imports mutmut lazily because mutmut is POSIX-only while the
repository's contract tests also run on Windows.  CI generates the normal
mutmut universe once per mutation job, reads the complete merged test-time
map, and writes only the exact mutant names assigned to that job.  Callers
that provide the complete timeout contract use the budget-aware planner so
the output is checked against mutmut's watchdog schedule before publication.
"""

from __future__ import annotations

import argparse
import bisect
import hashlib
import itertools
import json
import math
import re
import sys
import time
from collections import Counter, defaultdict
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from fractions import Fraction
from pathlib import Path
from typing import Any

if not __package__:  # pragma: no cover - direct CI script entry point
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from scripts.mutmut_controlled_runner import ConfirmationSelection
from scripts.mutmut_shard_budget import (
    CONTROL_CYCLE_RESERVE_SECONDS,
    METADATA_AND_STARTUP_RESERVE_SECONDS,
    MUTMUT_WALL_TIMEOUT_GRACE_SECONDS,
    MUTMUT_WALL_TIMEOUT_MULTIPLIER,
)
from scripts.mutmut_universe import (
    _ValidatedGenerationManifest,
    get_mutmut_config,
    prepare_mutants_directory,
    prepare_reused_generation_with_manifest,
    write_universe_manifest,
)


@dataclass(frozen=True, slots=True)
class MutantEstimate:
    """One mutant and the estimated cost of its associated tests."""

    name: str
    estimated_seconds: float


@dataclass(frozen=True, slots=True)
class _BudgetTestCost:
    """Exact and float costs for one test in a shared immutable mapping."""

    name: str
    exact_seconds: Fraction
    float_seconds: float


@dataclass(frozen=True, slots=True)
class _BudgetTestCosts:
    """Interned cost projection for one canonical test-name tuple."""

    names: tuple[str, ...]
    membership: frozenset[str]
    costs: tuple[_BudgetTestCost, ...]
    exact_seconds: Fraction
    fsum_seconds: float
    watchdog_cap_seconds: int
    forced_fail_cap_seconds: int
    control_seconds: int


@dataclass(frozen=True, slots=True)
class _BudgetMutant:
    """A validated mutant cost used by the budget-aware planner."""

    name: str
    estimate_exact_seconds: Fraction
    estimate_fsum_seconds: float
    test_names: tuple[str, ...]
    test_membership: frozenset[str]
    test_costs: tuple[_BudgetTestCost, ...]
    watchdog_cap_seconds: int
    forced_fail_cap_seconds: int
    control_seconds: int


@dataclass(slots=True)
class _BudgetBin:
    """Mutable state for one deterministic budget-aware logical shard."""

    names: list[str]
    mutants: list[_BudgetMutant]
    test_names: set[str]
    union_exact_seconds: Fraction
    union_fsum_seconds: float | None
    forced_fail_cap_seconds: int
    watchdog_cap_sum_seconds: int
    max_watchdog_cap_seconds: int
    ascending_watchdog_caps: list[int] = field(default_factory=list)
    # Distinct test subsets of the shard: each costs one unmutated control run.
    subsets: set[tuple[str, ...]] = field(default_factory=set)
    control_run_seconds: int = 0


ChangedLineRanges = Mapping[str, Sequence[tuple[int, int]]]

_PROGRESS_PREFIX = "MUTMUT_PLANNER_PROGRESS "
_PROGRESS_SCHEMA = "mutmut-planner-progress-v1"
_PROGRESS_STAGES = frozenset(
    {
        "generation_setup",
        "mutant_generation",
        "metadata_scan",
        "reuse_generation",
        "universe_manifest",
        "changed_mutant_scan",
        "stats_load",
        "planning",
        "plan_publish",
    }
)
_PROGRESS_EVENTS = frozenset({"started", "completed"})
_PROGRESS_COUNTERS = frozenset(
    {
        "changed_file_count",
        "duration_count",
        "generated_file_count",
        "ignored_file_count",
        "metadata_file_count",
        "mutant_count",
        "mutated_file_count",
        "shard_count",
        "source_file_count",
        "test_mapping_count",
        "unmodified_file_count",
    }
)


def _emit_progress(
    stage: str,
    event: str,
    *,
    elapsed_ms: int | None = None,
    counters: Mapping[str, int] | None = None,
) -> None:
    """Emit a closed, value-free phase marker for bounded CI diagnosis."""

    if stage not in _PROGRESS_STAGES or event not in _PROGRESS_EVENTS:
        raise ValueError("invalid mutmut planner progress marker")
    if event == "started" and elapsed_ms is not None:
        raise ValueError("started progress markers cannot carry a duration")
    if elapsed_ms is not None and (type(elapsed_ms) is not int or elapsed_ms < 0):
        raise ValueError("progress duration must be a non-negative integer")
    normalized_counters = dict(counters or {})
    if not set(normalized_counters).issubset(_PROGRESS_COUNTERS):
        raise ValueError("invalid mutmut planner progress counter")
    if any(
        type(value) is not int or value < 0 for value in normalized_counters.values()
    ):
        raise ValueError("progress counters must be non-negative integers")
    payload = {
        "schema": _PROGRESS_SCHEMA,
        "stage": stage,
        "event": event,
        "elapsed_ms": elapsed_ms,
        "counters": normalized_counters,
    }
    print(
        _PROGRESS_PREFIX + json.dumps(payload, sort_keys=True, separators=(",", ":")),
        file=sys.stderr,
        flush=True,
    )


def _start_progress(stage: str) -> float:
    _emit_progress(stage, "started")
    return time.monotonic()


def _finish_progress(
    stage: str, started_at: float, *, counters: Mapping[str, int] | None = None
) -> None:
    elapsed_ms = max(0, int((time.monotonic() - started_at) * 1_000))
    _emit_progress(stage, "completed", elapsed_ms=elapsed_ms, counters=counters)


def normalize_source_path(path: str | Path) -> str:
    """Return a repository-relative path in the CI manifest format."""

    normalized = str(path).replace("\\", "/")
    while normalized.startswith("./"):
        normalized = normalized[2:]
    return normalized


def parse_unified_diff_line_ranges(diff_text: str) -> dict[str, list[tuple[int, int]]]:
    """Return changed new-file line ranges from a zero-context git diff."""

    ranges_by_path: dict[str, list[tuple[int, int]]] = defaultdict(list)
    current_path: str | None = None
    hunk_pattern = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @")

    for line in diff_text.splitlines():
        if line.startswith("+++ "):
            raw_path = line[4:].strip()
            if raw_path == "/dev/null":
                current_path = None
                continue
            current_path = normalize_source_path(raw_path.removeprefix("b/"))
            ranges_by_path.setdefault(current_path, [])
            continue

        match = hunk_pattern.match(line)
        if not match or current_path is None:
            continue

        start = int(match.group(1))
        count = int(match.group(2) or "1")
        if count:
            ranges_by_path[current_path].append((start, start + count - 1))

    return dict(ranges_by_path)


def _require_mapped_functions(
    mutant_names: Sequence[str],
    tests_by_mangled_function_name: Mapping[str, Sequence[str]],
) -> None:
    """Fail once for every function without mapped tests, not only the first.

    A full-gate run reaches the planner only after the whole stats matrix, so
    one error has to carry the complete list of what is missing.
    """

    unmapped: Counter[str] = Counter()
    for mutant_name in mutant_names:
        function_name, separator, _ = mutant_name.partition("__mutmut_")
        if not separator:
            raise ValueError(f"Invalid mutmut name without __mutmut_: {mutant_name}")
        if not tests_by_mangled_function_name.get(function_name):
            unmapped[function_name] += 1
    if unmapped:
        listing = "".join(
            f"\n  {function_name!r}: {count} planned mutant(s)"
            for function_name, count in sorted(unmapped.items())
        )
        raise ValueError(
            "mutmut stats contain no mapped tests for planned mutants of "
            f"{len(unmapped)} function(s), {unmapped.total()} mutant(s):{listing}"
        )


def estimate_mutant_times(
    mutant_names: Iterable[str],
    tests_by_mangled_function_name: Mapping[str, Sequence[str]],
    duration_by_test: Mapping[str, float | int],
) -> list[MutantEstimate]:
    """Attach mutmut's worst-case test estimate to every unique mutant."""

    durations: dict[str, float] = {}
    for test_name, duration in duration_by_test.items():
        # ``bool`` is an ``int`` subclass, but accepting True/False here would
        # silently turn malformed stats into one-second/zero-second budgets.
        if isinstance(duration, bool) or not isinstance(duration, (int, float)):
            raise ValueError(
                "mutmut test durations must be finite non-negative numbers: "
                f"{test_name!r}"
            )
        value = float(duration)
        if not math.isfinite(value) or value < 0:
            raise ValueError(
                "mutmut test durations must be finite non-negative numbers: "
                f"{test_name!r}"
            )
        durations[test_name] = value
    ordered_names = sorted(set(mutant_names))
    _require_mapped_functions(ordered_names, tests_by_mangled_function_name)
    estimates: list[MutantEstimate] = []
    for mutant_name in ordered_names:
        associated_tests = tests_by_mangled_function_name[
            mutant_name.partition("__mutmut_")[0]
        ]
        missing_durations = sorted(
            test_name for test_name in associated_tests if test_name not in durations
        )
        if missing_durations:
            raise ValueError(
                "mutmut stats contain missing durations for planned mutant "
                f"{mutant_name!r}: {missing_durations}"
            )
        estimated_seconds = math.fsum(
            durations[test_name] for test_name in associated_tests
        )
        if not math.isfinite(estimated_seconds):
            raise ValueError(
                f"mutmut estimated duration is not finite: {mutant_name!r}"
            )
        estimates.append(
            MutantEstimate(
                name=mutant_name,
                estimated_seconds=estimated_seconds,
            )
        )
    return estimates


def plan_mutant_shards(
    estimates: Iterable[MutantEstimate], *, num_shards: int
) -> list[list[str]]:
    """Greedily balance exact mutants by estimated test duration.

    Long mutants are assigned first to the currently lightest shard.  The
    stable name tie-breaker makes the plan reproducible, while a zero-duration
    fallback naturally balances by mutant count when no timing is available.
    """

    if num_shards < 1:
        raise ValueError("num_shards must be positive")

    shard_names: list[list[str]] = [[] for _ in range(num_shards)]
    shard_loads = [0.0] * num_shards
    ordered_estimates = sorted(
        estimates,
        key=lambda estimate: (-estimate.estimated_seconds, estimate.name),
    )
    for estimate in ordered_estimates:
        shard_index = min(
            range(num_shards),
            key=lambda index: (shard_loads[index], len(shard_names[index]), index),
        )
        shard_names[shard_index].append(estimate.name)
        shard_loads[shard_index] += estimate.estimated_seconds
    return shard_names


def _budget_mutants(
    estimates: Sequence[MutantEstimate],
    tests_by_mangled_function_name: Mapping[str, Sequence[str]],
    duration_by_test: Mapping[str, float | int],
) -> list[_BudgetMutant]:
    """Normalize planner inputs into the same per-mutant costs as mutmut."""

    durations: dict[str, float] = {}
    exact_durations: dict[str, Fraction] = {}
    duration_ceilings: dict[str, int] = {}
    for test_name, duration in duration_by_test.items():
        if isinstance(duration, bool) or not isinstance(duration, (int, float)):
            raise ValueError(
                "mutmut test durations must be finite non-negative numbers: "
                f"{test_name!r}"
            )
        value = float(duration)
        if not math.isfinite(value) or value < 0:
            raise ValueError(
                "mutmut test durations must be finite non-negative numbers: "
                f"{test_name!r}"
            )
        durations[test_name] = value

    names = [estimate.name for estimate in estimates]
    if len(names) != len(set(names)):
        raise ValueError("mutant estimates contain duplicate names")

    _require_mapped_functions(names, tests_by_mangled_function_name)

    normalized: list[_BudgetMutant] = []
    costs_by_test_tuple: dict[tuple[str, ...], _BudgetTestCosts] = {}
    for estimate in estimates:
        associated_tests = tests_by_mangled_function_name[
            estimate.name.partition("__mutmut_")[0]
        ]
        missing_durations = sorted(
            test_name for test_name in associated_tests if test_name not in durations
        )
        if missing_durations:
            raise ValueError(
                "mutmut stats contain missing durations for planned mutant "
                f"{estimate.name!r}: {missing_durations}"
            )

        ordered_tests = tuple(sorted(set(associated_tests)))
        cached_costs = costs_by_test_tuple.get(ordered_tests)
        if cached_costs is None:
            for test_name in ordered_tests:
                if test_name not in exact_durations:
                    exact = Fraction.from_float(durations[test_name])
                    exact_durations[test_name] = exact
                    duration_ceilings[test_name] = max(
                        math.ceil(exact), math.ceil(durations[test_name])
                    )
            costs = tuple(
                _BudgetTestCost(
                    name=test_name,
                    exact_seconds=exact_durations[test_name],
                    float_seconds=durations[test_name],
                )
                for test_name in ordered_tests
            )
            exact_seconds = sum(
                (cost.exact_seconds for cost in costs), start=Fraction()
            )
            try:
                fsum_seconds = math.fsum(cost.float_seconds for cost in costs)
            except OverflowError as error:
                raise ValueError(
                    f"mutmut estimated duration is not finite: {estimate.name!r}"
                ) from error
            if not math.isfinite(fsum_seconds):
                raise ValueError(
                    f"mutmut estimated duration is not finite: {estimate.name!r}"
                )

            watchdog_exact = MUTMUT_WALL_TIMEOUT_MULTIPLIER * (
                exact_seconds + MUTMUT_WALL_TIMEOUT_GRACE_SECONDS
            )
            watchdog_fsum = MUTMUT_WALL_TIMEOUT_MULTIPLIER * (
                fsum_seconds + MUTMUT_WALL_TIMEOUT_GRACE_SECONDS
            )
            cached_costs = _BudgetTestCosts(
                names=ordered_tests,
                membership=frozenset(ordered_tests),
                costs=costs,
                exact_seconds=exact_seconds,
                fsum_seconds=fsum_seconds,
                watchdog_cap_seconds=max(
                    math.ceil(watchdog_exact), math.ceil(watchdog_fsum)
                ),
                forced_fail_cap_seconds=max(
                    duration_ceilings[test_name] for test_name in ordered_tests
                ),
                control_seconds=max(
                    math.ceil(exact_seconds + MUTMUT_WALL_TIMEOUT_GRACE_SECONDS),
                    math.ceil(fsum_seconds + MUTMUT_WALL_TIMEOUT_GRACE_SECONDS),
                ),
            )
            costs_by_test_tuple[ordered_tests] = cached_costs

        normalized.append(
            _BudgetMutant(
                name=estimate.name,
                estimate_exact_seconds=cached_costs.exact_seconds,
                estimate_fsum_seconds=cached_costs.fsum_seconds,
                test_names=cached_costs.names,
                test_membership=cached_costs.membership,
                test_costs=cached_costs.costs,
                watchdog_cap_seconds=cached_costs.watchdog_cap_seconds,
                forced_fail_cap_seconds=cached_costs.forced_fail_cap_seconds,
                control_seconds=cached_costs.control_seconds,
            )
        )
    return normalized


def _scheduled_makespan(
    ascending_caps: Sequence[int], candidate_cap: int, max_children: int
) -> int:
    """Return the busiest worker's load once ``candidate_cap`` joins a shard.

    mutmut forks children in ascending estimate order and gives each one to the
    least loaded worker.  A watchdog cap never decreases along that order, so
    the caps arrive sorted and the schedule is round-robin: the busiest worker
    holds every ``max_children``-th cap counted down from the largest.  This is
    the result of replaying the schedule, read directly from the sorted caps.
    """

    position = bisect.bisect_left(ascending_caps, candidate_cap)
    residue = len(ascending_caps) % max_children
    load = sum(ascending_caps[residue:position:max_children])
    if position % max_children == residue:
        load += candidate_cap
    following = position + (residue - 1 - position) % max_children
    return load + sum(ascending_caps[following::max_children])


def _union_with_candidate(
    bucket: _BudgetBin, candidate: _BudgetMutant
) -> tuple[Fraction, float | None]:
    """Return the shard's exact and float test union with ``candidate`` added."""

    new_test_names = candidate.test_membership.difference(bucket.test_names)
    if not new_test_names:
        # Most candidates of a large shard add no test; skip rational math.
        return bucket.union_exact_seconds, bucket.union_fsum_seconds
    new_costs = tuple(
        cost for cost in candidate.test_costs if cost.name in new_test_names
    )
    union_exact = bucket.union_exact_seconds + sum(
        (cost.exact_seconds for cost in new_costs),
        start=Fraction(),
    )
    union_fsum: float | None = None
    if bucket.union_fsum_seconds is not None:
        try:
            union_fsum = math.fsum(
                [
                    bucket.union_fsum_seconds,
                    *(cost.float_seconds for cost in new_costs),
                ]
            )
        except OverflowError:
            pass
    return union_exact, union_fsum


def _control_runs_with_candidate(bucket: _BudgetBin, candidate: _BudgetMutant) -> int:
    """Return the shard's control-run reserve with ``candidate`` added."""

    if candidate.test_names in bucket.subsets:
        return bucket.control_run_seconds
    return bucket.control_run_seconds + candidate.control_seconds


def _budget_bin_upper_bound(
    bucket: _BudgetBin,
    candidate: _BudgetMutant,
    *,
    durations: Mapping[str, float | int],
    max_children: int,
    control_cycle_reserve_seconds: int,
    metadata_and_startup_reserve_seconds: int,
) -> int:
    """Compute a conservative candidate budget without reparsing stats."""

    union_exact, union_fsum = _union_with_candidate(bucket, candidate)
    union_upper = math.ceil(union_exact)
    if union_fsum is not None:
        union_upper = max(union_upper, math.ceil(union_fsum))
    return (
        metadata_and_startup_reserve_seconds
        + union_upper
        + max(bucket.forced_fail_cap_seconds, candidate.forced_fail_cap_seconds)
        + _scheduled_makespan(
            bucket.ascending_watchdog_caps,
            candidate.watchdog_cap_seconds,
            max_children,
        )
        + control_cycle_reserve_seconds * (len(bucket.mutants) + 1)
        + _control_runs_with_candidate(bucket, candidate)
    )


def _budget_bin_lower_bound(
    bucket: _BudgetBin,
    candidate: _BudgetMutant,
    *,
    durations: Mapping[str, float | int],
    max_children: int,
    control_cycle_reserve_seconds: int,
    metadata_and_startup_reserve_seconds: int,
) -> int:
    """Return a cheap mathematical lower bound for an exact bin projection.

    The exact projection includes the same test-union ceiling and failure cap.
    Its greedy watchdog schedule is at least the largest job and the average
    load across workers. These terms can reject a candidate without replaying
    that schedule, but never replace the exact projection for selection.
    """

    union_exact, _ = _union_with_candidate(bucket, candidate)
    watchdog_cap_sum = bucket.watchdog_cap_sum_seconds + candidate.watchdog_cap_seconds
    worker_floor = max(
        bucket.max_watchdog_cap_seconds,
        candidate.watchdog_cap_seconds,
        (watchdog_cap_sum + max_children - 1) // max_children,
    )
    return (
        metadata_and_startup_reserve_seconds
        + math.ceil(union_exact)
        + max(bucket.forced_fail_cap_seconds, candidate.forced_fail_cap_seconds)
        + worker_floor
        + control_cycle_reserve_seconds * (len(bucket.mutants) + 1)
        + _control_runs_with_candidate(bucket, candidate)
    )


def _add_budget_mutant(
    bucket: _BudgetBin,
    mutant: _BudgetMutant,
    durations: Mapping[str, float | int],
) -> None:
    """Apply a selected candidate to a budget-bin state."""

    new_test_names = mutant.test_membership.difference(bucket.test_names)
    new_costs = tuple(cost for cost in mutant.test_costs if cost.name in new_test_names)
    bucket.names.append(mutant.name)
    bucket.mutants.append(mutant)
    bucket.test_names.update(cost.name for cost in new_costs)
    bucket.union_exact_seconds += sum(
        (cost.exact_seconds for cost in new_costs),
        start=Fraction(),
    )
    if bucket.union_fsum_seconds is not None:
        try:
            bucket.union_fsum_seconds = math.fsum(
                [
                    bucket.union_fsum_seconds,
                    *(cost.float_seconds for cost in new_costs),
                ]
            )
        except OverflowError:
            bucket.union_fsum_seconds = None
    bucket.forced_fail_cap_seconds = max(
        bucket.forced_fail_cap_seconds, mutant.forced_fail_cap_seconds
    )
    bucket.watchdog_cap_sum_seconds += mutant.watchdog_cap_seconds
    bisect.insort(bucket.ascending_watchdog_caps, mutant.watchdog_cap_seconds)
    bucket.control_run_seconds = _control_runs_with_candidate(bucket, mutant)
    bucket.subsets.add(mutant.test_names)
    bucket.max_watchdog_cap_seconds = max(
        bucket.max_watchdog_cap_seconds, mutant.watchdog_cap_seconds
    )


def _budget_bin_from_mutants(
    mutants: Iterable[_BudgetMutant],
    durations: Mapping[str, float | int],
) -> _BudgetBin:
    """Rebuild a budget bin from an ordered mutant assignment."""

    bucket = _BudgetBin(
        names=[],
        mutants=[],
        test_names=set(),
        union_exact_seconds=Fraction(),
        union_fsum_seconds=0.0,
        forced_fail_cap_seconds=0,
        watchdog_cap_sum_seconds=0,
        max_watchdog_cap_seconds=0,
    )
    for mutant in mutants:
        _add_budget_mutant(bucket, mutant, durations)
    return bucket


def _rebalance_for_budget_candidate(
    buckets: Sequence[_BudgetBin],
    candidate: _BudgetMutant,
    *,
    durations: Mapping[str, float | int],
    max_children: int,
    control_cycle_reserve_seconds: int,
    metadata_and_startup_reserve_seconds: int,
    max_timeout_seconds: int,
    max_evictions: int = 2,
    max_search_nodes: int = 20_000,
) -> list[list[_BudgetMutant]] | None:
    """Find a bounded deterministic move that makes ``candidate`` fit.

    Greedy bin packing is intentionally retained as the fast path.  When a
    candidate has no direct destination, this bounded repair searches for a
    small set of mutants to evict from one bin and places those mutants into
    the remaining bins. Every prospective state is evaluated with the same
    conservative budget bound as the fast path; the caller performs the
    canonical exact validation before publishing a plan. The finite node
    limit keeps a pathological input from turning planning into an unbounded
    knapsack search.
    """

    if max_evictions < 1 or max_search_nodes < 1:
        return None

    assignments = [list(bucket.mutants) for bucket in buckets]
    search_nodes = 0

    def projected(
        mutants: Sequence[_BudgetMutant],
        item: _BudgetMutant,
    ) -> int:
        bucket = _budget_bin_from_mutants(mutants, durations)
        return _budget_bin_upper_bound(
            bucket,
            item,
            durations=durations,
            max_children=max_children,
            control_cycle_reserve_seconds=control_cycle_reserve_seconds,
            metadata_and_startup_reserve_seconds=metadata_and_startup_reserve_seconds,
        )

    def place_pending(
        state: list[list[_BudgetMutant]],
        pending: list[_BudgetMutant],
        remaining_evictions: int,
        *,
        allow_eviction: bool,
    ) -> list[list[_BudgetMutant]] | None:
        nonlocal search_nodes
        if not pending:
            return state
        if search_nodes >= max_search_nodes:
            return None

        item = pending[0]
        direct: list[tuple[int, int, int]] = []
        for index, mutants in enumerate(state):
            search_nodes += 1
            if search_nodes > max_search_nodes:
                return None
            budget = projected(mutants, item)
            if budget <= max_timeout_seconds:
                direct.append((budget, len(mutants), index))
        for _, _, index in sorted(direct):
            trial = [list(mutants) for mutants in state]
            trial[index].append(item)
            result = place_pending(
                trial,
                pending[1:],
                remaining_evictions,
                allow_eviction=False,
            )
            if result is not None:
                return result

        if not allow_eviction or remaining_evictions < 1:
            return None

        # Start with the largest mutants. This makes the common one-move
        # repair cheap and keeps the search reproducible.
        for target_index, mutants in enumerate(state):
            ordered_existing = sorted(
                mutants,
                key=lambda mutant: (-mutant.estimate_exact_seconds, mutant.name),
            )
            for count in range(1, min(remaining_evictions, len(ordered_existing)) + 1):
                for evicted in itertools.combinations(ordered_existing, count):
                    search_nodes += 1
                    if search_nodes > max_search_nodes:
                        return None
                    evicted_set = set(evicted)
                    remaining = [
                        mutant for mutant in mutants if mutant not in evicted_set
                    ]
                    if projected(remaining, item) > max_timeout_seconds:
                        continue
                    trial = [list(current) for current in state]
                    trial[target_index] = [*remaining, item]
                    # Reinsert evicted items without opening another eviction
                    # branch; this bounded frontier cannot cycle.
                    result = place_pending(
                        trial,
                        [*evicted, *pending[1:]],
                        remaining_evictions - count,
                        allow_eviction=False,
                    )
                    if result is not None:
                        return result
        return None

    return place_pending(
        assignments,
        [candidate],
        max_evictions,
        allow_eviction=True,
    )


def _repack_budget_frontier(
    buckets: Sequence[_BudgetBin],
    candidate: _BudgetMutant,
    *,
    durations: Mapping[str, float | int],
    max_children: int,
    control_cycle_reserve_seconds: int,
    metadata_and_startup_reserve_seconds: int,
    max_timeout_seconds: int,
    max_frontier_items: int = 48,
    max_search_nodes: int = 100_000,
) -> list[list[_BudgetMutant]] | None:
    """Repack a bounded recent frontier when local repair is insufficient.

    The complete bin-packing problem is deliberately not attempted for a
    production-sized mutation universe. Instead, a bounded round-robin
    frontier of the most recently assigned mutants is removed from otherwise
    valid bins and solved with deterministic depth-first search. This catches
    multi-bin greedy dead ends (including the small adversarial fixture) while
    retaining a strict node limit for pathological inputs.
    """

    if max_frontier_items < 2 or max_search_nodes < 1:
        return None

    frontier_limit = max_frontier_items - 1
    selected: list[_BudgetMutant] = []
    remaining = [list(bucket.mutants) for bucket in buckets]
    # Select the newest item from each bin in round-robin order. The stable
    # index tie-breaker keeps the frontier independent of set/hash ordering.
    cursors = [len(mutants) - 1 for mutants in remaining]
    while len(selected) < frontier_limit:
        progressed = False
        for index, cursor in enumerate(cursors):
            if cursor < 0 or len(selected) >= frontier_limit:
                continue
            selected.append(remaining[index][cursor])
            cursors[index] -= 1
            progressed = True
        if not progressed:
            break
    selected.append(candidate)
    selected_set = set(selected)
    for index, mutants in enumerate(remaining):
        remaining[index] = [mutant for mutant in mutants if mutant not in selected_set]

    items = sorted(
        selected,
        key=lambda mutant: (-mutant.estimate_exact_seconds, mutant.name),
    )
    nodes = 0

    def search(
        state: list[list[_BudgetMutant]],
        position: int,
    ) -> list[list[_BudgetMutant]] | None:
        nonlocal nodes
        if position == len(items):
            return state
        nodes += 1
        if nodes > max_search_nodes:
            return None
        item = items[position]
        candidates: list[tuple[int, int, int]] = []
        seen_signatures: set[tuple[str, ...]] = set()
        for index, mutants in enumerate(state):
            signature = tuple(sorted(mutant.name for mutant in mutants))
            if signature in seen_signatures:
                continue
            seen_signatures.add(signature)
            bucket = _budget_bin_from_mutants(mutants, durations)
            projected = _budget_bin_upper_bound(
                bucket,
                item,
                durations=durations,
                max_children=max_children,
                control_cycle_reserve_seconds=control_cycle_reserve_seconds,
                metadata_and_startup_reserve_seconds=(
                    metadata_and_startup_reserve_seconds
                ),
            )
            if projected <= max_timeout_seconds:
                candidates.append((projected, len(mutants), index))
        for _, _, index in sorted(candidates):
            trial = [list(mutants) for mutants in state]
            trial[index].append(item)
            result = search(trial, position + 1)
            if result is not None:
                return result
        return None

    return search(remaining, 0)


# Start-up of one worker run, on top of the measured seconds of its tests.
_CONFIRMATION_RUN_OVERHEAD_SECONDS = 2.0


class _ConfirmationLoads:
    """The confirmation time of every shard if all its mutants survive.

    Each mutant runs its bounded tests once, and every function needs one more
    run of the same tests on unmutated code in each shard that holds it.
    """

    def __init__(self, costs: Mapping[str, float], num_shards: int) -> None:
        self._costs = costs
        self.loads = [0.0] * num_shards
        self._functions: list[set[str]] = [set() for _ in range(num_shards)]

    def after(self, index: int, name: str) -> float:
        run = self._costs[name] + _CONFIRMATION_RUN_OVERHEAD_SECONDS
        control = name.partition("__mutmut_")[0] not in self._functions[index]
        return self.loads[index] + run * (2 if control else 1)

    def add(self, index: int, name: str) -> None:
        self.loads[index] = self.after(index, name)
        self._functions[index].add(name.partition("__mutmut_")[0])

    def reset(self, shards: Sequence[Sequence[str]]) -> None:
        for index, names in enumerate(shards):
            self.loads[index] = 0.0
            self._functions[index] = set()
            for name in names:
                self.add(index, name)


def confirmation_costs(
    mutant_names: Iterable[str],
    tests_by_mangled_function_name: Mapping[str, Sequence[str]],
    duration_by_test: Mapping[str, float],
) -> dict[str, float]:
    """Return the test seconds the confirmation may spend on each mutant."""

    selection = ConfirmationSelection(
        {
            "tests_by_mangled_function_name": tests_by_mangled_function_name,
            "duration_by_test": duration_by_test,
        }
    )
    return {name: selection.seconds(name) for name in mutant_names}


def plan_mutant_shards_with_budget(
    estimates: Sequence[MutantEstimate],
    tests_by_mangled_function_name: Mapping[str, Sequence[str]],
    duration_by_test: Mapping[str, float | int],
    *,
    num_shards: int,
    max_children: int,
    control_cycle_reserve_seconds: int,
    metadata_and_startup_reserve_seconds: int,
    max_timeout_seconds: int,
    confirmation_seconds: Mapping[str, float] | None = None,
) -> list[list[str]]:
    """Balance exact mutants against the full stats-derived timeout model.

    The legacy planner balances only the scalar clean-test estimate.  That is
    insufficient when one long mutant dominates a three-worker watchdog
    schedule or when a shard's mapped test union is large.  This planner uses
    the same per-mutant watchdog costs and reserve semantics as
    :func:`scripts.mutmut_shard_budget.calculate_shard_budget`, rejects a
    candidate that cannot fit, and performs an exact final validation before
    returning the fixed-width logical plan. A bounded deterministic
    rebalancing pass repairs small greedy dead ends without turning the normal
    planning path into an unbounded bin-packing search.

    With ``confirmation_seconds`` the timeout model only limits a shard: each
    mutant goes to the shard whose confirmation it makes the least long.
    """

    if (
        isinstance(num_shards, bool)
        or not isinstance(num_shards, int)
        or num_shards < 1
    ):
        raise ValueError("num_shards must be positive")
    if (
        isinstance(max_children, bool)
        or not isinstance(max_children, int)
        or max_children < 1
    ):
        raise ValueError("max_children must be positive")
    if (
        isinstance(control_cycle_reserve_seconds, bool)
        or not isinstance(control_cycle_reserve_seconds, int)
        or control_cycle_reserve_seconds < 1
    ):
        raise ValueError("control_cycle_reserve_seconds must be positive")
    if (
        isinstance(metadata_and_startup_reserve_seconds, bool)
        or not isinstance(metadata_and_startup_reserve_seconds, int)
        or metadata_and_startup_reserve_seconds < 0
    ):
        raise ValueError("metadata_and_startup_reserve_seconds must be non-negative")
    if (
        isinstance(max_timeout_seconds, bool)
        or not isinstance(max_timeout_seconds, int)
        or max_timeout_seconds < 1
    ):
        raise ValueError("max_timeout_seconds must be positive")

    normalized = _budget_mutants(
        estimates,
        tests_by_mangled_function_name,
        duration_by_test,
    )
    buckets = [
        _BudgetBin(
            names=[],
            mutants=[],
            test_names=set(),
            union_exact_seconds=Fraction(),
            union_fsum_seconds=0.0,
            forced_fail_cap_seconds=0,
            watchdog_cap_sum_seconds=0,
            max_watchdog_cap_seconds=0,
        )
        for _ in range(num_shards)
    ]
    confirmation = (
        None
        if confirmation_seconds is None
        else _ConfirmationLoads(confirmation_seconds, num_shards)
    )
    ordered = sorted(
        normalized,
        key=lambda item: (
            0.0 if confirmation_seconds is None else -confirmation_seconds[item.name],
            -item.estimate_exact_seconds,
            item.name,
        ),
    )

    # Seeding one expensive mutant per bucket prevents the dominant watchdog
    # costs from being co-located before the candidate feasibility pass.
    seed_count = min(num_shards, len(ordered))
    for bucket, mutant in zip(buckets, ordered[:seed_count], strict=False):
        if (
            _budget_bin_upper_bound(
                bucket,
                mutant,
                durations=duration_by_test,
                max_children=max_children,
                control_cycle_reserve_seconds=control_cycle_reserve_seconds,
                metadata_and_startup_reserve_seconds=metadata_and_startup_reserve_seconds,
            )
            > max_timeout_seconds
        ):
            raise ValueError(
                "mutant cannot fit within configured timeout: "
                f"{mutant.name} requires more than {max_timeout_seconds}s"
            )

    # ``zip`` above only checked prospective values.  Apply the seed in a
    # second pass so the candidate evaluation stays side-effect free.
    for index, (bucket, mutant) in enumerate(
        zip(buckets, ordered[:seed_count], strict=False)
    ):
        _add_budget_mutant(bucket, mutant, duration_by_test)
        if confirmation is not None:
            confirmation.add(index, mutant.name)

    for mutant in ordered[seed_count:]:
        if confirmation is not None:
            chosen = next(
                (
                    index
                    for _load, index in sorted(
                        (confirmation.after(index, mutant.name), index)
                        for index in range(num_shards)
                    )
                    if _budget_bin_upper_bound(
                        buckets[index],
                        mutant,
                        durations=duration_by_test,
                        max_children=max_children,
                        control_cycle_reserve_seconds=control_cycle_reserve_seconds,
                        metadata_and_startup_reserve_seconds=(
                            metadata_and_startup_reserve_seconds
                        ),
                    )
                    <= max_timeout_seconds
                ),
                None,
            )
            if chosen is not None:
                _add_budget_mutant(buckets[chosen], mutant, duration_by_test)
                confirmation.add(chosen, mutant.name)
                continue
        candidate_bounds = [
            (
                _budget_bin_lower_bound(
                    bucket,
                    mutant,
                    durations=duration_by_test,
                    max_children=max_children,
                    control_cycle_reserve_seconds=control_cycle_reserve_seconds,
                    metadata_and_startup_reserve_seconds=metadata_and_startup_reserve_seconds,
                ),
                len(bucket.mutants),
                index,
            )
            for index, bucket in enumerate(buckets)
        ]
        candidate_bounds.sort()
        best_candidate: tuple[int, int, int] | None = None
        for lower_bound, mutant_count, index in candidate_bounds:
            lower_key = (lower_bound, mutant_count, index)
            if lower_bound > max_timeout_seconds or (
                best_candidate is not None and lower_key >= best_candidate
            ):
                break
            bucket = buckets[index]
            projected = _budget_bin_upper_bound(
                bucket,
                mutant,
                durations=duration_by_test,
                max_children=max_children,
                control_cycle_reserve_seconds=control_cycle_reserve_seconds,
                metadata_and_startup_reserve_seconds=metadata_and_startup_reserve_seconds,
            )
            if projected <= max_timeout_seconds:
                exact_key = (projected, mutant_count, index)
                if best_candidate is None or exact_key < best_candidate:
                    best_candidate = exact_key
        if best_candidate is None:
            repaired = _rebalance_for_budget_candidate(
                buckets,
                mutant,
                durations=duration_by_test,
                max_children=max_children,
                control_cycle_reserve_seconds=control_cycle_reserve_seconds,
                metadata_and_startup_reserve_seconds=(
                    metadata_and_startup_reserve_seconds
                ),
                max_timeout_seconds=max_timeout_seconds,
            )
            if repaired is None:
                repaired = _repack_budget_frontier(
                    buckets,
                    mutant,
                    durations=duration_by_test,
                    max_children=max_children,
                    control_cycle_reserve_seconds=control_cycle_reserve_seconds,
                    metadata_and_startup_reserve_seconds=(
                        metadata_and_startup_reserve_seconds
                    ),
                    max_timeout_seconds=max_timeout_seconds,
                )
            if repaired is None:
                raise ValueError(
                    "mutant cannot fit within configured timeout: "
                    f"{mutant.name} requires a new logical shard"
                )
            buckets = [
                _budget_bin_from_mutants(mutants, duration_by_test)
                for mutants in repaired
            ]
            if confirmation is not None:
                confirmation.reset([bucket.names for bucket in buckets])
            continue
        selected_index = best_candidate[2]
        _add_budget_mutant(buckets[selected_index], mutant, duration_by_test)
        if confirmation is not None:
            confirmation.add(selected_index, mutant.name)

    # The candidate loop uses an inexpensive conservative upper bound.  The
    # canonical helper remains authoritative and must agree for every nonempty
    # logical assignment before any files are written.
    from scripts.mutmut_shard_budget import calculate_shard_budget

    for shard_id, bucket in enumerate(buckets, start=1):
        if not bucket.mutants:
            continue
        budget = calculate_shard_budget(
            bucket.names,
            tests_by_mangled_function_name,
            duration_by_test,
            max_children=max_children,
            control_cycle_reserve_seconds=control_cycle_reserve_seconds,
            metadata_and_startup_reserve_seconds=metadata_and_startup_reserve_seconds,
            control_runs_per_subset=True,
        )
        if budget.outer_timeout_seconds > max_timeout_seconds:
            raise ValueError(
                "budget-aware planner produced an oversized shard: "
                f"shard {shard_id} requires {budget.outer_timeout_seconds}s, "
                f"maximum {max_timeout_seconds}s"
            )
    return [bucket.names for bucket in buckets]


def _selection_digest(names: Iterable[str]) -> str:
    """Return a stable digest for an unordered exact-mutant population."""

    canonical = "\n".join(sorted(names)).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def write_shard_plan_bundle(
    output_directory: Path,
    shards: Sequence[Sequence[str]],
    estimates: Iterable[MutantEstimate],
    *,
    allow_empty_shards: bool = False,
) -> dict[str, Any]:
    """Persist every exact shard plus a deterministic population manifest.

    Nightly full mutation plans require every shard to carry work.  Incremental
    plans may intentionally have fewer changed mutants than their fixed matrix;
    callers must opt in explicitly when preserving those empty assignments.
    """

    if not shards:
        raise ValueError("shard plan must contain at least one shard")
    if any(not shard for shard in shards) and not allow_empty_shards:
        raise ValueError("planned shards must not be empty")

    flattened = [name for shard in shards for name in shard]
    if len(flattened) != len(set(flattened)):
        raise ValueError("shard plan contains duplicate mutant names")

    estimate_list = list(estimates)
    estimate_by_name = {estimate.name: estimate for estimate in estimate_list}
    if len(estimate_by_name) != len(estimate_list):
        raise ValueError("mutant estimates contain duplicate names")
    if set(flattened) != set(estimate_by_name):
        raise ValueError("shard plan does not match the estimated mutant universe")

    output_directory.mkdir(parents=True, exist_ok=True)
    manifest_shards: list[dict[str, Any]] = []
    for shard_id, selected in enumerate(shards, start=1):
        filename = f"shard-{shard_id:02d}.txt"
        (output_directory / filename).write_text(
            "".join(f"{mutant_name}\n" for mutant_name in selected),
            encoding="utf-8",
            newline="\n",
        )
        manifest_shards.append(
            {
                "shard_id": shard_id,
                "path": filename,
                "selected_count": len(selected),
                "selection_sha256": _selection_digest(selected),
                "estimated_load_seconds": math.fsum(
                    estimate_by_name[name].estimated_seconds for name in selected
                ),
            }
        )

    manifest: dict[str, Any] = {
        "schema_version": 1,
        "num_shards": len(shards),
        "universe_count": len(flattened),
        "universe_sha256": _selection_digest(flattened),
        "shards": manifest_shards,
    }
    (output_directory / "plan-manifest.json").write_text(
        json.dumps(manifest, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    return manifest


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--changed-files", type=Path, required=True)
    parser.add_argument("--shard-id", type=int)
    parser.add_argument("--num-shards", type=int, required=True)
    parser.add_argument("--max-children", type=int, default=2)
    parser.add_argument(
        "--control-cycle-reserve-seconds",
        type=int,
        default=CONTROL_CYCLE_RESERVE_SECONDS,
        help="parent orchestration reserve charged for every selected child",
    )
    parser.add_argument(
        "--metadata-startup-reserve-seconds",
        type=int,
        default=METADATA_AND_STARTUP_RESERVE_SECONDS,
        help="reserve for metadata/startup work outside selected-test execution",
    )
    parser.add_argument(
        "--max-timeout-seconds",
        type=int,
        help=(
            "enable full budget-aware planning and reject assignments above "
            "this outer timeout"
        ),
    )
    parser.add_argument(
        "--confirmation-stats",
        type=Path,
        help=(
            "complete test map of the survivor confirmation; balances the shards "
            "by its bounded cost and needs --max-timeout-seconds"
        ),
    )
    parser.add_argument(
        "--reuse-generated-universe",
        action="store_true",
        help="validate and reuse the extracted generation artifact",
    )
    parser.add_argument(
        "--allow-empty-shards",
        action="store_true",
        help="preserve empty assignments for fixed-size incremental matrices",
    )
    parser.add_argument(
        "--changed-diff",
        type=Path,
        help="Optional git diff --unified=0 used to select changed source lines",
    )
    output = parser.add_mutually_exclusive_group(required=True)
    output.add_argument("--output", type=Path)
    output.add_argument(
        "--output-directory",
        type=Path,
        help="write every exact shard and a population manifest in one pass",
    )
    args = parser.parse_args()
    if args.num_shards < 1:
        parser.error("--num-shards must be positive")
    if args.output is not None:
        if args.shard_id is None or not 1 <= args.shard_id <= args.num_shards:
            parser.error(
                "--shard-id must be within the configured 1-based range with --output"
            )
    elif args.shard_id is not None:
        parser.error("--shard-id cannot be combined with --output-directory")
    if args.max_children < 1:
        parser.error("--max-children must be positive")
    if args.control_cycle_reserve_seconds < 1:
        parser.error("--control-cycle-reserve-seconds must be positive")
    if args.metadata_startup_reserve_seconds < 0:
        parser.error("--metadata-startup-reserve-seconds must be non-negative")
    if args.max_timeout_seconds is not None and args.max_timeout_seconds < 1:
        parser.error("--max-timeout-seconds must be positive")
    if args.confirmation_stats is not None and args.max_timeout_seconds is None:
        parser.error("--confirmation-stats needs --max-timeout-seconds")
    return args


def _load_mutmut_cli() -> Any:
    """Load mutmut's orchestration module only on the Linux CI runner."""

    try:
        from mutmut import __main__ as mutmut_cli
    except SystemExit as exc:  # mutmut exits with a platform hint on Windows
        raise RuntimeError(
            "mutmut shard planning must run on the Linux CI runner"
        ) from exc
    return mutmut_cli


def _generate_mutant_universe(mutmut_cli: Any, *, max_children: int) -> None:
    """Create the same source copy and metadata that ``mutmut run`` uses."""

    setup_started = _start_progress("generation_setup")
    get_mutmut_config(mutmut_cli)
    mutants_dir = Path("mutants")
    mutants_dir.mkdir(parents=True, exist_ok=True)
    # mutmut's mtime fast path intentionally retains newer generated files.
    # A shard planner must start from a pristine generated source tree so stale
    # files cannot be mistaken for the manifest it is about to publish.
    prepare_mutants_directory(mutmut_cli)
    mutmut_cli.copy_src_dir()
    mutmut_cli.copy_also_copy_files()
    mutmut_cli.setup_source_paths()

    # This is false in the repository configuration.  Keep the branch so a
    # future config change cannot make the planner and mutmut use different
    # mutant universes.
    if get_mutmut_config(mutmut_cli).mutate_only_covered_lines:
        mutmut_cli.store_lines_covered_by_tests()
    _finish_progress("generation_setup", setup_started)

    generation_started = _start_progress("mutant_generation")
    stats = mutmut_cli.create_mutants(max_children)
    _finish_progress(
        "mutant_generation",
        generation_started,
        counters={
            "mutated_file_count": stats.mutated,
            "ignored_file_count": stats.ignored,
            "unmodified_file_count": stats.unmodified,
        },
    )

    metadata_started = _start_progress("metadata_scan")
    metadata = list(mutants_dir.rglob("*.py.meta"))
    if not metadata:
        raise RuntimeError("mutmut generated no mutation metadata files")
    _finish_progress(
        "metadata_scan",
        metadata_started,
        counters={"metadata_file_count": len(metadata)},
    )
    print(
        "Generated mutmut universe: "
        f"{stats.mutated} mutated, {stats.ignored} ignored, "
        f"{stats.unmodified} unmodified source files"
    )


def _read_changed_files(path: Path) -> set[str]:
    return {
        normalize_source_path(line.strip())
        for line in path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    }


def _mutant_line_ranges(mutmut_cli: Any, path: Path) -> dict[str, tuple[int, int]]:
    """Map generated mutmut names to the original source node they mutate."""

    import libcst as cst
    from libcst.metadata import MetadataWrapper, PositionProvider
    from mutmut.mutation.file_mutation import MutationVisitor
    from mutmut.mutation.mutators import mutation_operators
    from mutmut.mutation.pragma_handling import get_ignored_lines
    from mutmut.mutation.trampoline_templates import mangle_function_name

    source = path.read_text(encoding="utf-8")
    module = cst.parse_module(source)
    wrapper = MetadataWrapper(module)
    ignored_code = get_ignored_lines(str(path), source, wrapper)
    visitor = MutationVisitor(mutation_operators, ignored_code, None)
    wrapper.visit(visitor)
    positions = wrapper.resolve(PositionProvider)

    class_name_by_function_id: dict[int, str] = {}
    for node in wrapper.module.body:
        if isinstance(node, cst.ClassDef) and isinstance(node.body, cst.IndentedBlock):
            for child in node.body.body:
                if isinstance(child, cst.FunctionDef):
                    class_name_by_function_id[id(child)] = node.name.value

    mutation_numbers_by_function_id: defaultdict[int, int] = defaultdict(int)
    line_ranges: dict[str, tuple[int, int]] = {}
    for mutation in visitor.mutations:
        function = mutation.contained_by_top_level_function
        if not isinstance(function, cst.FunctionDef):
            # Only top-level functions and class methods receive trampolines.
            continue

        function_id = id(function)
        mutation_numbers_by_function_id[function_id] += 1
        mangled_name = mangle_function_name(
            name=function.name.value,
            class_name=class_name_by_function_id.get(function_id),
        )
        mutant_method_name = (
            f"{mangled_name}__mutmut_{mutation_numbers_by_function_id[function_id]}"
        )
        mutant_name = mutmut_cli.get_mutant_name(path, mutant_method_name)
        position = positions[mutation.original_node]
        line_ranges[mutant_name] = (position.start.line, position.end.line)

    return line_ranges


def _line_ranges_intersect(
    mutant_range: tuple[int, int], changed_ranges: Sequence[tuple[int, int]]
) -> bool:
    return any(
        mutant_range[0] <= changed_end and changed_start <= mutant_range[1]
        for changed_start, changed_end in changed_ranges
    )


def _collect_changed_mutants(
    mutmut_cli: Any,
    changed_files: set[str],
    changed_line_ranges: ChangedLineRanges | None = None,
) -> list[str]:
    names: list[str] = []
    for path in mutmut_cli.walk_source_files():
        normalized_path = normalize_source_path(path)
        if normalized_path not in changed_files:
            continue
        metadata = mutmut_cli.SourceFileMutationData(path=path)
        metadata.load()
        mutant_names = set(metadata.exit_code_by_key)
        if changed_line_ranges is not None:
            changed_ranges = changed_line_ranges.get(normalized_path, ())
            if not changed_ranges:
                continue
            line_ranges = _mutant_line_ranges(mutmut_cli, Path(path))
            mutant_names = {
                mutant_name
                for mutant_name in mutant_names
                if mutant_name in line_ranges
                and _line_ranges_intersect(line_ranges[mutant_name], changed_ranges)
            }
        names.extend(mutant_names)
    return sorted(set(names))


def _load_stats(path: Path) -> tuple[dict[str, list[str]], dict[str, float | int]]:
    payload = json.loads(path.read_text(encoding="utf-8"))
    try:
        return payload["tests_by_mangled_function_name"], payload["duration_by_test"]
    except KeyError as exc:
        raise ValueError(f"Merged mutmut stats missing required field: {exc}") from exc


def main() -> None:
    args = _parse_args()
    changed_files = _read_changed_files(args.changed_files)
    if not changed_files:
        raise ValueError("Changed-file manifest is empty")

    mutmut_cli = _load_mutmut_cli()
    validated_generation_manifest: _ValidatedGenerationManifest | None = None
    if args.reuse_generated_universe:
        reuse_started = _start_progress("reuse_generation")
        stats, validated_generation_manifest = prepare_reused_generation_with_manifest(
            mutmut_cli
        )
        _finish_progress(
            "reuse_generation",
            reuse_started,
            counters={
                "mutated_file_count": stats.mutated,
                "ignored_file_count": stats.ignored,
                "unmodified_file_count": stats.unmodified,
            },
        )
    else:
        _generate_mutant_universe(mutmut_cli, max_children=args.max_children)
    # Persist a content-addressed source/metadata/config snapshot so the exact
    # mutation runner can safely reuse this expensive generation phase.
    manifest_started = _start_progress("universe_manifest")
    manifest = write_universe_manifest(
        mutmut_cli, validated_generation=validated_generation_manifest
    )
    _finish_progress(
        "universe_manifest",
        manifest_started,
        counters={
            "source_file_count": len(manifest["source_files"]),
            "generated_file_count": len(manifest["generated_files"]),
            "metadata_file_count": len(manifest["metadata_files"]),
            "mutant_count": manifest["mutant_count"],
        },
    )
    changed_line_ranges = None
    if args.changed_diff is not None:
        changed_line_ranges = parse_unified_diff_line_ranges(
            args.changed_diff.read_text(encoding="utf-8")
        )
    collection_started = _start_progress("changed_mutant_scan")
    mutant_names = _collect_changed_mutants(
        mutmut_cli,
        changed_files,
        changed_line_ranges,
    )
    _finish_progress(
        "changed_mutant_scan",
        collection_started,
        counters={
            "changed_file_count": len(changed_files),
            "mutant_count": len(mutant_names),
        },
    )
    if not mutant_names:
        raise RuntimeError(
            "Changed Python source produced no mutmut mutants; refusing to skip mutation evidence"
        )

    stats_started = _start_progress("stats_load")
    tests_by_function, durations = _load_stats(Path("mutants/mutmut-stats.json"))
    _finish_progress(
        "stats_load",
        stats_started,
        counters={
            "test_mapping_count": len(tests_by_function),
            "duration_count": len(durations),
        },
    )
    planning_started = _start_progress("planning")
    estimates = estimate_mutant_times(mutant_names, tests_by_function, durations)
    if args.max_timeout_seconds is None:
        shards = plan_mutant_shards(estimates, num_shards=args.num_shards)
    else:
        shards = plan_mutant_shards_with_budget(
            estimates,
            tests_by_function,
            durations,
            num_shards=args.num_shards,
            max_children=args.max_children,
            control_cycle_reserve_seconds=args.control_cycle_reserve_seconds,
            metadata_and_startup_reserve_seconds=args.metadata_startup_reserve_seconds,
            max_timeout_seconds=args.max_timeout_seconds,
            confirmation_seconds=(
                None
                if args.confirmation_stats is None
                else confirmation_costs(
                    [estimate.name for estimate in estimates],
                    *_load_stats(args.confirmation_stats),
                )
            ),
        )
    _finish_progress(
        "planning",
        planning_started,
        counters={"mutant_count": len(mutant_names), "shard_count": len(shards)},
    )
    if args.output_directory is not None:
        publish_started = _start_progress("plan_publish")
        manifest = write_shard_plan_bundle(
            args.output_directory,
            shards,
            estimates,
            allow_empty_shards=args.allow_empty_shards,
        )
        _finish_progress(
            "plan_publish",
            publish_started,
            counters={
                "mutant_count": manifest["universe_count"],
                "shard_count": manifest["num_shards"],
            },
        )
        print(
            f"Planned all {manifest['num_shards']} mutmut shards: "
            f"{manifest['universe_count']} exact mutants"
        )
        return

    if args.shard_id is None or args.output is None:
        raise RuntimeError("validated single-shard output target is missing")
    selected = shards[args.shard_id - 1]
    publish_started = _start_progress("plan_publish")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(
        "".join(f"{mutant_name}\n" for mutant_name in selected), encoding="utf-8"
    )
    _finish_progress(
        "plan_publish",
        publish_started,
        counters={"mutant_count": len(selected), "shard_count": 1},
    )

    selected_names = set(selected)
    selected_load = sum(
        item.estimated_seconds for item in estimates if item.name in selected_names
    )
    print(
        f"Planned mutmut shard {args.shard_id}/{args.num_shards}: "
        f"{len(selected)} of {len(mutant_names)} mutants; "
        f"estimated load {selected_load:.2f}s"
    )


if __name__ == "__main__":
    main()
