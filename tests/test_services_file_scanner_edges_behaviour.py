"""What a refusal of the upload scanner keeps of its reason."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.core.circuit_breaker import CircuitBreaker
from app.services import file_scanner


async def test_an_unknown_scanner_backend_is_refused_and_named(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        file_scanner,
        "settings",
        SimpleNamespace(
            event_file_scanner_enabled=True,
            event_file_scanner_backend="other-engine",
            event_file_scanner_max_size_mb=0,
        ),
    )
    # A breaker of its own, so that this refusal counts against no other test.
    monkeypatch.setattr(
        file_scanner, "_clamav_circuit_breaker", CircuitBreaker("clamav-edges")
    )

    with pytest.raises(HTTPException) as refused:
        await file_scanner.scan_for_malware(b"payload")

    assert refused.value.status_code == 503
    # The caller reads a general 503; the error report carries this chained reason.
    assert "other-engine" in str(refused.value.__context__)
