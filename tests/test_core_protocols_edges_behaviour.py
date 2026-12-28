"""Behaviour tests for core protocol contracts and user ID extraction."""

import inspect
import uuid
from typing import Any

import pytest

from app.core.protocols import (
    AsyncDatabaseSession,
    DatabaseSession,
    UserAnalyticsServiceProtocol,
    extract_user_id,
)

_ANALYTICS_METHODS = (
    "get_attendance_stats",
    "get_grade_stats",
    "get_participation_stats",
)


@pytest.mark.parametrize("method_name", _ANALYTICS_METHODS)
def test_user_analytics_protocol_method_signature(method_name: str) -> None:
    method = getattr(UserAnalyticsServiceProtocol, method_name)
    assert inspect.iscoroutinefunction(method) is True

    sig = inspect.signature(method)
    assert list(sig.parameters) == [
        "self",
        "user_id",
        "period_days",
        "period_key",
        "cache",
        "skip_cache",
    ]
    assert sig.parameters["self"].kind is inspect.Parameter.POSITIONAL_OR_KEYWORD
    assert sig.parameters["self"].default is inspect.Parameter.empty

    for param_name in (
        "user_id",
        "period_days",
        "period_key",
        "cache",
        "skip_cache",
    ):
        assert sig.parameters[param_name].kind is inspect.Parameter.KEYWORD_ONLY

    assert sig.parameters["user_id"].default is inspect.Parameter.empty
    assert sig.parameters["period_days"].default is inspect.Parameter.empty
    assert sig.parameters["period_key"].default is None
    assert sig.parameters["cache"].default is None
    assert sig.parameters["skip_cache"].default is False

    bound = sig.bind(object(), user_id="user-123", period_days=30)
    bound.apply_defaults()
    assert bound.arguments["user_id"] == "user-123"
    assert bound.arguments["period_days"] == 30
    assert bound.arguments["period_key"] is None
    assert bound.arguments["cache"] is None
    assert bound.arguments["skip_cache"] is False

    with pytest.raises(TypeError):
        sig.bind(object(), "user-123", 30)
    with pytest.raises(TypeError):
        sig.bind(object(), user_id="user-123")
    with pytest.raises(TypeError):
        sig.bind(object(), period_days=30)


@pytest.mark.parametrize("method_name", _ANALYTICS_METHODS)
def test_user_analytics_protocol_matches_concrete_service(method_name: str) -> None:
    from app.services.user.analytics_service import UserAnalyticsService

    proto_method = getattr(UserAnalyticsServiceProtocol, method_name)
    impl_method = getattr(UserAnalyticsService, method_name)
    assert inspect.iscoroutinefunction(impl_method) is True

    proto_sig = inspect.signature(proto_method)
    impl_sig = inspect.signature(impl_method)
    assert list(impl_sig.parameters) == list(proto_sig.parameters)

    for name, proto_param in proto_sig.parameters.items():
        impl_param = impl_sig.parameters[name]
        assert impl_param.kind is proto_param.kind
        assert type(impl_param.default) is type(proto_param.default)
        assert impl_param.default == proto_param.default

    assert proto_sig.parameters["skip_cache"].default is False
    assert impl_sig.parameters["skip_cache"].default is False


def test_user_analytics_protocol_runtime_checkable_conformance() -> None:
    from app.services.user.analytics_service import UserAnalyticsService

    class CompleteAnalytics:
        async def get_attendance_stats(
            self,
            *,
            user_id: uuid.UUID | str,
            period_days: int,
            period_key: str | None = None,
            cache: Any | None = None,
            skip_cache: bool = False,
        ) -> dict[str, Any]:
            return {"kind": "attendance", "skip_cache": skip_cache}

        async def get_grade_stats(
            self,
            *,
            user_id: uuid.UUID | str,
            period_days: int,
            period_key: str | None = None,
            cache: Any | None = None,
            skip_cache: bool = False,
        ) -> dict[str, Any]:
            return {"kind": "grades", "skip_cache": skip_cache}

        async def get_participation_stats(
            self,
            *,
            user_id: uuid.UUID | str,
            period_days: int,
            period_key: str | None = None,
            cache: Any | None = None,
            skip_cache: bool = False,
        ) -> dict[str, Any]:
            return {"kind": "participation", "skip_cache": skip_cache}

    class IncompleteAnalytics:
        async def get_attendance_stats(
            self,
            *,
            user_id: uuid.UUID | str,
            period_days: int,
            period_key: str | None = None,
            cache: Any | None = None,
            skip_cache: bool = False,
        ) -> dict[str, Any]:
            return {}

        async def get_grade_stats(
            self,
            *,
            user_id: uuid.UUID | str,
            period_days: int,
            period_key: str | None = None,
            cache: Any | None = None,
            skip_cache: bool = False,
        ) -> dict[str, Any]:
            return {}

    assert issubclass(UserAnalyticsService, UserAnalyticsServiceProtocol)
    assert isinstance(UserAnalyticsService(db=object()), UserAnalyticsServiceProtocol)
    assert isinstance(CompleteAnalytics(), UserAnalyticsServiceProtocol)
    assert not isinstance(IncompleteAnalytics(), UserAnalyticsServiceProtocol)


async def test_user_analytics_stubs_defaults_and_keyword_only() -> None:
    class StubAnalytics(UserAnalyticsServiceProtocol):
        pass

    stub = StubAnalytics()
    assert await stub.get_attendance_stats(user_id="user-123", period_days=7) is None
    assert await stub.get_grade_stats(user_id="user-123", period_days=7) is None
    assert await stub.get_participation_stats(user_id="user-123", period_days=7) is None

    assert (
        await stub.get_attendance_stats(
            user_id="user-123",
            period_days=7,
            period_key="7d",
            cache=None,
            skip_cache=True,
        )
        is None
    )
    assert (
        await stub.get_grade_stats(
            user_id="user-123",
            period_days=7,
            period_key="7d",
            cache=None,
            skip_cache=True,
        )
        is None
    )
    assert (
        await stub.get_participation_stats(
            user_id="user-123",
            period_days=7,
            period_key="7d",
            cache=None,
            skip_cache=True,
        )
        is None
    )

    for method_name in _ANALYTICS_METHODS:
        method = getattr(stub, method_name)
        with pytest.raises(TypeError):
            await method("user-123", 7)


def test_database_session_protocol_conformance_and_signatures() -> None:
    class CompleteSession:
        def execute(self, statement: Any, params: Any = None, **kwargs: Any) -> Any:
            return (statement, params, kwargs)

        def commit(self) -> None:
            return None

        def rollback(self) -> None:
            return None

        def add(self, instance: Any) -> None:
            return None

        def flush(self, objects: Any = None) -> None:
            return None

        def refresh(
            self, instance: Any, attribute_names: Any = None, **kwargs: Any
        ) -> None:
            return None

    class IncompleteSession:
        def execute(self, statement: Any, params: Any = None, **kwargs: Any) -> Any:
            return None

        def commit(self) -> None:
            return None

        def rollback(self) -> None:
            return None

        def add(self, instance: Any) -> None:
            return None

        def flush(self, objects: Any = None) -> None:
            return None

    class StubSession(DatabaseSession):
        pass

    assert isinstance(CompleteSession(), DatabaseSession)
    assert not isinstance(IncompleteSession(), DatabaseSession)

    execute_sig = inspect.signature(DatabaseSession.execute)
    assert execute_sig.parameters["params"].default is None
    assert execute_sig.parameters["kwargs"].kind is inspect.Parameter.VAR_KEYWORD

    flush_sig = inspect.signature(DatabaseSession.flush)
    assert flush_sig.parameters["objects"].default is None

    refresh_sig = inspect.signature(DatabaseSession.refresh)
    assert refresh_sig.parameters["attribute_names"].default is None
    assert refresh_sig.parameters["kwargs"].kind is inspect.Parameter.VAR_KEYWORD

    stub = StubSession()
    assert stub.execute("stmt") is None
    assert stub.commit() is None
    assert stub.rollback() is None
    assert stub.add(object()) is None
    assert stub.flush() is None
    assert stub.refresh(object()) is None


def test_async_database_session_is_any_at_runtime() -> None:
    assert AsyncDatabaseSession is Any


def test_extract_user_id_accepts_uuid_formats_and_objects() -> None:
    expected = uuid.UUID("00000000-0000-0000-0000-0000000000ab")

    class UserWithId:
        def __init__(self, user_id: uuid.UUID) -> None:
            self.id = user_id

    assert extract_user_id(expected) is expected
    assert extract_user_id("00000000-0000-0000-0000-0000000000ab") == expected
    assert extract_user_id("00000000-0000-0000-0000-0000000000AB") == expected
    assert extract_user_id("{00000000-0000-0000-0000-0000000000ab}") == expected
    assert extract_user_id("000000000000000000000000000000ab") == expected
    assert extract_user_id(UserWithId(expected)) is expected


@pytest.mark.parametrize(
    ("raw_value", "expected_message"),
    [
        ("not-a-uuid", "extract_user_id: 'not-a-uuid' is not a valid UUID string"),
        ("", "extract_user_id: '' is not a valid UUID string"),
        ("caf\u00e9", "extract_user_id: 'caf\u00e9' is not a valid UUID string"),
    ],
)
def test_extract_user_id_rejects_invalid_strings(
    raw_value: str, expected_message: str
) -> None:
    with pytest.raises(ValueError) as exc_info:
        extract_user_id(raw_value)

    assert str(exc_info.value) == expected_message
    assert isinstance(exc_info.value.__cause__, ValueError)
