"""The own-account operations stay marked deprecated while they exist.

The OpenAPI compatibility check lets an operation disappear only after the base
branch marks it deprecated, so a lost mark blocks the removal.
"""

import json
from pathlib import Path

from app.main import app

REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
OPERATIONS = ("/api/v1/users/me/delete", "/api/v1/users/me/export")


def test_own_account_operations_are_marked_deprecated() -> None:
    documents = [app.openapi()] + [
        json.loads((REPOSITORY_ROOT / relative).read_text(encoding="utf-8"))
        for relative in (
            "frontend/openapi.json",
            "tests/contracts/snapshots/api_openapi_v1.json",
        )
    ]

    for document in documents:
        for path in OPERATIONS:
            assert document["paths"][path]["post"].get("deprecated") is True, path
