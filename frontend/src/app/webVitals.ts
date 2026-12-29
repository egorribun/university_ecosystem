import type { Metric } from "web-vitals"
import { onCLS, onFCP, onINP, onLCP, onTTFB } from "web-vitals"
import { logDebug } from "@/app/logger"

type MetricRating = Metric["rating"]

export interface CustomMetric extends Omit<Metric, "name"> {
  name: string
  /** Bounded, non-personal context for the observation, for example a queue name and reason. */
  label?: string
}

export type WebVitalMetric = Metric | CustomMetric
export type WebVitalReporter = (metric: WebVitalMetric) => void

type ExtendedEnv = ImportMetaEnv & {
  VITE_ENABLE_WEB_VITALS?: string
  VITE_WEB_VITALS_ENDPOINT?: string
}

// `undefined` is the uninitialized state; unlike an eagerly assigned boolean
// this cannot be replaced by Stryker's initial-value mutant without changing
// the observable first registration.
let initialized: boolean | undefined
let reporterRef: WebVitalReporter | undefined

const TRUE_VALUES = new Set(["true", "1", "yes"])

function isEnabled(value: string | undefined): boolean {
  if (!value) return false
  const normalized = value.trim().toLowerCase()
  return TRUE_VALUES.has(normalized)
}

function hasLabel(metric: WebVitalMetric): metric is WebVitalMetric & { label: string } {
  return typeof (metric as { label?: unknown }).label === "string"
}

function sendMetric(endpoint: string, metric: WebVitalMetric): void {
  const payloadObject: Record<string, unknown> = {
    name: metric.name,
    value: metric.value,
    delta: metric.delta,
    id: metric.id,
    rating: metric.rating,
    navigationType: metric.navigationType,
  }

  if (hasLabel(metric)) {
    payloadObject.label = metric.label
  }

  const payload = JSON.stringify(payloadObject)

  if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
    const BlobCtor = typeof Blob === "function" ? Blob : undefined
    if (BlobCtor === undefined) {
      // Continue to the fetch fallback below when Blob is unavailable.
    } else {
      // BlobCtor is the native callable constructor and the payload is always
      // a finite JSON string, so construction is safe before the transport
      // error boundary. Only sendBeacon failures need the fetch fallback.
      const blob = new BlobCtor([payload], { type: "application/json" })
      try {
        if (navigator.sendBeacon(endpoint, blob)) return
      } catch (_error) {
        // Fallback to fetch below; ignore transport errors
      }
    }
  }

  if (typeof fetch === "function") {
    void fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: payload,
      keepalive: true,
      credentials: "omit",
    }).catch(() => {
      // Swallow network errors — observability should not break the app
    })
  }
}

function createReporter(env: ExtendedEnv): WebVitalReporter | undefined {
  const endpoint = env.VITE_WEB_VITALS_ENDPOINT
  if (endpoint) {
    return (metric) => {
      sendMetric(endpoint, metric)
    }
  }

  if (typeof console !== "undefined") {
    return (metric) => {
      logDebug(`[web-vitals] ${metric.name}`, {
        value: metric.value,
        delta: metric.delta,
        rating: metric.rating,
      })
    }
  }

  return undefined
}

export function initWebVitals(env: ExtendedEnv = import.meta.env as ExtendedEnv): boolean {
  if (initialized === true) {
    return true
  }

  if (env.DEV || env.MODE === "test") {
    return false
  }

  if (!isEnabled(env.VITE_ENABLE_WEB_VITALS)) {
    return false
  }

  if (typeof window === "undefined" || typeof document === "undefined") {
    return false
  }

  const reporter = createReporter(env)
  if (!reporter) {
    return false
  }

  onCLS(reporter)
  onFCP(reporter)
  onINP(reporter)
  onLCP(reporter)
  onTTFB(reporter)

  reporterRef = reporter
  initialized = true
  return true
}

export function resetWebVitalsForTesting(): void {
  initialized = undefined
  reporterRef = undefined
}

export function resolveRating(
  value: number,
  [goodThreshold, needsImprovementThreshold]: [number, number]
): MetricRating {
  if (value <= goodThreshold) {
    return "good"
  }

  if (value <= needsImprovementThreshold) {
    return "needs-improvement"
  }

  return "poor"
}

export function resolveNavigationType(): WebVitalMetric["navigationType"] {
  if (typeof performance === "undefined" || typeof performance.getEntriesByType !== "function") {
    return "navigate"
  }

  const navigationEntry = performance.getEntriesByType("navigation")[0] as
    PerformanceNavigationTiming | undefined
  if (!navigationEntry || !navigationEntry.type) {
    return "navigate"
  }

  if (navigationEntry.type === "back_forward") {
    return "back-forward"
  }

  return navigationEntry.type as WebVitalMetric["navigationType"]
}

export function createCustomMetric(
  name: string,
  value: number,
  thresholds: [number, number],
  label?: string
): CustomMetric {
  return {
    name,
    value,
    delta: value,
    rating: resolveRating(value, thresholds),
    id: `${name}-${Date.now()}`,
    entries: [],
    navigationType: resolveNavigationType(),
    navigationId: 0,
    ...(label === undefined ? {} : { label }),
  }
}

const BOOTSTRAP_TTI_THRESHOLDS: [number, number] = [3800, 7300]

export function reportBootstrapTTI(duration: number): boolean {
  if (!reporterRef) {
    return false
  }

  const metric = createCustomMetric("APP_TTI", duration, BOOTSTRAP_TTI_THRESHOLDS)
  reporterRef(metric)
  return true
}

/** Any dead-lettered record is a failed delivery, so a single observation already rates poor. */
const OFFLINE_DEAD_LETTER_THRESHOLDS: [number, number] = [0, 0]

/**
 * Records one dead-lettered offline record through the active reporter. Returns false when no
 * reporter is active. The label carries only the queue name and the failure reason.
 */
export function reportOfflineDeadLetter(deadLetter: { store: string; reason: string }): boolean {
  if (!reporterRef) {
    return false
  }

  const metric = createCustomMetric(
    "OFFLINE_DEAD_LETTER",
    1,
    OFFLINE_DEAD_LETTER_THRESHOLDS,
    `${deadLetter.store}:${deadLetter.reason}`
  )
  reporterRef(metric)
  return true
}
