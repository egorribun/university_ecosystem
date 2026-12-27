"""Observable validation and whitespace rules of SecureBaseModel."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from app.schemas.base import SecureBaseModel


def _build_single_credential_model(field_name: str) -> type[SecureBaseModel]:
    if field_name == "password":

        class _SinglePrimary(SecureBaseModel):
            password: str
            username: str

        return _SinglePrimary

    if field_name == "current_password":

        class _SingleCurrent(SecureBaseModel):
            current_password: str
            username: str

        return _SingleCurrent

    if field_name == "new_password":

        class _SingleNext(SecureBaseModel):
            new_password: str
            username: str

        return _SingleNext

    raise ValueError(f"Unsupported credential field: {field_name}")


def test_non_password_strings_strip_whitespace_and_coerce_non_strict_types() -> None:
    class _Profile(SecureBaseModel):
        username: str
        note: str | None = None
        age: int

    profile = _Profile.model_validate(
        {"username": "  alice  ", "note": "\tremark\n", "age": "42"}
    )
    blank_note_profile = _Profile.model_validate(
        {"username": "bob", "note": None, "age": 19}
    )

    assert profile.username == "alice"
    assert profile.note == "remark"
    assert profile.age == 42
    assert type(profile.age) is int
    assert blank_note_profile.note is None


def test_unknown_fields_are_forbidden_on_construction_and_assignment() -> None:
    class _Profile(SecureBaseModel):
        username: str
        note: str | None = None
        age: int

    with pytest.raises(ValidationError) as init_error:
        _Profile(**{"username": "alice", "age": 20, "unexpected": "value"})
    assert [err["type"] for err in init_error.value.errors()] == ["extra_forbidden"]

    with pytest.raises(ValidationError) as validate_error:
        _Profile.model_validate({"username": "alice", "age": 20, "unexpected": 1})
    assert [err["type"] for err in validate_error.value.errors()] == ["extra_forbidden"]

    profile = _Profile(username="alice", age=20)
    with pytest.raises(ValidationError) as assign_error:
        profile.unexpected = "value"
    assert [err["type"] for err in assign_error.value.errors()] == ["no_such_attribute"]


def test_validate_assignment_validates_and_strips_mutated_fields() -> None:
    class _Profile(SecureBaseModel):
        username: str
        note: str | None = None
        age: int

    profile = _Profile(username="alice", age=20)

    profile.username = "  bob  "
    profile.age = "7"
    assert profile.username == "bob"
    assert profile.age == 7

    with pytest.raises(ValidationError) as error:
        profile.age = "not-a-number"
    assert [err["type"] for err in error.value.errors()] == ["int_parsing"]
    assert profile.age == 7


@pytest.mark.parametrize("field_name", ["password", "current_password", "new_password"])
def test_each_credential_field_preserves_whitespace_on_init_and_reassignment(
    field_name: str,
) -> None:
    model_cls = _build_single_credential_model(field_name)
    raw_padded = "  alpha beta  "
    raw_tabbed = "\t padded \n"
    raw_spaces = "   "

    instance = model_cls.model_validate(
        {field_name: raw_padded, "username": "  alice  "}
    )
    assert getattr(instance, field_name) == "  alpha beta  "
    assert instance.model_dump() == {
        field_name: "  alpha beta  ",
        "username": "alice",
    }

    setattr(instance, field_name, raw_tabbed)
    assert getattr(instance, field_name) == "\t padded \n"

    setattr(instance, field_name, raw_spaces)
    assert getattr(instance, field_name) == "   "


def test_all_credential_fields_together_and_in_nested_subclass_preserve_whitespace() -> (
    None
):
    class _AllCredentialFields(SecureBaseModel):
        password: str
        current_password: str
        new_password: str
        username: str

    class _ChildCredentialFields(_AllCredentialFields):
        label: str

    primary_key, current_key, next_key = (
        "password",
        "current_password",
        "new_password",
    )
    raw_first = "  alpha beta  "
    raw_second = "\tgamma delta\n"
    raw_third = "   "

    parent = _AllCredentialFields.model_validate(
        {
            primary_key: raw_first,
            current_key: raw_second,
            next_key: raw_third,
            "username": "  alice  ",
        }
    )
    child = _ChildCredentialFields.model_validate(
        {
            primary_key: raw_third,
            current_key: raw_first,
            next_key: raw_second,
            "username": "  bob  ",
            "label": "\tgroup-a\n",
        }
    )

    assert [
        parent.password,
        parent.current_password,
        parent.new_password,
        parent.username,
    ] == ["  alpha beta  ", "\tgamma delta\n", "   ", "alice"]
    assert [
        child.password,
        child.current_password,
        child.new_password,
        child.username,
        child.label,
    ] == ["   ", "  alpha beta  ", "\tgamma delta\n", "bob", "group-a"]


def test_non_str_annotated_credential_fields_keep_standard_validation() -> None:
    class _NumericCredentialField(SecureBaseModel):
        password: int

    field_key = "password"

    numeric_exact = _NumericCredentialField.model_validate({field_key: 7})
    numeric_coerced = _NumericCredentialField.model_validate({field_key: "9"})

    assert numeric_exact.password == 7
    assert numeric_coerced.password == 9
    assert type(numeric_coerced.password) is int


def test_subclass_without_credential_fields_defers_unresolved_forward_reference() -> (
    None
):
    class _DeferredNode(SecureBaseModel):
        child: _LaterTarget | None = None

    assert _DeferredNode.__pydantic_complete__ is False

    class _LaterTarget(SecureBaseModel):
        label: str

    _DeferredNode.model_rebuild(_types_namespace={"_LaterTarget": _LaterTarget})
    node = _DeferredNode(child=_LaterTarget(label="  leaf  "))

    assert node.model_dump() == {"child": {"label": "leaf"}}
