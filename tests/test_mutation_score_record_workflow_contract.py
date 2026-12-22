"""The scheduled mutation score recorder is read-only, serialised and fail-closed."""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import sys
from pathlib import Path
from typing import Any

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github" / "workflows"
RECORDER = WORKFLOWS / "mutation-score-record.yml"
NIGHTLY = WORKFLOWS / "nightly-full-gate.yml"
FULL_BACKEND = WORKFLOWS / "reusable-full-backend-mutation.yml"
RECORDER_PATH = ".github/workflows/mutation-score-record.yml"
NIGHTLY_PATH = ".github/workflows/nightly-full-gate.yml"
SCRIPTS = ROOT / "scripts" / "quality"


def _load(path: Path) -> dict[str, Any]:
    document: dict[str, Any] = yaml.safe_load(path.read_text(encoding="utf-8"))
    return document


def _job() -> dict[str, Any]:
    job: dict[str, Any] = _load(RECORDER)["jobs"]["record"]
    return job


def _steps() -> list[dict[str, Any]]:
    steps: list[dict[str, Any]] = _job()["steps"]
    return steps


def _step(name: str) -> dict[str, Any]:
    matches = [step for step in _steps() if step.get("name") == name]
    assert len(matches) == 1, name
    return matches[0]


def _index(name: str) -> int:
    return _steps().index(_step(name))


def _bash() -> str:
    if os.name == "nt":
        git = shutil.which("git")
        if git:
            git_dir = Path(git).resolve().parent
            for candidate in (
                git_dir / "bash.exe",
                git_dir.parent / "bin" / "bash.exe",
            ):
                if candidate.is_file():
                    return str(candidate)
    executable = shutil.which("bash")
    if not executable:
        pytest.fail("Bash is required to execute the recorder step bodies")
    return executable


def test_only_a_schedule_and_a_repository_dispatch_start_the_recorder() -> None:
    workflow = _load(RECORDER)
    triggers = workflow[True] if True in workflow else workflow["on"]

    assert set(triggers) == {"schedule", "repository_dispatch"}
    assert len(triggers["schedule"]) == 1
    assert re.fullmatch(r"\d+ [\d,]+ \* \* \*", triggers["schedule"][0]["cron"])
    assert triggers["repository_dispatch"] == {"types": ["run-mutation-score-record"]}
    text = RECORDER.read_text(encoding="utf-8")
    assert "workflow_run" not in text
    assert "pull_request" not in text
    assert "workflow_dispatch:" not in text


def test_the_recorder_has_read_only_permissions_and_no_secrets() -> None:
    workflow = _load(RECORDER)

    assert workflow["permissions"] == {"contents": "read"}
    assert _job()["permissions"] == {"contents": "read", "actions": "read"}
    text = RECORDER.read_text(encoding="utf-8")
    assert "secrets." not in text
    assert "write" not in text.replace("overwrite", "")
    assert "GITHUB_TOKEN" not in text
    assert (
        _job()["if"]
        == "${{ github.repository == 'egorribun/university_ecosystem' && github.ref == 'refs/heads/main' && vars.MUTATION_SCORE_RECORD_ENABLED == 'true' }}"
    )
    assert _job()["timeout-minutes"] <= 30


def _action_pins(path: Path) -> dict[str, set[str]]:
    pins: dict[str, set[str]] = {}
    for match in re.finditer(
        r"uses:\s+([\w./-]+)@([0-9a-f]{40}) # (v[\w.]+)", path.read_text("utf-8")
    ):
        pins.setdefault(match.group(1), set()).add(f"{match.group(2)} {match.group(3)}")
    return pins


def test_every_action_is_pinned_to_a_sha_the_nightly_already_uses() -> None:
    recorder = _action_pins(RECORDER)
    nightly = _action_pins(NIGHTLY)
    declared = [step["uses"] for step in _steps() if isinstance(step.get("uses"), str)]

    assert declared
    assert all(re.fullmatch(r"[\w./-]+@[0-9a-f]{40}", use) for use in declared)
    assert set(recorder) == {
        "actions/checkout",
        "actions/setup-python",
        "actions/download-artifact",
        "actions/upload-artifact",
    }
    for action, pins in recorder.items():
        assert len(pins) == 1
        assert pins <= nightly[action], action


def test_checkout_keeps_no_credentials_and_runs_the_default_branch() -> None:
    checkout = next(
        step for step in _steps() if step["uses"].startswith("actions/checkout@")
    )

    assert checkout["with"] == {"persist-credentials": False}
    assert "ref" not in checkout["with"]


READ_SOURCES = "Read the registry and sources of that nightly run as data"


def test_the_nightly_commit_is_never_checked_out_by_the_privileged_job() -> None:
    text = RECORDER.read_text(encoding="utf-8")
    checkouts = [
        step
        for step in _steps()
        if str(step.get("uses", "")).startswith("actions/checkout@")
    ]

    # One checkout, of the default branch, before anything else; the commit the
    # nightly tested is untrusted for a job that holds a token and uploads artifacts.
    assert len(checkouts) == 1
    assert _steps()[0] == checkouts[0]
    assert checkouts[0]["with"] == {"persist-credentials": False}
    assert "nightly_head_sha" not in text.split("- name: Choose the finished")[0]
    for step in _steps():
        options = step.get("with", {})
        assert "ref" not in options, step["name"]
        if "path" in options:
            assert step["uses"].split("@")[0] in {
                "actions/download-artifact",
                "actions/upload-artifact",
            }, step["name"]
    assert not re.search(
        r"git\s+(?:checkout|switch|clone|fetch|pull|worktree|submodule|restore|read-tree)",
        text,
    )
    assert "actions/cache" not in text
    assert "cache:" not in text
    assert "sparse-checkout" not in text


def test_the_nightly_sources_are_read_as_data_for_the_registry() -> None:
    step = _step(READ_SOURCES)
    script = step["run"]

    assert step["if"] == "${{ steps.pick.outputs.has_run == 'true' }}"
    assert step["env"] == {
        "GH_TOKEN": "${{ github.token }}",
        "NIGHTLY_HEAD_SHA": "${{ steps.pick.outputs.nightly_head_sha }}",
    }
    assert (
        _index("Choose the finished nightly run without a record")
        < _index("Download the shard evidence of that nightly run")
        < _index(READ_SOURCES)
        < _index("Build the mutation score record")
    )
    # The commit must be a full SHA and an ancestor of main (or main itself) ...
    assert "^[0-9a-f]{40}$" in script
    assert "compare/main...${NIGHTLY_HEAD_SHA}" in script
    assert '"$relation" != "identical" && "$relation" != "behind"' in script
    # ... and only text files are read from it, through the API.
    assert "contents/${relative}" in script
    assert "record-paths" in script
    build = _step("Build the mutation score record")["run"]
    assert "--source-root nightly-source" in build
    assert "--registry" not in build
    assert (
        "nightly-source"
        not in _step("Download the shard evidence of that nightly run")["with"]["path"]
    )


def test_nothing_from_the_nightly_sources_is_executed() -> None:
    execution = re.compile(
        r"(?:\b(?:python3?|bash|sh|node|npm|npx|uv|source|eval|make)\s+|\./|\bcd\s+)"
        r"\S*nightly-source"
    )

    for step in _steps():
        script = step.get("run", "")
        assert execution.search(script) is None, step["name"]
        assert "chmod" not in script, step["name"]
    reader = _step(READ_SOURCES)["run"]
    for line in reader.splitlines():
        if "nightly-source" in line:
            assert not line.lstrip().startswith(("python3", "bash", "sh ", "node")), (
                line
            )


def _gh_stub(directory: Path) -> Path:
    """A `gh` that serves a directory of files as one commit and logs its calls."""

    stub = directory / "bin"
    stub.mkdir()
    (stub / "gh").write_text(
        r"""#!/usr/bin/env bash
set -u
printf '%s\n' "$*" >> "$GH_STUB_LOG"
endpoint=""
for argument in "$@"; do
  case "$argument" in repos/*) endpoint="$argument" ;; esac
done
case "$endpoint" in
  */compare/*)
    printf '%s\n' "${GH_STUB_RELATION-behind}"
    exit 0
    ;;
  */contents/*)
    relative="${endpoint#*/contents/}"
    if [ "${GH_STUB_FAIL:-}" = "$relative" ]; then
      echo "gh: Internal Server Error (HTTP 500)" >&2
      exit 1
    fi
    if [ -f "$GH_STUB_FILES/$relative" ]; then
      cat "$GH_STUB_FILES/$relative"
      exit 0
    fi
    echo "gh: Not Found (HTTP 404)" >&2
    exit 1
    ;;
esac
echo "unexpected call: $*" >&2
exit 2
""",
        encoding="utf-8",
        newline="\n",
    )
    (stub / "python3").write_text(
        # Python on Windows ends its lines with CR LF; a Linux runner does not.
        '#!/usr/bin/env bash\nset -o pipefail\n"$STUB_PYTHON" "$@" | tr -d \'\\r\'\n',
        encoding="utf-8",
        newline="\n",
    )
    # Linux shells skip files without the execute bit while searching PATH,
    # which would run the real gh and python3 instead of these stubs.
    for executable in (stub / "gh", stub / "python3"):
        executable.chmod(0o755)
    return stub


SHA = "d" * 40
REGISTRY_RECORDS = [
    {"lane": "frontend", "path": "frontend/src/utils/example.ts"},
    {"lane": "backend", "path": "app/services/news.py"},
    {"lane": "backend", "path": "app/services/news.py"},
    {"lane": "frontend", "path": "frontend/src/../../etc/passwd"},
    {"lane": "backend", "path": "app/services/gone.py"},
]


class _Run:
    def __init__(self, returncode: int, stdout: str, stderr: str, calls: list[str]):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr
        self.calls = calls
        self.work: Path

    def fetched(self) -> list[str]:
        marker = "repos/egorribun/university_ecosystem/contents/"
        return [
            call.split(marker)[1].split(" ")[0]
            for call in self.calls
            if "/contents/" in call
        ]


def _read_sources(
    tmp_path: Path,
    *,
    sha: str = SHA,
    relation: str = "behind",
    registry: str | None = None,
    omit: tuple[str, ...] = (),
    fail: str = "",
) -> _Run:
    work = tmp_path / "work"
    (work / "scripts" / "quality").mkdir(parents=True)
    shutil.copy(
        SCRIPTS / "mutation_equivalents.py",
        work / "scripts" / "quality" / "mutation_equivalents.py",
    )
    served = tmp_path / "served"
    contents = {
        "quality/mutation-exclusions.json": registry
        if registry is not None
        else json.dumps({"version": 2, "equivalent_mutants": REGISTRY_RECORDS}),
        "uv.lock": "version = 1\n",
        "frontend/src/utils/example.ts": "export const a = 1\n",
        "app/services/news.py": "def list():\n    pass\n",
    }
    for relative, text in contents.items():
        if relative in omit:
            continue
        target = served / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(text.encode("utf-8"))
    served.mkdir(exist_ok=True)
    log = tmp_path / "gh.log"
    log.write_text("", encoding="utf-8")
    stub = _gh_stub(tmp_path)
    environment = {
        **os.environ,
        "PATH": f"{stub.as_posix()}{os.pathsep}{os.environ['PATH']}",
        "STUB_PYTHON": Path(sys.executable).as_posix(),
        "GH_STUB_LOG": log.as_posix(),
        "GH_STUB_FILES": served.as_posix(),
        "GH_STUB_RELATION": relation,
        "GH_STUB_FAIL": fail,
        "GH_TOKEN": "token",
        "GITHUB_REPOSITORY": "egorribun/university_ecosystem",
        "NIGHTLY_HEAD_SHA": sha,
    }
    returncode, stdout, stderr = asyncio.run(
        _run_script_output(_step(READ_SOURCES)["run"], work, environment)
    )
    run = _Run(returncode, stdout, stderr, log.read_text(encoding="utf-8").splitlines())
    run.work = work / "nightly-source"
    return run


def test_the_reader_fetches_the_registry_the_lock_and_exactly_the_listed_sources(
    tmp_path: Path,
) -> None:
    run = _read_sources(tmp_path)

    assert run.returncode == 0, run.stderr
    assert f"compare/main...{SHA}" in run.calls[0]
    # The unlisted path (a `..` part) and the duplicate are never requested.
    assert run.fetched() == [
        "quality/mutation-exclusions.json",
        "uv.lock",
        "app/services/gone.py",
        "app/services/news.py",
        "frontend/src/utils/example.ts",
    ]
    contents_calls = [call for call in run.calls if "/contents/" in call]
    assert all(f"ref={SHA}" in call for call in contents_calls)
    assert all("-X GET" in call for call in contents_calls)
    assert all("raw+json" in call for call in contents_calls)
    written = sorted(
        path.relative_to(run.work).as_posix()
        for path in run.work.rglob("*")
        if path.is_file()
    )
    assert written == [
        "app/services/news.py",
        "frontend/src/utils/example.ts",
        "quality/mutation-exclusions.json",
        "uv.lock",
    ]
    assert (run.work / "app/services/news.py").read_bytes() == (
        b"def list():\n    pass\n"
    )
    assert not (tmp_path / "work" / "etc").exists()


def test_a_source_missing_at_the_commit_is_left_for_the_record_to_report(
    tmp_path: Path,
) -> None:
    run = _read_sources(tmp_path)

    assert run.returncode == 0, run.stderr
    assert "::warning::app/services/gone.py does not exist at the nightly commit" in (
        run.stdout
    )
    assert not (run.work / "app/services/gone.py").exists()


@pytest.mark.parametrize(
    "sha",
    [
        "",
        "main",
        "D" * 40,
        "d" * 39,
        "d" * 41,
        "d" * 40 + "\n",
        "d" * 40 + "/../x",
        "refs/heads/main",
        "d" * 39 + "g",
        "$(touch pwned)",
    ],
)
def test_the_reader_rejects_anything_but_a_full_lowercase_sha(
    tmp_path: Path, sha: str
) -> None:
    run = _read_sources(tmp_path, sha=sha)

    assert run.returncode == 1
    assert "not a full lowercase SHA" in run.stderr
    assert run.calls == []
    assert not run.work.exists()
    assert not (tmp_path / "work" / "pwned").exists()


@pytest.mark.parametrize("relation", ["ahead", "diverged", "", "unknown"])
def test_the_reader_rejects_a_commit_that_is_not_an_ancestor_of_main(
    tmp_path: Path, relation: str
) -> None:
    run = _read_sources(tmp_path, relation=relation)

    assert run.returncode == 1
    assert "is not an ancestor of main" in run.stderr
    assert len(run.calls) == 1
    assert not run.work.exists()


def test_the_reader_accepts_main_itself(tmp_path: Path) -> None:
    run = _read_sources(tmp_path, relation="identical")

    assert run.returncode == 0, run.stderr


@pytest.mark.parametrize("required", ["quality/mutation-exclusions.json", "uv.lock"])
def test_the_registry_and_the_lock_must_exist_at_the_commit(
    tmp_path: Path, required: str
) -> None:
    run = _read_sources(tmp_path, omit=(required,))

    assert run.returncode == 1
    assert f"{required} does not exist at {SHA}" in run.stderr
    assert not (run.work / required).exists()


def test_a_failing_api_call_stops_the_step_instead_of_becoming_a_record(
    tmp_path: Path,
) -> None:
    run = _read_sources(tmp_path, fail="app/services/news.py")

    assert run.returncode == 1
    assert "HTTP 500" in run.stderr


@pytest.mark.parametrize(
    "registry",
    [
        '{"version": 1, "exclusions": []}',
        '{"version": 2, "equivalent_mutants": []}',
    ],
)
def test_a_registry_that_lists_nothing_fetches_only_the_registry_and_the_lock(
    tmp_path: Path, registry: str
) -> None:
    run = _read_sources(tmp_path, registry=registry)

    assert run.returncode == 0, run.stderr
    assert run.fetched() == ["quality/mutation-exclusions.json", "uv.lock"]


def test_an_unreadable_registry_stops_the_step(tmp_path: Path) -> None:
    run = _read_sources(tmp_path, registry='{"version": 2, "version": 2}')

    assert run.returncode == 1
    assert "duplicate JSON key" in run.stderr


def test_overlapping_schedules_are_serialised_per_tool() -> None:
    job = _job()

    assert job["concurrency"] == {
        "group": "mutation-score-record-${{ matrix.tool }}",
        "cancel-in-progress": False,
    }
    assert job["strategy"]["fail-fast"] is False
    assert job["strategy"]["max-parallel"] == 2
    assert [entry["tool"] for entry in job["strategy"]["matrix"]["include"]] == [
        "stryker",
        "mutmut",
    ]


def test_every_step_after_the_choice_waits_for_a_finished_unrecorded_run() -> None:
    steps = _steps()
    choose = _index("Choose the finished nightly run without a record")

    for step in steps[choose + 1 :]:
        assert "steps.pick.outputs.has_run == 'true'" in step["if"], step["name"]
    assert _step("Choose the finished nightly run without a record")["id"] == "pick"
    assert "if" not in _step("Choose the finished nightly run without a record")


def test_the_record_is_uploaded_before_it_is_judged_and_failures_stay_visible() -> None:
    build = _index("Build the mutation score record")
    upload = _index("Upload the mutation score record")
    baseline = _index("Select the last passing complete record")
    history = _index("Collect the earlier records for the trend")
    judge = _index("Fail on a mutation score regression or an incomplete run")
    publish = _index("Publish the mutation score trend")

    assert build < upload < baseline < history < judge < publish
    assert "continue-on-error" not in RECORDER.read_text(encoding="utf-8")
    assert _step("Publish the mutation score trend")["if"].startswith(
        "${{ !cancelled()"
    )
    upload_step = _steps()[upload]
    assert upload_step["with"]["overwrite"] is False
    assert upload_step["with"]["retention-days"] == 90
    assert upload_step["with"]["if-no-files-found"] == "error"
    assert (
        upload_step["with"]["name"] == "mutation-score-record-${{ matrix.tool }}-"
        "${{ steps.pick.outputs.nightly_run_id }}-"
        "${{ steps.pick.outputs.nightly_run_attempt }}"
    )
    judge_script = _steps()[judge]["run"]
    assert "mutation_regression.py compare" in judge_script
    assert "--require-baseline" not in judge_script
    assert "pipefail" in judge_script


def test_run_blocks_do_not_interpolate_expressions_and_stop_on_errors() -> None:
    for step in _steps():
        script = step.get("run")
        if script is None:
            continue
        assert "${{" not in script, step["name"]
        assert script.lstrip().startswith("set -euo pipefail"), step["name"]


def test_the_matrix_follows_the_shard_contracts_of_the_nightly_workflow() -> None:
    entries = {
        entry["tool"]: entry for entry in _job()["strategy"]["matrix"]["include"]
    }
    nightly = _load(NIGHTLY)["jobs"]["frontend-mutation-shards"]
    backend = FULL_BACKEND.read_text(encoding="utf-8")

    assert (
        entries["stryker"]["expected_shards"] == nightly["env"]["STRYKER_SHARD_COUNT"]
    )
    assert (
        "nightly-frontend-mutation-shard-${{ github.run_id }}-"
        "${{ github.run_attempt }}-${{ matrix.shard-index }}"
    ) in NIGHTLY.read_text(encoding="utf-8")
    assert (
        entries["stryker"]["shard_pattern"] == "nightly-frontend-mutation-shard-{run}-*"
    )
    assert (
        "-mutmut-shard-${{ github.run_id }}-${{ github.run_attempt }}-${{ matrix.shard }}"
        in backend
    )
    assert 'artifact_namespace = "nightly"' in backend
    assert "--expected-shards 128" in backend
    assert entries["mutmut"]["expected_shards"] == "128"
    # Every attempt of the run, with the plan the shards are checked against.
    assert entries["mutmut"]["shard_pattern"] == "nightly-mutmut-{plan,shard}-{run}-*"
    assert {
        tool: (entry["record_scope"], entry["evidence_path"], entry["input_root"])
        for tool, entry in entries.items()
    } == {
        "stryker": ("attempt", "mutation-evidence", "mutation-evidence"),
        "mutmut": ("run", "mutmut-shard-candidates", "mutmut-shards"),
    }


async def _run_script_output(
    script: str, cwd: Path, env: dict[str, str]
) -> tuple[int, str, str]:
    process = await asyncio.create_subprocess_exec(
        _bash(),
        "-c",
        script,
        cwd=cwd,
        env=env,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stdout, stderr = await process.communicate()
    return (
        process.returncode or 0,
        stdout.decode("utf-8", "replace"),
        stderr.decode("utf-8", "replace"),
    )


async def _run_script(script: str, cwd: Path, env: dict[str, str]) -> tuple[int, str]:
    returncode, _, stderr = await _run_script_output(script, cwd, env)
    return returncode, stderr


def test_the_shard_pattern_step_substitutes_the_run_and_attempt(tmp_path: Path) -> None:
    script = _step("Name the shard artifacts of that run")["run"]
    for template, expected in (
        (
            "nightly-frontend-mutation-shard-{run}-*",
            "nightly-frontend-mutation-shard-4242-*",
        ),
        ("nightly-mutmut-{plan,shard}-{run}-*", "nightly-mutmut-{plan,shard}-4242-*"),
    ):
        with_dir = tmp_path / template.split("-")[1]
        with_dir.mkdir(parents=True)
        output = with_dir / "github-output"
        output.write_text("", encoding="utf-8")
        returncode, stderr = asyncio.run(
            _run_script(
                script,
                with_dir,
                {
                    **os.environ,
                    "SHARD_PATTERN": template,
                    "NIGHTLY_RUN_ID": "4242",
                    "EVIDENCE_PATH": "downloaded-evidence",
                    "GITHUB_OUTPUT": str(output),
                },
            )
        )
        assert returncode == 0, stderr
        assert output.read_text(encoding="utf-8") == f"pattern={expected}\n"
        assert (with_dir / "downloaded-evidence").is_dir()


def _flags(script: Path) -> set[str]:
    return set(re.findall(r'add_argument\(\s*"(--[a-z-]+)"', script.read_text("utf-8")))


@pytest.mark.parametrize(
    ("step", "script"),
    [
        (
            "Choose the finished nightly run without a record",
            "select_nightly_mutation_run_cli.py",
        ),
        ("Build the mutation score record", "mutation_regression.py"),
        ("Select the last passing complete record", "select_mutation_baseline_cli.py"),
        (
            "Collect the earlier records for the trend",
            "select_mutation_baseline_cli.py",
        ),
        (
            "Fail on a mutation score regression or an incomplete run",
            "mutation_regression.py",
        ),
        ("Publish the mutation score trend", "generate_dashboard.py"),
    ],
)
def test_workflow_arguments_exist_in_the_scripts_they_call(
    step: str, script: str
) -> None:
    run = _step(step)["run"]

    assert f"python3 scripts/quality/{script}" in run
    used = set(re.findall(r"(?<![\w-])(--[a-z][a-z-]+)", run))
    assert used
    assert used <= _flags(SCRIPTS / script), used - _flags(SCRIPTS / script)


def test_the_recorder_and_baseline_selectors_agree_on_names_and_paths() -> None:
    choose = _step("Choose the finished nightly run without a record")["run"]
    baseline = _step("Select the last passing complete record")["run"]

    assert f'--recorder-workflow-path "{RECORDER_PATH}"' in choose
    assert f'--nightly-workflow-path "{NIGHTLY_PATH}"' in choose
    assert f'--workflow-path "{RECORDER_PATH}"' in baseline
    assert (NIGHTLY).is_file() and RECORDER.is_file()
    assert "mutation-score-record-${TOOL}-" in choose
    assert "mutation-score-record-${TOOL}-" in baseline
    for event in ("schedule", "repository_dispatch"):
        assert f"--event {event}" in baseline
    assert "--nightly-event workflow_dispatch" in choose
    assert "--branch main" in choose and "--branch main" in baseline


def test_the_nightly_workflow_does_not_know_the_recorder() -> None:
    nightly = NIGHTLY.read_text(encoding="utf-8")

    assert "mutation-score-record" not in nightly
    assert "mutation_regression" not in nightly


SELECT_EVIDENCE = "Select the newest verified mutmut shard evidence"
MARK_REFUSED = "Mark the nightly attempt as refused"
FAIL_REFUSED = "Record nothing for unusable evidence"
REFUSED = "steps.evidence.outputs.usable == 'false'"


def test_the_backend_evidence_is_selected_before_anything_is_recorded() -> None:
    select = _step(SELECT_EVIDENCE)
    assert select["id"] == "evidence"
    assert select["if"] == (
        "${{ steps.pick.outputs.has_run == 'true' && matrix.tool == 'mutmut' }}"
    )
    assert select["env"] == {
        "NIGHTLY_RUN_ID": "${{ steps.pick.outputs.nightly_run_id }}",
        "NIGHTLY_RUN_ATTEMPT": "${{ steps.pick.outputs.nightly_run_attempt }}",
        "NIGHTLY_HEAD_SHA": "${{ steps.pick.outputs.nightly_head_sha }}",
        "NIGHTLY_EVENT": "${{ steps.pick.outputs.nightly_event }}",
    }
    run = select["run"]
    assert "-m scripts.quality.select_mutation_shard_artifacts record" in run
    assert f'--workflow-path "{NIGHTLY_PATH}"' in run
    assert '--candidates "$EVIDENCE_PATH"' in run
    assert "--artifact-namespace nightly" in run and "--branch main" in run

    order = [
        _index("Download the shard evidence of that nightly run"),
        _index(SELECT_EVIDENCE),
        _index(MARK_REFUSED),
        _index(FAIL_REFUSED),
        _index("Build the mutation score record"),
        _index("Upload the mutation score record"),
    ]
    assert order == sorted(order)
    build = _step("Build the mutation score record")["run"]
    assert '--input-root "$INPUT_ROOT"' in build


def test_a_refused_attempt_leaves_a_note_and_no_record() -> None:
    mark = _step(MARK_REFUSED)
    fail = _step(FAIL_REFUSED)
    for step in (mark, fail):
        assert step["if"] == (
            f"${{{{ steps.pick.outputs.has_run == 'true' && {REFUSED} }}}}"
        )
    assert mark["uses"] == _step("Upload the mutation score record")["uses"]
    assert mark["with"] == {
        "name": "mutation-score-refusal-${{ matrix.tool }}-"
        "${{ steps.pick.outputs.nightly_run_id }}-"
        "${{ steps.pick.outputs.nightly_run_attempt }}",
        "path": "mutation-record/refusal.json",
        "if-no-files-found": "error",
        "overwrite": False,
        "retention-days": 7,
    }
    assert "exit 1" in fail["run"]
    # The only step that runs after a failure must not judge a refused night.
    assert _step("Publish the mutation score trend")["if"] == (
        "${{ !cancelled() && steps.pick.outputs.has_run == 'true' "
        "&& steps.evidence.outputs.usable != 'false' }}"
    )
    choose = _step("Choose the finished nightly run without a record")["run"]
    assert '--refusal-prefix "mutation-score-refusal-${TOOL}-"' in choose
    assert '--record-scope "$RECORD_SCOPE"' in choose


@pytest.mark.parametrize(
    ("status", "returncode", "written"),
    [(0, 0, "usable=true\n"), (3, 0, "usable=false\n"), (1, 1, ""), (2, 2, "")],
)
def test_only_the_refusal_status_becomes_a_refusal(
    tmp_path: Path, status: int, returncode: int, written: str
) -> None:
    stubs = tmp_path / "bin"
    stubs.mkdir()
    (stubs / "python3").write_text(
        '#!/usr/bin/env bash\nexit "$FAKE_STATUS"\n', encoding="utf-8", newline="\n"
    )
    (stubs / "python3").chmod(0o755)
    output = tmp_path / "github-output"
    output.write_text("", encoding="utf-8")

    code, stderr = asyncio.run(
        _run_script(
            'PATH="$(cd bin && pwd):$PATH"\n' + _step(SELECT_EVIDENCE)["run"],
            tmp_path,
            {
                **os.environ,
                "FAKE_STATUS": str(status),
                "EVIDENCE_PATH": "mutmut-shard-candidates",
                "GITHUB_OUTPUT": str(output),
            },
        )
    )

    assert code == returncode, stderr
    assert output.read_text(encoding="utf-8") == written
