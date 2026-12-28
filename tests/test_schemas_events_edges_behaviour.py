"""Behaviour checks for event input string bounding rules."""

from datetime import UTC, datetime

import pytest
from pydantic import ValidationError

from app.schemas.events import EventCreate, EventUpdate

_STARTS_AT = datetime(2027, 5, 1, 10, 0, tzinfo=UTC)
_ENDS_AT = datetime(2027, 5, 1, 12, 0, tzinfo=UTC)

_MSG_128 = "The event field must not exceed 128 characters"
_MSG_512 = "The event field must not exceed 512 characters"
_MSG_2048 = "The event field must not exceed 2048 characters"
_MSG_20000 = "The event field must not exceed 20000 characters"

_BOUNDED_FIELDS: tuple[tuple[str, int, str], ...] = (
    ("title", 512, _MSG_512),
    ("title_en", 512, _MSG_512),
    ("location", 512, _MSG_512),
    ("location_en", 512, _MSG_512),
    ("speaker", 512, _MSG_512),
    ("event_type", 128, _MSG_128),
    ("event_type_en", 128, _MSG_128),
    ("image_url", 2048, _MSG_2048),
    ("description", 20_000, _MSG_20000),
    ("description_en", 20_000, _MSG_20000),
    ("about", 20_000, _MSG_20000),
    ("about_en", 20_000, _MSG_20000),
)

_FIELD_LIMITS: tuple[tuple[str, int], ...] = tuple(
    (field, limit) for field, limit, _ in _BOUNDED_FIELDS
)

_CLEAN_STR_FIELDS: tuple[tuple[str, int, str], ...] = (
    ("title", 512, _MSG_512),
    ("location", 512, _MSG_512),
    ("speaker", 512, _MSG_512),
    ("description", 20_000, _MSG_20000),
    ("about", 20_000, _MSG_20000),
)

_CLEAN_STR_LIMITS: tuple[tuple[str, int], ...] = tuple(
    (field, limit) for field, limit, _ in _CLEAN_STR_FIELDS
)

_PROTECTED_WHITESPACE_FIELDS: tuple[tuple[str, int, str], ...] = (
    ("title", 512, _MSG_512),
    ("description", 20_000, _MSG_20000),
)

_NON_SPACE_WHITESPACE: tuple[str, ...] = (
    "\t",
    "\n",
    "\r",
    "\u00a0",
    "\u2003",
    " \t ",
    " \u00a0",
)


def _create_event(**overrides: object) -> EventCreate:
    payload: dict[str, object] = {
        "title": "Campus Seminar",
        "starts_at": _STARTS_AT,
        "ends_at": _ENDS_AT,
    }
    payload.update(overrides)
    return EventCreate.model_validate(payload)


def _assert_too_long(
    exc_info: pytest.ExceptionInfo[ValidationError],
    field: str,
    expected_message: str,
) -> None:
    errors = exc_info.value.errors()
    assert len(errors) == 1
    error = errors[0]
    assert error["type"] == "value_error"
    assert error["loc"] == (field,)
    assert error["msg"] == f"Value error, {expected_message}"
    ctx = error.get("ctx")
    assert ctx is not None
    assert str(ctx["error"]) == expected_message


def test_event_create_allows_none_and_empty_optional_fields() -> None:
    event = _create_event(
        description="",
        title_en="   ",
        description_en=None,
        location="",
        location_en=None,
        event_type=None,
        event_type_en=None,
        speaker="",
        image_url="",
        about="",
        about_en=None,
    )

    assert event.title == "Campus Seminar"
    assert event.description == ""
    assert event.title_en is None
    assert event.description_en is None
    assert event.location == ""
    assert event.location_en is None
    assert event.event_type is None
    assert event.event_type_en is None
    assert event.speaker == ""
    assert event.image_url == ""
    assert event.about == ""
    assert event.about_en is None


def test_event_update_allows_omitted_and_explicit_null_nullable_fields() -> None:
    empty_update = EventUpdate()
    assert empty_update.model_fields_set == set()

    null_update = EventUpdate.model_validate(
        {
            "title_en": None,
            "description": None,
            "description_en": None,
            "location": None,
            "location_en": None,
            "event_type": None,
            "event_type_en": None,
            "speaker": None,
            "image_url": None,
            "about": None,
            "about_en": None,
        }
    )

    assert null_update.title_en is None
    assert null_update.description is None
    assert null_update.description_en is None
    assert null_update.location is None
    assert null_update.location_en is None
    assert null_update.event_type is None
    assert null_update.event_type_en is None
    assert null_update.speaker is None
    assert null_update.image_url is None
    assert null_update.about is None
    assert null_update.about_en is None


@pytest.mark.parametrize(("field", "limit"), _FIELD_LIMITS)
def test_event_create_accepts_shorter_and_exact_limit_text(
    field: str, limit: int
) -> None:
    shorter = "x" * (limit - 1)
    exact_ascii = "a" * limit
    exact_non_ascii = "\u00e9" * limit

    assert getattr(_create_event(**{field: shorter}), field) == shorter
    assert getattr(_create_event(**{field: exact_ascii}), field) == exact_ascii
    assert getattr(_create_event(**{field: exact_non_ascii}), field) == exact_non_ascii


@pytest.mark.parametrize(("field", "limit"), _FIELD_LIMITS)
def test_event_create_strips_outer_whitespace_before_bounding(
    field: str, limit: int
) -> None:
    base_ascii = "a" * limit
    base_non_ascii = "\u65e5" * limit

    assert getattr(_create_event(**{field: base_ascii + " "}), field) == base_ascii
    assert getattr(_create_event(**{field: base_ascii + "   "}), field) == base_ascii
    assert getattr(_create_event(**{field: base_ascii + "\t"}), field) == base_ascii
    assert getattr(_create_event(**{field: "  " + base_ascii}), field) == base_ascii
    assert (
        getattr(_create_event(**{field: base_non_ascii + "  "}), field)
        == base_non_ascii
    )


@pytest.mark.parametrize("suffix", ("\x0b", "\x0c"))
def test_event_create_strips_control_whitespace_on_image_url(suffix: str) -> None:
    expected = "a" * 2048
    assert _create_event(image_url=expected + suffix).image_url == expected


@pytest.mark.parametrize(("field", "limit"), _CLEAN_STR_LIMITS)
def test_event_create_trims_control_protected_ascii_spaces(
    field: str, limit: int
) -> None:
    base_ascii = "a" * limit
    base_non_ascii = "\u65e5" * limit
    interior_expected = "a" * (limit - 1) + " "

    assert getattr(_create_event(**{field: base_ascii + " \x00"}), field) == base_ascii
    assert (
        getattr(_create_event(**{field: base_ascii + "   \x00"}), field) == base_ascii
    )
    assert (
        getattr(_create_event(**{field: base_non_ascii + "  \x00"}), field)
        == base_non_ascii
    )
    assert (
        getattr(_create_event(**{field: "a" * (limit - 1) + "  \x00"}), field)
        == interior_expected
    )


def test_event_create_trims_spaces_after_stripping_trailing_tab_and_control() -> None:
    event = _create_event(title="a" * 512 + " \x00\t")
    assert event.title == "a" * 512


def test_event_create_bounds_blank_title_before_non_blank_check() -> None:
    with pytest.raises(ValidationError) as stripped_exc:
        _create_event(title=" " * 515)
    stripped_errors = stripped_exc.value.errors()
    assert len(stripped_errors) == 1
    assert stripped_errors[0]["type"] == "value_error"
    assert stripped_errors[0]["loc"] == ("title",)
    assert stripped_errors[0]["msg"] == "Value error, Event title must not be empty"

    with pytest.raises(ValidationError) as protected_blank_exc:
        _create_event(title="\x00" + " " * 515 + "\x00")
    protected_blank_errors = protected_blank_exc.value.errors()
    assert len(protected_blank_errors) == 1
    assert protected_blank_errors[0]["type"] == "value_error"
    assert protected_blank_errors[0]["loc"] == ("title",)
    assert (
        protected_blank_errors[0]["msg"] == "Value error, Event title must not be empty"
    )

    with pytest.raises(ValidationError) as protected_tab_exc:
        _create_event(title="\x00" + " " * 512 + "\t\x00")
    _assert_too_long(protected_tab_exc, "title", _MSG_512)


@pytest.mark.parametrize(
    ("field", "limit", "expected_message"), _PROTECTED_WHITESPACE_FIELDS
)
@pytest.mark.parametrize("suffix", _NON_SPACE_WHITESPACE)
def test_event_create_rejects_control_protected_non_space_whitespace(
    field: str, limit: int, expected_message: str, suffix: str
) -> None:
    with pytest.raises(ValidationError) as exc_info:
        _create_event(**{field: "a" * limit + suffix + "\x00"})

    _assert_too_long(exc_info, field, expected_message)


def test_event_create_rejects_control_protected_leading_spaces_past_limit() -> None:
    with pytest.raises(ValidationError) as exc_info:
        _create_event(title="\x00  " + "a" * 512)

    _assert_too_long(exc_info, "title", _MSG_512)


@pytest.mark.parametrize(("field", "limit", "expected_message"), _BOUNDED_FIELDS)
def test_event_create_rejects_excess_non_whitespace_on_all_bounded_fields(
    field: str, limit: int, expected_message: str
) -> None:
    samples = (
        "a" * (limit + 1),
        "\u00e9" * limit + "\u65e5",
        "a" * (limit - 1) + " b",
    )
    for sample in samples:
        with pytest.raises(ValidationError) as exc_info:
            _create_event(**{field: sample})
        _assert_too_long(exc_info, field, expected_message)


@pytest.mark.parametrize(("field", "limit", "expected_message"), _BOUNDED_FIELDS)
def test_event_update_bounds_all_fields(
    field: str, limit: int, expected_message: str
) -> None:
    exact_non_ascii = "\u00e9" * limit
    exact_update = EventUpdate.model_validate({field: exact_non_ascii})
    assert getattr(exact_update, field) == exact_non_ascii
    assert exact_update.model_fields_set == {field}

    stripped_space_update = EventUpdate.model_validate({field: "a" * limit + "  "})
    assert getattr(stripped_space_update, field) == "a" * limit
    assert stripped_space_update.model_fields_set == {field}

    stripped_tab_update = EventUpdate.model_validate({field: "a" * limit + "\t"})
    assert getattr(stripped_tab_update, field) == "a" * limit
    assert stripped_tab_update.model_fields_set == {field}

    with pytest.raises(ValidationError) as exc_info:
        EventUpdate.model_validate({field: "a" * limit + "x"})
    _assert_too_long(exc_info, field, expected_message)


@pytest.mark.parametrize(("field", "limit", "expected_message"), _CLEAN_STR_FIELDS)
def test_event_update_bounds_control_protected_whitespace(
    field: str, limit: int, expected_message: str
) -> None:
    trimmed_update = EventUpdate.model_validate({field: "a" * limit + "  \x00"})
    assert getattr(trimmed_update, field) == "a" * limit
    assert trimmed_update.model_fields_set == {field}

    for suffix in ("\t", "\u00a0"):
        with pytest.raises(ValidationError) as exc_info:
            EventUpdate.model_validate({field: "a" * limit + suffix + "\x00"})
        _assert_too_long(exc_info, field, expected_message)
