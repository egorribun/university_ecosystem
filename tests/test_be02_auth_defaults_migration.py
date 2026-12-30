"""Independent auth-boolean contracts for the fresh-only MVP baseline.

Emitted DDL is recorded, not executed. These checks do not certify PostgreSQL
catalog convergence or revive deleted phase-one migration behavior.
"""

from __future__ import annotations

import pytest
import sqlalchemy as sa

import app.models  # noqa: F401  # register all mapped metadata
from app.core.database import Base
from app.core.db.retained_table_metadata import build_migration_metadata
from tests.fixtures.baseline_defaults import assert_default_columns, replace_column
from tests.fixtures.baseline_migration import BASELINE_PATH, capture_baseline

EXPECTED_COLUMNS = {
    "active_sessions.mfa_required": "false",
    "mfa_totp_enrollments.is_active": "false",
    "password_reset_tokens.used": "false",
    "email_change_tokens.used": "false",
    "recovery_codes.is_used": "false",
    "login_history.is_suspicious": "false",
    "users.is_active": "true",
    "users.mfa_required": "false",
    "invite_codes.is_active": "true",
    "invite_codes.is_used": "false",
}
# Retired runtime models remain physical baseline tables with reviewed defaults.
RETIRED_RUNTIME_TABLES = frozenset({"login_history"})

# Finite reviewed indexes referencing these ten auth columns. They must each
# occur exactly once; any extra or changed reference still reaches the shared
# fail-closed column oracle. Expectations are not read from baseline SQL.
_AUTH_INDEXES = (
    "CREATE INDEX ix_active_sessions_mfa_required ON public.active_sessions "
    "USING btree (mfa_required)",
    "CREATE INDEX ix_email_change_tokens_used ON public.email_change_tokens "
    "USING btree (used)",
    "CREATE INDEX ix_invite_codes_is_active ON public.invite_codes USING btree (is_active)",
    "CREATE INDEX ix_invite_codes_is_used ON public.invite_codes USING btree (is_used)",
    "CREATE INDEX ix_mfa_totp_enrollments_active ON public.mfa_totp_enrollments "
    "USING btree (user_id, is_active)",
    "CREATE INDEX ix_mfa_totp_enrollments_is_active ON public.mfa_totp_enrollments "
    "USING btree (is_active)",
    "CREATE INDEX ix_password_reset_tokens_used ON public.password_reset_tokens "
    "USING btree (used)",
    "CREATE INDEX ix_recovery_codes_is_used ON public.recovery_codes USING btree (is_used)",
    "CREATE INDEX ix_users_is_active ON public.users USING btree (is_active)",
    "CREATE INDEX ix_users_mfa_required ON public.users USING btree (mfa_required)",
)


def _declarations() -> dict[str, str]:
    return {
        qualified: f"{qualified.split('.', 1)[1]} boolean DEFAULT {value} NOT NULL"
        for qualified, value in EXPECTED_COLUMNS.items()
    }


def _assert_auth_defaults(statements: list[str]) -> None:
    for index in _AUTH_INDEXES:
        assert statements.count(index) == 1, index
    assert_default_columns(
        [sql for sql in statements if sql not in _AUTH_INDEXES], _declarations()
    )


def test_auth_boolean_phase_is_dual_declared() -> None:
    assert len(EXPECTED_COLUMNS) == 10
    for qualified_name, expected in EXPECTED_COLUMNS.items():
        table_name, column_name = qualified_name.split(".", 1)
        if table_name in RETIRED_RUNTIME_TABLES:
            assert table_name not in Base.metadata.tables, qualified_name
            metadata = build_migration_metadata(
                Base.metadata, dialect_name="postgresql"
            )
            retained = metadata.tables[table_name].c[column_name]
            assert retained.nullable is False, qualified_name
            assert str(retained.server_default.arg) == expected, qualified_name
            continue
        column = Base.metadata.tables[table_name].c[column_name]
        assert isinstance(column.type, sa.Boolean), qualified_name
        assert column.nullable is False, qualified_name
        assert column.default is not None, qualified_name
        assert type(column.default.arg) is bool, qualified_name
        assert column.default.arg is (expected == "true"), qualified_name
        assert column.server_default is not None, qualified_name
        assert str(column.server_default.arg).lower() == expected, qualified_name


def test_baseline_declares_every_auth_boolean_default(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, operations = capture_baseline(monkeypatch)
    _assert_auth_defaults(operations.statements)


def test_baseline_revision_remains_the_graph_root(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    migration, _ = capture_baseline(monkeypatch)
    assert migration.revision == "202611020000"
    assert migration.down_revision is None
    assert [path.name for path in sorted(BASELINE_PATH.parent.glob("*.py"))] == [
        "202611020000_mvp_baseline.py",
        "202611200001_push_binding_version.py",
        "202612130001_bound_text_columns_and_add_checks.py",
        "202612140001_add_chat_participants_joined_at.py",
        "202612220001_erase_spotify_integration_data.py",
        "202612220002_drop_spotify_integration.py",
        "202612220003_add_known_login_devices.py",
        "202612220004_add_schedule_teacher_account.py",
        "202612220005_store_news_bodies_unescaped.py",
        "202612260001_drop_semantic_search_and_profile_cover.py",
        "202612270001_add_push_subscription_sign_in.py",
        "202612270002_retire_notification_queue_jobs.py",
        "202612270003_erase_login_history.py",
        "202612270010_drop_cwv_observations.py",
        "202612270020_search_news_and_events_in_postgresql.py",
        "202612270030_add_audit_chain_heads.py",
        "202612280001_add_user_notification_language.py",
        "202612290001_add_event_is_published.py",
        "202612290002_enforce_unique_dm_chat_per_pair.py",
        "202612290003_restrict_schedule_weekday_mon_sat.py",
        "202612290004_drop_superfluous_schema_objects.py",
        "202612290005_add_notification_deliveries_created_at_index.py",
    ]


@pytest.mark.parametrize("qualified", EXPECTED_COLUMNS)
@pytest.mark.parametrize(
    "defect", ["value", "type", "nullable", "missing", "duplicate"]
)
def test_baseline_auth_defaults_reject_column_drift(
    qualified: str, defect: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, operations = capture_baseline(monkeypatch)
    before = _declarations()[qualified]
    value = EXPECTED_COLUMNS[qualified]
    replacements = {
        "value": before.replace(value, "false" if value == "true" else "true"),
        "type": before.replace("boolean", "text"),
        "nullable": before.removesuffix(" NOT NULL"),
        "missing": "",
        "duplicate": before + ",\n    " + before,
    }
    changed = replace_column(
        operations.statements, qualified.split(".", 1)[0], before, replacements[defect]
    )
    with pytest.raises(AssertionError):
        _assert_auth_defaults(changed)


@pytest.mark.parametrize(
    "extra",
    [
        "ALTER TABLE public.users ALTER COLUMN mfa_required SET DEFAULT true",
        "ALTER TABLE users ALTER COLUMN is_active DROP NOT NULL",
        "ALTER TABLE public.recovery_codes RENAME TO old_codes",
        "ALTER TABLE public.password_reset_tokens SET SCHEMA archive",
        'ALTER TABLE public.users ALTER COLUMN "mfa_required" DROP DEFAULT',
        r'ALTER TABLE public.users ALTER COLUMN U&"mfa_\0072equired" DROP DEFAULT',
    ],
)
def test_baseline_auth_defaults_reject_later_overrides(
    extra: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, operations = capture_baseline(monkeypatch)
    with pytest.raises(AssertionError):
        _assert_auth_defaults([*operations.statements, extra])


@pytest.mark.parametrize(
    "defect",
    [
        "missing",
        "duplicate",
        "changed-options",
        "changed-target",
        "unexpected-reference",
    ],
)
def test_baseline_auth_index_admission_is_exact(
    defect: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, operations = capture_baseline(monkeypatch)
    changed = list(operations.statements)
    index = _AUTH_INDEXES[0]
    if defect == "missing":
        changed.remove(index)
    elif defect == "duplicate":
        changed.append(index)
    elif defect == "changed-options":
        changed[changed.index(index)] = index + " WHERE mfa_required"
    elif defect == "changed-target":
        changed[changed.index(index)] = index.replace(
            "public.active_sessions", "public.users"
        )
    else:
        changed.append(
            index.replace("ix_active_sessions_mfa_required", "unexpected_auth_index")
        )
    with pytest.raises(AssertionError):
        _assert_auth_defaults(changed)
