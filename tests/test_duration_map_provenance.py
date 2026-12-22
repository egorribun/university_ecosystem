"""Provenance record of the refreshed pytest duration map."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest

from scripts.quality import duration_map_provenance

SOURCE_SHA = "0123456789abcdef" * 2 + "01234567"
_MAP = b'{"version": 1, "durations": {"tests/test_a.py": 1.5, "tests/test_b.py": 2}}\n'
_REPORT = b"<testsuite />\n"


def _arguments(
    directory: Path,
    *,
    map_bytes: bytes = _MAP,
    checked_in_bytes: bytes = b"{}\n",
    source_sha: str = SOURCE_SHA,
    run_id: str = "987",
    run_attempt: str = "1",
) -> list[str]:
    (directory / "test-durations.json").write_bytes(map_bytes)
    (directory / "checked-in.json").write_bytes(checked_in_bytes)
    (directory / "pytest-report.xml").write_bytes(_REPORT)
    return [
        "--map",
        str(directory / "test-durations.json"),
        "--checked-in",
        str(directory / "checked-in.json"),
        "--report",
        str(directory / "pytest-report.xml"),
        "--source-sha",
        source_sha,
        "--run-id",
        run_id,
        "--run-attempt",
        run_attempt,
        "--output",
        str(directory / "provenance.json"),
    ]


def _record(directory: Path) -> dict[str, object]:
    return json.loads((directory / "provenance.json").read_text(encoding="utf-8"))


def test_record_binds_the_map_to_its_run_source_and_report(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    summary = tmp_path / "summary.md"
    summary.write_text("earlier step\n", encoding="utf-8")

    status = duration_map_provenance.main(
        [*_arguments(tmp_path), "--summary", str(summary)]
    )

    assert status == 0
    digest = hashlib.sha256(_MAP).hexdigest()
    assert _record(tmp_path) == {
        "version": 1,
        "run_id": 987,
        "run_attempt": 1,
        "source_sha": SOURCE_SHA,
        "file": "test-durations.json",
        "sha256": digest,
        "junit_report_sha256": hashlib.sha256(_REPORT).hexdigest(),
        "file_count": 2,
        "differs_from_source": True,
    }
    assert b"\r" not in (tmp_path / "provenance.json").read_bytes()
    text = summary.read_text(encoding="utf-8")
    assert text.startswith("earlier step\n## Refreshed pytest duration map\n")
    assert "The map differs from the checked-in map." in text
    assert f"| Source SHA | `{SOURCE_SHA}` |" in text
    assert f"| SHA-256 of `test-durations.json` | `{digest}` |" in text
    assert "| Test files in the map | 2 |" in text
    assert digest in capsys.readouterr().out


def test_record_reports_a_map_identical_to_the_checked_in_one(tmp_path: Path) -> None:
    assert (
        duration_map_provenance.main(_arguments(tmp_path, checked_in_bytes=_MAP)) == 0
    )

    record = _record(tmp_path)
    assert record["differs_from_source"] is False
    assert "is identical to the checked-in map" in (
        duration_map_provenance.render_summary(record)
    )


@pytest.mark.parametrize(
    ("override", "message"),
    [
        ({"source_sha": SOURCE_SHA[:39]}, "full lowercase commit SHA"),
        ({"source_sha": SOURCE_SHA.upper()}, "full lowercase commit SHA"),
        ({"source_sha": f"{SOURCE_SHA}0"}, "full lowercase commit SHA"),
        ({"run_id": "0"}, "run id must be a positive integer"),
        ({"run_id": "12a"}, "run id must be a positive integer"),
        ({"run_attempt": ""}, "run attempt must be a positive integer"),
        ({"map_bytes": b"not json"}, "Expecting value"),
        ({"map_bytes": b"[]"}, "holds no file durations"),
        ({"map_bytes": b'{"version": 1}'}, "holds no file durations"),
        ({"map_bytes": b'{"durations": []}'}, "holds no file durations"),
        ({"map_bytes": b'{"durations": {}}'}, "holds no file durations"),
    ],
)
def test_record_rejects_untrustworthy_input(
    tmp_path: Path, override: dict[str, object], message: str
) -> None:
    with pytest.raises(SystemExit, match=message):
        duration_map_provenance.main(_arguments(tmp_path, **override))

    assert not (tmp_path / "provenance.json").exists()


def test_record_requires_the_junit_report(tmp_path: Path) -> None:
    arguments = _arguments(tmp_path)
    (tmp_path / "pytest-report.xml").unlink()

    with pytest.raises(SystemExit, match="cannot record duration map provenance"):
        duration_map_provenance.main(arguments)

    assert not (tmp_path / "provenance.json").exists()
