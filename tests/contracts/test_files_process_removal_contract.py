"""Contract checks verifying removal of the unused file-processor KEDA NATS scaler."""

from __future__ import annotations

from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
KEDA_SCALEDOBJECTS_PATH = (
    REPO_ROOT
    / "charts"
    / "university-ecosystem"
    / "templates"
    / "keda-scaledobjects.yaml"
)
NETWORK_POLICY_PATH = (
    REPO_ROOT / "charts" / "university-ecosystem" / "templates" / "network-policy.yaml"
)


def test_keda_file_processor_drops_nats_trigger_and_keeps_hibernation() -> None:
    """Ensure file-processor KEDA keeps cron hibernation without NATS triggers."""
    template = KEDA_SCALEDOBJECTS_PATH.read_text(encoding="utf-8")
    fp_marker = (
        "{{- if and .Values.fileProcessor.enabled .Values.keda.fileProcessor.enabled }}"
    )
    backend_marker = "{{- if .Values.keda.backend.enabled }}"
    backend_end_marker = "{{- if and (not .Values.keda.backend.enabled)"

    assert fp_marker in template
    assert backend_marker in template
    assert backend_end_marker in template

    fp_start = template.index(fp_marker)
    backend_start = template.index(backend_marker, fp_start)
    backend_end = template.index(backend_end_marker, backend_start)

    file_processor_section = template[fp_start:backend_start]
    backend_section = template[backend_start:backend_end]

    assert "nats-jetstream" not in file_processor_section
    assert "natsJetstream" not in file_processor_section
    assert "$fileProcessorHibernated" in file_processor_section
    assert "hibernation.workloads.fileProcessor.enabled" in file_processor_section
    assert "type: cron" in file_processor_section
    assert "nats-jetstream" in backend_section


def test_network_policy_removes_file_nats_and_keeps_backend_nats() -> None:
    """Ensure KEDA NATS ingress policy drops file-processor while keeping backend."""
    template = NETWORK_POLICY_PATH.read_text(encoding="utf-8")

    assert "$fileNats" not in template
    assert "$backendNats" in template


def test_legacy_file_processor_keda_contract_is_deleted() -> None:
    """Ensure the retired file-processor KEDA contract module no longer exists."""
    assert not (REPO_ROOT / "tests" / "test_file_processor_keda_contract.py").exists()
