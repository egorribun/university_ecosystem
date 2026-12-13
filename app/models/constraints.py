"""Named CHECK constraints shared by models and migrations.

Character columns are declared as unbounded ``String()`` and bounded by a
``length(<column>) <= <limit>`` CHECK instead of ``String(<limit>)``. PostgreSQL
can add such a CHECK as ``NOT VALID`` and validate it without rewriting the table
or holding an ``ACCESS EXCLUSIVE`` lock for the scan, whereas changing a
``varchar(n)`` length needs a type change (which cannot touch a column that a
generated column such as ``events.search_vector`` reads). The migration linter
also rejects ``varchar(n)`` DDL, so the bound lives in the constraint and the
model declares the same one; ``tests/integration/test_schema_agreement_postgres.py``
compares the two catalogs.
"""

from __future__ import annotations

from sqlalchemy import CheckConstraint


def max_length_check(table: str, column: str, limit: int) -> CheckConstraint:
    """Bound ``column`` to ``limit`` characters; NULL stays allowed by the CHECK."""
    return CheckConstraint(
        f"length({column}) <= {limit}", name=f"ck_{table}_{column}_max_length"
    )
