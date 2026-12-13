from __future__ import annotations

import math
from functools import cached_property
from uuid import UUID

from pydantic import ValidationInfo, field_validator

from .base import (
    BaseAppSettings,
    _coerce_str_list,
    _load_file_secret,
    _validate_non_negative_int,
    _validate_positive_float,
    _validate_positive_int,
)

DEFAULT_REVOCATION_REDIS_URL = "redis://127.0.0.1:6380/0"
_MAX_SHARED_REDIS_TIMEOUT_SECONDS = 30.0


def _coerce_uuid_list(values: list[str] | str) -> tuple[UUID, ...]:
    identifiers: list[UUID] = []
    for value in _coerce_str_list(values):
        try:
            identifiers.append(UUID(value))
        except ValueError:
            continue
    return tuple(identifiers)


class CacheSettings(BaseAppSettings):
    cache_backend: str = "redis"
    cache_enabled: bool = True
    cache_redis_url: str = "redis://127.0.0.1:6379/0"
    # Security state must use a distinct durable/noeviction Redis process.
    revocation_redis_url: str = DEFAULT_REVOCATION_REDIS_URL
    nats_url: str = "nats://127.0.0.1:4222"
    nats_auth_token: str | None = None
    cache_nats_bucket: str = "ue_cache"
    session_storage_backend: str = "redis"
    cache_default_ttl_seconds: int = 300
    stats_cache_ttl_seconds: int = 180
    cache_l1_ttl_seconds: int = 60
    cache_warmup_enabled: bool = False
    cache_warmup_stats_users: list[str] | str = ""
    cache_warmup_periods: list[str] | str = "30d,90d"
    cache_warmup_max_age_seconds: int = 120

    # Socket limits of the shared Redis client behind the revocation check, the
    # rate limiter, the progressive login delay and the session cache. A
    # stalled instance must fail a call within these bounds so the fail-closed
    # (revocation) and degrade-to-memory (rate limit, cache) paths run instead
    # of the request waiting indefinitely.
    shared_redis_socket_timeout_seconds: float = 2.0
    shared_redis_connect_timeout_seconds: float = 2.0

    # ── Per-cache granular tuning ─────────────────────────────────────────────
    # Env vars: CACHE_USER_MAX_SIZE, CACHE_USER_TTL_S, etc.
    # Defaults mirror the previous hardcoded values so behaviour is unchanged.
    cache_user_max_size: int = 500
    cache_user_ttl_s: float = 60.0
    cache_config_max_size: int = 100
    cache_config_ttl_s: float = 300.0
    cache_news_l1_max_size: int = 200
    cache_news_l1_ttl_s: float = 60.0
    cache_news_l2_ttl_s: float = 3600.0

    @field_validator(
        "cache_user_max_size",
        "cache_config_max_size",
        "cache_news_l1_max_size",
    )
    @classmethod
    def _validate_cache_l1_max_size(cls, value: int, info: ValidationInfo) -> int:
        label = (info.field_name or "cache_l1_max_size").upper()
        return _validate_positive_int(value, label=label)

    @field_validator(
        "shared_redis_socket_timeout_seconds",
        "shared_redis_connect_timeout_seconds",
    )
    @classmethod
    def _validate_shared_redis_timeout(
        cls, value: float, info: ValidationInfo
    ) -> float:
        label = (info.field_name or "shared_redis_timeout").upper()
        if not math.isfinite(value):
            raise ValueError(f"{label} must be a finite number of seconds")
        value = _validate_positive_float(value, label=label)
        if value > _MAX_SHARED_REDIS_TIMEOUT_SECONDS:
            raise ValueError(
                f"{label} must not exceed {_MAX_SHARED_REDIS_TIMEOUT_SECONDS:g} seconds"
            )
        return value

    @field_validator("nats_auth_token", mode="before")
    @classmethod
    def _load_nats_token_from_file(cls, v: str | None) -> str | None:
        # RZ-05 (audit Wave 12): support NATS_AUTH_TOKEN_FILE=/run/secrets/nats_auth_token.
        return _load_file_secret("NATS_AUTH_TOKEN_FILE", v)

    @field_validator("stats_cache_ttl_seconds")
    @classmethod
    def _validate_stats_cache_ttl_seconds(cls, value: int) -> int:
        return _validate_positive_int(value, label="STATS_CACHE_TTL_SECONDS")

    @field_validator("cache_backend")
    @classmethod
    def _validate_cache_backend(cls, value: str) -> str:
        normalized = value.strip().lower()
        if normalized not in {"redis", "memory", "tiered", "none", "nats"}:
            raise ValueError(
                "CACHE_BACKEND must be redis, memory, tiered, none, or nats"
            )
        return normalized

    @field_validator("revocation_redis_url")
    @classmethod
    def _validate_revocation_redis_url(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            raise ValueError("REVOCATION_REDIS_URL must not be empty")
        return normalized

    @field_validator("cache_warmup_max_age_seconds")
    @classmethod
    def _validate_cache_warmup_max_age(cls, value: int) -> int:
        return _validate_non_negative_int(value, label="CACHE_WARMUP_MAX_AGE_SECONDS")

    @cached_property
    def cache_backend_normalized(self) -> str:
        return self.cache_backend.strip().lower()

    @cached_property
    def cache_warmup_stats_user_ids(self) -> tuple[UUID, ...]:
        return _coerce_uuid_list(self.cache_warmup_stats_users)

    @cached_property
    def cache_warmup_period_keys(self) -> tuple[str, ...]:
        normalized = [
            item.strip().lower() for item in _coerce_str_list(self.cache_warmup_periods)
        ]
        unique: list[str] = []
        seen: set[str] = set()
        for item in normalized:
            if not item or item in seen:
                continue
            seen.add(item)
            unique.append(item)
        return tuple(unique)
