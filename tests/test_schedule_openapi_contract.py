"""The schedule update conflict is represented in all public API artifacts."""

import json
from pathlib import Path

from app.main import app

ROOT = Path(__file__).resolve().parents[1]
PATH = "/api/v1/schedule/{id}"


def test_schedule_update_documents_the_localized_conflict_problem() -> None:
    responses = app.openapi()["paths"][PATH]["patch"]["responses"]
    conflict = responses["409"]
    assert "localized" in conflict["description"].lower()
    schema = conflict["content"]["application/problem+json"]["schema"]
    assert set(schema["required"]) == {
        "type",
        "title",
        "status",
        "detail",
        "instance",
        "trace_id",
    }
    assert schema["properties"]["status"]["const"] == 409
    assert schema["properties"]["detail"]["type"] == "string"
    assert "422" in responses


def test_schedule_update_conflict_artifacts_match_the_live_schema() -> None:
    expected = app.openapi()["paths"][PATH]["patch"]["responses"]["409"]
    for artifact in (
        "frontend/openapi.json",
        "tests/contracts/snapshots/api_openapi_v1.json",
    ):
        schema = json.loads((ROOT / artifact).read_text(encoding="utf-8"))
        assert schema["paths"][PATH]["patch"]["responses"]["409"] == expected

    generated = (ROOT / "frontend/src/api/generated/types.gen.ts").read_text(
        encoding="utf-8"
    )
    errors = generated.split(
        "export type UpdateScheduleApiV1ScheduleIdPatchErrors = {", 1
    )[1].split("export type UpdateScheduleApiV1ScheduleIdPatchError =", 1)[0]
    assert "  409: {" in errors
    assert "    detail: string" in errors
    assert "    status: 409" in errors


def test_schedule_lessons_document_their_creator_in_all_artifacts() -> None:
    expected = app.openapi()["components"]["schemas"]["ScheduleOut"]["properties"][
        "creator_id"
    ]
    assert expected == {
        "anyOf": [{"type": "string", "format": "uuid"}, {"type": "null"}],
        "title": "Creator Id",
    }
    for artifact in (
        "frontend/openapi.json",
        "tests/contracts/snapshots/api_openapi_v1.json",
    ):
        schema = json.loads((ROOT / artifact).read_text(encoding="utf-8"))
        properties = schema["components"]["schemas"]["ScheduleOut"]["properties"]
        assert properties["creator_id"] == expected

    generated = (ROOT / "frontend/src/api/generated/types.gen.ts").read_text(
        encoding="utf-8"
    )
    lesson = generated.split("export type ScheduleOut = {", 1)[1].split("\n}\n", 1)[0]
    assert "  creator_id?: string | null" in lesson
