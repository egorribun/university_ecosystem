"""Audit records that releases 1.0.0 and 1.0.1 wrote still verify (ADR-068).

The rows below were not made by this code. The grade, schedule and dead-letter
services of the two release tags wrote them into a PostgreSQL database that the
same tag had migrated, signed with the test key of this file, and they are
copied as stored. A change of the canonical form, of what a signature covers or
of the rows a verification reads shows here as a released chain that no longer
verifies. Do not write these rows again with newer code.
"""

from __future__ import annotations

import json
import sys
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path
from typing import NamedTuple
from uuid import UUID

import pytest
from prometheus_client import CollectorRegistry
from sqlalchemy import create_engine, null
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.models.domain_events import AuditChainHead, StoredEvent
from app.services import audit_chain_check
from app.services.audit_chain_check import FAULTY_METRIC, METRIC, AuditChainCheck
from app.services.audit_service import (
    AuditChainReport,
    AuditMarkOutcome,
    SecureAuditService,
)
from tests.helpers.log_events import captured_log_events

_ZERO = "0" * 64


def _hex(groups: str) -> str:
    """A digest as the release stored it, written here in groups of bytes."""
    return bytes.fromhex(groups).hex()


class _Row(NamedTuple):
    """One row of ``stored_events``; payload and metadata as the stored text."""

    event_type: str
    aggregate_type: str
    aggregate_id: str
    payload: str
    metadata: str | None
    sequence: int | None
    prev_hash: str | None
    hash: str | None
    created_at: str


_RECORDS = (
    # v1.0.0: grade, actor
    _Row(
        "GRADE_ASSIGNED",
        "grade",
        "01a2be20-9a44-7429-80a3-de6f7d2751bd",
        r'{"student_id": "01a2be20-9a01-7de4-b96f-7af7990fe70e", "subject": "\u041c\u0430\u0442\u0435\u043c\u0430\u0442\u0438\u0447\u0435\u0441\u043a\u0438\u0439 \u0430\u043d\u0430\u043b\u0438\u0437 \u00abII\u00bb", "score": 4.5, "assessment_type": "exam", "assigned_by": "01a2be20-9a01-75ad-987d-0f40be8fc377"}',
        r'{"actor_id": "01a2be20-9a01-75ad-987d-0f40be8fc377", "_audit_signature_version": 2}',
        1,
        _ZERO,
        _hex(
            "9fe7 487f d9f2 f816 9a04 1d96 9e5a 2d27 4160 45f1 4da6 d791 a392 14cc 2aef 8f4c"
        ),
        "2026-12-28T19:28:57.419864",
    ),
    _Row(
        "GRADE_MODIFIED",
        "grade",
        "01a2be20-9a44-7429-80a3-de6f7d2751bd",
        r'{"old_score": 4.5, "new_score": 100.0, "reason": "\u043f\u0435\u0440\u0435\u0441\u0434\u0430\u0447\u0430 \"\u0434\u043e\u0441\u0440\u043e\u0447\u043d\u043e\"\n", "modified_by": "01a2be20-9a01-75ad-987d-0f40be8fc377", "current_state": {"student_id": "01a2be20-9a01-7de4-b96f-7af7990fe70e", "subject": "\u041c\u0430\u0442\u0435\u043c\u0430\u0442\u0438\u0447\u0435\u0441\u043a\u0438\u0439 \u0430\u043d\u0430\u043b\u0438\u0437 \u00abII\u00bb", "score": 100.0, "assessment_type": "exam"}}',
        r'{"actor_id": "01a2be20-9a01-75ad-987d-0f40be8fc377", "_audit_signature_version": 2}',
        2,
        _hex(
            "9fe7 487f d9f2 f816 9a04 1d96 9e5a 2d27 4160 45f1 4da6 d791 a392 14cc 2aef 8f4c"
        ),
        _hex(
            "14a3 4e7b 86f5 5d28 c9c7 7feb 4963 f50e 5a64 4c00 a87f e84a 9fa0 68ff 082e 56da"
        ),
        "2026-12-28T19:29:01.496912",
    ),
    # v1.0.0: schedule, no actor
    _Row(
        "SCHEDULE_CREATED",
        "schedule",
        "01a2be20-ba6b-76d6-98f9-41e376cdb0a1",
        r'{"group_id": "01a2be20-99fc-7b32-b2be-d849b2c7c405", "subject": "\u0424\u0438\u0437\u0438\u043a\u0430", "teacher": null, "room": "\u0430\u0443\u0434. 101", "weekday": "monday", "start_time": "2026-09-01T09:00:00+00:00", "end_time": "2026-09-01T10:30:00+00:00", "parity": "both", "lesson_type": null}',
        r'{"actor_id": null, "_audit_signature_version": 2}',
        1,
        _ZERO,
        _hex(
            "a4d8 2ee1 b113 4219 66c8 5294 556f ffd7 e81c 7a1b b8b5 ab28 6f09 0bc0 6f8f 8ea8"
        ),
        "2026-12-28T19:29:05.647528",
    ),
    _Row(
        "SCHEDULE_UPDATED",
        "schedule",
        "01a2be20-ba6b-76d6-98f9-41e376cdb0a1",
        r'{"schedule_id": "01a2be20-ba6b-76d6-98f9-41e376cdb0a1", "previous_state": {"group_id": "01a2be20-99fc-7b32-b2be-d849b2c7c405", "subject": "\u0424\u0438\u0437\u0438\u043a\u0430", "teacher": null, "room": "\u0430\u0443\u0434. 101", "weekday": "monday", "start_time": "2026-09-01T09:00:00+00:00", "end_time": "2026-09-01T10:30:00+00:00", "parity": "both", "lesson_type": null}, "current_state": {"group_id": "01a2be20-99fc-7b32-b2be-d849b2c7c405", "subject": "\u0424\u0438\u0437\u0438\u043a\u0430", "teacher": null, "room": "\u0430\u0443\u0434. 202", "weekday": "monday", "start_time": "2026-09-01T09:00:00+00:00", "end_time": "2026-09-01T10:30:00+00:00", "parity": "odd", "lesson_type": null}}',
        r'{"actor_id": null, "_audit_signature_version": 2}',
        2,
        _hex(
            "a4d8 2ee1 b113 4219 66c8 5294 556f ffd7 e81c 7a1b b8b5 ab28 6f09 0bc0 6f8f 8ea8"
        ),
        _hex(
            "79e5 538c 6725 1edf 0749 ef15 7ca7 fdf9 ddc3 818b 5510 3189 f3a5 15e0 7839 753b"
        ),
        "2026-12-28T19:29:05.661294",
    ),
    # v1.0.0: grade with one record, no actor, tenant
    _Row(
        "GRADE_ASSIGNED",
        "grade",
        "01a2be20-cace-7968-b646-bb93ad05ff8f",
        r'{"student_id": "01a2be20-bac5-7d42-8ec1-49d75de6301f", "subject": "\u041c\u0430\u0442\u0435\u043c\u0430\u0442\u0438\u0447\u0435\u0441\u043a\u0438\u0439 \u0430\u043d\u0430\u043b\u0438\u0437 \u00abII\u00bb", "score": 4.5, "assessment_type": "exam", "assigned_by": null}',
        r'{"actor_id": null, "_audit_signature_version": 2, "tenant_id": "44571a6f-ac62-5908-b2e5-34c0c92802ca"}',
        1,
        _ZERO,
        _hex(
            "157e 6c27 4bef 33b8 700a 964c eaa2 2574 c020 062d e317 3e4a 00b1 d85c 85b7 32ef"
        ),
        "2026-12-28T19:29:09.840787",
    ),
    # v1.0.0: schedule to its deletion, actor, tenant
    _Row(
        "SCHEDULE_CREATED",
        "schedule",
        "01a2be20-dad3-73ec-99f7-70554097465e",
        r'{"group_id": "01a2be20-bac4-76a8-8eb4-51ac14f1a340", "subject": "\u0424\u0438\u0437\u0438\u043a\u0430", "teacher": "\u0418\u0432\u0430\u043d\u043e\u0432\u0430 \u0410. \u0410.", "room": "\u0430\u0443\u0434. 101", "weekday": "monday", "start_time": "2026-09-01T09:00:00+00:00", "end_time": "2026-09-01T10:30:00+00:00", "parity": "both", "lesson_type": null}',
        r'{"actor_id": "01a2be20-bac5-7a7b-b0b0-a44639af6209", "_audit_signature_version": 2, "tenant_id": "44571a6f-ac62-5908-b2e5-34c0c92802ca"}',
        1,
        _ZERO,
        _hex(
            "dd51 d4a8 5fa8 8453 ad0e 7d47 0c87 984f 70ac 06bc 9ca4 84fa 8269 3fd0 d0e6 a2a0"
        ),
        "2026-12-28T19:29:13.942968",
    ),
    _Row(
        "SCHEDULE_UPDATED",
        "schedule",
        "01a2be20-dad3-73ec-99f7-70554097465e",
        r'{"schedule_id": "01a2be20-dad3-73ec-99f7-70554097465e", "previous_state": {"group_id": "01a2be20-bac4-76a8-8eb4-51ac14f1a340", "subject": "\u0424\u0438\u0437\u0438\u043a\u0430", "teacher": "\u0418\u0432\u0430\u043d\u043e\u0432\u0430 \u0410. \u0410.", "room": "\u0430\u0443\u0434. 101", "weekday": "monday", "start_time": "2026-09-01T09:00:00+00:00", "end_time": "2026-09-01T10:30:00+00:00", "parity": "both", "lesson_type": null}, "current_state": {"group_id": "01a2be20-bac4-76a8-8eb4-51ac14f1a340", "subject": "\u0424\u0438\u0437\u0438\u043a\u0430", "teacher": "\u0418\u0432\u0430\u043d\u043e\u0432\u0430 \u0410. \u0410.", "room": "\u0430\u0443\u0434. 202", "weekday": "monday", "start_time": "2026-09-01T09:00:00+00:00", "end_time": "2026-09-01T10:30:00+00:00", "parity": "odd", "lesson_type": null}}',
        r'{"actor_id": "01a2be20-bac5-7a7b-b0b0-a44639af6209", "_audit_signature_version": 2, "tenant_id": "44571a6f-ac62-5908-b2e5-34c0c92802ca"}',
        2,
        _hex(
            "dd51 d4a8 5fa8 8453 ad0e 7d47 0c87 984f 70ac 06bc 9ca4 84fa 8269 3fd0 d0e6 a2a0"
        ),
        _hex(
            "efe8 eba6 705b 06d3 e60c 80ec ce29 b7e3 e68e 58e7 7560 9a5a 2059 b339 61fc e545"
        ),
        "2026-12-28T19:29:13.956290",
    ),
    _Row(
        "SCHEDULE_DELETED",
        "schedule",
        "01a2be20-dad3-73ec-99f7-70554097465e",
        r'{"schedule_id": "01a2be20-dad3-73ec-99f7-70554097465e", "deleted": true, "subject": "\u0424\u0438\u0437\u0438\u043a\u0430", "group_id": "01a2be20-bac4-76a8-8eb4-51ac14f1a340", "previous_state": {"group_id": "01a2be20-bac4-76a8-8eb4-51ac14f1a340", "subject": "\u0424\u0438\u0437\u0438\u043a\u0430", "teacher": "\u0418\u0432\u0430\u043d\u043e\u0432\u0430 \u0410. \u0410.", "room": "\u0430\u0443\u0434. 202", "weekday": "monday", "start_time": "2026-09-01T09:00:00+00:00", "end_time": "2026-09-01T10:30:00+00:00", "parity": "odd", "lesson_type": null}}',
        r'{"actor_id": "01a2be20-bac5-7a7b-b0b0-a44639af6209", "_audit_signature_version": 2, "tenant_id": "44571a6f-ac62-5908-b2e5-34c0c92802ca"}',
        3,
        _hex(
            "efe8 eba6 705b 06d3 e60c 80ec ce29 b7e3 e68e 58e7 7560 9a5a 2059 b339 61fc e545"
        ),
        _hex(
            "cd86 f241 938e 3d4b f9f3 f8a1 e754 03bd 45dd e977 6733 e0f9 18f0 3862 f062 bd41"
        ),
        "2026-12-28T19:29:13.966622",
    ),
    # v1.0.1: grade, no actor
    _Row(
        "GRADE_ASSIGNED",
        "grade",
        "01a2be20-f5dd-7cdf-b92d-51c54719908c",
        r'{"student_id": "01a2be20-e5cf-71b0-bb31-3f9e74848a11", "subject": "\u041c\u0430\u0442\u0435\u043c\u0430\u0442\u0438\u0447\u0435\u0441\u043a\u0438\u0439 \u0430\u043d\u0430\u043b\u0438\u0437 \u00abII\u00bb", "score": 4.5, "assessment_type": "exam", "assigned_by": null}',
        r'{"actor_id": null, "_audit_signature_version": 2}',
        1,
        _ZERO,
        _hex(
            "2d14 8047 6f3b d19e a6a9 d44c 1833 848b f037 e099 e7cc c54f e624 39ac d320 cc3f"
        ),
        "2026-12-28T19:29:20.864059",
    ),
    _Row(
        "GRADE_MODIFIED",
        "grade",
        "01a2be20-f5dd-7cdf-b92d-51c54719908c",
        r'{"old_score": 4.5, "new_score": 0.3333333333333333, "reason": null, "modified_by": null, "current_state": {"student_id": "01a2be20-e5cf-71b0-bb31-3f9e74848a11", "subject": "\u041c\u0430\u0442\u0435\u043c\u0430\u0442\u0438\u0447\u0435\u0441\u043a\u0438\u0439 \u0430\u043d\u0430\u043b\u0438\u0437 \u00abII\u00bb", "score": 0.3333333333333333, "assessment_type": "exam"}}',
        r'{"actor_id": null, "_audit_signature_version": 2}',
        2,
        _hex(
            "2d14 8047 6f3b d19e a6a9 d44c 1833 848b f037 e099 e7cc c54f e624 39ac d320 cc3f"
        ),
        _hex(
            "398e 51ac e49d 86cf dd98 f732 0daf 9cf8 084e 3e6c c1e9 bf9b 283a 2400 6005 6962"
        ),
        "2026-12-28T19:29:24.931263",
    ),
    # v1.0.1: schedule to its deletion, actor
    _Row(
        "SCHEDULE_CREATED",
        "schedule",
        "01a2be21-05d3-7c3e-a272-a6de17ac8cf7",
        r'{"group_id": "01a2be20-e5cb-7196-b595-10fc26143428", "subject": "\u0424\u0438\u0437\u0438\u043a\u0430", "teacher": "\u0418\u0432\u0430\u043d\u043e\u0432\u0430 \u0410. \u0410.", "room": "\u0430\u0443\u0434. 101", "weekday": "monday", "start_time": "2026-09-01T09:00:00+00:00", "end_time": "2026-09-01T10:30:00+00:00", "parity": "both", "lesson_type": null}',
        r'{"actor_id": "01a2be20-e5cf-7cb8-b043-a60199e749f1", "_audit_signature_version": 2}',
        1,
        _ZERO,
        _hex(
            "690c 96d1 8675 5916 0cb2 29a6 8ace 2fed c169 695d 8807 319b e486 1c49 94c4 695f"
        ),
        "2026-12-28T19:29:24.952626",
    ),
    _Row(
        "SCHEDULE_UPDATED",
        "schedule",
        "01a2be21-05d3-7c3e-a272-a6de17ac8cf7",
        r'{"schedule_id": "01a2be21-05d3-7c3e-a272-a6de17ac8cf7", "previous_state": {"group_id": "01a2be20-e5cb-7196-b595-10fc26143428", "subject": "\u0424\u0438\u0437\u0438\u043a\u0430", "teacher": "\u0418\u0432\u0430\u043d\u043e\u0432\u0430 \u0410. \u0410.", "room": "\u0430\u0443\u0434. 101", "weekday": "monday", "start_time": "2026-09-01T09:00:00+00:00", "end_time": "2026-09-01T10:30:00+00:00", "parity": "both", "lesson_type": null}, "current_state": {"group_id": "01a2be20-e5cb-7196-b595-10fc26143428", "subject": "\u0424\u0438\u0437\u0438\u043a\u0430", "teacher": "\u0418\u0432\u0430\u043d\u043e\u0432\u0430 \u0410. \u0410.", "room": "\u0430\u0443\u0434. 202", "weekday": "monday", "start_time": "2026-09-01T09:00:00+00:00", "end_time": "2026-09-01T10:30:00+00:00", "parity": "odd", "lesson_type": null}}',
        r'{"actor_id": "01a2be20-e5cf-7cb8-b043-a60199e749f1", "_audit_signature_version": 2}',
        2,
        _hex(
            "690c 96d1 8675 5916 0cb2 29a6 8ace 2fed c169 695d 8807 319b e486 1c49 94c4 695f"
        ),
        _hex(
            "a946 9114 9d1f 44cc 324e 707f 0804 da2f d20c bbac c7e7 4e5d 8e40 46c9 f4f1 d81c"
        ),
        "2026-12-28T19:29:24.972214",
    ),
    _Row(
        "SCHEDULE_DELETED",
        "schedule",
        "01a2be21-05d3-7c3e-a272-a6de17ac8cf7",
        r'{"schedule_id": "01a2be21-05d3-7c3e-a272-a6de17ac8cf7", "deleted": true, "subject": "\u0424\u0438\u0437\u0438\u043a\u0430", "group_id": "01a2be20-e5cb-7196-b595-10fc26143428", "previous_state": {"group_id": "01a2be20-e5cb-7196-b595-10fc26143428", "subject": "\u0424\u0438\u0437\u0438\u043a\u0430", "teacher": "\u0418\u0432\u0430\u043d\u043e\u0432\u0430 \u0410. \u0410.", "room": "\u0430\u0443\u0434. 202", "weekday": "monday", "start_time": "2026-09-01T09:00:00+00:00", "end_time": "2026-09-01T10:30:00+00:00", "parity": "odd", "lesson_type": null}}',
        r'{"actor_id": "01a2be20-e5cf-7cb8-b043-a60199e749f1", "_audit_signature_version": 2}',
        3,
        _hex(
            "a946 9114 9d1f 44cc 324e 707f 0804 da2f d20c bbac c7e7 4e5d 8e40 46c9 f4f1 d81c"
        ),
        _hex(
            "c195 07a8 7ed2 15b3 975c 150e fc3c bcd9 a645 04ea e795 2d07 62a3 5236 1c1a 746b"
        ),
        "2026-12-28T19:29:24.984740",
    ),
    # v1.0.1: dead-letter batch
    _Row(
        "NOTIFICATION_DEAD_LETTER_RETRY",
        "notification_dead_letter_batch",
        _hex(
            "81b8 b0c1 d1f6 8777 73b2 dc14 724e 6cda d730 81ac 33f2 d258 6f79 9552 977d 8847"
        ),
        r'{"batch_count": 1}',
        r'{"actor_id": "01a2be20-e5cf-7cb8-b043-a60199e749f1", "_audit_signature_version": 2}',
        1,
        _ZERO,
        _hex(
            "2cd7 2799 89f6 05bf 90ec 9614 8339 ac1b 2d59 8b0a 57f8 e9d4 0c0e 55be 6c47 8b31"
        ),
        "2026-12-28T19:29:25.043559",
    ),
    _Row(
        "NOTIFICATION_DEAD_LETTER_PURGE",
        "notification_dead_letter_batch",
        _hex(
            "81b8 b0c1 d1f6 8777 73b2 dc14 724e 6cda d730 81ac 33f2 d258 6f79 9552 977d 8847"
        ),
        r'{"batch_count": 1}',
        r'{"actor_id": "01a2be20-e5cf-7cb8-b043-a60199e749f1", "_audit_signature_version": 2}',
        2,
        _hex(
            "2cd7 2799 89f6 05bf 90ec 9614 8339 ac1b 2d59 8b0a 57f8 e9d4 0c0e 55be 6c47 8b31"
        ),
        _hex(
            "d447 0318 3496 49ad 29b6 6fbd 1fbd ffcb e849 9afb 38c9 96c6 5f3e 93d9 58b7 8230"
        ),
        "2026-12-28T19:29:25.073143",
    ),
    # v1.0.1: grade, actor, tenant
    _Row(
        "GRADE_ASSIGNED",
        "grade",
        "01a2be21-0671-75e7-8fdb-4cc9450a2b06",
        r'{"student_id": "01a2be21-0667-7dfd-8449-7f81772909cc", "subject": "\u041c\u0430\u0442\u0435\u043c\u0430\u0442\u0438\u0447\u0435\u0441\u043a\u0438\u0439 \u0430\u043d\u0430\u043b\u0438\u0437 \u00abII\u00bb", "score": 4.5, "assessment_type": "exam", "assigned_by": "01a2be21-0667-76fd-85d8-6e2415107a92"}',
        r'{"actor_id": "01a2be21-0667-76fd-85d8-6e2415107a92", "_audit_signature_version": 2, "tenant_id": "62270dcc-02f9-5d6b-abf1-484249b92963"}',
        1,
        _ZERO,
        _hex(
            "2ca0 1bad c956 6623 6d6d b60f 982a af33 7779 6dd1 159f e065 b5c2 b26d ab7c da71"
        ),
        "2026-12-28T19:29:25.108140",
    ),
    _Row(
        "GRADE_MODIFIED",
        "grade",
        "01a2be21-0671-75e7-8fdb-4cc9450a2b06",
        r'{"old_score": 4.5, "new_score": 100.0, "reason": "\u043f\u0435\u0440\u0435\u0441\u0434\u0430\u0447\u0430 \"\u0434\u043e\u0441\u0440\u043e\u0447\u043d\u043e\"\n", "modified_by": "01a2be21-0667-76fd-85d8-6e2415107a92", "current_state": {"student_id": "01a2be21-0667-7dfd-8449-7f81772909cc", "subject": "\u041c\u0430\u0442\u0435\u043c\u0430\u0442\u0438\u0447\u0435\u0441\u043a\u0438\u0439 \u0430\u043d\u0430\u043b\u0438\u0437 \u00abII\u00bb", "score": 100.0, "assessment_type": "exam"}}',
        r'{"actor_id": "01a2be21-0667-76fd-85d8-6e2415107a92", "_audit_signature_version": 2, "tenant_id": "62270dcc-02f9-5d6b-abf1-484249b92963"}',
        2,
        _hex(
            "2ca0 1bad c956 6623 6d6d b60f 982a af33 7779 6dd1 159f e065 b5c2 b26d ab7c da71"
        ),
        _hex(
            "fcaf 005c 2896 ebef 8748 aa4f 7890 8bee 20be 3221 c07d f034 89bf 3999 60c3 ae7c"
        ),
        "2026-12-28T19:29:29.208716",
    ),
    # v1.0.1: schedule, no actor, tenant
    _Row(
        "SCHEDULE_CREATED",
        "schedule",
        "01a2be21-26b5-7052-9231-61611efa830d",
        r'{"group_id": "01a2be21-0666-74ba-a2dd-ab420497bc63", "subject": "\u0424\u0438\u0437\u0438\u043a\u0430", "teacher": null, "room": "\u0430\u0443\u0434. 101", "weekday": "monday", "start_time": "2026-09-01T09:00:00+00:00", "end_time": "2026-09-01T10:30:00+00:00", "parity": "both", "lesson_type": null}',
        r'{"actor_id": null, "_audit_signature_version": 2, "tenant_id": "62270dcc-02f9-5d6b-abf1-484249b92963"}',
        1,
        _ZERO,
        _hex(
            "2ac2 80bb 0c50 a619 df1c 72a7 006d 1a06 5b14 592c 6fd2 72d2 5108 49db 390e cdf5"
        ),
        "2026-12-28T19:29:33.368969",
    ),
    _Row(
        "SCHEDULE_UPDATED",
        "schedule",
        "01a2be21-26b5-7052-9231-61611efa830d",
        r'{"schedule_id": "01a2be21-26b5-7052-9231-61611efa830d", "previous_state": {"group_id": "01a2be21-0666-74ba-a2dd-ab420497bc63", "subject": "\u0424\u0438\u0437\u0438\u043a\u0430", "teacher": null, "room": "\u0430\u0443\u0434. 101", "weekday": "monday", "start_time": "2026-09-01T09:00:00+00:00", "end_time": "2026-09-01T10:30:00+00:00", "parity": "both", "lesson_type": null}, "current_state": {"group_id": "01a2be21-0666-74ba-a2dd-ab420497bc63", "subject": "\u0424\u0438\u0437\u0438\u043a\u0430", "teacher": null, "room": "\u0430\u0443\u0434. 202", "weekday": "monday", "start_time": "2026-09-01T09:00:00+00:00", "end_time": "2026-09-01T10:30:00+00:00", "parity": "odd", "lesson_type": null}}',
        r'{"actor_id": null, "_audit_signature_version": 2, "tenant_id": "62270dcc-02f9-5d6b-abf1-484249b92963"}',
        2,
        _hex(
            "2ac2 80bb 0c50 a619 df1c 72a7 006d 1a06 5b14 592c 6fd2 72d2 5108 49db 390e cdf5"
        ),
        _hex(
            "5dac 9fd4 18a1 600a e184 fcf4 75ba 6aca 8ec5 11c1 f281 1741 9655 0df2 de46 a1c6"
        ),
        "2026-12-28T19:29:33.382876",
    ),
)
# Outbox rows the grade writer left beside its records.
_OUTBOX = (
    _Row(
        "notification.delivery_requested",
        "NotificationBatch",
        "5d9bdde3-e8c2-4501-be80-9a0695825059",
        r'{"_schema_version": 1, "notification_ids": ["01a2be20-9a4e-7699-baf7-d9c38f08bdae"], "channel": "push", "payload_data": null}',
        None,
        None,
        None,
        None,
        "2026-12-28T19:29:01.479151",
    ),
    _Row(
        "notification.delivery_requested",
        "NotificationBatch",
        "02a642cf-7f3e-4ec3-9ac1-0b44fb934e12",
        r'{"_schema_version": 1, "notification_ids": ["01a2be21-0675-7e55-9ebd-bf2eef492c32"], "channel": "push", "payload_data": null}',
        r'{"tenant_id": "62270dcc-02f9-5d6b-abf1-484249b92963"}',
        None,
        None,
        None,
        "2026-12-28T19:29:29.156202",
    ),
)

# The released rows form this many chains, one of every shape.
_CHAINS = 9


def _signer() -> SecureAuditService:
    return SecureAuditService(signing_key=b"chain-records-of-releases-1-0-0-and-1-0-1")


def _event(number: int, row: _Row) -> StoredEvent:
    return StoredEvent(
        id=UUID(int=number),
        event_type=row.event_type,
        aggregate_type=row.aggregate_type,
        aggregate_id=row.aggregate_id,
        payload=json.loads(row.payload),
        metadata_=null() if row.metadata is None else json.loads(row.metadata),
        sequence_number=row.sequence,
        prev_hash=row.prev_hash,
        hash=row.hash,
        created_at=datetime.fromisoformat(row.created_at).replace(tzinfo=UTC),
    )


async def _database(
    path: Path, records: tuple[_Row, ...]
) -> async_sessionmaker[AsyncSession]:
    """A database that holds the released rows; record ``n`` has id ``n + 1``."""
    schema = create_engine(f"sqlite:///{path.as_posix()}")
    StoredEvent.__table__.create(schema)
    AuditChainHead.__table__.create(schema)
    schema.dispose()
    engine = create_async_engine(
        f"sqlite+aiosqlite:///{path.as_posix()}", poolclass=NullPool
    )
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    async with sessions() as db, db.begin():
        db.add_all(
            _event(number, row) for number, row in enumerate((*records, *_OUTBOX), 1)
        )
    return sessions


async def _verify(sessions: async_sessionmaker[AsyncSession]) -> AuditChainReport:
    async with sessions() as db:
        return await _signer().verify_chains(db)


async def _nightly(
    sessions: async_sessionmaker[AsyncSession],
) -> tuple[set[str], dict[str, float], dict[str, object]]:
    """Result label, faulty chains and log fields of one nightly check."""
    registry = CollectorRegistry()
    check = AuditChainCheck(registry=registry, sessions=sessions, service=_signer())
    with captured_log_events(audit_chain_check) as events:
        assert await check.run_once() is True
    samples = [sample for family in registry.collect() for sample in family.samples]
    (entry,) = events
    return (
        {s.labels["result"] for s in samples if s.name == METRIC},
        {s.labels["part"]: s.value for s in samples if s.name == FAULTY_METRIC},
        entry["extra"],
    )


@pytest.fixture(params=["installed", "python"])
def verifier(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> None:
    """Both hash checks: the extension where it is built, and the Python one."""
    if request.param == "python":
        monkeypatch.setitem(sys.modules, "rust_ext", None)


async def test_released_records_verify_and_raise_no_alarm(
    tmp_path: Path, verifier: None
) -> None:
    sessions = await _database(tmp_path / "released.sqlite", _RECORDS)

    assert await _verify(sessions) == AuditChainReport(
        chain_failures=(),
        head_problems=(),
        broken_chains=0,
        head_faults={},
        chains=_CHAINS,
        # Older than the head marks: counted, not a fault.
        unmarked=_CHAINS,
        behind=0,
    )
    result, faulty, fields = await _nightly(sessions)
    assert result == {"intact"}
    assert faulty == {"records": 0, "head_marks": 0}
    assert (fields["unmarked"], fields["broken_chains"]) == (_CHAINS, 0)


def _one_byte_changed(value: str, before: str) -> str:
    """Another digit in place of the character that follows ``before``."""
    at = value.index(before) + len(before)
    digit = "2" if value[at] == "1" else "1"
    return f"{value[:at]}{digit}{value[at + 1 :]}"


@pytest.mark.parametrize(
    ("position", "field", "before"),
    [
        pytest.param(0, "payload", '"score": 4.', id="score"),
        pytest.param(10, "metadata", '"actor_id": "', id="actor"),
        pytest.param(4, "metadata", '"tenant_id": "', id="tenant"),
        pytest.param(18, "payload", r'"room": "\u0430\u0443\u0434. ', id="room"),
        pytest.param(12, "hash", "", id="stored hash"),
        pytest.param(14, "created_at", ".", id="signed time"),
    ],
)
async def test_one_changed_byte_in_a_released_record_is_reported(
    tmp_path: Path, verifier: None, position: int, field: str, before: str
) -> None:
    records = list(_RECORDS)
    value = getattr(records[position], field)
    changed = _one_byte_changed(value, before)
    assert sum(old != new for old, new in zip(value, changed, strict=True)) == 1
    records[position] = records[position]._replace(**{field: changed})
    sessions = await _database(tmp_path / "changed.sqlite", tuple(records))

    report = await _verify(sessions)

    assert [event_id for event_id, _error in report.chain_failures] == [
        str(UUID(int=position + 1))
    ]
    result, faulty, _fields = await _nightly(sessions)
    assert result == {"damaged"}
    assert faulty == {"records": 1, "head_marks": 0}


async def test_released_chains_take_new_records_and_their_marks(
    tmp_path: Path,
) -> None:
    """What an upgraded stand does: it writes on, and an operator runs ``mark``."""
    sessions = await _database(tmp_path / "upgraded.sqlite", _RECORDS)
    signer = _signer()
    async with sessions() as db, db.begin():
        record = await signer.record_domain_event(
            db,
            event_type="GRADE_MODIFIED",
            aggregate_type=_RECORDS[0].aggregate_type,
            aggregate_id=_RECORDS[0].aggregate_id,
            payload={"new_score": 5.0},
        )
    assert record.sequence_number == 3

    async with sessions() as db, db.begin():
        outcomes = Counter(
            [
                await signer.mark_chain(db, chain)
                for chain in await signer.list_chains(db)
            ]
        )

    assert outcomes == {
        AuditMarkOutcome.MARKED: _CHAINS - 1,
        AuditMarkOutcome.CURRENT: 1,
    }
    report = await _verify(sessions)
    assert (report.is_valid, report.unmarked, report.behind) == (True, 0, 0)
