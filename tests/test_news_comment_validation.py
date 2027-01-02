from __future__ import annotations

from uuid import UUID, uuid4

import pytest
from sqlalchemy import select

from app.api.deps import get_current_user
from app.api.news import _comment_author_name
from app.core.database import async_session
from app.models.news import News, NewsComment
from app.repositories.unit_of_work import uow_from_session
from app.services.news_service import NewsService
from tests.conftest import install_dishka_override
from tests.fixtures.auth.auth_fixtures import create_access_token


@pytest.fixture
async def comment_context(app, db_session, user_factory):
    user = await user_factory()
    article = News(title="Comment validation", content="Synthetic article")
    db_session.add(article)
    await db_session.flush()
    comment = NewsComment(news_id=article.id, user_id=user.id, content="Original")
    db_session.add(comment)
    await db_session.commit()
    service = NewsService(uow_from_session(db_session))
    install_dishka_override(app, NewsService=service)
    app.dependency_overrides[get_current_user] = lambda: user
    return user, article.id, comment.id


@pytest.mark.parametrize("operation", ["create", "update"])
@pytest.mark.parametrize(
    "full_name", [None, "", "   ", "Named Student", " Named Student "]
)
async def test_comment_mutation_returns_non_null_display_name(
    async_client, db_session, comment_context, operation, full_name
):
    user, article_id, comment_id = comment_context
    user.profile.full_name = full_name
    await db_session.commit()
    expected_name = full_name if full_name and full_name.strip() else "User"
    assert _comment_author_name(user) == expected_name
    if operation == "create":
        response = await async_client.post(
            f"/news/{article_id}/comment", json={"content": "Saved comment"}
        )
    else:
        response = await async_client.patch(
            f"/news/comments/{comment_id}", json={"content": "Saved comment"}
        )
    assert response.status_code == 200
    assert response.json()["user_name"] == ((full_name or "").strip() or "User")
    async with async_session() as observer:
        comments = list(
            await observer.scalars(
                select(NewsComment).where(NewsComment.news_id == article_id)
            )
        )
        assert len(comments) == (2 if operation == "create" else 1)
        assert sum(row.content == "Saved comment" for row in comments) == 1


@pytest.mark.parametrize("operation", ["create", "update"])
async def test_comment_mutation_hides_email_when_profile_missing(
    async_client, db_session, comment_context, operation
):
    user, article_id, comment_id = comment_context
    user.profile = None
    await db_session.commit()
    if operation == "create":
        response = await async_client.post(
            f"/news/{article_id}/comment", json={"content": "Saved comment"}
        )
    else:
        response = await async_client.patch(
            f"/news/comments/{comment_id}", json={"content": "Saved comment"}
        )
    assert response.status_code == 200
    assert response.json()["user_name"] == "User"
    assert user.email not in response.json()["user_name"]


@pytest.mark.parametrize("operation", ["create", "update"])
@pytest.mark.parametrize(
    "content",
    ["   ", "\x00\x01\x7f", "\x08\x0b\x0c\x1f"],
    ids=["whitespace", "null-and-controls", "vertical-controls"],
)
async def test_comment_mutation_rejects_empty_cleaned_content_without_write(
    async_client, comment_context, operation, content
):
    """Comments are plain text: only whitespace and control characters are dropped."""
    _, article_id, comment_id = comment_context
    headers = {"Accept-Language": "en"}
    if operation == "create":
        response = await async_client.post(
            f"/news/{article_id}/comment", json={"content": content}, headers=headers
        )
    else:
        response = await async_client.patch(
            f"/news/comments/{comment_id}", json={"content": content}, headers=headers
        )
    expected_status = 422 if operation == "update" and content == "   " else 400
    assert response.status_code == expected_status
    if expected_status == 400:
        assert response.json()["detail"] == "A required field is empty"
    else:
        error = response.json()["detail"][0]
        assert error["loc"] == ["body", "content"]
        assert error["type"] == "string_too_short"
    async with async_session() as observer:
        comments = list(
            await observer.scalars(
                select(NewsComment).where(NewsComment.news_id == article_id)
            )
        )
        assert len(comments) == 1
        assert comments[0].content == "Original"


@pytest.mark.parametrize("operation", ["create", "update"])
@pytest.mark.parametrize(
    "content",
    [
        '<strong onclick="synthetic()">Safe</strong>',
        "<script></script>",
        "<!-- literal comment -->",
        "if x<y and y>z then ok",
        "Cats <and> Dogs & Co, R&D, Q&A",
        "line one\nline two\ttabbed",
    ],
    ids=[
        "markup",
        "script-tag",
        "html-comment",
        "angle-brackets",
        "ampersands",
        "newline",
    ],
)
async def test_comment_mutation_stores_markup_as_literal_text(
    async_client, comment_context, operation, content
):
    """The SPA renders comments as text nodes, so the stored text must be verbatim."""
    _, article_id, comment_id = comment_context
    payload = {"content": content}
    if operation == "create":
        response = await async_client.post(f"/news/{article_id}/comment", json=payload)
    else:
        response = await async_client.patch(
            f"/news/comments/{comment_id}", json=payload
        )
    assert response.status_code == 200
    assert response.json()["content"] == content
    async with async_session() as observer:
        persisted = await observer.get(NewsComment, UUID(response.json()["id"]))
        assert persisted is not None
        assert persisted.content == content
    listing = await async_client.get(f"/news/{article_id}/interactions")
    assert listing.status_code == 200
    assert content in [comment["content"] for comment in listing.json()["comments"]]


@pytest.mark.parametrize("operation", ["create", "update"])
@pytest.mark.parametrize("length", [1000, 1001])
async def test_comment_mutation_keeps_length_limit(
    async_client, comment_context, operation, length
):
    _, article_id, comment_id = comment_context
    payload = {"content": "x" * length}
    if operation == "create":
        response = await async_client.post(f"/news/{article_id}/comment", json=payload)
    else:
        response = await async_client.patch(
            f"/news/comments/{comment_id}", json=payload
        )
    assert response.status_code == (200 if length == 1000 else 422)


async def _sign_in(async_client, db_session, user) -> None:
    """Sign in with a real token, so the request loads its own account."""
    token, _ = await create_access_token(str(user.id), db_session)
    async_client.headers["Authorization"] = f"Bearer {token}"


async def _add_foreign_comment(db_session, author) -> UUID:
    article = News(title="Comment moderation", content="Synthetic article")
    db_session.add(article)
    await db_session.flush()
    comment = NewsComment(news_id=article.id, user_id=author.id, content="Original")
    db_session.add(comment)
    await db_session.commit()
    return comment.id


@pytest.mark.parametrize(
    "role,status,kept", [("admin", 200, False), ("student", 403, True)]
)
async def test_deleting_a_foreign_comment_uses_the_account_of_the_request(
    async_client, db_session, user_factory, role, status, kept
):
    """The refused owner check must leave the signed-in account readable.

    The account and the service share the session of the request. A rollback
    expires the account, and the administrator check that follows reads it.
    """
    comment_id = await _add_foreign_comment(db_session, await user_factory())
    await _sign_in(async_client, db_session, await user_factory(role=role))

    response = await async_client.delete(f"/news/comments/{comment_id}")

    assert response.status_code == status
    async with async_session() as observer:
        assert (await observer.get(NewsComment, comment_id) is not None) is kept


async def test_deleting_a_missing_comment_answers_not_found(
    async_client, db_session, user_factory
):
    await _sign_in(async_client, db_session, await user_factory(role="admin"))

    response = await async_client.delete(f"/news/comments/{uuid4()}")

    assert response.status_code == 404
