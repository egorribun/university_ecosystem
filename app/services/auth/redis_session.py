from collections.abc import Awaitable
from datetime import UTC, datetime
from typing import Any, TypedDict, cast
from uuid import UUID

from redis.exceptions import RedisError

from app.auth.fingerprint import SessionFingerprint
from app.auth.revocation import get_revocation_redis_client, revoke_with_tombstone
from app.core.config import settings
from app.core.logging import get_logger
from app.core.ratelimit import get_shared_client as _get_shared_client

logger = get_logger(__name__)


class RedisSessionData(TypedDict):
    user_id: str
    # Retained as cache metadata; authorization binds the authenticated user and JTI.
    session_id: str | None
    fingerprint_hash: str | None
    mfa_verified_at: str | None  # ISO format
    last_seen_at: str | None  # ISO format
    created_at: str
    is_active: bool
    mfa_epoch: int


class RedisSessionService:
    """
    Manages active session state in Redis for high-performance authentication.

    Key Schema: session:v2:{jti} -> Hash
    """

    KEY_PREFIX = "session:v2:"

    def __init__(self, redis_url: str | None = None):
        # Session cache and revocation security state intentionally use
        # different Redis processes and memory policies.
        self.redis_url = redis_url or settings.cache_redis_url
        self.ttl_seconds = int(settings.access_token_expire_minutes) * 60

    async def create_session(
        self,
        jti: str,
        user_id: UUID,
        fingerprint: SessionFingerprint | None,
        mfa_verified_at: datetime | None,
        session_id: UUID | None = None,
        mfa_epoch: int = 0,
    ) -> None:
        """Cache a newly created session in Redis."""
        if not self.redis_url:
            return

        key = f"{self.KEY_PREFIX}{jti}"
        now = datetime.now(UTC)

        data = {
            "user_id": str(user_id),
            # Keep the session ID as cache metadata, not as authorization.
            "session_id": str(session_id) if session_id else "",
            "fingerprint_hash": fingerprint.fingerprint_hash if fingerprint else "",
            "mfa_verified_at": mfa_verified_at.isoformat() if mfa_verified_at else "",
            "last_seen_at": now.isoformat(),
            "created_at": now.isoformat(),
            "is_active": "1",
            "mfa_epoch": str(mfa_epoch),
        }

        try:
            client = await cast("Awaitable[Any]", _get_shared_client(self.redis_url))
            # Use HSET (Redis 4.0+)
            await cast(
                "Awaitable[Any]", client.hset(key, mapping=cast("dict[Any, Any]", data))
            )
            await cast("Awaitable[Any]", client.expire(key, self.ttl_seconds))
        except (RedisError, OSError) as exc:
            logger.warning(
                "Failed to cache session metadata in Redis",
                error_type=type(exc).__name__,
            )

    async def get_session(self, jti: str) -> RedisSessionData | None:
        """Retrieve session data from Redis.

        Returns None on cache miss, malformed data, Redis failure, or when it has been
        marked inactive (is_active != "1"). Callers can treat None as a cache
        miss and fall back to the DB, which enforces revocation correctly.
        """
        if not self.redis_url:
            return None

        key = f"{self.KEY_PREFIX}{jti}"
        try:
            client = await cast("Awaitable[Any]", _get_shared_client(self.redis_url))
            raw = await cast("Awaitable[Any]", client.hgetall(key))
        except (RedisError, OSError):
            return None

        try:
            if not raw:
                return None

            # Convert bytes to string if needed
            # (redis-py decode_responses=False default in rate_limit)
            # rate_limit pool uses decode_responses=False
            data = {
                k.decode("utf-8") if isinstance(k, bytes) else k: v.decode("utf-8")
                if isinstance(v, bytes)
                else v
                for k, v in raw.items()
            }

            # If the session has been explicitly revoked (is_active="0"),
            # treat as cache miss so the caller falls through to the DB,
            # which will correctly enforce the revoked_at column.
            if data.get("is_active") != "1":
                return None

            return RedisSessionData(
                user_id=data.get("user_id", ""),
                session_id=data.get("session_id") or None,
                fingerprint_hash=data.get("fingerprint_hash") or None,
                mfa_verified_at=data.get("mfa_verified_at") or None,
                last_seen_at=data.get("last_seen_at") or None,
                created_at=data.get("created_at", ""),
                is_active=True,
                mfa_epoch=int(data.get("mfa_epoch", "0")),
            )
        except ValueError:
            # Invalid UTF-8 or an invalid integer epoch is a corrupt cache hint,
            # not session authority. The caller still validates durable state.
            return None

    _UPDATE_LAST_SEEN_LUA = (
        "if redis.call('EXISTS', KEYS[1]) == 1 then "
        "redis.call('HSET', KEYS[1], 'last_seen_at', ARGV[1]); "
        "return 1 end; return 0"
    )

    async def update_last_seen(self, jti: str) -> None:
        """Update last_seen_at only if the session key still exists (without extending TTL)."""
        if not self.redis_url:
            return

        key = f"{self.KEY_PREFIX}{jti}"
        now_str = datetime.now(UTC).isoformat()
        try:
            client = await cast("Awaitable[Any]", _get_shared_client(self.redis_url))
            eval_fn = getattr(client, "eval", None)
            if callable(eval_fn):
                await cast(
                    "Awaitable[Any]",
                    eval_fn(self._UPDATE_LAST_SEEN_LUA, 1, key, now_str),
                )
            elif await cast("Awaitable[Any]", client.exists(key)):
                await cast("Awaitable[Any]", client.hset(key, "last_seen_at", now_str))
        except (RedisError, OSError):
            pass

    async def invalidate_session_cache(self, jti: str) -> None:
        """Discard cached metadata while preserving the authoritative session."""
        if not self.redis_url:
            return
        try:
            client = await cast("Awaitable[Any]", _get_shared_client(self.redis_url))
            await cast("Awaitable[Any]", client.delete(f"{self.KEY_PREFIX}{jti}"))
        except (RedisError, OSError) as exc:
            # Cache state is optional; every auth transport checks the DB epoch.
            logger.warning(
                "Failed to invalidate cached session metadata",
                error_type=type(exc).__name__,
            )

    async def revoke_session(
        self, jti: str, expires_at: datetime | None = None
    ) -> None:
        """Atomically write the gateway tombstone and remove cached state."""
        key = f"{self.KEY_PREFIX}{jti}"
        try:
            client = None
            if self.redis_url:
                client = await cast(
                    "Awaitable[Any]", _get_shared_client(self.redis_url)
                )
            revocation_client = await get_revocation_redis_client()
            await revoke_with_tombstone(
                client,
                session_key=key,
                jti=jti,
                expires_at=expires_at,
                revocation_redis_client=revocation_client,
            )
            try:
                await cast(
                    "Awaitable[Any]",
                    revocation_client.publish("session:revocations", jti),
                )
            except (RedisError, OSError) as exc:
                logger.warning(
                    "Failed to publish session revocation",
                    error_type=type(exc).__name__,
                )
        except (RedisError, OSError) as exc:
            logger.error(
                "Failed to revoke session in Redis",
                error_type=type(exc).__name__,
            )
            raise
