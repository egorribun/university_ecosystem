"""Behaviour tests for exact localization dictionary copy."""

from __future__ import annotations

import pytest

from app.core.localization import translate


@pytest.mark.parametrize(
    ("key", "ru_text", "en_text"),
    [
        (
            "errors.edit_conflict",
            "Запись изменили, пока вы её редактировали. Ничего не сохранено",
            "This was changed while you were editing it. Nothing was saved",
        ),
        (
            "titles.edit_conflict",
            "Запись изменили",
            "Edit Conflict",
        ),
        (
            "validation.stories.cover_not_uploaded",
            "Загрузите обложку истории через форму загрузки",
            "Upload the story cover through the cover upload form",
        ),
    ],
)
def test_edit_conflict_and_story_cover_translations_match_exact_copy(
    key: str,
    ru_text: str,
    en_text: str,
) -> None:
    assert translate(key, locale="ru") == ru_text
    assert translate(key, locale="en") == en_text
