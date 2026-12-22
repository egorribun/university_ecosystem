"""Contracts for the fail-closed weekly JUnit report merger."""

from __future__ import annotations

from pathlib import Path
from xml.etree import ElementTree

import pytest
from defusedxml import ElementTree as DefusedElementTree

from scripts.quality.merge_junit_reports import (
    JUnitMergeError,
    main,
    merge_junit_reports,
)


def _write_report(
    input_directory: Path,
    shard_id: int,
    *,
    file_name: str,
    test_name: str,
    root_tag: str = "testsuites",
    suffix: str = "attempt-1",
) -> Path:
    report_directory = (
        input_directory / f"weekly-test-duration-shard-{shard_id}-{suffix}"
    )
    report_directory.mkdir(parents=True)
    if root_tag == "testsuite":
        root = ElementTree.Element("testsuite", name=f"shard-{shard_id}")
    else:
        root = ElementTree.Element("testsuites")
        ElementTree.SubElement(root, "testsuite", name=f"shard-{shard_id}")
    suite = root if root.tag == "testsuite" else root[0]
    ElementTree.SubElement(
        suite,
        "testcase",
        file=file_name,
        classname=file_name.removesuffix(".py"),
        name=test_name,
        time="0.25",
    )
    report_path = report_directory / "pytest-report.xml"
    ElementTree.ElementTree(root).write(
        report_path, encoding="utf-8", xml_declaration=True
    )
    return report_path


def test_merge_junit_reports_requires_each_expected_shard_and_preserves_cases(
    tmp_path: Path,
) -> None:
    input_directory = tmp_path / "reports"
    _write_report(
        input_directory,
        0,
        file_name="tests/test_alpha.py",
        test_name="test_alpha",
        root_tag="testsuite",
    )
    _write_report(
        input_directory,
        1,
        file_name="tests/test_beta.py",
        test_name="test_beta",
    )
    output = tmp_path / "pytest-report.xml"

    merge_junit_reports(input_directory, output, expected_shards=2)

    root = DefusedElementTree.parse(output).getroot()
    assert root.tag == "testsuites"
    assert root.get("name") == "weekly-test-duration-refresh"
    assert [testcase.get("file") for testcase in root.iter("testcase")] == [
        "tests/test_alpha.py",
        "tests/test_beta.py",
    ]


@pytest.mark.parametrize(
    ("directory_names", "message"),
    (
        (("weekly-test-duration-shard-0-attempt-1",), "expected exactly 2"),
        (
            (
                "weekly-test-duration-shard-0-attempt-1",
                "weekly-test-duration-shard-0-attempt-2",
            ),
            "duplicate JUnit report for shard 0",
        ),
        (
            (
                "weekly-test-duration-shard-0-attempt-1",
                "weekly-test-duration-shard-2-attempt-1",
            ),
            "outside the expected range",
        ),
    ),
)
def test_merge_junit_reports_rejects_incomplete_or_ambiguous_shards(
    tmp_path: Path,
    directory_names: tuple[str, ...],
    message: str,
) -> None:
    input_directory = tmp_path / "reports"
    for index, directory_name in enumerate(directory_names):
        report_directory = input_directory / directory_name
        report_directory.mkdir(parents=True)
        root = ElementTree.Element("testsuite", name=f"shard-{index}")
        ElementTree.SubElement(
            root,
            "testcase",
            file=f"tests/test_{index}.py",
            name=f"test_{index}",
            time="0.1",
        )
        ElementTree.ElementTree(root).write(
            report_directory / "pytest-report.xml", encoding="utf-8"
        )

    with pytest.raises(JUnitMergeError, match=message):
        merge_junit_reports(input_directory, tmp_path / "merged.xml", expected_shards=2)


def test_merge_junit_reports_rejects_malformed_and_duplicate_testcases(
    tmp_path: Path,
) -> None:
    input_directory = tmp_path / "reports"
    first = _write_report(
        input_directory,
        0,
        file_name="tests/test_duplicate.py",
        test_name="test_same",
    )
    second = _write_report(
        input_directory,
        1,
        file_name="tests/test_duplicate.py",
        test_name="test_same",
    )
    with pytest.raises(JUnitMergeError, match="duplicate JUnit testcase"):
        merge_junit_reports(input_directory, tmp_path / "merged.xml", expected_shards=2)

    second.write_text("<testsuites>", encoding="utf-8")
    with pytest.raises(JUnitMergeError, match="unable to parse JUnit report"):
        merge_junit_reports(input_directory, tmp_path / "merged.xml", expected_shards=2)

    first.unlink()
    second.unlink()


def test_merge_junit_reports_rejects_empty_reports(tmp_path: Path) -> None:
    input_directory = tmp_path / "reports"
    for shard_id in (0, 1):
        report_directory = input_directory / f"shard-{shard_id}"
        report_directory.mkdir(parents=True)
        ElementTree.ElementTree(ElementTree.Element("testsuite")).write(
            report_directory / "pytest-report.xml", encoding="utf-8"
        )

    with pytest.raises(JUnitMergeError, match="no testcase elements"):
        merge_junit_reports(input_directory, tmp_path / "merged.xml", expected_shards=2)


def _mixed_attempts(input_directory: Path) -> None:
    """Shard 1 was re-run twice after shard 0 had already passed."""

    for shard_id, attempt, name in (
        (0, 1, "test_shard_0"),
        (1, 1, "test_first_try"),
        (1, 2, "test_second_try"),
        (1, 10, "test_newest_try"),
    ):
        _write_report(
            input_directory,
            shard_id,
            file_name=f"tests/test_{shard_id}.py",
            test_name=name,
            suffix=f"attempt-{attempt}",
        )


def test_merge_uses_the_newest_attempt_of_each_shard_after_a_partial_rerun(
    tmp_path: Path,
) -> None:
    input_directory = tmp_path / "reports"
    _mixed_attempts(input_directory)
    output = tmp_path / "pytest-report.xml"

    status = main(
        [
            "--input",
            str(input_directory),
            "--output",
            str(output),
            "--expected-shards",
            "2",
            "--run-attempt",
            "10",
        ]
    )

    assert status == 0
    root = DefusedElementTree.parse(output).getroot()
    assert [testcase.get("name") for testcase in root.iter("testcase")] == [
        "test_shard_0",
        "test_newest_try",
    ]


def test_merge_without_a_run_attempt_rejects_mixed_attempts(tmp_path: Path) -> None:
    input_directory = tmp_path / "reports"
    _mixed_attempts(input_directory)

    with pytest.raises(JUnitMergeError, match="expected exactly 2"):
        merge_junit_reports(input_directory, tmp_path / "merged.xml", expected_shards=2)


@pytest.mark.parametrize(
    ("run_attempt", "extra", "message"),
    [
        (0, None, "run attempt must be a positive integer"),
        (9, None, "comes from a later run attempt"),
        (10, "weekly-test-duration-shard-1", "not inside an attempt artifact"),
        (10, "shard-1-attempt-0", "not inside an attempt artifact"),
        (10, "shard-1-attempt-1/nested", "not inside an attempt artifact"),
        (10, "other-shard-1-attempt-1", "expected exactly 2 JUnit shard reports"),
    ],
)
def test_merge_rejects_untrustworthy_attempt_artifacts(
    tmp_path: Path, run_attempt: int, extra: str | None, message: str
) -> None:
    input_directory = tmp_path / "reports"
    _mixed_attempts(input_directory)
    if extra is not None:
        (input_directory / extra).mkdir(parents=True)
        (input_directory / extra / "pytest-report.xml").write_text(
            "<testsuite />", encoding="utf-8"
        )

    with pytest.raises(JUnitMergeError, match=message):
        merge_junit_reports(
            input_directory,
            tmp_path / "merged.xml",
            expected_shards=2,
            run_attempt=run_attempt,
        )
    assert not (tmp_path / "merged.xml").exists()


def test_merge_never_falls_back_to_an_older_attempt(tmp_path: Path) -> None:
    input_directory = tmp_path / "reports"
    _mixed_attempts(input_directory)
    newest = input_directory / "weekly-test-duration-shard-1-attempt-10"
    (newest / "pytest-report.xml").write_text("<testsuites>", encoding="utf-8")

    with pytest.raises(JUnitMergeError, match="unable to parse JUnit report"):
        merge_junit_reports(
            input_directory,
            tmp_path / "merged.xml",
            expected_shards=2,
            run_attempt=10,
        )
