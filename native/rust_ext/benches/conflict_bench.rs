use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion};
use rust_ext::{detect_conflicts, ScheduleItem};
use std::hint::black_box;

fn make_items(n: usize) -> Vec<ScheduleItem> {
    assert!(
        n <= 576,
        "fixture exceeds two non-overlapping recurring days"
    );
    (0..n)
        .map(|i| ScheduleItem {
            id: Some(i as i32),
            // Keep the intended non-overlapping workload within a recurring
            // week; advancing reference dates no longer makes collisions vanish.
            weekday: if i % 2 == 0 { "monday" } else { "tuesday" }.to_string(),
            start_time: (i / 2) as i64 * 300,
            end_time: (i / 2) as i64 * 300 + 150,
            parity: "both".to_string(),
        })
        .collect()
}

/// One new lesson against `size` existing ones, the check that creating or
/// changing a lesson runs. The target meets none of them, so the whole list is
/// read every time.
fn bench_detect_conflicts(c: &mut Criterion) {
    // The pull request gate runs the base and the candidate benchmark and
    // compares them by id, so the ids stay as they were recorded.
    let mut group = c.benchmark_group("batch_detect_conflicts");
    for size in [10, 50, 100, 500].iter() {
        group.bench_with_input(BenchmarkId::from_parameter(size), size, |b, &size| {
            let items = make_items(size);
            let target = ScheduleItem {
                id: None,
                weekday: "wednesday".to_string(),
                start_time: 0,
                end_time: 150,
                parity: "both".to_string(),
            };
            assert!(matches!(detect_conflicts(target.clone(), items.clone()), Ok(conflicts) if conflicts.is_empty()));
            b.iter(|| {
                let _ = detect_conflicts(black_box(target.clone()), black_box(items.clone()));
            });
        });
    }
    group.finish();
}

criterion_group!(benches, bench_detect_conflicts);
criterion_main!(benches);
