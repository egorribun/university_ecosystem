"""Behavioral tests for RFC 7807 edit-conflict problem details."""

from __future__ import annotations

import json

import pytest
from fastapi import Request

from app.core.exceptions.domain import EditConflict
from app.core.exceptions.handlers import domain_exception_handler


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("language", "expected_title", "expected_detail"),
    [
        (
            "en",
            "Edit Conflict",
            "This was changed while you were editing it. Nothing was saved",
        ),
        (
            "ru",
            "Запись изменили",
            "Запись изменили, пока вы её редактировали. Ничего не сохранено",
        ),
    ],
    ids=("english", "russian"),
)
async def test_edit_conflict_handler_returns_full_problem_type_uri_and_412(
    language: str,
    expected_title: str,
    expected_detail: str,
) -> None:
    request = Request(
        {
            "type": "http",
            "method": "PATCH",
            "path": "/news/item",
            "headers": [(b"accept-language", language.encode("latin-1"))],
            "query_string": b"",
        }
    )

    response = await domain_exception_handler(request, EditConflict())
    body = json.loads(bytes(response.body).decode("utf-8"))

    assert response.status_code == 412
    assert response.media_type == "application/problem+json"
    assert body["type"] == "https://api.university.edu/probs/edit-conflict"
    assert body["title"] == expected_title
    assert body["detail"] == expected_detail
