"""Behavioral tests for the PostgreSQL JSON server-default Alembic comparator."""

from __future__ import annotations

from collections.abc import Callable

import pytest
import sqlalchemy as sa
from alembic.autogenerate.api import AutogenContext
from alembic.operations.ops import AlterColumnOp
from alembic.runtime.migration import MigrationContext
from alembic.util import PriorityDispatchResult
from sqlalchemy.dialects import postgresql, sqlite
from sqlalchemy.engine.interfaces import Dialect

from app.core.db.alembic_json_server_defaults import compare_json_server_default


def _run_comparator(
    inspected_column: sa.Column[object] | sa.Column[str],
    metadata_column: sa.Column[object] | sa.Column[str],
    *,
    dialect: Dialect | None = None,
    table_name: str = "push_subscriptions",
    column_name: str = "topics",
    schema: str | None = None,
) -> tuple[PriorityDispatchResult, AlterColumnOp]:
    active_dialect = dialect if dialect is not None else postgresql.dialect()
    autogen_context = AutogenContext(MigrationContext.configure(dialect=active_dialect))
    alter_op = AlterColumnOp(table_name, column_name)
    result = compare_json_server_default(
        autogen_context,
        alter_op,
        schema,
        table_name,
        column_name,
        inspected_column,
        metadata_column,
    )
    return result, alter_op


@pytest.mark.parametrize(
    (
        "dialect_factory",
        "table_name",
        "column_name",
        "inspected_type_factory",
        "metadata_type_factory",
    ),
    [
        pytest.param(
            sqlite.dialect,
            "push_subscriptions",
            "topics",
            sa.JSON,
            sa.JSON,
            id="non_postgresql_dialect",
        ),
        pytest.param(
            postgresql.dialect,
            "user_devices",
            "topics",
            sa.JSON,
            sa.JSON,
            id="different_table_name",
        ),
        pytest.param(
            postgresql.dialect,
            "push_subscriptions",
            "payload",
            sa.JSON,
            sa.JSON,
            id="different_column_name",
        ),
        pytest.param(
            postgresql.dialect,
            "push_subscriptions",
            "topics",
            sa.String,
            sa.JSON,
            id="non_json_inspected_type",
        ),
        pytest.param(
            postgresql.dialect,
            "push_subscriptions",
            "topics",
            sa.JSON,
            sa.String,
            id="non_json_metadata_type",
        ),
    ],
)
def test_continues_without_modifying_op_when_single_scope_condition_differs(
    dialect_factory: Callable[[], Dialect],
    table_name: str,
    column_name: str,
    inspected_type_factory: Callable[[], sa.JSON | sa.String],
    metadata_type_factory: Callable[[], sa.JSON | sa.String],
) -> None:
    inspected_column = sa.Column(
        column_name,
        inspected_type_factory(),
        server_default=sa.text("'[]'::json"),
    )
    metadata_column = sa.Column(
        column_name,
        metadata_type_factory(),
        server_default=sa.text("'[\"alerts\"]'::json"),
    )

    result, alter_op = _run_comparator(
        inspected_column,
        metadata_column,
        dialect=dialect_factory(),
        table_name=table_name,
        column_name=column_name,
    )

    assert result is PriorityDispatchResult.CONTINUE
    assert alter_op.existing_server_default is False
    assert alter_op.modify_server_default is False


@pytest.mark.parametrize("default_kind", ["computed", "identity"])
@pytest.mark.parametrize("special_side", ["inspected", "metadata"])
def test_continues_without_modifying_op_for_computed_or_identity_defaults(
    default_kind: str,
    special_side: str,
) -> None:
    normal_column = sa.Column(
        "topics",
        sa.JSON(),
        server_default=sa.text("'[]'::json"),
    )
    if default_kind == "computed":
        special_column = sa.Column(
            "topics",
            sa.JSON(),
            sa.Computed("json_build_array()", persisted=True),
        )
    else:
        special_column = sa.Column("topics", sa.JSON(), sa.Identity())

    inspected_column, metadata_column = (
        (special_column, normal_column)
        if special_side == "inspected"
        else (normal_column, special_column)
    )

    result, alter_op = _run_comparator(inspected_column, metadata_column)

    assert result is PriorityDispatchResult.CONTINUE
    assert alter_op.existing_server_default is False
    assert alter_op.modify_server_default is False


@pytest.mark.parametrize(
    ("inspected_default", "metadata_default"),
    [
        pytest.param(
            sa.text("'[]'::json"),
            sa.text("'[]'::json"),
            id="equal_text_expressions",
        ),
        pytest.param(
            "'[]'::json",
            "'[]'::json",
            id="equal_string_defaults",
        ),
        pytest.param(
            "'[]'::json",
            sa.text("'[]'::json"),
            id="matching_string_and_expression",
        ),
        pytest.param(
            None,
            None,
            id="both_defaults_absent",
        ),
    ],
)
def test_stops_without_modification_when_matching_defaults_render_identically(
    inspected_default: str | sa.TextClause | None,
    metadata_default: str | sa.TextClause | None,
) -> None:
    inspected_column = sa.Column("topics", sa.JSON(), server_default=inspected_default)
    metadata_column = sa.Column("topics", sa.JSON(), server_default=metadata_default)

    result, alter_op = _run_comparator(inspected_column, metadata_column)

    assert result is PriorityDispatchResult.STOP
    assert alter_op.existing_server_default is inspected_column.server_default
    assert alter_op.modify_server_default is False


@pytest.mark.parametrize(
    ("inspected_default", "metadata_default"),
    [
        pytest.param(
            sa.text("'[]'::json"),
            sa.text("'[\"alerts\"]'::json"),
            id="different_text_expressions",
        ),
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
