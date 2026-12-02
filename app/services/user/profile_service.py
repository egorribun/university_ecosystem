from __future__ import annotations

import uuid
from typing import TYPE_CHECKING, cast

from fastapi import Request

from app.api.validation import raise_validation_error
from app.auth import mfa
from app.auth.relationships import sync_group_participant
from app.core.exceptions.domain import EntityNotFound, PermissionDenied
from app.core.localization import resolve_locale, translate
from app.core.logging import get_logger
from app.core.protocols import UserLike, extract_user_id
from app.models.enums import UserRole
from app.repositories.unit_of_work import UnitOfWork
from app.schemas import schemas
from app.schemas.dtos import UserAuthDTO, UserDTO
from app.services.audit_service import AuditService, SecurityEvent, auditable
from app.services.auth_service import attach_pending_email
from app.services.notification_service import NotificationService
from app.services.user.logic import update_user_attributes

if TYPE_CHECKING:
    from app.models import User

logger = get_logger(__name__)

_MIN_NON_ADMIN_NAME_QUERY_LENGTH = 2


class UserProfileService:
    def __init__(
        self,
        uow: UnitOfWork,
        audit: AuditService,
        notifications: NotificationService,
    ) -> None:
        self.uow = uow
        self.repo = uow.users
        self.audit = audit
        self.notifications = notifications

    async def get_pending_email(self, user_id: uuid.UUID | str) -> str | None:
        """Read the active request without mutating the authenticated user."""
        pending = await self.uow.auth.get_active_email_change_request(user_id)
        return pending.new_email if pending else None

    async def get_user_by_id(self, user_id: uuid.UUID | str) -> UserDTO | None:
        return await self.repo.get(user_id)

    async def get_user_by_email(self, email: str) -> UserDTO | None:
        return await self.repo.get_by_email(email)

    async def get_auth_user_by_email(self, email: str) -> UserAuthDTO | None:
        return await self.repo.get_auth_by_email(email)

    async def get_auth_user_by_id(self, user_id: uuid.UUID | str) -> UserAuthDTO | None:
        return await self.repo.get_auth_by_id(user_id)

    @auditable(SecurityEvent.USER_PROFILE_UPDATE, user_id_param="user")
    async def update_user_profile(
        self,
        user: UserLike,
        data: schemas.UserProfileUpdate,
        request: Request,
    ) -> UserDTO:
        """Update current user profile (self-update)."""
        payload = data.model_dump(exclude_unset=True)

        # Fetch ORM user WITH child relations eager-loaded + row-locked. The
        # eager-load is required: update_user_attributes() decides INSERT-vs-
        # UPDATE on profile/preferences/education_path via `if not user.<child>`,
        # but those relationships are lazy="noload" so a bare _get_orm() reads
        # them as None even when a row exists -> duplicate INSERT -> UNIQUE
        # violation (the W185 noload twin-bug).
        # Handle UserLike (could be ID, DTO or ORM)
        user_identity = extract_user_id(user)
        db_user = await self.repo.get_orm_for_update_with_relations(user_identity)
        if not db_user:
            raise EntityNotFound("User", user_identity)

        # Apply nested updates
        update_user_attributes(db_user, payload)

        self.repo.add(db_user)
        async with self.uow:
            await self.uow.commit()

        # Convert back to DTO
        updated_user = self.repo._to_dto(db_user)
        # Attach pending email if any
        updated_user = cast(
            UserDTO, await attach_pending_email(self.repo.db, updated_user)
        )

        return updated_user

    async def get_users(
        self,
        request: Request,
        current_user: UserDTO | None = None,
        filters: schemas.UserSearchFilter | None = None,
    ) -> list[UserDTO]:
        filters = filters or schemas.UserSearchFilter()

        # `search` is the legacy public query parameter used by existing clients.
        # Normalize it into the repository's sole supported name filter before
        # authorization so an unsupported or whitespace-only filter can never
        # turn a non-admin request into an unfiltered directory listing.
        name_query = filters.full_name
        if name_query is None or not name_query.strip():
            name_query = filters.search
        name_query = (name_query.strip() or None) if name_query else None

        # AUD-201: match the add-member UI's two-character minimum before
        # any repository query, including cursor-based continuation requests.
        if (
            current_user
            and current_user.role != "admin"
            and (
                name_query is None or len(name_query) < _MIN_NON_ADMIN_NAME_QUERY_LENGTH
            )
        ):
            raise PermissionDenied()

        filters.full_name = name_query
        filters.search = None
        return await self.repo.list_users(filters=filters)

    @auditable(SecurityEvent.ADMIN_USER_MODIFY, user_id_param="user_id")
    async def admin_update_user(
        self,
        user_id: uuid.UUID | str,
        data: schemas.UserAdminUpdate,
        request: Request,
        current_user: UserDTO | User,
    ) -> UserDTO:
        if current_user.role != "admin":
            raise PermissionDenied()

        payload = data.model_dump(exclude_unset=True)
        reset_requested = bool(payload.pop("reset_mfa", False))

        # The published PATCH contract accepts null identity fields. Treat them
        # as unchanged, never as a request to clear non-null identity columns.
        # Nullable profile fields (including group_id) still retain clear semantics.
        for field in ("email", "role"):
            if field in payload and payload[field] is None:
                payload.pop(field)

        if "email" in payload and payload["email"] is not None:
            payload["email"] = str(payload["email"]).strip().lower()

        # Fetch ORM user WITH child relations eager-loaded + row-locked
        # (noload twin-bug — see update_user_profile above).
        db_user = await self.repo.get_orm_for_update_with_relations(user_id)
        if not db_user:
            raise EntityNotFound("User", user_id)

        # Global admin access is the operator-managed SpiceDB grant
        # `semester:current#admin` (ADR-008), which the backend never writes or
        # deletes. Changing the role column to or from admin here would leave it
        # disagreeing with that grant, so such changes are rejected unapplied.
        requested_role = payload.get("role")
        if (
            requested_role is not None
            and requested_role != db_user.role
            and UserRole.ADMIN in (requested_role, db_user.role)
        ):
            raise_validation_error(
                "errors.users.admin_role_change_forbidden",
                resolve_locale(request=request, user=current_user),
            )
        email_changed = "email" in payload and payload["email"] != db_user.email

        # Capture the group membership before and after the update so the
        # SpiceDB sync can run after the commit with plain values.
        old_group_id = db_user.group_id
        update_user_attributes(db_user, payload)
        new_group_id = db_user.group_id

        self.repo.add(db_user)
        await self.uow.flush()
        email_revocations: list[mfa.MfaSessionRevocation] = []
        if email_changed:
            # Like a confirmed self-service change, a new address is a security
            # boundary: advance the epoch, consume pending email-change links,
            # and revoke every session (which also consumes reset links) while
            # the User row lock above is held. Tombstones are published below,
            # before the commit.
            db_user.mfa_epoch = int(db_user.mfa_epoch or 0) + 1
            await mfa.invalidate_email_change_tokens(self.repo.db, user_id=db_user.id)
            email_revocations = await mfa.collect_mfa_session_revocations(
                self.repo.db, user_id=db_user.id
            )
        reset_stats = None

        if reset_requested:
            reset_stats = await mfa.reset_user_mfa(self.repo.db, user=db_user)

        # Build the response only after reset_user_mfa has synchronized the ORM
        # object, otherwise the admin receives the pre-reset MFA fields.
        updated_user = self.repo._to_dto(db_user)

        async with self.uow:
            if reset_requested:
                target_locale = resolve_locale(request=request, user=updated_user)
                title = translate("notifications.mfa.reset.title", locale=target_locale)
                body = translate("notifications.mfa.reset.body", locale=target_locale)
                await self.notifications.send_security_notification(
                    user_ids=[updated_user.id],
                    title=title,
                    body=body,
                )
            if email_revocations:
                await mfa.publish_mfa_session_revocations(email_revocations)
            if reset_stats is not None:
                await mfa.publish_mfa_session_revocations(
                    reset_stats.session_revocations
                )
            await self.uow.commit()

        # Best-effort SpiceDB sync after the commit; a failure never fails the update.
        await sync_group_participant(updated_user.id, old_group_id, new_group_id)

        if reset_requested:
            log_id = uuid.UUID(str(user_id)) if isinstance(user_id, str) else user_id
            self.audit.log(
                "users.mfa.reset", request, user_id=log_id, reason="admin_reset"
            )
        return updated_user
