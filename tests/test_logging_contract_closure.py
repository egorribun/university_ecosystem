from __future__ import annotations

import asyncio
import importlib
import inspect
import logging
import sys
from io import StringIO
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
import structlog

import app.core.logging as logging_mod

pytestmark = pytest.mark.usefixtures("preserve_logging_configuration")


def test_standalone_entrypoints_use_the_central_logging_bridge():
    """Direct commands must not fall back to an unredacted stdlib setup."""

    for module_name in (
        "app.worker",
        "app.management.reset_mfa",
    ):
        source = inspect.getsource(importlib.import_module(module_name))
        assert "configure_logging()" in source
        assert "logging.basicConfig" not in source


def test_worker_entrypoint_configures_logging_before_starting_broker():
    worker = importlib.import_module("app.worker")
    with (
        patch.object(worker, "configure_logging") as configure,
        patch.object(worker.broker, "run_worker", new=AsyncMock()),
    ):
        asyncio.run(worker.main())

    configure.assert_called_once_with()


def test_reset_mfa_entrypoint_configures_logging_before_argument_parsing():
    module = importlib.import_module("app.management.reset_mfa")
    parser = MagicMock()
    parser.parse_args.return_value = SimpleNamespace()
    with (
        patch.object(module, "configure_logging") as configure,
        patch.object(module, "_build_arg_parser", return_value=parser),
    ):
        module.main()

    configure.assert_called_once_with()


def test_redact_pii_masks_embedded_values_but_preserves_non_strings_and_safe_values():
    event = {
        "message": "Contact user@example.com or 555-0199-12",
        "timestamp": "2026-08-03 12:30:00",
        "short": "a@b",
        "count": 7,
    }

    redacted = logging_mod._redact_pii(None, None, event)

    assert redacted["message"] == "Contact [REDACTED] or [REDACTED]"
    assert redacted["timestamp"] == "2026-08-03 12:30:00"
    assert redacted["short"] == "a@b"
    assert redacted["count"] == 7


def test_redact_pii_masks_common_phone_numbers_in_free_text_without_false_positives():
    event = {
        "message": (
            "Call +1-555-0199 or 555-0199; recorded at 2026-03-25 14:30:00 "
            "from 192.168.1.1 running v1.2.3456."
        )
    }

    redacted = logging_mod._redact_pii(None, None, event)

    assert redacted["message"] == (
        "Call [REDACTED] or [REDACTED]; recorded at 2026-03-25 14:30:00 "
        "from 192.168.1.1 running v1.2.3456."
    )


def test_redact_pii_masks_hyphenated_russian_phone_numbers_completely():
    event = {"message": "Call +7 999 123-45-67 or 8 (999) 123-45-67."}

    redacted = logging_mod._redact_pii(None, None, event)

    assert redacted["message"] == "Call [REDACTED] or [REDACTED]."


def test_redact_pii_masks_grouped_phone_with_extension_completely():
    event = {"message": "Call 202-555-0199-12"}

    redacted = logging_mod._redact_pii(None, None, event)

    assert redacted["message"] == "Call [REDACTED]"


def test_redact_pii_masks_local_phone_with_long_extension_completely():
    event = {"message": "Call 555-0199-12345"}

    redacted = logging_mod._redact_pii(None, None, event)

    assert redacted["message"] == "Call [REDACTED]"


def test_redact_pii_preserves_explicit_version_and_numeric_identifier_tokens():
    messages = (
        "build version v12.345.67",
        "record ID 12.345.67",
        "ticket ID 123-4567-89",
    )

    for message in messages:
        event = {"message": message}
        redacted = logging_mod._redact_pii(None, None, event)

        assert redacted["message"] == message


def test_redact_pii_walks_nested_mappings_and_lists_without_recursing_cycles():
    nested: dict[str, object] = {
        "user": {
            "Email": "nested.user@example.com",
            "profile": [
                {"phone_number": "+1-555-0199"},
                "contact nested@example.org",
            ],
        },
        "safe": "value",
    }
    nested["self"] = nested

    redacted = logging_mod._redact_pii(None, None, nested)

    assert redacted["user"]["Email"] == "[REDACTED]"  # type: ignore[index]
    assert redacted["user"]["profile"][0]["phone_number"] == "[REDACTED]"  # type: ignore[index]
    assert redacted["user"]["profile"][1] == "contact [REDACTED]"  # type: ignore[index]
    assert redacted["self"] == "[REDACTED]"


def test_redact_pii_breaks_cycles_in_lists_and_tuples():
    cyclic_list: list[object] = []
    cyclic_list.append(cyclic_list)

    tuple_cycle_list: list[object] = []
    cyclic_tuple = (tuple_cycle_list,)
    tuple_cycle_list.append(cyclic_tuple)

    event = {"list": cyclic_list, "tuple": cyclic_tuple}

    redacted = logging_mod._redact_pii(None, None, event)

    assert redacted["list"][0] == "[REDACTED]"  # type: ignore[index]
    assert redacted["tuple"] == (["[REDACTED]"],)


def test_redact_pii_masks_sensitive_transport_headers_case_insensitively():
    event = {"Authorization": "Bearer secret-token", "access_token": "raw-token"}

    redacted = logging_mod._redact_pii(None, None, event)

    assert redacted == {"Authorization": "[REDACTED]", "access_token": "[REDACTED]"}


def test_redact_pii_normalizes_transport_key_styles_and_nested_values():
    """Only native string field names are safe for both configured renderers."""
    event = {
        "X-Internal-Signature": "internal-signature",
        "csrfToken": "csrf-token",
        "nested": {"sessionId": "session-id", "recovery-code": "recovery-code"},
        7: "non-sensitive value",
        "7": "native-string-field",
    }
    event["".join(("API", "Key"))] = "opaque"
    event["_".join(("client", "secret"))] = "opaque"

    redacted = logging_mod._redact_pii(None, None, event)

    assert redacted == {
        "X-Internal-Signature": "[REDACTED]",
        "csrfToken": "[REDACTED]",
        "nested": {"sessionId": "[REDACTED]", "recovery-code": "[REDACTED]"},
        "7": "native-string-field",
        "APIKey": "[REDACTED]",
        "client_secret": "[REDACTED]",
    }

    assert redacted is not event
    assert 7 not in redacted
    assert event[7] == "non-sensitive value"
    assert event["7"] == "native-string-field"
    assert event["nested"] == {
        "sessionId": "session-id",
        "recovery-code": "recovery-code",
    }
    assert logging_mod._is_pii_field_name(7) is False


def test_add_service_context_uses_configured_and_default_environment(monkeypatch):
    monkeypatch.setattr(
        "app.core.config.settings",
        SimpleNamespace(environment="testing"),
    )
    assert logging_mod._add_service_context(None, None, {}) == {
        "service": "backend",
        "environment": "testing",
    }

    monkeypatch.setattr("app.core.config.settings", SimpleNamespace())
    assert logging_mod._add_service_context(None, None, {}) == {
        "service": "backend",
        "environment": "production",
    }


@pytest.mark.parametrize(
    ("settings_obj", "expected_service"),
    [
        (SimpleNamespace(environment="testing", app_process_role="api"), "backend"),
        (SimpleNamespace(environment="testing", app_process_role=""), "backend"),
        (SimpleNamespace(environment="testing"), "backend"),
        (
            SimpleNamespace(environment="testing", app_process_role="outbox-worker"),
            "outbox-worker",
        ),
        (
            SimpleNamespace(
                environment="testing", app_process_role="notifications-worker"
            ),
            "notifications-worker",
        ),
    ],
)
def test_add_service_context_derives_service_from_app_process_role(
    monkeypatch: pytest.MonkeyPatch,
    settings_obj: SimpleNamespace,
    expected_service: str,
) -> None:
    monkeypatch.setattr("app.core.config.settings", settings_obj)
    assert logging_mod._add_service_context(None, None, {}) == {
        "service": expected_service,
        "environment": "testing",
    }


def test_add_otel_context_does_not_add_ids_for_non_recording_span():
    span = MagicMock()
    span.is_recording.return_value = False
    trace_module = MagicMock()
    trace_module.trace.get_current_span.return_value = span

    with patch.dict("sys.modules", {"opentelemetry": trace_module}):
        event = {"message": "unchanged"}
        assert logging_mod.add_otel_context(None, None, event) == event
    span.get_span_context.assert_not_called()


def test_configure_logging_builds_json_and_console_processor_chains():
    for json_output in (True, False):
        with (
            patch.object(logging_mod, "_configured", False),
            patch("structlog.configure") as configure,
            patch("logging.basicConfig") as basic_config,
            patch.dict("sys.modules", {"opentelemetry._logs": None}),
        ):
            logging_mod.configure_logging(level=logging.DEBUG, json_output=json_output)

        kwargs = configure.call_args.kwargs
        processors = kwargs["processors"]
        assert kwargs["wrapper_class"] is structlog.stdlib.BoundLogger
        assert kwargs["cache_logger_on_first_use"] is True
        assert processors[-1] is structlog.stdlib.ProcessorFormatter.wrap_for_formatter
        assert logging_mod._format_safe_exc_info in processors
        assert structlog.processors.format_exc_info not in processors
        basic_config.assert_called_once_with(
            format="%(message)s",
            stream=sys.stdout,
            level=logging.DEBUG,
        )


def test_configure_logging_json_preserves_serializer_and_foreign_chain():
    """JSON rendering and stdlib bridging keep their security processors."""
    handlers = [
        (handler, handler.formatter) for handler in logging.getLogger().handlers
    ]
    try:
        with (
            patch.object(logging_mod, "_configured", False),
            patch("structlog.configure"),
            patch("logging.basicConfig"),
            patch("structlog.processors.JSONRenderer") as renderer,
            patch.object(logging_mod, "_RedactingProcessorFormatter") as formatter,
        ):
            logging_mod.configure_logging(json_output=True)

        renderer.assert_called_once_with(serializer=logging_mod._json_serializer)
        formatter.assert_called_once()
        formatter_kwargs = formatter.call_args.kwargs
        foreign_pre_chain = formatter_kwargs["foreign_pre_chain"]
        assert logging_mod._format_safe_exc_info in foreign_pre_chain
        assert structlog.processors.format_exc_info not in foreign_pre_chain
        stream_handlers = [
            handler
            for handler in logging.getLogger().handlers
            if isinstance(handler, logging.StreamHandler)
        ]
        assert stream_handlers
        assert all(
            handler.formatter is formatter.return_value for handler in stream_handlers
        )
    finally:
        for handler, previous_formatter in handlers:
            handler.setFormatter(previous_formatter)


def test_configure_logging_console_preserves_safe_traceback_formatter():
    """Console mode must retain the no-locals traceback formatter."""
    handlers = [
        (handler, handler.formatter) for handler in logging.getLogger().handlers
    ]
    try:
        with (
            patch.object(logging_mod, "_configured", False),
            patch("structlog.configure"),
            patch("logging.basicConfig"),
            patch("structlog.dev.RichTracebackFormatter") as traceback_formatter,
            patch("structlog.dev.ConsoleRenderer") as renderer,
            patch.object(logging_mod, "_RedactingProcessorFormatter"),
        ):
            logging_mod.configure_logging(json_output=False)

        traceback_formatter.assert_called_once_with(show_locals=False)
        renderer.assert_called_once_with(
            colors=True,
            exception_formatter=traceback_formatter.return_value,
        )
    finally:
        for handler, previous_formatter in handlers:
            handler.setFormatter(previous_formatter)


def test_is_logger_enabled_preserves_false_results_for_both_logger_apis():
    structlog_logger = MagicMock()
    structlog_logger.is_enabled_for.return_value = False
    assert logging_mod.is_logger_enabled(structlog_logger, logging.INFO) is False
    structlog_logger.is_enabled_for.assert_called_once_with(logging.INFO)

    stdlib_logger = MagicMock(spec=["isEnabledFor"])
    stdlib_logger.isEnabledFor.return_value = False
    assert logging_mod.is_logger_enabled(stdlib_logger, logging.WARNING) is False
    stdlib_logger.isEnabledFor.assert_called_once_with(logging.WARNING)


def test_json_serializer_does_not_render_unsupported_object_representations():
    class CustomValue:
        def __str__(self) -> str:
            raise AssertionError("Logging must not call an unsupported __str__")

        def __repr__(self) -> str:
            raise AssertionError("Logging must not call an unsupported __repr__")

    assert logging_mod._json_serializer({"value": CustomValue()}) == (
        '{"value":"[REDACTED]"}'
    )


@pytest.mark.parametrize("json_output", [True, False])
def test_configure_logging_installs_real_redacting_processor_formatter(
    json_output: bool,
) -> None:
    output = StringIO()
    handler = logging.StreamHandler(output)
    root = logging.getLogger()
    payload = {"authorization": "synthetic-value", "count": 7}
    root.addHandler(handler)
    try:
        with patch.object(logging_mod, "_configured", False):
            logging_mod.configure_logging(json_output=json_output)
        assert isinstance(handler.formatter, logging_mod._RedactingProcessorFormatter)
        assert isinstance(handler.formatter, structlog.stdlib.ProcessorFormatter)
        logging_mod.get_stdlib_logger("formatter-contract").warning(payload)
        rendered = output.getvalue()
        assert "[REDACTED]" in rendered
        assert "synthetic-value" not in rendered
        assert "count" in rendered and "7" in rendered
        assert payload == {"authorization": "synthetic-value", "count": 7}
    finally:
        root.removeHandler(handler)
        handler.close()
