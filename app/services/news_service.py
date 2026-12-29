import uuid
from datetime import datetime

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm.exc import StaleDataError

from app.core.logging import get_logger
from app.repositories.unit_of_work import UnitOfWork
from app.schemas import schemas
from app.schemas.dtos import (
    NewsCommentDTO,
    NewsDTO,
    NewsInteractionsDTO,
    NewsListingDTO,
)
from app.services.news_media import canonical_news_image_key
from app.utils.edit_version import edit_needs_write, edit_version

logger = get_logger(__name__)


class NewsImageOwnershipError(PermissionError):
    """The requested image is not a canonical upload owned by this actor."""


class NewsService:
    def __init__(self, uow: UnitOfWork):
        self.uow = uow
        self.repo = uow.news

    async def list_news(
        self,
        *,
        limit: int = 20,
        cursor: str | None = None,
        current_user_id: uuid.UUID | None = None,
        locale: str = "ru",
    ) -> schemas.PaginatedNews:
        from app.utils.pagination import (
            InvalidCursorError,
            decode_datetime_cursor,
            decode_ranked_datetime_cursor,
            encode_datetime_cursor,
        )

        # A cursor with a relevance score (``r1:``) names a time and an id too;
        # this list is ordered by those alone.
        decoded_cursor: tuple[datetime, str] | None = None
        if cursor:
            ranked = decode_ranked_datetime_cursor(cursor)
            decoded = ranked[:2] if ranked else decode_datetime_cursor(cursor)
            if not decoded:
                raise InvalidCursorError("Invalid pagination cursor")
            try:
                dt, id_str = decoded
            except (ValueError, TypeError) as exc:
                raise InvalidCursorError("Invalid pagination cursor") from exc
            decoded_cursor = (dt, id_str)

        # Fetch limit + 1 to determine has_more
        results = await self.repo.list_news(
            limit=limit + 1,
            cursor=decoded_cursor,
            current_user_id=current_user_id,
        )

        has_more = len(results) > limit
        items_to_process = results[:limit]

        output = []
        for item in items_to_process:
            # item is NewsListingDTO
            output.append(self.serialize_news_listing(item, locale))

        next_cursor = None
        if has_more and items_to_process:
            last_item = items_to_process[-1]
            next_cursor = encode_datetime_cursor(
                last_item.news.created_at, str(last_item.news.id)
            )

        return schemas.PaginatedNews(
            items=output,
            has_more=has_more,
            next_cursor=next_cursor,
        )

    async def register_uploaded_image(
        self, storage_url: str, *, owner_user_id: uuid.UUID
    ) -> None:
        """Persist actor ownership for the URL returned by the upload helper."""
        if canonical_news_image_key(storage_url) is None:
            raise NewsImageOwnershipError("news_image_not_owned")
        async with self.uow:
            await self.repo.register_news_media_asset(storage_url, owner_user_id)
            await self.uow.commit()

    async def create_news(
        self,
        data: schemas.NewsCreate,
        *,
        locale: str | None = None,
        owner_user_id: uuid.UUID | None = None,
    ) -> NewsDTO:
        values = data.model_dump()
        image_url = values.get("image_url")
        if image_url is not None:
            if owner_user_id is None or canonical_news_image_key(image_url) is None:
                raise NewsImageOwnershipError("news_image_not_owned")

        async with self.uow:
            if locale is None:
                news = await self.repo.create(values)
            else:
                news = await self.repo.create(values, locale=locale)
            if image_url is not None:
                assert owner_user_id is not None  # noqa: S101
                claimed = await self.repo.claim_news_media_asset(
                    image_url,
                    owner_user_id=owner_user_id,
                    news_id=news.id,
                )
                if not claimed:
                    raise NewsImageOwnershipError("news_image_not_owned")
            await self.uow.commit()
        return news

    async def toggle_like(self, news_id: uuid.UUID, user_id: uuid.UUID) -> bool:
        async with self.uow:
            try:
                liked = await self.repo.toggle_like(news_id, user_id)
                await self.uow.commit()
            except IntegrityError as exc:
                await self.uow.rollback()
                if await self.repo.get(news_id) is None:
                    raise LookupError("news_not_found") from exc
                raise
        return bool(liked)

    async def get_news_item(self, news_id: uuid.UUID) -> NewsDTO | None:
        return await self.repo.get(news_id)

    async def update_news(
        self,
        news_id: uuid.UUID,
        data: schemas.NewsUpdate,
        *,
        owner_user_id: uuid.UUID | None = None,
        if_match: str | None = None,
    ) -> NewsDTO:
        async with self.uow:
            news = await self.repo.get_orm_for_update(news_id)
            if not news:
                raise ValueError("news_not_found")

            updates = data.model_dump(exclude_unset=True)
            if not edit_needs_write(
                news, schemas.NewsUpdate.model_fields, updates, if_match
            ):
                stored = NewsDTO.model_validate(news)
                await self.uow.commit()  # Release the row lock.
                return stored

            requested_image_url = updates.get("image_url")
            image_changed = (
                "image_url" in updates and requested_image_url != news.image_url
            )
            if image_changed:
                if requested_image_url is not None:
                    if (
                        owner_user_id is None
                        or canonical_news_image_key(requested_image_url) is None
                    ):
                        raise NewsImageOwnershipError("news_image_not_owned")

                claimed = await self.repo.replace_news_media_asset(
                    requested_image_url,
                    owner_user_id=owner_user_id,
                    news_id=news_id,
                )
                if not claimed:
                    raise NewsImageOwnershipError("news_image_not_owned")

            updated_news = await self.repo.update(news_id, updates)
            assert updated_news is not None  # noqa: S101
            await self.uow.commit()

        # News image keys are shared and contain no verifiable news owner.
        # Retain replaced/legacy objects instead of unlinking an arbitrary URL.

        return updated_news

    async def delete_news(self, news_id: uuid.UUID) -> bool:
        news = await self.repo.get(news_id)
        if not news:
            return False

        if not await self.repo.delete(news_id):
            return False
        async with self.uow:
            await self.uow.commit()

        # The legacy news_images key has no news-specific ownership proof.
        # Retain the object until uploads carry a verifiable owner key.
        return True

    async def create_comment(
        self,
        news_id: uuid.UUID,
        user_id: uuid.UUID,
        content: str,
        *,
        locale: str | None = None,
    ) -> NewsCommentDTO:
        async with self.uow:
            try:
                comment = await self.repo.create_comment(
                    news_id, user_id, content, locale=locale
                )
                result = NewsCommentDTO.model_validate(comment)
                await self.uow.commit()
            except IntegrityError as exc:
                await self.uow.rollback()
                if await self.repo.get(news_id) is None:
                    raise LookupError("news_not_found") from exc
                raise
        return result

    async def update_comment(
        self, comment_id: uuid.UUID, user_id: uuid.UUID, content: str
    ) -> NewsCommentDTO:
        async with self.uow:
            comment_obj = await self.repo.get_comment(comment_id)
            if not comment_obj:
                raise LookupError("comment_not_found")
            if comment_obj.user_id != user_id:
                raise PermissionError("forbidden")
            try:
                updated = await self.repo.update_comment(comment_obj, content)
                result = NewsCommentDTO.model_validate(updated)
                await self.uow.commit()
            except (IntegrityError, StaleDataError) as exc:
                await self.uow.rollback()
                if await self.repo.get_comment(comment_id) is None:
                    raise LookupError("comment_not_found") from exc
                raise
        return result

    async def delete_comment(
        self, comment_id: uuid.UUID, user_id: uuid.UUID, is_admin: bool = False
    ) -> None:
        async with self.uow:
            comment = await self.repo.get_comment(comment_id)
            if not comment:
                raise LookupError("comment_not_found")
            if comment.user_id != user_id and not is_admin:
                raise PermissionError("forbidden")
            try:
                await self.repo.delete_comment(comment)
                await self.uow.commit()
            except (IntegrityError, StaleDataError) as exc:
                await self.uow.rollback()
                if await self.repo.get_comment(comment_id) is None:
                    raise LookupError("comment_not_found") from exc
                raise

    async def get_interactions(
        self,
        news_id: uuid.UUID,
        user_id: uuid.UUID | None = None,
        limit: int = 50,
        offset: int = 0,
        cursor: tuple[datetime, uuid.UUID] | None = None,
        unnamed_user: str = "User",
    ) -> NewsInteractionsDTO:
        return await self.repo.get_interactions(
            news_id,
            user_id,
            limit=limit,
            offset=offset,
            cursor=cursor,
            unnamed_user=unnamed_user,
        )

    def serialize_news(
        self, record: NewsDTO | schemas.NewsOut, locale: str
    ) -> schemas.NewsOut:
        # Logic from API _serialize_news
        from app.core.localization import localized_text, normalize_locale

        model_out = (
            record
            if isinstance(record, schemas.NewsOut)
            else schemas.NewsOut.model_validate(record)
        )
        data = model_out.model_dump()
        # An already serialized record holds localized text: keep its version.
        data["version"] = model_out.version or edit_version(
            model_out, schemas.NewsUpdate.model_fields
        )
        normalized_locale = normalize_locale(locale)

        data["title"] = (
            localized_text(
                normalized_locale, ru=data.get("title"), en=data.get("title_en")
            )
            or ""
        )

        data["content"] = (
            localized_text(
                normalized_locale, ru=data.get("content"), en=data.get("content_en")
            )
            or ""
        )

        data["likes_count"] = getattr(record, "likes_count", 0)
        data["comments_count"] = getattr(record, "comments_count", 0)
        data["is_liked"] = getattr(record, "is_liked", False)

        return schemas.NewsOut.model_validate(data)

    def serialize_news_listing(
        self, listing: NewsListingDTO, locale: str
    ) -> schemas.NewsOut:
        from app.core.localization import localized_text, normalize_locale

        model_out = schemas.NewsOut.model_validate(listing.news)
        data = model_out.model_dump()
        data["version"] = edit_version(model_out, schemas.NewsUpdate.model_fields)
        normalized_locale = normalize_locale(locale)

        data["title"] = (
            localized_text(
                normalized_locale, ru=data.get("title"), en=data.get("title_en")
            )
            or ""
        )

        data["content"] = (
            localized_text(
                normalized_locale, ru=data.get("content"), en=data.get("content_en")
            )
            or ""
        )

        data["likes_count"] = listing.likes_count
        data["comments_count"] = listing.comments_count
        data["is_liked"] = listing.is_liked

        return schemas.NewsOut.model_validate(data)
