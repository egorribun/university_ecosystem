import { existsSync } from "node:fs"
import { link, mkdir, unlink, writeFile } from "node:fs/promises"
import path from "node:path"

export const LAB_METRICS_FORMAT = "browser-lab-metrics"
export const LAB_METRICS_SCHEMA_VERSION = 1
export const LAB_RECORD_NOTICE = "record only, not a gate"

// Exact Lighthouse 13.1.0 mobileSlow4G DevTools throttling parameters.
export const CDP_SLOW_4G_CPU_4X = Object.freeze({
  preset: "mobile-slow-4g-cpu-4x",
  cpuSlowdownMultiplier: 4,
  latencyMs: 562.5,
  downloadThroughputBps: 188743,
  uploadThroughputBps: 86400,
  connectionType: "cellular4g",
})

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value)
}

export async function applySlow4gCpu4xThrottling(cdpSession) {
  await cdpSession.send("Network.enable")
  await cdpSession.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: CDP_SLOW_4G_CPU_4X.latencyMs,
    downloadThroughput: CDP_SLOW_4G_CPU_4X.downloadThroughputBps,
    uploadThroughput: CDP_SLOW_4G_CPU_4X.uploadThroughputBps,
    connectionType: CDP_SLOW_4G_CPU_4X.connectionType,
  })
  await cdpSession.send("Emulation.setCPUThrottlingRate", {
    rate: CDP_SLOW_4G_CPU_4X.cpuSlowdownMultiplier,
  })
}

export async function clearLabThrottling(cdpSession) {
  await cdpSession.send("Emulation.setCPUThrottlingRate", { rate: 1 })
  await cdpSession.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
    connectionType: "none",
  })
}

export function median(values) {
  if (!Array.isArray(values) || values.length === 0) return null
  const sorted = values.filter(isFiniteNumber).sort((a, b) => a - b)
  if (sorted.length === 0) return null
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function nearestRankPercentile(values, percentile) {
  if (!Array.isArray(values) || values.length === 0 || !isFiniteNumber(percentile)) return null
  const sorted = values.filter(isFiniteNumber).sort((a, b) => a - b)
  if (sorted.length === 0) return null
  const clamped = Math.min(100, Math.max(0, percentile))
  const rank = Math.ceil((clamped / 100) * sorted.length)
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1))
  return sorted[index]
}

function toInteractionSummary(entry) {
  const item = {
    interactionId: entry.interactionId,
    durationMs: entry.duration,
  }
  if (typeof entry.name === "string") {
    item.name = entry.name
  }
  const hasStart = isFiniteNumber(entry.startTime)
  const hasProcessingStart = isFiniteNumber(entry.processingStart)
  const hasProcessingEnd = isFiniteNumber(entry.processingEnd)
  if (hasStart && hasProcessingStart) {
    item.inputDelayMs = Math.max(0, entry.processingStart - entry.startTime)
  }
  if (hasProcessingStart && hasProcessingEnd) {
    item.processingDurationMs = Math.max(0, entry.processingEnd - entry.processingStart)
  }
  if (hasStart && hasProcessingEnd) {
    item.presentationDelayMs = Math.max(0, entry.startTime + entry.duration - entry.processingEnd)
  }
  return item
}

export function aggregateInpEntries(entries, { totalInteractionCount } = {}) {
  if (!Array.isArray(entries)) {
    return {
      inpMs: null,
      worstMs: null,
      medianMs: null,
      interactionCount: 0,
      interactions: [],
    }
  }
  const byId = new Map()
  for (const entry of entries) {
    if (
      !Number.isInteger(entry?.interactionId) ||
      entry.interactionId <= 0 ||
      !isFiniteNumber(entry?.duration) ||
      entry.duration < 0
    ) {
      continue
    }
    const existing = byId.get(entry.interactionId)
    if (existing === undefined || entry.duration > existing.duration) {
      byId.set(entry.interactionId, entry)
    }
  }
  const interactions = Array.from(byId.values(), toInteractionSummary).sort(
    (a, b) => b.durationMs - a.durationMs || a.interactionId - b.interactionId
  )
  const reportedCount =
    Number.isInteger(totalInteractionCount) && totalInteractionCount > 0 ? totalInteractionCount : 0
  const interactionCount = Math.max(interactions.length, reportedCount)
  if (interactions.length === 0) {
    return {
      inpMs: null,
      worstMs: null,
      medianMs: null,
      interactionCount,
      interactions: [],
    }
  }
  const p98Index = Math.min(Math.max(0, Math.floor(interactionCount / 50)), interactions.length - 1)
  return {
    inpMs: interactions[p98Index].durationMs,
    worstMs: interactions[0].durationMs,
    medianMs: median(interactions.map((item) => item.durationMs)),
    interactionCount,
    interactions,
  }
}

export function aggregateClsEntries(entries) {
  const valid = Array.isArray(entries)
    ? entries.filter(
        (entry) =>
          Boolean(entry) && !entry.hadRecentInput && isFiniteNumber(entry.value) && entry.value >= 0
      )
    : []
  if (valid.length === 0) {
    return { totalCls: 0, sessionWindowCls: 0, shiftCount: 0, maxShift: 0 }
  }
  let totalCls = 0
  let maxShift = 0
  for (const entry of valid) {
    totalCls += entry.value
    if (entry.value > maxShift) {
      maxShift = entry.value
    }
  }
  let sessionWindowCls = totalCls
  if (valid.every((entry) => isFiniteNumber(entry.startTime))) {
    const sorted = [...valid].sort((a, b) => a.startTime - b.startTime)
    sessionWindowCls = 0
    let windowValue = 0
    let windowStart = sorted[0].startTime
    let prevTime = sorted[0].startTime
    for (const entry of sorted) {
      if (entry.startTime - prevTime < 1000 && entry.startTime - windowStart < 5000) {
        windowValue += entry.value
      } else {
        windowValue = entry.value
        windowStart = entry.startTime
      }
      prevTime = entry.startTime
      if (windowValue > sessionWindowCls) {
        sessionWindowCls = windowValue
      }
    }
  }
  return { totalCls, sessionWindowCls, shiftCount: valid.length, maxShift }
}

export function aggregateLongTasks(samples, thresholdMs = 50) {
  const effectiveThreshold = isFiniteNumber(thresholdMs) && thresholdMs >= 0 ? thresholdMs : 50
  const durations = []
  if (Array.isArray(samples)) {
    for (const sample of samples) {
      const value = typeof sample === "number" ? sample : sample?.duration
      if (isFiniteNumber(value) && value >= 0) {
        durations.push(value)
      }
    }
  }
  if (durations.length === 0) {
    return {
      count: 0,
      countAtOrAboveThreshold: 0,
      thresholdMs: effectiveThreshold,
      maxDurationMs: null,
      totalBlockingTimeMs: 0,
      medianDurationMs: null,
      p95DurationMs: null,
    }
  }
  let countAtOrAboveThreshold = 0
  let totalBlockingTimeMs = 0
  let maxDurationMs = 0
  for (const duration of durations) {
    if (duration >= effectiveThreshold) {
      countAtOrAboveThreshold += 1
    }
    if (duration > effectiveThreshold) {
      totalBlockingTimeMs += duration - effectiveThreshold
    }
    if (duration > maxDurationMs) {
      maxDurationMs = duration
    }
  }
  return {
    count: durations.length,
    countAtOrAboveThreshold,
    thresholdMs: effectiveThreshold,
    maxDurationMs,
    totalBlockingTimeMs,
    medianDurationMs: median(durations),
    p95DurationMs: nearestRankPercentile(durations, 95),
  }
}

export function aggregateFrameGaps(timestamps) {
  const valid = Array.isArray(timestamps) ? timestamps.filter(isFiniteNumber) : []
  if (valid.length < 2) {
    return {
      frameCount: valid.length,
      gapCount: 0,
      medianGapMs: null,
      p95GapMs: null,
      maxGapMs: null,
    }
  }
  const gaps = []
  let maxGapMs = 0
  for (let index = 1; index < valid.length; index += 1) {
    const gap = valid[index] - valid[index - 1]
    if (gap < 0) {
      throw new RangeError("frame timestamps must be ordered")
    }
    gaps.push(gap)
    if (gap > maxGapMs) {
      maxGapMs = gap
    }
  }
  return {
    frameCount: valid.length,
    gapCount: gaps.length,
    medianGapMs: median(gaps),
    p95GapMs: nearestRankPercentile(gaps, 95),
    maxGapMs,
  }
}

export function buildLabMetricsRecord({
  kind,
  environment = {},
  measurements = {},
  summary = {},
  recordedAt = new Date().toISOString(),
}) {
  return {
    schema_version: LAB_METRICS_SCHEMA_VERSION,
    format: LAB_METRICS_FORMAT,
    notice: LAB_RECORD_NOTICE,
    kind,
    recorded_at: recordedAt,
    environment,
    summary,
    measurements,
  }
}

function recordExists(outPath) {
  return new Error(`refusing to overwrite the record ${outPath}: pass a new --out`)
}

/** Fail before a run measures anything it could not write down. */
export function assertNoRecordYet(outPath) {
  if (existsSync(outPath)) throw recordExists(outPath)
}

export async function writeLabMetricsRecord(outPath, record) {
  const dir = path.dirname(outPath)
  await mkdir(dir, { recursive: true })
  const tmpPath = path.join(dir, `.${path.basename(outPath)}.${process.pid}.${Date.now()}.tmp`)
  // "wx" fails on a foreign file of this name, which is then left alone.
  await writeFile(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" })
  try {
    // A hard link, unlike a rename, never replaces an existing record.
    await link(tmpPath, outPath)
  } catch (error) {
    throw error.code === "EEXIST" ? recordExists(outPath) : error
  } finally {
    await unlink(tmpPath)
  }
}

export function isLoopbackHostname(hostname) {
  if (typeof hostname !== "string" || hostname.length === 0) {
    return false
  }
  const lower = hostname.toLowerCase()
  const normalized = lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower
  if (normalized === "localhost" || normalized === "::1") {
    return true
  }
  const ipv4Match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(normalized)
  if (!ipv4Match) {
    return false
  }
  return ipv4Match.slice(1).every((octet) => {
    const value = Number(octet)
    return value >= 0 && value <= 255
  })
}

export function validateLabBaseUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim() === "") {
    throw new Error("lab base URL must be a non-empty http(s) URL")
  }
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`unsupported lab base URL protocol: ${parsed.protocol}`)
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("lab base URL must not contain credentials")
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    throw new Error(`lab base URL must use a loopback host: ${parsed.hostname}`)
  }
  return parsed.origin
}

function normalizePathname(pathname) {
  if (typeof pathname !== "string" || pathname.length === 0) return ""
  const stripped = pathname.replace(/\/+$/u, "")
  return stripped === "" ? "/" : stripped
}

export function assessPageNavigation({
  expectedOrigin,
  expectedPathname,
  httpStatus,
  actualUrl,
} = {}) {
  if (httpStatus === null || !Number.isFinite(httpStatus)) {
    return { ok: false, reason: "navigation returned no HTTP status" }
  }
  if (httpStatus < 200 || httpStatus >= 400) {
    return { ok: false, reason: `unexpected HTTP status ${httpStatus}` }
  }
  let actual
  try {
    actual = new URL(actualUrl)
  } catch {
    return { ok: false, reason: "the page has no readable URL" }
  }
  if (actual.origin !== expectedOrigin) {
    return { ok: false, reason: `the page left ${expectedOrigin} for ${actual.origin}` }
  }
  const normalizedExpected = normalizePathname(expectedPathname)
  const normalizedActual = normalizePathname(actual.pathname)
  if (normalizedActual === "/login" && normalizedExpected !== "/login") {
    return { ok: false, reason: "redirected to /login" }
  }
  if (normalizedActual !== normalizedExpected) {
    return {
      ok: false,
      reason: `unexpected pathname ${actual.pathname} (expected ${expectedPathname})`,
    }
  }
  return { ok: true, reason: null }
}

export function assessQuiescence({
  pendingCount = 0,
  currentRevision = 0,
  lastRevision = -1,
  stablePolls = 0,
  requiredStablePolls = 2,
} = {}) {
  const nextStablePolls =
    pendingCount === 0 && currentRevision === lastRevision ? stablePolls + 1 : 0
  return {
    nextStablePolls,
    settled: nextStablePolls >= requiredStablePolls,
  }
}
