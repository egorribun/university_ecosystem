"""Schema contract for the file-processor ProcessResult payload.

No HTTP callback handler or callback Pydantic model exists in ``app/`` because
``services/file-processor`` returns ``ProcessResult`` directly from Temporal's
``FileProcessingWorkflow`` rather than posting an HTTP callback.  This module
checks the real Go ``ProcessResult`` struct in ``workflow.go`` against a strict
Pydantic model so field renames or ``omitempty`` drift fail immediately on
every platform.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW_GO = (
    ROOT / "services" / "file-processor" / "internal" / "workflow" / "workflow.go"
)

_SAMPLE_JOB_ID = "a1b2c3d4-e5f6-7890-abcd-ef1234567890"
_SAMPLE_DEST_KEY = "uploads/processed/resized_image.jpg"
_SAMPLE_DURATION_MS = 423


class ProcessResultContract(BaseModel):
    """Strict mirror of the Go ``workflow.ProcessResult`` JSON shape."""

    model_config = ConfigDict(extra="forbid", strict=True)

    job_id: str = Field(min_length=1)
    success: bool
    dest_key: str | None = None
    error: str | None = None
    duration_ms: int = Field(ge=0)

    @model_validator(mode="after")
    def _validate_outcome_fields(self) -> ProcessResultContract:
        if self.success:
            if self.error is not None:
                raise ValueError("error must be omitted when success is true")
        else:
            if self.dest_key is not None:
                raise ValueError("dest_key must be omitted when success is false")
            if not self.error:
                raise ValueError("error must be a non-empty string on failure")
        return self


def _parse_go_struct_json_fields(
    source: str, struct_name: str
) -> dict[str, tuple[str, bool]]:
    block_match = re.search(
        rf"(?ms)^type\s+{re.escape(struct_name)}\s+struct\s*\{{(.*?)^\}}",
        source,
    )
    assert block_match is not None, f"Go struct {struct_name} not found"
    fields: dict[str, tuple[str, bool]] = {}
    for raw_line in block_match.group(1).splitlines():
        line = raw_line.split("//", 1)[0].strip()
        if not line:
            continue
        field_match = re.match(
            r"^[A-Za-z_][A-Za-z0-9_]*\s+(.+?)\s+`[^`]*json:\"([^\"]+)\"[^`]*`$",
            line,
        )
        assert field_match is not None, f"Unexpected Go field declaration: {line!r}"
        go_type = re.sub(r"\s+", "", field_match.group(1))
        tag_parts = field_match.group(2).split(",")
        fields[tag_parts[0]] = (go_type, "omitempty" in tag_parts[1:])
    return fields


def _assert_process_result_struct_matches_model(source: str) -> None:
    expected_tags: dict[str, tuple[str, bool]] = {
        "job_id": ("string", False),
        "success": ("bool", False),
        "dest_key": ("string", True),
        "error": ("string", True),
        "duration_ms": ("int64", False),
    }
    parsed = _parse_go_struct_json_fields(source, "ProcessResult")
    assert parsed == expected_tags
    assert set(ProcessResultContract.model_fields) == set(parsed)


def test_go_process_result_struct_matches_contract_model() -> None:
    source = WORKFLOW_GO.read_text(encoding="utf-8")
    _assert_process_result_struct_matches_model(source)


def test_process_result_success_payload_validates() -> None:
    parsed = ProcessResultContract.model_validate_json(
        '{"job_id": "'
        + _SAMPLE_JOB_ID
        + '", "success": true, "dest_key": "'
        + _SAMPLE_DEST_KEY
        + '", "duration_ms": '
        + str(_SAMPLE_DURATION_MS)
        + "}"
    )
    assert parsed.job_id == _SAMPLE_JOB_ID
    assert parsed.success is True
    assert parsed.dest_key == _SAMPLE_DEST_KEY
    assert parsed.error is None
    assert parsed.duration_ms == _SAMPLE_DURATION_MS


@pytest.mark.parametrize(
    ("error_message", "duration_ms"),
    [
        ("image decode failed: unexpected EOF", _SAMPLE_DURATION_MS),
        (
            "file size 104857601 bytes exceeds the maximum limit of 104857600 bytes",
            12,
        ),
        ("malware detected: Eicar-Signature", 85),
    ],
)
def test_process_result_failure_payloads_validate(
    error_message: str, duration_ms: int
) -> None:
    parsed = ProcessResultContract.model_validate(
        {
            "job_id": _SAMPLE_JOB_ID,
            "success": False,
            "error": error_message,
            "duration_ms": duration_ms,
        }
    )
    assert parsed.success is False
    assert parsed.dest_key is None
    assert parsed.error == error_message
    assert parsed.duration_ms == duration_ms


@pytest.mark.parametrize(
    "payload",
    [
        {
            "jobId": _SAMPLE_JOB_ID,
            "success": True,
            "dest_key": _SAMPLE_DEST_KEY,
            "duration_ms": 1,
        },
        {
            "job_id": _SAMPLE_JOB_ID,
            "success": True,
            "dest_key": _SAMPLE_DEST_KEY,
            "durationMs": 1,
        },
        {"job_id": "", "success": True, "dest_key": _SAMPLE_DEST_KEY, "duration_ms": 1},
        {
            "job_id": _SAMPLE_JOB_ID,
            "success": True,
            "dest_key": _SAMPLE_DEST_KEY,
            "duration_ms": -1,
        },
        {
            "job_id": _SAMPLE_JOB_ID,
            "success": True,
            "dest_key": _SAMPLE_DEST_KEY,
            "duration_ms": True,
        },
        {"job_id": _SAMPLE_JOB_ID, "success": False, "duration_ms": 5},
        {
            "job_id": _SAMPLE_JOB_ID,
            "success": False,
            "dest_key": _SAMPLE_DEST_KEY,
            "error": "failed",
            "duration_ms": 5,
        },
    ],
)
def test_process_result_rejects_drifted_or_invalid_payloads(
    payload: dict[str, object],
) -> None:
    with pytest.raises(ValidationError):
        ProcessResultContract.model_validate(payload)


@pytest.mark.parametrize(
    "mutated_struct",
    [
        """type ProcessResult struct {
\tJobID    string `json:"jobId"`
\tSuccess  bool   `json:"success"`
\tDestKey  string `json:"dest_key,omitempty"`
\tError    string `json:"error,omitempty"`
\tDuration int64  `json:"duration_ms"`
}""",
        """type ProcessResult struct {
\tJobID    string `json:"job_id"`
\tSuccess  bool   `json:"success"`
\tDestKey  string `json:"dest_key"`
\tError    string `json:"error,omitempty"`
\tDuration int64  `json:"duration_ms"`
}""",
    ],
)
def test_struct_contract_check_rejects_tag_drift(mutated_struct: str) -> None:
    with pytest.raises(AssertionError):
        _assert_process_result_struct_matches_model(mutated_struct)
