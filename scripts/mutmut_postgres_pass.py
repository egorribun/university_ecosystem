"""Ask the PostgreSQL tests about mutation survivors, before the full-map pass.

The mutation run uses SQLite and deselects every ``integration`` test, so code
that only PostgreSQL runs (row locks, row level security, advisory locks, server
side SQL) survives although a test of the repository would fail on it. This pass
takes the survivors of the functions listed in ``POSTGRES_TESTS`` and runs them
again in an ordinary controlled mutmut run: the same unmutated control, the same
kill rules and a share of the same time box, but with a migrated PostgreSQL
database and those tests as the map. Every worker gets its own copy of the
database. What the pass does not kill goes on to the full-map confirmation as
before. A server that does not start fails the shard: its survivors would
otherwise look measured.
"""

from __future__ import annotations

import contextlib
import ipaddress
import json
import math
import os
import re
import secrets
import signal
import sys
import time
import traceback
from collections.abc import Callable, Iterator, Mapping, Sequence
from pathlib import Path
from typing import Any

from scripts.mutmut_controlled_runner import write_round_records
from scripts.mutmut_universe import get_mutmut_config

POSTGRES_IMAGE = "pgvector/pgvector:pg17@sha256:ac08538c6f8b9904c33c8224c5e5706dbe760aca29db1d096972b4052c22a75d"
# An operator's own server (a role that may create databases); without it the
# pass starts a throwaway container.
SERVER_URL_ENV = "MUTMUT_POSTGRES_SERVER_URL"
# Set only for the PostgreSQL run: the migrated database every worker copies.
TEMPLATE_ENV = "MUTMUT_POSTGRES_TEMPLATE_DATABASE"
_ROOT = Path(__file__).resolve().parent.parent
_STATS_PATH = Path("mutants/mutmut-stats.json")
_READINESS_SECONDS = 90.0
# The part of the confirmation box that the pass may use, the server included.
BOX_SHARE_SECONDS = 600
_OUTCOMES_FILENAME = "postgres-pass.json"
_ROUNDS_FILENAME = "postgres-pass-rounds.json"
_KILLED = 1
_SURVIVED = 0
_AMBIENT_ENV_UNSET = (
    "DATABASE_URL_FILE",
    "USE_TESTCONTAINERS_POSTGRES",
    "PYTEST_XDIST_WORKER",
)
_DATABASE_NAME_RE = re.compile(r"[a-z0-9_]{1,63}\Z", re.ASCII)

# The PostgreSQL tests of the functions below, with their usual seconds (a module
# fixture included, because every mutant process builds it again).
_TEST_SECONDS = {
    "tests/integration/test_chat_message_notifications_postgres.py::test_soft_delete_removes_every_recipient_entry_of_this_tenant_only": 1.9,
    "tests/integration/test_cli_migrate_passwords_postgres.py::test_global_inventory_denies_empty_and_hidden_rows_without_role_membership[empty]": 10.4,
    "tests/integration/test_cli_migrate_passwords_postgres.py::test_preflight_counts_active_bcrypt_rows_across_rls[empty]": 10.6,
    "tests/integration/test_dlq_retry_postgres.py::test_retry_completed_job_waits_for_worker_and_preserves_state": 1.2,
    "tests/integration/test_email_change_postgres.py::test_two_confirmations_of_one_link_change_the_address_once": 11.5,
    "tests/integration/test_login_lockout_postgres.py::test_queued_guesses_record_one_failure_and_answer_alike[source_lock-first]": 11.6,
    "tests/integration/test_login_lockout_postgres.py::test_sign_ins_of_one_account_take_turns_on_its_row": 20.0,
    "tests/integration/test_membership_retry_postgres.py::test_removal_waits_for_sender_timestamp_without_deadlock": 1.1,
    "tests/integration/test_mfa_email_otp_postgres.py::test_postgres_baseline_two_connection_security_races": 13.0,
    "tests/integration/test_news_media_claim_postgres.py::test_two_concurrent_news_claims_serialize_on_one_asset": 8.1,
    "tests/integration/test_notification_outbox_postgres.py::test_scheduler_ticks_commit_one_campus_reminder_and_outbox": 5.6,
    "tests/integration/test_pgvector_startup_postgres.py::test_disabled_search_recovers_after_real_postgres_extension_error": 1.2,
    "tests/integration/test_pgvector_startup_postgres.py::test_enabled_search_fails_closed_on_real_postgres_extension_error": 1.2,
    "tests/integration/test_push_subscription_ownership_postgres.py::test_concurrent_claims_leave_the_row_bound_to_its_final_owner": 1.4,
    "tests/integration/test_quarantine_reservations_postgres.py::test_independent_workers_cannot_overbook_one_storage_scope": 5.2,
    "tests/integration/test_quarantine_reservations_postgres.py::test_inventory_never_drops_a_charge_over_a_repeated_reservation_id": 5.1,
    "tests/integration/test_quarantine_reservations_postgres.py::test_inventory_skips_an_object_that_is_already_charged": 5.1,
    "tests/integration/test_quarantine_reservations_postgres.py::test_pending_reservation_survives_absence_observation_and_late_put": 5.1,
    "tests/integration/test_receipt_lifecycle_postgres.py::test_message_deletion_does_not_release_unexpired_receipt[history]": 1.3,
    "tests/integration/test_schedule_conflicts_postgres.py::test_concurrent_creates_recheck_teacher_conflict_after_transaction_lock": 2.8,
    "tests/integration/test_schedule_conflicts_postgres.py::test_concurrent_updates_recheck_group_conflict_after_commit": 2.4,
    "tests/integration/test_schedule_teacher_account_postgres.py::test_a_teacher_of_another_tenant_is_neither_listed_nor_linked": 12.5,
    "tests/integration/test_schema_agreement_postgres.py::test_models_and_migrations_produce_the_same_schema": 12.5,
    "tests/integration/test_tenant_rls_postgres.py::test_event_image_cleanup_retains_rls_hidden_legacy_reference": 12.2,
    "tests/integration/test_tenant_rls_postgres.py::test_weekly_cleanup_preserves_rls_hidden_subscriptions[normal-empty]": 10.4,
    "tests/integration/test_tenant_rls_postgres.py::test_weekly_cleanup_schema_drift_rejects_before_stale_delete[missing-fk]": 10.3,
    "tests/integration/test_vector_service_postgres.py::test_vector_service_filters_nan_before_limit[fills-limit]": 1.2,
    "tests/security/test_mfa_race.py::test_mfa_challenge_race_condition": 2.6,
    "tests/test_durable_replay_postgres.py::test_committed_send_replays_after_pending_state_loss[deleted]": 1.4,
    "tests/test_outbox_ordering_postgres.py::test_batch_orders_nullable_sequence_keys_and_scopes_aggregate_type": 1.2,
    "tests/test_outbox_ordering_postgres.py::test_locked_predecessor_blocks_successor_but_allows_another_aggregate": 1.6,
    "tests/test_partition_role_isolation_postgres.py::test_maintenance_created_leaf_is_not_directly_writable_by_runtime": 9.9,
    "tests/test_partition_role_isolation_postgres.py::test_privileged_maintenance_prunes_an_expired_leaf": 9.8,
    "tests/test_partition_role_isolation_postgres.py::test_runtime_login_is_refused_before_partition_ddl_and_cannot_prune": 9.5,
    "tests/test_partition_role_isolation_postgres.py::test_strict_maintenance_surfaces_a_failed_creation_after_isolation": 9.6,
    "tests/test_runtime_grants_postgres.py::test_a_fresh_server_is_narrowed_without_a_second_bootstrap": 12.3,
}

# mutmut function key -> the tests that execute its PostgreSQL code in their call
# phase (a kill is only counted for a failing call).
# tests/test_mutmut_postgres_pass.py keeps every entry pointing at real code.
_FUNCTION_TESTS: dict[str, tuple[str, ...]] = {
    "app.auth.mfa.challenge.x_get_challenge": (
        "tests/security/test_mfa_race.py::test_mfa_challenge_race_condition",
    ),
    "app.auth.mfa.lifecycle.x_collect_mfa_session_revocations": (
        "tests/integration/test_email_change_postgres.py::test_two_confirmations_of_one_link_change_the_address_once",
    ),
    "app.auth.mfa.lifecycle.x_invalidate_email_change_tokens": (
        "tests/integration/test_email_change_postgres.py::test_two_confirmations_of_one_link_change_the_address_once",
    ),
    "app.auth.mfa.lifecycle.x_reset_user_mfa": (
        "tests/integration/test_mfa_email_otp_postgres.py::test_postgres_baseline_two_connection_security_races",
    ),
    "app.auth.mfa.recovery.x_generate_recovery_codes": (
        "tests/integration/test_mfa_email_otp_postgres.py::test_postgres_baseline_two_connection_security_races",
    ),
    "app.auth.mfa.totp.x_start_totp_enrollment": (
        "tests/integration/test_mfa_email_otp_postgres.py::test_postgres_baseline_two_connection_security_races",
    ),
    "app.cli.migrate_passwords.x__count_bcrypt_users": (
        "tests/integration/test_cli_migrate_passwords_postgres.py::test_global_inventory_denies_empty_and_hidden_rows_without_role_membership[empty]",
    ),
    "app.cli.migrate_passwords.x__report_bcrypt_users": (
        "tests/integration/test_cli_migrate_passwords_postgres.py::test_preflight_counts_active_bcrypt_rows_across_rls[empty]",
    ),
    "app.core.db.listeners.x_set_pg_tenant_context": (
        "tests/integration/test_chat_message_notifications_postgres.py::test_soft_delete_removes_every_recipient_entry_of_this_tenant_only",
    ),
    "app.core.db.schema_drift.x__is_validated_not_null_check": (
        "tests/integration/test_schema_agreement_postgres.py::test_models_and_migrations_produce_the_same_schema",
    ),
    "app.core.lifespan.x__handle_schema_and_extensions": (
        "tests/integration/test_pgvector_startup_postgres.py::test_disabled_search_recovers_after_real_postgres_extension_error",
        "tests/integration/test_pgvector_startup_postgres.py::test_enabled_search_fails_closed_on_real_postgres_extension_error",
    ),
    "app.management.weekly_cleanup.x__delete_orphaned_subscriptions": (
        "tests/integration/test_tenant_rls_postgres.py::test_weekly_cleanup_preserves_rls_hidden_subscriptions[normal-empty]",
        "tests/integration/test_tenant_rls_postgres.py::test_weekly_cleanup_schema_drift_rejects_before_stale_delete[missing-fk]",
    ),
    "app.repositories.chat_repository.x\u01c1ChatRepository\u01c1_send_receipt_clock": (
        "tests/test_durable_replay_postgres.py::test_committed_send_replays_after_pending_state_loss[deleted]",
    ),
    "app.repositories.chat_repository.x\u01c1ChatRepository\u01c1create_message": (
        "tests/integration/test_membership_retry_postgres.py::test_removal_waits_for_sender_timestamp_without_deadlock",
    ),
    "app.repositories.chat_repository.x\u01c1ChatRepository\u01c1get_messages": (
        "tests/integration/test_receipt_lifecycle_postgres.py::test_message_deletion_does_not_release_unexpired_receipt[history]",
    ),
    "app.repositories.news_repository.x\u01c1NewsRepository\u01c1claim_news_media_asset": (
        "tests/integration/test_news_media_claim_postgres.py::test_two_concurrent_news_claims_serialize_on_one_asset",
    ),
    "app.repositories.schedule_repository.x\u01c1ScheduleRepository\u01c1get_for_update_fresh": (
        "tests/integration/test_schedule_conflicts_postgres.py::test_concurrent_updates_recheck_group_conflict_after_commit",
    ),
    "app.repositories.schedule_repository.x\u01c1ScheduleRepository\u01c1lock_schedule_mutations": (
        "tests/integration/test_schedule_conflicts_postgres.py::test_concurrent_creates_recheck_teacher_conflict_after_transaction_lock",
    ),
    "app.services.audit_service.x\u01c1SecureAuditService\u01c1record_domain_events": (
        "tests/integration/test_schedule_teacher_account_postgres.py::test_a_teacher_of_another_tenant_is_neither_listed_nor_linked",
    ),
    "app.services.auth.known_devices.x\u01c1KnownDevices\u01c1_replace": (
        "tests/integration/test_login_lockout_postgres.py::test_sign_ins_of_one_account_take_turns_on_its_row",
        "tests/security/test_mfa_race.py::test_mfa_challenge_race_condition",
    ),
    "app.services.auth.lockout.x\u01c1LockoutService\u01c1_acquire_email_transaction_lock": (
        "tests/integration/test_login_lockout_postgres.py::test_queued_guesses_record_one_failure_and_answer_alike[source_lock-first]",
    ),
    "app.services.content_media.x_delete_unreferenced_owned_event_image": (
        "tests/integration/test_tenant_rls_postgres.py::test_event_image_cleanup_retains_rls_hidden_legacy_reference",
    ),
    "app.services.notifications.schedule_reminders.x__generate_schedule_reminders": (
        "tests/integration/test_notification_outbox_postgres.py::test_scheduler_ticks_commit_one_campus_reminder_and_outbox",
    ),
    "app.services.notifications.schedule_reminders.x_generate_schedule_reminders": (
        "tests/integration/test_notification_outbox_postgres.py::test_scheduler_ticks_commit_one_campus_reminder_and_outbox",
    ),
    "app.services.partition_manager.x__has_partition_ddl_authority": (
        "tests/test_partition_role_isolation_postgres.py::test_maintenance_created_leaf_is_not_directly_writable_by_runtime",
    ),
    "app.services.partition_manager.x__isolate_audit_partitions": (
        "tests/test_partition_role_isolation_postgres.py::test_maintenance_created_leaf_is_not_directly_writable_by_runtime",
    ),
    "app.services.partition_manager.x__prune_expired_partition": (
        "tests/test_partition_role_isolation_postgres.py::test_privileged_maintenance_prunes_an_expired_leaf",
    ),
    "app.services.partition_manager.x__role_exists": (
        "tests/test_partition_role_isolation_postgres.py::test_maintenance_created_leaf_is_not_directly_writable_by_runtime",
    ),
    "app.services.partition_manager.x_ensure_partitions_exist": (
        "tests/test_partition_role_isolation_postgres.py::test_maintenance_created_leaf_is_not_directly_writable_by_runtime",
        "tests/test_partition_role_isolation_postgres.py::test_runtime_login_is_refused_before_partition_ddl_and_cannot_prune",
        "tests/test_partition_role_isolation_postgres.py::test_strict_maintenance_surfaces_a_failed_creation_after_isolation",
        "tests/test_runtime_grants_postgres.py::test_a_fresh_server_is_narrowed_without_a_second_bootstrap",
    ),
    "app.services.push_topics.x_upsert_user_topics": (
        "tests/integration/test_push_subscription_ownership_postgres.py::test_concurrent_claims_leave_the_row_bound_to_its_final_owner",
    ),
    "app.services.quarantine.x\u01c1QuarantineService\u01c1_ensure_scope_row": (
        "tests/integration/test_quarantine_reservations_postgres.py::test_independent_workers_cannot_overbook_one_storage_scope",
    ),
    "app.services.quarantine.x\u01c1QuarantineService\u01c1_mark_deleting_batch": (
        "tests/integration/test_quarantine_reservations_postgres.py::test_pending_reservation_survives_absence_observation_and_late_put",
    ),
    "app.services.quarantine.x\u01c1QuarantineService\u01c1ensure_inventory_complete": (
        "tests/integration/test_quarantine_reservations_postgres.py::test_inventory_never_drops_a_charge_over_a_repeated_reservation_id",
        "tests/integration/test_quarantine_reservations_postgres.py::test_inventory_skips_an_object_that_is_already_charged",
    ),
    "app.services.runtime_grants.x_lock_runtime_grants": (
        "tests/test_partition_role_isolation_postgres.py::test_maintenance_created_leaf_is_not_directly_writable_by_runtime",
    ),
    "app.services.runtime_grants.x_narrow_runtime_grants": (
        "tests/test_runtime_grants_postgres.py::test_a_fresh_server_is_narrowed_without_a_second_bootstrap",
    ),
    "app.services.schedule_service.x\u01c1ScheduleService\u01c1create_schedule": (
        "tests/integration/test_schedule_conflicts_postgres.py::test_concurrent_creates_recheck_teacher_conflict_after_transaction_lock",
    ),
    "app.services.schedule_teacher_links.x_require_teacher_account": (
        "tests/integration/test_schedule_teacher_account_postgres.py::test_a_teacher_of_another_tenant_is_neither_listed_nor_linked",
    ),
    "app.services.vector_service.x\u01c1VectorService\u01c1search_similar_with_scores": (
        "tests/integration/test_vector_service_postgres.py::test_vector_service_filters_nan_before_limit[fills-limit]",
    ),
    "app.workers.dead_letter_queue.x\u01c1DeadLetterQueue\u01c1get_jobs_ready_for_retry": (
        "tests/integration/test_dlq_retry_postgres.py::test_retry_completed_job_waits_for_worker_and_preserves_state",
    ),
    "app.workers.outbox.x\u01c1OutboxWorker\u01c1_fetch_batch": (
        "tests/test_outbox_ordering_postgres.py::test_batch_orders_nullable_sequence_keys_and_scopes_aggregate_type",
        "tests/test_outbox_ordering_postgres.py::test_locked_predecessor_blocks_successor_but_allows_another_aggregate",
    ),
    "app.workers.outbox.x\u01c1OutboxWorker\u01c1_process_claimed_event": (
        "tests/test_outbox_ordering_postgres.py::test_locked_predecessor_blocks_successor_but_allows_another_aggregate",
    ),
}
POSTGRES_TESTS: dict[str, dict[str, float]] = {
    function: {test: _TEST_SECONDS[test] for test in tests}
    for function, tests in _FUNCTION_TESTS.items()
}


def function_key(mutant_name: str) -> str:
    """The key of mutmut's test map for one mutant."""
    return mutant_name.replace("__init__.", "").partition("__mutmut_")[0]


def candidates(mutant_names: Sequence[str]) -> list[str]:
    return [name for name in mutant_names if function_key(name) in POSTGRES_TESTS]


def postgres_stats(mutant_names: Sequence[str]) -> dict[str, Any]:
    """A mutmut stats map that sends each mutant to its PostgreSQL tests."""
    tests_by_function: dict[str, list[str]] = {}
    durations: dict[str, float] = {}
    for name in mutant_names:
        tests = POSTGRES_TESTS[function_key(name)]
        tests_by_function[function_key(name)] = sorted(tests)
        durations.update(tests)
    return {
        "tests_by_mangled_function_name": tests_by_function,
        "duration_by_test": durations,
        "stats_time": 0.0,
    }


def _database_url(server_url: str, database: str, *, driver: str) -> str:
    from sqlalchemy.engine import make_url

    return (
        make_url(server_url)
        .set(drivername=driver, database=database)
        .render_as_string(hide_password=False)
    )


def _execute(server_url: str, statement: str) -> None:
    """Run one statement outside a transaction on the maintenance database."""
    import psycopg

    url = _database_url(server_url, "postgres", driver="postgresql")
    with psycopg.connect(url, autocommit=True, connect_timeout=5) as connection:
        connection.execute(statement)


def _wait_for_server(server_url: str) -> None:
    deadline = time.monotonic() + _READINESS_SECONDS
    while True:
        try:
            _execute(server_url, "SELECT 1")
            return
        except Exception:
            if time.monotonic() >= deadline:
                raise
            time.sleep(1)


def _validated_database_name(name: str) -> str:
    if _DATABASE_NAME_RE.fullmatch(name) is None:
        raise ValueError(f"invalid PostgreSQL database name: {name!r}")
    return name


def _validate_server_url(server_url: str) -> None:
    from sqlalchemy.engine import make_url

    parsed = make_url(server_url)
    try:
        loopback = ipaddress.ip_address(parsed.host or "").is_loopback
    except ValueError:
        loopback = False
    if (
        not loopback
        or parsed.username != "test"
        or not parsed.password
        or parsed.port is None
        or not 1 <= parsed.port <= 65535
        or parsed.port == 5432
        or bool(parsed.query)
    ):
        raise ValueError(
            f"{SERVER_URL_ENV} must target a loopback PostgreSQL server as user 'test' "
            "with a password, a non-5432 port, and no query parameters."
        )


@contextlib.contextmanager
def server() -> Iterator[str]:
    """Yield the URL of a server the pass may create databases on."""
    configured = os.environ.get(SERVER_URL_ENV)
    if configured:
        _validate_server_url(configured)
        _wait_for_server(configured)
        yield configured
        return
    import docker

    client = docker.from_env()
    password = secrets.token_hex(16)
    try:
        container = client.containers.run(
            POSTGRES_IMAGE,
            ["-c", "fsync=off", "-c", "max_connections=200"],
            detach=True,
            environment={"POSTGRES_USER": "test", "POSTGRES_PASSWORD": password},
            ports={"5432/tcp": ("127.0.0.1", None)},
            tmpfs={"/var/lib/postgresql/data": ""},
        )
        try:
            container.reload()
            bindings = container.ports.get("5432/tcp") or ()
            port = bindings[0]["HostPort"] if bindings else ""
            if not port or port == "5432":
                raise RuntimeError(
                    "the PostgreSQL container published no usable loopback port"
                )
            url = f"postgresql://test:{password}@127.0.0.1:{port}/postgres"
            _wait_for_server(url)
            yield url
        finally:
            container.remove(force=True, v=True)
    finally:
        client.close()


def _run_in_child(run: Callable[[], object], environment: dict[str, str]) -> None:
    """Run in a fork, so that the parent imports neither the app nor its settings."""
    for stream in (sys.stdout, sys.stderr):
        with contextlib.suppress(OSError, ValueError):
            stream.flush()
    pid = os.fork()
    if pid == 0:
        code = 1
        try:
            for key in _AMBIENT_ENV_UNSET:
                os.environ.pop(key, None)
            os.environ.update(environment)
            run()
            code = 0
        except SystemExit as exc:
            if isinstance(exc.code, int):
                code = exc.code
            else:
                code = 0 if exc.code is None else 1
            if code != 0:
                traceback.print_exc()
        except BaseException:
            traceback.print_exc()
        finally:
            # ``os._exit`` drops buffered output.
            for stream in (sys.stdout, sys.stderr):
                with contextlib.suppress(OSError, ValueError):
                    stream.flush()
            os._exit(code)
    try:
        code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
    except BaseException:
        with contextlib.suppress(OSError):
            os.kill(pid, signal.SIGTERM)
        with contextlib.suppress(OSError):
            os.waitpid(pid, 0)
        raise
    if code != 0:
        raise RuntimeError(f"the PostgreSQL pass failed in a child (exit code {code})")


def _migrate() -> None:
    from alembic.config import main

    main(argv=["-c", str(_ROOT / "alembic.ini"), "upgrade", "head"])


def prepare_databases(server_url: str) -> dict[str, str]:
    """Migrate the template and return the environment of the PostgreSQL run."""
    run_id = secrets.token_hex(6)
    template = _validated_database_name(f"test_mutmut_{run_id}_template")
    # The one name shape a listed test accepts for a server it did not start.
    parent = _validated_database_name(f"test_{secrets.token_hex(10)}")
    _execute(server_url, f'CREATE DATABASE "{template}"')
    try:
        _run_in_child(
            _migrate,
            {
                "DATABASE_URL": _database_url(
                    server_url, template, driver="postgresql+asyncpg"
                ),
                "ENVIRONMENT": "testing",
                "SECRET_KEY": secrets.token_urlsafe(48),
            },
        )
        _execute(server_url, f'CREATE DATABASE "{parent}" TEMPLATE "{template}"')
    except BaseException:
        with contextlib.suppress(Exception):
            _execute(server_url, f'DROP DATABASE IF EXISTS "{template}" WITH (FORCE)')
        raise
    parent_url = _database_url(server_url, parent, driver="postgresql+asyncpg")
    return {
        SERVER_URL_ENV: server_url,
        TEMPLATE_ENV: template,
        "DATABASE_URL": parent_url,
        # Tests that would otherwise start a server of their own use this one.
        "MIGRATION_ROUNDTRIP_DATABASE_URL": parent_url,
        "RUN_INTEGRATION_TESTS": "1",
        # Several of the listed tests refuse to run unless pytest-timeout is
        # told not to look for a debugger.
        "PYTEST_ADDOPTS": "--timeout-disable-debugger-detection",
        "UNIVERSITY_ECOSYSTEM_PYTEST_ALLOW_DATABASE_RESET": "1",
    }


def drop_databases(server_url: str, environment: Mapping[str, str]) -> None:
    """Drop the parent and template databases created for one pass."""
    from sqlalchemy.engine import make_url

    names = [
        name
        for name in (
            make_url(environment["DATABASE_URL"]).database
            if "DATABASE_URL" in environment
            else None,
            environment.get(TEMPLATE_ENV),
        )
        if name
    ]
    for name in names:
        validated = _validated_database_name(name)
        _execute(server_url, f'DROP DATABASE IF EXISTS "{validated}" WITH (FORCE)')


def worker_database_url() -> str | None:
    """Copy the template for this worker; ``None`` outside a PostgreSQL run."""
    template = os.environ.get(TEMPLATE_ENV)
    if not template:
        return None
    template = _validated_database_name(template)
    server_url = os.environ[SERVER_URL_ENV]
    database = _worker_database()
    _execute(server_url, f'DROP DATABASE IF EXISTS "{database}" WITH (FORCE)')
    _execute(server_url, f'CREATE DATABASE "{database}" TEMPLATE "{template}"')
    return _database_url(server_url, database, driver="postgresql+asyncpg")


def drop_worker_database() -> None:
    if os.environ.get(TEMPLATE_ENV):
        _execute(
            os.environ[SERVER_URL_ENV],
            f'DROP DATABASE IF EXISTS "{_worker_database()}" WITH (FORCE)',
        )


def _worker_database() -> str:
    template = _validated_database_name(os.environ[TEMPLATE_ENV])
    return _validated_database_name(f"{template}_{os.getpid()}")


def _verdicts(cli: Any, mutant_names: Sequence[str]) -> list[tuple[Any, str, Any]]:
    get_mutmut_config(cli)
    found, _ = cli.collect_source_file_mutation_data(mutant_names=list(mutant_names))
    wanted = set(mutant_names)
    return [(data, name, code) for data, name, code in found if name in wanted]


def _restore_survivors(cli: Any, mutant_names: Sequence[str]) -> dict[str, list[str]]:
    """Sort the PostgreSQL run's outcomes; what it did not kill survives again."""
    outcomes: dict[str, list[str]] = {"killed": [], "survived": [], "no_verdict": []}
    changed = {}
    verdicts = _verdicts(cli, mutant_names)
    if {name for _, name, _ in verdicts} != set(mutant_names):
        raise RuntimeError("the PostgreSQL pass ended with missing verdicts")
    for data, name, code in verdicts:
        if code == _KILLED:
            outcomes["killed"].append(name)
            continue
        outcomes["survived" if code == _SURVIVED else "no_verdict"].append(name)
        data.exit_code_by_key[name] = _SURVIVED
        changed[id(data)] = data
    for data in changed.values():
        data.save()
    return {outcome: sorted(names) for outcome, names in outcomes.items()}


def _unrun(
    outcomes: dict[str, list[str]], rounds: dict[str, dict[str, float]]
) -> dict[str, dict[str, float]]:
    """What the pass left unrun of each survivor it has not judged completely."""
    unrun = {}
    for name in outcomes["survived"] + outcomes["no_verdict"]:
        tests = POSTGRES_TESTS[function_key(name)]
        record = rounds.get(name) or {
            "mapped_tests": len(tests),
            "mapped_seconds": math.fsum(tests.values()),
            "run_tests": 0,
            "run_seconds": 0.0,
        }
        missing = record["mapped_tests"] - record["run_tests"]
        if missing > 0:
            unrun[name] = {
                "tests": missing,
                "seconds": max(0.0, record["mapped_seconds"] - record["run_seconds"]),
            }
    return unrun


def clear_pass_report(report_path: Path) -> None:
    """Remove any previous PostgreSQL pass report before a fresh confirmation."""
    report_path.with_name(_OUTCOMES_FILENAME).unlink(missing_ok=True)


def load_unrun(report_path: Path) -> dict[str, dict[str, float | int]]:
    """Read the unrun PostgreSQL tests recorded beside ``report_path``."""
    pass_path = report_path.with_name(_OUTCOMES_FILENAME)
    if not pass_path.is_file():
        return {}
    unrun: dict[str, dict[str, float | int]] = json.loads(
        pass_path.read_text(encoding="utf-8")
    )["unrun"]
    return unrun


def apply_unrun(
    rounds: Mapping[str, Mapping[str, float | int]],
    unrun: Mapping[str, Mapping[str, float | int]],
) -> dict[str, dict[str, float | int]]:
    """Return a copy of ``rounds`` with any unrun PostgreSQL tests added."""
    updated = {name: dict(record) for name, record in rounds.items()}
    for name, missing in unrun.items():
        if name in updated:
            updated[name]["mapped_tests"] += missing["tests"]
            updated[name]["mapped_seconds"] += missing["seconds"]
    return updated


def mark_unrun(report_path: Path) -> None:
    """Make a survivor the PostgreSQL tests did not judge a survivor of a cut map.

    Adding the unrun PostgreSQL tests to a mutant's record lets the gate and the
    summary treat it like any other cut map: it satisfies no registered
    equivalent.
    """
    unrun = load_unrun(report_path)
    if not unrun:
        return
    report = json.loads(report_path.read_text(encoding="utf-8"))
    write_round_records(report_path, apply_unrun(report["rounds"], unrun))


def run_postgres_pass(
    mutant_names: Sequence[str],
    *,
    cli: Any,
    confirm: Callable[[list[str], int, Path], object],
    box_seconds: float,
    report_path: Path,
) -> list[str]:
    """Return the survivors that the PostgreSQL tests did not kill.

    ``confirm`` is the ordinary confirmation run of the given survivors within
    the given seconds, writing its own rounds to the given path; here it runs
    in a child with the PostgreSQL environment.

    The pass runs first, so the full-map confirmation cannot use up its time,
    and everything it spends, the server included, comes out of ``box_seconds``
    but never more than ``BOX_SHARE_SECONDS``. A server that does not start, or
    a run whose unmutated control fails, fails the shard.
    """
    clear_pass_report(report_path)
    selected = list(dict.fromkeys(candidates(mutant_names)))
    if not selected:
        return list(mutant_names)
    deadline = time.monotonic() + min(box_seconds, BOX_SHARE_SECONDS)
    full_stats = _STATS_PATH.read_bytes()
    pg_report = report_path.with_name(_ROUNDS_FILENAME)
    pg_report.unlink(missing_ok=True)
    with server() as server_url:
        environment = prepare_databases(server_url)
        failed = False
        try:
            remaining = max(1, int(deadline - time.monotonic()))
            _STATS_PATH.write_text(
                json.dumps(postgres_stats(selected)), encoding="utf-8"
            )
            try:
                _run_in_child(
                    lambda: confirm(selected, remaining, pg_report), environment
                )
                # Read the PostgreSQL pass's own rounds before deleting its report.
                rounds = json.loads(pg_report.read_text(encoding="utf-8"))["rounds"]
            finally:
                pg_report.unlink(missing_ok=True)
                _STATS_PATH.write_bytes(full_stats)
            outcomes = _restore_survivors(cli, selected)
        except BaseException:
            failed = True
            raise
        finally:
            if failed:
                with contextlib.suppress(Exception):
                    drop_databases(server_url, environment)
            else:
                drop_databases(server_url, environment)
    print(
        f"    PostgreSQL tests: {len(selected)} survivors asked, "
        f"{len(outcomes['killed'])} killed, {len(outcomes['survived'])} survived, "
        f"{len(outcomes['no_verdict'])} without a verdict"
    )
    report_path.with_name(_OUTCOMES_FILENAME).write_text(
        json.dumps(
            {
                "schema_version": 1,
                "selected": selected,
                **outcomes,
                "unrun": _unrun(outcomes, rounds),
            },
            sort_keys=True,
        ),
        encoding="utf-8",
    )
    killed = set(outcomes["killed"])
    return [name for name in mutant_names if name not in killed]
