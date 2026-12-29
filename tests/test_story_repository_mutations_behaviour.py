"""Behavioural tests for the story repository module exports."""

from __future__ import annotations

from app.repositories import story_repository
from app.repositories.story_repository import StoryRepository


def test_story_repository_exports_only_repository_class() -> None:
    assert story_repository.__all__ == ["StoryRepository"]
    assert story_repository.StoryRepository is StoryRepository
    assert not hasattr(story_repository, "get_story_repository")
