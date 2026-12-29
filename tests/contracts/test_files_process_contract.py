"""Contract tests for the ``files.process`` NATS and gateway job boundary.

No backend ``files.process`` publisher exists yet; ``NatsTaskBroker`` provisions
the ``FILES_PROCESS`` stream and ``files.process`` subject, while the Go
``file-processor`` and gateway enforce the canonical job fields (without
``callback_url``) and reject unknown fields and unimplemented operations.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from app.core.nats_broker import NatsTaskBroker

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW_GO = (
    ROOT / "services" / "file-processor" / "internal" / "workflow" / "workflow.go"
)
PROCESSOR_MAIN_GO = (
    ROOT / "services" / "file-processor" / "cmd" / "file-processor" / "main.go"
)
GATEWAY_HANDLERS_GO = (
    ROOT / "services" / "gateway" / "internal" / "handlers" / "handlers.go"
)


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


def _assert_process_job_schema(workflow_source: str) -> dict[str, tuple[str, bool]]:
    fields = _parse_go_struct_json_fields(workflow_source, "ProcessJob")
    assert fields == {
        "id": ("string", False),
        "type": ("string", False),
        "source_key": ("string", False),
        "dest_key": ("string", False),
        "capability": ("string", False),
        "options": ("map[string]interface{}", False),
    }
    assert "callback_url" not in fields
    for stale_key in ("name", "args", "kwargs"):
        assert stale_key not in fields
    return fields


def _assert_gateway_sync_request_schema(handlers_source: str) -> None:
    fields = _parse_go_struct_json_fields(handlers_source, "fileProcessSyncRequest")
    assert fields == {
        "id": ("string", False),
        "type": ("string", False),
        "source_key": ("string", False),
        "dest_key": ("string", False),
        "options": ("map[string]string", False),
    }
    assert "callback_url" not in fields


def _extract_go_function_body(source: str, func_name: str) -> str:
    match = re.search(
        rf"(?ms)^func\s+{re.escape(func_name)}\([^)]*\)[^{{]*\{{(.*?)^\}}",
        source,
    )
    assert match is not None, f"Go function {func_name} not found"
    return match.group(1)


def test_python_broker_and_go_consumer_agree_on_files_process_subject() -> None:
    broker = NatsTaskBroker()
    main_source = PROCESSOR_MAIN_GO.read_text(encoding="utf-8")
    subject_match = re.search(
        r'(?m)^\s*fileProcessSubject\s*=\s*"([^"]+)"', main_source
    )
    assert subject_match is not None
    assert broker._files_process_stream_name == "FILES_PROCESS"
    assert broker._files_process_subject == subject_match.group(1)


def test_process_job_and_gateway_schemas_omit_callback_url() -> None:
    workflow_source = WORKFLOW_GO.read_text(encoding="utf-8")
    handlers_source = GATEWAY_HANDLERS_GO.read_text(encoding="utf-8")
    _assert_process_job_schema(workflow_source)
    _assert_gateway_sync_request_schema(handlers_source)


def test_go_consumer_rejects_unknown_fields_and_clears_capability() -> None:
    main_source = PROCESSOR_MAIN_GO.read_text(encoding="utf-8")
    decode_body = _extract_go_function_body(main_source, "decodeProcessJob")
    assert "var job workflow.ProcessJob" in decode_body
    assert "decoder.DisallowUnknownFields()" in decode_body
    assert "decoder.Decode(&trailing)" in decode_body

    handler_body = _extract_go_function_body(main_source, "handleFileProcessDelivery")
    assert (
        "jobcontract.Validate(job.ID, job.Type, job.SourceKey, job.DestKey, job.Options)"
        in handler_body
    )
    assert 'job.Capability = ""' in handler_body
    assert handler_body.index('job.Capability = ""') < handler_body.index(
        "executeFileProcessWorkflow("
    )


@pytest.mark.parametrize(
    "mutated_struct",
    [
        """type ProcessJob struct {
\tID          string                 `json:"id"`
\tType        string                 `json:"type"`
\tSourceKey   string                 `json:"source_key"`
\tDestKey     string                 `json:"dest_key"`
\tCapability  string                 `json:"capability"`
\tOptions     map[string]interface{} `json:"options"`
\tCallbackURL string                 `json:"callback_url"`
}""",
        """type ProcessJob struct {
\tID         string                 `json:"id"`
\tType       string                 `json:"type"`
\tSourceKey  string                 `json:"sourceKey"`
\tDestKey    string                 `json:"dest_key"`
\tCapability string                 `json:"capability"`
\tOptions    map[string]interface{} `json:"options"`
}""",
    ],
)
def test_process_job_schema_check_rejects_callback_url_and_renamed_keys(
    mutated_struct: str,
) -> None:
    with pytest.raises(AssertionError):
        _assert_process_job_schema(mutated_struct)
