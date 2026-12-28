"""Operations that the next change removes stay marked deprecated until then.

The OpenAPI compatibility check lets an operation disappear only after the base
branch marks it deprecated, so a lost mark blocks the removal. Delete this module
together with the operations.
"""

import json
from pathlib import Path

from app.main import app

REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
REMOVED_NEXT = (
    ("get", "/admin/audit"),
    ("get", "/admin/feature-flags"),
    ("get", "/api/v1/events/{event_id}/files"),
    ("get", "/api/v1/notifications/admin/dead-letter"),
    ("post", "/api/v1/notifications/admin/dead-letter/retry"),
    ("post", "/api/v1/notifications/admin/dead-letter/purge"),
)
# The versioned audit route stays: only the unprefixed copy of it goes.
KEPT = (("get", "/api/v1/admin/audit"),)


def test_operations_to_be_removed_are_marked_deprecated() -> None:
    documents = [app.openapi()] + [
        json.loads((REPOSITORY_ROOT / relative).read_text(encoding="utf-8"))
        for relative in (
            "frontend/openapi.json",
            "tests/contracts/snapshots/api_openapi_v1.json",
        )
    ]

    for document in documents:
        for method, path in REMOVED_NEXT:
            operation = document["paths"][path][method]
            assert operation.get("deprecated") is True, (method, path)
        for method, path in KEPT:
            operation = document["paths"][path][method]
            assert operation.get("deprecated") is not True, (method, path)
