#![no_main]
use libfuzzer_sys::fuzz_target;

// Fuzz arbitrary byte sequences through weekday and partition-expiry parsers.
// We test that neither parser panics on any input.
fuzz_target!(|data: &[u8]| {
    if let Ok(s) = std::str::from_utf8(data) {
        // parse_weekday and is_partition_expired must not panic on any valid UTF-8
        let _ = rust_ext::parse_weekday(s);
        let _ = rust_ext::is_partition_expired(s.to_owned(), "events".to_owned(), 30);
        if let Some((partition, table)) = s.split_once('\0') {
            let _ = rust_ext::is_partition_expired(partition.to_owned(), table.to_owned(), 0);
        }
    }
});
