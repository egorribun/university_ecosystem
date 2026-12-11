use base64ct::{Base64, Encoding};
use hmac::{Hmac, KeyInit, Mac};
use pbkdf2::pbkdf2_hmac;
use scrypt::{scrypt, Params as ScryptParams};
use sha2::Sha256;
use wasm_bindgen::prelude::*;
use zeroize::Zeroizing;

type HmacSha256 = Hmac<Sha256>;

#[cfg(target_arch = "wasm32")]
type ErrorType = JsValue;

#[cfg(not(target_arch = "wasm32"))]
type ErrorType = String;

#[cfg(target_arch = "wasm32")]
fn make_err(msg: &str) -> JsValue {
    JsValue::from_str(msg)
}

#[cfg(not(target_arch = "wasm32"))]
fn make_err(msg: &str) -> String {
    msg.to_string()
}

// AUD-414: match pbkdf2 0.13's minimum supported compatibility cost.
// This is not a password-storage recommendation (SHA-256 recommends 600000).
// RFC one-round vectors exercise the upstream primitive only in test code.
const MIN_PBKDF2_ITERATIONS: u32 = 1_000;
const MAX_PBKDF2_ITERATIONS: u32 = 1_000_000;
const MIN_PBKDF2_KEY_SIZE: usize = 1;
const MAX_PBKDF2_KEY_SIZE: usize = 1_024;
const MIN_SCRYPT_OUTPUT_LEN: usize = 10;
const MAX_SCRYPT_OUTPUT_LEN: usize = 64;
// AUD-414: the smallest cost used by RFC 7914's test vectors. Costs below it
// (N=1 in particular) make the memory-hard primitive trivially cheap. Production
// callers use N=16384, so this floor only rejects degenerate parameters.
const MIN_SCRYPT_N: u32 = 16;
// RUST-004: explicit upper bounds prevent attacker-controlled scrypt parameters
// from triggering OOM/CPU DoS inside the browser WASM linear memory while still
// admitting all RFC 7914 KATs and OWASP RECOMMENDED (N=131072, r=8, p=1 = 128 MiB).
const MAX_SCRYPT_N: u32 = 131_072; // 1 << 17
const MAX_SCRYPT_R: u32 = 16;
const MAX_SCRYPT_P: u32 = 16;
const MAX_SCRYPT_MEMORY_BYTES: u64 = 128 * 1024 * 1024; // 128 MiB

fn validate_scrypt_output_len(dk_len: usize) -> Result<(), ErrorType> {
    if !(MIN_SCRYPT_OUTPUT_LEN..=MAX_SCRYPT_OUTPUT_LEN).contains(&dk_len) {
        return Err(make_err("Invalid scrypt params: InvalidParams"));
    }
    Ok(())
}

fn validate_scrypt_log_n(log_n: u32, r: u32) -> Result<(), ErrorType> {
    // scrypt 0.11 enforced log_n < r * 16. scrypt 0.12 removed this
    // historical bound, so retain it here for compatibility and to reject
    // excessive costs before constructing parameters or invoking the KDF.
    if u64::from(log_n) >= u64::from(r) * 16 {
        return Err(make_err("Invalid scrypt params: InvalidParams"));
    }
    Ok(())
}

fn validate_scrypt_memory(n: u64, r: u64) -> Result<(), ErrorType> {
    // RFC 7914 ROMix table requires 128 * r * N bytes (exactly 128 MiB for
    // OWASP RECOMMENDED N=131072, r=8, p=1). With r <= 16 and p <= 16, the
    // auxiliary PBKDF2 and scratch buffers add at most 34 KiB.
    match 128_u64
        .checked_mul(r)
        .and_then(|block_bytes| block_bytes.checked_mul(n))
    {
        Some(bytes) if bytes <= MAX_SCRYPT_MEMORY_BYTES => Ok(()),
        _ => Err(make_err(
            "Invalid scrypt params: memory cost exceeds 128 MiB",
        )),
    }
}

type ScryptParamsFn = fn(log_n: u8, r: u32, p: u32) -> Result<ScryptParams, ErrorType>;

fn build_scrypt_params(log_n: u8, r: u32, p: u32) -> Result<ScryptParams, ErrorType> {
    ScryptParams::new(log_n, r, p).map_err(|e| make_err(&format!("Invalid scrypt params: {:?}", e)))
}

fn validate_scrypt_params(
    n: u32,
    r: u32,
    p: u32,
    dk_len: usize,
    build_params: ScryptParamsFn,
) -> Result<ScryptParams, ErrorType> {
    let log_n = n
        .checked_ilog2()
        .filter(|_| n.is_power_of_two())
        .ok_or_else(|| make_err("Invalid scrypt params: N must be a non-zero power of two"))?;
    if n < MIN_SCRYPT_N {
        return Err(make_err("Invalid scrypt params: N must be at least 16"));
    }
    if n > MAX_SCRYPT_N {
        return Err(make_err("Invalid scrypt params: N must not exceed 131,072"));
    }
    if !(1..=MAX_SCRYPT_R).contains(&r) {
        return Err(make_err(
            "Invalid scrypt params: r must be between 1 and 16",
        ));
    }
    if !(1..=MAX_SCRYPT_P).contains(&p) {
        return Err(make_err(
            "Invalid scrypt params: p must be between 1 and 16",
        ));
    }
    // Keep the old scrypt::Params::new(..., dk_len) validation order and
    // reject attacker-controlled lengths before any output allocation.
    validate_scrypt_output_len(dk_len)?;
    validate_scrypt_log_n(log_n, r)?;
    validate_scrypt_memory(u64::from(n), u64::from(r))?;
    build_params(log_n as u8, r, p)
}

#[wasm_bindgen]
pub fn pbkdf2_derive(
    password: String,
    salt: String,
    iterations: u32,
    key_size: usize,
) -> Result<String, ErrorType> {
    // Take ownership of wasm-bindgen's linear-memory allocations and wrap them
    // in Zeroizing immediately so secret material is wiped on every exit path.
    let password_bytes = Zeroizing::new(password.into_bytes());
    let salt_bytes = Zeroizing::new(salt.into_bytes());
    if !(MIN_PBKDF2_ITERATIONS..=MAX_PBKDF2_ITERATIONS).contains(&iterations) {
        return Err(make_err(
            "PBKDF2 iterations must be between 1,000 and 1,000,000",
        ));
    }
    if !(MIN_PBKDF2_KEY_SIZE..=MAX_PBKDF2_KEY_SIZE).contains(&key_size) {
        return Err(make_err(
            "PBKDF2 key size must be between 1 and 1,024 bytes",
        ));
    }

    let mut result = Zeroizing::new(vec![0_u8; key_size]);
    pbkdf2_hmac::<Sha256>(
        password_bytes.as_slice(),
        salt_bytes.as_slice(),
        iterations,
        result.as_mut_slice(),
    );

    Ok(hex::encode(result.as_slice()))
}

#[wasm_bindgen]
pub fn hmac_sha256_sign(key: String, message: String) -> String {
    let result = hmac_sha256_digest(key, message);
    hex::encode(result.as_slice())
}

/// Sign UTF-8 input and return standard RFC 4648 base64 with padding.
#[wasm_bindgen]
pub fn hmac_sha256_sign_base64(key: String, message: String) -> String {
    let result = hmac_sha256_digest(key, message);
    Base64::encode_string(result.as_slice())
}

fn hmac_sha256_digest(key: String, message: String) -> Zeroizing<Vec<u8>> {
    let key_bytes = Zeroizing::new(key.into_bytes());
    let message_bytes = Zeroizing::new(message.into_bytes());
    let mut mac = HmacSha256::new_from_slice(key_bytes.as_slice())
        .expect("HMAC-SHA256 accepts arbitrary-length keys");
    mac.update(message_bytes.as_slice());
    // CtOutput<HmacSha256> implements ZeroizeOnDrop (via hmac/zeroize ->
    // digest/zeroize) and wipes its stack buffer with volatile zeroize on
    // drop, avoiding LLVM dead-store elimination without an unzeroized copy.
    let digest = mac.finalize();
    Zeroizing::new(digest.as_bytes().to_vec())
}

fn fill_scrypt_output(
    password: &[u8],
    salt: &[u8],
    params: &ScryptParams,
    output: &mut [u8],
) -> Result<(), ErrorType> {
    scrypt(password, salt, params, output).map_err(|e| make_err(&format!("Scrypt failed: {:?}", e)))
}

type ScryptOutputFn = fn(
    password: &[u8],
    salt: &[u8],
    params: &ScryptParams,
    output: &mut [u8],
) -> Result<(), ErrorType>;

// Keep the output-buffer operation injectable at this private boundary. The
// public API always supplies `fill_scrypt_output`; the narrow function-pointer
// seam lets native tests exercise the error propagation branch that the
// scrypt crate cannot produce when its output length is validated by Params.
fn derive_scrypt_output(
    password: &[u8],
    salt: &[u8],
    params: &ScryptParams,
    dk_len: usize,
    fill: ScryptOutputFn,
) -> Result<Vec<u8>, ErrorType> {
    // scrypt 0.11 validated this PHC-compatible output range in Params::new
    // before callers allocated the derived-key buffer. The 0.12 low-level
    // Params constructor no longer carries an output length, so preserve that
    // boundary here before allocating memory or invoking the KDF.
    validate_scrypt_output_len(dk_len)?;
    let mut result = Zeroizing::new(vec![0_u8; dk_len]);
    match fill(password, salt, params, result.as_mut_slice()) {
        Ok(()) => {}
        Err(error) => return Err(error),
    }
    Ok(result.to_vec())
}

#[wasm_bindgen]
pub fn scrypt_derive(
    password: Vec<u8>,
    salt: Vec<u8>,
    n: u32,
    r: u32,
    p: u32,
    dk_len: usize,
) -> Result<Vec<u8>, ErrorType> {
    // Wrap wasm-bindgen's owned allocations in Zeroizing before validation so
    // rejected inputs are still cleared from WASM linear memory on return.
    let password_bytes = Zeroizing::new(password);
    let salt_bytes = Zeroizing::new(salt);
    let params = validate_scrypt_params(n, r, p, dk_len, build_scrypt_params)?;
    derive_scrypt_output(
        password_bytes.as_slice(),
        salt_bytes.as_slice(),
        &params,
        dk_len,
        fill_scrypt_output,
    )
}

// Keep private-helper coverage in a dedicated test-only module. Its fixtures
// are generated at runtime, so the production crypto implementation contains
// no hard-coded key, password, salt, or digest material.
#[cfg(test)]
mod tests;
