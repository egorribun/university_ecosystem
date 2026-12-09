from __future__ import annotations

import json
from abc import ABC, abstractmethod
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from redis.exceptions import RedisError

from app.core.config import settings
from app.core.logging import get_logger
from app.deps.cache import RedisCache, TieredCache, get_cache

from .revocation import get_revocation_redis_client, revoke_with_tombstone

if TYPE_CHECKING:
    from redis.asyncio import Redis

logger = get_logger(__name__)


class SessionBackend(ABC):
    @abstractmethod
    async def register_session(
        self,
        # LOW-W19: user_id is typed int | str because the rest of the codebase
        # uses UUID strings (str) as primary keys; int is kept for backwards
        # compatibility with any legacy integer-keyed callers.
        user_id: int | str,
        jti: str,
        expires_at: datetime,
        metadata: dict[str, Any] | None = None,
    ) -> None:
        pass

    @abstractmethod
    async def is_session_valid(self, jti: str) -> bool:
        pass

    @abstractmethod
    async def revoke_session(
        self, jti: str, expires_at: datetime | None = None
    ) -> None:
        pass


class RedisSessionBackend(SessionBackend):
    def __init__(
        self,
        redis_client: Redis[Any],
        *,
        revocation_redis_client: Redis[Any] | None = None,
    ) -> None:
        self._redis = redis_client
        self._revocation_redis = (
            revocation_redis_client
            if revocation_redis_client is not None
            else redis_client
        )
        self._prefix = "session:"

    async def register_session(
        self,
        user_id: int | str,
        jti: str,
        expires_at: datetime,
        metadata: dict[str, Any] | None = None,
    ) -> None:
        key = f"{self._prefix}{jti}"
        now = datetime.now(UTC)
        ttl = int((expires_at - now).total_seconds())
        if ttl <= 0:
            return

        data = {
            "user_id": user_id,
            "expires_at": expires_at.isoformat(),
            **(metadata or {}),
        }
        await self._redis.set(key, json.dumps(data), ex=ttl)

    async def is_session_valid(self, jti: str) -> bool:
        if await self._revocation_redis.exists(f"revoked:jti:{jti}"):
            return False
        key = f"{self._prefix}{jti}"
        return await self._redis.get(key) is not None

    async def revoke_session(
        self, jti: str, expires_at: datetime | None = None
    ) -> None:
        key = f"{self._prefix}{jti}"
        await revoke_with_tombstone(
            self._redis,
            session_key=key,
            jti=jti,
            expires_at=expires_at,
            revocation_redis_client=self._revocation_redis,
        )
        # Notify Gateway to invalidate its L1 cache
        try:
            await self._revocation_redis.publish("session:revocations", jti)
        except (RedisError, OSError) as exc:
            logger.warning(
                "Failed to publish session revocation",
                error_type=type(exc).__name__,
            )


async def get_session_backend() -> SessionBackend:
    if settings.session_storage_backend == "redis":
        cache = get_cache()
        if isinstance(cache, TieredCache):
            cache = cache.l2
        if isinstance(cache, RedisCache):
            client = await cache._get_client()
            revocation_client = await get_revocation_redis_client()
            return RedisSessionBackend(
                client,
                revocation_redis_client=revocation_client,
            )
        # RZ-25-02: Fail-closed in production — NullSessionBackend bypasses revocation.
        from app.core.config.base import _DEVELOPMENT_ENVIRONMENTS

        _env = getattr(settings, "environment", "production").lower()
        if _env not in _DEVELOPMENT_ENVIRONMENTS:
            raise RuntimeError(
                "Session storage backend is 'redis' but Redis cache is unavailable. "
                "NullSessionBackend would bypass session revocation — refusing to start. "
                "Check REDIS_URL configuration."
            )

    class NullSessionBackend(SessionBackend):
        # LOW-W19: tracks whether the first-use warning has been emitted
        # so we don't flood logs on every is_session_valid call.
        _warned: bool = False

        async def register_session(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def is_session_valid(self, jti: str) -> bool:
            # With session caching disabled, this answers only the revocation
            # question; callers must still validate the authoritative DB session.
            if not NullSessionBackend._warned:
                NullSessionBackend._warned = True
                logger.warning(
                    "Session caching disabled; validating durable Redis revocations. "
                    "Database session validation remains required."
                )
            client = await get_revocation_redis_client()
            return not bool(await client.exists(f"revoked:jti:{jti}"))

        async def revoke_session(
            self, jti: str, expires_at: datetime | None = None
        ) -> None:
            # Optional caching must never disable mandatory cross-service
            # revocation for logout, password reset, or account deletion.
            from app.services.auth.redis_session import RedisSessionService

            await RedisSessionService().revoke_session(jti, expires_at=expires_at)

    return NullSessionBackend()
