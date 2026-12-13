#!/usr/bin/env python3
"""Issue the private CA and service certificates for production Compose TLS.

The production Compose overlay (``docker-compose.prod-tls.yml``) mounts exactly
the files this tool writes. One private CA signs every leaf: the gateway client
identity, the file-processor gRPC server, its health-probe client identity, and
the Temporal, Tempo and object-storage servers. Run it again with the same
``--ca-dir`` to renew the leaves without changing the trust anchor.
"""

from __future__ import annotations

import argparse
import datetime
import ipaddress
import os
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

TRUST_DOMAIN = "university.ecosystem"
CA_CERT_NAME = "internal-ca.crt"
CA_KEY_NAME = "internal-ca.key"
_CLOCK_SKEW = datetime.timedelta(minutes=5)
_MIN_REMAINING_CA_MARGIN = datetime.timedelta(days=1)


@dataclass(frozen=True)
class LeafSpec:
    """One service certificate and the identity it asserts."""

    stem: str
    is_server: bool
    dns_names: tuple[str, ...] = ()
    ip_addresses: tuple[str, ...] = ()
    uri: str | None = None


def _workload_uri(name: str) -> str:
    return f"spiffe://{TRUST_DOMAIN}/ns/default/sa/{name}"


# The URI SANs are the exact identities the Compose overlay configures in
# GRPC_CLIENT_IDENTITY_URI and FP_GRPC_ALLOWED_CLIENT_URIS.
GATEWAY_CLIENT_URI = _workload_uri("gateway")
HEALTH_CLIENT_URI = _workload_uri("file-processor-health")

LEAVES: tuple[LeafSpec, ...] = (
    LeafSpec("gateway-grpc-client", is_server=False, uri=GATEWAY_CLIENT_URI),
    LeafSpec(
        "file-processor-grpc-server", is_server=True, dns_names=("file-processor",)
    ),
    LeafSpec("file-processor-health-client", is_server=False, uri=HEALTH_CLIENT_URI),
    LeafSpec("temporal-frontend", is_server=True, dns_names=("temporal",)),
    LeafSpec("tempo-otlp", is_server=True, dns_names=("tempo",)),
    LeafSpec(
        "object-storage",
        is_server=True,
        dns_names=("minio", "localhost"),
        ip_addresses=("127.0.0.1",),
    ),
)

OUTPUT_NAMES: tuple[str, ...] = (
    CA_CERT_NAME,
    *(f"{leaf.stem}{suffix}" for leaf in LEAVES for suffix in (".crt", ".key")),
)


class TlsBundleError(RuntimeError):
    """The requested certificate set cannot be issued safely."""


def _now() -> datetime.datetime:
    return datetime.datetime.now(datetime.UTC)


def _private_key_pem(key: ec.EllipticCurvePrivateKey) -> bytes:
    return key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )


def _certificate_pem(certificate: x509.Certificate) -> bytes:
    return certificate.public_bytes(serialization.Encoding.PEM)


def _write_new_file(path: Path, content: bytes, *, mode: int, force: bool) -> None:
    """Write ``content`` without following links; replace only with ``force``."""
    flags = os.O_WRONLY | os.O_CREAT | getattr(os, "O_CLOEXEC", 0)
    flags |= getattr(os, "O_NOFOLLOW", 0)
    flags |= os.O_TRUNC if force else os.O_EXCL
    try:
        descriptor = os.open(path, flags, mode)
    except FileExistsError:
        raise TlsBundleError(
            f"{path} already exists; pass --force to replace it"
        ) from None
    with os.fdopen(descriptor, "wb") as handle:
        handle.write(content)
    if force:
        # O_TRUNC keeps the mode of a pre-existing file; reassert it.
        path.chmod(mode)


def _new_key() -> ec.EllipticCurvePrivateKey:
    return ec.generate_private_key(ec.SECP256R1())


def _name(common_name: str) -> x509.Name:
    return x509.Name(
        [
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, "university-ecosystem"),
            x509.NameAttribute(NameOID.COMMON_NAME, common_name),
        ]
    )


def _create_ca(
    now: datetime.datetime, ca_days: int
) -> tuple[ec.EllipticCurvePrivateKey, x509.Certificate]:
    key = _new_key()
    subject = _name("university-ecosystem internal CA")
    certificate = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - _CLOCK_SKEW)
        .not_valid_after(now + datetime.timedelta(days=ca_days))
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=False,
                content_commitment=False,
                key_encipherment=False,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=True,
                crl_sign=True,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(
            x509.SubjectKeyIdentifier.from_public_key(key.public_key()),
            critical=False,
        )
        .sign(key, hashes.SHA256())
    )
    return key, certificate


def _load_ca(
    ca_dir: Path, now: datetime.datetime, leaf_days: int
) -> tuple[ec.EllipticCurvePrivateKey, x509.Certificate]:
    try:
        key = serialization.load_pem_private_key(
            (ca_dir / CA_KEY_NAME).read_bytes(), password=None
        )
        certificate = x509.load_pem_x509_certificate(
            (ca_dir / CA_CERT_NAME).read_bytes()
        )
    except (OSError, ValueError) as error:
        raise TlsBundleError(
            f"cannot read the existing CA in {ca_dir}: {error}"
        ) from None
    if not isinstance(key, ec.EllipticCurvePrivateKey):
        raise TlsBundleError(f"{ca_dir / CA_KEY_NAME} must hold an EC private key")
    public_numbers = key.public_key().public_numbers()
    ca_public = certificate.public_key()
    if not isinstance(ca_public, ec.EllipticCurvePublicKey) or (
        ca_public.public_numbers() != public_numbers
    ):
        raise TlsBundleError("the CA private key does not match the CA certificate")
    horizon = now + datetime.timedelta(days=leaf_days) + _MIN_REMAINING_CA_MARGIN
    if certificate.not_valid_after_utc < horizon:
        raise TlsBundleError(
            "the CA certificate expires before the new leaves would; "
            "create a new CA in an empty --ca-dir and roll the trust anchor"
        )
    return key, certificate


def _leaf_certificate(
    spec: LeafSpec,
    key: ec.EllipticCurvePrivateKey,
    ca_key: ec.EllipticCurvePrivateKey,
    ca_certificate: x509.Certificate,
    now: datetime.datetime,
    leaf_days: int,
) -> x509.Certificate:
    alternative_names: list[x509.GeneralName] = [
        x509.DNSName(name) for name in spec.dns_names
    ]
    alternative_names.extend(
        x509.IPAddress(ipaddress.ip_address(address)) for address in spec.ip_addresses
    )
    if spec.uri is not None:
        alternative_names.append(x509.UniformResourceIdentifier(spec.uri))
    usage = (
        ExtendedKeyUsageOID.SERVER_AUTH
        if spec.is_server
        else ExtendedKeyUsageOID.CLIENT_AUTH
    )
    return (
        x509.CertificateBuilder()
        .subject_name(_name(spec.stem))
        .issuer_name(ca_certificate.subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - _CLOCK_SKEW)
        .not_valid_after(now + datetime.timedelta(days=leaf_days))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                content_commitment=False,
                key_encipherment=False,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=False,
                crl_sign=False,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(x509.ExtendedKeyUsage([usage]), critical=False)
        .add_extension(x509.SubjectAlternativeName(alternative_names), critical=False)
        .add_extension(
            x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()),
            critical=False,
        )
        .sign(ca_key, hashes.SHA256())
    )


def generate(
    output_dir: Path,
    ca_dir: Path,
    *,
    leaf_days: int = 180,
    ca_days: int = 1825,
    force: bool = False,
) -> list[Path]:
    """Write the CA (if absent) and every leaf; return the files in ``output_dir``."""
    if leaf_days < 1 or ca_days <= leaf_days:
        raise TlsBundleError(
            "--ca-days must exceed --leaf-days, which must be positive"
        )
    now = _now()
    ca_dir.mkdir(parents=True, exist_ok=True)
    output_dir.mkdir(parents=True, exist_ok=True)
    if (ca_dir / CA_KEY_NAME).exists():
        ca_key, ca_certificate = _load_ca(ca_dir, now, leaf_days)
    else:
        ca_key, ca_certificate = _create_ca(now, ca_days)
        _write_new_file(
            ca_dir / CA_KEY_NAME, _private_key_pem(ca_key), mode=0o600, force=force
        )
        _write_new_file(
            ca_dir / CA_CERT_NAME,
            _certificate_pem(ca_certificate),
            mode=0o644,
            force=force,
        )
    written = [output_dir / CA_CERT_NAME]
    _write_new_file(
        written[0], _certificate_pem(ca_certificate), mode=0o644, force=force
    )
    for spec in LEAVES:
        key = _new_key()
        certificate = _leaf_certificate(
            spec, key, ca_key, ca_certificate, now, leaf_days
        )
        cert_path = output_dir / f"{spec.stem}.crt"
        key_path = output_dir / f"{spec.stem}.key"
        _write_new_file(
            cert_path, _certificate_pem(certificate), mode=0o644, force=force
        )
        _write_new_file(key_path, _private_key_pem(key), mode=0o600, force=force)
        written.extend((cert_path, key_path))
    return written


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--output-dir",
        type=Path,
        required=True,
        help="directory for the files Compose mounts (INTERNAL_TLS_SOURCE_DIR)",
    )
    parser.add_argument(
        "--ca-dir",
        type=Path,
        required=True,
        help="directory that keeps the CA key; store it offline, outside --output-dir",
    )
    parser.add_argument("--leaf-days", type=int, default=180)
    parser.add_argument("--ca-days", type=int, default=1825)
    parser.add_argument(
        "--force", action="store_true", help="replace files that already exist"
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    arguments = _parser().parse_args(argv)
    if arguments.output_dir.resolve() == arguments.ca_dir.resolve():
        print("--ca-dir must differ from --output-dir", file=sys.stderr)
        return 2
    try:
        written = generate(
            arguments.output_dir,
            arguments.ca_dir,
            leaf_days=arguments.leaf_days,
            ca_days=arguments.ca_days,
            force=arguments.force,
        )
    except TlsBundleError as error:
        print(error, file=sys.stderr)
        return 1
    print(f"wrote {len(written)} files to {arguments.output_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
