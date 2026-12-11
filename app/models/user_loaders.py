from __future__ import annotations

from collections.abc import Iterable, Sequence
from typing import TYPE_CHECKING, Any, cast

from sqlalchemy import inspect, select
from sqlalchemy.orm import joinedload, selectinload, with_parent
from sqlalchemy.orm.attributes import set_committed_value

from app.models.users import User

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from app.schemas.dtos import UserAuthDTO, UserDTO

USER_MFA_RELATIONSHIP_NAMES: tuple[str, ...] = (
    "totp_enrollments",
    "mfa_challenges",
    "preferences",
    "spotify",
    "email_change_tokens",
    "profile",
    "education_path",
    "recovery_codes",
)

# The TOTP factor list: what step-up checks and ``/users/me`` read from a user
# that the auth resolver loaded with ``USER_AUTH_LOAD_OPTIONS``.
USER_TOTP_RELATIONSHIP_NAMES: tuple[str, ...] = ("totp_enrollments",)

# What a ``UserOut`` response built from any ORM user reads: the 1:1 children,
# the TOTP factor list and the email-change tokens behind ``pending_email``.
# Challenges never enter a response, and recovery codes are not loaded: the
# login, MFA and ``/users/me`` responses report ``recovery_codes_left`` with one
# COUNT of the unused codes (``count_remaining_recovery_codes``).
USER_OUT_RELATIONSHIP_NAMES: tuple[str, ...] = (
    "preferences",
    "spotify",
    "profile",
    "education_path",
    "totp_enrollments",
    "email_change_tokens",
)

USER_MFA_COLLECTION_OPTIONS: tuple[Any, ...] = (
    selectinload(User.totp_enrollments),
    selectinload(User.mfa_challenges),
    selectinload(User.email_change_tokens),
    selectinload(User.recovery_codes),
)

USER_MFA_LOAD_OPTIONS: tuple[Any, ...] = (
    *USER_MFA_COLLECTION_OPTIONS,
    joinedload(User.preferences),
    joinedload(User.spotify),
    joinedload(User.profile),
    joinedload(User.education_path),
)

# [NEW] Lightweight options for EVERY request (Auth only)
# We use joinedload for 1-to-1 relationships to avoid N+1 'selectin' queries
# caused by model-level defaults.
# We intentionally DO NOT load MFA collections (totp, challenges, etc.) here.
USER_AUTH_LOAD_OPTIONS: tuple[Any, ...] = (
    joinedload(User.preferences),
    joinedload(User.spotify),
    joinedload(User.profile),
    joinedload(User.education_path),
)

# PERF-W9-01: Combined auth + MFA load options — used in the auth hot-path so
# that MFA-enabled users are fully hydrated in a SINGLE round-trip instead of
# the previous 2-query pattern (base user query + conditional db.refresh).
#
# selectinload issues one IN-clause query per collection regardless of the
# number of User rows in scope — O(1) queries vs O(N) for per-row lazy loads.
# For single-user auth lookups the savings are modest (2→2 queries, but the
# second is batched with the first and returns 0 rows for non-MFA users).
# For bulk operations (e.g. presence checks) this eliminates the N+1 entirely.
#
# Eager-load MFA collections in batches so auth checks never trigger lazy loads
# on User.totp_enrollments, mfa_challenges, email_change_tokens, or recovery_codes.
USER_AUTH_WITH_MFA_OPTIONS: tuple[Any, ...] = (
    joinedload(User.preferences),
    joinedload(User.spotify),
    joinedload(User.profile),
    joinedload(User.education_path),
    selectinload(User.totp_enrollments),
    selectinload(User.mfa_challenges),
    selectinload(User.email_change_tokens),
    selectinload(User.recovery_codes),
)

# [NEW] Minimal options for list views (Admin Dashboard, Search)
# We only load the profile (for full_name) and potentially the group.
# Preferences, Education Path, Spotify, and all MFA data are omitted.
USER_LIST_LOAD_OPTIONS: tuple[Any, ...] = (joinedload(User.profile),)


async def _load_user_relationships(
    db: AsyncSession, user: User, names: Sequence[str]
) -> None:
    """Read the named relationships of ``user`` and attach them as loaded.

    The 1:1 children come back in one outer-joined row and each collection in
    its own query by ``user_id``; the user row itself is not selected again.
    ``populate_existing`` refreshes rows already in the identity map, and
    ``set_committed_value`` attaches them without marking the user dirty.
    """
    relationships = User.__mapper__.relationships
    children = [name for name in names if not relationships[name].uselist]
    collections = [name for name in names if relationships[name].uselist]
    if children:
        statement = select(
            *(relationships[name].mapper.class_ for name in children)
        ).select_from(User)
        for name in children:
            statement = statement.outerjoin(getattr(User, name))
        row = (
            await db.execute(
                statement.where(User.id == user.id).execution_options(
                    populate_existing=True
                )
            )
        ).one()
        for name, child in zip(children, row, strict=True):
            set_committed_value(user, name, child)
    for name in collections:
        result = await db.execute(
            select(relationships[name].mapper.class_)
            .where(with_parent(user, getattr(User, name)))
            .execution_options(populate_existing=True)
        )
        set_committed_value(user, name, list(result.scalars()))
    state = inspect(user)
    loaded_rels: set[str] = state.info.setdefault("_mfa_loaded_relationships", set())
    loaded_rels.update(names)


async def ensure_mfa_relationships_loaded(
    db: AsyncSession,
    user: User | UserDTO | UserAuthDTO | None,
    relationships: Iterable[str] = USER_MFA_RELATIONSHIP_NAMES,
) -> User | UserDTO | UserAuthDTO | None:
    """Load the named MFA-related relationships onto the given user instance.

    Authorization checks intentionally revalidate ``lazy="noload"``
    relationships on every call.  The historical ``_mfa_loaded`` shortcut can
    become stale when factors are enrolled or revoked while the ORM identity
    remains alive.  ``relationships`` defaults to all of
    ``USER_MFA_RELATIONSHIP_NAMES``; a caller whose user already carries some
    of them passes only what it reads, since each one costs a query.
    """

    if user is None:
        return None

    requested = frozenset(relationships)
    unknown = requested.difference(USER_MFA_RELATIONSHIP_NAMES)
    if unknown:
        raise ValueError(f"Unsupported user relationships: {sorted(unknown)}")

    try:
        state = inspect(user)
    except Exception:  # RZ-22-01-JUSTIFIED: optional dependency — inspect() fails for non-ORM objects (reviewed TD-27-04)
        # Not a SQLAlchemy model (e.g. DTO), just return as-is
        return user

    if state is None:
        return user

    mapper = getattr(state, "mapper", None)
    mapped_relationships = getattr(mapper, "relationships", None)

    def _uses_noload(name: str) -> bool:
        if mapped_relationships is None:
            return False
        relationship = mapped_relationships.get(name)
        return relationship is not None and relationship.lazy == "noload"

    # SQLAlchemy's ``noload`` strategy materializes an empty collection and does
    # not keep the attribute in ``state.unloaded``.  Sensitive MFA checks must
    # therefore load noload relationships explicitly; otherwise a confirmed
    # factor is indistinguishable from no factor and step-up authorization can
    # be bypassed.  Do not trust the historical ``_mfa_loaded`` marker here:
    # factor enrollment/revocation can mutate the database while the same ORM
    # identity remains alive, making that marker stale at the authorization
    # boundary.
    to_load = [
        name
        for name in USER_MFA_RELATIONSHIP_NAMES
        if name in requested and (name in state.unloaded or _uses_noload(name))
    ]
    if to_load:
        # ``Session.refresh`` reloads a named relationship with its mapped
        # strategy, and ``noload`` loads nothing: it returned no factors for a
        # confirmed enrollment and reset 1:1 children to ``None``.  Query the
        # rows explicitly instead; autoflush writes any pending change first.
        await _load_user_relationships(db, cast("User", user), to_load)

    # Preserve the marker for compatibility with callers that expose diagnostic
    # state.  It is deliberately not trusted as an authorization cache.
    try:
        object.__setattr__(user, "_mfa_loaded", True)
    except (TypeError, AttributeError):  # RZ-28-01
        pass  # DTO with frozen config — skip silently, overhead is minimal

    return user
