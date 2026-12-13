"""The private CA tool issues exactly what the Go services' TLS validators accept."""

from __future__ import annotations

import datetime
import os
from pathlib import Path
from typing import Any

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec, rsa
from cryptography.x509.oid import ExtendedKeyUsageOID

from scripts import generate_internal_tls as tls

POSIX_ONLY = pytest.mark.skipif(os.name != "posix", reason="POSIX file modes")


def _issue(tmp_path: Path, **kwargs: Any) -> tuple[Path, Path]:
    output, ca_dir = tmp_path / "tls", tmp_path / "ca"
    tls.generate(output, ca_dir, **kwargs)
    return output, ca_dir


def _certificate(path: Path) -> x509.Certificate:
    return x509.load_pem_x509_certificate(path.read_bytes())


def test_writes_exactly_the_named_files_and_keeps_the_ca_key_apart(
    tmp_path: Path,
) -> None:
    output, ca_dir = _issue(tmp_path)

    assert sorted(path.name for path in output.iterdir()) == sorted(tls.OUTPUT_NAMES)
    assert len(tls.OUTPUT_NAMES) == 13
    assert sorted(path.name for path in ca_dir.iterdir()) == [
        tls.CA_CERT_NAME,
        tls.CA_KEY_NAME,
    ]
    assert not (output / tls.CA_KEY_NAME).exists()


def test_every_leaf_chains_to_the_ca_and_is_not_itself_a_ca(tmp_path: Path) -> None:
    output, _ = _issue(tmp_path)
    ca = _certificate(output / tls.CA_CERT_NAME)

    assert ca.extensions.get_extension_for_class(x509.BasicConstraints).value.ca is True
    for spec in tls.LEAVES:
        leaf = _certificate(output / f"{spec.stem}.crt")
        leaf.verify_directly_issued_by(ca)
        constraints = leaf.extensions.get_extension_for_class(x509.BasicConstraints)
        assert constraints.value.ca is False, spec.stem
        usage = leaf.extensions.get_extension_for_class(x509.KeyUsage).value
        assert usage.digital_signature and not usage.key_cert_sign, spec.stem


def test_server_leaves_are_server_auth_only_with_their_service_names(
    tmp_path: Path,
) -> None:
    """Mirrors validateConventionalServerCertificate and the TLS clients' name checks."""
    output, _ = _issue(tmp_path)
    expected = {
        "file-processor-grpc-server": ["file-processor"],
        "temporal-frontend": ["temporal"],
        "tempo-otlp": ["tempo"],
        "object-storage": ["minio", "localhost"],
    }

    for stem, names in expected.items():
        leaf = _certificate(output / f"{stem}.crt")
        eku = leaf.extensions.get_extension_for_class(x509.ExtendedKeyUsage).value
        assert list(eku) == [ExtendedKeyUsageOID.SERVER_AUTH], stem
        san = leaf.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
        assert san.get_values_for_type(x509.DNSName) == names, stem
        assert san.get_values_for_type(x509.UniformResourceIdentifier) == [], stem


def test_client_leaves_are_client_auth_only_with_exactly_one_uri_san(
    tmp_path: Path,
) -> None:
    """Mirrors validateConventionalClientCertificate and verifyAllowedClientURI."""
    output, _ = _issue(tmp_path)

    for stem, uri in {
        "gateway-grpc-client": "spiffe://university.ecosystem/ns/default/sa/gateway",
        "file-processor-health-client": (
            "spiffe://university.ecosystem/ns/default/sa/file-processor-health"
        ),
    }.items():
        leaf = _certificate(output / f"{stem}.crt")
        eku = leaf.extensions.get_extension_for_class(x509.ExtendedKeyUsage).value
        assert list(eku) == [ExtendedKeyUsageOID.CLIENT_AUTH], stem
        san = leaf.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
        assert san.get_values_for_type(x509.UniformResourceIdentifier) == [uri], stem
        assert san.get_values_for_type(x509.DNSName) == [], stem
    assert tls.GATEWAY_CLIENT_URI.endswith("/sa/gateway")
    assert tls.HEALTH_CLIENT_URI.endswith("/sa/file-processor-health")


def test_object_storage_certificate_also_covers_the_loopback_probe(
    tmp_path: Path,
) -> None:
    output, _ = _issue(tmp_path)
    san = (
        _certificate(output / "object-storage.crt")
        .extensions.get_extension_for_class(x509.SubjectAlternativeName)
        .value
    )

    assert [str(address) for address in san.get_values_for_type(x509.IPAddress)] == [
        "127.0.0.1"
    ]


def test_validity_windows_follow_the_requested_lifetimes(tmp_path: Path) -> None:
    output, _ = _issue(tmp_path, leaf_days=30, ca_days=400)
    ca = _certificate(output / tls.CA_CERT_NAME)
    leaf = _certificate(output / "tempo-otlp.crt")

    leaf_span = leaf.not_valid_after_utc - leaf.not_valid_before_utc
    ca_span = ca.not_valid_after_utc - ca.not_valid_before_utc
    assert datetime.timedelta(days=30) < leaf_span < datetime.timedelta(days=31)
    assert datetime.timedelta(days=400) < ca_span < datetime.timedelta(days=401)
    assert leaf.not_valid_before_utc <= datetime.datetime.now(datetime.UTC)


def test_private_keys_are_unencrypted_pkcs8_ec_keys(tmp_path: Path) -> None:
    output, ca_dir = _issue(tmp_path)

    for path in [*output.glob("*.key"), ca_dir / tls.CA_KEY_NAME]:
        key = serialization.load_pem_private_key(path.read_bytes(), password=None)
        assert isinstance(key, ec.EllipticCurvePrivateKey), path.name
    leaf = _certificate(output / "gateway-grpc-client.crt")
    key = serialization.load_pem_private_key(
        (output / "gateway-grpc-client.key").read_bytes(), password=None
    )
    assert leaf.public_key().public_numbers() == key.public_key().public_numbers()


@POSIX_ONLY
def test_keys_are_owner_only_and_certificates_are_readable(tmp_path: Path) -> None:
    output, ca_dir = _issue(tmp_path)

    for path in [*output.glob("*.key"), ca_dir / tls.CA_KEY_NAME]:
        assert path.stat().st_mode & 0o777 == 0o600, path.name
    for path in output.glob("*.crt"):
        assert path.stat().st_mode & 0o777 == 0o644, path.name


def test_rerun_refuses_to_replace_files_without_force(tmp_path: Path) -> None:
    output, ca_dir = _issue(tmp_path)
    before = (output / "tempo-otlp.key").read_bytes()

    with pytest.raises(tls.TlsBundleError, match="already exists; pass --force"):
        tls.generate(output, ca_dir)

    assert (output / "tempo-otlp.key").read_bytes() == before


def test_force_renews_the_leaves_under_the_same_ca(tmp_path: Path) -> None:
    output, ca_dir = _issue(tmp_path)
    ca_before = (ca_dir / tls.CA_CERT_NAME).read_bytes()
    leaf_before = (output / "tempo-otlp.crt").read_bytes()

    tls.generate(output, ca_dir, force=True)

    assert (ca_dir / tls.CA_CERT_NAME).read_bytes() == ca_before
    assert (output / tls.CA_CERT_NAME).read_bytes() == ca_before
    assert (output / "tempo-otlp.crt").read_bytes() != leaf_before
    _certificate(output / "tempo-otlp.crt").verify_directly_issued_by(
        _certificate(ca_dir / tls.CA_CERT_NAME)
    )


@POSIX_ONLY
def test_force_reasserts_owner_only_mode_on_a_loosened_key(tmp_path: Path) -> None:
    output, ca_dir = _issue(tmp_path)
    (output / "tempo-otlp.key").chmod(0o644)

    tls.generate(output, ca_dir, force=True)

    assert (output / "tempo-otlp.key").stat().st_mode & 0o777 == 0o600


def test_an_unreadable_existing_ca_is_reported(tmp_path: Path) -> None:
    ca_dir = tmp_path / "ca"
    ca_dir.mkdir()
    (ca_dir / tls.CA_KEY_NAME).write_text("not a key", encoding="utf-8")

    with pytest.raises(tls.TlsBundleError, match="cannot read the existing CA"):
        tls.generate(tmp_path / "tls", ca_dir)


def test_a_missing_ca_certificate_is_reported(tmp_path: Path) -> None:
    _, ca_dir = _issue(tmp_path)
    (ca_dir / tls.CA_CERT_NAME).unlink()

    with pytest.raises(tls.TlsBundleError, match="cannot read the existing CA"):
        tls.generate(tmp_path / "other", ca_dir)


def test_a_non_ec_ca_key_is_rejected(tmp_path: Path) -> None:
    _, ca_dir = _issue(tmp_path)
    rsa_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    (ca_dir / tls.CA_KEY_NAME).write_bytes(
        rsa_key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )

    with pytest.raises(tls.TlsBundleError, match="must hold an EC private key"):
        tls.generate(tmp_path / "other", ca_dir)


def test_a_ca_key_that_does_not_match_its_certificate_is_rejected(
    tmp_path: Path,
) -> None:
    _, ca_dir = _issue(tmp_path)
    (ca_dir / tls.CA_KEY_NAME).write_bytes(tls._private_key_pem(tls._new_key()))

    with pytest.raises(tls.TlsBundleError, match="does not match the CA certificate"):
        tls.generate(tmp_path / "other", ca_dir)


def test_a_ca_that_would_expire_before_the_new_leaves_is_rejected(
    tmp_path: Path,
) -> None:
    _, ca_dir = _issue(tmp_path, leaf_days=30, ca_days=60)

    with pytest.raises(tls.TlsBundleError, match="expires before the new leaves"):
        tls.generate(tmp_path / "other", ca_dir, leaf_days=59, ca_days=400)


@pytest.mark.parametrize(
    ("leaf_days", "ca_days"), [(0, 100), (-1, 100), (100, 100), (200, 100)]
)
def test_lifetimes_must_be_positive_and_leaves_shorter_than_the_ca(
    tmp_path: Path, leaf_days: int, ca_days: int
) -> None:
    with pytest.raises(tls.TlsBundleError, match="--ca-days must exceed"):
        tls.generate(
            tmp_path / "tls", tmp_path / "ca", leaf_days=leaf_days, ca_days=ca_days
        )


def test_command_line_reports_success(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    status = tls.main(
        ["--output-dir", str(tmp_path / "tls"), "--ca-dir", str(tmp_path / "ca")]
    )

    assert status == 0
    assert "wrote 13 files" in capsys.readouterr().out


def test_command_line_reports_failure_without_a_traceback(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    arguments = [
        "--output-dir",
        str(tmp_path / "tls"),
        "--ca-dir",
        str(tmp_path / "ca"),
    ]
    assert tls.main(arguments) == 0
    capsys.readouterr()

    assert tls.main(arguments) == 1
    assert "pass --force" in capsys.readouterr().err
    assert tls.main([*arguments, "--force"]) == 0


def test_command_line_rejects_a_ca_dir_inside_the_mounted_directory(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    status = tls.main(
        ["--output-dir", str(tmp_path / "one"), "--ca-dir", str(tmp_path / "one")]
    )

    assert status == 2
    assert "--ca-dir must differ from --output-dir" in capsys.readouterr().err
    assert not (tmp_path / "one").exists()
