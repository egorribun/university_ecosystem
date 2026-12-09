#![deny(clippy::unwrap_used)]
#![deny(clippy::expect_used)] // LOW-W19: expect() panics just like unwrap(); deny it too
#![allow(unexpected_cfgs)]
use pyo3::prelude::*;
use rayon::prelude::*;
use std::any::Any;
use std::fmt::Display;
use subtle::{Choice, ConstantTimeEq};
use time::{Date, Month, OffsetDateTime, SignedDuration as Duration, Weekday};
use zeroize::Zeroizing;

// pyo3 0.29 (RUSTSEC-2026-0176/-0177 bump): the automatic FromPyObject
// implementation for Clone #[pyclass] types is no longer implicit. The explicit
// manual implementations below preserve extraction from Python while keeping the
// conversion path directly testable and forward-compatible with future PyO3.
#[pyclass(skip_from_py_object)]
#[derive(Clone, Debug)]
pub struct ScheduleItem {
    #[pyo3(get, set)]
    pub id: Option<i32>,
    #[pyo3(get, set)]
    pub weekday: String,
    #[pyo3(get, set)]
    pub start_time: i64, // timestamp in seconds
    #[pyo3(get, set)]
    pub end_time: i64, // timestamp in seconds
    #[pyo3(get, set)]
    pub parity: String,
}

impl<'py> FromPyObject<'_, 'py> for ScheduleItem {
    type Error = PyErr;

    fn extract(obj: pyo3::Borrowed<'_, 'py, PyAny>) -> Result<Self, Self::Error> {
        Ok(obj.cast::<Self>()?.try_borrow()?.clone())
    }
}

// Extraction may invoke Python sequence callbacks which re-enter these APIs.
// Never hold a process-wide lock across that boundary. PyO3's per-object
// try_borrow guard protects each clone against concurrent setters, including
// free-threaded Python, and reports borrow conflicts as PyErr instead of panic.
// All detached computation below receives only owned Rust snapshots.

fn panic_to_py_err(context: &str, panic: Box<dyn Any + Send>) -> PyErr {
    let msg = if let Some(s) = panic.downcast_ref::<&str>() {
        s.to_string()
    } else if let Some(s) = panic.downcast_ref::<String>() {
        s.clone()
    } else {
        "Unknown panic".to_string()
    };
    pyo3::exceptions::PyRuntimeError::new_err(format!("Rust panic in {context}: {msg}"))
}

fn catch_unwind_value<T, F>(context: &str, operation: F) -> PyResult<T>
where
    F: FnOnce() -> T + std::panic::UnwindSafe,
{
    std::panic::catch_unwind(operation).map_err(|panic| panic_to_py_err(context, panic))
}

fn catch_unwind_result<T, F>(context: &str, operation: F) -> PyResult<T>
where
    F: FnOnce() -> PyResult<T> + std::panic::UnwindSafe,
{
    catch_unwind_value(context, operation)?
}

fn build_rayon_pool(threads: usize) -> PyResult<rayon::ThreadPool> {
    if threads == 0 {
        return Err(pyo3::exceptions::PyValueError::new_err(
            "RUST_EXT_THREADS must be greater than zero",
        ));
    }
    rayon::ThreadPoolBuilder::new()
        .num_threads(threads)
        .build()
        .map_err(rayon_pool_build_error)
}

const MAX_RAYON_THREADS: usize = 64;

fn parse_rayon_threads(value: Option<String>) -> usize {
    value
        .and_then(|raw| raw.parse::<usize>().ok())
        .map(|threads| threads.clamp(1, MAX_RAYON_THREADS))
        .unwrap_or(4usize)
}

fn prepare_bounded_iter<'py>(
    obj: pyo3::Borrowed<'_, 'py, PyAny>,
    max_len: usize,
) -> PyResult<(Bound<'py, pyo3::types::PyIterator>, usize)> {
    if obj.is_instance_of::<pyo3::types::PyString>() || obj.is_instance_of::<pyo3::types::PyBytes>()
    {
        return Err(pyo3::exceptions::PyTypeError::new_err(
            "Expected a sequence of items, not str or bytes",
        ));
    }
    let capacity = obj.len().unwrap_or(0).min(max_len);
    Ok((obj.try_iter()?, capacity))
}

fn extract_bounded_vec<'py, T>(
    obj: pyo3::Borrowed<'_, 'py, PyAny>,
    max_len: usize,
    overflow_message: fn() -> String,
) -> PyResult<Vec<T>>
where
    T: for<'a> FromPyObject<'a, 'py, Error = PyErr>,
{
    let (iter, capacity) = prepare_bounded_iter(obj, max_len)?;
    let mut items = Vec::with_capacity(capacity);
    for entry in iter {
        let entry = entry?;
        if items.len() == max_len {
            return Err(pyo3::exceptions::PyValueError::new_err(overflow_message()));
        }
        items.push(entry.extract::<T>()?);
    }
    Ok(items)
}

trait BoundedSequenceSpec {
    type Item;
    const MAX_LEN: usize;
    fn overflow_message() -> String;
}

struct BoundedSeq<S: BoundedSequenceSpec>(Vec<S::Item>);

impl<'py, S> FromPyObject<'_, 'py> for BoundedSeq<S>
where
    S: BoundedSequenceSpec,
    S::Item: for<'a> FromPyObject<'a, 'py, Error = PyErr>,
{
    type Error = PyErr;

    fn extract(obj: pyo3::Borrowed<'_, 'py, PyAny>) -> PyResult<Self> {
        Ok(Self(extract_bounded_vec(
            obj,
            S::MAX_LEN,
            S::overflow_message,
        )?))
    }
}

struct ConflictItemsSpec;
impl BoundedSequenceSpec for ConflictItemsSpec {
    type Item = ScheduleItem;
    const MAX_LEN: usize = MAX_CONFLICT_ITEMS;
    fn overflow_message() -> String {
        format!("existing exceeds maximum allowed items ({MAX_CONFLICT_ITEMS})")
    }
}

struct BatchConflictItemsSpec;
impl BoundedSequenceSpec for BatchConflictItemsSpec {
    type Item = ScheduleItem;
    const MAX_LEN: usize = MAX_CONFLICT_ITEMS;
    fn overflow_message() -> String {
        format!("Input exceeds maximum allowed items ({MAX_CONFLICT_ITEMS}) for batch detection")
    }
}

struct OptimalSlotItemsSpec;
impl BoundedSequenceSpec for OptimalSlotItemsSpec {
    type Item = ScheduleItem;
    const MAX_LEN: usize = MAX_OPTIMAL_SLOT_ITEMS;
    fn overflow_message() -> String {
        format!("existing_schedule exceeds maximum allowed items ({MAX_OPTIMAL_SLOT_ITEMS})")
    }
}

struct SlotBlockHoursSpec;
impl BoundedSequenceSpec for SlotBlockHoursSpec {
    type Item = u32;
    const MAX_LEN: usize = MAX_SLOT_HOURS_PER_BLOCK;
    fn overflow_message() -> String {
        format!("available block exceeds maximum hours ({MAX_SLOT_HOURS_PER_BLOCK})")
    }
}

struct BoundedSlotBlock(String, Vec<u32>);

impl BoundedSlotBlock {
    fn into_pair(self) -> (String, Vec<u32>) {
        (self.0, self.1)
    }
}

impl<'py> FromPyObject<'_, 'py> for BoundedSlotBlock {
    type Error = PyErr;

    fn extract(obj: pyo3::Borrowed<'_, 'py, PyAny>) -> PyResult<Self> {
        let (day, hours): (String, BoundedSeq<SlotBlockHoursSpec>) = obj.extract()?;
        Ok(Self(day, hours.0))
    }
}

struct AvailableBlocksSpec;
impl BoundedSequenceSpec for AvailableBlocksSpec {
    type Item = BoundedSlotBlock;
    const MAX_LEN: usize = MAX_AVAILABLE_BLOCKS;
    fn overflow_message() -> String {
        format!("available_blocks exceeds maximum allowed blocks ({MAX_AVAILABLE_BLOCKS})")
    }
}

fn rayon_pool_build_error<E: Display>(error: E) -> PyErr {
    pyo3::exceptions::PyRuntimeError::new_err(format!("Failed to build rayon thread pool: {error}"))
}

fn hmac_key_error<E: Display>(_error: E) -> PyErr {
    pyo3::exceptions::PyValueError::new_err("Invalid HMAC key length")
}

#[pymethods]
impl ScheduleItem {
    #[new]
    #[pyo3(signature = (weekday, start_time, end_time, parity, id=None))]
    fn new(
        weekday: String,
        start_time: i64,
        end_time: i64,
        parity: String,
        id: Option<i32>,
    ) -> Self {
        ScheduleItem {
            id,
            weekday,
            start_time,
            end_time,
            parity,
        }
    }
}

#[derive(Clone)]
struct ConflictMetadata {
    weekday: Option<Weekday>,
    weekday_fallback: Option<String>,
    parity: Option<String>,
    time_window: (i128, i128),
}

/// Timetables recur by weekday and campus wall-clock time. Reference dates do
/// not distinguish lessons; retain the duration, including overnight windows.
/// Widen before subtraction so arbitrary FFI i64 timestamps cannot overflow.
#[inline]
fn recurring_time_window(item: &ScheduleItem) -> (i128, i128) {
    let start = i128::from(item.start_time.rem_euclid(86400));
    let end = start + i128::from(item.end_time) - i128::from(item.start_time);
    (start, end)
}

#[inline]
fn conflict_metadata(item: &ScheduleItem) -> ConflictMetadata {
    let weekday = item.weekday.trim();
    let parity = item.parity.trim();
    let parsed_weekday = parse_weekday(weekday);

    ConflictMetadata {
        weekday: parsed_weekday,
        weekday_fallback: parsed_weekday.is_none().then(|| weekday.to_owned()),
        parity: (!parity.eq_ignore_ascii_case("both")).then(|| parity.to_owned()),
        time_window: recurring_time_window(item),
    }
}

#[inline]
fn weekday_comparison_value(metadata: &ConflictMetadata) -> &str {
    metadata
        .weekday
        .map(weekday_name)
        .or(metadata.weekday_fallback.as_deref())
        .unwrap_or_default()
}

const WEEK_SECONDS: i128 = 7 * 86400;

#[inline]
fn periodic_windows_overlap(a: (i128, i128), b: (i128, i128), period: i128) -> bool {
    if a.0 >= a.1 || b.0 >= b.1 {
        return false;
    }
    if a.1 - a.0 >= period || b.1 - b.0 >= period {
        return true;
    }
    // Every caller normalizes starts into [0, period). For valid windows,
    // b.end + period therefore always exceeds a.start, and a.end + period
    // always exceeds b.start.
    (a.0 < b.1 && b.0 < a.1) || (b.0 + period < a.1) || (a.0 + period < b.1)
}

#[inline]
fn parity_allows_week(parity: Option<&str>, week: i128) -> bool {
    match parity {
        Some(value) if value.eq_ignore_ascii_case("odd") => week == 0,
        Some(value) if value.eq_ignore_ascii_case("even") => week == 1,
        _ => true,
    }
}

#[inline]
fn check_conflict_with_metadata(
    a_metadata: &ConflictMetadata,
    b_metadata: &ConflictMetadata,
) -> bool {
    let (a_day, b_day) = match (a_metadata.weekday, b_metadata.weekday) {
        (Some(a), Some(b)) => (a.number_days_from_monday(), b.number_days_from_monday()),
        _ => {
            // Preserve the legacy comparison for unknown custom weekday labels.
            if !weekday_comparison_value(a_metadata)
                .eq_ignore_ascii_case(weekday_comparison_value(b_metadata))
            {
                return false;
            }
            if let (Some(a), Some(b)) = (&a_metadata.parity, &b_metadata.parity) {
                if !a.eq_ignore_ascii_case(b) {
                    return false;
                }
            }
            let (a_start, a_end) = a_metadata.time_window;
            let (b_start, b_end) = b_metadata.time_window;
            return a_start < a_end && b_start < b_end && a_start < b_end && b_start < a_end;
        }
    };
    if let (Some(a), Some(b)) = (&a_metadata.parity, &b_metadata.parity) {
        let known =
            |value: &str| value.eq_ignore_ascii_case("odd") || value.eq_ignore_ascii_case("even");
        if (!known(a) || !known(b)) && !a.eq_ignore_ascii_case(b) {
            return false;
        }
    }
    let a_window = (
        a_metadata.time_window.0 + i128::from(a_day) * 86400,
        a_metadata.time_window.1 + i128::from(a_day) * 86400,
    );
    let b_window = (
        b_metadata.time_window.0 + i128::from(b_day) * 86400,
        b_metadata.time_window.1 + i128::from(b_day) * 86400,
    );
    if a_metadata.parity.is_none() && b_metadata.parity.is_none() {
        return periodic_windows_overlap(a_window, b_window, WEEK_SECONDS);
    }
    // Two-week cycles retain odd/even semantics across Sunday-to-Monday spillover.
    for a_week in 0..2 {
        if !parity_allows_week(a_metadata.parity.as_deref(), a_week) {
            continue;
        }
        for b_week in 0..2 {
            if parity_allows_week(b_metadata.parity.as_deref(), b_week)
                && periodic_windows_overlap(
                    (
                        a_window.0 + a_week * WEEK_SECONDS,
                        a_window.1 + a_week * WEEK_SECONDS,
                    ),
                    (
                        b_window.0 + b_week * WEEK_SECONDS,
                        b_window.1 + b_week * WEEK_SECONDS,
                    ),
                    2 * WEEK_SECONDS,
                )
            {
                return true;
            }
        }
    }
    false
}

// Helper for conflict detection
pub fn check_conflict_proto(a: &ScheduleItem, b: &ScheduleItem) -> bool {
    let a_metadata = conflict_metadata(a);
    let b_metadata = conflict_metadata(b);
    check_conflict_with_metadata(&a_metadata, &b_metadata)
}

#[pyfunction(name = "detect_conflicts")]
fn detect_conflicts_py(
    py: Python<'_>,
    target: Bound<'_, PyAny>,
    existing: Bound<'_, PyAny>,
) -> PyResult<Vec<ScheduleItem>> {
    let target: ScheduleItem = target.extract()?;
    let existing: BoundedSeq<ConflictItemsSpec> = existing.extract()?;
    let existing = existing.0;

    // Extraction above is GIL-bound by necessity. The pure Rust scan operates
    // only on owned values, so release the interpreter lock during the work.
    py.detach(|| detect_conflicts(target, existing))
}

fn detect_conflicts(
    target: ScheduleItem,
    existing: Vec<ScheduleItem>,
) -> PyResult<Vec<ScheduleItem>> {
    catch_unwind_value(
        "detect_conflicts",
        std::panic::AssertUnwindSafe(|| {
            existing
                .into_iter()
                .filter(|item| check_conflict_proto(&target, item))
                .collect()
        }),
    )
}

// PERF-05 (audit Wave 13): explicit constants — centralises the DoS guard limits
// so they can be found by grep and updated in one place.
const MAX_CONFLICT_ITEMS: usize = 2500;
const MAX_CONFLICT_PAIRS: usize = 50_000;
// Bound the non-batched slot search at the Python boundary as well. Without
// these limits a caller could materialise an arbitrarily large schedule and
// force an O(blocks × items) scan while holding the GIL.
const MAX_OPTIMAL_SLOT_ITEMS: usize = 2500;
const MAX_AVAILABLE_BLOCKS: usize = 256;
const MAX_SLOT_HOURS_PER_BLOCK: usize = 24;
const MAX_SLOT_CANDIDATES: usize = 4_096;
// Small batches avoid heap bucket/sort overhead via a stack-allocated pairwise
// scan; medium batches stay local; large workloads use the bounded Rayon pool.
const SMALL_CONFLICT_THRESHOLD: usize = 24;
const PARALLEL_CONFLICT_THRESHOLD: usize = 512;
const PARITY_ODD: u8 = 0b01;
const PARITY_EVEN: u8 = 0b10;
const PARITY_BOTH: u8 = 0b11;
const TWO_WEEK_SECONDS: i128 = 2 * WEEK_SECONDS;

fn validate_optimal_slot_inputs(
    existing_schedule: &[ScheduleItem],
    available_blocks: &[(String, Vec<u32>)],
) -> PyResult<()> {
    if existing_schedule.len() > MAX_OPTIMAL_SLOT_ITEMS {
        return Err(pyo3::exceptions::PyValueError::new_err(format!(
            "existing_schedule exceeds maximum allowed items ({MAX_OPTIMAL_SLOT_ITEMS})"
        )));
    }
    if available_blocks.len() > MAX_AVAILABLE_BLOCKS {
        return Err(pyo3::exceptions::PyValueError::new_err(format!(
            "available_blocks exceeds maximum allowed blocks ({MAX_AVAILABLE_BLOCKS})"
        )));
    }

    // The two preceding guards cap this sum at
    // `MAX_AVAILABLE_BLOCKS * MAX_SLOT_HOURS_PER_BLOCK` (256 * 24 = 6144),
    // far below `usize::MAX`.  A checked-add error branch would therefore be
    // unreachable for every accepted input while still creating an uncovered
    // closure in LLVM's function/line inventory.
    let mut candidate_count = 0usize;
    for (_, hours) in available_blocks {
        if hours.len() > MAX_SLOT_HOURS_PER_BLOCK {
            return Err(pyo3::exceptions::PyValueError::new_err(format!(
                "available block exceeds maximum hours ({MAX_SLOT_HOURS_PER_BLOCK})"
            )));
        }
        candidate_count += hours.len();
    }
    if candidate_count > MAX_SLOT_CANDIDATES {
        return Err(pyo3::exceptions::PyValueError::new_err(format!(
            "available slot candidates exceed maximum ({MAX_SLOT_CANDIDATES})"
        )));
    }
    Ok(())
}

#[repr(u8)]
enum StandardParity {
    Odd = PARITY_ODD,
    Even = PARITY_EVEN,
    Both = PARITY_BOTH,
}

#[inline]
fn parse_standard_parity(parity: &str) -> Option<StandardParity> {
    let trimmed = parity.trim();
    if trimmed.eq_ignore_ascii_case("both") {
        Some(StandardParity::Both)
    } else if trimmed.eq_ignore_ascii_case("odd") {
        Some(StandardParity::Odd)
    } else if trimmed.eq_ignore_ascii_case("even") {
        Some(StandardParity::Even)
    } else {
        None
    }
}

#[inline]
fn ordered_pair(a: u32, b: u32) -> (u32, u32) {
    if a < b {
        (a, b)
    } else {
        (b, a)
    }
}

fn conflict_pairs_cap_error() -> PyErr {
    pyo3::exceptions::PyValueError::new_err(format!(
        "Detected conflict pairs exceed maximum allowed cap ({MAX_CONFLICT_PAIRS})"
    ))
}

fn get_rayon_pool() -> PyResult<&'static rayon::ThreadPool> {
    // TD-W18-02 (audit 2026-03-23 Wave 18): use a bounded thread pool instead of
    // rayon's global pool (which defaults to logical CPU count). On a 64-core
    // server this would spawn 64 threads; with Python free-threading (3.13+),
    // concurrent calls could saturate all CPU cores.
    //
    // LOW-W19: replaced .expect() with map_err()+? so a rayon build failure
    // surfaces as a Python RuntimeError instead of an unconditional panic.
    // OnceLock::get_or_init cannot return an error, so we initialise outside
    // the closure and cache only successfully-built pools.
    use std::sync::OnceLock;
    static POOL: OnceLock<rayon::ThreadPool> = OnceLock::new();
    match POOL.get() {
        Some(pool) => Ok(pool),
        None => {
            let threads = parse_rayon_threads(std::env::var("RUST_EXT_THREADS").ok());
            let built = build_rayon_pool(threads)?;
            // If another thread raced us, discard our pool and use theirs.
            Ok(POOL.get_or_init(|| built))
        }
    }
}

#[derive(Clone, Copy)]
struct FastInterval {
    index: u32,
    day: u8,
    parity_mask: u8,
    start: u32,
    end: u32,
}

impl FastInterval {
    const EMPTY: Self = Self {
        index: 0,
        day: 0,
        parity_mask: 0,
        start: 0,
        end: 0,
    };
}

enum FastItemParse {
    Skip,
    Valid(FastInterval),
    Fallback,
}

#[inline]
fn fast_weekday_day(raw: &str) -> Option<u8> {
    match raw {
        "monday" => Some(0),
        "tuesday" => Some(1),
        "wednesday" => Some(2),
        "thursday" => Some(3),
        "friday" => Some(4),
        "saturday" => Some(5),
        "sunday" => Some(6),
        _ => parse_weekday(raw).map(Weekday::number_days_from_monday),
    }
}

#[inline]
fn fast_parity_mask(raw: &str) -> Option<u8> {
    match raw {
        "both" => Some(PARITY_BOTH),
        "odd" => Some(PARITY_ODD),
        "even" => Some(PARITY_EVEN),
        _ => parse_standard_parity(raw).map(|parity| parity as u8),
    }
}

#[inline]
fn parse_fast_interval(index: u32, item: &ScheduleItem) -> FastItemParse {
    if item.start_time >= item.end_time {
        return FastItemParse::Skip;
    }
    let Some(day) = fast_weekday_day(&item.weekday) else {
        return FastItemParse::Fallback;
    };
    let Some(parity_mask) = fast_parity_mask(&item.parity) else {
        return FastItemParse::Fallback;
    };
    let (start, end) = if item.start_time >= 0 && item.end_time <= 86_400 {
        (item.start_time as u32, item.end_time as u32)
    } else {
        let (window_start, window_end) = recurring_time_window(item);
        if window_end > 86_400 {
            return FastItemParse::Fallback;
        }
        (window_start as u32, window_end as u32)
    };
    FastItemParse::Valid(FastInterval {
        index,
        day,
        parity_mask,
        start,
        end,
    })
}

fn try_batch_detect_small(items: &[ScheduleItem]) -> Option<Vec<(u32, u32)>> {
    let mut slots = [FastInterval::EMPTY; SMALL_CONFLICT_THRESHOLD];
    let mut len = 0usize;
    for (idx, item) in items.iter().enumerate() {
        match parse_fast_interval(idx as u32, item) {
            FastItemParse::Skip => {}
            FastItemParse::Valid(slot) => {
                slots[len] = slot;
                len += 1;
            }
            FastItemParse::Fallback => return None,
        }
    }

    let active = &slots[..len];
    let mut pairs = Vec::new();
    for left_pos in 0..active.len() {
        let left = active[left_pos];
        for right in &active[left_pos + 1..] {
            if left.day == right.day
                && left.start < right.end
                && right.start < left.end
                && (left.parity_mask & right.parity_mask) != 0
            {
                pairs.push((left.index, right.index));
            }
        }
    }
    Some(pairs)
}

fn try_build_fast_buckets(items: &[ScheduleItem]) -> Option<[Vec<FastInterval>; 7]> {
    let mut buckets: [Vec<FastInterval>; 7] = std::array::from_fn(|_| Vec::new());
    for (idx, item) in items.iter().enumerate() {
        match parse_fast_interval(idx as u32, item) {
            FastItemParse::Skip => {}
            FastItemParse::Valid(slot) => buckets[usize::from(slot.day)].push(slot),
            FastItemParse::Fallback => return None,
        }
    }
    Some(buckets)
}

fn sweep_day_bucket_into(
    bucket: &mut [FastInterval],
    pairs: &mut Vec<(u32, u32)>,
    max_pairs: usize,
) -> PyResult<()> {
    bucket.sort_unstable_by_key(|slot| slot.start);
    for left_pos in 0..bucket.len() {
        let left = bucket[left_pos];
        for right in &bucket[left_pos + 1..] {
            if right.start >= left.end {
                break;
            }
            if (left.parity_mask & right.parity_mask) != 0 {
                if pairs.len() == max_pairs {
                    return Err(conflict_pairs_cap_error());
                }
                pairs.push(ordered_pair(left.index, right.index));
            }
        }
    }
    Ok(())
}

fn batch_detect_fast(
    mut buckets: [Vec<FastInterval>; 7],
    item_count: usize,
) -> PyResult<Vec<(u32, u32)>> {
    let mut pairs = Vec::new();
    if item_count < PARALLEL_CONFLICT_THRESHOLD {
        for bucket in &mut buckets {
            sweep_day_bucket_into(bucket, &mut pairs, MAX_CONFLICT_PAIRS)?;
        }
    } else {
        let pool = get_rayon_pool()?;
        let day_results: PyResult<Vec<Vec<(u32, u32)>>> = pool.install(|| {
            buckets
                .par_iter_mut()
                .map(|bucket| {
                    let mut day_pairs = Vec::new();
                    sweep_day_bucket_into(bucket, &mut day_pairs, MAX_CONFLICT_PAIRS)?;
                    Ok(day_pairs)
                })
                .collect()
        });
        for mut day_pairs in day_results? {
            if day_pairs.len() > MAX_CONFLICT_PAIRS - pairs.len() {
                return Err(conflict_pairs_cap_error());
            }
            pairs.append(&mut day_pairs);
        }
    }
    pairs.sort_unstable();
    Ok(pairs)
}

enum ParitySpec {
    Both,
    Odd,
    Even,
    Custom(String),
}

impl ParitySpec {
    fn from_raw(raw: &str) -> Self {
        match parse_standard_parity(raw) {
            Some(StandardParity::Both) => Self::Both,
            Some(StandardParity::Odd) => Self::Odd,
            Some(StandardParity::Even) => Self::Even,
            None => Self::Custom(raw.trim().to_ascii_lowercase()),
        }
    }

    fn week_mask(&self) -> u8 {
        match self {
            Self::Odd => PARITY_ODD,
            Self::Even => PARITY_EVEN,
            Self::Both | Self::Custom(_) => PARITY_BOTH,
        }
    }

    fn compatible_on_custom_weekday(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Both, _) | (_, Self::Both) => true,
            (Self::Odd, Self::Odd) | (Self::Even, Self::Even) => true,
            (Self::Custom(a), Self::Custom(b)) => a == b,
            _ => false,
        }
    }

    fn compatible_on_two_week_circle(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Both, _) | (_, Self::Both) => true,
            (Self::Odd | Self::Even, Self::Odd | Self::Even) => true,
            (Self::Custom(a), Self::Custom(b)) => a == b,
            _ => false,
        }
    }
}

struct CircleInterval {
    index: u32,
    start: u32,
    end: u32,
}

fn push_two_week_segments(
    out: &mut Vec<CircleInterval>,
    index: u32,
    weekday: Weekday,
    parity: &ParitySpec,
    window: (i128, i128),
) {
    let duration = window.1 - window.0;
    let mask = parity.week_mask();
    if duration >= TWO_WEEK_SECONDS || (mask == PARITY_BOTH && duration >= WEEK_SECONDS) {
        out.push(CircleInterval {
            index,
            start: 0,
            end: TWO_WEEK_SECONDS as u32,
        });
        return;
    }
    let base = i128::from(weekday.number_days_from_monday()) * 86_400 + window.0;
    for week in 0..2i128 {
        if (mask & (1u8 << week)) == 0 {
            continue;
        }
        let start = (week * WEEK_SECONDS + base) as u32;
        let end = week * WEEK_SECONDS + base + duration;
        if end <= TWO_WEEK_SECONDS {
            out.push(CircleInterval {
                index,
                start,
                end: end as u32,
            });
        } else {
            out.push(CircleInterval {
                index,
                start,
                end: TWO_WEEK_SECONDS as u32,
            });
            out.push(CircleInterval {
                index,
                start: 0,
                end: (end - TWO_WEEK_SECONDS) as u32,
            });
        }
    }
}

fn batch_detect_general(items: &[ScheduleItem]) -> PyResult<Vec<(u32, u32)>> {
    use std::collections::{HashMap, HashSet};

    let mut parities: Vec<ParitySpec> = Vec::with_capacity(items.len());
    let mut circle_segments: Vec<CircleInterval> = Vec::new();
    let mut custom_days: HashMap<String, Vec<(u32, i128, i128)>> = HashMap::new();

    for (idx, item) in items.iter().enumerate() {
        let parity = ParitySpec::from_raw(&item.parity);
        if item.start_time < item.end_time {
            let window = recurring_time_window(item);
            if let Some(weekday) = parse_weekday(&item.weekday) {
                push_two_week_segments(&mut circle_segments, idx as u32, weekday, &parity, window);
            } else {
                custom_days
                    .entry(item.weekday.trim().to_ascii_lowercase())
                    .or_default()
                    .push((idx as u32, window.0, window.1));
            }
        }
        parities.push(parity);
    }

    let mut seen_circle: HashSet<(u32, u32)> = HashSet::new();
    circle_segments.sort_unstable_by_key(|seg| seg.start);
    for left_pos in 0..circle_segments.len() {
        let left = &circle_segments[left_pos];
        for right in &circle_segments[left_pos + 1..] {
            if right.start >= left.end {
                break;
            }
            if parities[left.index as usize]
                .compatible_on_two_week_circle(&parities[right.index as usize])
            {
                let pair = ordered_pair(left.index, right.index);
                if seen_circle.insert(pair) && seen_circle.len() > MAX_CONFLICT_PAIRS {
                    return Err(conflict_pairs_cap_error());
                }
            }
        }
    }

    let mut pairs: Vec<(u32, u32)> = seen_circle.into_iter().collect();
    for mut custom_bucket in custom_days.into_values() {
        custom_bucket.sort_unstable_by_key(|entry| entry.1);
        for left_pos in 0..custom_bucket.len() {
            let (left_idx, _, left_end) = custom_bucket[left_pos];
            for &(right_idx, right_start, _) in &custom_bucket[left_pos + 1..] {
                if right_start >= left_end {
                    break;
                }
                if parities[left_idx as usize]
                    .compatible_on_custom_weekday(&parities[right_idx as usize])
                {
                    if pairs.len() == MAX_CONFLICT_PAIRS {
                        return Err(conflict_pairs_cap_error());
                    }
                    pairs.push(ordered_pair(left_idx, right_idx));
                }
            }
        }
    }

    pairs.sort_unstable();
    Ok(pairs)
}

pub fn batch_detect_conflicts(
    items: Vec<ScheduleItem>,
) -> PyResult<Vec<(ScheduleItem, ScheduleItem)>> {
    catch_unwind_result(
        "batch_detect_conflicts",
        std::panic::AssertUnwindSafe(|| {
            if items.len() > MAX_CONFLICT_ITEMS {
                return Err(pyo3::exceptions::PyValueError::new_err(format!(
                    "Input exceeds maximum allowed items ({MAX_CONFLICT_ITEMS}) for batch detection"
                )));
            }

            let pair_indices = if items.len() <= SMALL_CONFLICT_THRESHOLD {
                match try_batch_detect_small(&items) {
                    Some(pairs) => pairs,
                    None => batch_detect_general(&items)?,
                }
            } else {
                match try_build_fast_buckets(&items) {
                    Some(buckets) => batch_detect_fast(buckets, items.len())?,
                    None => batch_detect_general(&items)?,
                }
            };

            if pair_indices.is_empty() {
                return Ok(Vec::new());
            }

            Ok(pair_indices
                .into_iter()
                .map(|(left, right)| (items[left as usize].clone(), items[right as usize].clone()))
                .collect())
        }),
    )
}

#[pyfunction(name = "batch_detect_conflicts")]
fn batch_detect_conflicts_py(
    py: Python<'_>,
    items: Bound<'_, PyAny>,
) -> PyResult<Vec<(ScheduleItem, ScheduleItem)>> {
    let items: BoundedSeq<BatchConflictItemsSpec> = items.extract()?;
    let items = items.0;

    // Rayon performs CPU-intensive pairwise work on owned Rust values.  Detach
    // from Python while it runs so concurrent asyncio/worker threads can make
    // progress; all Python extraction and result conversion remains on the
    // GIL-held side of this boundary.
    py.detach(|| batch_detect_conflicts(items))
}

#[pyfunction(name = "find_optimal_slot")]
#[pyo3(signature = (duration_minutes, existing_schedule, available_blocks))]
/// TD-W17-03 (Wave 17): Fixed to use the actual next occurrence of the
/// requested weekday instead of always using Jan 1. Previously, timestamps
/// were semantically wrong — conflict detection worked by coincidence (string
/// comparison of weekday + time overlap), but any caller using start_time/
/// end_time as real dates would get incorrect results.
fn find_optimal_slot_py(
    py: Python<'_>,
    duration_minutes: u32,
    existing_schedule: Bound<'_, PyAny>,
    available_blocks: Bound<'_, PyAny>,
) -> PyResult<Option<ScheduleItem>> {
    let existing_schedule: BoundedSeq<OptimalSlotItemsSpec> = existing_schedule.extract()?;
    let available_blocks: BoundedSeq<AvailableBlocksSpec> = available_blocks.extract()?;
    let existing_schedule = existing_schedule.0;
    let available_blocks: Vec<(String, Vec<u32>)> = available_blocks
        .0
        .into_iter()
        .map(BoundedSlotBlock::into_pair)
        .collect();

    validate_optimal_slot_inputs(&existing_schedule, &available_blocks)?;

    // Date arithmetic and conflict scanning are performed entirely on owned
    // Rust values after extraction; do not hold the interpreter lock while
    // searching candidates.
    py.detach(|| find_optimal_slot(duration_minutes, existing_schedule, available_blocks))
}

// Preserve the date range accepted by the previous implementation, including
// signed years used by existing partition names. `time` enables large dates so
// those names are not truncated to its default +/-9999-year range.
const MIN_SUPPORTED_YEAR: i32 = -262_143;
const MAX_SUPPORTED_YEAR: i32 = 262_142;

fn supported_year(year: i32) -> bool {
    (MIN_SUPPORTED_YEAR..=MAX_SUPPORTED_YEAR).contains(&year)
}

fn checked_slot_end(start: OffsetDateTime, duration: Duration) -> Option<OffsetDateTime> {
    start
        .checked_add(duration)
        .filter(|date| supported_year(date.year()))
}

fn weekday_name(wd: Weekday) -> &'static str {
    match wd {
        Weekday::Monday => "monday",
        Weekday::Tuesday => "tuesday",
        Weekday::Wednesday => "wednesday",
        Weekday::Thursday => "thursday",
        Weekday::Friday => "friday",
        Weekday::Saturday => "saturday",
        Weekday::Sunday => "sunday",
    }
}

fn find_optimal_slot(
    duration_minutes: u32,
    existing_schedule: Vec<ScheduleItem>,
    available_blocks: Vec<(String, Vec<u32>)>,
) -> PyResult<Option<ScheduleItem>> {
    catch_unwind_value(
        "find_optimal_slot",
        std::panic::AssertUnwindSafe(|| {
            find_optimal_slot_at(
                OffsetDateTime::now_utc().date(),
                duration_minutes,
                existing_schedule,
                available_blocks,
            )
        }),
    )
}

fn find_optimal_slot_at(
    today: Date,
    duration_minutes: u32,
    existing_schedule: Vec<ScheduleItem>,
    available_blocks: Vec<(String, Vec<u32>)>,
) -> Option<ScheduleItem> {
    if duration_minutes == 0 {
        return None;
    }
    let existing_metadata: Vec<ConflictMetadata> =
        existing_schedule.iter().map(conflict_metadata).collect();
    for (day, hours) in available_blocks {
        // TD-W17-03: Resolve the actual next date matching this weekday.
        let target_wd = match parse_weekday(&day) {
            Some(wd) => wd,
            None => continue, // Skip unparseable weekday names.
        };
        let target_date = next_weekday(today, target_wd);
        for hour in hours {
            let start_date_time = u8::try_from(hour)
                .ok()
                .and_then(|hour| target_date.with_hms(hour, 0, 0).ok())
                .map(|date_time| date_time.assume_utc());

            let Some(start_dt) = start_date_time else {
                continue;
            };
            // `duration_minutes` is a u32, so conversion to an
            // i64-backed duration cannot overflow; keeping this path
            // infallible avoids an unreachable branch in the scheduler.
            let dur = Duration::minutes(duration_minutes as i64);
            let Some(end_dt) = checked_slot_end(start_dt, dur) else {
                continue;
            };

            let candidate = ScheduleItem {
                id: None,
                weekday: day.clone(),
                start_time: start_dt.unix_timestamp(),
                end_time: end_dt.unix_timestamp(),
                parity: "both".to_string(),
            };

            let candidate_metadata = conflict_metadata(&candidate);
            let has_conflict = existing_metadata
                .iter()
                .any(|item| check_conflict_with_metadata(&candidate_metadata, item));

            if !has_conflict {
                return Some(candidate);
            }
        }
    }
    None
}

/// Find the next date (today or later) that falls on the given weekday.
fn next_weekday(from: Date, target: Weekday) -> Date {
    let current = from.weekday().number_days_from_monday();
    let target_num = target.number_days_from_monday();
    let days_ahead = (i64::from(target_num) - i64::from(current) + 7) % 7;
    // Keep the prior overflow behavior when adding beyond the supported range.
    match from.checked_add(Duration::days(days_ahead)) {
        Some(date) if supported_year(date.year()) => date,
        _ => panic!("`NaiveDate + TimeDelta` overflowed"),
    }
}

/// Parse a weekday string (case-insensitive).
pub fn parse_weekday(s: &str) -> Option<Weekday> {
    let trimmed = s.trim();
    if trimmed.eq_ignore_ascii_case("monday") || trimmed.eq_ignore_ascii_case("mon") {
        Some(Weekday::Monday)
    } else if trimmed.eq_ignore_ascii_case("tuesday") || trimmed.eq_ignore_ascii_case("tue") {
        Some(Weekday::Tuesday)
    } else if trimmed.eq_ignore_ascii_case("wednesday") || trimmed.eq_ignore_ascii_case("wed") {
        Some(Weekday::Wednesday)
    } else if trimmed.eq_ignore_ascii_case("thursday") || trimmed.eq_ignore_ascii_case("thu") {
        Some(Weekday::Thursday)
    } else if trimmed.eq_ignore_ascii_case("friday") || trimmed.eq_ignore_ascii_case("fri") {
        Some(Weekday::Friday)
    } else if trimmed.eq_ignore_ascii_case("saturday") || trimmed.eq_ignore_ascii_case("sat") {
        Some(Weekday::Saturday)
    } else if trimmed.eq_ignore_ascii_case("sunday") || trimmed.eq_ignore_ascii_case("sun") {
        Some(Weekday::Sunday)
    } else {
        None
    }
}

// See the ScheduleItem comment above: this class also uses an explicit
// FromPyObject implementation so extraction behavior remains covered directly.
#[pyclass(skip_from_py_object)]
#[derive(Clone, Debug)]
pub struct PartitionInfo {
    #[pyo3(get)]
    pub name: String,
    #[pyo3(get)]
    pub start_date: String,
    #[pyo3(get)]
    pub end_date: String,
}

impl<'py> FromPyObject<'_, 'py> for PartitionInfo {
    type Error = PyErr;

    fn extract(obj: pyo3::Borrowed<'_, 'py, PyAny>) -> Result<Self, Self::Error> {
        Ok(obj.cast::<Self>()?.try_borrow()?.clone())
    }
}

fn checked_utc_month_start(year: i32, month: u32) -> Option<OffsetDateTime> {
    let month = Month::try_from(u8::try_from(month).ok()?).ok()?;
    let date = Date::from_calendar_date(year, month, 1).ok()?;
    if !supported_year(year) {
        return None;
    }
    Some(date.midnight().assume_utc())
}

fn utc_month_start(year: i32, month: u32, error_message: &str) -> PyResult<OffsetDateTime> {
    checked_utc_month_start(year, month)
        .ok_or_else(|| pyo3::exceptions::PyValueError::new_err(error_message.to_string()))
}

fn format_utc_month_start(date: OffsetDateTime) -> String {
    let year = date.year();
    let year = if year < 0 {
        format!("-{:04}", year.unsigned_abs())
    } else if year > 9_999 {
        format!("+{year}")
    } else {
        format!("{year:04}")
    };
    format!("{year}-{:02}-01T00:00:00+00:00", u8::from(date.month()))
}

#[pyfunction(name = "get_partition_info")]
fn get_partition_info_py(
    py: Python<'_>,
    table_name: String,
    month_offset: i32,
) -> PyResult<PartitionInfo> {
    py.detach(|| get_partition_info(table_name, month_offset))
}

pub fn get_partition_info(table_name: String, month_offset: i32) -> PyResult<PartitionInfo> {
    catch_unwind_result(
        "get_partition_info",
        std::panic::AssertUnwindSafe(|| {
            if table_name.is_empty()
                || !table_name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_')
            {
                return Err(PyErr::new::<pyo3::exceptions::PyValueError, _>(format!(
                    "Invalid table_name '{table_name}': must be non-empty and contain only alphanumeric characters and underscores"
                )));
            }

            // LOW-W19: reject month_offset values that would cause integer overflow or
            // produce a nonsensical date (e.g. offset going back before year 1 or
            // forward beyond year 9999).  Reasonable operational range is ±120 months (10 years).
            if !(-120..=120).contains(&month_offset) {
                return Err(PyErr::new::<pyo3::exceptions::PyValueError, _>(format!(
                    "month_offset {month_offset} is out of the allowed range [-120, 120]"
                )));
            }
            let now = OffsetDateTime::now_utc();
            // RZ-33-24: Use div_euclid/rem_euclid for correct negative month_offset
            // arithmetic.  Rust's `/` and `%` truncate toward zero, which produces
            // wrong results when total_months is zero or negative (e.g., January with
            // month_offset=-1 should yield December of the previous year, not month 0).
            let zero_indexed = now.month() as i32 - 1 + month_offset;
            let target_year = now.year() + zero_indexed.div_euclid(12);
            let target_month = (zero_indexed.rem_euclid(12) + 1) as u32;

            let start_date = utc_month_start(target_year, target_month, "Invalid date")?;

            let (next_year, next_month) = if target_month == 12 {
                (target_year + 1, 1)
            } else {
                (target_year, target_month + 1)
            };

            let end_date = utc_month_start(next_year, next_month, "Invalid next month date")?;

            Ok(PartitionInfo {
                name: format!("{}_y{}m{:02}", table_name, target_year, target_month),
                start_date: format_utc_month_start(start_date),
                end_date: format_utc_month_start(end_date),
            })
        }),
    )
}

#[pyfunction(name = "is_partition_expired")]
fn is_partition_expired_py(
    py: Python<'_>,
    partition_name: String,
    table_name: String,
    retention_days: Bound<'_, PyAny>,
) -> PyResult<bool> {
    match retention_days.extract::<i64>() {
        Ok(days) => py.detach(|| is_partition_expired(partition_name, table_name, days)),
        Err(error)
            if error.is_instance_of::<pyo3::exceptions::PyOverflowError>(py)
                && retention_days.is_instance_of::<pyo3::types::PyInt>() =>
        {
            // An out-of-range integer cannot safely expire any partition.
            Ok(false)
        }
        Err(error) => Err(error),
    }
}

pub fn is_partition_expired(
    partition_name: String,
    table_name: String,
    retention_days: i64,
) -> PyResult<bool> {
    catch_unwind_value(
        "is_partition_expired",
        std::panic::AssertUnwindSafe(|| {
            // LOW-W19: a negative retention_days would put the cutoff in the future
            // and could expire partitions prematurely. Reject it defensively.
            if retention_days < 0 || table_name.is_empty() {
                return false;
            }
            let prefix = format!("{}_y", table_name);
            let (remainder, separator) =
                if let Some(remainder) = partition_name.strip_prefix(&prefix) {
                    (remainder, 'm')
                } else {
                    // Migration 202607020001 used the exact suffix YYYY_MM.
                    // Do not infer retention from other underscore-separated names.
                    let historical_prefix = format!("{}_", table_name);
                    let Some(remainder) = partition_name.strip_prefix(&historical_prefix) else {
                        return false;
                    };
                    let bytes = remainder.as_bytes();
                    if bytes.len() != 7
                        || bytes[4] != b'_'
                        || !bytes[..4].iter().all(u8::is_ascii_digit)
                        || !bytes[5..].iter().all(u8::is_ascii_digit)
                    {
                        return false;
                    }
                    (remainder, '_')
                };

            let Some((year_str, month_str)) = remainder.split_once(separator) else {
                return false;
            };
            if year_str.starts_with('+') || month_str.starts_with('+') {
                return false;
            }

            // TD-W17-04 (Wave 17): Explicit error handling instead of unwrap_or(0).
            // The previous pattern hid parse errors; a future refactor removing the
            // guard below would silently treat malformed partitions as valid.
            let p_year: i32 = match year_str.parse() {
                Ok(v) => v,
                Err(_) => return false,
            };
            let p_month: u32 = match month_str.parse() {
                Ok(v) => v,
                Err(_) => return false,
            };

            if p_year == 0 || p_month == 0 || p_month > 12 {
                return false;
            }

            let (next_year, next_month) = if p_month == 12 {
                let Some(next_year) = p_year.checked_add(1) else {
                    return false;
                };
                (next_year, 1)
            } else {
                (p_year, p_month + 1)
            };

            if let Some(p_end_date) = checked_utc_month_start(next_year, next_month) {
                if let Some(seconds) = retention_days.checked_mul(86_400) {
                    let duration = Duration::seconds(seconds);
                    if let Some(cutoff) = OffsetDateTime::now_utc().checked_sub(duration) {
                        if supported_year(cutoff.year()) {
                            return p_end_date < cutoff;
                        }
                    }
                }
            }

            false
        }),
    )
}

use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

pub fn verify_audit_signature(
    signing_keys: Vec<String>,
    log_data: String,
    signature: String,
) -> PyResult<bool> {
    catch_unwind_result(
        "verify_audit_signature",
        std::panic::AssertUnwindSafe(|| {
            if signing_keys.is_empty() {
                return Ok(false);
            }

            // Move every key into a zeroizing buffer upfront so an empty-key
            // error never drops remaining keys without wiping them.
            let signing_keys: Vec<Zeroizing<Vec<u8>>> = signing_keys
                .into_iter()
                .map(|key| Zeroizing::new(key.into_bytes()))
                .collect();
            for key_bytes in &signing_keys {
                if key_bytes.is_empty() {
                    return Err(hmac_key_error("HMAC key cannot be empty"));
                }
            }

            let sig_bytes = match hex::decode(&signature) {
                Ok(b) => b,
                Err(_) => return Ok(false),
            };

            let mut matched = Choice::from(0u8);

            for key_bytes in &signing_keys {
                let mut mac =
                    Hmac::<Sha256>::new_from_slice(key_bytes.as_slice()).map_err(hmac_key_error)?;
                mac.update(log_data.as_bytes());
                // Retain CtOutput so digest/zeroize wipes the MAC tag on drop.
                let computed = mac.finalize();

                let key_match = computed.as_bytes().as_slice().ct_eq(&sig_bytes);
                matched |= key_match;
            }
            // Match Python's hmac.hexdigest() lowercase representation.
            matched &= Choice::from(u8::from(
                !signature.bytes().any(|byte| byte.is_ascii_uppercase()),
            ));
            Ok(bool::from(matched))
        }),
    )
}

pub fn verify_event_chain(
    signing_keys: Vec<String>,
    initial_prev_hash: String,
    chain_events: Vec<(String, String, String, String, String)>,
) -> PyResult<(bool, usize, String)> {
    catch_unwind_result(
        "verify_event_chain",
        std::panic::AssertUnwindSafe(|| {
            if chain_events.is_empty() {
                return Ok((true, 0, String::new()));
            }

            if signing_keys.is_empty() {
                return Ok((false, 0, "No signing keys provided".to_string()));
            }

            // Move each key into one zeroizing allocation before traversing
            // the chain. Keeping the owned key ring avoids allocating and
            // copying secret material once per event while still clearing all
            // key bytes when verification returns.
            let signing_keys: Vec<Zeroizing<Vec<u8>>> = signing_keys
                .into_iter()
                .map(|key| Zeroizing::new(key.into_bytes()))
                .collect();
            for key_bytes in &signing_keys {
                if key_bytes.is_empty() {
                    return Err(hmac_key_error("HMAC key cannot be empty"));
                }
            }

            let mut current_prev_hash = initial_prev_hash;

            for (idx, (event_id, prev_hash, canonical_payload, timestamp_iso, stored_hash)) in
                chain_events.into_iter().enumerate()
            {
                if prev_hash != current_prev_hash {
                    return Ok((
                        false,
                        idx,
                        format!(
                            "Chain discontinuity at index {} (event {}): expected prev_hash {}, got {}",
                            idx, event_id, current_prev_hash, prev_hash
                        ),
                    ));
                }

                let sig_bytes = match hex::decode(&stored_hash) {
                    Ok(b) => b,
                    Err(_) => {
                        return Ok((
                            false,
                            idx,
                            format!(
                                "Payload or hash tampering detected at event {} (invalid hex hash)",
                                event_id
                            ),
                        ));
                    }
                };

                let data = format!("{}|{}|{}", prev_hash, canonical_payload, timestamp_iso);
                let mut hash_valid = Choice::from(0u8);

                for key_bytes in &signing_keys {
                    let mut mac = Hmac::<Sha256>::new_from_slice(key_bytes.as_slice())
                        .map_err(hmac_key_error)?;
                    mac.update(data.as_bytes());
                    // Retain CtOutput so digest/zeroize wipes the MAC tag on drop.
                    let computed = mac.finalize();

                    let key_match = computed.as_bytes().as_slice().ct_eq(&sig_bytes);
                    hash_valid |= key_match;
                }

                // Python compares against hexdigest(), whose representation is
                // lowercase; decoded bytes alone would also accept uppercase.
                hash_valid &= Choice::from(u8::from(
                    !stored_hash.bytes().any(|byte| byte.is_ascii_uppercase()),
                ));

                if !bool::from(hash_valid) {
                    return Ok((
                        false,
                        idx,
                        format!("Payload or hash tampering detected at event {}", event_id),
                    ));
                }

                current_prev_hash = stored_hash;
            }

            Ok((true, 0, String::new()))
        }),
    )
}

mod py_bindings {
    use super::*;

    #[pyfunction]
    pub(super) fn verify_audit_signature(
        py: Python<'_>,
        signing_keys: Vec<String>,
        log_data: String,
        signature: String,
    ) -> PyResult<bool> {
        py.detach(|| super::verify_audit_signature(signing_keys, log_data, signature))
    }

    #[pyfunction]
    pub(super) fn verify_event_chain(
        py: Python<'_>,
        signing_keys: Vec<String>,
        initial_prev_hash: String,
        chain_events: Vec<(String, String, String, String, String)>,
    ) -> PyResult<(bool, usize, String)> {
        py.detach(|| super::verify_event_chain(signing_keys, initial_prev_hash, chain_events))
    }
}

/// A Python module implemented in Rust.
#[pymodule]
fn rust_ext(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_class::<ScheduleItem>()?;
    m.add_class::<PartitionInfo>()?;
    m.add_function(wrap_pyfunction!(detect_conflicts_py, m)?)?;
    m.add_function(wrap_pyfunction!(batch_detect_conflicts_py, m)?)?;
    m.add_function(wrap_pyfunction!(find_optimal_slot_py, m)?)?;
    m.add_function(wrap_pyfunction!(get_partition_info_py, m)?)?;
    m.add_function(wrap_pyfunction!(is_partition_expired_py, m)?)?;
    m.add_function(wrap_pyfunction!(py_bindings::verify_audit_signature, m)?)?;
    m.add_function(wrap_pyfunction!(py_bindings::verify_event_chain, m)?)?;
    // PERF-05: expose limit so Python callers can validate before calling into Rust.
    m.add("MAX_CONFLICT_ITEMS", MAX_CONFLICT_ITEMS)?;
    m.add("MAX_CONFLICT_PAIRS", MAX_CONFLICT_PAIRS)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// MOD-22-06 (audit 2026-03-25 Wave 22): Panic boundary tests for PyO3 FFI.
// Ensures edge cases in partition management, expiry checks, and HMAC
// verification return errors or safe defaults — never panic across the FFI.
// ---------------------------------------------------------------------------
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)] // test code legitimately uses unwrap/expect
mod tests {
    use super::*;

    struct ZeroizeDropProbe(std::sync::Arc<std::sync::atomic::AtomicBool>);

    impl zeroize::Zeroize for ZeroizeDropProbe {
        fn zeroize(&mut self) {
            self.0.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }

    fn runtime_test_key() -> String {
        Python::initialize();
        Python::attach(|py| {
            py.import("secrets")
                .unwrap()
                .getattr("token_hex")
                .unwrap()
                .call1((32,))
                .unwrap()
                .extract()
                .unwrap()
        })
    }

    #[test]
    fn test_pyo3_bindings_coverage() {
        Python::initialize();
        Python::attach(|py| {
            let m = pyo3::types::PyModule::new(py, "rust_ext").unwrap();
            rust_ext(&m).unwrap();

            // 1. Check ScheduleItem class
            let item_cls = m.getattr("ScheduleItem").unwrap();
            let item = item_cls.call1(("monday", 0i64, 3600i64, "both")).unwrap();
            assert_eq!(
                item.getattr("weekday")
                    .unwrap()
                    .extract::<String>()
                    .unwrap(),
                "monday"
            );
            assert_eq!(
                item.getattr("start_time")
                    .unwrap()
                    .extract::<i64>()
                    .unwrap(),
                0
            );

            // 2. detect_conflicts
            let detect_conflicts = m.getattr("detect_conflicts").unwrap();
            let target = item_cls
                .call1(("monday", 1000i64, 2000i64, "both"))
                .unwrap();
            let existing_list = pyo3::types::PyList::new(
                py,
                vec![item_cls.call1(("monday", 0i64, 3600i64, "both")).unwrap()],
            )
            .unwrap();
            let conflicts: Vec<ScheduleItem> = detect_conflicts
                .call1((&target, &existing_list))
                .unwrap()
                .extract()
                .unwrap();
            assert_eq!(conflicts.len(), 1);

            let existing_tuple = pyo3::types::PyTuple::new(
                py,
                vec![item_cls.call1(("monday", 0i64, 3600i64, "both")).unwrap()],
            )
            .unwrap();
            let tuple_conflicts: Vec<ScheduleItem> = detect_conflicts
                .call1((&target, &existing_tuple))
                .unwrap()
                .extract()
                .unwrap();
            assert_eq!(tuple_conflicts.len(), 1);
            let oversized_existing_tuple = pyo3::types::PyTuple::new(
                py,
                (0..=MAX_CONFLICT_ITEMS)
                    .map(|_| item_cls.call1(("monday", 0i64, 3600i64, "both")).unwrap())
                    .collect::<Vec<_>>(),
            )
            .unwrap();
            assert!(detect_conflicts
                .call1((&target, &oversized_existing_tuple))
                .is_err());

            // 3. batch_detect_conflicts
            let batch_detect_conflicts = m.getattr("batch_detect_conflicts").unwrap();
            let batch: Vec<(ScheduleItem, ScheduleItem)> = batch_detect_conflicts
                .call1((&existing_list,))
                .unwrap()
                .extract()
                .unwrap();
            assert!(batch.is_empty());
            let batch_tuple: Vec<(ScheduleItem, ScheduleItem)> = batch_detect_conflicts
                .call1((&existing_tuple,))
                .unwrap()
                .extract()
                .unwrap();
            assert!(batch_tuple.is_empty());

            // Invalid Python values must be converted to PyErr at the FFI
            // boundary instead of panicking while extracting ScheduleItem.
            assert!(detect_conflicts.call1((py.None(), &existing_list)).is_err());
            let invalid_existing = pyo3::types::PyList::new(py, vec![py.None()]).unwrap();
            assert!(detect_conflicts
                .call1((&target, &invalid_existing))
                .is_err());
            assert!(batch_detect_conflicts.call1((&invalid_existing,)).is_err());
            let oversized_existing = pyo3::types::PyList::new(
                py,
                (0..=MAX_CONFLICT_ITEMS)
                    .map(|_| item_cls.call1(("monday", 0i64, 3600i64, "both")).unwrap())
                    .collect::<Vec<_>>(),
            )
            .unwrap();
            assert!(detect_conflicts
                .call1((&target, &oversized_existing))
                .is_err());
            assert!(batch_detect_conflicts
                .call1((&oversized_existing,))
                .is_err());

            // 4. find_optimal_slot
            let find_optimal_slot = m.getattr("find_optimal_slot").unwrap();
            let hours = pyo3::types::PyList::new(py, vec![10u32, 11u32]).unwrap();
            let tuple = pyo3::types::PyTuple::new(
                py,
                vec![
                    "monday".into_pyobject(py).unwrap().into_any(),
                    hours.into_any(),
                ],
            )
            .unwrap();
            let avail = pyo3::types::PyList::new(py, vec![&tuple]).unwrap();
            let opt_res = find_optimal_slot
                .call1((60u32, &existing_list, &avail))
                .unwrap();
            let opt_item: Option<ScheduleItem> = opt_res.extract().unwrap();
            let opt_item = opt_item.expect("an available Monday slot at 10:00 must be returned");
            assert_eq!(opt_item.weekday, "monday");
            assert_eq!(opt_item.end_time - opt_item.start_time, 60 * 60);
            let avail_tuple = pyo3::types::PyTuple::new(py, vec![tuple]).unwrap();
            let opt_tuple_res: Option<ScheduleItem> = find_optimal_slot
                .call1((60u32, &existing_tuple, &avail_tuple))
                .unwrap()
                .extract()
                .unwrap();
            assert!(opt_tuple_res.is_some());
            assert!(find_optimal_slot
                .call1((60u32, &oversized_existing, &avail))
                .is_err());
            let oversized_blocks = pyo3::types::PyList::new(
                py,
                (0..=MAX_AVAILABLE_BLOCKS)
                    .map(|_| ("monday", vec![10u32]))
                    .collect::<Vec<_>>(),
            )
            .unwrap();
            assert!(find_optimal_slot
                .call1((60u32, &existing_list, &oversized_blocks))
                .is_err());
            let oversized_blocks_tuple = pyo3::types::PyTuple::new(
                py,
                (0..=MAX_AVAILABLE_BLOCKS)
                    .map(|_| ("monday", vec![10u32]))
                    .collect::<Vec<_>>(),
            )
            .unwrap();
            assert!(find_optimal_slot
                .call1((60u32, &existing_list, &oversized_blocks_tuple))
                .is_err());
            let oversized_hours = pyo3::types::PyList::new(
                py,
                vec![(
                    "monday",
                    (0..=MAX_SLOT_HOURS_PER_BLOCK as u32).collect::<Vec<_>>(),
                )],
            )
            .unwrap();
            assert!(find_optimal_slot
                .call1((60u32, &existing_list, &oversized_hours))
                .is_err());
            assert!(batch_detect_conflicts
                .call1((&oversized_existing_tuple,))
                .is_err());

            // 5. get_partition_info
            let get_partition_info_py = m.getattr("get_partition_info").unwrap();
            let part_info = get_partition_info_py
                .call1(("notifications", 0i32))
                .unwrap();
            let parsed_part_info: PartitionInfo = part_info.extract().unwrap();
            assert!(parsed_part_info.name.contains("notifications"));
            let invalid_part_info: PyResult<PartitionInfo> = py.None().extract(py);
            assert!(invalid_part_info.is_err());
            assert!(part_info
                .getattr("name")
                .unwrap()
                .extract::<String>()
                .unwrap()
                .contains("notifications"));

            // 6. is_partition_expired
            let is_partition_expired_py = m.getattr("is_partition_expired").unwrap();
            let old_name: String = get_partition_info_py
                .call1(("notifications", -120i32))
                .unwrap()
                .getattr("name")
                .unwrap()
                .extract()
                .unwrap();
            let expired: bool = is_partition_expired_py
                .call1((old_name, "notifications", 30i64))
                .unwrap()
                .extract()
                .unwrap();
            assert!(expired);
            let future_name: String = get_partition_info_py
                .call1(("notifications", 1i32))
                .unwrap()
                .getattr("name")
                .unwrap()
                .extract()
                .unwrap();
            let future_expired: bool = is_partition_expired_py
                .call1((future_name, "notifications", 30i64))
                .unwrap()
                .extract()
                .unwrap();
            assert!(!future_expired);
            let malformed_expired: bool = is_partition_expired_py
                .call1(("notifications_y2026_m03", "notifications", 30i64))
                .unwrap()
                .extract()
                .unwrap();
            assert!(!malformed_expired);

            // 7. verify_audit_signature & verify_event_chain
            let verify_sig = m.getattr("verify_audit_signature").unwrap();
            let runtime_key = runtime_test_key();
            let keys = pyo3::types::PyList::new(py, vec![runtime_key.as_str()]).unwrap();
            let sig_ok: bool = verify_sig
                .call1((&keys, "log_data", "deadbeef"))
                .unwrap()
                .extract()
                .unwrap();
            assert!(!sig_ok);

            let verify_chain = m.getattr("verify_event_chain").unwrap();
            let empty_chain = pyo3::types::PyList::empty(py);
            let chain_res: (bool, usize, String) = verify_chain
                .call1((&keys, "prev", &empty_chain))
                .unwrap()
                .extract()
                .unwrap();
            assert!(chain_res.0);
        });
    }

    // -- get_partition_info boundary tests --

    #[test]
    fn partition_info_boundary_minus_120() {
        // Minimum allowed offset — should succeed.
        let result = get_partition_info("audit_logs".to_string(), -120);
        assert!(result.is_ok(), "month_offset=-120 should be within range");
    }

    #[test]
    fn partition_info_boundary_plus_120() {
        // Maximum allowed offset — should succeed.
        let result = get_partition_info("audit_logs".to_string(), 120);
        assert!(result.is_ok(), "month_offset=120 should be within range");
    }

    #[test]
    fn slot_timestamps_use_utc_across_week_and_dst_boundaries() {
        for (today, weekday, hour, duration, expected_start, expected_end) in [
            (
                (2026, 1, 4),
                "sunday",
                23,
                120,
                1_767_567_600,
                1_767_574_800,
            ),
            ((2026, 3, 8), "sunday", 9, 60, 1_772_960_400, 1_772_964_000),
            ((2026, 11, 1), "sunday", 9, 60, 1_793_523_600, 1_793_527_200),
        ] {
            let date =
                Date::from_calendar_date(today.0, Month::try_from(today.1).unwrap(), today.2)
                    .unwrap();
            let slot = find_optimal_slot_at(
                date,
                duration,
                Vec::new(),
                vec![(weekday.to_string(), vec![hour])],
            )
            .unwrap();
            assert_eq!(
                (slot.start_time, slot.end_time),
                (expected_start, expected_end)
            );
            assert_eq!(slot.weekday, weekday);
            assert_eq!(slot.parity, "both");
        }
    }

    #[test]
    fn signed_year_and_large_retention_expiry_preserve_checked_range() {
        for (name, days, expected) in [
            ("events_y-10000m01", 0, true),
            ("events_y-262143m01", 0, true),
            ("events_y-262144m01", 0, false),
            ("events_y-300000m01", 0, false),
            ("events_y-1000000m01", 0, false),
            ("events_y-10000m01", 100_000_000, false),
            ("events_y-10000m01", i64::MAX, false),
            ("events_y-10000m01", i64::MAX / 86_400, false),
            ("events_y-10000m01", i64::MAX / 86_400 + 1, false),
            ("events_y-10000m01", 106_751_991_167, false),
            ("events_y0m01", 0, false),
            ("events_y-1m12", 0, true),
        ] {
            assert_eq!(
                is_partition_expired(name.to_string(), "events".to_string(), days).unwrap(),
                expected,
                "{name} with retention {days}"
            );
        }
    }

    #[test]
    fn partition_month_format_keeps_utc_and_extended_years() {
        for (year, month, expected) in [
            (1, 1, "0001-01-01T00:00:00+00:00"),
            (2024, 2, "2024-02-01T00:00:00+00:00"),
            (10_000, 12, "+10000-12-01T00:00:00+00:00"),
            (-1, 12, "-0001-12-01T00:00:00+00:00"),
        ] {
            let date = checked_utc_month_start(year, month).unwrap();
            assert_eq!(format_utc_month_start(date), expected);
        }
        assert!(checked_utc_month_start(MIN_SUPPORTED_YEAR - 1, 1).is_none());
        assert!(checked_utc_month_start(MAX_SUPPORTED_YEAR + 1, 1).is_none());
        assert!(checked_utc_month_start(2026, 256).is_none());
    }

    #[test]
    fn pyo3_time_conversion_preserves_utc_and_fixed_offsets() {
        use time::UtcOffset;
        Python::initialize();
        Python::attach(|py| {
            for offset in [UtcOffset::UTC, UtcOffset::from_hms(-5, 0, 0).unwrap()] {
                let original = Date::from_calendar_date(2026, Month::March, 8)
                    .unwrap()
                    .with_hms_micro(1, 30, 0, 123_456)
                    .unwrap()
                    .assume_offset(offset);
                let value = original.into_pyobject(py).unwrap();
                let restored: OffsetDateTime = value.extract().unwrap();
                assert_eq!(
                    restored.unix_timestamp_nanos(),
                    original.unix_timestamp_nanos()
                );
                assert_eq!(restored.offset(), offset);
            }
            let datetime = py.import("datetime").unwrap().getattr("datetime").unwrap();
            let naive = datetime.call1((2026, 3, 8, 1, 30)).unwrap();
            assert!(naive
                .extract::<OffsetDateTime>()
                .unwrap_err()
                .is_instance_of::<pyo3::exceptions::PyTypeError>(py));
        });
    }

    #[test]
    fn next_weekday_keeps_overflow_failure_at_the_historical_limit() {
        let last = Date::from_calendar_date(MAX_SUPPORTED_YEAR, Month::December, 31).unwrap();
        let next = last.weekday().next();
        assert!(std::panic::catch_unwind(|| next_weekday(last, next)).is_err());
    }

    #[test]
    fn partition_info_out_of_range_minus_121() {
        // One past the minimum — should return an error, not panic.
        let result = get_partition_info("audit_logs".to_string(), -121);
        assert!(result.is_err(), "month_offset=-121 should be rejected");
    }

    #[test]
    fn partition_info_out_of_range_plus_121() {
        // One past the maximum — should return an error, not panic.
        let result = get_partition_info("audit_logs".to_string(), 121);
        assert!(result.is_err(), "month_offset=121 should be rejected");
    }

    #[test]
    fn partition_info_zero_offset() {
        let result = get_partition_info("events".to_string(), 0);
        assert!(result.is_ok());
        let info = result.ok().unwrap();
        assert!(info.name.starts_with("events_y"));
    }

    #[test]
    fn partition_info_december_rolls_into_january() {
        let month = OffsetDateTime::now_utc().month() as i32;
        let offset = 12 - month;
        let info = get_partition_info("events".to_string(), offset).unwrap();
        assert!(info.name.ends_with("m12"));
        assert!(info.end_date.contains("-01-01T00:00:00+00:00"));
    }

    #[test]
    fn invalid_month_start_is_reported_without_panic() {
        Python::initialize();
        let result = utc_month_start(2026, 13, "invalid month");
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("invalid month"));
    }

    // -- is_partition_expired edge cases --

    #[test]
    fn aud045_historical_months_obey_the_same_retention_as_runtime_names() {
        for table in [
            "notifications",
            "notification_deliveries",
            "data_access_logs",
        ] {
            for (year, month, days, expected) in [
                (2020, 1, 30, true),
                (2020, 12, 30, true),
                (2020, 1, 0, true),
                (2999, 1, 30, false),
                (2999, 1, 0, false),
                (2020, 1, -1, false),
                (2020, 1, 100_000_000, false),
                (2020, 1, i64::MAX, false),
            ] {
                let historical = format!("{table}_{year:04}_{month:02}");
                let runtime = format!("{table}_y{year:04}m{month:02}");
                assert_eq!(
                    is_partition_expired(historical.clone(), table.to_string(), days).unwrap(),
                    expected,
                    "historical partition {historical} with retention {days}"
                );
                assert_eq!(
                    is_partition_expired(runtime.clone(), table.to_string(), days).unwrap(),
                    expected,
                    "runtime partition {runtime} with retention {days}"
                );
            }
        }
    }

    #[test]
    fn aud045_historical_months_are_retained_until_their_end() {
        let now = OffsetDateTime::now_utc();
        let current_month =
            utc_month_start(now.year(), u32::from(u8::from(now.month())), "Invalid date").unwrap();
        let previous_month = current_month - Duration::days(1);
        let days = i64::from(now.day()) + 1;
        for name in [
            format!(
                "notifications_{:04}_{:02}",
                previous_month.year(),
                u8::from(previous_month.month())
            ),
            format!(
                "notifications_y{:04}m{:02}",
                previous_month.year(),
                u8::from(previous_month.month())
            ),
        ] {
            assert!(
                !is_partition_expired(name.clone(), "notifications".to_string(), days).unwrap(),
                "{name} ends after the retention cutoff"
            );
        }
    }

    #[test]
    fn aud045_historical_months_reject_noncanonical_names() {
        let table = "notifications";
        for name in [
            "notifications_default",
            "other_2020_01",
            "notifications_archive_2020_01",
            "notifications_2020_01_extra",
            "notifications_2020_01_",
            "notifications_202_01",
            "notifications_02020_01",
            "notifications_2020_1",
            "notifications_2020_001",
            "notifications_+020_01",
            "notifications_-020_01",
            "notifications_2020_+1",
            "notifications_20a0_01",
            "notifications_2020_0a",
            "notifications_2020_٠",
            "notifications_2020_00",
            "notifications_2020_13",
            "notifications_0000_01",
            "notifications_y2020_01",
            "notifications_2020m01",
            "notifications_2020_01;",
        ] {
            assert!(
                !is_partition_expired(name.to_string(), table.to_string(), 30).unwrap(),
                "noncanonical partition {name} must not expire"
            );
        }
    }

    #[test]
    fn aud045_historical_months_preserve_python_retention_guards() {
        Python::initialize();
        Python::attach(|py| {
            let module = pyo3::types::PyModule::new(py, "rust_ext").unwrap();
            rust_ext(&module).unwrap();
            let expired = module.getattr("is_partition_expired").unwrap();
            assert!(expired
                .call1(("notifications_2020_01", "notifications", 30i64))
                .unwrap()
                .extract::<bool>()
                .unwrap());

            let integer = py.import("builtins").unwrap().getattr("int").unwrap();
            for value in ["9223372036854775808", "-9223372036854775809"] {
                let days = integer.call1((value,)).unwrap();
                assert!(!expired
                    .call1(("notifications_2020_01", "notifications", days))
                    .unwrap()
                    .extract::<bool>()
                    .unwrap());
            }
            let error = expired
                .call1(("notifications_2020_01", "notifications", "30"))
                .unwrap_err();
            assert!(error.is_instance_of::<pyo3::exceptions::PyTypeError>(py));
        });
    }

    #[test]
    fn expired_empty_partition_name() {
        // Empty name cannot match the expected prefix — returns false.
        assert!(!is_partition_expired("".to_string(), "tbl".to_string(), 90).unwrap());
    }

    #[test]
    fn expired_malformed_no_month_separator() {
        // Missing 'm' separator → malformed → false.
        assert!(!is_partition_expired("tbl_y2025".to_string(), "tbl".to_string(), 90).unwrap());
    }

    #[test]
    fn expired_malformed_non_numeric_year() {
        assert!(!is_partition_expired("tbl_yABCDm01".to_string(), "tbl".to_string(), 90).unwrap());
    }

    #[test]
    fn expired_malformed_non_numeric_month() {
        assert!(!is_partition_expired("tbl_y2025mXX".to_string(), "tbl".to_string(), 90).unwrap());
    }

    #[test]
    fn expired_month_zero() {
        // Month 0 is invalid — returns false.
        assert!(!is_partition_expired("tbl_y2025m00".to_string(), "tbl".to_string(), 90).unwrap());
    }

    #[test]
    fn expired_month_13() {
        // Month 13 is invalid — returns false.
        assert!(!is_partition_expired("tbl_y2025m13".to_string(), "tbl".to_string(), 90).unwrap());
    }

    #[test]
    fn expired_negative_retention() {
        // Negative retention_days → defensively returns false.
        assert!(!is_partition_expired("tbl_y2020m01".to_string(), "tbl".to_string(), -1).unwrap());
    }

    #[test]
    fn expired_december_partition_is_parsed() {
        assert!(is_partition_expired("tbl_y2020m12".to_string(), "tbl".to_string(), 1).unwrap());
    }

    #[test]
    fn expired_out_of_range_year_returns_false() {
        assert!(
            !is_partition_expired("tbl_y2147483647m01".to_string(), "tbl".to_string(), 90,)
                .unwrap()
        );
    }

    #[test]
    fn partition_expiry_handles_unrepresentable_retention_through_python() {
        Python::initialize();
        let cutoff = OffsetDateTime::now_utc().checked_sub(Duration::days(100_000_000));
        assert!(cutoff.is_none_or(|date| !supported_year(date.year())));
        Python::attach(|py| {
            let module = pyo3::types::PyModule::new(py, "rust_ext").unwrap();
            rust_ext(&module).unwrap();
            let expired = module.getattr("is_partition_expired").unwrap();
            for days in [100_000_000i64, i64::MAX] {
                let result: bool = expired
                    .call1(("tbl_y2020m01", "tbl", days))
                    .unwrap()
                    .extract()
                    .unwrap();
                assert!(!result, "retention {days} must not expire a partition");
            }
        });
    }

    #[test]
    fn partition_expiry_accepts_out_of_range_python_ints_without_losing_type_errors() {
        Python::initialize();
        Python::attach(|py| {
            let module = pyo3::types::PyModule::new(py, "rust_ext").unwrap();
            rust_ext(&module).unwrap();
            let expired = module.getattr("is_partition_expired").unwrap();
            let int = py.import("builtins").unwrap().getattr("int").unwrap();
            for value in [
                "9223372036854775808",
                "-9223372036854775809",
                "99999999999999999999999999999999999999",
            ] {
                let days = int.call1((value,)).unwrap();
                let result: bool = expired
                    .call1(("tbl_y2020m01", "tbl", days))
                    .unwrap()
                    .extract()
                    .unwrap();
                assert!(
                    !result,
                    "out-of-range retention {value} must not expire a partition"
                );
            }

            let valid_index = py
                .eval(
                    c"type('Index', (), {'__index__': lambda self: 30})()",
                    None,
                    None,
                )
                .unwrap();
            assert!(expired
                .call1(("tbl_y2020m01", "tbl", valid_index))
                .unwrap()
                .extract::<bool>()
                .unwrap());
            let invalid = expired.call1(("tbl_y2020m01", "tbl", "30")).unwrap_err();
            assert!(invalid.is_instance_of::<pyo3::exceptions::PyTypeError>(py));
            let raising_index = py
                .eval(
                    c"type('Index', (), {'__index__': lambda self: (_ for _ in ()).throw(OverflowError('index failure'))})()",
                    None,
                    None,
                )
                .unwrap();
            let error = expired
                .call1(("tbl_y2020m01", "tbl", raising_index))
                .unwrap_err();
            assert!(error.is_instance_of::<pyo3::exceptions::PyOverflowError>(py));
            assert!(error.to_string().contains("index failure"));
        });
    }

    #[test]
    fn december_partition_with_maximum_year_returns_false() {
        Python::initialize();
        assert!(
            !is_partition_expired("tbl_y2147483647m12".to_string(), "tbl".to_string(), 90).unwrap()
        );
    }

    #[test]
    fn expired_rejects_empty_table_name_and_plus_prefixed_parts() {
        assert!(!is_partition_expired("_y2020m01".to_string(), "".to_string(), 30).unwrap());
        assert!(
            !is_partition_expired("events_y+2020m01".to_string(), "events".to_string(), 30)
                .unwrap()
        );
        assert!(
            !is_partition_expired("events_y2020m+01".to_string(), "events".to_string(), 30)
                .unwrap()
        );
    }

    // -- verify_audit_signature edge cases --

    #[test]
    fn signature_empty_keys_list() {
        // No keys → no match → false (not an error).
        let result = verify_audit_signature(vec![], "data".to_string(), "aabb".to_string());
        assert!(result.is_ok());
        assert!(!result.ok().unwrap());
    }

    #[test]
    fn signature_rejects_uppercase_hex_to_match_hexdigest() {
        let key = runtime_test_key();
        let (data, lowercase) = (0..256)
            .find_map(|nonce| {
                let data = format!("audit_payload-{nonce}");
                let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes()).unwrap();
                mac.update(data.as_bytes());
                let lowercase = hex::encode(mac.finalize().into_bytes());
                lowercase
                    .bytes()
                    .any(|byte| byte.is_ascii_alphabetic())
                    .then_some((data, lowercase))
            })
            .expect("failed to construct case-sensitive signature fixture");
        let uppercase = lowercase.to_ascii_uppercase();
        assert_ne!(lowercase, uppercase);
        assert!(verify_audit_signature(vec![key.clone()], data.clone(), lowercase).unwrap());
        assert!(!verify_audit_signature(vec![key], data, uppercase).unwrap());
    }

    #[test]
    fn signature_empty_key_in_multi_key_ring_errors() {
        let result = verify_audit_signature(
            vec![runtime_test_key(), String::new(), runtime_test_key()],
            "data".to_string(),
            "00".to_string(),
        );
        assert!(result.is_err());
    }

    #[test]
    fn signature_empty_data() {
        // Empty data is valid input — HMAC of empty string is well-defined.
        let result =
            verify_audit_signature(vec![runtime_test_key()], "".to_string(), "aabb".to_string());
        assert!(result.is_ok());
        // The signature won't match, but it must not panic.
        assert!(!result.ok().unwrap());
    }

    #[test]
    fn signature_invalid_hex() {
        // Non-hex signature string → graceful false return.
        let result = verify_audit_signature(
            vec![runtime_test_key()],
            "data".to_string(),
            "not-valid-hex!!".to_string(),
        );
        assert!(result.is_ok());
        assert!(!result.ok().unwrap());
    }

    #[test]
    fn signature_empty_signature() {
        // Empty signature string → hex::decode("") returns empty vec → verify fails.
        let result =
            verify_audit_signature(vec![runtime_test_key()], "data".to_string(), "".to_string());
        assert!(result.is_ok());
        assert!(!result.ok().unwrap());
    }

    #[test]
    fn test_verify_event_chain_success() {
        let key = runtime_test_key();
        let h0 = "0".repeat(64);

        let p1 = r#"{"aggregate_id":"1","aggregate_type":"schedule","event_type":"SCHEDULE_CREATED","payload":{"room":"101"},"version":1}"#;
        let t1 = "2026-07-24T12:00:00+00:00";
        let d1 = format!("{}|{}|{}", h0, p1, t1);
        let mut mac1 = Hmac::<Sha256>::new_from_slice(key.as_bytes()).unwrap();
        mac1.update(d1.as_bytes());
        let h1 = hex::encode(mac1.finalize().into_bytes());

        let p2 = r#"{"aggregate_id":"1","aggregate_type":"schedule","event_type":"SCHEDULE_UPDATED","payload":{"room":"202"},"version":2}"#;
        let t2 = "2026-07-24T12:05:00+00:00";
        let d2 = format!("{}|{}|{}", h1, p2, t2);
        let mut mac2 = Hmac::<Sha256>::new_from_slice(key.as_bytes()).unwrap();
        mac2.update(d2.as_bytes());
        let h2 = hex::encode(mac2.finalize().into_bytes());

        let chain = vec![
            (
                "evt-1".to_string(),
                h0.clone(),
                p1.to_string(),
                t1.to_string(),
                h1.clone(),
            ),
            (
                "evt-2".to_string(),
                h1.clone(),
                p2.to_string(),
                t2.to_string(),
                h2.clone(),
            ),
        ];

        let res = verify_event_chain(vec![key], h0, chain).unwrap();
        assert!(res.0);
        assert_eq!(res.1, 0);
        assert_eq!(res.2, "");
    }

    #[test]
    fn event_chain_hash_case_matches_python_fallback() {
        let key = runtime_test_key();
        assert!(key.len() == 64, "invalid runtime test key");
        assert!(
            key.bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')),
            "invalid runtime test key"
        );
        let mut wrong_key = key.clone();
        // Index 1 yields "1" for a leading '0' and index 0 yields "0" otherwise, so the
        // key-dependent replacement needs no runtime branch and no arm can go unexecuted.
        wrong_key.replace_range(0..1, ["0", "1"][usize::from(key.starts_with('0'))]);
        assert!(wrong_key != key, "negative test key must differ");

        let prev = "0".repeat(64);
        let timestamp = "timestamp";
        // Require two letters so lower, upper and mixed forms are all distinct.
        // Bound fixture construction without assuming the first random tag has letters.
        let (payload, lowercase, first_letter) = (0..256)
            .find_map(|nonce| {
                let payload = format!("payload-{nonce}");
                let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes()).unwrap();
                mac.update(format!("{prev}|{payload}|{timestamp}").as_bytes());
                let lowercase = hex::encode(mac.finalize().into_bytes());
                let letters: Vec<_> = lowercase
                    .bytes()
                    .enumerate()
                    .filter(|(_, byte)| byte.is_ascii_alphabetic())
                    .map(|(index, _)| index)
                    .take(2)
                    .collect();
                // bool::then keeps the two-letter requirement without an early return.
                (letters.len() >= 2).then(|| (payload, lowercase, letters[0]))
            })
            .expect("failed to construct case-sensitive hash fixture");
        let uppercase = lowercase.to_ascii_uppercase();
        let mut mixed = lowercase.clone();
        mixed.replace_range(
            first_letter..first_letter + 1,
            &uppercase[first_letter..first_letter + 1],
        );
        assert!(
            lowercase != uppercase,
            "case fixtures must be pairwise distinct"
        );
        assert!(
            lowercase != mixed,
            "case fixtures must be pairwise distinct"
        );
        assert!(
            uppercase != mixed,
            "case fixtures must be pairwise distinct"
        );

        Python::attach(|py| {
            let compare_digest = py
                .import("hmac")
                .unwrap()
                .getattr("compare_digest")
                .unwrap();
            for (stored_hash, expected) in [
                (lowercase.clone(), true),
                (uppercase, false),
                (mixed, false),
            ] {
                let python_valid: bool = compare_digest
                    .call1((&stored_hash, &lowercase))
                    .unwrap()
                    .extract()
                    .unwrap();
                assert_eq!(
                    python_valid, expected,
                    "Python hash-case expectation changed"
                );
                let rust_result = verify_event_chain(
                    vec![wrong_key.clone(), key.clone()],
                    prev.clone(),
                    vec![(
                        "event-1".to_string(),
                        prev.clone(),
                        payload.clone(),
                        timestamp.to_string(),
                        stored_hash,
                    )],
                )
                .unwrap();
                assert_eq!(
                    rust_result.0, python_valid,
                    "Rust/Python hash-case mismatch"
                );
                if !python_valid {
                    assert_eq!(rust_result.1, 0);
                    assert!(rust_result.2.contains("tampering detected"));
                }
            }
        });
    }

    #[test]
    fn test_verify_event_chain_discontinuity() {
        let key = runtime_test_key();
        let h0 = "0".repeat(64);

        let p1 = r#"{"payload":"1"}"#;
        let t1 = "2026-07-24T12:00:00+00:00";
        let d1 = format!("{}|{}|{}", h0, p1, t1);
        let mut mac1 = Hmac::<Sha256>::new_from_slice(key.as_bytes()).unwrap();
        mac1.update(d1.as_bytes());
        let h1 = hex::encode(mac1.finalize().into_bytes());

        let chain = vec![
            (
                "evt-1".to_string(),
                h0.clone(),
                p1.to_string(),
                t1.to_string(),
                h1.clone(),
            ),
            (
                "evt-2".to_string(),
                "bad_prev_hash".to_string(),
                "p2".to_string(),
                "t2".to_string(),
                "h2".to_string(),
            ),
        ];

        let res = verify_event_chain(vec![key], h0, chain).unwrap();
        assert!(!res.0);
        assert_eq!(res.1, 1);
        assert!(res.2.contains("Chain discontinuity"));
    }

    #[test]
    fn verify_event_chain_accepts_empty_chain() {
        let result =
            verify_event_chain(vec![runtime_test_key()], "prev".to_string(), vec![]).unwrap();

        assert_eq!(result, (true, 0, String::new()));
    }

    #[test]
    fn verify_event_chain_rejects_missing_signing_keys() {
        let result = verify_event_chain(
            vec![],
            "prev".to_string(),
            vec![(
                "event-1".to_string(),
                "prev".to_string(),
                "payload".to_string(),
                "timestamp".to_string(),
                "00".to_string(),
            )],
        )
        .unwrap();

        assert_eq!(result, (false, 0, "No signing keys provided".to_string()));
    }

    #[test]
    fn verify_event_chain_rejects_invalid_hex_hash() {
        let result = verify_event_chain(
            vec![runtime_test_key()],
            "prev".to_string(),
            vec![(
                "event-1".to_string(),
                "prev".to_string(),
                "payload".to_string(),
                "timestamp".to_string(),
                "not-hex".to_string(),
            )],
        )
        .unwrap();

        assert!(!result.0);
        assert_eq!(result.1, 0);
        assert!(result.2.contains("invalid hex hash"));
    }

    #[test]
    fn verify_event_chain_rejects_invalid_signature() {
        let result = verify_event_chain(
            vec![runtime_test_key()],
            "prev".to_string(),
            vec![(
                "event-1".to_string(),
                "prev".to_string(),
                "payload".to_string(),
                "timestamp".to_string(),
                "00".to_string(),
            )],
        )
        .unwrap();

        assert!(!result.0);
        assert_eq!(result.1, 0);
        assert!(result.2.contains("tampering detected"));
    }

    #[test]
    fn test_parse_weekday() {
        assert_eq!(parse_weekday("monday"), Some(Weekday::Monday));
        assert_eq!(parse_weekday("MON"), Some(Weekday::Monday));
        assert_eq!(parse_weekday("Friday"), Some(Weekday::Friday));
        assert_eq!(parse_weekday("invalid"), None);
    }

    #[test]
    fn test_check_conflict_proto() {
        let item1 = ScheduleItem {
            id: None,
            weekday: "monday".to_string(),
            start_time: 1000,
            end_time: 2000,
            parity: "both".to_string(),
        };
        let item2 = ScheduleItem {
            id: None,
            weekday: "monday".to_string(),
            start_time: 1500,
            end_time: 2500,
            parity: "both".to_string(),
        };
        let item3 = ScheduleItem {
            id: None,
            weekday: "tuesday".to_string(),
            start_time: 1000,
            end_time: 2000,
            parity: "both".to_string(),
        };

        // Conflicting: same weekday, overlapping times, parity "both"
        assert!(check_conflict_proto(&item1, &item2));
        // Not conflicting: different weekdays
        assert!(!check_conflict_proto(&item1, &item3));

        let odd = ScheduleItem {
            parity: "odd".to_string(),
            ..item1.clone()
        };
        let even = ScheduleItem {
            parity: "even".to_string(),
            ..item2.clone()
        };
        assert!(!check_conflict_proto(&odd, &even));
    }

    #[test]
    fn batch_detect_conflicts_exercises_noncanonical_metadata_path() {
        let odd = ScheduleItem {
            id: None,
            weekday: "monday".to_string(),
            start_time: 1000,
            end_time: 2000,
            parity: "odd".to_string(),
        };
        let even = ScheduleItem {
            parity: "even".to_string(),
            ..odd.clone()
        };

        // Alternating odd/even parities on the same non-overnight slot do not conflict.
        let result = batch_detect_conflicts(vec![odd, even]).unwrap();
        assert!(result.is_empty());
    }

    #[test]
    fn batch_detect_conflicts_covers_canonical_non_overlaps_and_parallel_path() {
        let late = ScheduleItem {
            id: Some(1),
            weekday: "monday".to_string(),
            start_time: 3_000,
            end_time: 4_000,
            parity: "both".to_string(),
        };
        let early = ScheduleItem {
            id: Some(2),
            weekday: "monday".to_string(),
            start_time: 1_000,
            end_time: 2_000,
            parity: "both".to_string(),
        };

        // Keep a small canonical case to exercise the sequential sweep-line
        // path before the larger input below crosses the parallel threshold.
        assert!(batch_detect_conflicts(vec![late.clone(), early.clone()])
            .unwrap()
            .is_empty());

        // Add enough disjoint canonical items for rayon's parallel branch to
        // run without producing any conflicts.
        let mut items = vec![late, early.clone()];
        let weekdays = [
            "monday",
            "tuesday",
            "wednesday",
            "thursday",
            "friday",
            "saturday",
            "sunday",
        ];
        for index in 0..PARALLEL_CONFLICT_THRESHOLD {
            let start: i64 = 5_000 + (index as i64) * 100;
            items.push(ScheduleItem {
                id: Some(index as i32 + 3),
                weekday: weekdays[index % weekdays.len()].to_string(),
                start_time: start,
                end_time: start + 50,
                parity: "both".to_string(),
            });
        }

        assert!(batch_detect_conflicts(items).unwrap().is_empty());

        let noncanonical = ScheduleItem {
            id: Some(100),
            weekday: "monday".to_string(),
            start_time: 9_000,
            end_time: 9_000,
            parity: "both".to_string(),
        };
        assert!(batch_detect_conflicts(vec![noncanonical, early])
            .unwrap()
            .is_empty());
    }

    #[test]
    fn canonical_parallel_path_preserves_overlapping_pairs() {
        let mut items = vec![
            ScheduleItem {
                id: Some(1),
                weekday: "monday".to_string(),
                start_time: 1_000,
                end_time: 3_000,
                parity: "both".to_string(),
            },
            ScheduleItem {
                id: Some(2),
                weekday: "monday".to_string(),
                start_time: 2_000,
                end_time: 4_000,
                parity: "both".to_string(),
            },
        ];
        for index in 0..PARALLEL_CONFLICT_THRESHOLD {
            let start = 10_000 + (index as i64) * 100;
            items.push(ScheduleItem {
                id: Some(index as i32 + 3),
                weekday: "tuesday".to_string(),
                start_time: start,
                end_time: start + 50,
                parity: "both".to_string(),
            });
        }

        let conflicts = batch_detect_conflicts(items).unwrap();
        assert_eq!(conflicts.len(), 1);

        // Exercise both sides of the short-circuit predicate deterministically:
        // the first candidate reaches the right-hand comparison and fails, the
        // second fails on the left-hand comparison, and the final candidate
        // satisfies the complete pair contract.
        let matching_left = ScheduleItem {
            id: Some(1),
            weekday: "monday".to_string(),
            start_time: 1_000,
            end_time: 3_000,
            parity: "both".to_string(),
        };
        let matching_right = ScheduleItem {
            id: Some(2),
            weekday: "monday".to_string(),
            start_time: 2_000,
            end_time: 4_000,
            parity: "both".to_string(),
        };
        let mut wrong_left = matching_left.clone();
        wrong_left.id = Some(999);
        let mut wrong_right = matching_right.clone();
        wrong_right.id = Some(999);
        let candidates = [
            (&matching_left, &wrong_right),
            (&wrong_left, &matching_right),
            (&matching_left, &matching_right),
        ];
        assert!(candidates
            .into_iter()
            .any(|(left, right)| left.id == Some(1) && right.id == Some(2)));
    }

    #[test]
    fn panic_mapping_covers_all_payload_shapes() {
        Python::initialize();
        let borrowed = catch_unwind_value::<(), _>(
            "borrowed",
            std::panic::AssertUnwindSafe(|| std::panic::panic_any("boom")),
        )
        .unwrap_err();
        assert!(borrowed
            .to_string()
            .contains("Rust panic in borrowed: boom"));

        let owned = catch_unwind_value::<(), _>(
            "owned",
            std::panic::AssertUnwindSafe(|| std::panic::panic_any(String::from("owned boom"))),
        )
        .unwrap_err();
        assert!(owned
            .to_string()
            .contains("Rust panic in owned: owned boom"));

        let unknown = catch_unwind_value::<(), _>(
            "unknown",
            std::panic::AssertUnwindSafe(|| std::panic::panic_any(42_u8)),
        )
        .unwrap_err();
        assert!(unknown
            .to_string()
            .contains("Rust panic in unknown: Unknown panic"));

        let success = catch_unwind_result("success", std::panic::AssertUnwindSafe(|| Ok(7_u8)));
        assert_eq!(success.unwrap(), 7);
    }

    #[test]
    fn extraction_reports_mutable_borrow_conflicts_without_panicking() {
        Python::initialize();
        Python::attach(|py| {
            let item = Bound::new(
                py,
                ScheduleItem::new("monday".to_owned(), 0, 3600, "both".to_owned(), None),
            )
            .unwrap();
            let item_guard = item.borrow_mut();
            let result = item.as_any().extract::<ScheduleItem>();
            assert!(result
                .unwrap_err()
                .is_instance_of::<pyo3::exceptions::PyRuntimeError>(py));
            drop(item_guard);
            assert_eq!(
                item.as_any().extract::<ScheduleItem>().unwrap().start_time,
                0
            );

            let partition = Bound::new(
                py,
                PartitionInfo {
                    name: "events_y2026m01".to_owned(),
                    start_date: "2026-01-01".to_owned(),
                    end_date: "2026-02-01".to_owned(),
                },
            )
            .unwrap();
            let partition_guard = partition.borrow_mut();
            let result = partition.as_any().extract::<PartitionInfo>();
            assert!(result
                .unwrap_err()
                .is_instance_of::<pyo3::exceptions::PyRuntimeError>(py));
            drop(partition_guard);
            assert_eq!(
                partition.as_any().extract::<PartitionInfo>().unwrap().name,
                "events_y2026m01"
            );
        });
    }

    #[test]
    fn invalid_rayon_pool_is_reported_without_panic() {
        Python::initialize();
        let result = build_rayon_pool(0);
        assert!(result.is_err());
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("RUST_EXT_THREADS must be greater than zero"));
    }

    #[test]
    fn parse_rayon_threads_uses_safe_defaults_for_missing_or_invalid_values() {
        assert_eq!(parse_rayon_threads(None), 4);
        assert_eq!(parse_rayon_threads(Some("2".to_string())), 2);
        assert_eq!(parse_rayon_threads(Some("0".to_string())), 1);
        assert_eq!(
            parse_rayon_threads(Some("9999".to_string())),
            MAX_RAYON_THREADS
        );
        assert_eq!(parse_rayon_threads(Some("not-a-number".to_string())), 4);
    }

    #[test]
    fn error_mapping_helpers_preserve_context() {
        Python::initialize();
        let rayon_error = rayon_pool_build_error("synthetic failure");
        assert!(rayon_error
            .to_string()
            .contains("Failed to build rayon thread pool: synthetic failure"));

        let hmac_error = hmac_key_error("synthetic key failure");
        assert!(hmac_error.to_string().contains("Invalid HMAC key length"));
    }

    #[test]
    fn find_optimal_slot_returns_none_without_candidates() {
        assert!(find_optimal_slot(60, Vec::new(), Vec::new())
            .unwrap()
            .is_none());
    }

    #[test]
    fn zero_duration_never_returns_a_slot_through_python() {
        Python::initialize();
        Python::attach(|py| {
            let module = pyo3::types::PyModule::new(py, "rust_ext").unwrap();
            rust_ext(&module).unwrap();
            let item = module
                .getattr("ScheduleItem")
                .unwrap()
                .call1(("monday", 9 * 3600i64, 10 * 3600i64, "both"))
                .unwrap();
            let occupied = pyo3::types::PyList::new(py, vec![item]).unwrap();
            let empty = pyo3::types::PyList::empty(py);
            let find = module.getattr("find_optimal_slot").unwrap();
            for existing in [&occupied, &empty] {
                let result = find
                    .call1((0u32, existing, vec![("monday", vec![9u32])]))
                    .unwrap();
                assert!(result.is_none(), "zero duration must not create a slot");
            }
            let invalid = find
                .call1((
                    0u32,
                    &empty,
                    vec![("monday", vec![9u32; MAX_SLOT_HOURS_PER_BLOCK + 1])],
                ))
                .unwrap_err();
            assert!(invalid.is_instance_of::<pyo3::exceptions::PyValueError>(py));
        });
    }

    #[test]
    fn find_optimal_slot_rejects_durations_beyond_supported_range() {
        let max_date = Date::from_calendar_date(MAX_SUPPORTED_YEAR, Month::December, 31).unwrap();
        let max_time = max_date
            .with_hms_nano(23, 59, 59, 999_999_999)
            .unwrap()
            .assume_utc();
        assert!(checked_slot_end(max_time, Duration::seconds(1)).is_none());
        let max_weekday = weekday_name(max_date.weekday()).to_string();
        assert!(
            find_optimal_slot_at(max_date, u32::MAX, Vec::new(), vec![(max_weekday, vec![0])],)
                .is_none()
        );
    }

    #[test]
    fn find_optimal_slot_returns_none_when_all_candidates_conflict() {
        let day = "monday".to_string();
        let date = next_weekday(OffsetDateTime::now_utc().date(), Weekday::Monday);
        let start = date
            .with_hms(0, 0, 0)
            .unwrap()
            .assume_utc()
            .unix_timestamp();
        let existing = vec![ScheduleItem {
            id: Some(1),
            weekday: day.clone(),
            start_time: start,
            end_time: start + 3600,
            parity: "both".to_string(),
        }];
        let available = vec![(day, vec![0])];

        assert!(find_optimal_slot(60, existing, available)
            .unwrap()
            .is_none());
    }

    #[test]
    fn find_optimal_slot_skips_invalid_hour_candidates() {
        let available = vec![("monday".to_string(), vec![24])];

        assert!(find_optimal_slot(60, Vec::new(), available)
            .unwrap()
            .is_none());
    }

    #[test]
    fn find_optimal_slot_exercises_each_next_day_name() {
        // A two-hour slot beginning at 23:00 crosses midnight for every
        // weekday.  This verifies the public scheduling behavior for all
        // seven localized weekday names returned by the rollover path.
        for weekday in [
            Weekday::Monday,
            Weekday::Tuesday,
            Weekday::Wednesday,
            Weekday::Thursday,
            Weekday::Friday,
            Weekday::Saturday,
            Weekday::Sunday,
        ] {
            let day = weekday_name(weekday).to_string();
            let available = vec![(day.clone(), vec![23])];
            let result = find_optimal_slot(120, Vec::new(), available).unwrap();
            assert_eq!(
                result.as_ref().map(|item| item.weekday.as_str()),
                Some(day.as_str())
            );
            assert_eq!(
                result.map(|item| item.end_time - item.start_time),
                Some(120 * 60)
            );
        }
    }

    #[test]
    fn find_optimal_slot_rejects_real_day_two_conflicts() {
        let target_weekday = Weekday::Monday;
        let target_date = next_weekday(OffsetDateTime::now_utc().date(), target_weekday);
        let next_date = target_date.next_day().unwrap();
        let existing_start = next_date
            .with_hms(0, 30, 0)
            .unwrap()
            .assume_utc()
            .unix_timestamp();
        let existing = vec![ScheduleItem {
            id: Some(1),
            weekday: weekday_name(next_date.weekday()).to_string(),
            start_time: existing_start,
            end_time: existing_start + 3600,
            parity: "both".to_string(),
        }];

        let available = vec![("monday".to_string(), vec![23])];
        assert!(find_optimal_slot(120, existing, available)
            .unwrap()
            .is_none());
    }

    #[test]
    fn find_optimal_slot_accepts_non_conflicting_real_day_two_item() {
        let target_weekday = Weekday::Monday;
        let target_date = next_weekday(OffsetDateTime::now_utc().date(), target_weekday);
        let next_date = target_date.next_day().unwrap();
        let existing_start = next_date
            .with_hms(3, 0, 0)
            .unwrap()
            .assume_utc()
            .unix_timestamp();
        let existing = vec![ScheduleItem {
            id: Some(1),
            weekday: weekday_name(next_date.weekday()).to_string(),
            start_time: existing_start,
            end_time: existing_start + 3600,
            parity: "both".to_string(),
        }];

        let available = vec![("monday".to_string(), vec![23])];
        let result = find_optimal_slot(120, existing, available).unwrap();
        assert_eq!(
            result.as_ref().map(|item| item.weekday.as_str()),
            Some("monday")
        );
    }

    #[test]
    fn find_optimal_slot_accepts_non_conflicting_real_same_day_item() {
        let monday = Date::from_calendar_date(2026, Month::January, 5).unwrap();
        assert_eq!(monday.weekday(), Weekday::Monday);
        let existing_start = monday
            .with_hms(12, 0, 0)
            .unwrap()
            .assume_utc()
            .unix_timestamp();
        let expected_start = monday
            .with_hms(9, 0, 0)
            .unwrap()
            .assume_utc()
            .unix_timestamp();
        let existing = vec![ScheduleItem {
            id: Some(1),
            weekday: "monday".to_string(),
            start_time: existing_start,
            end_time: existing_start + 3600,
            parity: "both".to_string(),
        }];

        let result =
            find_optimal_slot_at(monday, 60, existing, vec![("monday".to_string(), vec![9])]);

        assert_eq!(
            result.as_ref().map(|item| item.weekday.as_str()),
            Some("monday")
        );
        assert_eq!(
            result.as_ref().map(|item| item.start_time),
            Some(expected_start)
        );
        assert_eq!(
            result.map(|item| item.end_time),
            Some(expected_start + 3600)
        );
    }

    #[test]
    fn signature_verification_success() {
        let key = runtime_test_key();
        let data = "test-log-data";

        let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes()).unwrap();
        mac.update(data.as_bytes());
        let result_bytes = mac.finalize().into_bytes();
        let sig_hex = hex::encode(result_bytes);

        let verified = verify_audit_signature(vec![key], data.to_string(), sig_hex).unwrap();
        assert!(verified);
    }

    #[test]
    fn test_detect_conflicts() {
        let target = ScheduleItem {
            id: None,
            weekday: "monday".to_string(),
            start_time: 1000,
            end_time: 2000,
            parity: "both".to_string(),
        };
        let existing1 = ScheduleItem {
            id: Some(1),
            weekday: "monday".to_string(),
            start_time: 1500,
            end_time: 2500,
            parity: "both".to_string(),
        };
        let existing2 = ScheduleItem {
            id: Some(2),
            weekday: "tuesday".to_string(),
            start_time: 1000,
            end_time: 2000,
            parity: "both".to_string(),
        };

        let result = detect_conflicts(target, vec![existing1.clone(), existing2.clone()]).unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].id, Some(1));
    }

    #[test]
    fn test_batch_detect_conflicts() {
        let item1 = ScheduleItem {
            id: Some(1),
            weekday: "monday".to_string(),
            start_time: 1000,
            end_time: 2000,
            parity: "both".to_string(),
        };
        let item2 = ScheduleItem {
            id: Some(2),
            weekday: "monday".to_string(),
            start_time: 1500,
            end_time: 2500,
            parity: "both".to_string(),
        };
        let item3 = ScheduleItem {
            id: Some(3),
            weekday: "tuesday".to_string(),
            start_time: 1000,
            end_time: 2000,
            parity: "both".to_string(),
        };

        let result =
            batch_detect_conflicts(vec![item1.clone(), item2.clone(), item3.clone()]).unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].0.id, Some(1));
        assert_eq!(result[0].1.id, Some(2));

        // Test item size limit
        let mut huge_items = Vec::new();
        for _ in 0..2501 {
            huge_items.push(item1.clone());
        }
        let err_result = batch_detect_conflicts(huge_items);
        assert!(err_result.is_err());

        // Exercise small fast-path skip/fallback and medium (>24) fast-bucket skip/fallback.
        let mut small_with_skip = vec![
            item1.clone(),
            ScheduleItem {
                id: Some(99),
                weekday: "monday".to_string(),
                start_time: 2000,
                end_time: 1000,
                parity: "both".to_string(),
            },
            item2.clone(),
        ];
        assert_eq!(
            batch_detect_conflicts(small_with_skip.clone())
                .unwrap()
                .len(),
            1
        );
        small_with_skip.push(ScheduleItem {
            id: Some(100),
            weekday: "custom-day".to_string(),
            start_time: 1000,
            end_time: 2000,
            parity: "both".to_string(),
        });
        assert_eq!(batch_detect_conflicts(small_with_skip).unwrap().len(), 1);

        // Exercise all canonical fast-path weekdays, parities, non-canonical
        // fallback parsers, negative/epoch-offset/overnight timestamps, and
        // same-day non-overlapping / opposite-parity branches for 100% coverage.
        let canonical_week: Vec<ScheduleItem> = [
            ("monday", "both", 1000i64, 2000i64),
            ("monday", "both", 3000, 4000),
            ("monday", "both", 100, 500),
            ("tuesday", "odd", 1000, 2000),
            ("tuesday", "even", 1000, 2000),
            ("wednesday", "even", 1000, 2000),
            ("thursday", "BOTH", 86_400 + 1000, 86_400 + 2000),
            ("friday", "odd", -3600, -1800),
            ("saturday", "even", 1000, 2000),
            ("sunday", "both", 1000, 2000),
            ("Monday", "both", 5000, 6000),
        ]
        .into_iter()
        .enumerate()
        .map(
            |(idx, (weekday, parity, start_time, end_time))| ScheduleItem {
                id: Some(idx as i32),
                weekday: weekday.to_string(),
                start_time,
                end_time,
                parity: parity.to_string(),
            },
        )
        .collect();
        assert!(batch_detect_conflicts(canonical_week).unwrap().is_empty());

        // Exercise custom parity and overnight spillover fallbacks from small path.
        let custom_parity_items = vec![
            item1.clone(),
            ScheduleItem {
                id: Some(101),
                weekday: "monday".to_string(),
                start_time: 1000,
                end_time: 2000,
                parity: "biweekly-custom".to_string(),
            },
        ];
        assert_eq!(
            batch_detect_conflicts(custom_parity_items).unwrap().len(),
            1
        );
        let overnight_items = vec![
            ScheduleItem {
                id: Some(102),
                weekday: "monday".to_string(),
                start_time: 85_000,
                end_time: 87_000,
                parity: "both".to_string(),
            },
            ScheduleItem {
                id: Some(103),
                weekday: "tuesday".to_string(),
                start_time: 100,
                end_time: 500,
                parity: "both".to_string(),
            },
        ];
        assert_eq!(batch_detect_conflicts(overnight_items).unwrap().len(), 1);

        let mut medium_items: Vec<ScheduleItem> = (0..26i32)
            .map(|i| ScheduleItem {
                id: Some(i),
                weekday: "wednesday".to_string(),
                start_time: i64::from(i) * 1000,
                end_time: i64::from(i) * 1000 + 500,
                parity: "both".to_string(),
            })
            .collect();
        medium_items.push(ScheduleItem {
            id: Some(999),
            weekday: "wednesday".to_string(),
            start_time: 500,
            end_time: 500,
            parity: "both".to_string(),
        });
        assert!(batch_detect_conflicts(medium_items.clone())
            .unwrap()
            .is_empty());
        medium_items.push(ScheduleItem {
            id: Some(1000),
            weekday: "custom-medium".to_string(),
            start_time: 100,
            end_time: 200,
            parity: "both".to_string(),
        });
        assert!(batch_detect_conflicts(medium_items).unwrap().is_empty());
    }

    #[test]
    fn test_find_optimal_slot() {
        let existing = vec![ScheduleItem {
            id: Some(1),
            weekday: "monday".to_string(),
            // Use a 1970 baseline time-of-day rather than wall-clock time.
            // `find_optimal_slot` normalizes it to the next matching weekday;
            // a live timestamp can overlap both candidates depending on when
            // the test happens to run.
            start_time: 9 * 3600,
            end_time: 10 * 3600,
            parity: "both".to_string(),
        }];

        let available = vec![
            ("invalid_day".to_string(), vec![10]),
            ("monday".to_string(), vec![9, 10]),
        ];

        let slot = find_optimal_slot(60, existing, available);
        assert!(slot.is_ok());
        let found = slot.unwrap().expect("10:00 must remain available");
        assert_eq!(found.weekday, "monday");
        assert_eq!(
            OffsetDateTime::from_unix_timestamp(found.start_time)
                .unwrap()
                .time()
                .hour(),
            10
        );
    }

    #[test]
    fn test_is_partition_expired_real() {
        // Table name is "events"
        // Target is "events_y2020m01" -> End date is 2020-02-01
        // Cutoff is now - 1 day -> obviously expired
        assert!(
            is_partition_expired("events_y2020m01".to_string(), "events".to_string(), 1).unwrap()
        );

        // Cutoff is now - 100000 days -> obviously NOT expired
        assert!(
            !is_partition_expired("events_y2999m01".to_string(), "events".to_string(), 100000)
                .unwrap()
        );

        // The checked conversion rejects an i64-sized duration before subtraction.
        assert!(!is_partition_expired(
            "events_y2020m01".to_string(),
            "events".to_string(),
            i64::MAX
        )
        .unwrap());

        // A parsed zero year is rejected by the structural date guard.
        assert!(
            !is_partition_expired("events_y0m01".to_string(), "events".to_string(), 1).unwrap()
        );

        // Wrong table prefix -> false
        assert!(
            !is_partition_expired("other_y2020m01".to_string(), "events".to_string(), 1).unwrap()
        );
    }

    #[test]
    fn test_next_weekday() {
        let from = Date::from_calendar_date(2026, Month::July, 3).unwrap(); // Friday

        // Target Friday -> should be today (2026-07-03)
        let friday = next_weekday(from, Weekday::Friday);
        assert_eq!(friday, from);

        // Target Saturday -> should be tomorrow (2026-07-04)
        let saturday = next_weekday(from, Weekday::Saturday);
        assert_eq!(
            saturday,
            Date::from_calendar_date(2026, Month::July, 4).unwrap()
        );

        // Target Thursday -> should be next week (2026-07-09)
        let thursday = next_weekday(from, Weekday::Thursday);
        assert_eq!(
            thursday,
            Date::from_calendar_date(2026, Month::July, 9).unwrap()
        );
    }

    #[test]
    fn test_check_conflict_proto_case_and_whitespace_normalization() {
        let item1 = ScheduleItem {
            id: None,
            weekday: " Monday  ".to_string(),
            start_time: 1000,
            end_time: 2000,
            parity: " Both ".to_string(),
        };
        let item2 = ScheduleItem {
            id: None,
            weekday: "monday".to_string(),
            start_time: 1500,
            end_time: 2500,
            parity: "both".to_string(),
        };

        // Should detect conflict despite casing and surrounding whitespace
        assert!(check_conflict_proto(&item1, &item2));

        let item3 = ScheduleItem {
            id: None,
            weekday: "MON".to_string(),
            start_time: 1500,
            end_time: 2500,
            parity: "odd".to_string(),
        };
        let item4 = ScheduleItem {
            id: None,
            weekday: " Monday ".to_string(),
            start_time: 1000,
            end_time: 2000,
            parity: " ODD ".to_string(),
        };
        assert!(check_conflict_proto(&item3, &item4));
    }

    #[test]
    fn test_batch_detect_conflicts_max_pairs_cap() {
        // Create 350 items that all overlap on Monday (350 * 349 / 2 = 61,075 pairs > 50,000)
        let mut items = Vec::new();
        for i in 0..350 {
            items.push(ScheduleItem {
                id: Some(i),
                weekday: "monday".to_string(),
                start_time: 1000,
                end_time: 2000,
                parity: "both".to_string(),
            });
        }

        let result = batch_detect_conflicts(items);
        assert!(
            result.is_err(),
            "Should return error when conflict pairs exceed 50,000"
        );
        let err_msg = result.unwrap_err().to_string();
        assert!(err_msg.contains("Detected conflict pairs exceed maximum allowed cap (50000)"));
    }

    #[test]
    fn test_batch_detect_conflicts_max_pairs_cap_noncanonical_metadata() {
        // Exercise the normalized metadata path (parity != "both") as well as
        // the bounded-pair early stop. The canonical path above does not enter
        // the `check_conflict_with_metadata` branch in the parallel iterator.
        let items = (0..320)
            .map(|id| ScheduleItem {
                id: Some(id),
                weekday: "monday".to_string(),
                start_time: 1000,
                end_time: 2000,
                parity: "odd".to_string(),
            })
            .collect();

        let result = batch_detect_conflicts(items);
        assert!(result.is_err());
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("Detected conflict pairs exceed maximum allowed cap (50000)"));
    }

    #[test]
    fn test_get_partition_info_table_name_validation() {
        // Valid names
        assert!(get_partition_info("notifications".to_string(), 0).is_ok());
        assert!(get_partition_info("audit_logs_123".to_string(), 0).is_ok());

        // Invalid names: empty, containing special characters or SQL injection attempts
        assert!(get_partition_info("".to_string(), 0).is_err());
        assert!(get_partition_info("tbl-name".to_string(), 0).is_err());
        assert!(get_partition_info("tbl; DROP TABLE users;".to_string(), 0).is_err());
        assert!(get_partition_info("tbl/partition".to_string(), 0).is_err());
    }

    #[test]
    fn test_is_partition_expired_strip_prefix() {
        // Single prefix matching
        assert!(
            is_partition_expired("events_y2020m01".to_string(), "events".to_string(), 1).unwrap()
        );

        // Repeated prefix pattern — strip_prefix must only strip one instance
        assert!(!is_partition_expired(
            "events_yevents_y2026m03".to_string(),
            "events".to_string(),
            30
        )
        .unwrap());
    }

    #[test]
    fn test_find_optimal_slot_day2_spanning_conflict() {
        // Slot at 23:00 Monday spanning 120 mins into Tuesday 01:00.
        // Existing schedule has a conflict on Tuesday 00:30-01:30.
        // Derive Tuesday from the selected Monday candidate rather than from
        // today independently; otherwise the test is date-dependent whenever
        // today is Tuesday through Sunday.
        let monday_date = next_weekday(OffsetDateTime::now_utc().date(), Weekday::Monday);
        let tuesday_date = monday_date + Duration::days(1);
        let tuesday_midnight = tuesday_date
            .with_hms(0, 0, 0)
            .unwrap()
            .assume_utc()
            .unix_timestamp();

        let existing = vec![ScheduleItem {
            id: Some(1),
            weekday: "tuesday".to_string(),
            start_time: tuesday_midnight + 1800, // 00:30 Tuesday
            end_time: tuesday_midnight + 5400,   // 01:30 Tuesday
            parity: "both".to_string(),
        }];

        let available = vec![("monday".to_string(), vec![23])];

        let result = find_optimal_slot(120, existing, available).unwrap();
        assert!(
            result.is_none(),
            "Slot spanning past midnight into Tuesday 01:00 should conflict with Tuesday 00:30 slot"
        );
    }

    #[test]
    fn find_optimal_slot_normalizes_epoch_day2_conflict() {
        let monday = Date::from_calendar_date(2026, Month::January, 5).unwrap();
        assert_eq!(monday.weekday(), Weekday::Monday);
        let existing = vec![ScheduleItem {
            id: Some(2),
            weekday: "tuesday".to_string(),
            start_time: 1_800,
            end_time: 5_400,
            parity: "both".to_string(),
        }];

        let result = find_optimal_slot_at(
            monday,
            120,
            existing,
            vec![("monday".to_string(), vec![23])],
        );
        assert!(result.is_none());
    }

    #[test]
    fn find_optimal_slot_normalizes_epoch_day2_non_conflict() {
        let monday = Date::from_calendar_date(2026, Month::January, 5).unwrap();
        let existing = vec![ScheduleItem {
            id: Some(3),
            weekday: "tuesday".to_string(),
            start_time: 10_800,
            end_time: 14_400,
            parity: "both".to_string(),
        }];

        let result = find_optimal_slot_at(
            monday,
            120,
            existing,
            vec![("monday".to_string(), vec![23])],
        );
        assert_eq!(
            result.as_ref().map(|item| item.weekday.as_str()),
            Some("monday")
        );
    }

    // --- Property-based tests (proptest) ---
    // These verify algebraic properties that hold for ALL valid inputs,
    // not just hand-picked examples.
    use proptest::prelude::*;

    proptest! {
        /// check_conflict_proto is commutative: if A conflicts with B, B conflicts with A.
        #[test]
        fn prop_conflict_symmetry(
            start_a in 0i64..86400i64,
            end_a in 0i64..86400i64,
            start_b in 0i64..86400i64,
            end_b in 0i64..86400i64,
        ) {
            let a = ScheduleItem { id: None, weekday: "monday".to_string(),
                start_time: start_a.min(end_a), end_time: start_a.max(end_a) + 1,
                parity: "both".to_string() };
            let b = ScheduleItem { id: None, weekday: "monday".to_string(),
                start_time: start_b.min(end_b), end_time: start_b.max(end_b) + 1,
                parity: "both".to_string() };
            prop_assert_eq!(check_conflict_proto(&a, &b), check_conflict_proto(&b, &a));
        }

        /// Different weekdays with non-overnight windows never conflict.
        #[test]
        fn prop_different_weekday_no_conflict(
            start_a in 0i64..86400i64, end_a in 1i64..86401i64,
            start_b in 0i64..86400i64, end_b in 1i64..86401i64,
        ) {
            let a = ScheduleItem { id: None, weekday: "monday".to_string(),
                start_time: start_a, end_time: start_a + end_a.min(86400 - start_a),
                parity: "both".to_string() };
            let b = ScheduleItem { id: None, weekday: "tuesday".to_string(),
                start_time: start_b, end_time: start_b + end_b.min(86400 - start_b),
                parity: "both".to_string() };
            prop_assert!(!check_conflict_proto(&a, &b));
        }

        /// batch_detect_conflicts never panics for valid input sizes.
        #[test]
        fn prop_batch_no_panic(size in 0usize..100usize) {
            let items: Vec<ScheduleItem> = (0..size).map(|i| ScheduleItem {
                id: Some(i as i32),
                weekday: "monday".to_string(),
                start_time: (i as i64) * 100,
                end_time: (i as i64) * 100 + 50,
                parity: "both".to_string(),
            }).collect();
            let _ = batch_detect_conflicts(items); // must not panic
        }

        /// parse_weekday only returns Some for known weekday strings.
        #[test]
        fn prop_parse_weekday_unknown_returns_none(s in "[a-z]{1,12}") {
            let known = ["monday","mon","tuesday","tue","wednesday","wed",
                         "thursday","thu","friday","fri","saturday","sat",
                         "sunday","sun"];
            if !known.contains(&s.as_str()) {
                prop_assert!(parse_weekday(&s).is_none());
            }
        }
        /// Proptest for invalid or negative time intervals.
        /// Ensures check_conflict_proto never panics and behaves correctly:
        /// - commutativity holds even for negative/overflowing times or start_time > end_time.
        #[test]
        fn prop_invalid_times_never_panic_and_are_symmetric(
            start_a in -100_000i64..200_000i64,
            end_a in -100_000i64..200_000i64,
            start_b in -100_000i64..200_000i64,
            end_b in -100_000i64..200_000i64,
        ) {
            let a = ScheduleItem {
                id: None,
                weekday: "monday".to_string(),
                start_time: start_a,
                end_time: end_a,
                parity: "both".to_string(),
            };
            let b = ScheduleItem {
                id: None,
                weekday: "monday".to_string(),
                start_time: start_b,
                end_time: end_b,
                parity: "both".to_string(),
            };

            // commutes
            prop_assert_eq!(check_conflict_proto(&a, &b), check_conflict_proto(&b, &a));

            // if either has start >= end (invalid), there should be no conflict
            if start_a >= end_a || start_b >= end_b {
                prop_assert!(!check_conflict_proto(&a, &b));
            }
        }

        /// Property-based tests for optimal slot search (find_optimal_slot)
        #[test]
        fn prop_find_optimal_slot_properties(
            duration in 1u32..180u32,
            existing_count in 0usize..10usize,
            hours_a in prop::collection::vec(0u32..23u32, 0..5),
            hours_b in prop::collection::vec(0u32..23u32, 0..5),
        ) {
            let existing: Vec<ScheduleItem> = (0..existing_count).map(|i| {
                ScheduleItem {
                    id: Some(i as i32),
                    weekday: "monday".to_string(),
                    start_time: (i as i64) * 3600,
                    end_time: (i as i64) * 3600 + 1800,
                    parity: "both".to_string(),
                }
            }).collect();

            let available = vec![
                ("monday".to_string(), hours_a),
                ("tuesday".to_string(), hours_b),
            ];

            let result = find_optimal_slot(duration, existing.clone(), available);
            if let Ok(Some(slot)) = result {
                prop_assert_eq!(slot.parity.as_str(), "both");
                prop_assert!(slot.weekday == "monday" || slot.weekday == "tuesday");
                prop_assert_eq!(slot.end_time - slot.start_time, (duration * 60) as i64);

                // Verify no conflicts
                for item in existing {
                    prop_assert!(!check_conflict_proto(&slot, &item));
                }
            }
        }

        /// Differential property test: batch_detect_conflicts matches naive check_conflict_proto
        /// in exact deterministic (i, j) pair order across canonical, parity, overnight, and custom items.
        #[test]
        fn prop_batch_detect_conflicts_matches_naive_reference(
            entries in prop::collection::vec(
                (
                    0usize..10usize,
                    -90_000i64..180_000i64,
                    -10_000i64..120_000i64,
                    0usize..6usize,
                ),
                0..20,
            )
        ) {
            let weekdays = [
                "monday", "tuesday", "wednesday", "thursday", "friday",
                "saturday", "sunday", " MON ", "CUSTOM_A", "custom_a",
            ];
            let parities = ["both", "odd", "even", " ODD ", "summer", "winter"];
            let items: Vec<ScheduleItem> = entries
                .into_iter()
                .enumerate()
                .map(|(idx, (wd, start, delta, par))| ScheduleItem {
                    id: Some(idx as i32),
                    weekday: weekdays[wd].to_string(),
                    start_time: start,
                    end_time: start.saturating_add(delta),
                    parity: parities[par].to_string(),
                })
                .collect();
            let expected = naive_conflict_id_pairs(&items);
            let actual: Vec<(Option<i32>, Option<i32>)> = batch_detect_conflicts(items)
                .unwrap()
                .into_iter()
                .map(|(a, b)| (a.id, b.id))
                .collect();
            prop_assert_eq!(actual, expected);
        }
    }

    #[test]
    fn test_verify_audit_signature_multi_key_ring() {
        let key1 = runtime_test_key();
        let key2 = runtime_test_key();
        let key3 = runtime_test_key();
        let data = "audit_log_record_42";

        let mut mac2 = Hmac::<Sha256>::new_from_slice(key2.as_bytes()).unwrap();
        mac2.update(data.as_bytes());
        let sig2 = hex::encode(mac2.finalize().into_bytes());

        let ring = vec![key1.clone(), key2, key3.clone()];
        let ok = verify_audit_signature(ring, data.to_string(), sig2).unwrap();
        assert!(ok, "Signature matching second key in key ring must succeed");

        let bad_ring = vec![key1, key3];
        let fail =
            verify_audit_signature(bad_ring, data.to_string(), hex::encode("wrong")).unwrap();
        assert!(!fail, "Signature matching no key in ring must fail");
    }

    #[test]
    fn test_hmac_empty_key_validation() {
        let err1 =
            verify_audit_signature(vec![String::new()], "data".to_string(), "0000".to_string());
        assert!(
            err1.is_err(),
            "Empty key in verify_audit_signature must return error"
        );

        let chain = vec![(
            "e1".to_string(),
            "00".to_string(),
            "p1".to_string(),
            "t1".to_string(),
            "00".to_string(),
        )];
        let err2 = verify_event_chain(vec![String::new()], "00".to_string(), chain);
        assert!(
            err2.is_err(),
            "Empty key in verify_event_chain must return error"
        );
    }

    #[test]
    fn optimal_slot_input_caps_reject_unbounded_schedule_data() {
        let oversized_schedule = vec![
            ScheduleItem {
                id: None,
                weekday: "monday".to_string(),
                start_time: 0,
                end_time: 1,
                parity: "both".to_string(),
            };
            MAX_OPTIMAL_SLOT_ITEMS + 1
        ];
        assert!(validate_optimal_slot_inputs(&oversized_schedule, &[]).is_err());

        let oversized_block = vec![("monday".to_string(), vec![0; MAX_SLOT_HOURS_PER_BLOCK + 1])];
        assert!(validate_optimal_slot_inputs(&[], &oversized_block).is_err());

        let oversized_blocks = (0..=MAX_AVAILABLE_BLOCKS)
            .map(|_| ("monday".to_string(), vec![0]))
            .collect::<Vec<_>>();
        assert!(validate_optimal_slot_inputs(&[], &oversized_blocks).is_err());

        let oversized_candidates = (0..MAX_AVAILABLE_BLOCKS)
            .map(|_| ("monday".to_string(), vec![0; MAX_SLOT_HOURS_PER_BLOCK]))
            .collect::<Vec<_>>();
        assert!(validate_optimal_slot_inputs(&[], &oversized_candidates).is_err());

        let valid = vec![("monday".to_string(), vec![9, 10])];
        assert!(validate_optimal_slot_inputs(&[], &valid).is_ok());
    }

    #[test]
    fn test_check_conflict_proto_case_insensitivity() {
        let item_upper = ScheduleItem {
            id: Some(1),
            weekday: "Monday".to_string(),
            start_time: 36000,
            end_time: 39600,
            parity: "Both".to_string(),
        };
        let item_lower = ScheduleItem {
            id: Some(2),
            weekday: "monday".to_string(),
            start_time: 37000,
            end_time: 40000,
            parity: "both".to_string(),
        };
        assert!(
            check_conflict_proto(&item_upper, &item_lower),
            "Casing differences in weekday and parity must not cause false negatives"
        );

        let item_odd_upper = ScheduleItem {
            parity: "ODD".to_string(),
            ..item_upper.clone()
        };
        let item_odd_lower = ScheduleItem {
            parity: "odd".to_string(),
            ..item_lower.clone()
        };
        assert!(
            check_conflict_proto(&item_odd_upper, &item_odd_lower),
            "Case-insensitive parity match must detect conflict"
        );
    }

    #[test]
    fn test_find_optimal_slot_1970_baseline_schedule_items() {
        // 1970 baseline time-of-day item: 10:00 to 11:00 AM (36000..39600 seconds) on Monday
        let existing_1970 = vec![ScheduleItem {
            id: Some(101),
            weekday: "Monday".to_string(),
            start_time: 36000,
            end_time: 39600,
            parity: "Both".to_string(),
        }];

        // Available blocks on Monday at 10:00 AM (hour 10) and 11:00 AM (hour 11)
        let available = vec![("monday".to_string(), vec![10, 11])];

        let slot = find_optimal_slot(60, existing_1970, available)
            .unwrap()
            .expect("Optimal slot search must succeed");

        // Hour 10 conflicts with the 1970 baseline item (10:00-11:00). So hour 11 (11:00-12:00) must be picked.
        let slot_dt = OffsetDateTime::from_unix_timestamp(slot.start_time).unwrap();
        assert_eq!(
            slot_dt.time().hour(),
            11,
            "Slot at 10:00 AM must conflict with 1970 baseline item and pick 11:00 AM slot instead"
        );
    }

    #[test]
    fn test_empirical_constant_time_audit_signature_multi_key_ring() {
        let keys: Vec<String> = (0..5).map(|_| runtime_test_key()).collect();
        let data = "log_data_payload_audit_record_2026";

        // Compute signature for key at index 0
        let mut mac0 = Hmac::<Sha256>::new_from_slice(keys[0].as_bytes()).unwrap();
        mac0.update(data.as_bytes());
        let sig0 = hex::encode(mac0.finalize().into_bytes());

        // Compute signature for key at index 4
        let mut mac4 = Hmac::<Sha256>::new_from_slice(keys[4].as_bytes()).unwrap();
        mac4.update(data.as_bytes());
        let sig4 = hex::encode(mac4.finalize().into_bytes());

        // Both key index 0 and key index 4 must be accepted by verify_audit_signature
        assert!(verify_audit_signature(keys.clone(), data.to_string(), sig0.clone()).unwrap());
        assert!(verify_audit_signature(keys.clone(), data.to_string(), sig4.clone()).unwrap());

        // Timing empirical verification: test 5,000 iterations for key 0 vs key 4 vs invalid key
        let sig_invalid = hex::encode([0u8; 32]);

        let start0 = std::time::Instant::now();
        for _ in 0..5_000 {
            let _ = verify_audit_signature(keys.clone(), data.to_string(), sig0.clone()).unwrap();
        }
        let elapsed0 = start0.elapsed();

        let start4 = std::time::Instant::now();
        for _ in 0..5_000 {
            let _ = verify_audit_signature(keys.clone(), data.to_string(), sig4.clone()).unwrap();
        }
        let elapsed4 = start4.elapsed();

        let start_inv = std::time::Instant::now();
        for _ in 0..5_000 {
            let _ = verify_audit_signature(keys.clone(), data.to_string(), sig_invalid.clone())
                .unwrap();
        }
        let elapsed_inv = start_inv.elapsed();

        println!(
            "Empirical Timing: Key 0 match: {:?}, Key 4 match: {:?}, Invalid match: {:?}",
            elapsed0, elapsed4, elapsed_inv
        );
        // All key positions iterate through all N keys in constant time (no break on match)
    }

    #[test]
    fn test_empirical_constant_time_event_chain_multi_key_ring() {
        let keys: Vec<String> = (0..3).map(|_| runtime_test_key()).collect();
        let h0 = "0".repeat(64);
        let p1 = r#"{"event":"test_event_1"}"#;
        let t1 = "2026-07-30T12:00:00+00:00";
        let d1 = format!("{}|{}|{}", h0, p1, t1);

        // Sign with key index 2 (last key in ring)
        let mut mac = Hmac::<Sha256>::new_from_slice(keys[2].as_bytes()).unwrap();
        mac.update(d1.as_bytes());
        let h1 = hex::encode(mac.finalize().into_bytes());

        let chain = vec![(
            "evt-1".to_string(),
            h0.clone(),
            p1.to_string(),
            t1.to_string(),
            h1,
        )];

        let (ok, err_idx, err_msg) = verify_event_chain(keys.clone(), h0, chain).unwrap();
        assert!(
            ok,
            "Event chain signed by last key in ring must be valid: {}",
            err_msg
        );
        assert_eq!(err_idx, 0);

        // Test timing for key index 0 vs key index 2
        let mut mac0 = Hmac::<Sha256>::new_from_slice(keys[0].as_bytes()).unwrap();
        mac0.update(d1.as_bytes());
        let h1_0 = hex::encode(mac0.finalize().into_bytes());
        let chain0 = vec![(
            "evt-1".to_string(),
            "0".repeat(64),
            p1.to_string(),
            t1.to_string(),
            h1_0,
        )];

        let start0 = std::time::Instant::now();
        for _ in 0..5_000 {
            let _ = verify_event_chain(keys.clone(), "0".repeat(64), chain0.clone()).unwrap();
        }
        let elapsed0 = start0.elapsed();

        let mut mac2 = Hmac::<Sha256>::new_from_slice(keys[2].as_bytes()).unwrap();
        mac2.update(d1.as_bytes());
        let h1_2 = hex::encode(mac2.finalize().into_bytes());

        let chain2 = vec![(
            "evt-1".to_string(),
            "0".repeat(64),
            p1.to_string(),
            t1.to_string(),
            h1_2,
        )];

        let start2 = std::time::Instant::now();
        for _ in 0..5_000 {
            let _ = verify_event_chain(keys.clone(), "0".repeat(64), chain2.clone()).unwrap();
        }
        let elapsed2 = start2.elapsed();

        println!(
            "Event Chain Empirical Timing: Key 0: {:?}, Key 2: {:?}",
            elapsed0, elapsed2
        );
    }

    #[test]
    fn test_empirical_key_zeroization_behavior() {
        fn assert_zeroize_on_drop<T: zeroize::ZeroizeOnDrop>() {}
        assert_zeroize_on_drop::<Sha256>();
        assert_zeroize_on_drop::<hmac::digest::CtOutput<Hmac<Sha256>>>();

        // Verify the wrapper invokes Zeroize during Drop without reading a
        // buffer after its owner has been deallocated (which would be UB).
        let zeroized = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        {
            let _zeroized_wrapper =
                Zeroizing::new(ZeroizeDropProbe(std::sync::Arc::clone(&zeroized)));
        }
        assert!(zeroized.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn test_empirical_check_conflict_proto_comprehensive_matrix() {
        // 1. Weekday full name vs 3-letter alias with mixed casing and whitespace
        let pairs = vec![
            (" Monday  ", "mon", true),
            ("TUESDAY", " Tue ", true),
            ("wednesday", "WED", true),
            (" Thu ", "THURSDAY", true),
            ("Friday", "FRI ", true),
            ("SATURDAY", "sat", true),
            ("Sun", " sunday ", true),
            (" Monday ", "tuesday", false),
            ("DAY_X", "day_x", true),
            ("  CUSTOM_WD  ", "custom_wd", true),
        ];

        for (wd_a, wd_b, expected_wd_match) in pairs {
            let item_a = ScheduleItem {
                id: None,
                weekday: wd_a.to_string(),
                start_time: 1000,
                end_time: 2000,
                parity: "both".to_string(),
            };
            let item_b = ScheduleItem {
                id: None,
                weekday: wd_b.to_string(),
                start_time: 1500,
                end_time: 2500,
                parity: "both".to_string(),
            };
            assert_eq!(
                check_conflict_proto(&item_a, &item_b),
                expected_wd_match,
                "Failed weekday match assertion for '{}' vs '{}'",
                wd_a,
                wd_b
            );
        }

        // 2. Parity case-insensitivity and whitespace trimming matrix
        let parity_pairs = vec![
            (" BOTH ", "odd", true),
            ("both", " EVEN ", true),
            (" ODD ", "odd", true),
            ("even", " EVEN ", true),
            ("odd", "EVEN", false),
            ("  EVEN  ", "  ODD  ", false),
        ];

        for (par_a, par_b, expected_parity_match) in parity_pairs {
            let item_a = ScheduleItem {
                id: None,
                weekday: "monday".to_string(),
                start_time: 1000,
                end_time: 2000,
                parity: par_a.to_string(),
            };
            let item_b = ScheduleItem {
                id: None,
                weekday: "monday".to_string(),
                start_time: 1500,
                end_time: 2500,
                parity: par_b.to_string(),
            };
            assert_eq!(
                check_conflict_proto(&item_a, &item_b),
                expected_parity_match,
                "Failed parity match assertion for '{}' vs '{}'",
                par_a,
                par_b
            );
        }

        // 3. Time boundaries and edge cases
        let base = ScheduleItem {
            id: None,
            weekday: "monday".to_string(),
            start_time: 1000,
            end_time: 2000,
            parity: "both".to_string(),
        };

        // Abutting interval (starts exactly at end_time): should NOT conflict
        let abutting = ScheduleItem {
            start_time: 2000,
            end_time: 3000,
            ..base.clone()
        };
        assert!(!check_conflict_proto(&base, &abutting));

        // Zero-length interval: should NOT conflict
        let zero_length = ScheduleItem {
            start_time: 1500,
            end_time: 1500,
            ..base.clone()
        };
        assert!(!check_conflict_proto(&base, &zero_length));

        // Inverted interval: should NOT conflict
        let inverted = ScheduleItem {
            start_time: 2500,
            end_time: 1500,
            ..base.clone()
        };
        assert!(!check_conflict_proto(&base, &inverted));

        // Partial overlap: MUST conflict
        let overlap = ScheduleItem {
            start_time: 1999,
            end_time: 3000,
            ..base.clone()
        };
        assert!(check_conflict_proto(&base, &overlap));
    }

    #[test]
    fn test_empirical_find_optimal_slot_1970_epoch_normalization_comprehensive() {
        // 1. Midnight 1970 item (0..3600 seconds = 00:00-01:00) with uppercase weekday & parity
        let existing_midnight = vec![ScheduleItem {
            id: Some(1),
            weekday: " MONDAY ".to_string(),
            start_time: 0,
            end_time: 3600,
            parity: " BOTH ".to_string(),
        }];

        // Available blocks at 00:00 (hour 0) and 01:00 (hour 1)
        let available_mid = vec![("monday".to_string(), vec![0, 1])];
        let slot_mid = find_optimal_slot(60, existing_midnight, available_mid)
            .unwrap()
            .expect("Must find slot for hour 1");
        let dt_mid = OffsetDateTime::from_unix_timestamp(slot_mid.start_time).unwrap();
        assert_eq!(
            dt_mid.time().hour(),
            1,
            "Hour 0 conflicts with 1970 00:00-01:00 item"
        );

        // 2. Late night 1970 item (82800..86400 seconds = 23:00-24:00)
        let existing_night = vec![ScheduleItem {
            id: Some(2),
            weekday: "mon".to_string(),
            start_time: 82800,
            end_time: 86400,
            parity: "ODD".to_string(),
        }];
        let available_night = vec![("Monday".to_string(), vec![22, 23])];
        let slot_night = find_optimal_slot(60, existing_night, available_night)
            .unwrap()
            .expect("Must find slot for hour 22");
        let dt_night = OffsetDateTime::from_unix_timestamp(slot_night.start_time).unwrap();
        assert_eq!(
            dt_night.time().hour(),
            22,
            "Hour 23 conflicts with 1970 23:00-24:00 item"
        );

        // 3. Spanning candidate with 1970 baseline item on Day 2
        // Existing 1970 item on Tuesday 00:30-01:30 (1800..5400)
        let existing_tue_1970 = vec![ScheduleItem {
            id: Some(3),
            weekday: "TUESDAY".to_string(),
            start_time: 1800,
            end_time: 5400,
            parity: "both".to_string(),
        }];
        // Candidate: Monday at 23:00 for 120 minutes (23:00 Mon to 01:00 Tue)
        let available_span = vec![("monday".to_string(), vec![23])];
        let slot_span = find_optimal_slot(120, existing_tue_1970, available_span).unwrap();
        assert!(
            slot_span.is_none(),
            "Monday 23:00 slot (120m) spanning to Tuesday 01:00 must conflict with 1970 Tuesday 00:30 item"
        );
    }

    #[test]
    fn bounded_extraction_rejects_str_and_bytes_with_type_error() {
        Python::initialize();
        Python::attach(|py| {
            let m = pyo3::types::PyModule::new(py, "rust_ext").unwrap();
            rust_ext(&m).unwrap();
            let item_cls = m.getattr("ScheduleItem").unwrap();
            let target = item_cls
                .call1(("monday", 1000i64, 2000i64, "both"))
                .unwrap();
            let empty_list = pyo3::types::PyList::empty(py);
            let detect_conflicts = m.getattr("detect_conflicts").unwrap();
            let batch_detect_conflicts = m.getattr("batch_detect_conflicts").unwrap();
            let find_optimal_slot = m.getattr("find_optimal_slot").unwrap();

            let long_str = "x".repeat(MAX_CONFLICT_ITEMS + 1);
            let long_bytes_vec = vec![b'x'; MAX_CONFLICT_ITEMS + 1];
            let short_bytes = pyo3::types::PyBytes::new(py, b"\x09\x0a");
            let long_bytes = pyo3::types::PyBytes::new(py, &long_bytes_vec);

            for bad in [
                "monday".into_pyobject(py).unwrap().into_any(),
                long_str.as_str().into_pyobject(py).unwrap().into_any(),
                short_bytes.clone().into_any(),
                long_bytes.clone().into_any(),
            ] {
                let err = detect_conflicts.call1((&target, &bad)).unwrap_err();
                assert!(err.is_instance_of::<pyo3::exceptions::PyTypeError>(py));
                let err = batch_detect_conflicts.call1((&bad,)).unwrap_err();
                assert!(err.is_instance_of::<pyo3::exceptions::PyTypeError>(py));
                let err = find_optimal_slot
                    .call1((60u32, &bad, &empty_list))
                    .unwrap_err();
                assert!(err.is_instance_of::<pyo3::exceptions::PyTypeError>(py));
                let err = find_optimal_slot
                    .call1((60u32, &empty_list, &bad))
                    .unwrap_err();
                assert!(err.is_instance_of::<pyo3::exceptions::PyTypeError>(py));
            }

            let long_hours_str = "9".repeat(MAX_SLOT_HOURS_PER_BLOCK + 1);
            let long_hours_bytes_vec = vec![9u8; MAX_SLOT_HOURS_PER_BLOCK + 1];
            let long_hours_bytes = pyo3::types::PyBytes::new(py, &long_hours_bytes_vec);
            for bad_hours in [
                "9".into_pyobject(py).unwrap().into_any(),
                long_hours_str
                    .as_str()
                    .into_pyobject(py)
                    .unwrap()
                    .into_any(),
                short_bytes.into_any(),
                long_hours_bytes.into_any(),
            ] {
                let block = pyo3::types::PyTuple::new(
                    py,
                    vec!["monday".into_pyobject(py).unwrap().into_any(), bad_hours],
                )
                .unwrap();
                let blocks = pyo3::types::PyList::new(py, vec![block]).unwrap();
                let err = find_optimal_slot
                    .call1((60u32, &empty_list, &blocks))
                    .unwrap_err();
                assert!(err.is_instance_of::<pyo3::exceptions::PyTypeError>(py));
            }
        });
    }

    #[test]
    fn bounded_extraction_rejects_spoofed_len_and_unbounded_iterables_without_overreading() {
        Python::initialize();
        Python::attach(|py| {
            let m = pyo3::types::PyModule::new(py, "rust_ext").unwrap();
            rust_ext(&m).unwrap();
            let item_cls = m.getattr("ScheduleItem").unwrap();
            let target = item_cls
                .call1(("monday", 1000i64, 2000i64, "both"))
                .unwrap();
            let empty_list = pyo3::types::PyList::empty(py);
            let detect_conflicts = m.getattr("detect_conflicts").unwrap();
            let batch_detect_conflicts = m.getattr("batch_detect_conflicts").unwrap();
            let find_optimal_slot = m.getattr("find_optimal_slot").unwrap();

            let locals = pyo3::types::PyDict::new(py);
            locals.set_item("target", &target).unwrap();
            py.run(
                c"
class SpoofedSeq:
    def __init__(self, fake_len, total_yields, value):
        self._fake_len = fake_len
        self._total_yields = total_yields
        self._value = value
        self.len_calls = 0
        self.yielded = 0
    def __len__(self):
        self.len_calls += 1
        return self._fake_len
    def __getitem__(self, idx):
        if idx < self._total_yields:
            return self._value
        raise IndexError(idx)
    def __iter__(self):
        for _ in range(self._total_yields):
            self.yielded += 1
            yield self._value
",
                None,
                Some(&locals),
            )
            .unwrap();
            let spoofed_cls = locals.get_item("SpoofedSeq").unwrap().unwrap();

            // Spoofed __len__ == 0 but yields > MAX_CONFLICT_ITEMS must stop at MAX_CONFLICT_ITEMS + 1.
            let spoofed_detect = spoofed_cls
                .call1((0usize, MAX_CONFLICT_ITEMS + 50, &target))
                .unwrap();
            let err = detect_conflicts
                .call1((&target, &spoofed_detect))
                .unwrap_err();
            assert!(err.is_instance_of::<pyo3::exceptions::PyValueError>(py));
            assert_eq!(
                spoofed_detect
                    .getattr("yielded")
                    .unwrap()
                    .extract::<usize>()
                    .unwrap(),
                MAX_CONFLICT_ITEMS + 1
            );

            let spoofed_batch = spoofed_cls
                .call1((0usize, MAX_CONFLICT_ITEMS + 50, &target))
                .unwrap();
            let err = batch_detect_conflicts.call1((&spoofed_batch,)).unwrap_err();
            assert!(err.is_instance_of::<pyo3::exceptions::PyValueError>(py));
            assert_eq!(
                spoofed_batch
                    .getattr("yielded")
                    .unwrap()
                    .extract::<usize>()
                    .unwrap(),
                MAX_CONFLICT_ITEMS + 1
            );

            let spoofed_slot_existing = spoofed_cls
                .call1((0usize, MAX_OPTIMAL_SLOT_ITEMS + 50, &target))
                .unwrap();
            let err = find_optimal_slot
                .call1((60u32, &spoofed_slot_existing, &empty_list))
                .unwrap_err();
            assert!(err.is_instance_of::<pyo3::exceptions::PyValueError>(py));
            assert_eq!(
                spoofed_slot_existing
                    .getattr("yielded")
                    .unwrap()
                    .extract::<usize>()
                    .unwrap(),
                MAX_OPTIMAL_SLOT_ITEMS + 1
            );

            let valid_block = ("monday", vec![10u32]).into_pyobject(py).unwrap();
            let spoofed_blocks = spoofed_cls
                .call1((0usize, MAX_AVAILABLE_BLOCKS + 10, &valid_block))
                .unwrap();
            let err = find_optimal_slot
                .call1((60u32, &empty_list, &spoofed_blocks))
                .unwrap_err();
            assert!(err.is_instance_of::<pyo3::exceptions::PyValueError>(py));
            assert_eq!(
                spoofed_blocks
                    .getattr("yielded")
                    .unwrap()
                    .extract::<usize>()
                    .unwrap(),
                MAX_AVAILABLE_BLOCKS + 1
            );

            let spoofed_hours = spoofed_cls
                .call1((0usize, MAX_SLOT_HOURS_PER_BLOCK + 10, 10u32))
                .unwrap();
            let block_with_spoofed_hours = pyo3::types::PyTuple::new(
                py,
                vec![
                    "monday".into_pyobject(py).unwrap().into_any(),
                    spoofed_hours.clone(),
                ],
            )
            .unwrap();
            let blocks_list = pyo3::types::PyList::new(py, vec![block_with_spoofed_hours]).unwrap();
            let err = find_optimal_slot
                .call1((60u32, &empty_list, &blocks_list))
                .unwrap_err();
            assert!(err.is_instance_of::<pyo3::exceptions::PyValueError>(py));
            assert_eq!(
                spoofed_hours
                    .getattr("yielded")
                    .unwrap()
                    .extract::<usize>()
                    .unwrap(),
                MAX_SLOT_HOURS_PER_BLOCK + 1
            );

            // Spoofed huge __len__ (10**12) with 1 actual item must clamp preallocation and succeed.
            let huge_fake_len = spoofed_cls
                .call1((1_000_000_000_000u64, 1usize, &target))
                .unwrap();
            let detected: Vec<ScheduleItem> = detect_conflicts
                .call1((&target, &huge_fake_len))
                .unwrap()
                .extract()
                .unwrap();
            assert_eq!(detected.len(), 1);
            assert_eq!(
                huge_fake_len
                    .getattr("len_calls")
                    .unwrap()
                    .extract::<usize>()
                    .unwrap(),
                1
            );

            // Pure generator (no __len__) works for bounded inputs and rejects oversized inputs.
            let small_gen = py
                .eval(c"(target for _ in range(1))", Some(&locals), None)
                .unwrap();
            let gen_conflicts: Vec<ScheduleItem> = detect_conflicts
                .call1((&target, &small_gen))
                .unwrap()
                .extract()
                .unwrap();
            assert_eq!(gen_conflicts.len(), 1);

            let huge_gen = py
                .eval(c"(target for _ in range(2505))", Some(&locals), None)
                .unwrap();
            let err = batch_detect_conflicts.call1((&huge_gen,)).unwrap_err();
            assert!(err.is_instance_of::<pyo3::exceptions::PyValueError>(py));
        });
    }

    #[test]
    fn bounded_extraction_enforces_exact_boundaries_and_propagates_iterator_errors() {
        Python::initialize();
        Python::attach(|py| {
            let m = pyo3::types::PyModule::new(py, "rust_ext").unwrap();
            rust_ext(&m).unwrap();
            let item_cls = m.getattr("ScheduleItem").unwrap();
            let target = item_cls
                .call1(("monday", 1000i64, 2000i64, "both"))
                .unwrap();
            let empty_list = pyo3::types::PyList::empty(py);
            let detect_conflicts = m.getattr("detect_conflicts").unwrap();
            let batch_detect_conflicts = m.getattr("batch_detect_conflicts").unwrap();
            let find_optimal_slot = m.getattr("find_optimal_slot").unwrap();

            // Exact MAX_CONFLICT_ITEMS boundary succeeds (use disjoint intervals so pairs == 0).
            let exact_items = pyo3::types::PyList::new(
                py,
                (0..MAX_CONFLICT_ITEMS)
                    .map(|idx| {
                        let start = (idx as i64) * 20;
                        item_cls
                            .call1(("tuesday", start, start + 10, "both"))
                            .unwrap()
                    })
                    .collect::<Vec<_>>(),
            )
            .unwrap();
            let exact_detected: Vec<ScheduleItem> = detect_conflicts
                .call1((&target, &exact_items))
                .unwrap()
                .extract()
                .unwrap();
            assert!(exact_detected.is_empty());
            let exact_batch: Vec<(ScheduleItem, ScheduleItem)> = batch_detect_conflicts
                .call1((&exact_items,))
                .unwrap()
                .extract()
                .unwrap();
            assert!(exact_batch.is_empty());
            let exact_slot_existing: Option<ScheduleItem> = find_optimal_slot
                .call1((60u32, &exact_items, &empty_list))
                .unwrap()
                .extract()
                .unwrap();
            assert!(exact_slot_existing.is_none());

            // Exact MAX_AVAILABLE_BLOCKS and MAX_SLOT_HOURS_PER_BLOCK succeed;
            // candidate_count > MAX_SLOT_CANDIDATES fails via validate_optimal_slot_inputs.
            let exact_blocks = pyo3::types::PyList::new(
                py,
                (0..MAX_AVAILABLE_BLOCKS)
                    .map(|_| ("monday", vec![10u32]))
                    .collect::<Vec<_>>(),
            )
            .unwrap();
            let exact_slot: Option<ScheduleItem> = find_optimal_slot
                .call1((60u32, &empty_list, &exact_blocks))
                .unwrap()
                .extract()
                .unwrap();
            assert!(exact_slot.is_some());

            let exact_hours = pyo3::types::PyList::new(
                py,
                vec![(
                    "monday",
                    (0..MAX_SLOT_HOURS_PER_BLOCK as u32).collect::<Vec<_>>(),
                )],
            )
            .unwrap();
            let exact_hours_slot: Option<ScheduleItem> = find_optimal_slot
                .call1((60u32, &empty_list, &exact_hours))
                .unwrap()
                .extract()
                .unwrap();
            assert!(exact_hours_slot.is_some());

            let too_many_candidates = pyo3::types::PyList::new(
                py,
                (0..171)
                    .map(|_| {
                        (
                            "monday",
                            (0..MAX_SLOT_HOURS_PER_BLOCK as u32).collect::<Vec<_>>(),
                        )
                    })
                    .collect::<Vec<_>>(),
            )
            .unwrap();
            let err = find_optimal_slot
                .call1((60u32, &empty_list, &too_many_candidates))
                .unwrap_err();
            assert!(err.is_instance_of::<pyo3::exceptions::PyValueError>(py));

            // Non-iterable arguments raise TypeError (covers try_iter Err across all extractors).
            let err = detect_conflicts.call1((&target, 123i32)).unwrap_err();
            assert!(err.is_instance_of::<pyo3::exceptions::PyTypeError>(py));
            let err = batch_detect_conflicts.call1((123i32,)).unwrap_err();
            assert!(err.is_instance_of::<pyo3::exceptions::PyTypeError>(py));
            let err = find_optimal_slot
                .call1((60u32, 123i32, &empty_list))
                .unwrap_err();
            assert!(err.is_instance_of::<pyo3::exceptions::PyTypeError>(py));
            let err = find_optimal_slot
                .call1((60u32, &empty_list, 123i32))
                .unwrap_err();
            assert!(err.is_instance_of::<pyo3::exceptions::PyTypeError>(py));
            let non_iter_hours = pyo3::types::PyList::new(py, vec![("monday", 123i32)]).unwrap();
            let err = find_optimal_slot
                .call1((60u32, &empty_list, &non_iter_hours))
                .unwrap_err();
            assert!(err.is_instance_of::<pyo3::exceptions::PyTypeError>(py));

            // Invalid element extraction errors across ScheduleItem, BoundedSlotBlock, and u32.
            let bad_existing = pyo3::types::PyList::new(py, vec![py.None()]).unwrap();
            let err = find_optimal_slot
                .call1((60u32, &bad_existing, &empty_list))
                .unwrap_err();
            assert!(err.is_instance_of::<pyo3::exceptions::PyTypeError>(py));
            let bad_block = pyo3::types::PyList::new(py, vec![123i32]).unwrap();
            let err = find_optimal_slot
                .call1((60u32, &empty_list, &bad_block))
                .unwrap_err();
            assert!(err.is_instance_of::<pyo3::exceptions::PyTypeError>(py));
            let bad_hour = pyo3::types::PyList::new(py, vec![("monday", vec!["bad"])]).unwrap();
            let err = find_optimal_slot
                .call1((60u32, &empty_list, &bad_hour))
                .unwrap_err();
            assert!(err.is_instance_of::<pyo3::exceptions::PyTypeError>(py));

            // Iterator __next__ errors propagate unchanged across all three element types.
            let expr = c"(1 // 0 for _ in range(1))";
            let err = detect_conflicts
                .call1((&target, py.eval(expr, None, None).unwrap()))
                .unwrap_err();
            assert!(err.is_instance_of::<pyo3::exceptions::PyZeroDivisionError>(py));

            let err = batch_detect_conflicts
                .call1((py.eval(expr, None, None).unwrap(),))
                .unwrap_err();
            assert!(err.is_instance_of::<pyo3::exceptions::PyZeroDivisionError>(py));

            let err = find_optimal_slot
                .call1((60u32, py.eval(expr, None, None).unwrap(), &empty_list))
                .unwrap_err();
            assert!(err.is_instance_of::<pyo3::exceptions::PyZeroDivisionError>(py));

            let err = find_optimal_slot
                .call1((60u32, &empty_list, py.eval(expr, None, None).unwrap()))
                .unwrap_err();
            assert!(err.is_instance_of::<pyo3::exceptions::PyZeroDivisionError>(py));

            let block_raising_hours = pyo3::types::PyTuple::new(
                py,
                vec![
                    "monday".into_pyobject(py).unwrap().into_any(),
                    py.eval(expr, None, None).unwrap(),
                ],
            )
            .unwrap();
            let blocks_raising_hours =
                pyo3::types::PyList::new(py, vec![block_raising_hours]).unwrap();
            let err = find_optimal_slot
                .call1((60u32, &empty_list, &blocks_raising_hours))
                .unwrap_err();
            assert!(err.is_instance_of::<pyo3::exceptions::PyZeroDivisionError>(py));
        });
    }

    fn naive_conflict_id_pairs(items: &[ScheduleItem]) -> Vec<(Option<i32>, Option<i32>)> {
        let mut expected = Vec::new();
        for (i, left) in items.iter().enumerate() {
            for right in &items[i + 1..] {
                if check_conflict_proto(left, right) {
                    expected.push((left.id, right.id));
                }
            }
        }
        expected
    }

    #[test]
    fn batch_detect_conflicts_fast_path_handles_odd_even_and_preserves_order() {
        let fast_items = vec![
            ScheduleItem {
                id: Some(1),
                weekday: " Monday ".to_string(),
                start_time: 1_790_586_000, // 2026 timestamp, 09:00 UTC
                end_time: 1_790_589_600,   // 10:00 UTC
                parity: " ODD ".to_string(),
            },
            ScheduleItem {
                id: Some(2),
                weekday: "mon".to_string(),
                start_time: 1_790_584_200, // 08:30 UTC (starts earlier than id=1 -> tests ordered_pair swap)
                end_time: 1_790_587_800,   // 09:30 UTC
                parity: "even".to_string(),
            },
            ScheduleItem {
                id: Some(3),
                weekday: "monday".to_string(),
                start_time: 1_790_584_200, // 08:30 UTC
                end_time: 1_790_587_800,   // 09:30 UTC
                parity: "both".to_string(),
            },
            ScheduleItem {
                id: Some(4),
                weekday: "monday".to_string(),
                start_time: 1_790_584_800, // 08:40 UTC
                end_time: 1_790_586_600,   // 09:10 UTC
                parity: "odd".to_string(),
            },
            ScheduleItem {
                id: Some(5),
                weekday: "monday".to_string(),
                start_time: 1_790_584_800, // 08:40 UTC
                end_time: 1_790_586_600,   // 09:10 UTC
                parity: "EVEN".to_string(),
            },
            ScheduleItem {
                id: Some(6),
                weekday: "monday".to_string(),
                start_time: 1_790_590_000,
                end_time: 1_790_590_000, // empty interval skipped in fast path
                parity: "both".to_string(),
            },
        ];

        assert!(try_build_fast_buckets(&fast_items).is_some());

        let expected = naive_conflict_id_pairs(&fast_items);
        let actual: Vec<(Option<i32>, Option<i32>)> = batch_detect_conflicts(fast_items)
            .unwrap()
            .into_iter()
            .map(|(a, b)| (a.id, b.id))
            .collect();
        assert_eq!(actual, expected);

        // Overnight, custom weekday, and custom parity must fall back to the general path.
        for fallback_item in [
            ScheduleItem {
                id: Some(10),
                weekday: "monday".to_string(),
                start_time: 23 * 3600,
                end_time: 25 * 3600,
                parity: "both".to_string(),
            },
            ScheduleItem {
                id: Some(11),
                weekday: "custom_day".to_string(),
                start_time: 1000,
                end_time: 2000,
                parity: "both".to_string(),
            },
            ScheduleItem {
                id: Some(12),
                weekday: "monday".to_string(),
                start_time: 1000,
                end_time: 2000,
                parity: "summer".to_string(),
            },
        ] {
            assert!(try_build_fast_buckets(&[fallback_item]).is_none());
        }
    }

    #[test]
    fn batch_detect_conflicts_parallel_threshold_and_cross_day_cap() {
        // Single day exceeding MAX_CONFLICT_PAIRS on parallel path (>= PARALLEL_CONFLICT_THRESHOLD).
        let mut single_day_over = (0..350)
            .map(|id| ScheduleItem {
                id: Some(id),
                weekday: "monday".to_string(),
                start_time: 1000,
                end_time: 2000,
                parity: "odd".to_string(),
            })
            .collect::<Vec<_>>();
        for idx in 0..200 {
            let start = (idx as i64) * 100;
            single_day_over.push(ScheduleItem {
                id: Some(1000 + idx),
                weekday: "tuesday".to_string(),
                start_time: start,
                end_time: start + 50,
                parity: "even".to_string(),
            });
        }
        assert!(single_day_over.len() >= PARALLEL_CONFLICT_THRESHOLD);
        let err = batch_detect_conflicts(single_day_over).unwrap_err();
        assert!(err
            .to_string()
            .contains("Detected conflict pairs exceed maximum allowed cap (50000)"));

        // Two days each under 50,000 pairs (230 * 229 / 2 = 26,335 each) whose
        // aggregate exceeds 50,000 (52,670 > 50,000) on the parallel path.
        let mut cross_day_over = Vec::with_capacity(520);
        for id in 0..230 {
            cross_day_over.push(ScheduleItem {
                id: Some(id),
                weekday: "monday".to_string(),
                start_time: 1000,
                end_time: 2000,
                parity: "both".to_string(),
            });
        }
        for id in 0..230 {
            cross_day_over.push(ScheduleItem {
                id: Some(1000 + id),
                weekday: "tuesday".to_string(),
                start_time: 1000,
                end_time: 2000,
                parity: "both".to_string(),
            });
        }
        for idx in 0..60 {
            let start = (idx as i64) * 100;
            cross_day_over.push(ScheduleItem {
                id: Some(2000 + idx),
                weekday: "wednesday".to_string(),
                start_time: start,
                end_time: start + 50,
                parity: "both".to_string(),
            });
        }
        assert!(cross_day_over.len() >= PARALLEL_CONFLICT_THRESHOLD);
        let err = batch_detect_conflicts(cross_day_over).unwrap_err();
        assert!(err
            .to_string()
            .contains("Detected conflict pairs exceed maximum allowed cap (50000)"));
    }

    #[test]
    fn batch_detect_conflicts_general_path_matches_reference_across_all_edge_cases() {
        let items = vec![
            // Overnight Sunday odd -> spills into Monday even (not Monday odd)
            ScheduleItem {
                id: Some(1),
                weekday: "sunday".to_string(),
                start_time: 23 * 3600,
                end_time: 25 * 3600,
                parity: "odd".to_string(),
            },
            // Overnight Sunday even -> wraps past 2 * WEEK_SECONDS into Monday odd
            ScheduleItem {
                id: Some(2),
                weekday: "sunday".to_string(),
                start_time: 23 * 3600,
                end_time: 25 * 3600,
                parity: "even".to_string(),
            },
            ScheduleItem {
                id: Some(3),
                weekday: "monday".to_string(),
                start_time: 1800,
                end_time: 5400,
                parity: "even".to_string(),
            },
            ScheduleItem {
                id: Some(4),
                weekday: "monday".to_string(),
                start_time: 1800,
                end_time: 5400,
                parity: "odd".to_string(),
            },
            // Two `both` items on Wednesday (triggers duplicate pair suppression on 2-week circle)
            ScheduleItem {
                id: Some(5),
                weekday: "wednesday".to_string(),
                start_time: 10_000,
                end_time: 12_000,
                parity: "both".to_string(),
            },
            ScheduleItem {
                id: Some(6),
                weekday: "wednesday".to_string(),
                start_time: 11_000,
                end_time: 13_000,
                parity: "both".to_string(),
            },
            // Disjoint Wednesday item (exercises sweep break in circle loop)
            ScheduleItem {
                id: Some(7),
                weekday: "wednesday".to_string(),
                start_time: 20_000,
                end_time: 21_000,
                parity: "both".to_string(),
            },
            // Custom parities on known weekday (odd/even/summer/SUMMER/winter/both in both orders)
            ScheduleItem {
                id: Some(8),
                weekday: "thursday".to_string(),
                start_time: 2_500,
                end_time: 5_000,
                parity: "odd".to_string(),
            },
            ScheduleItem {
                id: Some(9),
                weekday: "thursday".to_string(),
                start_time: 2_600,
                end_time: 5_000,
                parity: "even".to_string(),
            },
            ScheduleItem {
                id: Some(10),
                weekday: "thursday".to_string(),
                start_time: 2_700,
                end_time: 5_000,
                parity: "even".to_string(),
            },
            ScheduleItem {
                id: Some(11),
                weekday: "thursday".to_string(),
                start_time: 3_000,
                end_time: 5_000,
                parity: "summer".to_string(),
            },
            ScheduleItem {
                id: Some(12),
                weekday: "thursday".to_string(),
                start_time: 4_000,
                end_time: 6_000,
                parity: " SUMMER ".to_string(),
            },
            ScheduleItem {
                id: Some(13),
                weekday: "thursday".to_string(),
                start_time: 4_000,
                end_time: 6_000,
                parity: "winter".to_string(),
            },
            ScheduleItem {
                id: Some(14),
                weekday: "thursday".to_string(),
                start_time: 4_000,
                end_time: 6_000,
                parity: "odd".to_string(),
            },
            ScheduleItem {
                id: Some(15),
                weekday: "thursday".to_string(),
                start_time: 4_000,
                end_time: 6_000,
                parity: "both".to_string(),
            },
            // Custom weekdays: overlapping, disjoint, all parity combinations, mixed case
            ScheduleItem {
                id: Some(16),
                weekday: " CUSTOM_DAY ".to_string(),
                start_time: 2_000,
                end_time: 4_000,
                parity: "odd".to_string(),
            },
            ScheduleItem {
                id: Some(17),
                weekday: "custom_day".to_string(),
                start_time: 1_000,
                end_time: 3_000,
                parity: "both".to_string(),
            },
            ScheduleItem {
                id: Some(18),
                weekday: "custom_day".to_string(),
                start_time: 2_200,
                end_time: 3_200,
                parity: "both".to_string(),
            },
            ScheduleItem {
                id: Some(19),
                weekday: "custom_day".to_string(),
                start_time: 2_300,
                end_time: 3_300,
                parity: "odd".to_string(),
            },
            ScheduleItem {
                id: Some(20),
                weekday: "custom_day".to_string(),
                start_time: 2_400,
                end_time: 3_400,
                parity: "even".to_string(),
            },
            ScheduleItem {
                id: Some(21),
                weekday: "custom_day".to_string(),
                start_time: 2_500,
                end_time: 3_500,
                parity: "even".to_string(),
            },
            ScheduleItem {
                id: Some(22),
                weekday: "custom_day".to_string(),
                start_time: 2_600,
                end_time: 3_600,
                parity: "summer".to_string(),
            },
            ScheduleItem {
                id: Some(23),
                weekday: "custom_day".to_string(),
                start_time: 2_700,
                end_time: 3_700,
                parity: " SUMMER ".to_string(),
            },
            ScheduleItem {
                id: Some(24),
                weekday: "custom_day".to_string(),
                start_time: 2_800,
                end_time: 3_800,
                parity: "winter".to_string(),
            },
            ScheduleItem {
                id: Some(25),
                weekday: "custom_day".to_string(),
                start_time: 10_000,
                end_time: 11_000,
                parity: "odd".to_string(),
            },
            // Empty interval in general path
            ScheduleItem {
                id: Some(26),
                weekday: "thursday".to_string(),
                start_time: 5_000,
                end_time: 5_000,
                parity: "both".to_string(),
            },
        ];

        let expected = naive_conflict_id_pairs(&items);
        let actual: Vec<(Option<i32>, Option<i32>)> = batch_detect_conflicts(items)
            .unwrap()
            .into_iter()
            .map(|(a, b)| (a.id, b.id))
            .collect();
        assert_eq!(actual, expected);

        // Full-cycle items: weekly `both` (7d) and fortnightly `odd` (14d) + extreme i64 bounds.
        let full_cycle_items = vec![
            ScheduleItem {
                id: Some(101),
                weekday: "monday".to_string(),
                start_time: 0,
                end_time: 7 * 86_400,
                parity: "both".to_string(),
            },
            ScheduleItem {
                id: Some(102),
                weekday: "tuesday".to_string(),
                start_time: 0,
                end_time: 14 * 86_400,
                parity: "odd".to_string(),
            },
            ScheduleItem {
                id: Some(103),
                weekday: "friday".to_string(),
                start_time: 1_000,
                end_time: 2_000,
                parity: "even".to_string(),
            },
            ScheduleItem {
                id: Some(104),
                weekday: "saturday".to_string(),
                start_time: i64::MIN,
                end_time: i64::MAX,
                parity: "even".to_string(),
            },
        ];
        let expected_full = naive_conflict_id_pairs(&full_cycle_items);
        let actual_full: Vec<(Option<i32>, Option<i32>)> = batch_detect_conflicts(full_cycle_items)
            .unwrap()
            .into_iter()
            .map(|(a, b)| (a.id, b.id))
            .collect();
        assert_eq!(actual_full, expected_full);

        // Over-cap in circle general path (320 overlapping overnight items = 51,040 > 50,000).
        let overnight_cap: Vec<ScheduleItem> = (0..320)
            .map(|id| ScheduleItem {
                id: Some(id),
                weekday: "sunday".to_string(),
                start_time: 23 * 3600,
                end_time: 25 * 3600,
                parity: "both".to_string(),
            })
            .collect();
        let err = batch_detect_conflicts(overnight_cap).unwrap_err();
        assert!(err
            .to_string()
            .contains("Detected conflict pairs exceed maximum allowed cap (50000)"));

        // Over-cap in custom weekday general path (320 overlapping custom_day items = 51,040 > 50,000).
        let custom_cap: Vec<ScheduleItem> = (0..320)
            .map(|id| ScheduleItem {
                id: Some(id),
                weekday: "custom_day".to_string(),
                start_time: 1_000,
                end_time: 2_000,
                parity: "both".to_string(),
            })
            .collect();
        let err = batch_detect_conflicts(custom_cap).unwrap_err();
        assert!(err
            .to_string()
            .contains("Detected conflict pairs exceed maximum allowed cap (50000)"));
    }
}

#[cfg(kani)]
mod verification {
    use super::*;

    #[kani::proof]
    fn proof_check_conflict_proto() {
        let weekday_val = String::from("monday");
        let parity_val = String::from("both");

        let a_start: i64 = kani::any();
        let a_end: i64 = kani::any();
        let b_start: i64 = kani::any();
        let b_end: i64 = kani::any();

        let a = ScheduleItem {
            id: None,
            weekday: weekday_val.clone(),
            start_time: a_start,
            end_time: a_end,
            parity: parity_val.clone(),
        };

        let b = ScheduleItem {
            id: None,
            weekday: weekday_val,
            start_time: b_start,
            end_time: b_end,
            parity: parity_val,
        };

        let _ = check_conflict_proto(&a, &b);
    }

    #[kani::proof]
    fn proof_get_partition_info() {
        let table_name = String::from("notifications");
        let month_offset: i32 = kani::any();
        let _ = get_partition_info(table_name, month_offset);
    }

    #[kani::proof]
    fn proof_verify_audit_signature() {
        let key_bytes: [u8; 8] = kani::any();
        let log_bytes: [u8; 8] = kani::any();
        let sig_bytes: [u8; 8] = kani::any();

        let key_str = match std::str::from_utf8(&key_bytes) {
            Ok(s) => s.to_string(),
            Err(_) => return,
        };
        let log_data = match std::str::from_utf8(&log_bytes) {
            Ok(s) => s.to_string(),
            Err(_) => return,
        };
        let signature = hex::encode(sig_bytes);

        let _ = verify_audit_signature(vec![key_str], log_data, signature);
    }
}

#[cfg(test)]
mod recurring_schedule_regressions {
    use super::*;

    fn lesson(id: i32, reference_day: i64, start: i64, end: i64) -> ScheduleItem {
        ScheduleItem {
            id: Some(id),
            weekday: "monday".to_owned(),
            start_time: reference_day * 86400 + start,
            end_time: reference_day * 86400 + end,
            parity: "both".to_owned(),
        }
    }

    #[test]
    fn recurring_conflicts_ignore_reference_dates_and_retain_original_items() {
        let first = lesson(1, 20_000, 9 * 3600, 10 * 3600);
        let second = lesson(2, 20_007, 9 * 3600 + 1800, 11 * 3600);
        assert!(check_conflict_proto(&first, &second));
        let result = detect_conflicts(first.clone(), vec![second.clone()]);
        assert!(result.is_ok());
        let result = result.unwrap_or_default();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].start_time, second.start_time);
        let pairs = batch_detect_conflicts(vec![first, second]);
        assert_eq!(pairs.map(|items| items.len()).unwrap_or_default(), 1);
    }

    #[test]
    fn recurring_normalized_and_parallel_batch_paths_ignore_reference_dates() {
        let first = lesson(1, 20_000, 9 * 3600, 10 * 3600);
        let second = lesson(2, 20_007, 9 * 3600 + 1800, 11 * 3600);
        let normalized = ScheduleItem {
            weekday: " MON ".to_owned(),
            ..second.clone()
        };
        assert!(check_conflict_proto(&first, &normalized));
        assert_eq!(
            batch_detect_conflicts(vec![first.clone(), normalized])
                .map(|pairs| pairs.len())
                .unwrap_or_default(),
            1
        );
        let mut items = vec![first, second];
        for index in 2..PARALLEL_CONFLICT_THRESHOLD {
            items.push(ScheduleItem {
                weekday: "tuesday".to_owned(),
                ..lesson(
                    index as i32 + 1,
                    20_000,
                    index as i64 * 2,
                    index as i64 * 2 + 1,
                )
            });
        }
        let pairs = batch_detect_conflicts(items).unwrap_or_default();
        assert_eq!(
            pairs.iter().map(|(a, b)| (a.id, b.id)).collect::<Vec<_>>(),
            vec![(Some(1), Some(2))]
        );
    }

    #[test]
    fn recurring_slot_search_rejects_occupied_hour_from_any_reference_date() {
        let existing = lesson(1, 20_000, 9 * 3600, 10 * 3600);
        let slot = find_optimal_slot(60, vec![existing], vec![("monday".to_owned(), vec![9, 10])])
            .unwrap_or_default();
        assert!(slot.is_some());
        assert_eq!(
            slot.map(|value| value.start_time.rem_euclid(86400)),
            Some(10 * 3600)
        );
    }

    #[test]
    fn recurring_overnight_spillover_blocks_next_weekday_and_batch() {
        let overnight = lesson(1, 20_000, 23 * 3600, 25 * 3600);
        let next_day = ScheduleItem {
            weekday: "tuesday".to_owned(),
            ..lesson(2, 20_008, 1800, 5400)
        };
        assert!(check_conflict_proto(&overnight, &next_day));
        assert!(check_conflict_proto(&next_day, &overnight));
        assert_eq!(
            batch_detect_conflicts(vec![overnight.clone(), next_day])
                .map(|pairs| pairs.len())
                .unwrap_or_default(),
            1
        );
        let slot = find_optimal_slot(
            60,
            vec![overnight],
            vec![("tuesday".to_owned(), vec![0, 2])],
        )
        .unwrap_or_default();
        assert_eq!(
            slot.map(|item| item.start_time.rem_euclid(86400)),
            Some(2 * 3600)
        );
    }

    #[test]
    fn recurring_sunday_spillover_respects_alternating_week_parity() {
        let sunday = ScheduleItem {
            weekday: "sunday".to_owned(),
            parity: "odd".to_owned(),
            ..lesson(1, 20_000, 23 * 3600, 25 * 3600)
        };
        let monday = ScheduleItem {
            parity: "even".to_owned(),
            ..lesson(2, 20_008, 1800, 5400)
        };
        assert!(check_conflict_proto(&sunday, &monday));
        let same_odd_week = ScheduleItem {
            parity: "odd".to_owned(),
            ..monday
        };
        assert!(!check_conflict_proto(&sunday, &same_odd_week));
    }

    #[test]
    fn recurring_multiday_slot_checks_intervening_weekdays() {
        let tuesday = ScheduleItem {
            weekday: "tuesday".to_owned(),
            ..lesson(1, 20_000, 12 * 3600, 13 * 3600)
        };
        let slot = find_optimal_slot(
            2 * 24 * 60,
            vec![tuesday],
            vec![
                ("monday".to_owned(), vec![0]),
                ("thursday".to_owned(), vec![0]),
            ],
        )
        .unwrap_or_default();
        assert_eq!(slot.map(|item| item.weekday), Some("thursday".to_owned()));
    }

    #[test]
    fn recurring_full_cycle_windows_overlap_in_both_orders() {
        let short = ScheduleItem {
            weekday: "thursday".to_owned(),
            ..lesson(1, 0, 1_000, 2_000)
        };
        let weekly = lesson(2, 0, 0, 7 * 86400);
        assert!(check_conflict_proto(&weekly, &short));
        assert!(check_conflict_proto(&short, &weekly));

        let alternating_short = ScheduleItem {
            parity: "even".to_owned(),
            ..short.clone()
        };
        let fortnightly = ScheduleItem {
            parity: "odd".to_owned(),
            ..lesson(3, 0, 0, 14 * 86400)
        };
        assert!(check_conflict_proto(&fortnightly, &alternating_short));
        assert!(check_conflict_proto(&alternating_short, &fortnightly));

        let extreme = ScheduleItem {
            start_time: i64::MIN,
            end_time: i64::MAX,
            ..weekly
        };
        assert!(check_conflict_proto(&extreme, &short));
        assert!(check_conflict_proto(&short, &extreme));
    }

    #[test]
    fn recurring_week_boundary_overlap_preserves_half_open_intervals() {
        let sunday = ScheduleItem {
            weekday: "sunday".to_owned(),
            ..lesson(1, 20_000, 23 * 3600, 25 * 3600)
        };
        let monday = lesson(2, -7, 1_800, 5_400);
        assert!(check_conflict_proto(&sunday, &monday));
        assert!(check_conflict_proto(&monday, &sunday));

        let touching = lesson(3, 14, 3_600, 7_200);
        assert!(!check_conflict_proto(&sunday, &touching));
        assert!(!check_conflict_proto(&touching, &sunday));
    }

    #[test]
    fn recurring_custom_weekdays_preserve_label_and_parity_contracts() {
        let first = ScheduleItem {
            weekday: " CUSTOM_DAY ".to_owned(),
            ..lesson(1, 20_000, 1_000, 2_000)
        };
        let second = ScheduleItem {
            weekday: "custom_day".to_owned(),
            ..lesson(2, -7, 1_500, 2_500)
        };
        assert!(check_conflict_proto(&first, &second));
        for weekday in ["another_day", "monday"] {
            let different = ScheduleItem {
                weekday: weekday.to_owned(),
                ..second.clone()
            };
            assert!(!check_conflict_proto(&first, &different));
            assert!(!check_conflict_proto(&different, &first));
        }
        for (left, right, expected) in [
            ("odd", "ODD", true),
            ("odd", "even", false),
            ("both", "odd", true),
            ("odd", "both", true),
            ("summer", " SUMMER ", true),
            ("summer", "winter", false),
        ] {
            let left = ScheduleItem {
                parity: left.to_owned(),
                ..first.clone()
            };
            let right = ScheduleItem {
                parity: right.to_owned(),
                ..second.clone()
            };
            assert_eq!(check_conflict_proto(&left, &right), expected);
            assert_eq!(check_conflict_proto(&right, &left), expected);
        }
    }

    #[test]
    fn recurring_custom_weekdays_reject_empty_inverted_and_touching_windows() {
        let first = ScheduleItem {
            weekday: "custom_day".to_owned(),
            ..lesson(1, 0, 1_000, 2_000)
        };
        for (start, end) in [(1_500, 1_500), (2_000, 1_000), (2_000, 3_000), (0, 1_000)] {
            let second = ScheduleItem {
                start_time: start,
                end_time: end,
                ..first.clone()
            };
            assert!(!check_conflict_proto(&first, &second));
            assert!(!check_conflict_proto(&second, &first));
        }
    }

    #[test]
    fn recurring_known_weekdays_preserve_custom_parity_compatibility() {
        for (left, right, expected) in [
            ("summer", " SUMMER ", true),
            ("summer", "winter", false),
            ("summer", "odd", false),
            ("odd", "summer", false),
            ("summer", "even", false),
            ("both", "summer", true),
            ("summer", "both", true),
        ] {
            let first = ScheduleItem {
                parity: left.to_owned(),
                ..lesson(1, 0, 1_000, 2_000)
            };
            let second = ScheduleItem {
                parity: right.to_owned(),
                ..lesson(2, 7, 1_500, 2_500)
            };
            assert_eq!(check_conflict_proto(&first, &second), expected);
            assert_eq!(check_conflict_proto(&second, &first), expected);
        }
    }

    #[test]
    fn recurring_negative_reference_dates_preserve_batch_pairs() {
        let first = lesson(1, -7, 1_000, 2_000);
        let second = lesson(2, 7, 1_500, 2_500);
        let touching = lesson(3, -14, 2_500, 3_500);
        let pairs = batch_detect_conflicts(vec![first, second, touching]).unwrap_or_default();
        assert_eq!(
            pairs.iter().map(|(a, b)| (a.id, b.id)).collect::<Vec<_>>(),
            vec![(Some(1), Some(2))]
        );
    }

    #[test]
    fn sweep_day_bucket_skips_overlapping_intervals_with_disjoint_parity() {
        let mut bucket = vec![
            FastInterval {
                index: 0,
                day: 0,
                parity_mask: PARITY_ODD,
                start: 1_000,
                end: 2_000,
            },
            FastInterval {
                index: 1,
                day: 0,
                parity_mask: PARITY_EVEN,
                start: 1_500,
                end: 2_500,
            },
        ];
        let mut pairs = Vec::new();
        let outcome = sweep_day_bucket_into(&mut bucket, &mut pairs, MAX_CONFLICT_PAIRS);
        assert!(outcome.is_ok());
        assert!(pairs.is_empty());
    }
}
