"""Messages and details of the domain exceptions."""

from __future__ import annotations

from app.core.exceptions.domain import EntityNotFound, PermissionDenied


def test_entity_not_found_formats_message_and_details() -> None:
    exc = EntityNotFound("Course", 42)

    assert exc.message == "Course with identifier 42 not found."
    assert str(exc) == "Course with identifier 42 not found."
    assert exc.details == {"entity": "Course", "identifier": 42}


def test_permission_denied_uses_default_message_and_forwards_details() -> None:
    default_exc = PermissionDenied()
    assert default_exc.message == "Permission denied"
    assert str(default_exc) == "Permission denied"
    assert default_exc.details == {}

    custom_exc = PermissionDenied("Custom refusal", details={"role": "student"})
    assert custom_exc.message == "Custom refusal"
    assert str(custom_exc) == "Custom refusal"
    assert custom_exc.details == {"role": "student"}
