from typing import Any

from pydantic import BaseModel as _PydanticBaseModel
from pydantic import ConfigDict, StringConstraints

# NIST SP 800-63B / BE-API-002: never silently strip leading or trailing
# whitespace from credential fields; login verifies raw passwords verbatim.
_PASSWORD_FIELDS: frozenset[str] = frozenset(
    {"password", "current_password", "new_password"}
)


class SecureBaseModel(_PydanticBaseModel):
    """
    Project-wide base model with security hardening.
    - extra="forbid": Rejects unknown fields to prevent Mass Assignment (OWASP API3:2023)
    - validate_assignment=True: Ensures runtime validation when mutating fields
    - str_strip_whitespace=True: Standardizes non-password string inputs
    """

    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        validate_assignment=True,
        strict=False,
    )

    @classmethod
    def __pydantic_init_subclass__(cls, **kwargs: Any) -> None:
        super().__pydantic_init_subclass__(**kwargs)
        rebuilt = False
        for field_name in _PASSWORD_FIELDS:
            field_info = cls.model_fields.get(field_name)
            if field_info is not None and field_info.annotation is str:
                field_info.metadata.append(StringConstraints(strip_whitespace=False))
                rebuilt = True
        if rebuilt:
            cls.model_rebuild(force=True)
