"""Command line for the load tooling: ``python -m scripts.loadtest <command>``.

Commands: list, plan, stack, targets, seed, probe, report, compare, summarize, preflight, compare-browser. Exit codes: 0 pass,
1 fail or regression, 2 invalid input or evidence, 3 incomplete or inconclusive.
Process control (k6, the hub restart, teardown) stays in ``run_scenario.sh``.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import platform
import re
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from scripts.loadtest import (
    browser_compare,
    compare,
    preflight,
    probe,
    profiles,
    report,
    seed,
    summarize,
    targets,
)

EXIT_OK = 0
EXIT_FAIL = 1
EXIT_INVALID = 2
EXIT_INCOMPLETE = 3
# The stack settings a run may record: the ones profiles.json and the protocol
# tell the operator to pass. A list instead of a guess at secret-looking names
# (a token lifetime is not a secret); every value is a whole number.
STACK_KEYS = frozenset(
    {
        "ACCESS_TOKEN_EXPIRE_MINUTES",
        "WS_LOAD_SEND_BUFFER_SIZE",
        "WS_LOAD_UPGRADE_RATE_PER_MINUTE",
        "WS_REVOCATION_REPLAY_WINDOW_SECONDS",
    }
)
_STACK_VALUE_RE = re.compile(r"^[0-9]{1,9}$")
_SHA_RE = re.compile(r"^[0-9a-f]{40}$")


def _emit(payload: Any) -> None:
    sys.stdout.write(json.dumps(payload, indent=2, sort_keys=True) + "\n")


def _read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise profiles.ProfileError(f"cannot read {path.name}: {exc}") from exc


def parse_stack(items: Sequence[str]) -> dict[str, str]:
    """``KEY=VALUE`` settings of the stack under test; only ``STACK_KEYS`` are known."""
    stack: dict[str, str] = {}
    for item in items:
        key, separator, value = item.partition("=")
        if not separator or key not in STACK_KEYS:
            allowed = ", ".join(sorted(STACK_KEYS))
            raise profiles.ProfileError(
                f"--stack takes KEY=VALUE with one of {allowed}; got {key[:64]!r}"
            )
        if key in stack:
            raise profiles.ProfileError(f"--stack {key} is given more than once")
        if not _STACK_VALUE_RE.fullmatch(value):
            raise profiles.ProfileError(f"--stack {key} needs a whole number")
        stack[key] = value
    return stack


def host_facts() -> dict[str, Any]:
    return {
        "platform": platform.platform(),
        "machine": platform.machine(),
        "cpu_count": os.cpu_count(),
        "python": platform.python_version(),
    }


def _cmd_list(_: argparse.Namespace) -> int:
    data = profiles.load_profiles()
    rows = []
    for scenario in profiles.scenario_ids(data):
        for profile in profiles.profile_ids(data, scenario):
            resolved = profiles.resolve(data, scenario, profile, "list")
            rows.append(
                {
                    "scenario": scenario,
                    "profile": profile,
                    "connections": resolved["topology"]["connections"],
                    "messages_per_second": resolved["traffic"]["messages_per_second"],
                    "run_seconds": profiles.total_duration_s(resolved),
                    "source_ips": resolved["source_ips"],
                }
            )
    _emit(rows)
    return EXIT_OK


def _cmd_plan(args: argparse.Namespace) -> int:
    resolved = profiles.resolve(
        profiles.load_profiles(), args.scenario, args.profile, args.run_id
    )
    if args.out:
        report.write_json_atomic(args.out, resolved)
    if args.shell:
        timeline = resolved["timeline_ms"]
        values = {
            "PLAN_VUS": resolved["topology"]["connections"],
            "PLAN_ROOMS": resolved["topology"]["rooms"],
            "PLAN_MEMBERS_PER_ROOM": resolved["topology"]["members_per_room"],
            "PLAN_SOURCE_IPS": resolved["source_ips"],
            "PLAN_RUN_MS": timeline["end_ms"],
            "PLAN_RESTART_AT_MS": timeline.get("restart_at_ms", 0),
            "PLAN_PRE_PROBE_S": resolved["probe"]["pre_start_s"],
            "PLAN_POST_PROBE_S": resolved["probe"]["post_stop_s"],
            "PLAN_PROBE_MAX_S": profiles.total_duration_s(resolved)
            + resolved["k6_graceful_stop_s"]
            + 120,
            "PLAN_K6_MAX_S": math.ceil(timeline["end_ms"] / 1000)
            + resolved["k6_graceful_stop_s"]
            + 120,
        }
        for key, value in values.items():
            sys.stdout.write(f"{key}={int(value)}\n")
    elif not args.out:
        _emit(resolved)
    return EXIT_OK


def _cmd_stack(args: argparse.Namespace) -> int:
    _emit(parse_stack(args.stack))
    return EXIT_OK


def _cmd_targets(args: argparse.Namespace) -> int:
    for name, url in (
        ("API_BASE_URL", args.api_base_url),
        ("WS_URL", args.ws_url),
        ("WS_LOAD_METRICS_URL", args.metrics_url),
    ):
        targets.require_local_url(url, targets.TARGET_SCHEMES[name], name)
    return EXIT_OK


def _cmd_seed(args: argparse.Namespace) -> int:
    resolved = _read_json(args.plan)
    topology = resolved["topology"]
    seeder = seed.Seeder(seed.HttpTransport(args.api_base_url), resolved["run_id"])
    fixture = seeder.seed(topology["rooms"], topology["members_per_room"])
    seed.write_fixture(args.out, fixture)
    _emit(seed.fixture_counts(fixture))
    return EXIT_OK


def _cmd_probe(args: argparse.Namespace) -> int:
    written = probe.run_sampler(
        probe.make_fetcher(args.url),
        interval_s=args.interval,
        out_path=args.out,
        stop_file=args.stop_file,
        max_seconds=args.max_seconds,
    )
    _emit({"samples": written})
    return EXIT_OK


def _cmd_report(args: argparse.Namespace) -> int:
    resolved = _read_json(args.plan)
    summary = report.load_summary(args.summary)
    run = _read_json(args.run)
    timeline = resolved["timeline_ms"]
    started = float(run["scenario_started_at"])
    probe_metrics: dict[str, float | None] = {}
    outage = None
    if resolved["kind"] == "restart" and run.get("hub_restart_started_at"):
        outage = (
            float(run["hub_restart_started_at"]),
            float(run["hub_restarted_at"]),
        )
    if args.probe and args.probe.exists():
        probe_metrics = probe.summarize(
            probe.load_samples(args.probe),
            run_started_at=started,
            run_ended_at=float(run["k6_ended_at"]),
            steady_start_at=started + timeline["warmup_end_ms"] / 1000,
            steady_end_at=started + timeline["send_end_ms"] / 1000,
            expected_connections=resolved["topology"]["connections"],
            planned_outage=outage,
        )
    commit = args.commit
    if not _SHA_RE.fullmatch(commit):
        raise profiles.ProfileError("--commit must be a full lower-case 40-hex SHA")
    meta = {
        "commit": commit,
        "tree_clean": args.tree_clean == "true",
        "sequence": args.sequence,
        "k6_version": args.k6_version,
        "k6_exit_code": run.get("k6_exit_code"),
        "stack": parse_stack(args.stack),
        "host": host_facts(),
        "started_at": started,
        "ended_at": float(run["k6_ended_at"]),
    }
    built = report.build_report(resolved, summary, probe_metrics, meta)
    report.write_json_atomic(args.out_dir / "report.json", built)
    (args.out_dir / "report.md").write_text(
        report.render_markdown(built), encoding="utf-8", newline="\n"
    )
    sys.stdout.write(f"verdict={built['verdict']}\n")
    return {"pass": EXIT_OK, "fail": EXIT_FAIL}.get(built["verdict"], EXIT_INCOMPLETE)


def _load_reports(directory: Path) -> list[dict[str, Any]]:
    if not directory.exists() or not directory.is_dir():
        raise compare.ComparisonError(f"report directory not found: {directory}")
    paths = sorted(directory.glob("**/report.json"))
    if not paths:
        raise compare.ComparisonError(f"no report.json under {directory.name}")
    return [_read_json(path) for path in paths]


def _cmd_compare(args: argparse.Namespace) -> int:
    settings = profiles.load_profiles()["comparison"]
    result = compare.compare_reports(
        _load_reports(args.base),
        _load_reports(args.candidate),
        settings,
        min_pairs=args.min_pairs,
    )
    report.write_json_atomic(args.out, result)
    sys.stdout.write(f"decision={result['decision']} pairs={result['pairs']}\n")
    return {"pass": EXIT_OK, "regression": EXIT_FAIL}.get(
        result["decision"], EXIT_INCOMPLETE
    )


def _discover_reports(paths: Sequence[Path]) -> list[dict[str, Any]]:
    discovered: set[Path] = set()
    for path in paths:
        if not path.exists():
            raise summarize.SummarizeError(f"path not found: {path}")
        if path.is_file():
            if path.name != "report.json":
                raise summarize.SummarizeError(
                    f"expected report.json or directory, got: {path}"
                )
            discovered.add(path.resolve())
        elif path.is_dir():
            direct = path / "report.json"
            if direct.is_file():
                discovered.add(direct.resolve())
            else:
                matches = [
                    candidate
                    for candidate in sorted(path.glob("**/report.json"))
                    if candidate.is_file()
                ]
                if not matches:
                    raise summarize.SummarizeError(f"no report.json found under {path}")
                for candidate in matches:
                    discovered.add(candidate.resolve())
        else:
            raise summarize.SummarizeError(f"unsupported path: {path}")
    if not discovered:
        raise summarize.SummarizeError("no report.json found in the given path(s)")
    return [_read_json(candidate) for candidate in sorted(discovered)]


def _cmd_summarize(args: argparse.Namespace) -> int:
    result = summarize.summarize_reports(_discover_reports(args.run_dirs))
    if result.get("status") != "ok":
        sys.stderr.write(
            f"error: insufficient passing complete runs "
            f"({result['runs']} of {result['min_runs']} required, "
            f"{len(result['excluded_runs'])} excluded); no proposal emitted\n"
        )
        return EXIT_INCOMPLETE
    if args.markdown:
        args.markdown.parent.mkdir(parents=True, exist_ok=True)
        args.markdown.write_text(
            summarize.render_markdown(result), encoding="utf-8", newline="\n"
        )
    if args.out:
        report.write_json_atomic(args.out, result)
        sys.stdout.write(
            f"summary written: runs={result['runs']} scenario={result['scenario']} "
            f"profile={result['profile']} ({result['notice']})\n"
        )
    else:
        _emit(result)
    return EXIT_OK


def _cmd_preflight(args: argparse.Namespace) -> int:
    result = preflight.run_preflight(
        scenario=args.scenario,
        profile=args.profile,
        project=args.project,
        source_ips=args.source_ips,
        stack=parse_stack(args.stack),
        api_port=args.api_port,
        metrics_port=args.metrics_port,
    )
    if args.prepare_dir is not None and result["ok"]:
        result["prepared"] = preflight.prepare_lab_files(
            args.prepare_dir,
            project=args.project,
            scenario=args.scenario,
            profile=args.profile,
        )
    if args.out is not None:
        report.write_json_atomic(args.out, result)
        sys.stdout.write(
            f"preflight ok={result['ok']} project={result['project']} "
            f"scenario={result['scenario']} profile={result['profile']}\n"
        )
    else:
        _emit(result)
    return EXIT_OK if result["ok"] else EXIT_FAIL


def _cmd_compare_browser(args: argparse.Namespace) -> int:
    base_obs = browser_compare.load_side(
        args.base, expected_runs=args.runs_per_observation
    )
    cand_obs = browser_compare.load_side(
        args.candidate, expected_runs=args.runs_per_observation
    )
    min_pairs = (
        args.min_pairs
        if args.min_pairs is not None
        else browser_compare.DEFAULT_MIN_PAIRS
    )
    result = browser_compare.compare_observations(
        base_obs, cand_obs, min_pairs=min_pairs
    )
    report.write_json_atomic(args.out, result)
    sys.stdout.write(f"decision={result['decision']} pairs={result['pairs']}\n")
    return {"pass": EXIT_OK, "regression": EXIT_FAIL}.get(
        result["decision"], EXIT_INCOMPLETE
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m scripts.loadtest", description=__doc__
    )
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser(
        "list", help="show every scenario/profile and its size"
    ).set_defaults(handler=_cmd_list)

    plan = commands.add_parser("plan", help="resolve one scenario/profile")
    plan.add_argument("--scenario", required=True)
    plan.add_argument("--profile", default="smoke")
    plan.add_argument("--run-id", required=True)
    plan.add_argument("--out", type=Path)
    plan.add_argument(
        "--shell", action="store_true", help="print KEY=VALUE integers for the runner"
    )
    plan.set_defaults(handler=_cmd_plan)

    stack_cmd = commands.add_parser(
        "stack", help="check --stack settings before a run starts"
    )
    stack_cmd.add_argument("--stack", action="append", default=[], metavar="KEY=VALUE")
    stack_cmd.set_defaults(handler=_cmd_stack)

    targets_cmd = commands.add_parser(
        "targets", help="refuse targets outside the local stand"
    )
    targets_cmd.add_argument("--api-base-url", required=True)
    targets_cmd.add_argument("--ws-url", required=True)
    targets_cmd.add_argument("--metrics-url", required=True)
    targets_cmd.set_defaults(handler=_cmd_targets)

    seed_cmd = commands.add_parser("seed", help="create the synthetic users and rooms")
    seed_cmd.add_argument("--plan", type=Path, required=True)
    seed_cmd.add_argument("--api-base-url", required=True)
    seed_cmd.add_argument("--out", type=Path, required=True)
    seed_cmd.set_defaults(handler=_cmd_seed)

    probe_cmd = commands.add_parser(
        "probe", help="sample the hub metrics until a stop file appears"
    )
    probe_cmd.add_argument("--url", required=True)
    probe_cmd.add_argument("--interval", type=float, default=5.0)
    probe_cmd.add_argument("--out", type=Path, required=True)
    probe_cmd.add_argument("--stop-file", type=Path, required=True)
    probe_cmd.add_argument("--max-seconds", type=float, required=True)
    probe_cmd.set_defaults(handler=_cmd_probe)

    report_cmd = commands.add_parser("report", help="evaluate one run")
    report_cmd.add_argument("--plan", type=Path, required=True)
    report_cmd.add_argument("--summary", type=Path, required=True)
    report_cmd.add_argument(
        "--run", type=Path, required=True, help="run.json written by the runner"
    )
    report_cmd.add_argument("--probe", type=Path)
    report_cmd.add_argument("--out-dir", type=Path, required=True)
    report_cmd.add_argument("--commit", required=True)
    report_cmd.add_argument("--tree-clean", choices=("true", "false"), default="false")
    report_cmd.add_argument("--sequence", type=int, default=1)
    report_cmd.add_argument("--k6-version", default="unknown")
    report_cmd.add_argument("--stack", action="append", default=[], metavar="KEY=VALUE")
    report_cmd.set_defaults(handler=_cmd_report)

    compare_cmd = commands.add_parser(
        "compare", help="compare repeated runs of two commits"
    )
    compare_cmd.add_argument("--base", type=Path, required=True)
    compare_cmd.add_argument("--candidate", type=Path, required=True)
    compare_cmd.add_argument("--min-pairs", type=int)
    compare_cmd.add_argument("--out", type=Path, required=True)
    compare_cmd.set_defaults(handler=_cmd_compare)

    summarize_cmd = commands.add_parser(
        "summarize", help="summarize repeated runs into a baseline proposal"
    )
    summarize_cmd.add_argument("run_dirs", nargs="+", type=Path)
    summarize_cmd.add_argument("--out", type=Path)
    summarize_cmd.add_argument("--markdown", type=Path)
    summarize_cmd.set_defaults(handler=_cmd_summarize)

    preflight_cmd = commands.add_parser(
        "preflight", help="run non-destructive host and lab checks"
    )
    preflight_cmd.add_argument("--scenario", required=True)
    preflight_cmd.add_argument("--profile", default="smoke")
    preflight_cmd.add_argument("--project", required=True)
    preflight_cmd.add_argument("--source-ips", default=None)
    preflight_cmd.add_argument(
        "--stack", action="append", default=[], metavar="KEY=VALUE"
    )
    preflight_cmd.add_argument("--api-port", type=int, default=18000)
    preflight_cmd.add_argument("--metrics-port", type=int, default=19108)
    preflight_cmd.add_argument("--prepare-dir", type=Path)
    preflight_cmd.add_argument("--out", type=Path)
    preflight_cmd.set_defaults(handler=_cmd_preflight)

    compare_browser_cmd = commands.add_parser(
        "compare-browser",
        help="compare paired Lighthouse observations across two commits",
    )
    compare_browser_cmd.add_argument("--base", type=Path, required=True)
    compare_browser_cmd.add_argument("--candidate", type=Path, required=True)
    compare_browser_cmd.add_argument("--min-pairs", type=int)
    compare_browser_cmd.add_argument(
        "--runs-per-observation",
        type=int,
        default=browser_compare.DEFAULT_RUNS_PER_OBSERVATION,
    )
    compare_browser_cmd.add_argument("--out", type=Path, required=True)
    compare_browser_cmd.set_defaults(handler=_cmd_compare_browser)
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    try:
        args = build_parser().parse_args(argv)
    except SystemExit as exc:
        return exc.code if isinstance(exc.code, int) else EXIT_INVALID
    try:
        return int(args.handler(args))
    except (
        profiles.ProfileError,
        seed.SeedError,
        probe.ProbeError,
        report.ReportError,
        compare.ComparisonError,
        summarize.SummarizeError,
        preflight.PreflightError,
        targets.TargetError,
        OSError,
    ) as exc:
        sys.stderr.write(f"error: {exc}\n")
        return EXIT_INVALID
