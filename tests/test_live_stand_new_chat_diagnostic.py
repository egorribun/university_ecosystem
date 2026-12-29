import pytest

from scripts import live_stand_playwright_evidence as evidence
from tests.test_live_stand_forwarding_diagnostic import line


def record():
    return dict(
        schema=5,
        scenario="new-chat-search",
        project="desktop",
        attempt=0,
        dialogs=0,
        searchKept=None,
        options=0,
        matching=0,
        alerts=0,
        statuses=0,
        searches=[{"status": 200, "results": 1}],
        identity=[{"status": 200, "afterDialog": True}],
    )


def parsed(value, retained=False):
    return evidence._live_playwright_reconnect_diagnostics(
        line(value, retained), retained=retained
    )


@pytest.mark.parametrize(
    "delta",
    [
        {},
        {"project": "mobile", "attempt": 1},
        {"searchKept": True},
        {"searchKept": False},
        {"dialogs": 32, "options": 32, "matching": 32, "alerts": 32, "statuses": 32},
        {"searches": [], "identity": []},
        {"searches": [{"status": 429, "results": None}] * 4},
        {"identity": [{"status": 401, "afterDialog": False}] * 4},
        {
            "searches": [{"status": 599, "results": 32}],
            "identity": [{"status": 599, "afterDialog": True}],
        },
    ],
)
def test_accepts_counts_and_status_codes(delta):
    value = record() | delta
    for retained in (False, True):
        assert parsed(value, retained) == [value]


@pytest.mark.parametrize(
    "delta",
    [
        {"extra": "secret"},
        {"schema": True},
        {"scenario": "new-chat"},
        {"project": "private@example.test"},
        {"attempt": 2},
        {"dialogs": 33},
        {"options": -1},
        {"matching": True},
        {"alerts": 1.5},
        {"statuses": "1"},
        {"searchKept": 1},
        {"searchKept": "Receiver Person"},
        {"searches": None},
        {"searches": [{"status": 200, "results": 1}] * 5},
        {"searches": ["private"]},
        {"searches": [{"status": 600, "results": 1}]},
        {"searches": [{"status": 200, "results": 33}]},
        {"searches": [{"status": 200, "results": 1, "name": "private"}]},
        {"identity": [{"status": 200}]},
        {"identity": [{"status": "200", "afterDialog": True}]},
        {"identity": [{"status": 200, "afterDialog": 1}]},
        {"identity": [{"status": 200, "afterDialog": True}] * 5},
    ],
)
def test_rejects_anything_else(delta):
    for retained in (False, True):
        assert parsed(record() | delta, retained) == []
