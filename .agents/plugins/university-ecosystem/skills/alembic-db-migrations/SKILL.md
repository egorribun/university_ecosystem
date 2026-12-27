---
name: alembic-db-migrations
description: Use when modifying SQLAlchemy 2.0 ORM models or creating/validating Alembic database migrations in university_ecosystem. Enforces lazy=noload, ADR-036 dual defaults, UUIDv7 PKs, and 100% Tier 0 migration coverage.
---

# Alembic & SQLAlchemy 2.0 Migrations Runbook

## 1. Mandatory SQLAlchemy Model Invariants (`app/models/`)

1. **`lazy="noload"` (CI Gate MOD-30-01)**: Every `relationship(...)` MUST declare `lazy="noload"`. Load related entities explicitly at call sites with `.options(selectinload(...))` or `.options(joinedload(...))`.
2. **Dual Defaults (ADR-036)**: Every effective column default MUST provide BOTH Python `default=...` and SQL `server_default=...` so fresh ORM instances validate via Pydantic without triggering `MissingGreenlet`.
3. **Primary Keys**: Use `UUID7PrimaryKeyMixin` (`app/models/mixins.py`) for new tables requiring time-ordered UUIDv7 IDs.
4. **Dual Foreign Keys**: Explicitly declare `foreign_keys=[...]` whenever a table has multiple FKs to the same target table.
5. **SQLite Unit Test Isolation**: Preserve graceful `OperationalError` handling in `_set_rls_user` for localized SQLite tests.

## 2. Database Role Boundaries

- `ue_app`: backend API and outbox worker (DML only, `NOSUPERUSER NOBYPASSRLS`).
- `ue_worker`: notifications worker (`ue_rls_bypass`).
- `ue_migrator`: Alembic migrations only (`MIGRATION_DATABASE_URL`, mapped to `DATABASE_URL` in Compose).

## 3. Creating & Validating Migrations

1. Generate or edit the migration under `alembic/versions/` targeting PostgreSQL (remember the MVP baseline `202611020000_mvp_baseline.py` is irreversible).
2. Validate against a local test database (mirrors `make db-validate`):
   ```powershell
   uv run alembic upgrade head
   uv run alembic check
   ```
3. **Tier 0 Coverage Gate (ADR-047)**: All files in `alembic/versions/` are Tier 0 and require **100% line, statement, branch, and function coverage**. Add unit/migration tests exercising every branch of the new revision and verify:
   ```powershell
   uv run pytest tests --cov=alembic/versions --cov-branch --cov-report=term-missing
   ```
