#![no_main]
use arbitrary::Arbitrary;
use libfuzzer_sys::fuzz_target;

#[derive(Arbitrary, Debug)]
struct FuzzItem {
    id: Option<i32>,
    weekday: String,
    start_time: i64,
    end_time: i64,
    parity: String,
}

impl From<FuzzItem> for rust_ext::ScheduleItem {
    fn from(value: FuzzItem) -> Self {
        Self {
            id: value.id,
            weekday: value.weekday,
            start_time: value.start_time,
            end_time: value.end_time,
            parity: value.parity,
        }
    }
}

#[derive(Arbitrary, Debug)]
struct FuzzInput {
    first: FuzzItem,
    second: FuzzItem,
    extra: Vec<FuzzItem>,
}

fuzz_target!(|input: FuzzInput| {
    let first: rust_ext::ScheduleItem = input.first.into();
    let second: rust_ext::ScheduleItem = input.second.into();
    // Conflict detection must be symmetric and never panic on arbitrary items.
    let forward = !rust_ext::detect_conflicts(first.clone(), vec![second.clone()])
        .expect("single-item detect_conflicts must not error")
        .is_empty();
    let reverse = !rust_ext::detect_conflicts(second.clone(), vec![first.clone()])
        .expect("single-item detect_conflicts must not error")
        .is_empty();
    assert_eq!(forward, reverse);

    let mut existing = Vec::with_capacity(1 + input.extra.len().min(64));
    existing.push(second);
    existing.extend(input.extra.into_iter().take(64).map(Into::into));
    let _ = rust_ext::detect_conflicts(first, existing);
});
