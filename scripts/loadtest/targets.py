"""The one rule for what the load tooling may connect to: the local stand.

A target is ``localhost``, an address in 127.0.0.0/8 or ``[::1]``, written out in
full. The URL is matched as text, so no second spelling of an address (decimal,
hex, IPv4-mapped, a name around ``localhost``, user info) is read differently by
the HTTP client. There is no switch that turns the check off.
``helpers/core.js`` applies the same pattern inside k6.
"""

from __future__ import annotations

import re
from collections.abc import Collection

_OCTET = r"(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])"
_LOCAL_HOST = rf"(?:localhost|127(?:\.{_OCTET}){{3}}|\[::1\])"
_URL_RE = re.compile(
    rf"(?P<scheme>[a-z]+)://{_LOCAL_HOST}(?::(?P<port>[0-9]{{1,5}}))?"
    r"(?:[/?][^\s@\\#]*)?"
)


class TargetError(ValueError):
    """The URL does not point at the local stand."""


def require_local_url(url: str, schemes: Collection[str], name: str) -> str:
    """Return ``url`` if it is a local-stand URL; the message never repeats it."""
    match = _URL_RE.fullmatch(url)
    if (
        match is None
        or match["scheme"] not in schemes
        or not 0 < int(match["port"] or 80) <= 65535
    ):
        allowed = "/".join(sorted(schemes))
        raise TargetError(
            f"{name} must be a {allowed} URL of the local stand "
            "(localhost, 127.0.0.0/8 or [::1], without user info)"
        )
    return url


# Environment variable or option -> the schemes it accepts.
TARGET_SCHEMES: dict[str, frozenset[str]] = {
    "API_BASE_URL": frozenset({"http", "https"}),
    "WS_URL": frozenset({"ws", "wss"}),
    "WS_LOAD_METRICS_URL": frozenset({"http"}),
}
