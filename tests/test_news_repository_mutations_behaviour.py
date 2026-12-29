"""Behavioral tests for news repository locking, search, and comment labels."""

from __future__ import annotations

import uuid
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy import Uuid, update
from sqlalchemy.dialects import postgresql
from sqlalchemy.ext.asyncio import AsyncSession

import app.models as models
from app.core.tenant import set_current_tenant, tenant_id_ctx
from app.repositories import news_repository as news_repository_module
from app.repositories.news_repository import NewsRepository
from tests.helpers.fulltext_sqlite import (
    fulltext_stand_ins,
    request_tenant,
    stored_words,
)


class _RecordingSession:
    """Minimal async session stand-in that records outgoing SQL statements."""

    def __init__(self, result: Any) -> None:
        self._result = result
        self.statements: list[Any] = []

    async def execute(self, stmt: Any) -> Any:
        self.statements.append(stmt)
        return self._result


@pytest.mark.asyncio
async def test_get_orm_for_update_returns_matching_row_or_none(
    db_session: AsyncSession,
) -> None:
    target = models.News(title="Target", content="Body")
    other = models.News(title="Other", content="Other body")
    db_session.add_all([target, other])
    await db_session.flush()
    repo = NewsRepository(db_session)

    for key in (target.id, str(target.id), target.id.hex):
        found = await repo.get_orm_for_update(key)
        assert found is not None
        assert found.id == target.id
        assert found.title == "Target"

    assert await repo.get_orm_for_update(uuid.uuid4()) is None


@pytest.mark.asyncio
async def test_get_orm_for_update_refreshes_stale_identity_map_row(
    db_session: AsyncSession,
) -> None:
    news = models.News(title="Old title", content="Body")
    db_session.add(news)
    await db_session.flush()

    await db_session.execute(
        update(models.News)
        .where(models.News.id == news.id)
        .values(title="Fresh title")
        .execution_options(synchronize_session=False)
    )
    assert news.title == "Old title"

    reloaded = await NewsRepository(db_session).get_orm_for_update(news.id)

    assert reloaded is not None
    assert reloaded.id == news.id
    assert reloaded.title == "Fresh title"


@pytest.mark.asyncio
async def test_get_orm_for_update_requests_row_lock_and_casts_string_id() -> None:
    news_id = uuid.uuid4()
    expected = models.News(id=news_id, title="Locked", content="Body")
    result = MagicMock(scalar_one_or_none=MagicMock(return_value=expected))
    session = _RecordingSession(result)

    locked = await NewsRepository(session).get_orm_for_update(str(news_id))

    assert locked is expected
    assert len(session.statements) == 1
    compiled = session.statements[0].compile(dialect=postgresql.dialect())
    normalized = " ".join(str(compiled).split())
    assert "FROM news WHERE " in normalized
    assert normalized.endswith(" FOR UPDATE")
    assert list(compiled.params.values()) == [news_id]


@pytest.mark.asyncio
async def test_get_orm_for_update_rejects_invalid_string_id() -> None:
    db = AsyncMock()

    with pytest.raises(ValueError, match=r"^Invalid UUID format: 'not-a-uuid'$"):
        await NewsRepository(db).get_orm_for_update("not-a-uuid")

    db.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_search_matches_english_title_substring_only_not_english_body(
    db_session: AsyncSession,
) -> None:
    async with fulltext_stand_ins(db_session), request_tenant(db_session):
        target = models.News(
            title="Plain",
            title_en="QuasarFestival",
            content="Body",
            content_en="LambetaNote",
            **stored_words("Plain", "QuasarFestival", "Body", "LambetaNote"),
        )
        other = models.News(
            title="Other",
            title_en="Other",
            content="Body",
            content_en="Other",
            **stored_words("Other", "Other", "Body", "Other"),
        )
        db_session.add_all([target, other])
        await db_session.flush()
        repo = NewsRepository(db_session)

        hits_ru = await repo.search("uasa", english=False, limit=10)
        hits_en = await repo.search("uasa", english=True, limit=10)
        body_only_hits = await repo.search("mbeta", english=True, limit=10)

    assert [hit.id for hit in hits_ru] == [target.id]
    assert [hit.id for hit in hits_en] == [target.id]
    assert body_only_hits == []


@pytest.mark.asyncio
async def test_search_binds_tenant_filter_as_typed_uuid() -> None:
    tenant_id = uuid.UUID(int=(0xE << 124) + 7)
    result = MagicMock(all=MagicMock(return_value=[]))
    session = _RecordingSession(result)
    token = set_current_tenant(tenant_id)
    try:
        hits = await NewsRepository(session).search("rust", english=False, limit=1)
    finally:
        tenant_id_ctx.reset(token)

    assert hits == []
    assert len(session.statements) == 1
    compiled = session.statements[0].compile(dialect=postgresql.dialect())
    assert "news.tenant_id = %(" in str(compiled)
    tenant_binds = [bind for bind in compiled.binds.values() if bind.value == tenant_id]
    assert len(tenant_binds) >= 1
    assert all(
        isinstance(bind.type, Uuid)
        and bind.type.as_uuid is True
        and bind.type.native_uuid is True
        for bind in tenant_binds
    )


@pytest.mark.parametrize(
    ("full_name", "profile_missing", "unnamed_user", "expected_name"),
    [
        (None, True, "Пользователь", "Пользователь"),
        (None, False, "Пользователь", "Пользователь"),
        ("", False, "Пользователь", "Пользователь"),
        ("   ", False, "Пользователь", "Пользователь"),
        ("Visible Author", False, "Пользователь", "Visible Author"),
        ("   ", False, "", ""),
    ],
    ids=(
        "profile-row-missing",
        "null-name",
        "empty-name",
        "whitespace-name",
        "named-author",
        "empty-fallback-label",
    ),
)
@pytest.mark.asyncio
async def test_get_interactions_uses_custom_unnamed_user_for_blank_names(
    db_session: AsyncSession,
    user_factory: Any,
    full_name: str | None,
    profile_missing: bool,
    unnamed_user: str,
    expected_name: str,
) -> None:
    user = await user_factory(full_name=full_name)
    if profile_missing:
        assert user.profile is not None
        await db_session.delete(user.profile)
        await db_session.flush()

    news = models.News(title="Localized comment names", content="Body")
    db_session.add(news)
    await db_session.flush()
    repo = NewsRepository(db_session)
    await repo.create_comment(news.id, user.id, "Visible comment")

    dto = await repo.get_interactions(news.id, unnamed_user=unnamed_user)

    assert dto.comments_count == 1
    assert len(dto.comments) == 1
    assert dto.comments[0].user_id == user.id
    assert dto.comments[0].user_name == expected_name


def test_news_repository_exports_only_repository_class() -> None:
    assert news_repository_module.__all__ == ["NewsRepository"]
