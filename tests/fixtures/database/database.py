import contextlib
import os
import re
import warnings
from collections.abc import AsyncIterator
from pathlib import Path

import pytest
import pytest_asyncio
from sqlalchemy.engine import URL, make_url
from sqlalchemy.exc import ArgumentError
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.types import UUID

import app.models  # noqa: F401
from app.core import database
from app.core.database import Base, init_database

_TEST_DATABASE_NAME = re.compile(r"(?:^test|[-_]test(?:[-_]|$))", re.IGNORECASE)


_PURE_PARSER_TEST_CASES = {
    "tests/test_live_stand.py": frozenset(
        {
            "test_live_playwright_page_errors_accept_only_fixed_domains",
            "test_live_playwright_http_status_accepts_only_fixed_domains",
            "test_live_playwright_page_errors_accept_admin_hydration_domains",
            "test_live_playwright_email_otp_and_mfa_http_statuses_are_closed",
            "test_live_playwright_auth_http_parser_accepts_closed_status_mismatches",
            "test_live_playwright_story_setup_parser_accepts_closed_stages",
            "test_live_playwright_a11y_contrast_accepts_bounded_closed_records",
            "test_live_playwright_http_status_accepts_auth_status_checks",
            "test_live_playwright_http_status_rejects_malformed_records",
            "test_live_playwright_page_errors_reject_malformed_records",
            "test_live_playwright_push_observation_accepts_closed_records",
            "test_live_playwright_retry_diagnostics_accept_bounded_integer_decisions",
            "test_live_playwright_counts_reject_malformed_summary_records",
            "test_live_playwright_auth_status_rows_accept_lf_and_crlf",
            "test_live_playwright_profile_save_diagnostics_reject_malformed_records",
            "test_live_playwright_retry_diagnostics_reject_malformed_records",
            "test_live_playwright_page_errors_reject_cross_scenario_domains",
            "test_live_playwright_footer_parser_rejects_malformed_rows",
            "test_live_playwright_counts_accept_all_bounded_summary_categories",
            "test_live_playwright_rate_limit_metadata_rejects_malformed_or_unterminated_rows",
            "test_live_playwright_a11y_contrast_rejects_malformed_records",
            "test_live_playwright_story_setup_parser_accepts_closed_exception_kinds",
            "test_live_playwright_page_errors_accept_auth_roles_domain",
            "test_live_playwright_a11y_paint_parser_rejects_malformed_rows",
            "test_live_playwright_a11y_phase_parser_rejects_malformed_rows",
            "test_live_playwright_auth_ui_parser_accepts_exact_failure_records",
            "test_live_playwright_auth_registration_parser_rejects_inconsistent_phases",
            "test_live_playwright_rate_limit_metadata_accepts_bounded_logout_headers",
            "test_live_playwright_counts_accept_numeric_durations",
        }
    ),
    "tests/test_cwv_contract_vectors.py": frozenset(
        {
            "test_route_group_allowlist_is_complete_and_normalizes_url_delimiters",
            "test_origin_parser_rejects_credentials_paths_and_non_https_exactly",
        }
    ),
    "tests/test_logging_pii_redaction_contract.py": frozenset(
        {
            "test_field_names_normalize_across_naming_styles",
        }
    ),
    "tests/test_backup_paired_snapshot_restore.py": frozenset(
        {
            "test_storage_public_base_url_rejects_unsafe_root_relative_paths",
            "test_storage_public_base_url_rejects_invalid_unparsed_values",
            "test_application_storage_key_rejects_keys_outside_app_contract",
        }
    ),
    "tests/test_owned_nats_correlation.py": frozenset(
        {
            "test_http_message_must_match_intent_and_have_a_canonical_id",
            "test_single_event_requires_exact_type_and_aggregate",
            "test_each_payload_field_is_independently_bound_to_the_message",
            "test_missing_payload_fields_are_not_replaced_by_defaults",
        }
    ),
    "tests/test_live_nats_transport.py": frozenset(
        {
            "test_daemon_request_uses_only_explicit_pins",
            "test_daemon_request_refuses_unsupported_pins",
            "test_daemon_decode_matches_exact_private_metadata",
            "test_daemon_decode_refuses_nonexit_outcomes",
            "test_daemon_decode_refuses_process_or_payload_ambiguity",
            "test_daemon_decode_refuses_missing_or_different_pin",
            "test_daemon_boundaries_refuse_unusable_deadline",
            "test_daemon_boundaries_refuse_postcheck_expiry",
            "test_daemon_boundaries_share_original_deadline",
            "test_daemon_private_fields_are_not_represented",
            "test_compose_request_uses_exact_in_place_pins_and_private_environment",
            "test_compose_decode_matches_independent_resource_projection",
            "test_compose_boundaries_refuse_unadmitted_owner",
            "test_compose_prepare_refuses_unreviewed_layout",
            "test_compose_decode_refuses_process_evidence",
            "test_compose_decode_refuses_ambiguous_or_different_json",
            "test_compose_boundaries_keep_the_shared_deadline",
            "test_compose_prepare_snapshots_inputs_before_clock_callback",
            "test_compose_decode_retains_fingerprint_across_clock_callback",
            "test_compose_boundaries_refuse_missing_exact_class_fields",
            "test_compose_decode_refuses_malformed_process_field_types",
            "test_compose_decode_refuses_deeply_nested_private_json",
            "test_compose_decode_enforces_exact_json_container_depth",
        }
    ),
    "tests/test_alembic_graph_metadata.py": frozenset(
        {
            "test_literal_roots_linear_edges_and_merges_are_read_without_execution",
            "test_source_mapping_order_does_not_change_parent_order_or_graph",
            "test_ambiguous_or_dynamic_metadata_cannot_form_a_graph",
            "test_incomplete_duplicate_or_cyclic_graphs_fail_closed",
            "test_all_current_migrations_are_retained_in_the_metadata_graph",
            "test_legacy_single_parent_cli_contract_remains_unchanged",
            "test_graph_reader_has_no_execution_or_admission_entrypoint",
        }
    ),
    "tests/test_historical148_squawk_policy.py": frozenset(
        {
            "test_exact_historical_capture_matches_only_the_diagnostic_inventory",
            "test_raw_warning_failure_is_retained_without_mutating_the_capture",
            "test_warning_order_does_not_change_the_exact_multiset",
            "test_each_known_occurrence_is_exact_and_required",
            "test_span_source_and_raw_scanner_near_misses_fail_closed",
            "test_capture_provenance_and_complete_inputs_are_required",
            "test_policy_is_not_an_arbitrary_exception_document",
            "test_bounded_json_is_strict",
            "test_real_utc_expiry_boundary_has_no_caller_override",
            "test_boolean_is_not_an_integer_scanner_exit",
            "test_boolean_is_not_a_capture_exit",
            "test_unknown_nested_fields_cannot_claim_approval",
            "test_capture_source_pins_match_the_unchanged_reviewed_inputs",
            "test_every_source_pin_remains_exact",
            "test_only_bytes_are_accepted",
            "test_clock_before_the_preparation_decision_cannot_match",
            "test_correlated_policy_and_capture_changes_cannot_self_authorize",
            "test_matcher_has_no_execution_or_admission_adapter",
            "test_integer_metadata_does_not_accept_alternate_numeric_encodings",
            "test_escaped_lone_surrogates_are_rejected_without_raising",
        }
    ),
}


# These reviewed policy tests use only temporary files and subprocess fixtures.
# Skip row cleanup only; task cancellation, GC and session teardown stay active.
_DATABASE_FREE_POLICY_TEST_NAMES = frozenset(
    {
        "test_source_delta_rejects_added_marker_in_quoted_path",
        "test_source_delta_parses_forced_text_binary_hunk_with_unicode_separators",
        "test_source_delta_rejects_a_moved_legacy_marker",
        "test_source_delta_allows_unchanged_and_removed_legacy_markers",
        "test_source_delta_fails_closed_when_git_is_unavailable",
        "test_source_delta_fails_closed_on_malformed_git_diff",
        "test_source_delta_rejects_invalid_or_unavailable_base",
        "test_source_delta_does_not_surface_git_error_output",
        "test_source_delta_diagnostic_reports_count_without_untrusted_paths",
        "test_security_workflow_passes_source_base_for_supported_events",
        "test_matching_findings_allow_stale_removals",
        "test_new_finding_in_existing_file_is_rejected",
        "test_line_number_drift_does_not_create_a_new_finding",
        "test_trusted_base_rejects_new_baseline_suppression",
        "test_trusted_base_stale_addition_preserves_removal_semantics",
        "test_empty_current_results_are_valid_and_mark_baseline_stale",
        "test_path_separators_are_compared_canonically",
        "test_malformed_artifacts_fail_closed",
        "test_missing_artifact_fails_closed",
        "test_baseline_requires_explicit_false_positive_triage",
        "test_baseline_rejects_a_committed_secret_decision",
        "test_invalid_json_fails_closed",
        "test_malformed_trusted_base_fails_closed",
        "test_cli_usage_error_is_fail_closed",
        "test_empty_trusted_base_path_fails_closed",
        "test_base_baseline_alias_is_supported",
        "test_reviewed_false_positive_disposition_matches_exact_identity",
        "test_exact_new_identity_allowlists_remain_finite_and_path_scoped",
        "test_source_contract_identifier_category_is_finite_and_evidence_bound",
        "test_c6_source_contract_records_require_explicit_approval",
        "test_c6_source_contract_records_reject_mutated_identity_or_category",
        "test_v4_independent_contract_fingerprints_match_exact_identities",
        "test_external_kubernetes_secret_references_match_exact_identities",
        "test_trivy_university_secret_reference_is_exact_and_requires_approval",
        "test_new_exact_disposition_categories_reject_mutated_identities",
        "test_mfa_helm_secret_reference_is_exact_and_requires_approval",
        "test_external_secret_reference_requires_semantic_evidence_markers",
        "test_external_secret_reference_still_requires_unexpired_review",
        "test_independent_contract_fingerprint_category_remains_exact",
        "test_non_hex_dispositions_are_scoped_to_reviewed_path_and_type",
        "test_non_hex_dispositions_reject_wrong_source_or_type",
        "test_internal_demo_account_requires_both_owner_evidence_markers",
        "test_internal_demo_account_category_does_not_approve_pending_record",
        "test_reviewed_disposition_does_not_match_other_path_or_digest",
        "test_reviewed_disposition_rejects_unapproved_finding_type",
        "test_reviewed_disposition_requires_approved_owner_and_finite_dates",
        "test_reviewed_disposition_rejects_non_exact_paths",
        "test_reviewed_disposition_rejects_duplicate_identities",
        "test_reviewed_disposition_rejects_unknown_fields_and_bad_digest",
        "test_reviewed_disposition_rejects_malformed_digest_bytes",
        "test_reviewed_disposition_does_not_cover_an_unrelated_finding",
        "test_trusted_disposition_loader_uses_base_tree_not_worktree",
        "test_trusted_disposition_loader_ignores_candidate_only_artifact",
        "test_trusted_disposition_loader_rejects_duplicate_json_keys",
        "test_main_uses_trusted_exact_dispositions",
        "test_owner_authored_candidate_disposition_is_explicit_opt_in",
        "test_candidate_disposition_tamper_expiry_fails_closed",
        "test_push_can_use_accepted_head_policy_while_source_diff_uses_before_sha",
        "test_trusted_disposition_does_not_allow_new_baseline_suppression",
        "test_trusted_disposition_does_not_allow_added_inline_pragma",
        "test_disposition_file_is_protected_by_existing_owner_policy_gates",
        "test_public_compose_sentinel_matches_only_approved_identity",
        "test_public_compose_sentinel_refuses_scope_mutation",
        "test_public_compose_sentinel_expires_after_approved_date",
        "test_public_compose_sentinel_requires_each_semantic_marker",
        "test_public_compose_sentinel_identity_matches_fixed_source_literal",
        "test_approved_go_image_disposition_binds_exact_source_checksum",
    }
)


def _is_database_free_policy_case(node: object) -> bool:
    original_name = getattr(node, "originalname", None)
    node_path = getattr(node, "path", None)
    root_path = getattr(getattr(node, "config", None), "rootpath", None)
    if original_name is None or node_path is None or root_path is None:
        return False
    try:
        expected_path = (
            Path(root_path).absolute() / "tests/test_verify_secrets_baseline.py"
        )
        return (
            Path(node_path).absolute() == expected_path
            and original_name in _DATABASE_FREE_POLICY_TEST_NAMES
        )
    except (OSError, RuntimeError, TypeError, ValueError):
        return False


def _is_pure_parser_profile_case(node: object) -> bool:
    original_name = getattr(node, "originalname", None)
    node_path = getattr(node, "path", None)
    root_path = getattr(getattr(node, "config", None), "rootpath", None)
    if original_name is None or node_path is None or root_path is None:
        return False
    try:
        absolute_node_path = Path(node_path).absolute()
        absolute_root_path = Path(root_path).absolute()
        for relative_path, test_names in _PURE_PARSER_TEST_CASES.items():
            expected_path = (absolute_root_path / relative_path).absolute()
            if absolute_node_path == expected_path:
                return original_name in test_names
    except (OSError, RuntimeError, TypeError, ValueError):
        return False
    return False


def _is_sqlite_memory_database(database_url: str) -> bool:
    parsed = make_url(database_url)
    return parsed.get_backend_name() == "sqlite" and parsed.database in {
        None,
        "",
        ":memory:",
    }


def _explicit_reset_opted_in() -> bool:
    return os.environ.get("UNIVERSITY_ECOSYSTEM_PYTEST_ALLOW_DATABASE_RESET") == "1"


def _has_test_database_name(database_url: str) -> bool:
    parsed = make_url(database_url)
    database_name = Path(parsed.database or "").stem
    return bool(_TEST_DATABASE_NAME.search(database_name))


def _explicit_sqlite_sentinel_exists(database_url: str) -> bool:
    parsed = make_url(database_url)
    if parsed.get_backend_name() != "sqlite" or not parsed.database:
        return False
    sentinel = Path(f"{parsed.database}.pytest-owned")
    try:
        return sentinel.read_text(encoding="utf-8") == "university-ecosystem-pytest\n"
    except OSError:
        return False


def _has_unambiguous_database_target(database_url: str) -> bool:
    try:
        parsed = make_url(database_url)
        if parsed.drivername == "postgresql+asyncpg":
            # asyncpg may take connection identity from query parameters or
            # PG* environment variables when URL components are absent.
            return bool(
                parsed.host
                and parsed.port
                and parsed.username
                and parsed.database
                and not (parsed.query.keys() - {"ssl", "prepared_statement_cache_size"})
                and all(isinstance(value, str) for value in parsed.query.values())
            )
        if parsed.drivername == "sqlite+aiosqlite":
            if parsed.host or parsed.port or parsed.username or parsed.password:
                return False
            allowed = {
                "cached_statements",
                "check_same_thread",
                "detect_types",
                "isolation_level",
                "timeout",
                "uri",
            }
            if parsed.query.keys() - allowed:
                return False
            uri = parsed.query.get("uri")
            # URI-mode filename escapes and query options can change the actual
            # SQLite database relative to the parsed URL path.
            return uri is None or (
                isinstance(uri, str)
                and uri.strip().lower() in {"false", "no", "off", "n", "f", "0"}
            )
    except (ArgumentError, TypeError, ValueError):
        return False
    return False


def _require_safe_database_reset(database_url: str) -> None:
    mode = os.environ.get("UNIVERSITY_ECOSYSTEM_PYTEST_DATABASE_MODE", "explicit")
    external_database_url = os.environ.get(
        "UNIVERSITY_ECOSYSTEM_PYTEST_EXTERNAL_DATABASE_URL"
    )
    if not _has_unambiguous_database_target(database_url) or (
        external_database_url
        and not _has_unambiguous_database_target(external_database_url)
    ):
        raise pytest.UsageError(
            "Explicit database reset is not authorized: ambiguous database target."
        )
    reset_target = external_database_url or database_url
    if (
        external_database_url
        and not _is_sqlite_memory_database(reset_target)
        and not (
            _explicit_reset_opted_in()
            and (
                _has_test_database_name(reset_target)
                or _explicit_sqlite_sentinel_exists(reset_target)
            )
        )
    ):
        raise pytest.UsageError(
            "Explicit database reset is not authorized. Use a test-only database "
            "name (or the SQLite .pytest-owned sentinel) and explicitly opt in with "
            "UNIVERSITY_ECOSYSTEM_PYTEST_ALLOW_DATABASE_RESET=1."
        )
    if mode.startswith("harness-") or _is_sqlite_memory_database(database_url):
        return
    if _explicit_reset_opted_in() and (
        _has_test_database_name(database_url)
        or _explicit_sqlite_sentinel_exists(database_url)
    ):
        return
    raise pytest.UsageError(
        "Explicit database reset is not authorized. Use a test-only database "
        "name (or the SQLite .pytest-owned sentinel) and explicitly opt in with "
        "UNIVERSITY_ECOSYSTEM_PYTEST_ALLOW_DATABASE_RESET=1."
    )


def _authorized_reset_engine(
    expected_url: str | URL | None = None, expected_engine: AsyncEngine | None = None
) -> AsyncEngine:
    try:
        selected_url = make_url(os.environ.get("DATABASE_URL", ""))
        expected = make_url(expected_url) if expected_url is not None else selected_url
    except (ArgumentError, TypeError, ValueError):
        raise pytest.UsageError(
            "Explicit database reset is not authorized: invalid database target."
        ) from None
    _require_safe_database_reset(selected_url.render_as_string(hide_password=False))
    # init_database may reuse an existing engine. Check its actual URL rather
    # than trusting DATABASE_URL, which DATABASE_URL_FILE can override.
    init_database()
    engine = database._engine
    if (
        engine is None
        or engine.url != selected_url
        or selected_url != expected
        or (expected_engine is not None and engine is not expected_engine)
    ):
        raise pytest.UsageError(
            "Explicit database reset is not authorized: engine target mismatch."
        )
    return engine


def _maintenance_connect_kwargs(engine: AsyncEngine) -> dict[str, object]:
    # The dialect's arguments match the engine's interpretation of URL parts;
    # passing a DSN to asyncpg would decode some parts differently.
    positional, options = engine.dialect.create_connect_args(engine.url)
    if positional:
        raise pytest.UsageError(
            "Explicit database reset is not authorized: ambiguous maintenance target."
        )
    result = dict(options)
    # This option belongs to SQLAlchemy's adapter, not asyncpg.connect().
    result.pop("prepared_statement_cache_size", None)
    result["database"] = "postgres"
    return result


async def _clear_mapped_database_rows(
    *,
    is_postgresql: bool,
    expected_url: str | URL | None = None,
    expected_engine: AsyncEngine | None = None,
) -> None:
    engine = _authorized_reset_engine(expected_url, expected_engine)
    if (engine.url.get_backend_name() == "postgresql") != is_postgresql:
        raise pytest.UsageError(
            "Explicit database reset is not authorized: database dialect mismatch."
        )
    async with engine.begin() as conn:
        if is_postgresql:
            result = await conn.exec_driver_sql(
                "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public'"
            )
            existing_tables = {row[0] for row in result.all()}
            table_names = [
                f'"{table.name}"'
                for table in Base.metadata.sorted_tables
                if table.name in existing_tables
            ]
            if table_names:
                await conn.exec_driver_sql(
                    f"TRUNCATE TABLE {', '.join(table_names)} CASCADE"
                )
            return

        await conn.exec_driver_sql("PRAGMA foreign_keys=OFF")
        for table in reversed(Base.metadata.sorted_tables):
            with contextlib.suppress(Exception):
                await conn.execute(table.delete())
        await conn.exec_driver_sql("PRAGMA foreign_keys=ON")


# SQLite reads a column declared UUID as numeric: hex such as "1234e567" turns
# into a float. CHAR keeps the text.
@compiles(UUID, "sqlite")
def _compile_uuid_sqlite(_element: object, _compiler: object, **_kwargs: object) -> str:
    return "CHAR(32)"


async def create_sqlite_schema(engine: AsyncEngine) -> None:
    """Create the tables of the SQLite test database."""
    # Tables with composite PKs or PostgreSQL-specific features
    # We exclude them from create_all and create them separately
    # with SQLite-compatible schema
    excluded_tables = {
        "data_access_logs",
        "notifications",
        "notification_deliveries",
        "events",
        "event_attendance",
        "event_files",
        "stored_events",
    }

    async with engine.begin() as conn:
        await conn.exec_driver_sql("PRAGMA busy_timeout=5000")
        await conn.exec_driver_sql("PRAGMA journal_mode=WAL")

        # Create non-excluded tables
        def _create_non_excluded(connection):
            for table in Base.metadata.sorted_tables:
                if table.name not in excluded_tables:
                    try:
                        table.create(connection, checkfirst=True)
                    except Exception as e:
                        # Log and continue - some tables might have Postgres-only features
                        # like Computed columns with to_tsvector
                        warnings.warn(
                            f"Table creation failed for {table.name}: {e}", stacklevel=1
                        )

        await conn.run_sync(_create_non_excluded)

        # Create partitioned tables with modified schema for SQLite compatibility
        # DataAccessLog
        await conn.exec_driver_sql(
            """
            CREATE TABLE IF NOT EXISTS data_access_logs (
                id VARCHAR(36) PRIMARY KEY,
                actor_user_id VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
                subject_user_id VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
                resource_type VARCHAR(64) NOT NULL,
                resource_id VARCHAR(128),
                action VARCHAR(64) NOT NULL,
                context JSON,
                ip_address VARCHAR(64),
                user_agent VARCHAR(512),
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                signature VARCHAR(512)
            )
        """
        )

        # Notification
        await conn.exec_driver_sql(
            """
            CREATE TABLE IF NOT EXISTS notifications (
                id VARCHAR(36) NOT NULL,
                user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                title VARCHAR NOT NULL,
                title_en VARCHAR,
                body TEXT,
                body_en TEXT,
                type VARCHAR,
                url VARCHAR,
                dedupe_key VARCHAR(255),
                read BOOLEAN DEFAULT 0,
                read_at DATETIME,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (id, created_at)
            )
        """
        )
        await conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_notifications_user_created ON "
            "notifications(user_id, created_at)"
        )
        await conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_notifications_dupe_check ON "
            "notifications(user_id, title, url, created_at)"
        )
        await conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_notifications_user_dedupe ON "
            "notifications(user_id, dedupe_key)"
        )

        # NotificationDelivery
        await conn.exec_driver_sql(
            """
            CREATE TABLE IF NOT EXISTS notification_deliveries (
                id VARCHAR(36) NOT NULL,
                notification_id VARCHAR(36) NOT NULL,
                notification_created_at TIMESTAMP NOT NULL,
                channel VARCHAR NOT NULL DEFAULT 'inapp',
                subscription_id VARCHAR(36),
                status VARCHAR NOT NULL DEFAULT 'delivered',
                attempted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                delivered_at DATETIME,
                status_code INTEGER,
                detail TEXT,
                UNIQUE (notification_id, channel, subscription_id),
                PRIMARY KEY (id, attempted_at),
                FOREIGN KEY (notification_id, notification_created_at)
                REFERENCES notifications(id, created_at) ON DELETE CASCADE
            )
        """
        )
        await conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_notification_deliveries_notif_channel ON "
            "notification_deliveries(notification_id, channel)"
        )

        # Events table
        await conn.exec_driver_sql(
            """
            CREATE TABLE IF NOT EXISTS events (
                id VARCHAR(36) PRIMARY KEY,
                title VARCHAR NOT NULL,
                title_en VARCHAR,
                description TEXT,
                description_en TEXT,
                location VARCHAR,
                location_en VARCHAR,
                event_type VARCHAR,
                event_type_en VARCHAR,
                starts_at DATETIME NOT NULL,
                ends_at DATETIME NOT NULL,
                created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
                search_vector TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                is_active BOOLEAN DEFAULT 1,
                speaker VARCHAR,
                image_url VARCHAR,
                about TEXT,
                about_en TEXT,
                embedding TEXT,
                CONSTRAINT ck_event_time_order CHECK (ends_at > starts_at)
            )
        """
        )
        for idx in ("starts_at", "ends_at", "event_type", "created_at", "is_active"):
            await conn.exec_driver_sql(
                f"CREATE INDEX IF NOT EXISTS ix_events_{idx} ON events({idx})"
            )

        # EventAttendance table
        await conn.exec_driver_sql(
            """
            CREATE TABLE IF NOT EXISTS event_attendance (
                id VARCHAR(36) PRIMARY KEY,
                user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                event_id VARCHAR(36) NOT NULL REFERENCES events(id) ON DELETE CASCADE,
                registered_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                qr_secret VARCHAR NOT NULL,
                qr_hmac VARCHAR NOT NULL,
                UNIQUE (user_id, event_id)
            )
        """
        )
        for idx in ("user_id", "event_id", "registered_at"):
            await conn.exec_driver_sql(
                f"CREATE INDEX IF NOT EXISTS ix_event_attendance_{idx} ON "
                f"event_attendance({idx})"
            )
        await conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_event_attendance_event_user ON "
            "event_attendance(event_id, user_id)"
        )

        # EventFile table
        await conn.exec_driver_sql(
            """
            CREATE TABLE IF NOT EXISTS event_files (
                id VARCHAR(36) PRIMARY KEY,
                event_id VARCHAR(36) NOT NULL REFERENCES events(id) ON DELETE CASCADE,
                file_url VARCHAR NOT NULL,
                description VARCHAR
            )
        """
        )
        # StoredEvent table
        await conn.exec_driver_sql(
            """
            CREATE TABLE IF NOT EXISTS stored_events (
                id VARCHAR(36) PRIMARY KEY,
                event_type VARCHAR(100) NOT NULL,
                aggregate_type VARCHAR(50) NOT NULL,
                aggregate_id VARCHAR(100) NOT NULL,
                payload JSON NOT NULL,
                metadata JSON,
                version INTEGER NOT NULL DEFAULT 1,
                prev_hash VARCHAR(64),
                hash VARCHAR(64),
                subject VARCHAR(255),
                status VARCHAR(20) NOT NULL DEFAULT 'pending',
                trace_context JSON,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                processed_at DATETIME,
                error_count INTEGER NOT NULL DEFAULT 0,
                last_error VARCHAR,
                aggregate_id_uuid CHAR(32),
                sequence_number BIGINT
            )
        """
        )
        await conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_stored_events_event_type ON stored_events(event_type)"
        )
        await conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_stored_events_status ON stored_events(status)"
        )
        await conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_stored_events_pending ON stored_events(status, created_at)"
        )

        # dead_letter_jobs table
        await conn.exec_driver_sql(
            """
            CREATE TABLE IF NOT EXISTS dead_letter_jobs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                job_type VARCHAR(100) NOT NULL,
                job_hash VARCHAR(64) NOT NULL UNIQUE,
                payload TEXT NOT NULL,
                error_message TEXT,
                retry_count INTEGER NOT NULL DEFAULT 0,
                max_retries INTEGER NOT NULL DEFAULT 3,
                status VARCHAR(20) NOT NULL DEFAULT 'pending',
                next_retry_at DATETIME,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
        """
        )


@pytest_asyncio.fixture(scope="session", autouse=True)
async def prepare_database() -> AsyncIterator[tuple[URL, AsyncEngine]]:
    engine = _authorized_reset_engine()
    database_url = engine.url
    is_postgresql = engine.url.get_backend_name() == "postgresql"
    is_harness_owned = os.environ.get("UNIVERSITY_ECOSYSTEM_PYTEST_DATABASE_MODE") in {
        "harness-sqlite",
        "harness-postgres",
    }

    if is_postgresql:
        worker_id = os.environ.get("PYTEST_XDIST_WORKER")
        if worker_id:
            import asyncpg

            worker_db = engine.url.database or ""
            conn = await asyncpg.connect(**_maintenance_connect_kwargs(engine))
            try:
                exists = await conn.fetchval(
                    "SELECT 1 FROM pg_database WHERE datname = $1", worker_db
                )
                quoted_worker_db = worker_db.replace('"', '""')
                if exists:
                    await conn.execute(
                        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity "
                        "WHERE datname = $1 AND pid <> pg_backend_pid()",
                        worker_db,
                    )
                    await conn.execute(f'DROP DATABASE "{quoted_worker_db}"')
                # CREATE DATABASE must be executed outside a transaction block.
                await conn.execute(f'CREATE DATABASE "{quoted_worker_db}"')
            finally:
                await conn.close()

    if is_postgresql:
        # Create vector extension, all tables, and RLS policies for PostgreSQL
        async with engine.begin() as conn:
            await conn.exec_driver_sql("CREATE EXTENSION IF NOT EXISTS vector")
            await conn.exec_driver_sql("CREATE EXTENSION IF NOT EXISTS pg_trgm")
            await conn.run_sync(Base.metadata.create_all)
            await conn.exec_driver_sql("ALTER TABLE messages ENABLE ROW LEVEL SECURITY")
            await conn.exec_driver_sql("ALTER TABLE messages FORCE ROW LEVEL SECURITY")
            await conn.exec_driver_sql(
                "DROP POLICY IF EXISTS messages_participant_isolation ON messages"
            )
            await conn.exec_driver_sql(
                "DROP POLICY IF EXISTS messages_select_policy ON messages"
            )
            await conn.exec_driver_sql(
                "DROP POLICY IF EXISTS messages_insert_policy ON messages"
            )
            await conn.exec_driver_sql(
                "DROP POLICY IF EXISTS messages_update_policy ON messages"
            )
            await conn.exec_driver_sql(
                "DROP POLICY IF EXISTS messages_delete_policy ON messages"
            )
            await conn.exec_driver_sql(
                """
                CREATE POLICY messages_select_policy ON messages
                    FOR SELECT
                    TO PUBLIC
                    USING (
                        chat_id IN (
                            SELECT chat_id
                            FROM   chat_participants
                            WHERE  user_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::uuid
                        )
                    )
                """
            )
            await conn.exec_driver_sql(
                """
                CREATE POLICY messages_insert_policy ON messages
                    FOR INSERT
                    TO PUBLIC
                    WITH CHECK (
                        (
                            current_setting('app.current_user_id', TRUE) IS NULL OR
                            current_setting('app.current_user_id', TRUE) = '' OR
                            sender_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::uuid
                        ) AND
                        chat_id IN (
                            SELECT chat_id
                            FROM   chat_participants
                            WHERE  user_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::uuid
                        )
                    )
                """
            )
            await conn.exec_driver_sql(
                """
                CREATE POLICY messages_update_policy ON messages
                    FOR UPDATE
                    TO PUBLIC
                    USING (
                        sender_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::uuid
                    )
                """
            )
            await conn.exec_driver_sql(
                """
                CREATE POLICY messages_delete_policy ON messages
                    FOR DELETE
                    TO PUBLIC
                    USING (
                        sender_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::uuid
                    )
                """
            )
        # Safety-net: unconditionally ensure DEFAULT + prev/current/next-month
        # RANGE partitions exist for all partitioned tables.  Using
        # CREATE TABLE IF NOT EXISTS makes every statement idempotent.
        # We skip the relkind pre-check: if the table is not partitioned or
        # does not exist the statement will fail; we suppress that error so
        # other tables are still processed.
        from datetime import UTC, datetime, timedelta

        import sqlalchemy as sa

        _PARTITIONED_TABLES = [
            "data_access_logs",
            "notifications",
            "notification_deliveries",
            "failed_login_attempts",
        ]

        now = datetime.now(UTC)
        # Cover the previous, current, and next calendar month accurately on
        # every day of the year (avoiding +-32-day offsets that skip February
        # on Jan 31 or Mar 1-2).
        first_of_month = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
        prev_month = (first_of_month - timedelta(days=1)).replace(day=1)
        next_month = (first_of_month + timedelta(days=32)).replace(day=1)
        months = [prev_month, first_of_month, next_month]

        async with engine.execution_options(
            isolation_level="AUTOCOMMIT"
        ).connect() as conn:
            for tbl in _PARTITIONED_TABLES:
                # Only partition tables that are actually partitioned (relkind='p').
                rk_row = await conn.execute(
                    sa.text(
                        "SELECT c.relkind FROM pg_class c "
                        "JOIN pg_namespace n ON n.oid = c.relnamespace "
                        "WHERE c.relname = :t AND n.nspname = 'public'"
                    ),
                    {"t": tbl},
                )
                relkind = rk_row.scalar()
                if isinstance(relkind, bytes):
                    relkind = relkind.decode("ascii")
                if relkind != "p":
                    continue  # table absent or not range-partitioned

                # DEFAULT partition — absorbs any out-of-range insert.
                await conn.execute(
                    sa.text(
                        f"CREATE TABLE IF NOT EXISTS {tbl}_default "
                        f"PARTITION OF {tbl} DEFAULT"
                    )
                )

                # Monthly range partitions covering prev, current, and next month.
                for m_dt in months:
                    start_of_month = m_dt.replace(
                        day=1,
                        hour=0,
                        minute=0,
                        second=0,
                        microsecond=0,
                        tzinfo=UTC,
                    )
                    next_month = (start_of_month + timedelta(days=32)).replace(
                        day=1,
                        hour=0,
                        minute=0,
                        second=0,
                        microsecond=0,
                        tzinfo=UTC,
                    )
                    suffix = start_of_month.strftime("%Y_%m")
                    part_name = f"{tbl}_{suffix}"
                    start_iso = start_of_month.strftime("%Y-%m-%d %H:%M:%S+00")
                    end_iso = next_month.strftime("%Y-%m-%d %H:%M:%S+00")
                    await conn.execute(
                        sa.text(
                            f"CREATE TABLE IF NOT EXISTS {part_name} "
                            f"PARTITION OF {tbl} "
                            f"FOR VALUES FROM ('{start_iso}') TO ('{end_iso}')"
                        )
                    )

        if not is_harness_owned:
            await _clear_mapped_database_rows(
                is_postgresql=True, expected_url=database_url, expected_engine=engine
            )

        try:
            yield database_url, engine
        finally:
            if database._engine is not None:
                await database._engine.dispose()
            if database._read_replica_engine is not None:
                await database._read_replica_engine.dispose()
            if worker_id:
                import asyncpg

                engine = _authorized_reset_engine(database_url, engine)
                worker_db = engine.url.database or ""
                conn = await asyncpg.connect(**_maintenance_connect_kwargs(engine))
                try:
                    await conn.execute(
                        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity "
                        "WHERE datname = $1 AND pid <> pg_backend_pid()",
                        worker_db,
                    )
                    quoted_worker_db = worker_db.replace('"', '""')
                    await conn.execute(f'DROP DATABASE IF EXISTS "{quoted_worker_db}"')
                finally:
                    await conn.close()
        return

    # SQLite-specific cleanup and setup
    db_path = Path(make_url(database_url).database or "")
    if is_harness_owned and db_path.exists():
        with contextlib.suppress(OSError):
            db_path.unlink()

    # Clean up journal and WAL files
    for suffix in ("-journal", "-wal", "-shm"):
        path = Path(f"{db_path}{suffix}")
        if is_harness_owned and path.exists():
            with contextlib.suppress(OSError):
                path.unlink()

    await create_sqlite_schema(engine)

    if not is_harness_owned:
        await _clear_mapped_database_rows(
            is_postgresql=False, expected_url=database_url, expected_engine=engine
        )

    yield database_url, engine
    if is_harness_owned:
        engine = _authorized_reset_engine(database_url, engine)
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)
    if database._engine is not None:
        await database._engine.dispose()
    if database._read_replica_engine is not None:
        await database._read_replica_engine.dispose()


@pytest_asyncio.fixture
async def db_session() -> AsyncIterator[AsyncSession]:
    """Get a fresh database session for each test."""
    if database._engine is not None:
        await database._engine.dispose()
    if database._read_replica_engine is not None:
        await database._read_replica_engine.dispose()
    async with database.async_session() as session:
        yield session
        await session.rollback()


@pytest_asyncio.fixture(autouse=True)
async def clean_database(
    prepare_database: tuple[URL, AsyncEngine], request: pytest.FixtureRequest
) -> AsyncIterator[None]:
    """
    Clean up tables between tests to ensure isolation.
    Uses TRUNCATE on PostgreSQL or DELETE on SQLite.
    """
    import asyncio
    import logging

    from sqlalchemy.exc import OperationalError

    yield

    if _is_pure_parser_profile_case(request.node) or _is_database_free_policy_case(
        request.node
    ):
        return

    is_postgresql = database.engine.dialect.name == "postgresql"

    attempts = 5
    delay = 0.1
    for attempt in range(1, attempts + 1):
        try:
            await _clear_mapped_database_rows(
                is_postgresql=is_postgresql,
                expected_url=prepare_database[0],
                expected_engine=prepare_database[1],
            )
            break
        except OperationalError as exc:
            if "database is locked" not in str(exc).lower() or attempt == attempts:
                raise
            logging.warning(
                "SQLite database locked during test cleanup, retrying in %.1fs "
                "(attempt %d/%d)",
                delay,
                attempt,
                attempts,
            )
            await asyncio.sleep(delay)
            delay *= 2
        except (RuntimeError, ValueError) as exc:
            # "different loop" is an asyncio *ValueError* (tasks.py ensure_future),
            # NOT a RuntimeError — include ValueError or it escapes the swallow.
            # The message guard below re-raises every other ValueError. Defense-in-
            # depth for mutmut's multi-pytest.main() teardown (the periodic_scheduler
            # daemon — the primary leaker — is gated out of "testing" in lifespan.py).
            error_message = str(exc).lower()
            if (
                "event loop is closed" in error_message
                or "handler is closed" in error_message
                or "different loop" in error_message
            ):
                logging.debug(
                    "Skipping database cleanup: event loop mismatch or closed"
                )
                break
            raise
