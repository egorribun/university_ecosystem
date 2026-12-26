"""More cases of the PostgreSQL JSON server-default comparator.

Scope, computed defaults and equal or drifting expressions are covered in
``test_alembic_env_compare_server_default.py``.
"""

from __future__ import annotations

import pytest
import sqlalchemy as sa
from alembic.autogenerate.api import AutogenContext
from alembic.operations.ops import AlterColumnOp
from alembic.runtime.migration import MigrationContext
from alembic.util import PriorityDispatchResult
from sqlalchemy.dialects import postgresql

from app.core.db.alembic_json_server_defaults import compare_json_server_default


def _run_comparator(
    inspected_column: sa.Column[object] | sa.Column[str],
    metadata_column: sa.Column[object] | sa.Column[str],
) -> tuple[PriorityDispatchResult, AlterColumnOp]:
    autogen_context = AutogenContext(
        MigrationContext.configure(dialect=postgresql.dialect())
    )
    alter_op = AlterColumnOp("push_subscriptions", "topics")
    result = compare_json_server_default(
        autogen_context,
        alter_op,
        None,
        "push_subscriptions",
        "topics",
        inspected_column,
        metadata_column,
    )
    return result, alter_op


@pytest.mark.parametrize("identity_side", ["inspected", "metadata"])
def test_continues_without_modifying_op_for_identity_defaults(
    identity_side: str,
) -> None:
    normal_column = sa.Column(
        "topics",
        sa.JSON(),
        server_default=sa.text("'[]'::json"),
    )
    identity_column = sa.Column("topics", sa.JSON(), sa.Identity())
    inspected_column, metadata_column = (
        (identity_column, normal_column)
        if identity_side == "inspected"
        else (normal_column, identity_column)
    )

    result, alter_op = _run_comparator(inspected_column, metadata_column)

    assert result is PriorityDispatchResult.CONTINUE
    assert alter_op.existing_server_default is False
    assert alter_op.modify_server_default is False


def test_treats_a_string_default_and_the_same_expression_as_equal() -> None:
    inspected_column = sa.Column("topics", sa.JSON(), server_default="'[]'::json")
    metadata_column = sa.Column(
        "topics", sa.JSON(), server_default=sa.text("'[]'::json")
    )

    result, alter_op = _run_comparator(inspected_column, metadata_column)

    assert result is PriorityDispatchResult.STOP
    assert alter_op.existing_server_default is inspected_column.server_default
    assert alter_op.modify_server_default is False


@pytest.mark.parametrize(
    ("inspected_default", "metadata_default"),
    [
        pytest.param(
            "'[]'::json",
            "'[\"alerts\"]'::json",
            id="different_string_defaults",
        ),
        pytest.param(
            None,
            sa.text("'[]'::json"),
            id="added_model_default_from_none",
        ),
        pytest.param(
            sa.text("'[]'::json"),
            None,
            id="dropped_model_default_to_none",
        ),
    ],
)
def test_stops_and_records_model_default_when_rendered_defaults_differ(
    inspected_default: str | sa.TextClause | None,
    metadata_default: str | sa.TextClause | None,
) -> None:
    inspected_column = sa.Column("topics", sa.JSON(), server_default=inspected_default)
    metadata_column = sa.Column("topics", sa.JSON(), server_default=metadata_default)

    result, alter_op = _run_comparator(inspected_column, metadata_column)

    assert result is PriorityDispatchResult.STOP
    assert alter_op.existing_server_default is inspected_column.server_default
    assert alter_op.modify_server_default is metadata_column.server_default


def test_compares_bound_literal_values_inside_sql_expression_defaults() -> None:
    inspected_column = sa.Column(
        "topics",
        sa.JSON(),
        server_default=sa.func.json_build_array("news"),
    )
    different_metadata_column = sa.Column(
        "topics",
        sa.JSON(),
        server_default=sa.func.json_build_array("events"),
    )

    diff_result, diff_alter_op = _run_comparator(
        inspected_column,
        different_metadata_column,
    )

    assert diff_result is PriorityDispatchResult.STOP
    assert diff_alter_op.existing_server_default is inspected_column.server_default
    assert (
        diff_alter_op.modify_server_default is different_metadata_column.server_default
    )

    matching_string_metadata_column = sa.Column(
        "topics",
        sa.JSON(),
        server_default="json_build_array('news')",
    )

    match_result, match_alter_op = _run_comparator(
        inspected_column,
        matching_string_metadata_column,
    )

    assert match_result is PriorityDispatchResult.STOP
    assert match_alter_op.existing_server_default is inspected_column.server_default
    assert match_alter_op.modify_server_default is False


@pytest.mark.parametrize("expression_side", ["inspected", "metadata"])
def test_renders_both_sides_using_postgresql_dialect_rules(
    expression_side: str,
) -> None:
    pg_expression = sa.cast(sa.literal("[]"), sa.JSON())[0]
    pg_rendered_text = "CAST('[]' AS JSON) -> 0"

    if expression_side == "inspected":
        inspected_column = sa.Column("topics", sa.JSON(), server_default=pg_expression)
        metadata_column = sa.Column(
            "topics", sa.JSON(), server_default=pg_rendered_text
        )
    else:
        inspected_column = sa.Column(
            "topics", sa.JSON(), server_default=pg_rendered_text
        )
        metadata_column = sa.Column("topics", sa.JSON(), server_default=pg_expression)

    result, alter_op = _run_comparator(inspected_column, metadata_column)

    assert result is PriorityDispatchResult.STOP
    assert alter_op.existing_server_default is inspected_column.server_default
    assert alter_op.modify_server_default is False


@pytest.mark.parametrize(
    ("table", "column"),
    [("push_subscriptions", "keys"), ("other_table", "topics")],
    ids=["another-column", "another-table"],
)
def test_leaves_every_other_json_column_to_alembic(table: str, column: str) -> None:
    autogen_context = AutogenContext(
        MigrationContext.configure(dialect=postgresql.dialect())
    )
    alter_op = AlterColumnOp(table, column)

    result = compare_json_server_default(
        autogen_context,
        alter_op,
        None,
        table,
        column,
        sa.Column(column, sa.JSON(), server_default="'[]'::json"),
        sa.Column(column, sa.JSON(), server_default="'{}'::json"),
    )

    assert result is PriorityDispatchResult.CONTINUE
    assert alter_op.modify_server_default is False
