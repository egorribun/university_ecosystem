"""Executable files survive the mutmut generation-artifact round trip.

``actions/download-artifact`` extracts every member with the default file mode,
so the execute bit that mutmut copied into ``mutants/`` (``.husky/pre-commit``)
is gone before any consumer script runs.  Nightly run 50745127484 therefore
failed ``tests/test_husky_fail_closed.py::test_pre_commit_is_executable`` inside
the isolated copy and skipped all 128 execution shards.  The producer records the
bit in the manifest's ``executable_files`` inventory and the consumer re-applies
it.  The manifest schema version is 2 because the inventory is mandatory, so an
artifact from an older generator is refused instead of being restored without
its execute bits.

Windows cannot represent an execute bit, so the tests observe the mode through
the two seams the code uses: ``Path.stat`` (what the producer and the restore
step read) and ``os.chmod`` (what the restore step writes).  They run unchanged
on every platform.
"""

from __future__ import annotations

import json
import os
import stat
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

import scripts.mutmut_retry_artifacts as retry_artifacts
from scripts.mutmut_universe_artifact import (
    EXECUTABLE_FILES_KEY,
    ArtifactValidationError,
    create_artifact_manifest,
    restore_executable_modes,
    validate_artifact_manifest,
)

COMMIT_SHA = "a" * 40
WORKFLOW_SHA = "b" * 40
RUN_ID = "123456"
WORKFLOW = ".github/workflows/reusable-full-backend-mutation.yml"
REPOSITORY = "example/university-ecosystem"
MANIFEST = Path("mutmut-universe-artifact.json")
HOOK = "mutants/.husky/pre-commit"
HOOK_SUFFIX = ".husky/pre-commit"
OTHER_HOOK = "mutants/.husky/pre-push"


@pytest.fixture
def file_modes(monkeypatch: pytest.MonkeyPatch) -> dict[str, int]:
    """Override the permission bits ``Path.stat`` reports, keyed by path suffix."""

    modes: dict[str, int] = {}
    real_stat = Path.stat

    def fake_stat(path: Path, *, follow_symlinks: bool = True) -> os.stat_result:
        result = real_stat(path, follow_symlinks=follow_symlinks)
        for suffix, mode in modes.items():
            if path.as_posix().endswith(suffix):
                return os.stat_result((stat.S_IFREG | mode, *result[1:]))
        return result

    monkeypatch.setattr(Path, "stat", fake_stat)
    return modes


@pytest.fixture
def chmod_calls(monkeypatch: pytest.MonkeyPatch) -> list[tuple[Path, int]]:
    """Record every ``os.chmod`` call while still applying it."""

    calls: list[tuple[Path, int]] = []
    real_chmod = os.chmod

    def recording_chmod(path: Any, mode: int, **kwargs: Any) -> None:
        calls.append((Path(path), mode))
        real_chmod(path, mode, **kwargs)

    monkeypatch.setattr(os, "chmod", recording_chmod)
    return calls


@pytest.fixture
def symlinked(monkeypatch: pytest.MonkeyPatch) -> set[str]:
    """Report every path ending in a collected suffix as a symlink.

    Creating a real symlink needs a privilege that Windows hosts often lack, so
    the tests observe the one question the code asks: ``Path.is_symlink``.
    """

    suffixes: set[str] = set()
    real_is_symlink = Path.is_symlink

    def fake_is_symlink(path: Path) -> bool:
        return real_is_symlink(path) or any(
            path.as_posix().endswith(suffix) for suffix in suffixes
        )

    monkeypatch.setattr(Path, "is_symlink", fake_is_symlink)
    return suffixes


def _write_generation_tree(root: Path) -> None:
    for relative, text in (
        (HOOK, "#!/usr/bin/env sh\n"),
        (OTHER_HOOK, "#!/usr/bin/env sh\n"),
        ("mutants/app/example.py", "def example() -> bool:\n    return True\n"),
        (
            "mutants/app/example.py.meta",
            '{"exit_code_by_key": {"example__mutmut_1": null}}\n',
        ),
        (
            "mutants/mutmut-generation.json",
            '{"schema_version": 1, "mutant_count": 1}\n',
        ),
    ):
        target = root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8", newline="\n")


def _retry_context(root: Path, *, run_attempt: str, artifact: str) -> dict[str, str]:
    (root / "mutation-config.toml").write_text("[mutation]\n", encoding="utf-8")
    (root / "mutation-policy.json").write_text('{"floor": 100}\n', encoding="utf-8")
    return retry_artifacts.build_retry_provenance(
        root=root,
        repository=REPOSITORY,
        run_id=RUN_ID,
        run_attempt=run_attempt,
        source_sha=COMMIT_SHA,
        source_revision=COMMIT_SHA,
        workflow_ref=f"{REPOSITORY}/{WORKFLOW}@refs/heads/main",
        workflow_sha=WORKFLOW_SHA,
        event="schedule",
        artifact=artifact,
        config_inputs=("mutation-config.toml",),
        policy_inputs=("mutation-policy.json",),
    )


def _stage_candidate(tmp_path: Path) -> tuple[Path, Path, Path]:
    """Return the ``(repository, candidate, consumer)`` roots of one handoff."""

    repository = tmp_path / "repository"
    candidate = tmp_path / "candidate"
    consumer = tmp_path / "consumer"
    for directory in (repository, candidate, consumer):
        directory.mkdir()
    _write_generation_tree(candidate)
    return repository, candidate, consumer


def _publish_candidate(repository: Path, candidate: Path) -> None:
    retry_artifacts.create_universe_artifact(
        root=candidate,
        output=MANIFEST,
        mode="generation",
        commit_sha=COMMIT_SHA,
        run_id=RUN_ID,
        run_attempt="1",
        workflow=WORKFLOW,
        retry_provenance=_retry_context(
            repository, run_attempt="1", artifact=retry_artifacts.GENERATION_ARTIFACT
        ),
    )


def _select_candidate(repository: Path, candidate: Path, consumer: Path) -> None:
    retry_artifacts.select_universe_candidate(
        candidate_roots=[candidate],
        output_root=consumer,
        selection_evidence=Path("mutmut-generation-selection.json"),
        commit_sha=COMMIT_SHA,
        run_id=RUN_ID,
        run_attempt="2",
        workflow=WORKFLOW,
        expected_mode="generation",
        consumer_retry_context=_retry_context(
            repository, run_attempt="2", artifact=retry_artifacts.GENERATION_ARTIFACT
        ),
    )


def _generation_manifest(root: Path) -> dict[str, Any]:
    return create_artifact_manifest(
        root=root,
        output=MANIFEST,
        commit_sha=COMMIT_SHA,
        run_id=RUN_ID,
        run_attempt="1",
        workflow=WORKFLOW,
        includes=("mutants",),
        mode="generation",
    )


def _validate(root: Path) -> dict[str, Any]:
    return validate_artifact_manifest(
        root=root,
        manifest_path=MANIFEST,
        commit_sha=COMMIT_SHA,
        run_id=RUN_ID,
        run_attempt="1",
        workflow=WORKFLOW,
        expected_mode="generation",
    )


def test_generation_manifest_records_the_producers_executable_files(
    tmp_path: Path, file_modes: dict[str, int]
) -> None:
    _write_generation_tree(tmp_path)
    file_modes[HOOK_SUFFIX] = 0o755
    file_modes[OTHER_HOOK.removeprefix("mutants/")] = 0o644

    payload = _generation_manifest(tmp_path)

    assert payload[EXECUTABLE_FILES_KEY] == [HOOK]
    assert _validate(tmp_path) == payload
    assert json.loads((tmp_path / MANIFEST).read_text(encoding="utf-8")) == payload


def test_generation_manifest_without_executable_files_records_an_empty_list(
    tmp_path: Path,
) -> None:
    _write_generation_tree(tmp_path)

    payload = _generation_manifest(tmp_path)

    assert payload[EXECUTABLE_FILES_KEY] == []
    assert _validate(tmp_path) == payload


def test_selected_universe_regains_the_execute_bit_the_transport_dropped(
    tmp_path: Path,
    file_modes: dict[str, int],
    chmod_calls: list[tuple[Path, int]],
) -> None:
    repository, candidate, consumer = _stage_candidate(tmp_path)
    file_modes[HOOK_SUFFIX] = 0o755
    _publish_candidate(repository, candidate)
    # actions/download-artifact extracts with the default mode: every member the
    # consumer receives reads as a plain 0644 file.
    file_modes[HOOK_SUFFIX] = 0o644
    chmod_calls.clear()

    _select_candidate(repository, candidate, consumer)

    executable = [
        (path.resolve().relative_to(consumer.resolve()).as_posix(), mode)
        for path, mode in chmod_calls
        if mode & stat.S_IXUSR
    ]
    assert executable == [(HOOK, 0o755)]


def test_restore_adds_execute_only_where_the_file_is_readable(
    tmp_path: Path,
    file_modes: dict[str, int],
    chmod_calls: list[tuple[Path, int]],
) -> None:
    _write_generation_tree(tmp_path)
    file_modes[HOOK_SUFFIX] = 0o755
    payload = _generation_manifest(tmp_path)
    file_modes[HOOK_SUFFIX] = 0o640
    chmod_calls.clear()

    assert restore_executable_modes(root=tmp_path, manifest=payload) == [HOOK]

    assert [mode for _path, mode in chmod_calls] == [0o750]


def test_selected_universe_preserves_source_permission_bits(tmp_path: Path) -> None:
    repository, candidate, consumer = _stage_candidate(tmp_path)
    _publish_candidate(repository, candidate)
    # A read-only file is the one permission difference every platform can
    # represent; the copy must not silently turn it back into a writable file.
    source = candidate / "mutants/app/example.py"
    copied = consumer / "mutants/app/example.py"
    os.chmod(source, 0o444)
    try:
        _select_candidate(repository, candidate, consumer)
        assert stat.S_IMODE(copied.stat().st_mode) == 0o444
    finally:
        for path in (source, copied):
            if path.exists():
                os.chmod(path, 0o644)


def _manifest_payload(root: Path) -> dict[str, Any]:
    payload: dict[str, Any] = json.loads((root / MANIFEST).read_text(encoding="utf-8"))
    return payload


def _rewrite_manifest(root: Path, update: Callable[[dict[str, Any]], None]) -> None:
    payload = _manifest_payload(root)
    update(payload)
    (root / MANIFEST).write_text(json.dumps(payload), encoding="utf-8")


def _drop_executable_files(payload: dict[str, Any]) -> None:
    del payload[EXECUTABLE_FILES_KEY]


def _downgrade_to_the_previous_generator(payload: dict[str, Any]) -> None:
    """Turn a manifest into what schema version 1 generators produced."""

    payload["schema_version"] = 1
    del payload[EXECUTABLE_FILES_KEY]


@pytest.mark.parametrize(
    ("update", "message"),
    [
        (_drop_executable_files, "inventory is invalid"),
        (lambda payload: payload.update({EXECUTABLE_FILES_KEY: HOOK}), "invalid"),
        (lambda payload: payload.update({EXECUTABLE_FILES_KEY: [7]}), "invalid"),
        (
            lambda payload: payload.update({EXECUTABLE_FILES_KEY: [HOOK, HOOK]}),
            "sorted, unique",
        ),
        (
            lambda payload: payload.update({EXECUTABLE_FILES_KEY: [OTHER_HOOK, HOOK]}),
            "sorted, unique",
        ),
        (
            lambda payload: payload.update({EXECUTABLE_FILES_KEY: [f"./{HOOK}"]}),
            "sorted, unique and normalized",
        ),
        (
            lambda payload: payload.update({EXECUTABLE_FILES_KEY: ["mutants/gone.py"]}),
            "outside the inventory",
        ),
        (
            lambda payload: payload.update({EXECUTABLE_FILES_KEY: ["../outside.sh"]}),
            "repository-relative",
        ),
        (
            lambda payload: payload.update(
                {EXECUTABLE_FILES_KEY: ["mutants/../../outside.sh"]}
            ),
            "repository-relative",
        ),
        (
            lambda payload: payload.update({EXECUTABLE_FILES_KEY: ["/etc/outside.sh"]}),
            "repository-relative",
        ),
    ],
)
def test_validation_rejects_a_malformed_executable_inventory(
    tmp_path: Path,
    update: Callable[[dict[str, Any]], None],
    message: str,
) -> None:
    _write_generation_tree(tmp_path)
    _generation_manifest(tmp_path)
    _rewrite_manifest(tmp_path, update)

    with pytest.raises(ArtifactValidationError, match=message):
        _validate(tmp_path)


def test_validation_refuses_a_manifest_from_the_previous_generator(
    tmp_path: Path,
) -> None:
    _write_generation_tree(tmp_path)
    _generation_manifest(tmp_path)
    _rewrite_manifest(tmp_path, _downgrade_to_the_previous_generator)

    with pytest.raises(
        ArtifactValidationError, match="artifact manifest schema mismatch"
    ):
        _validate(tmp_path)


def test_restore_never_chmods_a_path_outside_the_root(
    tmp_path: Path, chmod_calls: list[tuple[Path, int]]
) -> None:
    root = tmp_path / "root"
    root.mkdir()
    (tmp_path / "outside.sh").write_text("#!/usr/bin/env sh\n", encoding="utf-8")
    manifest = {
        "files": {"../outside.sh": "0" * 64},
        EXECUTABLE_FILES_KEY: ["../outside.sh"],
    }

    with pytest.raises(ArtifactValidationError, match="repository-relative"):
        restore_executable_modes(root=root, manifest=manifest)

    assert chmod_calls == []


@pytest.mark.parametrize(
    "linked",
    [HOOK_SUFFIX, "mutants/.husky"],
    ids=["member", "parent-directory"],
)
def test_restore_never_chmods_through_a_symlink(
    tmp_path: Path,
    symlinked: set[str],
    chmod_calls: list[tuple[Path, int]],
    linked: str,
) -> None:
    _write_generation_tree(tmp_path)
    manifest = {"files": {HOOK: "0" * 64}, EXECUTABLE_FILES_KEY: [HOOK]}
    symlinked.add(linked)

    with pytest.raises(ArtifactValidationError, match="symlink or junction"):
        restore_executable_modes(root=tmp_path, manifest=manifest)

    assert chmod_calls == []


def test_restore_rejects_a_manifest_without_a_files_inventory(tmp_path: Path) -> None:
    with pytest.raises(ArtifactValidationError, match="files inventory"):
        restore_executable_modes(root=tmp_path, manifest={EXECUTABLE_FILES_KEY: []})


@pytest.mark.parametrize("shape", ["missing", "directory"])
def test_restore_rejects_a_member_that_is_not_a_regular_file(
    tmp_path: Path, shape: str
) -> None:
    manifest = {"files": {HOOK: "0" * 64}, EXECUTABLE_FILES_KEY: [HOOK]}
    if shape == "directory":
        (tmp_path / HOOK).mkdir(parents=True)

    with pytest.raises(ArtifactValidationError, match="missing or not a regular file"):
        restore_executable_modes(root=tmp_path, manifest=manifest)


def test_restore_reports_a_chmod_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _write_generation_tree(tmp_path)
    manifest = {"files": {HOOK: "0" * 64}, EXECUTABLE_FILES_KEY: [HOOK]}

    def refuse(path: Any, mode: int, **kwargs: Any) -> None:
        raise PermissionError("chmod refused")

    monkeypatch.setattr(os, "chmod", refuse)

    with pytest.raises(ArtifactValidationError, match="unable to restore") as raised:
        restore_executable_modes(root=tmp_path, manifest=manifest)
    assert isinstance(raised.value.__cause__, PermissionError)


def test_manifest_creation_reports_an_unreadable_file_mode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _write_generation_tree(tmp_path)
    real_stat = Path.stat

    def unreadable(path: Path, *, follow_symlinks: bool = True) -> os.stat_result:
        if path.as_posix().endswith(HOOK_SUFFIX):
            raise PermissionError("stat refused")
        return real_stat(path, follow_symlinks=follow_symlinks)

    monkeypatch.setattr(Path, "stat", unreadable)

    with pytest.raises(ArtifactValidationError, match="file mode") as raised:
        _generation_manifest(tmp_path)
    assert isinstance(raised.value.__cause__, PermissionError)


def test_selection_surfaces_a_restore_failure_as_a_retry_artifact_error(
    tmp_path: Path,
    file_modes: dict[str, int],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    repository, candidate, consumer = _stage_candidate(tmp_path)
    file_modes[HOOK_SUFFIX] = 0o755
    _publish_candidate(repository, candidate)
    real_chmod = os.chmod

    def refuse_hook(path: Any, mode: int, **kwargs: Any) -> None:
        if mode & stat.S_IXUSR:
            raise PermissionError("chmod refused")
        real_chmod(path, mode, **kwargs)

    monkeypatch.setattr(os, "chmod", refuse_hook)

    with pytest.raises(retry_artifacts.RetryArtifactError, match="unable to restore"):
        _select_candidate(repository, candidate, consumer)


def test_selection_refuses_an_artifact_from_the_previous_generator(
    tmp_path: Path,
) -> None:
    repository, candidate, consumer = _stage_candidate(tmp_path)
    _publish_candidate(repository, candidate)
    _rewrite_manifest(candidate, _downgrade_to_the_previous_generator)

    with pytest.raises(
        retry_artifacts.RetryArtifactError, match="artifact manifest schema mismatch"
    ):
        _select_candidate(repository, candidate, consumer)

    assert not (consumer / HOOK).exists()
