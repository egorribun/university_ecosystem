from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

import pytest

from scripts.loadtest import browser_compare, cli, compare, profiles

BASE_COMMIT = "a" * 40
CANDIDATE_COMMIT = "b" * 40
ALT_COMMIT = "c" * 40
SHORT_COMMIT = "a" * 12

DEFAULT_HOST: dict[str, Any] = {
    "platform": "linux",
    "arch": "x64",
    "cpu_count": 4,
}
ALT_HOST: dict[str, Any] = {
    "platform": "darwin",
    "arch": "arm64",
    "cpu_count": 8,
}
DEFAULT_NODE_VERSION = "v24.21.0"
DEFAULT_CHROME_VERSION = "135.0.0.0"
DEFAULT_URL_ORIGIN = "http://127.0.0.1:4173"

EXPECTED_METRIC_KEYS = frozenset(
    {
        "route",
        "metric",
        "kind",
        "base_values",
        "candidate_values",
        "median_ratio",
        "one_sided_95_lower_bound",
        "noise",
        "mode",
        "decision",
    }
)
EXPECTED_RESULT_KEYS = frozenset(
    {
        "schema_version",
        "format",
        "base_commit",
        "candidate_commit",
        "pairs",
        "min_pairs",
        "indicative",
        "threshold_ratio",
        "noise_cv_limit",
        "decision",
        "reasons",
        "metrics",
    }
)


def _run(
    *,
    lcp: float | None = 1200.0,
    tbt: float | None = 100.0,
    cls: float | None = 0.0,
    performance: float | None = 0.98,
    accessibility: float | None = 1.0,
    best_practices: float | None = 1.0,
    seo: float | None = 1.0,
) -> dict[str, float | None]:
    return {
        "lcp": lcp,
        "tbt": tbt,
        "cls": cls,
        "performance": performance,
        "accessibility": accessibility,
        "best-practices": best_practices,
        "seo": seo,
    }


def _slug(route: str) -> str:
    stripped = route.strip("/")
    return stripped.replace("/", "-") if stripped else "root"


def _write_json(path: Path, payload: Mapping[str, Any]) -> None:
    path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def _write_observation(
    obs_dir: Path,
    *,
    commit: str,
    routes: Mapping[str, Sequence[Mapping[str, float | None]]],
    host: Mapping[str, Any] | None = DEFAULT_HOST,
    node_version: str | None = DEFAULT_NODE_VERSION,
    chrome_version: str | None = DEFAULT_CHROME_VERSION,
    lighthouse_version: str = "13.1.0",
    preview_mode: str = "ssr",
    url_origin: str = DEFAULT_URL_ORIGIN,
    tracked_files_clean: bool | None = True,
    github_event_matches_checkout: bool | None = True,
    runtime_error: Mapping[str, Any] | None = None,
    write_evidence: bool = True,
) -> None:
    obs_dir.mkdir(parents=True, exist_ok=True)
    number_of_runs = len(next(iter(routes.values()))) if routes else 0

    if write_evidence:
        source_block: dict[str, Any] = {"checkout_sha": commit}
        if tracked_files_clean is not None:
            source_block["tracked_files_clean"] = tracked_files_clean
        if github_event_matches_checkout is not None:
            source_block["github_event_matches_checkout"] = (
                github_event_matches_checkout
            )
        runtime_block: dict[str, Any] = {}
        if host is not None:
            runtime_block["host"] = dict(host)
        if node_version is not None:
            runtime_block["node_version"] = node_version
        evidence: dict[str, Any] = {
            "source": source_block,
            "preview_mode": preview_mode,
            "collect": {
                "number_of_runs": number_of_runs,
                "settings": {
                    "emulatedFormFactor": "desktop",
                    "throttlingMethod": "provided",
                },
            },
        }
        if runtime_block:
            evidence["runtime"] = runtime_block
        _write_json(obs_dir / "lhci-run-evidence.json", evidence)

    origin = url_origin.rstrip("/")
    for route, runs in routes.items():
        slug = _slug(route)
        url = f"{origin}{route}"
        for run_index, metrics in enumerate(runs, start=1):
            lhr: dict[str, Any] = {
                "lighthouseVersion": lighthouse_version,
                "requestedUrl": url,
                "finalUrl": url,
                "runtimeError": dict(runtime_error)
                if runtime_error is not None
                else None,
                "audits": {
                    "largest-contentful-paint": {"numericValue": metrics["lcp"]},
                    "total-blocking-time": {"numericValue": metrics["tbt"]},
                    "cumulative-layout-shift": {"numericValue": metrics["cls"]},
                },
                "categories": {
                    "performance": {"score": metrics["performance"]},
                    "accessibility": {"score": metrics["accessibility"]},
                    "best-practices": {"score": metrics["best-practices"]},
                    "seo": {"score": metrics["seo"]},
                },
            }
            if chrome_version is not None:
                lhr["environment"] = {
                    "hostUserAgent": (
                        f"Mozilla/5.0 X11 HeadlessChrome/{chrome_version} Safari/537.36"
                    )
                }
            _write_json(obs_dir / f"lhr-{slug}-{run_index}.json", lhr)


def _uniform_routes(
    metrics: Mapping[str, float | None], *, route: str = "/", repeats: int = 3
) -> dict[str, list[dict[str, float | None]]]:
    return {route: [dict(metrics) for _ in range(repeats)]}


def _write_side(
    side_dir: Path,
    *,
    commit: str,
    observations: Sequence[Mapping[str, Sequence[Mapping[str, float | None]]]],
    host: Mapping[str, Any] | None = DEFAULT_HOST,
    node_version: str | None = DEFAULT_NODE_VERSION,
    chrome_version: str | None = DEFAULT_CHROME_VERSION,
    lighthouse_version: str = "13.1.0",
    preview_mode: str = "ssr",
    url_origin: str = DEFAULT_URL_ORIGIN,
    tracked_files_clean: bool | None = True,
    github_event_matches_checkout: bool | None = True,
    write_evidence: bool = True,
    sequences: Sequence[int] | None = None,
    commits: Sequence[str] | None = None,
    dir_name: str | None = None,
) -> Path:
    side_dir.mkdir(parents=True, exist_ok=True)
    for index, routes in enumerate(observations):
        sequence = sequences[index] if sequences is not None else index + 1
        obs_commit = commits[index] if commits is not None else commit
        folder = dir_name if dir_name is not None else f"obs-{sequence:02d}"
        _write_observation(
            side_dir / folder,
            commit=obs_commit,
            routes=routes,
            host=host,
            node_version=node_version,
            chrome_version=chrome_version,
            lighthouse_version=lighthouse_version,
            preview_mode=preview_mode,
            url_origin=url_origin,
            tracked_files_clean=tracked_files_clean,
            github_event_matches_checkout=github_event_matches_checkout,
            write_evidence=write_evidence,
        )
    return side_dir


def _metric_entry(
    result: Mapping[str, Any], metric: str, route: str = "/"
) -> Mapping[str, Any]:
    matches = [
        entry
        for entry in result["metrics"]
        if entry["metric"] == metric and entry["route"] == route
    ]
    assert len(matches) == 1
    return matches[0]


def _default_observations(
    count: int = 5,
    *,
    lcp: float | None = 1200.0,
    tbt: float | None = 100.0,
    cls: float | None = 0.0,
    performance: float | None = 0.98,
    accessibility: float | None = 1.0,
    best_practices: float | None = 1.0,
    seo: float | None = 1.0,
    route: str = "/",
) -> list[dict[str, list[dict[str, float | None]]]]:
    metrics = _run(
        lcp=lcp,
        tbt=tbt,
        cls=cls,
        performance=performance,
        accessibility=accessibility,
        best_practices=best_practices,
        seo=seo,
    )
    return [_uniform_routes(metrics, route=route) for _ in range(count)]


def test_load_observation_computes_median_of_three_and_normalizes_routes(
    tmp_path: Path,
) -> None:
    obs_dir = tmp_path / "obs-01"
    _write_observation(
        obs_dir,
        commit=BASE_COMMIT,
        routes={
            "/news/": [
                _run(lcp=1100.0, tbt=90.0),
                _run(lcp=1900.0, tbt=140.0),
                _run(lcp=1300.0, tbt=110.0),
            ],
            "/": [
                _run(lcp=1000.0),
                _run(lcp=1050.0),
                _run(lcp=1025.0),
            ],
        },
    )

    observation = browser_compare.load_observation(obs_dir)

    assert observation["sequence"] == 1
    assert observation["commit"] == BASE_COMMIT
    assert set(observation["routes"]) == {"/", "/news"}
    assert observation["routes"]["/news"]["lcp"] == 1300.0
    assert observation["routes"]["/news"]["tbt"] == 110.0
    assert observation["routes"]["/"]["lcp"] == 1025.0

    fallback_dir = tmp_path / "obs-07"
    _write_observation(
        fallback_dir,
        commit=BASE_COMMIT,
        routes=_uniform_routes(_run()),
    )
    fallback_obs = browser_compare.load_observation(fallback_dir)
    assert fallback_obs["sequence"] == 7


def test_load_observation_rejects_wrong_run_count_and_runtime_error(
    tmp_path: Path,
) -> None:
    two_runs_dir = tmp_path / "two-runs" / "obs-01"
    _write_observation(
        two_runs_dir,
        commit=BASE_COMMIT,
        routes=_uniform_routes(_run(), repeats=2),
    )
    with pytest.raises(compare.ComparisonError):
        browser_compare.load_observation(two_runs_dir)

    error_dir = tmp_path / "runtime-error" / "obs-01"
    _write_observation(
        error_dir,
        commit=BASE_COMMIT,
        routes=_uniform_routes(_run()),
        runtime_error={"code": "ERRORED_DOCUMENT_REQUEST", "message": "HTTP 500"},
    )
    with pytest.raises(compare.ComparisonError):
        browser_compare.load_observation(error_dir)

    empty_dir = tmp_path / "empty" / "obs-01"
    empty_dir.mkdir(parents=True)
    with pytest.raises(compare.ComparisonError):
        browser_compare.load_observation(empty_dir)

    version_mismatch_dir = tmp_path / "version-mismatch" / "obs-01"
    _write_observation(
        version_mismatch_dir,
        commit=BASE_COMMIT,
        routes=_uniform_routes(_run()),
    )
    lhr_path = version_mismatch_dir / "lhr-root-3.json"
    payload = json.loads(lhr_path.read_text(encoding="utf-8"))
    payload["lighthouseVersion"] = "13.2.0"
    _write_json(lhr_path, payload)
    with pytest.raises(compare.ComparisonError):
        browser_compare.load_observation(version_mismatch_dir)


def test_five_equal_pairs_pass(tmp_path: Path) -> None:
    assert browser_compare.BROWSER_COMPARISON_FORMAT == "browser-lane-comparison"
    assert browser_compare.BROWSER_COMPARISON_SCHEMA_VERSION == 1
    assert browser_compare.DEFAULT_MIN_PAIRS == 5
    assert browser_compare.DEFAULT_RUNS_PER_OBSERVATION == 3
    assert browser_compare.DEFAULT_NOISE_CV_LIMIT == {
        "latency": 0.20,
        "cls": 0.20,
        "score": 0.05,
    }

    base_obs = [
        _uniform_routes(_run(lcp=1200.0, tbt=100.0, cls=0.0, performance=0.98)),
        _uniform_routes(_run(lcp=1210.0, tbt=102.0, cls=0.0, performance=0.99)),
        _uniform_routes(_run(lcp=1190.0, tbt=98.0, cls=0.0, performance=0.98)),
        _uniform_routes(_run(lcp=1205.0, tbt=101.0, cls=0.0, performance=0.97)),
        _uniform_routes(_run(lcp=1195.0, tbt=99.0, cls=0.0, performance=0.98)),
    ]
    cand_obs = [
        _uniform_routes(_run(lcp=1205.0, tbt=101.0, cls=0.0, performance=0.98)),
        _uniform_routes(_run(lcp=1200.0, tbt=100.0, cls=0.0, performance=0.98)),
        _uniform_routes(_run(lcp=1200.0, tbt=99.0, cls=0.0, performance=0.99)),
        _uniform_routes(_run(lcp=1195.0, tbt=102.0, cls=0.0, performance=0.98)),
        _uniform_routes(_run(lcp=1205.0, tbt=98.0, cls=0.0, performance=0.97)),
    ]
    base_dir = _write_side(tmp_path / "base", commit=BASE_COMMIT, observations=base_obs)
    cand_dir = _write_side(
        tmp_path / "candidate", commit=CANDIDATE_COMMIT, observations=cand_obs
    )

    result = browser_compare.compare_observations(
        browser_compare.load_side(base_dir),
        browser_compare.load_side(cand_dir),
    )

    assert set(result) == EXPECTED_RESULT_KEYS
    assert result["schema_version"] == browser_compare.BROWSER_COMPARISON_SCHEMA_VERSION
    assert result["format"] == browser_compare.BROWSER_COMPARISON_FORMAT
    assert result["base_commit"] == BASE_COMMIT
    assert result["candidate_commit"] == CANDIDATE_COMMIT
    assert result["pairs"] == 5
    assert result["min_pairs"] == 5
    assert result["indicative"] is False
    assert result["noise_cv_limit"] == browser_compare.DEFAULT_NOISE_CV_LIMIT
    assert result["decision"] == "pass"
    assert result["reasons"] == []
    for entry in result["metrics"]:
        assert set(entry) == EXPECTED_METRIC_KEYS
        assert entry["decision"] == "pass"


def test_lcp_and_tbt_slowdowns_regress(tmp_path: Path) -> None:
    base_dir = _write_side(
        tmp_path / "base",
        commit=BASE_COMMIT,
        observations=_default_observations(lcp=1200.0, tbt=100.0),
    )
    cand_dir = _write_side(
        tmp_path / "candidate",
        commit=CANDIDATE_COMMIT,
        observations=_default_observations(lcp=1800.0, tbt=160.0),
    )

    result = browser_compare.compare_observations(
        browser_compare.load_side(base_dir),
        browser_compare.load_side(cand_dir),
    )

    lcp_entry = _metric_entry(result, "lcp")
    tbt_entry = _metric_entry(result, "tbt")
    assert result["decision"] == "regression"
    assert result["reasons"] == []
    assert lcp_entry["decision"] == "regression"
    assert lcp_entry["median_ratio"] > 1.1
    assert lcp_entry["one_sided_95_lower_bound"] > 1.1
    assert tbt_entry["decision"] == "regression"
    assert tbt_entry["median_ratio"] > 1.1
    assert tbt_entry["one_sided_95_lower_bound"] > 1.1


def test_category_score_drop_regresses(tmp_path: Path) -> None:
    base_dir = _write_side(
        tmp_path / "base",
        commit=BASE_COMMIT,
        observations=_default_observations(performance=0.98),
    )
    cand_dir = _write_side(
        tmp_path / "candidate",
        commit=CANDIDATE_COMMIT,
        observations=_default_observations(performance=0.80),
    )

    result = browser_compare.compare_observations(
        browser_compare.load_side(base_dir),
        browser_compare.load_side(cand_dir),
    )

    perf_entry = _metric_entry(result, "performance")
    assert result["decision"] == "regression"
    assert perf_entry["decision"] == "regression"
    assert perf_entry["mode"] == "paired_ratio"
    assert _metric_entry(result, "lcp")["decision"] == "pass"


def test_cls_zero_baseline_and_nonzero_fallback(tmp_path: Path) -> None:
    stable_base = _write_side(
        tmp_path / "stable-base",
        commit=BASE_COMMIT,
        observations=_default_observations(cls=0.0),
    )
    stable_cand = _write_side(
        tmp_path / "stable-cand",
        commit=CANDIDATE_COMMIT,
        observations=_default_observations(cls=0.0),
    )
    stable_result = browser_compare.compare_observations(
        browser_compare.load_side(stable_base),
        browser_compare.load_side(stable_cand),
    )
    stable_cls = _metric_entry(stable_result, "cls")
    assert stable_cls["mode"] == "zero_stable"
    assert stable_cls["decision"] == "pass"
    assert stable_result["decision"] == "pass"

    zero_regress_cand_obs = _default_observations(cls=0.0)
    zero_regress_cand_obs[2] = _uniform_routes(_run(cls=0.02))
    zero_regress_cand = _write_side(
        tmp_path / "zero-regress-cand",
        commit=CANDIDATE_COMMIT,
        observations=zero_regress_cand_obs,
    )
    zero_regress_result = browser_compare.compare_observations(
        browser_compare.load_side(stable_base),
        browser_compare.load_side(zero_regress_cand),
    )
    zero_regress_cls = _metric_entry(zero_regress_result, "cls")
    assert zero_regress_cls["mode"] == "zero_stable"
    assert zero_regress_cls["decision"] == "regression"
    assert zero_regress_result["decision"] == "regression"

    nonzero_base = _write_side(
        tmp_path / "nonzero-base",
        commit=BASE_COMMIT,
        observations=_default_observations(cls=0.02),
    )
    nonzero_cand = _write_side(
        tmp_path / "nonzero-cand",
        commit=CANDIDATE_COMMIT,
        observations=_default_observations(cls=0.05),
    )
    nonzero_result = browser_compare.compare_observations(
        browser_compare.load_side(nonzero_base),
        browser_compare.load_side(nonzero_cand),
    )
    nonzero_cls = _metric_entry(nonzero_result, "cls")
    assert nonzero_cls["mode"] == "paired_ratio"
    assert nonzero_cls["decision"] == "regression"
    assert nonzero_result["decision"] == "regression"


def test_tbt_zero_baseline_is_valid_pass_and_detects_regression(
    tmp_path: Path,
) -> None:
    zero_base = _write_side(
        tmp_path / "zero-base",
        commit=BASE_COMMIT,
        observations=_default_observations(tbt=0.0),
    )
    zero_cand = _write_side(
        tmp_path / "zero-cand",
        commit=CANDIDATE_COMMIT,
        observations=_default_observations(tbt=0.0),
    )
    pass_result = browser_compare.compare_observations(
        browser_compare.load_side(zero_base),
        browser_compare.load_side(zero_cand),
    )
    pass_tbt = _metric_entry(pass_result, "tbt")
    assert pass_result["decision"] == "pass"
    assert pass_result["reasons"] == []
    assert pass_tbt["mode"] == "zero_stable"
    assert pass_tbt["decision"] == "pass"

    reg_cand = _write_side(
        tmp_path / "reg-cand",
        commit=CANDIDATE_COMMIT,
        observations=_default_observations(tbt=50.0),
    )
    reg_result = browser_compare.compare_observations(
        browser_compare.load_side(zero_base),
        browser_compare.load_side(reg_cand),
    )
    reg_tbt = _metric_entry(reg_result, "tbt")
    assert reg_result["decision"] == "regression"
    assert reg_tbt["mode"] == "zero_stable"
    assert reg_tbt["decision"] == "regression"

    improved_base = _write_side(
        tmp_path / "improved-base",
        commit=BASE_COMMIT,
        observations=_default_observations(tbt=100.0),
    )
    improved_result = browser_compare.compare_observations(
        browser_compare.load_side(improved_base),
        browser_compare.load_side(zero_cand),
    )
    improved_tbt = _metric_entry(improved_result, "tbt")
    assert improved_tbt["decision"] == "pass"
    assert improved_result["decision"] == "pass"


@pytest.mark.parametrize(
    ("base", "candidate", "decision"),
    [
        (0.0, 1.0, "pass"),
        (0.0, 49.0, "pass"),
        (1.0, 40.0, "pass"),
        (0.0, 50.0, "regression"),
        (100.0, 160.0, "regression"),
        (151.0, 200.0, "pass"),
        (152.0, 201.0, "regression"),
        (180.0, 229.0, "regression"),
    ],
)
def test_blocking_time_below_the_noise_floor_is_not_a_regression(
    tmp_path: Path, base: float, candidate: float, decision: str
) -> None:
    sides = [
        browser_compare.load_side(
            _write_side(
                tmp_path / name,
                commit=commit,
                observations=_default_observations(tbt=value),
            )
        )
        for name, commit, value in (
            ("base", BASE_COMMIT, base),
            ("cand", CANDIDATE_COMMIT, candidate),
        )
    ]
    result = browser_compare.compare_observations(*sides)
    assert _metric_entry(result, "tbt")["decision"] == decision


def test_one_noisy_millisecond_in_one_run_passes() -> None:
    settings = profiles.load_profiles()["comparison"]
    values = ([0.0] * 5, [0.0, 0.0, 0.0, 0.0, 1.0])
    without = compare.decide_paired_metric(
        "tbt", None, "latency", *values, settings, zero_baseline=True
    )
    floored = compare.decide_paired_metric(
        "tbt", None, "latency", *values, settings, zero_baseline=True, noise_floor=50.0
    )
    assert without["decision"] == "regression"
    assert (floored["decision"], floored["mode"]) == ("pass", "within_noise_floor")


def test_noisy_metric_and_null_performance_score_are_inconclusive(
    tmp_path: Path,
) -> None:
    noisy_lcp_values = [700.0, 1500.0, 900.0, 1400.0, 800.0]
    noisy_obs = [_uniform_routes(_run(lcp=value)) for value in noisy_lcp_values]
    noisy_base = _write_side(
        tmp_path / "noisy-base", commit=BASE_COMMIT, observations=noisy_obs
    )
    noisy_cand = _write_side(
        tmp_path / "noisy-cand", commit=CANDIDATE_COMMIT, observations=noisy_obs
    )
    noisy_result = browser_compare.compare_observations(
        browser_compare.load_side(noisy_base),
        browser_compare.load_side(noisy_cand),
    )
    noisy_lcp = _metric_entry(noisy_result, "lcp")
    assert noisy_lcp["decision"] == "inconclusive"
    assert noisy_result["decision"] == "inconclusive"

    null_base = _write_side(
        tmp_path / "null-base",
        commit=BASE_COMMIT,
        observations=_default_observations(performance=0.98),
    )
    null_cand_obs = _default_observations(performance=0.98)
    null_cand_obs[2] = {
        "/": [_run(performance=0.98), _run(performance=None), _run(performance=0.98)]
    }
    null_cand = _write_side(
        tmp_path / "null-cand",
        commit=CANDIDATE_COMMIT,
        observations=null_cand_obs,
    )
    null_result = browser_compare.compare_observations(
        browser_compare.load_side(null_base),
        browser_compare.load_side(null_cand),
    )
    null_perf = _metric_entry(null_result, "performance")
    assert null_perf["mode"] == "missing_values"
    assert null_perf["decision"] == "inconclusive"
    assert null_result["decision"] == "inconclusive"


def test_min_pairs_and_indicative_flag(tmp_path: Path) -> None:
    base_dir = _write_side(
        tmp_path / "base",
        commit=BASE_COMMIT,
        observations=_default_observations(count=3),
    )
    cand_dir = _write_side(
        tmp_path / "candidate",
        commit=CANDIDATE_COMMIT,
        observations=_default_observations(count=3),
    )
    base = browser_compare.load_side(base_dir)
    candidate = browser_compare.load_side(cand_dir)

    with pytest.raises(compare.ComparisonError, match="fewer than the 5"):
        browser_compare.compare_observations(base, candidate)

    result = browser_compare.compare_observations(base, candidate, min_pairs=3)
    assert result["decision"] == "pass"
    assert result["pairs"] == 3
    assert result["min_pairs"] == 3
    assert result["indicative"] is True


def test_environment_commit_route_and_sequence_mismatches_refused(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    default_obs = _default_observations()

    def _check_invalid(
        name: str,
        *,
        base_kwargs: Mapping[str, Any] | None = None,
        cand_kwargs: Mapping[str, Any] | None = None,
        check_cli: bool = False,
    ) -> tuple[Path, Path]:
        case_dir = tmp_path / name
        resolved_base: dict[str, Any] = {
            "commit": BASE_COMMIT,
            "observations": default_obs,
        }
        if base_kwargs:
            resolved_base.update(base_kwargs)
        resolved_cand: dict[str, Any] = {
            "commit": CANDIDATE_COMMIT,
            "observations": default_obs,
        }
        if cand_kwargs:
            resolved_cand.update(cand_kwargs)
        base_dir = _write_side(case_dir / "base", **resolved_base)
        cand_dir = _write_side(case_dir / "candidate", **resolved_cand)
        with pytest.raises(compare.ComparisonError):
            browser_compare.compare_observations(
                browser_compare.load_side(base_dir),
                browser_compare.load_side(cand_dir),
            )
        if check_cli:
            out_file = case_dir / "result.json"
            assert (
                cli.main(
                    [
                        "compare-browser",
                        "--base",
                        str(base_dir),
                        "--candidate",
                        str(cand_dir),
                        "--out",
                        str(out_file),
                    ]
                )
                == cli.EXIT_INVALID
            )
        return base_dir, cand_dir

    two_route_obs = [
        {
            "/": [_run(), _run(), _run()],
            "/news": [_run(), _run(), _run()],
        }
        for _ in range(5)
    ]
    _check_invalid("routes", base_kwargs={"observations": two_route_obs})
    _check_invalid("same-commit", cand_kwargs={"commit": BASE_COMMIT})
    _check_invalid("short-commit", base_kwargs={"commit": SHORT_COMMIT})
    _check_invalid(
        "mixed-commits",
        base_kwargs={
            "commits": [BASE_COMMIT, BASE_COMMIT, BASE_COMMIT, BASE_COMMIT, ALT_COMMIT]
        },
    )
    _check_invalid("sequences", cand_kwargs={"sequences": [1, 2, 3, 4, 6]})
    _check_invalid(
        "github-event-mismatch",
        base_kwargs={"github_event_matches_checkout": False},
        check_cli=True,
    )
    _check_invalid(
        "missing-evidence",
        base_kwargs={"write_evidence": False},
        cand_kwargs={"write_evidence": False},
        check_cli=True,
    )

    corrupt_dir = tmp_path / "undecodable-lhr"
    corrupt_base = _write_side(
        corrupt_dir / "base",
        commit=BASE_COMMIT,
        observations=default_obs,
    )
    corrupt_cand = _write_side(
        corrupt_dir / "candidate",
        commit=CANDIDATE_COMMIT,
        observations=default_obs,
    )
    (corrupt_base / "obs-01" / "lhr-root-1.json").write_bytes(b"\xff\xfe\x80")
    with pytest.raises(compare.ComparisonError):
        browser_compare.load_side(corrupt_base)
    capsys.readouterr()
    corrupt_out = corrupt_dir / "result.json"
    exit_code = cli.main(
        [
            "compare-browser",
            "--base",
            str(corrupt_base),
            "--candidate",
            str(corrupt_cand),
            "--out",
            str(corrupt_out),
        ]
    )
    stderr = capsys.readouterr().err
    error_lines = [line for line in stderr.splitlines() if line.startswith("error:")]
    assert exit_code == cli.EXIT_INVALID
    assert len(error_lines) == 1
    assert "Traceback" not in stderr


def test_unverified_or_mismatched_browser_runtime_is_inconclusive_exit_3(
    tmp_path: Path,
) -> None:
    default_obs = _default_observations()
    empty_metrics_obs = _default_observations(
        lcp=None,
        tbt=None,
        cls=None,
        performance=None,
        accessibility=None,
        best_practices=None,
        seo=None,
    )

    cases: list[tuple[str, dict[str, Any], dict[str, Any]]] = [
        ("missing-host", {"host": None}, {"host": None}),
        ("different-host", {}, {"host": ALT_HOST}),
        ("different-url-origin", {}, {"url_origin": "http://localhost:4175"}),
        ("different-node-version", {}, {"node_version": "v22.0.0"}),
        ("missing-node-version", {"node_version": None}, {"node_version": None}),
        ("different-chrome-version", {}, {"chrome_version": "134.0.0.0"}),
        (
            "missing-chrome-version",
            {"chrome_version": None},
            {"chrome_version": None},
        ),
        ("dirty-tree-false", {}, {"tracked_files_clean": False}),
        (
            "dirty-tree-missing",
            {"tracked_files_clean": None},
            {"tracked_files_clean": None},
        ),
        (
            "empty-metrics",
            {"observations": empty_metrics_obs},
            {"observations": empty_metrics_obs},
        ),
    ]

    for name, base_overrides, cand_overrides in cases:
        case_dir = tmp_path / name
        base_kwargs: dict[str, Any] = {
            "commit": BASE_COMMIT,
            "observations": default_obs,
            **base_overrides,
        }
        cand_kwargs: dict[str, Any] = {
            "commit": CANDIDATE_COMMIT,
            "observations": default_obs,
            **cand_overrides,
        }
        base_dir = _write_side(case_dir / "base", **base_kwargs)
        cand_dir = _write_side(case_dir / "candidate", **cand_kwargs)

        result = browser_compare.compare_observations(
            browser_compare.load_side(base_dir),
            browser_compare.load_side(cand_dir),
        )
        assert result["decision"] == "inconclusive", name
        assert result["reasons"], name

        out_file = case_dir / "result.json"
        exit_code = cli.main(
            [
                "compare-browser",
                "--base",
                str(base_dir),
                "--candidate",
                str(cand_dir),
                "--out",
                str(out_file),
            ]
        )
        assert exit_code == cli.EXIT_INCOMPLETE, name
        written = json.loads(out_file.read_text(encoding="utf-8"))
        assert written["decision"] == "inconclusive", name
        assert written["reasons"], name


def test_cli_compare_browser_exit_codes_0_1_2_3(tmp_path: Path) -> None:
    pass_base = _write_side(
        tmp_path / "pass" / "base",
        commit=BASE_COMMIT,
        observations=_default_observations(),
    )
    pass_cand = _write_side(
        tmp_path / "pass" / "candidate",
        commit=CANDIDATE_COMMIT,
        observations=_default_observations(),
    )
    pass_out = tmp_path / "pass" / "result.json"
    assert (
        cli.main(
            [
                "compare-browser",
                "--base",
                str(pass_base),
                "--candidate",
                str(pass_cand),
                "--out",
                str(pass_out),
            ]
        )
        == cli.EXIT_OK
    )
    assert json.loads(pass_out.read_text(encoding="utf-8"))["decision"] == "pass"

    reg_base = _write_side(
        tmp_path / "regression" / "base",
        commit=BASE_COMMIT,
        observations=_default_observations(lcp=1200.0),
    )
    reg_cand = _write_side(
        tmp_path / "regression" / "candidate",
        commit=CANDIDATE_COMMIT,
        observations=_default_observations(lcp=1800.0),
    )
    reg_out = tmp_path / "regression" / "result.json"
    assert (
        cli.main(
            [
                "compare-browser",
                "--base",
                str(reg_base),
                "--candidate",
                str(reg_cand),
                "--out",
                str(reg_out),
            ]
        )
        == cli.EXIT_FAIL
    )
    assert json.loads(reg_out.read_text(encoding="utf-8"))["decision"] == "regression"

    invalid_base = tmp_path / "invalid" / "base"
    invalid_base.mkdir(parents=True)
    invalid_cand = tmp_path / "invalid" / "candidate"
    invalid_cand.mkdir(parents=True)
    invalid_out = tmp_path / "invalid" / "result.json"
    assert (
        cli.main(
            [
                "compare-browser",
                "--base",
                str(invalid_base),
                "--candidate",
                str(invalid_cand),
                "--out",
                str(invalid_out),
            ]
        )
        == cli.EXIT_INVALID
    )

    noisy_obs = [
        _uniform_routes(_run(lcp=value))
        for value in (700.0, 1500.0, 900.0, 1400.0, 800.0)
    ]
    inc_base = _write_side(
        tmp_path / "inconclusive" / "base",
        commit=BASE_COMMIT,
        observations=noisy_obs,
    )
    inc_cand = _write_side(
        tmp_path / "inconclusive" / "candidate",
        commit=CANDIDATE_COMMIT,
        observations=noisy_obs,
    )
    inc_out = tmp_path / "inconclusive" / "result.json"
    assert (
        cli.main(
            [
                "compare-browser",
                "--base",
                str(inc_base),
                "--candidate",
                str(inc_cand),
                "--out",
                str(inc_out),
            ]
        )
        == cli.EXIT_INCOMPLETE
    )
    assert json.loads(inc_out.read_text(encoding="utf-8"))["decision"] == "inconclusive"


@pytest.mark.parametrize("min_pairs", [2, 1, 0, -1])
def test_min_pairs_below_the_documented_minimum_is_refused(
    tmp_path: Path, min_pairs: int
) -> None:
    sides = []
    for name, commit in (("base", BASE_COMMIT), ("cand", CANDIDATE_COMMIT)):
        side = _write_side(
            tmp_path / name, commit=commit, observations=_default_observations()
        )
        sides.append(browser_compare.load_side(side))
    base, candidate = sides
    with pytest.raises(compare.ComparisonError, match="at least 3"):
        browser_compare.compare_observations(base, candidate, min_pairs=min_pairs)


def test_fewer_runs_per_observation_than_documented_is_refused(tmp_path: Path) -> None:
    obs = tmp_path / "obs-01"
    _write_observation(
        obs, commit=BASE_COMMIT, routes=_uniform_routes(_run(), repeats=1)
    )
    with pytest.raises(compare.ComparisonError, match="at least 3"):
        browser_compare.load_observation(obs, expected_runs=1)


def test_observation_json_is_not_read(tmp_path: Path) -> None:
    obs = tmp_path / "obs-01"
    _write_observation(obs, commit=BASE_COMMIT, routes=_uniform_routes(_run()))
    (obs / "observation.json").write_text("not json", encoding="utf-8")
    assert browser_compare.load_observation(obs)["commit"] == BASE_COMMIT
    stray = tmp_path / "side" / "obs-02"
    stray.mkdir(parents=True)
    (stray / "observation.json").write_text("{}", encoding="utf-8")
    with pytest.raises(compare.ComparisonError, match="no observation directories"):
        browser_compare.load_side(stray.parent)


def test_a_random_port_of_the_static_server_does_not_block_a_comparison(
    tmp_path: Path,
) -> None:
    # A static LHCI collect serves every observation on another port.
    sides = []
    for name, commit, port in (
        ("base", BASE_COMMIT, 41001),
        ("cand", CANDIDATE_COMMIT, 52002),
    ):
        side = _write_side(
            tmp_path / name,
            commit=commit,
            observations=_default_observations(),
            url_origin=f"http://localhost:{port}",
        )
        sides.append(browser_compare.load_side(side))
    result = browser_compare.compare_observations(*sides)
    assert (result["decision"], result["reasons"]) == ("pass", [])
