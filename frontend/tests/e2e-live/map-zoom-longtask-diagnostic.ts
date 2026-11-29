import type { TestInfo } from "@playwright/test"

/** A closed, non-identifying summary of one blocking task's measurement phase. */
export interface MapZoomDiagnosticSample {
  step: number
  phase: number
  duration: number
}

const MAX_SAMPLES = 8
const MAX_TOTAL = 999
const MAX_DURATION_MS = 60_000

export function reportMapZoomLongTasks(
  project: unknown,
  attempt: unknown,
  samples: readonly MapZoomDiagnosticSample[]
): void {
  if (
    (project !== "desktop" && project !== "mobile") ||
    (attempt !== 0 && attempt !== 1) ||
    !Array.isArray(samples) ||
    samples.length === 0
  ) {
    return
  }

  const total = Math.min(samples.length, MAX_TOTAL)
  for (let index = 0; index < Math.min(samples.length, MAX_SAMPLES); index += 1) {
    const sample: unknown = samples[index]
    if (!sample || typeof sample !== "object") continue
    const { step, phase, duration } = sample as Record<string, unknown>
    if (
      typeof step !== "number" ||
      !Number.isInteger(step) ||
      typeof phase !== "number" ||
      !Number.isInteger(phase) ||
      typeof duration !== "number" ||
      !Number.isFinite(duration) ||
      duration < 50
    ) {
      continue
    }
    const validPhase =
      (step === 0 && phase === 0) ||
      (step >= 1 && step <= 3 && phase >= 1 && phase <= 3) ||
      (step === 3 && phase === 4)
    if (!validPhase) continue

    const durationMs = Math.min(MAX_DURATION_MS, Math.ceil(duration))
    const record =
      `UE_LIVE_MAP_ZOOM_V1 project=${project} attempt=${attempt} sample=${index + 1} ` +
      `total=${total} step=${step} phase=${phase} duration_ms=${durationMs}\n`
    try {
      process.stdout.write(record)
    } catch {
      // A closed diagnostic stream must not replace the original assertion.
    }
  }
}

/** Report only closed invoker categories. LoAF is incomplete, not a CPU profile. */
export function reportMapZoomAttribution(
  project: unknown,
  attempt: unknown,
  samples: readonly { attribution?: readonly unknown[] }[]
): void {
  try {
    if (
      (project !== "desktop" && project !== "mobile") ||
      (attempt !== 0 && attempt !== 1) ||
      !Array.isArray(samples) ||
      samples.length === 0
    )
      return

    for (let index = 0; index < Math.min(samples.length, MAX_SAMPLES); index += 1) {
      const values = samples[index]?.attribution
      const categories = Array.isArray(values)
        ? (["map", "rendering"] as const).filter((category) => values.includes(category))
        : []
      for (const category of categories) {
        process.stdout.write(
          `UE_LIVE_MAP_ZOOM_ATTRIBUTION_V1 project=${project} attempt=${attempt} ` +
            `sample=${index + 1} category=${category} completeness=partial\n`
        )
      }
    }
  } catch {
    // Malformed input or a closed stream cannot replace the original assertion.
  }
}

/** Bound post-failure work independently of the acceptance measurement. */
export async function reportMapZoomAttributionBounded(
  project: unknown,
  attempt: unknown,
  sampleCount: number,
  read: () => Promise<readonly (readonly unknown[])[]>
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    if (!Number.isSafeInteger(sampleCount) || sampleCount < 1) return
    const pending = Promise.resolve()
      .then(read)
      .catch(() => [])
    const deadline = new Promise<readonly (readonly unknown[])[]>((resolve) => {
      timer = setTimeout(() => resolve([]), 250)
    })
    const attribution = await Promise.race([pending, deadline])
    reportMapZoomAttribution(
      project,
      attempt,
      Array.from({ length: Math.min(sampleCount, MAX_SAMPLES) }, (_, index) => ({
        attribution: attribution[index],
      }))
    )
  } catch {
    // Diagnostic failures never replace the original acceptance failure.
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

interface MapZoomFailureAttempt {
  project: "desktop" | "mobile"
  retry: 0 | 1
  sampleCount: number
  timeout: number
  read: () => Promise<readonly (readonly unknown[])[]>
}

const mapZoomFailures = new WeakMap<TestInfo, MapZoomFailureAttempt>()

/** Record only the exact long-task assertion failure, keyed by this attempt. */
export function markMapZoomFailure(
  info: TestInfo,
  sampleCount: number,
  read: () => Promise<readonly (readonly unknown[])[]>
): void {
  try {
    const project = info.project.name
    const retry = info.retry
    if (
      (project !== "desktop" && project !== "mobile") ||
      (retry !== 0 && retry !== 1) ||
      !Number.isSafeInteger(sampleCount) ||
      sampleCount < 1 ||
      !Number.isFinite(info.timeout) ||
      info.timeout <= 0 ||
      typeof read !== "function"
    )
      return
    mapZoomFailures.set(info, { project, retry, sampleCount, timeout: info.timeout, read })
  } catch {
    // Failure to arm optional diagnostics cannot replace the assertion.
  }
}

/** Use the separate after-hooks slot, retaining nearly all of it for teardown. */
export async function reportMapZoomAfterEach(
  info: TestInfo,
  readDeadline: (info: TestInfo) => number | null
): Promise<void> {
  try {
    const pending = mapZoomFailures.get(info)
    mapZoomFailures.delete(info)
    if (
      !pending ||
      info.status !== "failed" ||
      info.expectedStatus !== "passed" ||
      info.project.name !== pending.project ||
      info.retry !== pending.retry ||
      info.timeout !== pending.timeout
    )
      return
    const deadline = readDeadline(info)
    const teardownReserveMs = Math.max(250, pending.timeout - 1000)
    if (
      deadline === null ||
      !Number.isFinite(deadline) ||
      deadline - performance.now() < teardownReserveMs + 250 + 100
    )
      return
    await reportMapZoomAttributionBounded(
      pending.project,
      pending.retry,
      pending.sampleCount,
      pending.read
    )
  } catch {
    // Optional post-failure diagnostics cannot replace the original error.
  }
}
