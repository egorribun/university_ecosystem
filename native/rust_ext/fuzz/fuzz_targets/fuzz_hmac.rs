#![no_main]

use arbitrary::Arbitrary;
use libfuzzer_sys::fuzz_target;

#[derive(Arbitrary, Debug)]
struct FuzzInput {
    keys: Vec<String>,
    log_data: String,
    signature: String,
    initial_prev_hash: String,
    chain: Vec<(String, String, String, String, String)>,
}

// Drives the production audit-signature and event-chain verifiers: neither may
// panic and malformed hex or empty key material must surface as a verdict or error.
fuzz_target!(|input: FuzzInput| {
    let _ = rust_ext::verify_audit_signature(input.keys.clone(), input.log_data, input.signature);
    let bounded_chain: Vec<_> = input.chain.into_iter().take(16).collect();
    let _ = rust_ext::verify_event_chain(input.keys, input.initial_prev_hash, bounded_chain);
});
