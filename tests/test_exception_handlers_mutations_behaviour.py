"""Behavioral tests for RFC 7807 edit-conflict problem details."""

from __future__ import annotations

import json

import pytest
from fastapi import Request

from app.core.exceptions.domain import EditConflict
from app.core.exceptions.handlers import domain_exception_handler
from app.core.localization import translate


@pytest.mark.asyncio
async def test_edit_conflict_handler_returns_full_problem_type_uri_and_412() -> None:
    request = Request(
        {
            "type": "http",
            "method": "PATCH",
            "path": "/news/item",
            "headers": [(b"accept-language", b"ru")],
            "query_string": b"",
        }
    )

    response = await domain_exception_handler(request, EditConflict())
    body = json.loads(bytes(response.body).decode("utf-8"))

    assert response.status_code == 412
    assert response.media_type == "application/problem+json"
    assert body["type"] == "https://api.university.edu/probs/edit-conflict"
    assert body["title"] == translate("titles.edit_conflict", locale="ru")
    assert body["detail"] == translate("errors.edit_conflict", locale="ru")
