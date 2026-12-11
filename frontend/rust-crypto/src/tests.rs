use super::{
    build_scrypt_params, derive_scrypt_output, fill_scrypt_output, hmac_sha256_sign,
    hmac_sha256_sign_base64, make_err, pbkdf2_derive, scrypt_derive, validate_scrypt_memory,
    validate_scrypt_params, ErrorType, HmacSha256, ScryptParams, MAX_SCRYPT_N, MAX_SCRYPT_P,
    MAX_SCRYPT_R,
};
use hmac::digest::CtOutput;
use sha2::Sha256;
use zeroize::ZeroizeOnDrop;

// Generate private-helper fixtures from the OS CSPRNG rather than embedding
// crypto-looking string or byte literals in the production source tree. The
// RFC known-answer vectors remain in tests/native.rs, while these generated
// fixtures exercise private error paths that integration tests cannot access.
fn fixture_bytes(length: usize) -> Vec<u8> {
    let mut bytes = vec![0; length];
    getrandom::fill(&mut bytes).expect("test CSPRNG must be available");
    bytes
}

fn fixture_text(length: usize) -> String {
    hex::encode(fixture_bytes(length))
}

fn assert_zeroize_on_drop<T: ZeroizeOnDrop>() {}

#[test]
fn hash_and_mac_outputs_enable_zeroize_on_drop() {
    assert_zeroize_on_drop::<Sha256>();
    assert_zeroize_on_drop::<CtOutput<HmacSha256>>();
}

#[test]
fn hmac_sha256_sign_is_deterministic_and_hex_encoded() {
    let key = fixture_text(3);
    let message = fixture_text(7);
    let first = hmac_sha256_sign(key.clone(), message.clone());
    let second = hmac_sha256_sign(key, message);

    assert_eq!(first, second);
    assert_eq!(first.len(), 64);
    assert!(first.chars().all(|character| character.is_ascii_hexdigit()));
}

#[test]
fn hmac_sha256_base64_encodes_the_same_guarded_digest() {
    use base64ct::{Base64, Encoding};

    let key = fixture_text(3);
    let message = fixture_text(7);
    let encoded = hmac_sha256_sign_base64(key.clone(), message.clone());
    assert_eq!(encoded.len(), 44);
    assert_eq!(
        hex::encode(Base64::decode_vec(&encoded).unwrap()),
        hmac_sha256_sign(key, message)
    );
}

#[test]
fn pbkdf2_rejects_zero_and_oversized_parameters() {
    let password = fixture_text(8);
    let salt = fixture_text(4);
    assert!(pbkdf2_derive(password.clone(), salt.clone(), 0, 32).is_err());
    assert!(pbkdf2_derive(password.clone(), salt.clone(), 1_000_001, 32).is_err());
    assert!(pbkdf2_derive(password.clone(), salt.clone(), 1_000, 0).is_err());
    assert!(pbkdf2_derive(password, salt, 1_000, 1_025).is_err());
}

#[test]
fn pbkdf2_rejects_costs_below_the_compatibility_floor() {
    let password = fixture_text(8);
    let salt = fixture_text(4);
    for iterations in [1, 2, 999] {
        assert!(pbkdf2_derive(password.clone(), salt.clone(), iterations, 32).is_err());
    }
}

#[test]
fn pbkdf2_accepts_the_compatibility_floor() {
    let password = fixture_text(8);
    let salt = fixture_text(4);
    let mut expected = [0_u8; 32];
    pbkdf2::pbkdf2_hmac::<sha2::Sha256>(password.as_bytes(), salt.as_bytes(), 1_000, &mut expected);
    assert_eq!(
        pbkdf2_derive(password, salt, 1_000, 32).expect("valid minimum cost"),
        hex::encode(expected)
    );
}

#[test]
fn scrypt_rejects_zero_cost_without_panicking() {
    let password = fixture_bytes(8);
    let salt = fixture_bytes(4);
    assert!(scrypt_derive(password, salt, 0, 8, 1, 64).is_err());
}

#[test]
fn scrypt_rejects_non_power_of_two_cost() {
    let password = fixture_bytes(8);
    let salt = fixture_bytes(4);
    assert!(scrypt_derive(password, salt, 3, 8, 1, 64).is_err());
}

#[test]
fn scrypt_rejects_degenerate_costs_below_minimum() {
    // AUD-414: N=1 made scrypt a single-block computation; the floor is 16.
    let password = fixture_bytes(8);
    let salt = fixture_bytes(4);
    for cost in [1, 2, 4, 8] {
        assert!(
            scrypt_derive(password.clone(), salt.clone(), cost, 1, 1, 16).is_err(),
            "scrypt cost N={cost} must be rejected"
        );
    }
}

#[test]
fn scrypt_enforces_dos_upper_bounds_and_memory_cap() {
    let password = fixture_bytes(8);
    let salt = fixture_bytes(4);

    // N above MAX_SCRYPT_N (1 << 17)
    assert!(scrypt_derive(password.clone(), salt.clone(), MAX_SCRYPT_N << 1, 2, 1, 16).is_err());
    // r below 1 and above MAX_SCRYPT_R
    assert!(scrypt_derive(password.clone(), salt.clone(), 16, 0, 1, 16).is_err());
    assert!(scrypt_derive(password.clone(), salt.clone(), 16, MAX_SCRYPT_R + 1, 1, 16).is_err());
    // p below 1 and above MAX_SCRYPT_P
    assert!(scrypt_derive(password.clone(), salt.clone(), 16, 1, 0, 16).is_err());
    assert!(scrypt_derive(password.clone(), salt.clone(), 16, 1, MAX_SCRYPT_P + 1, 16).is_err());
    // Memory cap exceeded: 128 * 16 * 131_072 = 256 MiB > 128 MiB, and 128 * 9 * 131_072 = 144 MiB
    assert!(scrypt_derive(password.clone(), salt.clone(), MAX_SCRYPT_N, 16, 1, 16).is_err());
    assert!(scrypt_derive(password, salt, MAX_SCRYPT_N, 9, 1, 16).is_err());

    // Exact boundary passes: OWASP RECOMMENDED (N=131072, r=8, p=1 = 128 MiB)
    // and N=65536, r=16, p=16 (= 128 MiB ROMix + 32 KiB B).
    let recommended = validate_scrypt_params(MAX_SCRYPT_N, 8, 1, 32, build_scrypt_params)
        .expect("OWASP RECOMMENDED params must pass cap");
    assert_eq!(recommended, ScryptParams::RECOMMENDED);
    assert!(validate_scrypt_params(
        MAX_SCRYPT_N >> 1,
        MAX_SCRYPT_R,
        MAX_SCRYPT_P,
        32,
        build_scrypt_params
    )
    .is_ok());

    // Checked multiplication overflow branches in validate_scrypt_memory.
    assert!(validate_scrypt_memory(1, u64::MAX).is_err());
    assert!(validate_scrypt_memory(u64::MAX, 1).is_err());
    assert!(validate_scrypt_memory(u64::from(MAX_SCRYPT_N), 8).is_ok());
    assert!(validate_scrypt_memory(u64::from(MAX_SCRYPT_N), 9).is_err());

    // Direct ScryptParams::new error mapping coverage.
    assert!(build_scrypt_params(4, 0, 1).is_err());
    assert!(build_scrypt_params(4, 1, 0).is_err());
}

#[test]
fn scrypt_accepts_minimum_cost_at_the_floor() {
    let password = fixture_bytes(8);
    let salt = fixture_bytes(4);
    assert!(scrypt_derive(password, salt, 16, 1, 1, 16).is_ok());
}

#[test]
fn scrypt_derives_valid_output_in_unit_coverage() {
    let password = fixture_bytes(8);
    let salt = fixture_bytes(4);
    let first = scrypt_derive(password.clone(), salt.clone(), 16, 1, 1, 16)
        .expect("valid scrypt parameters must derive output");
    let second = scrypt_derive(password, salt, 16, 1, 1, 16)
        .expect("valid scrypt parameters must derive output");

    assert_eq!(first, second);
    assert_eq!(first.len(), 16);
    assert!(first.iter().any(|byte| *byte != 0));
}

#[test]
fn scrypt_maps_output_length_error() {
    let params = ScryptParams::RECOMMENDED;
    let password = fixture_bytes(8);
    let salt = fixture_bytes(4);
    let mut empty_output = [];
    assert!(fill_scrypt_output(&password, &salt, &params, &mut empty_output).is_err());
}

fn fail_scrypt_output(
    _password: &[u8],
    _salt: &[u8],
    _params: &ScryptParams,
    _output: &mut [u8],
) -> Result<(), ErrorType> {
    Err(make_err("injected scrypt failure"))
}

#[test]
fn scrypt_propagates_output_error() {
    let params = ScryptParams::new(4, 1, 1).expect("test params must be valid");
    let password = fixture_bytes(8);
    let salt = fixture_bytes(4);

    assert!(derive_scrypt_output(&password, &salt, &params, 9, fill_scrypt_output).is_err());
    let result = derive_scrypt_output(&password, &salt, &params, 16, fail_scrypt_output);

    assert!(result.is_err());
}
