"""Mutant-killing behaviour tests for app/server/spiffe_identity.py."""

from __future__ import annotations

import ssl
from datetime import UTC, datetime, timedelta
from unittest.mock import Mock

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, ed25519
from cryptography.hazmat.primitives.serialization import Encoding
from cryptography.x509.oid import NameOID
from spiffe import X509Source
from spiffe.bundle.x509_bundle.x509_bundle import X509Bundle
from spiffe.bundle.x509_bundle.x509_bundle_set import X509BundleSet
from spiffe.spiffe_id.spiffe_id import SpiffeId, TrustDomain
from spiffe.svid.x509_svid import X509Svid
from spiffe.workloadapi.x509_context import X509Context

from app.server import spiffe_identity
from app.server.spiffe_identity import (
    WorkloadContexts,
    WorkloadIdentityError,
    authorize_verified_leaf,
    chain_deadline,
    validate_workload_id,
)

TRUST_DOMAIN = "university.ecosystem"
SERVER_ID = "spiffe://university.ecosystem/ns/university-ecosystem/sa/gateway"
CLIENT_ID = "spiffe://university.ecosystem/ns/university-ecosystem/sa/worker"

_Key = ec.EllipticCurvePrivateKey | ed25519.Ed25519PrivateKey


def _build_cert(
    *,
    common_name: str,
    uris: tuple[str, ...] = (),
    ca: bool = False,
    digital_signature: bool = True,
    key_cert_sign: bool = False,
    crl_sign: bool = False,
    include_san: bool = True,
    include_usage: bool = True,
    include_constraints: bool = True,
    private_key: _Key | None = None,
    issuer: tuple[x509.Certificate, _Key] | None = None,
    serial: int | None = None,
    not_before: datetime | None = None,
    not_after: datetime | None = None,
) -> tuple[x509.Certificate, _Key]:
    key = private_key or ec.generate_private_key(ec.SECP256R1())
    now = datetime.now(UTC)
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, common_name)])
    if issuer is None:
        issuer_name = subject
        signing_key = key
    else:
        issuer_name = issuer[0].subject
        signing_key = issuer[1]
    builder = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer_name)
        .public_key(key.public_key())
        .serial_number(serial or x509.random_serial_number())
        .not_valid_before(not_before or now - timedelta(minutes=5))
        .not_valid_after(not_after or now + timedelta(minutes=5))
        .add_extension(
            x509.SubjectKeyIdentifier.from_public_key(key.public_key()),
            critical=False,
        )
        .add_extension(
            x509.AuthorityKeyIdentifier.from_issuer_public_key(
                signing_key.public_key()
            ),
            critical=False,
        )
    )
    if include_san:
        builder = builder.add_extension(
            x509.SubjectAlternativeName(
                [x509.UniformResourceIdentifier(uri) for uri in uris]
            ),
            critical=False,
        )
    if include_constraints:
        builder = builder.add_extension(
            x509.BasicConstraints(ca=ca, path_length=None), critical=True
        )
    if include_usage:
        builder = builder.add_extension(
            x509.KeyUsage(
                digital_signature=digital_signature,
                content_commitment=False,
                key_encipherment=False,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=key_cert_sign,
                crl_sign=crl_sign,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
    # Ed25519 signs without a separate digest, and the same input gives the
    # same signature.
    digest = (
        None if isinstance(signing_key, ed25519.Ed25519PrivateKey) else hashes.SHA256()
    )
    return builder.sign(signing_key, digest), key


def _build_chained_contexts() -> tuple[X509Context, X509Context]:
    root_a, root_a_key = _build_cert(
        common_name="test-root-a",
        uris=("spiffe://university.ecosystem/root-a",),
        ca=True,
        key_cert_sign=True,
        crl_sign=True,
    )
    root_b, root_b_key = _build_cert(
        common_name="test-root-b",
        uris=("spiffe://university.ecosystem/root-b",),
        ca=True,
        key_cert_sign=True,
        crl_sign=True,
    )
    pem_a = root_a.public_bytes(Encoding.PEM)
    pem_b = root_b.public_bytes(Encoding.PEM)
    # Sign intermediate with the root that sorts second in PEM order so dropping
    # either delimiter or the second root breaks chain validation.
    signing_root = (root_a, root_a_key) if pem_a >= pem_b else (root_b, root_b_key)
    intermediate, intermediate_key = _build_cert(
        common_name="test-intermediate",
        uris=("spiffe://university.ecosystem/intermediate",),
        ca=True,
        key_cert_sign=True,
        crl_sign=True,
        issuer=signing_root,
    )
    server_leaf, server_key = _build_cert(
        common_name="test-server",
        uris=(SERVER_ID,),
        issuer=(intermediate, intermediate_key),
    )
    client_leaf, client_key = _build_cert(
        common_name="test-client",
        uris=(CLIENT_ID,),
        issuer=(intermediate, intermediate_key),
    )
    bundle = X509Bundle(TrustDomain(TRUST_DOMAIN), {root_a, root_b})
    bundle_set = X509BundleSet.of([bundle])
    server_svid = X509Svid(SpiffeId(SERVER_ID), [server_leaf, intermediate], server_key)
    client_svid = X509Svid(SpiffeId(CLIENT_ID), [client_leaf, intermediate], client_key)
    return (
        X509Context([server_svid], bundle_set),
        X509Context([client_svid], bundle_set),
    )


def _fixed_context() -> X509Context:
    """A chain and two roots whose PEM bytes are the same on every run."""

    def build(name, seed, *, issuer=None, uri=None, ca=True):
        return _build_cert(
            common_name=name,
            uris=(uri or f"spiffe://{TRUST_DOMAIN}/{name}",),
            ca=ca,
            key_cert_sign=ca,
            crl_sign=ca,
            private_key=ed25519.Ed25519PrivateKey.from_private_bytes(
                bytes([seed]) * 32
            ),
            issuer=issuer,
            serial=seed,
            not_before=datetime(2020, 1, 1, tzinfo=UTC),
            not_after=datetime(2099, 1, 1, tzinfo=UTC),
        )

    root_a = build("fixed-root-a", 1)
    root_b = build("fixed-root-b", 2)
    intermediate = build("fixed-intermediate", 3, issuer=root_a)
    leaf, leaf_key = build(
        "fixed-server", 4, issuer=intermediate, uri=SERVER_ID, ca=False
    )
    bundle = X509Bundle(TrustDomain(TRUST_DOMAIN), {root_a[0], root_b[0]})
    svid = X509Svid(SpiffeId(SERVER_ID), [leaf, intermediate[0]], leaf_key)
    return X509Context([svid], X509BundleSet.of([bundle]))


def test_current_fingerprints_the_chain_and_the_sorted_authorities() -> None:
    source = Mock(spec=X509Source)
    source.get_x509_context.return_value = _fixed_context()

    fingerprint = WorkloadContexts(source, SERVER_ID).current().fingerprint

    # SHA-256 of the chain PEMs in order, then the authority PEMs sorted. The
    # first eight digits of a fixed input are enough to notice another recipe.
    assert len(fingerprint) == 32
    assert fingerprint.hex()[:8] == "d0c08fa0"


def _handshake(
    client_ctx: ssl.SSLContext, server_ctx: ssl.SSLContext
) -> tuple[ssl.SSLObject, ssl.SSLObject]:
    client_in, client_out = ssl.MemoryBIO(), ssl.MemoryBIO()
    server_in, server_out = ssl.MemoryBIO(), ssl.MemoryBIO()
    client_ssl = client_ctx.wrap_bio(client_in, client_out, server_side=False)
    server_ssl = server_ctx.wrap_bio(server_in, server_out, server_side=True)
    client_done = False
    server_done = False
    for _ in range(32):
        if not client_done:
            try:
                client_ssl.do_handshake()
                client_done = True
            except ssl.SSLWantReadError:
                pass
        if not server_done:
            try:
                server_ssl.do_handshake()
                server_done = True
            except ssl.SSLWantReadError:
                pass
        to_server = client_out.read()
        if to_server:
            server_in.write(to_server)
        to_client = server_out.read()
        if to_client:
            client_in.write(to_client)
        if client_done and server_done:
            return client_ssl, server_ssl
    raise AssertionError("TLS handshake did not complete within 32 rounds")


@pytest.mark.parametrize(
    "value",
    [
        "spiffe://university.ecosystem/a b",
        "spiffe://university.ecosystem/a\x7fb",
    ],
)
def test_validate_workload_id_rejects_space_and_del_with_exact_message(
    value: str,
) -> None:
    with pytest.raises(WorkloadIdentityError) as exc_info:
        validate_workload_id(value)
    assert str(exc_info.value) == "workload identity contains whitespace or controls"


def test_validate_workload_id_rejects_exclamation_as_invalid_spiffe_id() -> None:
    with pytest.raises(WorkloadIdentityError) as exc_info:
        validate_workload_id("spiffe://university.ecosystem/a!b")
    assert str(exc_info.value) == "workload identity is not a valid SPIFFE ID"


def test_validate_workload_id_requires_path_with_exact_message() -> None:
    with pytest.raises(WorkloadIdentityError) as exc_info:
        validate_workload_id("spiffe://university.ecosystem")
    assert str(exc_info.value) == "workload identity must have a path"


def test_chain_deadline_exact_error_messages() -> None:
    now = datetime.now(UTC)
    with pytest.raises(WorkloadIdentityError) as missing_exc:
        chain_deadline([], now)
    assert str(missing_exc.value) == "verified certificate chain is missing"

    cert, _ = _build_cert(
        common_name="expired-chain-cert",
        uris=(SERVER_ID,),
        not_before=now - timedelta(minutes=10),
        not_after=now - timedelta(minutes=1),
    )
    with pytest.raises(WorkloadIdentityError) as expired_exc:
        chain_deadline([cert], now)
    assert str(expired_exc.value) == "certificate chain is outside its validity"


def test_authorize_verified_leaf_exact_error_messages() -> None:
    now = datetime.now(UTC)
    allowed = frozenset({SERVER_ID})

    expired, _ = _build_cert(
        common_name="expired-leaf",
        uris=(SERVER_ID,),
        not_before=now - timedelta(minutes=10),
        not_after=now,
    )
    with pytest.raises(WorkloadIdentityError) as expired_exc:
        authorize_verified_leaf(expired, allowed, now)
    assert str(expired_exc.value) == "workload certificate is outside its validity"

    no_san, _ = _build_cert(
        common_name="no-san-leaf",
        uris=(SERVER_ID,),
        include_san=False,
    )
    with pytest.raises(WorkloadIdentityError) as missing_ext_exc:
        authorize_verified_leaf(no_san, allowed, now)
    assert str(missing_ext_exc.value) == "workload certificate lacks required extension"

    ca_leaf, _ = _build_cert(common_name="ca-leaf", uris=(SERVER_ID,), ca=True)
    with pytest.raises(WorkloadIdentityError) as ca_exc:
        authorize_verified_leaf(ca_leaf, allowed, now)
    assert str(ca_exc.value) == "invalid workload leaf certificate"

    no_sig_leaf, _ = _build_cert(
        common_name="no-sig-leaf", uris=(SERVER_ID,), digital_signature=False
    )
    with pytest.raises(WorkloadIdentityError) as no_sig_exc:
        authorize_verified_leaf(no_sig_leaf, allowed, now)
    assert str(no_sig_exc.value) == "invalid workload leaf certificate"

    signing_leaf, _ = _build_cert(
        common_name="signing-leaf", uris=(SERVER_ID,), key_cert_sign=True
    )
    with pytest.raises(WorkloadIdentityError) as signing_exc:
        authorize_verified_leaf(signing_leaf, allowed, now)
    assert str(signing_exc.value) == "workload leaf has certificate-signing authority"


def test_init_and_connect_defaults_and_verified_chain_guard(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    server_snapshot, client_snapshot = _build_chained_contexts()
    server_source = Mock(spec=X509Source)
    server_source.get_x509_context.return_value = server_snapshot

    default_provider = WorkloadContexts(server_source, SERVER_ID)
    default_generation = default_provider.current()
    assert default_generation.context.protocol == ssl.PROTOCOL_TLS_SERVER
    assert default_generation.context.num_tickets == 0

    monkeypatch.setattr(spiffe_identity, "X509Source", Mock(return_value=server_source))
    connected_server = WorkloadContexts.connect("unix:///spire/agent.sock", SERVER_ID)
    assert connected_server.current().context.protocol == ssl.PROTOCOL_TLS_SERVER

    client_source = Mock(spec=X509Source)
    client_source.get_x509_context.return_value = client_snapshot
    monkeypatch.setattr(spiffe_identity, "X509Source", Mock(return_value=client_source))
    connected_client = WorkloadContexts.connect(
        "unix:///spire/agent.sock", CLIENT_ID, server=False
    )
    assert connected_client.current().context.protocol == ssl.PROTOCOL_TLS_CLIENT

    monkeypatch.delattr(
        spiffe_identity.ssl.SSLObject, "get_verified_chain", raising=False
    )
    with pytest.raises(WorkloadIdentityError) as guard_exc:
        WorkloadContexts.connect("unix:///spire/agent.sock", SERVER_ID)
    assert (
        str(guard_exc.value)
        == "SPIFFE transport requires public TLS verified-chain access"
    )


def test_current_uses_real_utc_clock_strict_flags_and_completes_alpn_handshake() -> (
    None
):
    server_snapshot, client_snapshot = _build_chained_contexts()
    server_source = Mock(spec=X509Source)
    server_source.get_x509_context.return_value = server_snapshot
    client_source = Mock(spec=X509Source)
    client_source.get_x509_context.return_value = client_snapshot

    server_gen = WorkloadContexts(server_source, SERVER_ID).current()
    client_gen = WorkloadContexts(client_source, CLIENT_ID, server=False).current()

    assert server_gen.context.cert_store_stats()["x509_ca"] == 2
    assert client_gen.context.cert_store_stats()["x509_ca"] == 2

    baseline_server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    assert server_gen.context.verify_flags == (
        baseline_server.verify_flags | ssl.VERIFY_X509_STRICT
    )
    assert server_gen.context.options == (
        baseline_server.options | ssl.OP_NO_TICKET | ssl.OP_NO_RENEGOTIATION
    )
    assert server_gen.context.num_tickets == 0

    client_ssl, server_ssl = _handshake(client_gen.context, server_gen.context)
    assert client_ssl.selected_alpn_protocol() == "http/1.1"
    assert server_ssl.selected_alpn_protocol() == "http/1.1"
    assert len(client_ssl.get_verified_chain()) == 3
    assert len(server_ssl.get_verified_chain()) == 3


def test_current_exact_error_messages() -> None:
    server_snapshot, _ = _build_chained_contexts()
    source = Mock(spec=X509Source)
    provider = WorkloadContexts(source, SERVER_ID)

    source.get_x509_context.return_value = X509Context(
        server_snapshot.x509_svids, X509BundleSet.of([])
    )
    with pytest.raises(WorkloadIdentityError) as missing_bundle_exc:
        provider.current()
    assert str(missing_bundle_exc.value) == "local workload trust bundle is missing"

    now = datetime.now(UTC)
    expired_ca, _ = _build_cert(
        common_name="expired-ca",
        uris=("spiffe://university.ecosystem/expired-ca",),
        ca=True,
        key_cert_sign=True,
        not_before=now - timedelta(minutes=10),
        not_after=now - timedelta(seconds=1),
    )
    source.get_x509_context.return_value = X509Context(
        server_snapshot.x509_svids,
        X509BundleSet.of([X509Bundle(TrustDomain(TRUST_DOMAIN), {expired_ca})]),
    )
    with pytest.raises(WorkloadIdentityError) as expired_ca_exc:
        provider.current()
    assert str(expired_ca_exc.value) == "local workload trust authority has expired"

    mismatched_svid = X509Svid(
        SpiffeId(SERVER_ID),
        server_snapshot.default_svid.cert_chain,
        ec.generate_private_key(ec.SECP256R1()),
    )
    source.get_x509_context.return_value = X509Context(
        [mismatched_svid], server_snapshot.x509_bundle_set
    )
    with pytest.raises(WorkloadIdentityError) as mismatch_exc:
        provider.current()
    assert str(mismatch_exc.value) == "workload private key does not match leaf"


def test_close_clears_cached_generation_so_subsequent_current_rebuilds() -> None:
    server_snapshot, _ = _build_chained_contexts()
    source = Mock(spec=X509Source)
    source.get_x509_context.return_value = server_snapshot

    provider = WorkloadContexts(source, SERVER_ID)
    first = provider.current()
    provider.close()
    second = provider.current()

    source.close.assert_called_once()
    assert second is not first
    assert second.context is not first.context
    assert second.fingerprint == first.fingerprint
