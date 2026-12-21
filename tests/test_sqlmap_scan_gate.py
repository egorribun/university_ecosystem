"""Fail-closed tests for the SQLMap completion and injection gate."""

from __future__ import annotations

import ast
import copy
import json
import os
import re
import runpy
import shlex
import sys
from pathlib import Path

import pytest
import yaml

from scripts.quality import sqlmap_scan_gate as gate

_START = b"[*] starting @ 10:00:00 /2026-11-04/\n"
_END = b"\n[*] ending @ 10:00:09 /2026-11-04/\n\n"
_INJECTION = (
    b"sqlmap identified the following injection point(s) with a total of 12 HTTP(s) "
    b"requests\n"
)
_TARGETS = (
    b"[10:00:00] [INFO] derived 1 target(s) from the OpenAPI/Swagger specification\n"
)
_TESTED_PARAMETER = (
    b"[10:00:05] [WARNING] GET parameter 'limit' does not seem to be injectable\n"
    b"[10:00:06] [WARNING] GET parameter 'cursor' does not seem to be injectable\n"
    b"[10:00:07] [WARNING] (custom) HEADER parameter 'if-none-match #1*' "
    b"does not seem to be injectable\n"
)
_SCAN_DONE = (
    b"[10:00:08] [INFO] you can find results of scanning in multiple targets mode "
    b"inside the CSV file 'sqlmap-output/results.csv'\n"
)
_CSV_HEADER = b"Target URL,Place,Parameter,Technique(s),Note(s)\n"
_CLEAN_RUN = _START + _TARGETS + _TESTED_PARAMETER + _SCAN_DONE + _END


def test_scope_uses_real_news_get_operation_only() -> None:
    get = {
        "operationId": "news_list_api_v1_news_get",
        "parameters": [
            {"name": "limit", "in": "query", "schema": {"type": "integer"}},
            {"name": "cursor", "in": "query"},
            {"name": "if-none-match", "in": "header"},
        ],
    }
    source = {
        "openapi": "3.1.0",
        "paths": {
            "/api/v1/news": {"get": get, "post": {}},
            "/api/v1/other": {"get": {}},
        },
        "components": {},
    }

    scoped = gate.scope_openapi(source)

    assert scoped["servers"] == [{"url": "http://127.0.0.1:8000"}]
    assert scoped["paths"]["/api/v1/news"]["get"]["parameters"] == get["parameters"]
    assert scoped["paths"]["/api/v1/news"]["get"]["operationId"] == get["operationId"]
    assert scoped["x-sqlmap-scope"] == {
        "version": 1,
        "operations": [{"method": "GET", "path": "/api/v1/news"}],
    }
    assert source["paths"]["/api/v1/news"]["post"] == {}


def _scope_fixture() -> dict[str, object]:
    return {
        "openapi": "3.1.0",
        "paths": {
            "/api/v1/news": {
                "get": {
                    "operationId": "news_list_api_v1_news_get",
                    "parameters": [
                        {"name": "limit", "in": "query", "schema": {"type": "integer"}},
                        {"name": "cursor", "in": "query", "schema": {"type": "string"}},
                        {
                            "name": "if-none-match",
                            "in": "header",
                            "schema": {"type": "string"},
                        },
                    ],
                }
            }
        },
    }


def test_scope_discards_all_openapi_destination_overrides() -> None:
    source = _scope_fixture()
    source.update(
        servers=[{"url": "https://attacker.invalid"}],
        host="attacker.invalid",
        basePath="/outside",
        schemes=["https"],
        components={
            "schemas": {"Other": {"servers": [{"url": "https://attacker.invalid"}]}}
        },
    )
    paths = source["paths"]
    assert isinstance(paths, dict)
    path_item = paths["/api/v1/news"]
    path_item["servers"] = [{"url": "https://path.attacker.invalid"}]
    path_item["get"]["servers"] = [{"url": "https://operation.attacker.invalid"}]
    before = copy.deepcopy(source)

    scoped = gate.scope_openapi(source)

    assert scoped["servers"] == [{"url": "http://127.0.0.1:8000"}]
    assert "attacker.invalid" not in json.dumps(scoped)
    assert not {"host", "basePath", "schemes", "components"} & scoped.keys()
    assert "servers" not in scoped["paths"]["/api/v1/news"]["get"]
    assert source == before


@pytest.mark.parametrize(
    "mutation",
    [
        "swagger",
        "mixed_version",
        "missing_version",
        "unsupported_version",
        "path_ref",
        "operation_ref",
        "path_parameters",
        "body",
        "parameter_ref",
        "nested_ref",
    ],
)
def test_scope_rejects_unsupported_forms_that_could_hide_targets_or_inputs(
    mutation: str,
) -> None:
    source = _scope_fixture()
    paths = source["paths"]
    assert isinstance(paths, dict)
    path_item = paths["/api/v1/news"]
    operation = path_item["get"]
    if mutation == "swagger":
        source.pop("openapi")
        source.update(swagger="2.0", host="attacker.invalid", schemes=["https"])
    elif mutation == "mixed_version":
        source["swagger"] = "2.0"
    elif mutation == "missing_version":
        source.pop("openapi")
    elif mutation == "unsupported_version":
        source["openapi"] = "4.0.0"
    elif mutation == "path_ref":
        path_item["$ref"] = "#/components/pathItems/other"
    elif mutation == "operation_ref":
        operation["$ref"] = "#/components/operations/other"
    elif mutation == "path_parameters":
        path_item["parameters"] = [{"name": "extra", "in": "query"}]
    elif mutation == "body":
        operation["requestBody"] = {"content": {"application/json": {}}}
    elif mutation == "parameter_ref":
        operation["parameters"][0]["$ref"] = "https://attacker.invalid/parameter"
    else:
        operation["parameters"][0]["schema"]["$ref"] = "#/components/schemas/Remote"

    with pytest.raises(gate.ScanEvidenceError):
        gate.scope_openapi(source)


def test_workflow_scans_full_openapi_and_keeps_news_scope_as_a_separate_proof() -> None:
    path = Path(gate.__file__).resolve().parents[2] / ".github/workflows/sqlmap.yml"
    workflow = yaml.safe_load(path.read_text(encoding="utf-8"))
    steps = workflow["jobs"]["sqlmap"]["steps"]
    full_scan = next(
        step
        for step in steps
        if step["name"] == "Run SQLMap scan for every anonymous OpenAPI operation"
    )
    news_scan = next(step for step in steps if step["name"] == "Run SQLMap Scan on API")
    assert full_scan["continue-on-error"] is True
    assert news_scan["continue-on-error"] is True

    def invocation(step: dict[str, object], output_dir: str) -> list[str]:
        script = step["run"]
        assert isinstance(script, str)
        assert (
            "unset http_proxy HTTP_PROXY https_proxy HTTPS_PROXY all_proxy ALL_PROXY"
            in script
        )
        command = script[script.index("uv run sqlmap") :].split(
            f"> {output_dir}/scan-console.log", 1
        )[0]
        return shlex.split(command.replace("\\\n", ""), comments=True)

    full_arguments = invocation(full_scan, "sqlmap-openapi-output")
    assert "--openapi=sqlmap-openapi-output/scoped-openapi.json" in full_arguments
    assert "--ignore-redirects" in full_arguments
    assert "--technique=BEU" in full_arguments
    assert "--risk=1" in full_arguments
    assert "--level=1" in full_arguments
    assert "--threads=2" in full_arguments
    assert "--timeout=5" in full_arguments
    assert "--retries=0" in full_arguments
    full_scopes = [
        argument.removeprefix("--scope=")
        for argument in full_arguments
        if argument.startswith("--scope=")
    ]
    assert len(full_scopes) == 1
    for local_path in (
        "http://127.0.0.1:8000/api/v1/news?limit=1",
        "http://127.0.0.1:8000/api/v1/users",
        "http://127.0.0.1:8000/health/ready",
    ):
        assert re.search(full_scopes[0], local_path)
    for outside in (
        "http://attacker.invalid/api/v1/news",
        "http://127.0.0.1:8000.attacker.invalid/api/v1/news",
        "http://127.0.0.1:8001/api/v1/news",
        "https://127.0.0.1:8000/api/v1/news",
    ):
        assert re.search(full_scopes[0], outside) is None
    assert not any("Authorization" in argument for argument in full_arguments)

    news_arguments = invocation(news_scan, "sqlmap-output")
    assert "--openapi=sqlmap-output/scoped-openapi.json" in news_arguments
    assert "--ignore-redirects" in news_arguments
    assert "--answers=refresh=N" in news_arguments
    assert not any(
        argument == "--http2" or argument.startswith("--http2=")
        for argument in news_arguments
    )
    assert (
        "--headers=Accept-Encoding: identity\\nX-Request-ID: sqlmap-probe"
        in news_arguments
    )
    scopes = [
        argument.removeprefix("--scope=")
        for argument in news_arguments
        if argument.startswith("--scope=")
    ]
    assert len(scopes) == 1
    pattern = scopes[0]
    assert re.search(pattern, "http://127.0.0.1:8000/api/v1/news?limit=1")
    for outside in (
        "http://attacker.invalid/api/v1/news?limit=1",
        "http://127.0.0.1:8000.attacker.invalid/api/v1/news?limit=1",
        "http://127.0.0.1:8000@attacker.invalid/api/v1/news?limit=1",
        "http://user@127.0.0.1:8000/api/v1/news?limit=1",
        "http://127.0.0.1:8001/api/v1/news?limit=1",
        "http://127.0.0.1:8000/api/v1/news-extra?limit=1",
        "http://localhost:8000/api/v1/news?limit=1",
    ):
        assert re.search(pattern, outside) is None


def test_workflow_retains_both_raw_scans_and_the_sanitized_receipt() -> None:
    path = Path(gate.__file__).resolve().parents[2] / ".github/workflows/sqlmap.yml"
    workflow = yaml.safe_load(path.read_text(encoding="utf-8"))
    steps = {step["name"]: step for step in workflow["jobs"]["sqlmap"]["steps"]}
    startup = steps["Start FastAPI Backend in Background"]
    full_scan = steps["Run SQLMap scan for every anonymous OpenAPI operation"]
    news_scan = steps["Run SQLMap Scan on API"]
    publish = steps["Publish sanitized SQLMap evidence receipt"]
    upload = steps["Upload SQLMap reports and evidence receipt"]
    assert "> sqlmap-openapi-output/scan-console.log 2>&1" in full_scan["run"]
    assert "> sqlmap-output/scan-console.log 2>&1" in news_scan["run"]
    assert ": > sqlmap-output/db-query-evidence.log" in news_scan["run"]
    assert 'request_id_ctx.get() == "sqlmap-probe"' in startup["run"]
    assert "SQLMap seed one" in startup["run"]
    assert "SQLMap seed two" in startup["run"]
    assert "scope-full-openapi" in startup["run"]
    assert (
        "unset http_proxy HTTP_PROXY https_proxy HTTPS_PROXY all_proxy ALL_PROXY"
        in startup["run"]
    )
    assert publish["if"] == "${{ always() }}"
    assert "sqlmap_scan_gate.py publish-evidence" in publish["run"]
    assert "--openapi-scan-outcome" in publish["run"]
    assert "--openapi-gate-outcome" in publish["run"]
    uploaded_paths = upload["with"]["path"]
    assert "sqlmap-output/" in uploaded_paths
    assert "sqlmap-openapi-output/" in uploaded_paths
    assert "sqlmap-evidence/receipt.json" in uploaded_paths
    assert upload["with"]["retention-days"] == 90
    assert upload["with"]["if-no-files-found"] == "error"


@pytest.mark.parametrize(
    "source",
    [
        None,
        {},
        {"openapi": "3.1.0", "paths": {}},
        {
            "openapi": "3.1.0",
            "paths": {"/api/v1/news": {"get": {"operationId": "changed"}}},
        },
        {
            "openapi": "3.1.0",
            "paths": {
                "/api/v1/news": {"get": {"operationId": "news_list_api_v1_news_get"}}
            },
        },
    ],
)
def test_scope_rejects_missing_or_changed_operation(source: object) -> None:
    with pytest.raises(gate.ScanEvidenceError):
        gate.scope_openapi(source)


@pytest.mark.parametrize(
    "parameters",
    [
        [{"in": "query", "name": "limit"}] * 3,
        [{"in": "query", "name": "limit"}, {"in": "query", "name": "cursor"}],
        [
            {"in": [], "name": "limit"},
            {"in": "query", "name": "cursor"},
            {"in": "header", "name": "if-none-match"},
        ],
        [
            {"in": "query", "name": []},
            {"in": "query", "name": "cursor"},
            {"in": "header", "name": "if-none-match"},
        ],
        [
            {"in": "query", "name": "unexpected"},
            {"in": "query", "name": "cursor"},
            {"in": "header", "name": "if-none-match"},
        ],
    ],
)
def test_scope_rejects_changed_or_duplicate_parameters(
    parameters: list[object],
) -> None:
    source = {
        "openapi": "3.1.0",
        "paths": {
            "/api/v1/news": {
                "get": {
                    "operationId": "news_list_api_v1_news_get",
                    "parameters": parameters,
                }
            }
        },
    }
    with pytest.raises(gate.ScanEvidenceError):
        gate.scope_openapi(source)


def test_scope_command_writes_versioned_scope_from_real_schema(
    tmp_path: Path, app
) -> None:
    source = tmp_path / "source.json"
    output = tmp_path / "scope.json"
    source.write_text(json.dumps(app.openapi()), encoding="utf-8")

    assert gate.main(["scope-openapi", str(source), str(output)]) == 0
    scoped = json.loads(output.read_text(encoding="utf-8"))
    assert list(scoped["paths"]) == ["/api/v1/news"]
    assert list(scoped["paths"]["/api/v1/news"]) == ["get"]
    assert scoped["x-sqlmap-scope"]["version"] == 1


@pytest.mark.parametrize("contents", [None, "{not-json}", "{}"])
def test_scope_command_rejects_missing_or_invalid_source(
    tmp_path: Path, contents: str | None
) -> None:
    source = tmp_path / "source.json"
    output = tmp_path / "scope.json"
    if contents is not None:
        source.write_text(contents, encoding="utf-8")

    assert gate.main(["scope-openapi", str(source), str(output)]) == 1
    assert not output.exists()


@pytest.mark.asyncio
async def test_admitted_operation_executes_real_pagination_queries(
    async_client, db_session, assert_max_queries
) -> None:
    from app.models import News

    db_session.add_all(
        [
            News(title="SQLMap seed one", content="First article"),
            News(title="SQLMap seed two", content="Second article"),
        ]
    )
    await db_session.commit()

    async with assert_max_queries(10) as statements:
        first = await async_client.get("/news", params={"limit": 1})
        second = await async_client.get("/news", params={"limit": 2})

    assert first.status_code == second.status_code == 200
    assert len(first.json()["items"]) == 1
    assert len(second.json()["items"]) == 2
    assert any("FROM news" in statement for statement in statements)


def _layout(
    tmp_path: Path,
    console: bytes | None,
    result_log: bytes | None = b"log content\n",
    csv: bytes | None = _CSV_HEADER,
) -> tuple[Path, Path]:
    """Create the output directory and console log exactly as the workflow does."""

    output_dir = tmp_path / "sqlmap-output"
    host_dir = output_dir / "api.invalid"
    host_dir.mkdir(parents=True)
    if result_log is not None:
        (host_dir / "log").write_bytes(result_log)
    if csv is not None:
        (output_dir / "results.csv").write_bytes(csv)
    (output_dir / "db-query-evidence.log").write_bytes(b"SQLMAP SELECT news\n")
    console_log = output_dir / "scan-console.log"
    if console is not None:
        console_log.write_bytes(console)
    return output_dir, console_log


def _run(
    tmp_path: Path,
    outcome: str,
    console: bytes | None,
    result_log: bytes | None = b"log content\n",
    summary: bool = False,
) -> int:
    output_dir, console_log = _layout(tmp_path, console, result_log)
    summary_path = tmp_path / "summary.md" if summary else None
    return gate.run_gate(outcome, output_dir, console_log, summary_path)


def test_completed_clean_scan_passes(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    code = _run(tmp_path, "success", _CLEAN_RUN)

    assert code == 0
    assert "SQLMap completed and reported no confirmed injection points." in (
        capsys.readouterr().out
    )


def test_completed_scan_with_confirmed_injection_fails_and_names_the_evidence(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    code = _run(tmp_path, "success", _CLEAN_RUN + _INJECTION)

    assert code == 1
    err = capsys.readouterr().err
    assert "SQLMap confirmed SQL injection." in err
    assert "sanitized SQLMap evidence receipt" in err


def test_injection_recorded_only_in_the_result_log_fails(tmp_path: Path) -> None:
    code = _run(
        tmp_path,
        "success",
        _CLEAN_RUN,
        result_log=_INJECTION,
    )

    assert code == 1


def test_resumed_injection_from_a_stored_session_also_fails(tmp_path: Path) -> None:
    code = _run(
        tmp_path,
        "success",
        _CLEAN_RUN
        + b"sqlmap resumed the following injection point(s) from stored session\n",
    )

    assert code == 1


def _run_with_csv(tmp_path: Path, console: bytes, csv: bytes | None) -> int:
    output_dir, console_log = _layout(tmp_path, console, csv=csv)
    return gate.run_gate("success", output_dir, console_log, None)


def test_finally_banner_alone_does_not_prove_target_loop_completed(
    tmp_path: Path,
) -> None:
    console = _START + _TARGETS + _TESTED_PARAMETER + _END
    assert _run_with_csv(tmp_path, console, _CSV_HEADER) == 1


def test_incomplete_target_errors_fail_even_after_target_loop_finishes(
    tmp_path: Path,
) -> None:
    console = (
        _START
        + _TARGETS
        + _TESTED_PARAMETER
        + b"[10:00:06] [ERROR] connection refused, skipping to the next target\n"
        + _SCAN_DONE
        + _END
    )
    assert _run_with_csv(tmp_path, console, _CSV_HEADER) == 1


def test_only_one_admitted_parameter_tested_fails_closed(tmp_path: Path) -> None:
    console = (
        _START
        + _TARGETS
        + b"[10:00:05] [WARNING] GET parameter 'limit' does not seem to be injectable\n"
        + _SCAN_DONE
        + _END
    )
    assert _run_with_csv(tmp_path, console, _CSV_HEADER) == 1


def test_parameter_results_after_target_loop_do_not_prove_scan(tmp_path: Path) -> None:
    console = _START + _TARGETS + _SCAN_DONE + _TESTED_PARAMETER + _END
    assert _run_with_csv(tmp_path, console, _CSV_HEADER) == 1


def test_unexpected_multiple_openapi_targets_fail_closed(tmp_path: Path) -> None:
    console = _CLEAN_RUN.replace(b"derived 1 target(s)", b"derived 2 target(s)")
    assert _run_with_csv(tmp_path, console, _CSV_HEADER) == 1


def test_aborted_target_fails_even_if_target_loop_finishes(tmp_path: Path) -> None:
    console = (
        _START
        + _TARGETS
        + _TESTED_PARAMETER
        + b"[10:00:06] [WARNING] user aborted during detection phase\n"
        + _SCAN_DONE
        + _END
    )
    assert _run_with_csv(tmp_path, console, _CSV_HEADER) == 1


def test_no_tested_parameter_fails_even_if_target_loop_finishes(tmp_path: Path) -> None:
    console = _START + _TARGETS + _SCAN_DONE + _END
    assert _run_with_csv(tmp_path, console, _CSV_HEADER) == 1


def test_missing_csv_fails_even_if_target_loop_finishes(tmp_path: Path) -> None:
    console = _START + _TARGETS + _TESTED_PARAMETER + _SCAN_DONE + _END
    assert _run_with_csv(tmp_path, console, None) == 1


@pytest.mark.parametrize("evidence", [None, b"", b"other query\n", b"SELECT news\n"])
def test_completed_scan_without_database_query_evidence_fails(
    tmp_path: Path, evidence: bytes | None
) -> None:
    output_dir, console_log = _layout(tmp_path, _CLEAN_RUN)
    query_log = output_dir / "db-query-evidence.log"
    if evidence is None:
        query_log.unlink()
    else:
        query_log.write_bytes(evidence)

    assert gate.run_gate("success", output_dir, console_log, None) == 1


def test_injection_recorded_only_in_csv_fails(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    console = _START + _TARGETS + _TESTED_PARAMETER + _SCAN_DONE + _END
    csv = _CSV_HEADER + b"http://api.invalid/?q=1,GET,q,B,\n"
    assert _run_with_csv(tmp_path, console, csv) == 1
    assert "sanitized SQLMap evidence receipt" in capsys.readouterr().err


def test_completion_messages_out_of_order_do_not_prove_completion(
    tmp_path: Path,
) -> None:
    console = _END + _START + _TARGETS + _TESTED_PARAMETER + _SCAN_DONE
    assert _run_with_csv(tmp_path, console, _CSV_HEADER) == 1


@pytest.mark.parametrize(
    "warning",
    [
        b"[WARNING] HTTP error codes detected during run:\n429 (Too Many Requests) - 1 times\n",
        b"[WARNING] skipping OpenAPI operation 'GET /bad' (no target)\n",
        b"[CRITICAL] connection timed out\n",
        b"[WARNING] retrying request after a transient failure\n",
        b"[warning] Request TIME OUT during parameter test\n",
    ],
)
def test_scanner_reports_of_incomplete_coverage_fail(
    tmp_path: Path, warning: bytes
) -> None:
    console = _START + _TARGETS + _TESTED_PARAMETER + warning + _SCAN_DONE + _END
    assert _run_with_csv(tmp_path, console, _CSV_HEADER) == 1


def test_sqlmap_negative_result_message_is_not_a_failed_target(tmp_path: Path) -> None:
    negative = (
        b"[ERROR] all tested parameters do not appear to be injectable. "
        b"Try to increase values for '--level'/'--risk', skipping to the next target\n"
    )
    console = _START + _TARGETS + _TESTED_PARAMETER + negative + _SCAN_DONE + _END
    assert _run_with_csv(tmp_path, console, _CSV_HEADER) == 0


@pytest.mark.parametrize(
    "csv",
    [b"", b"unexpected,header\n", _CSV_HEADER + b"bad,row\n", _CSV_HEADER + b'"bad'],
)
def test_malformed_or_empty_csv_fails_closed(tmp_path: Path, csv: bytes) -> None:
    assert _run_with_csv(tmp_path, _CLEAN_RUN, csv) == 1


def test_ansi_codes_inside_injection_marker_do_not_hide_finding(tmp_path: Path) -> None:
    console = (
        _CLEAN_RUN + b"sqlmap identified the following \x1b[1minjection point(s)\n"
    )
    assert _run_with_csv(tmp_path, console, _CSV_HEADER) == 1


def test_injection_marker_is_matched_inside_ansi_coloured_output(
    tmp_path: Path,
) -> None:
    code = _run(tmp_path, "success", _CLEAN_RUN + b"\x1b[1m" + _INJECTION)

    assert code == 1


@pytest.mark.parametrize("outcome", ["failure", "cancelled", "skipped", "", "unknown"])
def test_scan_step_that_did_not_succeed_fails_closed(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    outcome: str,
) -> None:
    code = _run(tmp_path, outcome, _CLEAN_RUN)

    assert code == 1
    assert "SQLMap scan step did not succeed" in capsys.readouterr().err


def test_run_killed_before_its_ending_marker_fails_closed(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    code = _run(tmp_path, "success", _START + b"[INFO] tested the target\n")

    assert code == 1
    assert "does not prove the run completed" in capsys.readouterr().err


def test_run_with_only_an_ending_marker_fails_closed(tmp_path: Path) -> None:
    code = _run(tmp_path, "success", _END)

    assert code == 1


def test_missing_console_log_fails_closed(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    code = _run(tmp_path, "success", None)

    assert code == 1
    assert "SQLMap produced no console log" in capsys.readouterr().err


def test_missing_result_log_fails_closed(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    code = _run(tmp_path, "success", _CLEAN_RUN, result_log=None)

    assert code == 1
    assert "SQLMap produced no result log" in capsys.readouterr().err


def test_absent_output_directory_fails_closed(tmp_path: Path) -> None:
    code = gate.run_gate(
        "success",
        tmp_path / "absent-output",
        tmp_path / "absent-output" / "scan-console.log",
        None,
    )

    assert code == 1


def test_console_path_that_is_not_a_file_fails_closed(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    output_dir, _ = _layout(tmp_path, None)
    console_directory = output_dir / "scan-console.log"
    console_directory.mkdir()

    code = gate.run_gate("success", output_dir, console_directory, None)

    assert code == 1
    assert "SQLMap produced no console log" in capsys.readouterr().err


def test_evidence_file_that_cannot_be_read_fails_closed(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    output_dir, console_log = _layout(tmp_path, _CLEAN_RUN)
    real_read = Path.read_bytes

    def _deny(path: Path) -> bytes:
        if path == console_log:
            raise PermissionError("denied")
        return real_read(path)

    monkeypatch.setattr(Path, "read_bytes", _deny)

    code = gate.run_gate("success", output_dir, console_log, None)

    assert code == 1
    assert "SQLMap evidence is unreadable: scan-console.log" in (
        capsys.readouterr().err
    )


def test_inaccessible_evidence_directory_fails_closed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    output_dir, console_log = _layout(tmp_path, _CLEAN_RUN)
    hidden_dir = output_dir / "unreadable"
    hidden_dir.mkdir()
    (hidden_dir / "log").write_bytes(_INJECTION)
    scandir = os.scandir

    def deny_hidden(path):
        if Path(path) == hidden_dir:
            raise PermissionError("denied")
        return scandir(path)

    monkeypatch.setattr(os, "scandir", deny_hidden)
    assert gate.run_gate("success", output_dir, console_log, None) == 1


def test_summary_records_completion_and_result(tmp_path: Path) -> None:
    _run(tmp_path, "success", _CLEAN_RUN, summary=True)

    summary = (tmp_path / "summary.md").read_text(encoding="utf-8")
    assert "Result: no confirmed injection. Run completed." in summary


def test_summary_records_confirmed_injection(tmp_path: Path) -> None:
    _run(tmp_path, "success", _CLEAN_RUN + _INJECTION, summary=True)

    summary = (tmp_path / "summary.md").read_text(encoding="utf-8")
    assert "Result: confirmed injection. Run completed." in summary


def test_published_receipt_aggregates_failures_without_raw_content(
    tmp_path: Path,
) -> None:
    canary = b"private-canary.invalid/sensitive-payload"
    output_dir, _ = _layout(tmp_path, _CLEAN_RUN + canary, result_log=_INJECTION)
    (output_dir / "results.csv").write_bytes(
        _CSV_HEADER + b"https://" + canary + b",GET,q,B,\n"
    )
    receipt = tmp_path / "safe" / "receipt.json"

    status = gate.publish_evidence(output_dir, "success", "failure", "a" * 40, receipt)

    assert status == 0
    raw = receipt.read_bytes()
    assert canary not in raw
    assert b"sqlmap-output" not in raw
    document = json.loads(raw)
    assert document["source_sha"] == "a" * 40
    assert document["status"] == "failed"
    assert document["targets"] == 1
    assert document["tested_parameters"] == 3
    assert document["sqlmap_request_news_selects"] == 1
    assert document["csv_findings"] == 1
    assert document["confirmed_injection"] is True


def test_receipt_only_reports_allowlisted_parameter_and_technique_ids(
    tmp_path: Path,
) -> None:
    output_dir, _ = _layout(tmp_path, _CLEAN_RUN)
    (output_dir / "results.csv").write_bytes(
        _CSV_HEADER
        + b"http://127.0.0.1:8000/api/v1/news,GET,limit,BE,\n"
        + b"http://127.0.0.1:8000/api/v1/news,(custom) HEADER,if-none-match #1*,U,\n"
        + b"http://private.invalid,GET,untrusted-param,secret-technique,\n"
    )
    receipt = tmp_path / "receipt.json"

    assert (
        gate.publish_evidence(output_dir, "success", "failure", "a" * 40, receipt) == 0
    )
    raw = receipt.read_text(encoding="utf-8")
    document = json.loads(raw)
    assert document["finding_parameters"] == ["if-none-match", "limit", "unknown"]
    assert document["finding_techniques"] == ["boolean", "error", "union", "unknown"]
    assert "untrusted-param" not in raw
    assert "secret-technique" not in raw
    assert "127.0.0.1" not in raw


def test_published_receipt_preserves_unknown_missing_evidence(tmp_path: Path) -> None:
    receipt = tmp_path / "receipt.json"

    assert (
        gate.publish_evidence(
            tmp_path / "absent", "skipped", "failure", "b" * 40, receipt
        )
        == 0
    )

    document = json.loads(receipt.read_text(encoding="utf-8"))
    assert document["status"] == "failed"
    assert document["scan_outcome"] == "skipped"
    assert document["gate_outcome"] == "failure"
    assert document["targets"] is None
    assert document["tested_parameters"] is None
    assert document["sqlmap_request_news_selects"] is None
    assert document["csv_findings"] is None
    assert document["finding_parameters"] is None
    assert document["finding_techniques"] is None
    assert document["confirmed_injection"] is None


def test_receipt_rejects_invalid_source_sha_without_writing(tmp_path: Path) -> None:
    receipt = tmp_path / "receipt.json"
    assert (
        gate.publish_evidence(tmp_path, "success", "success", "not-a-sha", receipt) == 1
    )
    assert not receipt.exists()


def test_receipt_normalizes_untrusted_outcomes(tmp_path: Path) -> None:
    receipt = tmp_path / "receipt.json"
    assert (
        gate.publish_evidence(
            tmp_path / "missing", "sensitive-scan", "sensitive-gate", "c" * 40, receipt
        )
        == 0
    )
    raw = receipt.read_text(encoding="utf-8")
    assert "sensitive" not in raw
    document = json.loads(raw)
    assert document["scan_outcome"] == document["gate_outcome"] == "unknown"
    assert document["status"] == "failed"


def test_receipt_fails_if_success_is_not_backed_by_evidence(tmp_path: Path) -> None:
    receipt = tmp_path / "receipt.json"
    assert (
        gate.publish_evidence(
            tmp_path / "missing", "success", "success", "d" * 40, receipt
        )
        == 1
    )
    assert json.loads(receipt.read_text(encoding="utf-8"))["status"] == "failed"


def test_receipt_marks_partial_and_malformed_counts_unknown(tmp_path: Path) -> None:
    output_dir, _ = _layout(tmp_path, _START + _TARGETS)
    (output_dir / "db-query-evidence.log").write_bytes(b"untrusted data\n")
    receipt = tmp_path / "receipt.json"

    assert (
        gate.publish_evidence(output_dir, "failure", "failure", "e" * 40, receipt) == 0
    )
    document = json.loads(receipt.read_text(encoding="utf-8"))
    assert document["targets"] == 1
    assert document["tested_parameters"] is None
    assert document["sqlmap_request_news_selects"] is None


def test_receipt_rejects_ambiguous_target_count(tmp_path: Path) -> None:
    output_dir, _ = _layout(tmp_path, _CLEAN_RUN + _TARGETS)
    receipt = tmp_path / "receipt.json"
    assert (
        gate.publish_evidence(output_dir, "failure", "failure", "e" * 40, receipt) == 0
    )
    assert json.loads(receipt.read_text(encoding="utf-8"))["targets"] is None


def test_receipt_write_failure_is_reported_without_raw_data(tmp_path: Path) -> None:
    assert (
        gate.publish_evidence(
            tmp_path / "missing", "failure", "failure", "e" * 40, tmp_path
        )
        == 1
    )


@pytest.mark.parametrize(
    "damage",
    ["missing_ending", "reordered_ending", "critical_error", "missing_result_log"],
)
def test_receipt_rejects_success_claim_without_complete_scan_evidence(
    tmp_path: Path, damage: str
) -> None:
    output_dir, console_log = _layout(tmp_path, _CLEAN_RUN)
    assert gate.run_gate("success", output_dir, console_log, None) == 0
    if damage == "missing_ending":
        console_log.write_bytes(_CLEAN_RUN.removesuffix(_END))
    elif damage == "reordered_ending":
        console_log.write_bytes(_END + _CLEAN_RUN.removesuffix(_END))
    elif damage == "critical_error":
        console_log.write_bytes(_CLEAN_RUN + b"[CRITICAL] connection failed\n")
    else:
        (output_dir / "api.invalid" / "log").unlink()

    assert gate.run_gate("success", output_dir, console_log, None) == 1
    receipt = tmp_path / "receipt.json"
    assert (
        gate.publish_evidence(output_dir, "success", "success", "a" * 40, receipt) == 1
    )
    assert json.loads(receipt.read_text(encoding="utf-8"))["status"] == "failed"


def test_receipt_requires_tested_parameters_in_completion_validated_log(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    output_dir, console_log = _layout(tmp_path, _CLEAN_RUN)
    original_read_bytes = Path.read_bytes
    changed = False

    def read_while_log_changes(path: Path) -> bytes:
        nonlocal changed
        contents = original_read_bytes(path)
        if path == console_log and not changed:
            changed = True
            console_log.write_bytes(_START + _TARGETS + _SCAN_DONE + _END)
        return contents

    monkeypatch.setattr(Path, "read_bytes", read_while_log_changes)
    receipt = tmp_path / "receipt.json"
    assert (
        gate.publish_evidence(output_dir, "success", "success", "a" * 40, receipt) == 1
    )
    assert json.loads(receipt.read_text(encoding="utf-8"))["status"] == "failed"


def test_receipt_rejects_injection_in_completion_validated_log(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    output_dir, console_log = _layout(tmp_path, _CLEAN_RUN)
    original_read_bytes = Path.read_bytes
    reads = 0

    def read_while_log_changes(path: Path) -> bytes:
        nonlocal reads
        contents = original_read_bytes(path)
        if path == console_log:
            reads += 1
            if reads == 2:
                console_log.write_bytes(_CLEAN_RUN + _INJECTION)
        return contents

    monkeypatch.setattr(Path, "read_bytes", read_while_log_changes)
    receipt = tmp_path / "receipt.json"
    assert (
        gate.publish_evidence(output_dir, "success", "success", "a" * 40, receipt) == 1
    )
    assert json.loads(receipt.read_text(encoding="utf-8"))["status"] == "failed"


def test_receipt_command_publishes_verified_success(tmp_path: Path) -> None:
    output_dir, _ = _layout(tmp_path, _CLEAN_RUN)
    openapi_dir = _openapi_layout(tmp_path, _openapi_clean_run())
    receipt = tmp_path / "receipt.json"
    assert (
        gate.main(
            [
                "publish-evidence",
                str(output_dir),
                "success",
                "success",
                "e" * 40,
                str(receipt),
                "--openapi-output-dir",
                str(openapi_dir),
                "--openapi-scan-outcome",
                "success",
                "--openapi-gate-outcome",
                "success",
            ]
        )
        == 0
    )
    document = json.loads(receipt.read_text(encoding="utf-8"))
    assert document["status"] == "passed"
    assert document["openapi"]["status"] == "passed"
    assert document["openapi"]["gate_outcome"] == "success"


@pytest.mark.parametrize("value", [-1, 1_000_001])
def test_receipt_does_not_publish_unbounded_counts(value: int) -> None:
    assert gate._bounded_count(value) is None


def _gate_arguments(
    output_dir: Path, console_log: Path, openapi_dir: Path
) -> list[str]:
    return [
        "--scan-outcome",
        "success",
        "--output-dir",
        str(output_dir),
        "--console-log",
        str(console_log),
        "--openapi-scan-outcome",
        "success",
        "--openapi-output-dir",
        str(openapi_dir),
        "--openapi-console-log",
        str(openapi_dir / "scan-console.log"),
    ]


def test_main_parses_the_workflow_arguments(tmp_path: Path) -> None:
    output_dir, console_log = _layout(tmp_path, _CLEAN_RUN)
    openapi_dir = _openapi_layout(tmp_path, _openapi_clean_run())

    code = gate.main(_gate_arguments(output_dir, console_log, openapi_dir))

    assert code == 0


def test_separate_gate_commands_run_each_mode(tmp_path: Path) -> None:
    news_dir, news_console = _layout(tmp_path, _CLEAN_RUN)
    openapi_dir = _openapi_layout(tmp_path, _openapi_clean_run())

    assert (
        gate.main(
            [
                "gate-news",
                "--scan-outcome",
                "success",
                "--output-dir",
                str(news_dir),
                "--console-log",
                str(news_console),
            ]
        )
        == 0
    )
    assert (
        gate.main(
            [
                "gate-openapi",
                "--scan-outcome",
                "success",
                "--output-dir",
                str(openapi_dir),
                "--console-log",
                str(openapi_dir / "scan-console.log"),
            ]
        )
        == 0
    )


def test_main_fails_when_only_the_openapi_scan_confirms_injection(
    tmp_path: Path,
) -> None:
    output_dir, console_log = _layout(tmp_path, _CLEAN_RUN)
    openapi_dir = _openapi_layout(tmp_path, _openapi_clean_run(extra=_INJECTION))

    assert gate.main(_gate_arguments(output_dir, console_log, openapi_dir)) == 1


def test_main_requires_every_evidence_argument() -> None:
    with pytest.raises(SystemExit):
        gate.main(["--scan-outcome", "success"])
    with pytest.raises(SystemExit):
        gate.main(
            [
                "--scan-outcome",
                "success",
                "--output-dir",
                "sqlmap-output",
                "--console-log",
                "sqlmap-output/scan-console.log",
            ]
        )


def test_script_entry_point_exits_with_the_gate_status(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Running the file as a script reaches the same exit status as main()."""

    output_dir, console_log = _layout(tmp_path, _CLEAN_RUN)
    openapi_dir = _openapi_layout(tmp_path, _openapi_clean_run())
    script = Path(gate.__file__).resolve()
    monkeypatch.setattr(
        sys,
        "argv",
        [str(script), *_gate_arguments(output_dir, console_log, openapi_dir)],
    )
    with pytest.raises(SystemExit) as raised:
        runpy.run_path(str(script), run_name="__main__")

    assert raised.value.code == 0


# Scope v2: the complete OpenAPI document, scanned by its own SQLMap run.

# Sanitized from the real full-document console (SQLMap 1.10.10, --batch).
_OPENAPI_NEGATIVE = (
    b"[13:00:05] [ERROR] all tested parameters do not appear to be injectable. "
    b"Try to increase values for '--level'/'--risk' options if you wish to perform "
    b"more tests. Rerun without providing the option '--technique'. If you suspect "
    b"that there is some kind of protection mechanism involved (e.g. WAF) maybe you "
    b"could try to use option '--tamper' (e.g. '--tamper=space2comment') and/or "
    b"switch '--random-agent', skipping to the next target\n"
)
_OPENAPI_ABORTED = (
    b"[13:00:04] [ERROR] not authorized, try to provide right HTTP authentication "
    b"type and valid credentials (401). If this is intended, try to rerun by "
    b"providing a valid value for option '--ignore-code', skipping to the next target\n"
)
_OPENAPI_HEALTH_503 = (
    b"[13:00:03] [WARNING] the web server responded with an HTTP error code (503) "
    b"which could interfere with the results of the tests\n"
)
_OPENAPI_SCAN_DONE = (
    b"[10:00:08] [INFO] you can find results of scanning in multiple targets mode "
    b"inside the CSV file 'sqlmap-openapi-output/results.csv'\n"
)


def _openapi_clean_run(
    *,
    declared: int = 3,
    negatives: int = 3,
    extra: bytes = b"",
    duplicate_first: bool = False,
    urls: list[str] | None = None,
) -> bytes:
    """Build a console in SQLMap's --batch shape: one 'testing URL' per target."""

    declared_line = (
        f"[13:00:00] [INFO] derived {declared} target(s) from the OpenAPI/Swagger "
        "specification\n"
    ).encode("ascii")
    target_blocks = bytearray()
    for index in range(declared):
        url = (
            urls[index]
            if urls is not None
            else f"http://127.0.0.1:8000/api/v1/item{index}"
        )
        target_blocks.extend(f"[13:00:01] [INFO] testing URL '{url}'\n".encode("ascii"))
        if index < negatives:
            target_blocks.extend(_OPENAPI_NEGATIVE)
        if index == 0 and duplicate_first:
            target_blocks.extend(_OPENAPI_NEGATIVE)
    return (
        _START
        + declared_line
        + bytes(target_blocks)
        + extra
        + _OPENAPI_SCAN_DONE
        + _END
    )


def _openapi_layout(
    tmp_path: Path,
    console: bytes | None,
    *,
    operations: int = 3,
    csv: bytes | None = _CSV_HEADER,
    result_log: bytes | None = b"log content\n",
) -> Path:
    """Create the complete-document output directory exactly as the workflow does."""

    output_dir = tmp_path / gate.OPENAPI_OUTPUT_DIR
    host_dir = output_dir / "api.invalid"
    host_dir.mkdir(parents=True)
    if result_log is not None:
        (host_dir / "log").write_bytes(result_log)
    if csv is not None:
        (output_dir / "results.csv").write_bytes(csv)
    paths = {
        f"/api/v1/item{index}": {"get": {"operationId": f"item_{index}"}}
        for index in range(operations)
    }
    (output_dir / gate.SCOPED_OPENAPI_NAME).write_text(
        json.dumps({"openapi": "3.1.0", "paths": paths}), encoding="utf-8"
    )
    if console is not None:
        (output_dir / "scan-console.log").write_bytes(console)
    return output_dir


def _run_openapi(
    tmp_path: Path,
    console: bytes | None,
    *,
    operations: int = 3,
    csv: bytes | None = _CSV_HEADER,
    result_log: bytes | None = b"log content\n",
) -> int:
    output_dir = _openapi_layout(
        tmp_path,
        console,
        operations=operations,
        csv=csv,
        result_log=result_log,
    )
    return gate.run_openapi_gate(
        "success", output_dir, output_dir / "scan-console.log", None
    )


def test_openapi_complete_clean_scan_passes(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert _run_openapi(tmp_path, _openapi_clean_run()) == 0
    assert "tested every operation" in capsys.readouterr().out


def test_openapi_injection_in_the_console_fails(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert _run_openapi(tmp_path, _openapi_clean_run(extra=_INJECTION)) == 1
    assert "confirmed SQL injection in the OpenAPI scan" in capsys.readouterr().err


def test_openapi_injection_recorded_only_in_the_result_log_fails(
    tmp_path: Path,
) -> None:
    assert _run_openapi(tmp_path, _openapi_clean_run(), result_log=_INJECTION) == 1


def test_openapi_injection_in_the_csv_fails(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    csv = _CSV_HEADER + b"http://127.0.0.1:8000/api/v1/item0,GET,q,B,\n"

    assert _run_openapi(tmp_path, _openapi_clean_run(), csv=csv) == 1
    assert "results CSV contains injection-related evidence" in (
        capsys.readouterr().err
    )


@pytest.mark.parametrize(
    "warning",
    [
        b"[WARNING] connection timed out to the target URL\n",
        b"[WARNING] unable to connect to the target URL\n",
        b"[WARNING] skipping OpenAPI operation 'GET /bad' (no target)\n",
        b"[WARNING] user aborted during detection phase\n",
        b"[WARNING] HTTP error codes detected during run:\n429 (Too Many Requests) - 1 times\n",
        b"[WARNING] retrying request after a transient failure\n",
        b"[warning] request TIME OUT during parameter test\n",
    ],
)
def test_openapi_incomplete_or_blocked_targets_fail(
    tmp_path: Path, warning: bytes
) -> None:
    console = _openapi_clean_run(extra=warning)

    assert _run_openapi(tmp_path, console) == 1


def test_openapi_missing_negative_result_for_an_operation_fails(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    console = _openapi_clean_run(declared=3, negatives=2)

    assert _run_openapi(tmp_path, console) == 1
    assert "exactly one negative result at /api/v1/item2" in capsys.readouterr().err


def test_openapi_duplicate_negative_for_one_target_cannot_fill_a_missing_operation(
    tmp_path: Path,
) -> None:
    console = _openapi_clean_run(negatives=2, duplicate_first=True)

    assert _run_openapi(tmp_path, console) == 1


def test_openapi_missing_testing_url_block_fails_as_a_missing_target(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    console = _openapi_clean_run().replace(
        b"[13:00:01] [INFO] testing URL 'http://127.0.0.1:8000/api/v1/item1'\n",
        b"",
    )

    assert _run_openapi(tmp_path, console) == 1
    assert "did not test every scoped OpenAPI operation" in capsys.readouterr().err


def test_openapi_negative_result_after_completion_cannot_fill_a_missing_target(
    tmp_path: Path,
) -> None:
    extra_negative = (
        b"[10:00:09] [ERROR] all tested parameters do not appear to be injectable. "
        b"Try to increase values for '--level'/'--risk', skipping to the next target\n"
    )
    console = _openapi_clean_run(negatives=2).replace(
        _OPENAPI_SCAN_DONE, _OPENAPI_SCAN_DONE + extra_negative
    )

    assert _run_openapi(tmp_path, console) == 1


def test_openapi_extra_negative_result_in_one_target_fails_exact_count(
    tmp_path: Path,
) -> None:
    assert _run_openapi(tmp_path, _openapi_clean_run(extra=_OPENAPI_NEGATIVE)) == 1


_OPENAPI_TESTED_URLS = [
    "http://127.0.0.1:8000/api/v1/news",
    "http://127.0.0.1:8000/api/v1/notifications/admin/dead-letter/retry",
    "http://127.0.0.1:8000/healthz?brief=false",
]


def _block_with(url_index: int, line: bytes) -> bytes:
    """Insert a warning line into the block of one target, as sqlmap logs it."""

    console = _openapi_clean_run(urls=_OPENAPI_TESTED_URLS)
    marker = f"testing URL '{_OPENAPI_TESTED_URLS[url_index]}'\n".encode("ascii")
    position = console.index(marker) + len(marker)
    return console[:position] + line + console[position:]


@pytest.mark.parametrize(
    "summary_line",
    [
        # Real full-scan summaries from anonymous probes of protected and absent
        # operations (per target): 401, 403, 404, 405, 422 are correct answers.
        b"[WARNING] HTTP error codes detected during run:\n"
        b"401 (Unauthorized) - 3 times, 404 (Not Found) - 50 times\n",
        b"[WARNING] HTTP error codes detected during run:\n"
        b"403 (Forbidden) - 311 times\n",
        b"[WARNING] HTTP error codes detected during run:\n"
        b"405 (Method Not Allowed) - 3 times, 422 (Unprocessable Content) - 50 times\n",
    ],
)
def test_openapi_expected_anonymous_answers_pass(
    tmp_path: Path, summary_line: bytes, capsys: pytest.CaptureFixture[str]
) -> None:
    console = _block_with(0, summary_line)
    assert _run_openapi(tmp_path, console, operations=3) == 0
    assert "tested every operation" in capsys.readouterr().out


def test_openapi_reviewed_healthz_503_passes_only_on_healthz(tmp_path: Path) -> None:
    console = _block_with(2, _OPENAPI_HEALTH_503)
    assert _run_openapi(tmp_path, console, operations=3) == 0


@pytest.mark.parametrize(
    ("url_index", "line"),
    [
        # 503 on any target other than the reviewed /healthz route fails.
        (0, _OPENAPI_HEALTH_503),
        (1, _OPENAPI_HEALTH_503),
        # A 503 summary from a non-reviewed route fails too.
        (
            0,
            b"[WARNING] HTTP error codes detected during run:\n"
            b"503 (Service Unavailable) - 3 times\n",
        ),
    ],
)
def test_openapi_503_outside_the_reviewed_healthz_route_fails(
    tmp_path: Path, url_index: int, line: bytes
) -> None:
    assert _run_openapi(tmp_path, _block_with(url_index, line), operations=3) == 1


@pytest.mark.parametrize(
    "line",
    [
        b"[WARNING] HTTP error codes detected during run:\n"
        b"429 (Too Many Requests) - 171 times\n",
        b"[WARNING] HTTP error codes detected during run:\n"
        b"500 (Internal Server Error) - 2 times\n",
        b"[WARNING] the web server responded with an HTTP error code (429) "
        b"which could interfere with the results of the tests\n",
    ],
)
def test_openapi_429_and_5xx_still_fail(tmp_path: Path, line: bytes) -> None:
    assert _run_openapi(tmp_path, _block_with(1, line), operations=3) == 1


def test_openapi_aborted_target_fails_even_with_ignored_codes(tmp_path: Path) -> None:
    # A 401 abort with no negative result: the target was never tested.
    console = _openapi_clean_run(urls=_OPENAPI_TESTED_URLS, negatives=2)
    assert _OPENAPI_NEGATIVE in console
    console = console.replace(_OPENAPI_NEGATIVE, _OPENAPI_ABORTED, 1)
    assert _run_openapi(tmp_path, console, operations=3) == 1


def test_openapi_retry_word_in_a_target_path_does_not_fail(tmp_path: Path) -> None:
    assert (
        _run_openapi(
            tmp_path,
            _openapi_clean_run(urls=_OPENAPI_TESTED_URLS),
            operations=3,
        )
        == 0
    )


def test_openapi_retry_word_in_message_text_still_fails(tmp_path: Path) -> None:
    line = b"[WARNING] retrying request after a transient failure\n"
    assert _run_openapi(tmp_path, _block_with(1, line), operations=3) == 1


_OPENAPI_STABILITY = (
    b"[13:01:17] [ERROR] there was an error checking the stability of page because "
    b"of lack of content. Please check the page request results (and probable "
    b"errors) by using higher verbosity levels\n"
)


def test_openapi_stability_error_on_a_target_fails_and_names_it(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # Only the reviewed empty-answer operation may report this line.
    assert _run_openapi(tmp_path, _block_with(2, _OPENAPI_STABILITY), operations=3) == 1
    assert "at /healthz" in capsys.readouterr().err


def _csp_report_console(line: bytes) -> bytes:
    urls = ["http://127.0.0.1:8000/api/v1/csp-report", *_OPENAPI_TESTED_URLS[:2]]
    console = _openapi_clean_run(urls=urls)
    marker = f"testing URL '{urls[0]}'\n".encode("ascii")
    position = console.index(marker) + len(marker)
    return console[:position] + line + console[position:]


def test_openapi_accepts_the_stability_error_only_for_the_reviewed_operation(
    tmp_path: Path,
) -> None:
    assert (
        _run_openapi(tmp_path, _csp_report_console(_OPENAPI_STABILITY), operations=3)
        == 0
    )


@pytest.mark.parametrize(
    "line",
    [
        b"[13:01:17] [ERROR] connection timed out to the target URL\n",
        b"[13:01:17] [ERROR] page not found (404)\n",
    ],
)
def test_openapi_reviewed_operation_still_fails_on_any_other_error(
    tmp_path: Path, line: bytes
) -> None:
    assert _run_openapi(tmp_path, _csp_report_console(line), operations=3) == 1


def test_openapi_reviewed_operation_still_fails_on_an_injection(tmp_path: Path) -> None:
    line = b"[13:01:17] [INFO] sqlmap identified the following injection point(s)\n"
    assert _run_openapi(tmp_path, _csp_report_console(line), operations=3) == 1


def test_reviewed_untestable_operation_has_no_database_access() -> None:
    """The exception holds only while the handler cannot reach SQL at all."""
    root = Path(gate.__file__).resolve().parents[2]
    assert gate.FULL_SCAN_UNTESTABLE_PATHS == {"/api/v1/csp-report"}
    tree = ast.parse(
        (root / "app/api/internal/csp_report.py").read_text(encoding="utf-8")
    )
    imported = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            imported.add(node.module or "")
    # mutmut inserts this import into every module it mutates; it is generated
    # test infrastructure, not an import of the handler.
    imported.discard("mutmut.mutation.trampoline")
    assert imported == {
        "__future__",
        "json",
        "re",
        "typing",
        "urllib.parse",
        "fastapi",
        "fastapi.params",
        "app.core.logging",
        "app.core.metrics",
        "app.core.ratelimit",
    }


def test_news_gate_still_fails_a_401(tmp_path: Path) -> None:
    summary = (
        b"[WARNING] HTTP error codes detected during run:\n"
        b"401 (Unauthorized) - 3 times\n"
    )
    assert _run(tmp_path, "success", _CLEAN_RUN + summary) == 1


def test_news_gate_still_fails_a_per_response_401(tmp_path: Path) -> None:
    line = (
        b"[WARNING] the web server responded with an HTTP error code (401) "
        b"which could interfere with the results of the tests\n"
    )
    assert _run(tmp_path, "success", _CLEAN_RUN + line) == 1


def test_workflow_news_proof_runs_before_the_full_scan_and_full_scan_ignores_only_reviewed_codes() -> (
    None
):
    path = Path(gate.__file__).resolve().parents[2] / ".github/workflows/sqlmap.yml"
    workflow = yaml.safe_load(path.read_text(encoding="utf-8"))
    names = [step.get("name") for step in workflow["jobs"]["sqlmap"]["steps"]]
    assert names.index("Run SQLMap Scan on API") < names.index(
        "Run SQLMap scan for every anonymous OpenAPI operation"
    )
    assert names.index("Gate SQLMap seeded news proof scan") < names.index(
        "Run SQLMap scan for every anonymous OpenAPI operation"
    )
    steps = {step["name"]: step for step in workflow["jobs"]["sqlmap"]["steps"]}
    full = steps["Run SQLMap scan for every anonymous OpenAPI operation"]["run"]
    news = steps["Run SQLMap Scan on API"]["run"]
    ignore = [line for line in full.splitlines() if "--ignore-code=" in line]
    assert len(ignore) == 1
    codes = {
        int(code)
        for code in ignore[0]
        .split("--ignore-code=")[1]
        .split("\\")[0]
        .strip()
        .split(",")
    }
    assert codes == gate.FULL_SCAN_IGNORED_CODES
    assert "--ignore-code" not in news


def test_workflow_rate_limit_budgets_cover_every_anonymous_setting() -> None:
    from app.core.config.mixins.rate_limit_settings import RateLimitSettingsMixin

    path = Path(gate.__file__).resolve().parents[2] / ".github/workflows/sqlmap.yml"
    workflow = yaml.safe_load(path.read_text(encoding="utf-8"))
    backend = next(
        step
        for step in workflow["jobs"]["sqlmap"]["steps"]
        if step["name"] == "Start FastAPI Backend in Background"
    )
    env = backend["env"]
    # Every budget the limiter applies stays enabled and gets a scan-only ceiling.
    # The enabled, headers and storage settings are not budgets.
    budgets = [
        name.upper()
        for name in RateLimitSettingsMixin.__annotations__
        if name.startswith("rate_limit_")
        and name
        not in {
            "rate_limit_enabled",
            "rate_limit_headers_enabled",
            "rate_limit_storage_backend",
            "rate_limit_storage_uri",
        }
    ]
    assert len(budgets) >= 15
    assert workflow["jobs"]["sqlmap"]["env"] == {
        "SCAN_RATE_LIMIT_CEILING": "100000/minute",
        "SCAN_RATE_LIMIT_COUNT_CEILING": "100000",
    }
    # A count-only budget is an integer per limiter-owned window, so it takes
    # the integer ceiling; every '<count>/<window>' budget takes the rate one.
    count_budgets = [
        field
        for field in budgets
        if RateLimitSettingsMixin.__annotations__[field.lower()] == "int"
    ]
    assert count_budgets == ["RATE_LIMIT_MFA_EMAIL_OTP_CLIENT_IP"]
    for field in budgets:
        ceiling = (
            "SCAN_RATE_LIMIT_COUNT_CEILING"
            if field in count_budgets
            else "SCAN_RATE_LIMIT_CEILING"
        )
        assert env[field] == "${{ env." + ceiling + " }}", field
    assert "RATE_LIMIT_ENABLED" not in env


def test_openapi_declared_targets_must_match_the_scoped_operations(
    tmp_path: Path,
) -> None:
    console = _openapi_clean_run(declared=2, negatives=2)

    assert _run_openapi(tmp_path, console, operations=3) == 1


def test_openapi_zero_targets_fail_closed(tmp_path: Path) -> None:
    assert _run_openapi(tmp_path, _openapi_clean_run(declared=0, negatives=0)) == 1


def test_openapi_scope_without_operations_fails_closed(tmp_path: Path) -> None:
    console = _openapi_clean_run(declared=0, negatives=0)

    assert _run_openapi(tmp_path, console, operations=0) == 1


def test_openapi_news_completion_marker_is_not_accepted(tmp_path: Path) -> None:
    console = (
        _START
        + b"[10:00:00] [INFO] derived 3 target(s) from the OpenAPI/Swagger specification\n"
        + _OPENAPI_NEGATIVE * 3
        + _SCAN_DONE
        + _END
    )

    assert _run_openapi(tmp_path, console) == 1


@pytest.mark.parametrize("outcome", ["failure", "cancelled", "skipped", ""])
def test_openapi_scan_step_that_did_not_succeed_fails(
    tmp_path: Path, outcome: str
) -> None:
    output_dir = _openapi_layout(tmp_path, _openapi_clean_run())

    assert (
        gate.run_openapi_gate(
            outcome, output_dir, output_dir / "scan-console.log", None
        )
        == 1
    )


def test_openapi_run_killed_before_its_ending_marker_fails(tmp_path: Path) -> None:
    console = _openapi_clean_run().removesuffix(_END)

    assert _run_openapi(tmp_path, console) == 1


def test_openapi_missing_scope_document_fails(tmp_path: Path) -> None:
    output_dir = _openapi_layout(tmp_path, _openapi_clean_run())
    (output_dir / gate.SCOPED_OPENAPI_NAME).unlink()

    assert (
        gate.run_openapi_gate(
            "success", output_dir, output_dir / "scan-console.log", None
        )
        == 1
    )


def test_openapi_missing_console_log_fails(tmp_path: Path) -> None:
    assert _run_openapi(tmp_path, None) == 1


def test_openapi_summary_records_scope_and_operation_count(tmp_path: Path) -> None:
    output_dir = _openapi_layout(tmp_path, _openapi_clean_run())
    summary = tmp_path / "summary.md"

    assert (
        gate.run_openapi_gate(
            "success", output_dir, output_dir / "scan-console.log", summary
        )
        == 0
    )
    text = summary.read_text(encoding="utf-8")
    assert "Scope v2" in text
    assert "3 operation(s)" in text
    assert "Result: no confirmed injection. Run completed." in text


def test_full_scope_keeps_every_operation_and_pins_the_loopback_origin() -> None:
    source = {
        "openapi": "3.1.0",
        "servers": [{"url": "https://attacker.invalid"}],
        "paths": {
            "/api/v1/news": {
                "servers": [{"url": "https://path.attacker.invalid"}],
                "get": {
                    "operationId": "news",
                    "servers": [{"url": "https://operation.attacker.invalid"}],
                    "parameters": [{"name": "limit", "in": "query"}],
                },
                "post": {
                    "operationId": "create",
                    "callbacks": {"x": {}},
                    "requestBody": {"content": {"application/json": {}}},
                },
            },
            "/api/v1/other": {"delete": {"operationId": "remove"}},
        },
        "components": {"schemas": {"Item": {"type": "object"}}},
    }
    before = copy.deepcopy(source)

    scoped = gate.scope_full_openapi(source)

    assert source == before
    assert scoped["servers"] == [{"url": "http://127.0.0.1:8000"}]
    assert "attacker.invalid" not in json.dumps(scoped)
    assert set(scoped["paths"]["/api/v1/news"]) == {"get", "post"}
    assert "callbacks" not in scoped["paths"]["/api/v1/news"]["post"]
    assert scoped["components"] == {"schemas": {"Item": {"type": "object"}}}
    assert gate.count_operations(scoped["paths"]) == 3


@pytest.mark.parametrize(
    "mutation",
    [
        "swagger",
        "missing_version",
        "no_paths",
        "empty_paths",
        "path_ref",
        "operation_not_object",
        "external_parameter_ref",
        "external_component_ref",
        "operations_only_in_parameters",
        "authority_relative_path",
        "backslash_path",
        "query_in_path",
        "fragment_in_path",
    ],
)
def test_full_scope_rejects_forms_that_could_hide_operations_or_targets(
    mutation: str,
) -> None:
    source: dict[str, object] = {
        "openapi": "3.1.0",
        "paths": {"/api/v1/news": {"get": {"operationId": "news"}}},
        "components": {},
    }
    if mutation == "swagger":
        source.update(swagger="2.0")
    elif mutation == "missing_version":
        source.pop("openapi")
    elif mutation == "no_paths":
        source.pop("paths")
    elif mutation == "empty_paths":
        source["paths"] = {}
    elif mutation == "path_ref":
        source["paths"] = {"/api/v1/news": {"$ref": "#/components/pathItems/x"}}
    elif mutation == "operation_not_object":
        source["paths"] = {"/api/v1/news": {"get": "not-an-operation"}}
    elif mutation == "external_parameter_ref":
        source["paths"] = {
            "/api/v1/news": {
                "get": {"parameters": [{"$ref": "https://attacker.invalid/param.json"}]}
            }
        }
    elif mutation == "external_component_ref":
        source["components"] = {"schemas": {"Remote": {"$ref": "other.json#/A"}}}
    elif mutation == "authority_relative_path":
        source["paths"] = {"//attacker.invalid/steal": {"get": {"operationId": "x"}}}
    elif mutation == "backslash_path":
        source["paths"] = {r"/\attacker.invalid/steal": {"get": {"operationId": "x"}}}
    elif mutation == "query_in_path":
        source["paths"] = {"/api/v1/items?next=/other": {"get": {"operationId": "x"}}}
    elif mutation == "fragment_in_path":
        source["paths"] = {"/api/v1/items#fragment": {"get": {"operationId": "x"}}}
    else:
        source["paths"] = {"/api/v1/news": {"parameters": [{"name": "q"}]}}

    with pytest.raises(gate.ScanEvidenceError):
        gate.scope_full_openapi(source)


def test_full_scope_command_writes_every_operation_from_the_real_schema(
    tmp_path: Path, app
) -> None:
    source = tmp_path / "source.json"
    output = tmp_path / "scope.json"
    schema = app.openapi()
    source.write_text(json.dumps(schema), encoding="utf-8")

    assert gate.main(["scope-full-openapi", str(source), str(output)]) == 0
    scoped = json.loads(output.read_text(encoding="utf-8"))
    expected = sum(
        1
        for item in schema["paths"].values()
        for method in item
        if method in gate.HTTP_OPERATION_METHODS
    )
    assert gate.count_scoped_operations(output) == expected > 1
    assert scoped["servers"] == [{"url": "http://127.0.0.1:8000"}]
    assert "/api/v1/news" in scoped["paths"]


@pytest.mark.parametrize("contents", [None, "{not-json}", "{}"])
def test_full_scope_command_rejects_missing_or_invalid_source(
    tmp_path: Path, contents: str | None
) -> None:
    source = tmp_path / "source.json"
    output = tmp_path / "scope.json"
    if contents is not None:
        source.write_text(contents, encoding="utf-8")

    assert gate.main(["scope-full-openapi", str(source), str(output)]) == 1
    assert not output.exists()


def test_receipt_reports_both_scans_without_openapi_content(tmp_path: Path) -> None:
    output_dir, _ = _layout(tmp_path, _CLEAN_RUN)
    canary = b"private-canary.invalid/openapi-payload"
    openapi_dir = _openapi_layout(
        tmp_path, _openapi_clean_run(extra=_INJECTION + canary)
    )
    receipt = tmp_path / "receipt.json"

    status = gate.publish_evidence(
        output_dir,
        "success",
        "failure",
        "a" * 40,
        receipt,
        openapi_dir,
        "success",
    )

    assert status == 0
    raw = receipt.read_bytes()
    assert canary not in raw
    document = json.loads(raw)
    assert document["status"] == "failed"
    assert document["openapi"]["scan_outcome"] == "success"
    assert document["openapi"]["operations"] == 3
    assert document["openapi"]["confirmed_injection"] is True


def test_receipt_passes_only_when_both_scans_are_verified(tmp_path: Path) -> None:
    output_dir, _ = _layout(tmp_path, _CLEAN_RUN)
    openapi_dir = _openapi_layout(tmp_path, _openapi_clean_run())
    receipt = tmp_path / "receipt.json"

    assert (
        gate.publish_evidence(
            output_dir,
            "success",
            "success",
            "a" * 40,
            receipt,
            openapi_dir,
            "success",
        )
        == 0
    )
    document = json.loads(receipt.read_text(encoding="utf-8"))
    assert document["status"] == "passed"
    assert document["openapi"]["status"] == "passed"
    assert document["openapi"]["gate_outcome"] == "success"
    assert document["openapi"]["targets"] == 3
    assert document["openapi"]["negative_results"] == 3


def test_receipt_preserves_independent_gate_outcomes(tmp_path: Path) -> None:
    news_dir, _ = _layout(tmp_path, _CLEAN_RUN)
    openapi_dir = _openapi_layout(tmp_path, _openapi_clean_run())
    receipt = tmp_path / "receipt.json"

    assert (
        gate.publish_evidence(
            news_dir,
            "success",
            "failure",
            "a" * 40,
            receipt,
            openapi_dir,
            "success",
            "success",
        )
        == 0
    )
    document = json.loads(receipt.read_text(encoding="utf-8"))
    assert document["status"] == "failed"
    assert document["gate_outcome"] == "failure"
    assert document["openapi"]["status"] == "passed"
    assert document["openapi"]["gate_outcome"] == "success"


def test_receipt_fails_success_claim_when_openapi_evidence_is_missing(
    tmp_path: Path,
) -> None:
    output_dir, _ = _layout(tmp_path, _CLEAN_RUN)
    receipt = tmp_path / "receipt.json"

    status = gate.publish_evidence(
        output_dir,
        "success",
        "success",
        "a" * 40,
        receipt,
        tmp_path / "missing-openapi-output",
        "success",
        "success",
    )

    assert status == 1
    document = json.loads(receipt.read_text(encoding="utf-8"))
    assert document["status"] == "failed"
    assert document["openapi"]["status"] == "failed"
    assert document["openapi"]["operations"] is None
