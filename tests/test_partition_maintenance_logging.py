"""Privacy contract for partition creation failure diagnostics."""

import io
import json
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
import structlog
from sqlalchemy.exc import OperationalError
from structlog.processors import JSONRenderer, add_log_level
from structlog.stdlib import BoundLogger, PositionalArgumentsFormatter

from app.services import partition_manager as manager
from app.services.partition_manager import (
    PartitionMaintenanceError,
    ensure_partitions_exist,
)


@pytest.mark.parametrize("default", [True, False], ids=["default", "range"])
async def test_creation_failure_logs_safe_diagnostics(
    default: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    conn = AsyncMock()
    conn.dialect.name = "postgresql"
    conn.dialect.identifier_preparer.quote = lambda name: f'"{name}"'
    engine = MagicMock()
    engine.connect.return_value.__aenter__.return_value = conn
    isolate = AsyncMock()
    partition = SimpleNamespace(
        name="notifications_y2026m11", start_date="2026-11-01", end_date="2026-12-01"
    )
    rust = SimpleNamespace(get_partition_info=lambda *_: partition)
    monkeypatch.setitem(sys.modules, "rust_ext", rust)
    driver_detail = "synthetic private row detail"

    def fail_creation(sql: str) -> None:
        if "CREATE TABLE" in sql and ("DEFAULT" in sql) == default:
            raise OperationalError(sql, None, OSError(driver_detail))

    conn.exec_driver_sql.side_effect = fail_creation
    output = io.StringIO()
    logger = structlog.wrap_logger(
        structlog.PrintLogger(file=output),
        wrapper_class=BoundLogger,
        processors=[PositionalArgumentsFormatter(), add_log_level, JSONRenderer()],
    )
    with (
        patch.multiple(
            manager,
            engine=engine,
            logger=logger,
            _has_partition_ddl_authority=AsyncMock(return_value=True),
            _lock_partition_ddl=AsyncMock(),
            _range_partition_exists=AsyncMock(return_value=False),
            _isolate_audit_partitions=isolate,
            _revoke_runtime_access=AsyncMock(),
        ),
        patch(
            "app.core.config.settings",
            SimpleNamespace(partition_warmup_months=0, partition_retention_days=0),
        ),
    ):
        with pytest.raises(PartitionMaintenanceError, match="partition creation"):
            await ensure_partitions_exist(strict=True)

    rendered = output.getvalue()
    assert driver_detail not in rendered
    assert "CREATE TABLE " not in rendered
    events = [json.loads(line) for line in rendered.splitlines()]
    errors = [event for event in events if event["level"] == "error"]
    tables = (
        ["notifications", "notification_deliveries"]
        if default
        else [
            "notifications",
            "notification_deliveries",
            "data_access_logs",
            "failed_login_attempts",
        ]
    )
    assert errors == [
        {
            "event": "Failed to ensure default partition"
            if default
            else "Failed to create partition",
            "table": table,
            "exception_type": "OperationalError",
            "level": "error",
            **({} if default else {"month_offset": 0}),
        }
        for table in tables
    ]
    assert conn.rollback.await_count == len(tables)
    isolate.assert_awaited_once()
