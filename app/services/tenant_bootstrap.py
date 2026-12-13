"""Provision the single-organization MVP tenant (ADR-053 operator step).

The API never creates, reactivates or adopts a tenant. Without the row named by
``MVP_TENANT_ID`` nobody can register or log in, so the migrations service runs
``python -m app.services.tenant_bootstrap`` under the migrator login right after
Alembic and partition maintenance. The step is idempotent: an existing active row
is left untouched, so a restart or ``run --rm migrations`` repeats it safely.
"""

import asyncio
import re
import sys

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from app.core.config import settings
from app.core.database import async_session, engine
from app.core.logging import get_logger
from app.models.tenant import Tenant

logger = get_logger(__name__)

# Matches ``tenants.slug`` (64 characters) and ``tenants.name`` (256 characters).
_SLUG_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$")
_NAME_MAX_LENGTH = 256


class TenantBootstrapError(RuntimeError):
    """The configured tenant cannot be provisioned or is not usable."""


def _requested_identity() -> tuple[str, str] | None:
    """Return the name and slug to provision, or ``None`` when not requested."""
    name = settings.mvp_tenant_name.strip()
    slug = settings.mvp_tenant_slug.strip()
    if not name and not slug:
        return None
    if not name or not slug:
        raise TenantBootstrapError("MVP_TENANT_NAME and MVP_TENANT_SLUG go together")
    if len(name) > _NAME_MAX_LENGTH:
        raise TenantBootstrapError("MVP_TENANT_NAME is longer than 256 characters")
    if _SLUG_RE.fullmatch(slug) is None:
        raise TenantBootstrapError(
            "MVP_TENANT_SLUG must be 1-64 lowercase letters, digits or hyphens, "
            "starting and ending with a letter or digit"
        )
    return name, slug


async def ensure_mvp_tenant() -> bool:
    """Create the configured tenant row when it is missing.

    Returns whether a row was created. An existing row is accepted only while it
    is active; reactivation stays an explicit operator decision.
    """
    tenant_id = settings.mvp_tenant_id
    if tenant_id is None:
        logger.info("Tenant bootstrap skipped: MVP_TENANT_ID is not configured")
        return False
    identity = _requested_identity()
    if identity is None:
        logger.info("Tenant bootstrap skipped: MVP_TENANT_NAME/SLUG are not set")
        return False
    name, slug = identity

    async with async_session() as db:
        existing = await db.get(Tenant, tenant_id)
        if existing is not None:
            if not existing.is_active:
                raise TenantBootstrapError(
                    "the configured MVP tenant exists but is inactive"
                )
            logger.info("MVP tenant already provisioned")
            return False
        slug_owner = await db.scalar(select(Tenant.id).where(Tenant.slug == slug))
        if slug_owner is not None:
            raise TenantBootstrapError(
                "MVP_TENANT_SLUG belongs to a different tenant row"
            )
        db.add(Tenant(id=tenant_id, name=name, slug=slug, is_active=True))
        try:
            await db.commit()
        except IntegrityError:
            # A concurrent run may have inserted the same row between the check
            # and the commit; anything else is a real conflict.
            await db.rollback()
            if await db.get(Tenant, tenant_id) is None:
                raise TenantBootstrapError(
                    "the MVP tenant row conflicts with an existing tenant"
                ) from None
            return False
    logger.info("MVP tenant provisioned")
    return True


async def run_bootstrap() -> int:
    """Provision the tenant and return the process exit status."""
    try:
        await ensure_mvp_tenant()
        return 0
    except (TenantBootstrapError, SQLAlchemyError, OSError) as exc:
        # Only the class and the operator-facing reason are logged: SQLAlchemy and
        # driver errors can carry connection details or SQL.
        reason = str(exc) if isinstance(exc, TenantBootstrapError) else ""
        logger.error(
            "Tenant bootstrap failed", error_type=type(exc).__name__, reason=reason
        )
        return 1
    finally:
        await engine.dispose()


def main() -> int:
    return asyncio.run(run_bootstrap())


if __name__ == "__main__":
    sys.exit(main())
