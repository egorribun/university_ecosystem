import type { Page } from "@playwright/test"

export interface LongTaskSample {
  startTime: number
  duration: number
}

export interface ZoomPhaseMark {
  step: number
  phase: number
  at: number
}

export type MapZoomAttributionCategory = "map" | "rendering"

export interface MeasuredLongTaskSample {
  duration: number
  step: number
  phase: number
}

export interface WindowWithMapZoomObserver extends Window {
  __mapZoomLongTaskObserver?: PerformanceObserver
  __mapZoomLongTaskSamples?: LongTaskSample[]
  __mapZoomMeasurementStartedAt?: number
  __mapZoomPhaseMarks?: ZoomPhaseMark[]
  __mapZoomAttributionPending?: {
    samples: LongTaskSample[]
    marks: ZoomPhaseMark[]
    ordered: boolean
    threshold: number
  }
}

/** Classify by task start, retaining timing origins only inside the page. */
export async function stopLongTaskMeasurement(
  page: Page,
  diagnosticThresholdMs?: number
): Promise<MeasuredLongTaskSample[]> {
  return page.evaluate(async (threshold) => {
    const measurementWindow = window as WindowWithMapZoomObserver
    const marks = measurementWindow.__mapZoomPhaseMarks ?? []
    marks.push({ step: 3, phase: 4, at: performance.now() })
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    })

    const observer = measurementWindow.__mapZoomLongTaskObserver
    const samples = measurementWindow.__mapZoomLongTaskSamples ?? []
    const startedAt = measurementWindow.__mapZoomMeasurementStartedAt ?? Number.POSITIVE_INFINITY

    for (const entry of observer?.takeRecords() ?? []) {
      if (entry.entryType === "longtask") {
        samples.push({ startTime: entry.startTime, duration: entry.duration })
      }
    }
    observer?.disconnect()

    const ordered =
      marks.length === 10 &&
      marks.every((mark, index) => {
        const expectedStep = index === 9 ? 3 : Math.floor(index / 3) + 1
        const expectedPhase = index === 9 ? 4 : (index % 3) + 1
        return (
          mark.step === expectedStep &&
          mark.phase === expectedPhase &&
          Number.isFinite(mark.at) &&
          (index === 0 || mark.at >= marks[index - 1]!.at)
        )
      })
    const zoomSamples = samples.filter((sample) => sample.startTime >= startedAt)
    delete measurementWindow.__mapZoomAttributionPending
    if (
      typeof threshold === "number" &&
      Number.isFinite(threshold) &&
      threshold > 0 &&
      zoomSamples.some((sample) => sample.duration >= threshold)
    ) {
      // Keep the original in-page times only for a later, post-failure read.
      measurementWindow.__mapZoomAttributionPending = {
        samples: zoomSamples,
        marks,
        ordered,
        threshold,
      }
    }
    delete measurementWindow.__mapZoomLongTaskObserver
    delete measurementWindow.__mapZoomLongTaskSamples
    delete measurementWindow.__mapZoomMeasurementStartedAt
    delete measurementWindow.__mapZoomPhaseMarks
    return zoomSamples.map((sample) => {
      let phase: ZoomPhaseMark | undefined
      if (ordered) {
        for (const mark of marks) {
          if (mark.at > sample.startTime) break
          phase = mark
        }
      }
      return { duration: sample.duration, step: phase?.step ?? 0, phase: phase?.phase ?? 0 }
    })
  }, diagnosticThresholdMs)
}

/** Read bounded LoAF invokers after failure; never return timestamps or sources. */
export async function readMapZoomAttribution(
  page: Page
): Promise<readonly (readonly MapZoomAttributionCategory[])[]> {
  return page.evaluate(() => {
    const measurementWindow = window as WindowWithMapZoomObserver
    const pending = measurementWindow.__mapZoomAttributionPending
    delete measurementWindow.__mapZoomAttributionPending
    if (!pending) return []

    const attribution = new Map<number, Set<MapZoomAttributionCategory>>()
    for (let index = 0; index < pending.samples.length && attribution.size < 8; index += 1) {
      if (pending.samples[index]!.duration >= pending.threshold) attribution.set(index, new Set())
    }
    if (attribution.size > 0 && pending.ordered && pending.samples.length <= 999) {
      let loafObserver: PerformanceObserver | undefined
      try {
        if (PerformanceObserver.supportedEntryTypes.includes("long-animation-frame")) {
          loafObserver = new PerformanceObserver(() => undefined)
          loafObserver.observe({ type: "long-animation-frame", buffered: true })
          // Do not wait for asynchronous delivery; an absent record is unknown.
          const frames = loafObserver.takeRecords().slice(0, 200)
          for (const entry of frames) {
            if (entry.entryType !== "long-animation-frame") continue
            const frame = entry as PerformanceEntry & {
              scripts?: readonly {
                startTime: number
                sourceURL: string
                forcedStyleAndLayoutDuration?: number
              }[]
            }
            for (const script of (frame.scripts ?? []).slice(0, 128)) {
              if (!Number.isFinite(script.startTime)) continue
              // Duration is quantized; avoid a 1 ms ambiguity at task ends.
              const matches = pending.samples.reduce<number[]>((indexes, sample, index) => {
                if (
                  script.startTime >= sample.startTime &&
                  script.startTime < sample.startTime + sample.duration - 1
                )
                  indexes.push(index)
                return indexes
              }, [])
              if (matches.length !== 1) continue
              const index = matches[0]!
              const categories = attribution.get(index)
              if (!categories) continue
              const task = pending.samples[index]!
              if (
                !Number.isFinite(frame.startTime) ||
                !Number.isFinite(frame.duration) ||
                frame.startTime >= task.startTime + task.duration ||
                task.startTime >= frame.startTime + frame.duration ||
                pending.marks.some(
                  (mark) =>
                    mark.at >= task.startTime - 1 && mark.at <= task.startTime + task.duration + 1
                )
              )
                continue

              // This names only an invoker in the dedicated map-library chunk;
              // its callback may also invoke other code. Mixed chunks are unclassified.
              let mapInvoker = false
              try {
                const source = new URL(script.sourceURL)
                mapInvoker =
                  source.origin === globalThis.location.origin &&
                  /^\/assets\/vendor-map-[A-Za-z0-9_-]+\.js$/u.test(source.pathname) &&
                  source.search === "" &&
                  source.hash === ""
              } catch {
                // Unusable source identifiers produce no invoker category.
              }
              if (mapInvoker) categories.add("map")
              if (
                typeof script.forcedStyleAndLayoutDuration === "number" &&
                Number.isFinite(script.forcedStyleAndLayoutDuration) &&
                script.forcedStyleAndLayoutDuration > 0
              )
                categories.add("rendering")
            }
          }
        }
      } catch {
        // No diagnostic failure may alter the original acceptance result.
        for (const categories of attribution.values()) categories.clear()
      } finally {
        try {
          loafObserver?.disconnect()
        } catch {
          // The original observer has already stopped.
        }
      }
    }
    return [...attribution.values()].map((categories) => [...categories])
  })
}
