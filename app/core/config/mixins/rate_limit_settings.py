"""Rate limiting configuration mixin."""

from __future__ import annotations

import unicodedata
from functools import cached_property
from urllib.parse import urlsplit

from pydantic import field_validator, model_validator

from app.core.config.base import _coerce_str_list

_MAX_ACCOUNT_LOCKOUT_SECONDS = 300


class RateLimitSettingsMixin:
    """Rate limiting thresholds and storage backend configuration.

    All rate limit strings follow the '<count>/<window>' format (e.g. '5/minute').
    The storage backend can be 'memory' (process-local, suitable for development/tests) or
    'redis' (requires a valid Redis URI supplied by deployment configuration).
    """

    rate_limit_enabled: bool = True
    rate_limit_default: str | list[str] = "200/minute"
    rate_limit_sensitive: str = "5/minute"
    rate_limit_auth_login: str = "5/minute"
    rate_limit_auth_register: str = "5/minute"
    rate_limit_auth_password_reset: str = "3/minute"
    rate_limit_auth_mfa: str = "5/minute"
    rate_limit_users_me: str = "120/minute"
    rate_limit_users_avatar: str = "10/minute"
    rate_limit_news: str = "120/minute"
    # Per-user budget for routine interactive endpoints that the SPA calls on
    # each debounced search query or notifications mount.
    rate_limit_notifications: str = "60/minute"
    rate_limit_search: str = "60/minute"
    rate_limit_events: str = "120/minute"
    rate_limit_chat: str = "120/minute"
    # Per-user, per-path budgets for routine chat routes, kept in separate
    # buckets: reads (open a chat, load messages or reactors, mark read) and
    # writes (send, forward, edit, delete, react, rename, membership). Chat
    # creation and the admin clear/delete actions keep the sensitive budget.
    rate_limit_chat_read: str = "120/minute"
    rate_limit_chat_write: str = "60/minute"
    # The SPA pings typing at most every 500 ms (120 a minute while composing).
    # It has its own bucket in the global limiter and on the route so the pings
    # never use up the budget of ``rate_limit_chat`` that message sends share.
    rate_limit_chat_typing: str = "180/minute"
    # Per-user budgets for routine dashboard traffic: stats reads are fetched on
    # every dashboard mount and period change; grade entry is bulk work for a
    # teacher marking a whole group.
    rate_limit_stats: str = "120/minute"
    rate_limit_grades: str = "60/minute"
    rate_limit_stories: str = "120/minute"
    rate_limit_interactions: str = "200/minute"
    rate_limit_upload: str = "10/minute"
    rate_limit_websocket: str = "60/minute"
    rate_limit_static: str = "300/minute"
    # Despite the historical name, this limits the semantic search of news and events.
    rate_limit_graphql: str = "30/minute"
    rate_limit_storage_backend: str = "memory"
    rate_limit_storage_uri: str = "memory://"
    rate_limit_headers_enabled: bool = True

    # Lockout rules "failures:seconds" for one (email, client address) pair.
    auth_lockout_thresholds: str | list[str] = "5:30,8:300,10:3600"
    auth_lockout_history_minutes: int = 1_440
    # Softer rules "failures:delay-seconds" for one email across all client
    # addresses, against distributed guessing (ADR-063). Empty disables them.
    auth_lockout_account_thresholds: str | list[str] = "20:10,40:30,80:60"
    # Email OTP issue, verify and resend each allow this many actions per
    # client IP within one OTP lifetime; the per-user budget stays at five.
    # Operators behind a shared NAT, and the owned live stand whose browsers
    # share one IP, may raise it.
    rate_limit_mfa_email_otp_client_ip: int = 5

    @field_validator("rate_limit_mfa_email_otp_client_ip")
    @classmethod
    def _validate_rate_limit_mfa_email_otp_client_ip(cls, value: int) -> int:
        if value <= 0:
            raise ValueError(
                "RATE_LIMIT_MFA_EMAIL_OTP_CLIENT_IP must be greater than zero"
            )
        return value

    @field_validator("auth_lockout_account_thresholds")
    @classmethod
    def _validate_auth_lockout_account_thresholds(
        cls, value: str | list[str]
    ) -> str | list[str]:
        # Anyone who knows an email can reach these rules, so they must stay a
        # short delay: a long account-wide lock would deny the owner again.
        previous_failures, previous_seconds = 1, 1
        for rule in _coerce_str_list(value):
            failures_text, _, seconds_text = rule.partition(":")
            try:
                failures, seconds = int(failures_text), int(seconds_text)
            except ValueError:
                raise ValueError(
                    "AUTH_LOCKOUT_ACCOUNT_THRESHOLDS rules must look like "
                    "'failures:seconds'"
                ) from None
            if failures <= previous_failures or not (
                previous_seconds <= seconds <= _MAX_ACCOUNT_LOCKOUT_SECONDS
            ):
                raise ValueError(
                    "AUTH_LOCKOUT_ACCOUNT_THRESHOLDS needs failures of at least 2 "
                    "that increase from rule to rule, and delays between 1 and "
                    f"{_MAX_ACCOUNT_LOCKOUT_SECONDS} seconds that never decrease"
                )
            previous_failures, previous_seconds = failures, seconds
        return value

    @field_validator("rate_limit_storage_backend")
    @classmethod
    def _validate_rate_limit_storage_backend(cls, value: str) -> str:
        normalized = value.strip().lower()
        if normalized not in {"memory", "redis"}:
            raise ValueError("RATE_LIMIT_STORAGE_BACKEND must be 'memory' or 'redis'")
        return normalized

    @model_validator(mode="after")
    def _validate_rate_limit_storage_configuration(self) -> RateLimitSettingsMixin:
        environment = str(getattr(self, "environment", "development")).strip().lower()
        if (
            environment in {"staging", "production"}
            and self.rate_limit_storage_backend != "redis"
        ):
            raise ValueError(
                "RATE_LIMIT_STORAGE_BACKEND must be 'redis' in staging/production"
            )

        if self.rate_limit_storage_backend == "redis":
            raw_uri = self.rate_limit_storage_uri
            if any(
                character.isspace() or unicodedata.category(character) == "Cc"
                for character in raw_uri
            ):
                raise ValueError(
                    "RATE_LIMIT_STORAGE_URI must be a valid Redis URL when "
                    "RATE_LIMIT_STORAGE_BACKEND is redis"
                )
            try:
                parsed_uri = urlsplit(raw_uri)
                is_redis_uri = parsed_uri.scheme.lower() in {"redis", "rediss"}
                has_redis_host = parsed_uri.hostname is not None
                _ = parsed_uri.port
            except ValueError:
                raise ValueError(
                    "RATE_LIMIT_STORAGE_URI must be a valid Redis URL when "
                    "RATE_LIMIT_STORAGE_BACKEND is redis"
                ) from None
            if not is_redis_uri or not has_redis_host:
                raise ValueError(
                    "RATE_LIMIT_STORAGE_URI must be a valid Redis URL when "
                    "RATE_LIMIT_STORAGE_BACKEND is redis"
                )
        return self

    @cached_property
    def rate_limit_default_list(self) -> list[str]:
        return _coerce_str_list(self.rate_limit_default)

    @cached_property
    def rate_limit_sensitive_value(self) -> str | None:
        value = str(self.rate_limit_sensitive).strip()
        return value or None
