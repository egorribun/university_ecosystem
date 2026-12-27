"""The staging job age check that production runs before it trusts a staging run."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import pytest

from scripts.quality import validate_release_artifact_evidence as evidence

JOB = "Deploy to staging"
NOW = 1_800_000_000  # 2027-01-15T08:00:00Z
COMPLETED = "2027-01-15T07:59:00Z"
LIMIT = 259_200


def _job(**overrides: object) -> dict[str, object]:
    return {
        "name": JOB,
        "conclusion": "success",
        "completed_at": COMPLETED,
        **overrides,
    }


def _pages(*jobs: object) -> list[dict[str, Any]]:
    return [{"total_count": len(jobs), "jobs": list(jobs)}]


def _age(pages: object, *, now: int = NOW, job_name: str = JOB) -> int:
    return evidence.validate_job_age(
        pages, job_name=job_name, now_epoch=now, max_age_seconds=LIMIT
    )


def test_returns_the_age_of_the_one_successful_job() -> None:
    assert _age(_pages(_job(name="Prepare release metadata"), _job())) == 60


def test_reads_every_page_of_the_listing() -> None:
    pages = [
        {"total_count": 2, "jobs": [_job(name="Prepare release metadata")]},
        {"total_count": 2, "jobs": [_job()]},
    ]
    assert _age(pages) == 60


@pytest.mark.parametrize("age", [0, LIMIT])
def test_accepts_both_ends_of_the_limit(age: int) -> None:
    assert _age(_pages(_job()), now=NOW - 60 + age) == age


@pytest.mark.parametrize(
    ("age", "message"),
    [
        (LIMIT + 1, "completed 259201 seconds ago; the limit is 259200"),
        (-1, "completed in the future"),
    ],
)
def test_refuses_a_time_outside_the_limit(age: int, message: str) -> None:
    with pytest.raises(ValueError, match=message):
        _age(_pages(_job()), now=NOW - 60 + age)


@pytest.mark.parametrize(
    "completed_at",
    [None, "", "null", "2027-01-15", "2027-01-15T07:59:00", "yesterday", 1_800_000_000],
)
def test_refuses_a_job_without_a_completion_time(completed_at: object) -> None:
    with pytest.raises(ValueError, match="has no completion time"):
        _age(_pages(_job(completed_at=completed_at)))


def test_refuses_a_job_without_the_completion_field() -> None:
    job = _job()
    del job["completed_at"]
    with pytest.raises(ValueError, match="has no completion time"):
        _age(_pages(job))


def test_refuses_an_impossible_date() -> None:
    with pytest.raises(ValueError, match="month must be in"):
        _age(_pages(_job(completed_at="2027-13-15T07:59:00Z")))


@pytest.mark.parametrize("conclusion", [None, "failure", "cancelled", "skipped"])
def test_refuses_a_job_that_did_not_succeed(conclusion: str | None) -> None:
    with pytest.raises(ValueError, match="did not succeed"):
        _age(_pages(_job(conclusion=conclusion)))


@pytest.mark.parametrize(
    ("jobs", "found"),
    [
        ([], 0),
        ([_job(name="Deploy to production"), "Deploy to staging"], 0),
        ([_job(), _job()], 2),
    ],
)
def test_refuses_anything_but_one_job_of_that_name(
    jobs: list[object], found: int
) -> None:
    with pytest.raises(ValueError, match=f"expected one job '{JOB}', found {found}"):
        _age(_pages(*jobs))


@pytest.mark.parametrize(
    "pages",
    [None, {}, [None], [{"total_count": 0}], [{"total_count": 0, "jobs": {}}]],
)
def test_refuses_a_malformed_listing(pages: object) -> None:
    with pytest.raises(ValueError, match="listing is malformed"):
        _age(pages)


@pytest.mark.parametrize(
    "pages",
    [
        [],
        [{"total_count": 2, "jobs": [_job()]}],
        [{"jobs": [_job()]}],
        [{"total_count": 1, "jobs": [_job()]}, {"total_count": 2, "jobs": []}],
    ],
)
def test_refuses_an_incomplete_listing(pages: object) -> None:
    with pytest.raises(ValueError, match="listing is incomplete"):
        _age(pages)


def test_refuses_an_empty_job_name() -> None:
    with pytest.raises(ValueError, match="job name must not be empty"):
        _age(_pages(_job(name="")), job_name="")


def _main(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *extra: str) -> int:
    pages = tmp_path / "jobs.json"
    pages.write_text(json.dumps(_pages(_job())), encoding="utf-8")
    monkeypatch.setattr(
        sys,
        "argv",
        ["evidence", "--pages", str(pages), "--expected-job", JOB, *extra],
    )
    return evidence.main()


def test_command_reports_the_age(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    arguments = ("--now-epoch", str(NOW), "--max-age-seconds", str(LIMIT))
    assert _main(tmp_path, monkeypatch, *arguments) == 0
    assert capsys.readouterr().out == (
        "validated job 'Deploy to staging', completed 60 seconds ago\n"
    )


@pytest.mark.parametrize(
    "arguments",
    [
        ("--max-age-seconds", str(LIMIT)),
        ("--now-epoch", str(NOW)),
        ("--now-epoch", "", "--max-age-seconds", str(LIMIT)),
        ("--now-epoch", str(NOW + LIMIT), "--max-age-seconds", str(LIMIT)),
    ],
)
def test_command_fails_closed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, arguments: tuple[str, ...]
) -> None:
    with pytest.raises(SystemExit) as refusal:
        _main(tmp_path, monkeypatch, *arguments)
    assert refusal.value.code == 2
