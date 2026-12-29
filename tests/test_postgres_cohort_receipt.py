"""Execute the real CI receipt validator against the expanded tenant cohort."""

import ast
import runpy
import sys
from pathlib import Path
from xml.etree import ElementTree

import pytest

ROOT = Path(__file__).resolve().parents[1]
RUNNER = ROOT / "scripts/ci/backend-run-integration-tests.ps1"
TENANT_CLASS = "tests.integration.test_tenant_rls_postgres"
PREVIOUS_TENANT_CASES = (
    "test_no_permissive_true_policy_remains_on_core_tables",
    # RLS retention and membership cases from #1464, #1443, #1446 and #1456.
    "test_event_image_cleanup_retains_rls_hidden_legacy_reference",
    "test_room_membership_callback_obeys_parent_tenant_rls",
    "test_schedule_query_ignores_shared_cache_across_tenant_rls",
    "test_notification_cleanup_preserves_claims_under_active_rls",
    "test_tenant_session_sees_only_its_rows_and_never_null_rows",
    "test_guc_bypass_cannot_expose_other_tenants_or_null_rows",
    "test_dedicated_bypass_role_member_sees_every_row",
    "test_ordinary_writes_are_stamped_with_the_session_tenant",
    "test_news_service_producer_is_stamped_and_rls_scoped",
    "test_writes_cannot_target_another_tenant_or_escape_the_session",
    "test_messages_need_both_participation_and_the_session_tenant",
    "test_every_tenant_table_forces_rls_and_stamps_unowned_inserts",
    "test_notification_producer_rows_are_owned_by_the_session_tenant",
    "test_worker_bypass_producer_must_write_its_tenant_explicitly",
    "test_bypass_scheduler_persists_owned_reminders_and_outbox_events",
    "test_transaction_local_bypass_guc_is_cleared_by_rollback_on_same_backend",
    "test_permissive_true_causality_depends_on_restrictive_tenant_policy",
)
MFA_CASES = (
    "test_mfa_reset_real_producer_uses_target_owner_under_bypass[True-]",
    "test_mfa_reset_real_producer_uses_target_owner_under_bypass[True-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb]",
    "test_mfa_reset_real_producer_uses_target_owner_under_bypass[False-]",
    "test_mfa_reset_real_producer_uses_target_owner_under_bypass[False-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb]",
)


ADMIN_CASES = (
    "test_create_admin_real_producer_scopes_create_and_reset[empty]",
    "test_create_admin_real_producer_scopes_create_and_reset[foreign]",
    "test_create_admin_real_producer_rejects_foreign_email[foreign]",
    "test_create_admin_real_producer_rejects_foreign_email[null]",
    "test_create_admin_real_producer_requires_active_tenant[missing]",
    "test_create_admin_real_producer_requires_active_tenant[inactive]",
    "test_create_admin_real_producer_rejects_unconfigured_tenant",
)


WEEKLY_CASES = (
    "test_weekly_cleanup_preserves_rls_hidden_subscriptions[normal-empty]",
    "test_weekly_cleanup_preserves_rls_hidden_subscriptions[normal-a]",
    "test_weekly_cleanup_preserves_rls_hidden_subscriptions[normal-b]",
    "test_weekly_cleanup_preserves_rls_hidden_subscriptions[python-bypass-empty]",
    "test_weekly_cleanup_preserves_rls_hidden_subscriptions[python-bypass-a]",
    "test_weekly_cleanup_preserves_rls_hidden_subscriptions[python-bypass-b]",
    "test_weekly_cleanup_schema_drift_rejects_before_stale_delete[missing-fk]",
    "test_weekly_cleanup_schema_drift_rejects_before_stale_delete[shadow-child]",
    "test_weekly_cleanup_schema_drift_rejects_before_stale_delete[shadow-parent]",
)


SCHEDULE_CASES = (
    "test_schedule_service_parent_ownership[create-a]",
    "test_schedule_service_parent_ownership[create-b]",
    "test_schedule_service_parent_ownership[create-null]",
    "test_schedule_service_parent_ownership[create-missing]",
    "test_schedule_service_parent_ownership[move-a]",
    "test_schedule_service_parent_ownership[move-b]",
    "test_schedule_service_parent_ownership[move-null]",
    "test_schedule_service_parent_ownership[move-missing]",
    "test_schedule_service_parent_ownership[unchanged-a]",
    "test_schedule_service_parent_ownership[unchanged-b]",
    "test_schedule_service_parent_ownership[unchanged-null]",
)


LANGUAGE_CASES = (
    "test_a_mail_job_reads_the_owners_language_without_a_request",
    "test_a_sign_in_stores_its_language_only_inside_the_accounts_tenant",
)


# Held by the receipt in a second table, outside the counted cohort.
CLEANUP_CLASS = "tests.integration.test_event_image_cleanup_postgres"
_OUTLIVES = "test_event_image_outlives_its_event_only_while_another_record_shows_it"
CLEANUP_CASES = (
    "test_the_job_loads_each_name_once_however_many_rows_hold_it",
    "test_the_search_stands_many_uploads[5000]",
    "test_the_search_stands_many_uploads[20000]",
    "test_a_name_in_any_searched_column_keeps_the_upload",
    "test_a_column_that_cannot_be_read_stops_the_job",
    *(
        f"{_OUTLIVES}[{action}-{record}]"
        for action in ("picture replaced", "event deleted")
        for record in ("news item", "chat message", "no record")
    ),
)


def validator():
    runner = RUNNER.read_text()
    marker = "$receiptValidator = @'\n"
    assert runner.count(marker) == 1
    source = runner.split(marker, 1)[1].split("\n'@", 1)[0]
    assignment = next(
        node
        for node in ast.parse(source).body
        if isinstance(node, ast.Assign)
        and any(
            isinstance(target, ast.Name) and target.id == "expected"
            for target in node.targets
        )
    )
    return source, ast.literal_eval(assignment.value)


def receipt():
    source, expected = validator()
    root = ElementTree.Element("testsuite")
    for classname, names in expected.items():
        # The required target cohort is independent of the validator's contents.
        if classname == TENANT_CLASS:
            names = (
                *PREVIOUS_TENANT_CASES,
                *MFA_CASES,
                *ADMIN_CASES,
                *WEEKLY_CASES,
                *SCHEDULE_CASES,
                *LANGUAGE_CASES,
            )
        for name in names:
            ElementTree.SubElement(root, "testcase", classname=classname, name=name)
    for name in CLEANUP_CASES:
        ElementTree.SubElement(root, "testcase", classname=CLEANUP_CLASS, name=name)
    return source, root


def execute(source, root, tmp_path, monkeypatch):
    path = tmp_path / "receipt.xml"
    ElementTree.ElementTree(root).write(path)
    monkeypatch.setattr(sys, "argv", ["validator", str(path)])
    script = tmp_path / "validator.py"
    script.write_text(source)
    runpy.run_path(str(script), run_name="__main__")


def test_tenant_cohort_preserves_all_previous_names_and_adds_exact_mfa_cases():
    _, expected = validator()
    assert expected[TENANT_CLASS] == (
        *PREVIOUS_TENANT_CASES,
        *MFA_CASES,
        *ADMIN_CASES,
        *WEEKLY_CASES,
        *SCHEDULE_CASES,
        *LANGUAGE_CASES,
    )
    assert sum(map(len, expected.values())) == 88


def test_receipt_names_every_proof_of_its_modules():
    """A proof that joins or leaves a module must join or leave the receipt too."""
    _, expected = validator()
    for classname, names in (expected | {CLEANUP_CLASS: CLEANUP_CASES}).items():
        module = ROOT / f"{classname.replace('.', '/')}.py"
        defined = {
            node.name
            for node in ast.parse(module.read_text(encoding="utf-8")).body
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
            and node.name.startswith("test_")
        }
        assert {name.partition("[")[0] for name in names} == defined, classname


def test_complete_expanded_postgres_receipt_passes(tmp_path, monkeypatch, capsys):
    source, root = receipt()
    execute(source, root, tmp_path, monkeypatch)
    assert capsys.readouterr().out == "INTEGRATION_POSTGRES_COHORT_VERIFIED_PASS 88\n"


@pytest.mark.parametrize(
    "name",
    (*MFA_CASES, *ADMIN_CASES, *WEEKLY_CASES, *SCHEDULE_CASES, *LANGUAGE_CASES),
)
@pytest.mark.parametrize(
    "mutation",
    ["missing", "skipped", "failure", "error", "duplicate", "wrong-name", "extra-case"],
)
def test_mfa_receipt_rejects_incomplete_or_unsuccessful_case(
    name, mutation, tmp_path, monkeypatch, capsys
):
    source, root = receipt()
    target = next(
        case
        for case in root
        if case.get("classname") == TENANT_CLASS and case.get("name") == name
    )
    if mutation == "missing":
        root.remove(target)
    elif mutation in {"skipped", "failure", "error"}:
        ElementTree.SubElement(target, mutation)
    elif mutation == "duplicate":
        ElementTree.SubElement(root, "testcase", classname=TENANT_CLASS, name=name)
    elif mutation == "wrong-name":
        target.set("name", "unreviewed")
    else:
        ElementTree.SubElement(
            root, "testcase", classname=TENANT_CLASS, name="unreviewed"
        )
    with pytest.raises(
        SystemExit, match="PostgreSQL cohort receipt incomplete or unsuccessful"
    ):
        execute(source, root, tmp_path, monkeypatch)
    assert "VERIFIED_PASS" not in capsys.readouterr().out


def test_same_length_duplicate_cannot_replace_missing_mfa_case(tmp_path, monkeypatch):
    source, root = receipt()
    cases = [case for case in root if case.get("classname") == TENANT_CLASS]
    cases[-1].set("name", cases[-2].get("name"))
    assert len(cases) == 51
    with pytest.raises(SystemExit, match=TENANT_CLASS):
        execute(source, root, tmp_path, monkeypatch)


@pytest.mark.parametrize("name", CLEANUP_CASES)
@pytest.mark.parametrize("mutation", ["missing", "skipped", "failure"])
def test_receipt_requires_every_event_image_cleanup_proof(
    name, mutation, tmp_path, monkeypatch, capsys
):
    source, root = receipt()
    target = next(
        case
        for case in root
        if case.get("classname") == CLEANUP_CLASS and case.get("name") == name
    )
    if mutation == "missing":
        root.remove(target)
    else:
        ElementTree.SubElement(target, mutation)
    with pytest.raises(SystemExit, match=CLEANUP_CLASS):
        execute(source, root, tmp_path, monkeypatch)
    assert "VERIFIED_PASS" not in capsys.readouterr().out
