/**
 * useScheduleConfig — i18n-driven config parsing for weekdays & lesson types.
 * Extracted from useScheduleData for separation of concerns.
 * Pure memoized computations, no side effects.
 */
import { useMemo, useCallback } from "react"
import { useTranslation } from "react-i18next"
import {
  type Lesson,
  type WeekdayConfig,
  type LessonTypeConfig,
  minimalWeekdayFallback,
  minimalLessonTypeFallback,
  defaultLessonTypeColor,
} from "@/components/schedule/scheduleUtils"

/**
 * Safely cast i18n returnObjects result to a Record. Returns empty object if
 * the value is not a plain object — prevents runtime crashes from unexpected
 * i18n structure.
 */
function asRecord(val: unknown): Record<string, unknown> {
  if (val && typeof val === "object" && !Array.isArray(val)) return val as Record<string, unknown>
  return {}
}

export function useScheduleConfig() {
  const { t } = useTranslation(["schedule"])

  // ============================================================================
  // WEEKDAY CONFIGURATION
  // ============================================================================

  const weekdayConfigs = useMemo(() => {
    const items = asRecord(t("schedule:weekdays.items", { returnObjects: true }))
    const rawOrder = t("schedule:weekdays.order", { returnObjects: true })
    const fallbackById = new Map(minimalWeekdayFallback.map((item) => [item.id, item]))
    // Items missing from the configured order are appended below, in their own key order.
    const baseOrder = Array.isArray(rawOrder)
      ? rawOrder.filter((id): id is string => typeof id === "string" && id.length > 0)
      : []

    const configs: WeekdayConfig[] = []
    const seen = new Set<string>()

    const toConfig = (id: string, value?: unknown): WeekdayConfig => {
      const fallback = fallbackById.get(id) ?? {
        id,
        backend: [id],
        long: id,
        short: id.slice(0, 3),
      }
      const entry =
        value && typeof value === "object" && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : undefined
      let backend: string[] = []
      if (Array.isArray(entry?.backend)) {
        backend = entry.backend.filter(
          (item): item is string => typeof item === "string" && item.length > 0
        )
      } else if (typeof entry?.backend === "string" && entry.backend.length > 0) {
        backend = [entry.backend]
      }
      if (backend.length === 0) backend = [...fallback.backend]
      const long =
        typeof entry?.long === "string" && entry.long.length > 0 ? entry.long : fallback.long
      const short =
        typeof entry?.short === "string" && entry.short.length > 0 ? entry.short : fallback.short
      return { id, backend, long, short }
    }

    for (const id of baseOrder) {
      seen.add(id)
      configs.push(toConfig(id, items[id]))
    }
    for (const [id, value] of Object.entries(items)) {
      if (seen.has(id)) continue
      configs.push(toConfig(id, value))
    }
    if (configs.length === 0) return [...minimalWeekdayFallback]
    return configs
  }, [t])

  const weekdayBackend = useMemo(
    () => weekdayConfigs.map((config) => config.backend[0]!),
    [weekdayConfigs]
  )
  const weekdayLabels = useMemo(() => weekdayConfigs.map((config) => config.long), [weekdayConfigs])
  const weekdayShort = useMemo(() => weekdayConfigs.map((config) => config.short), [weekdayConfigs])

  const weekdayLabelMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const config of weekdayConfigs) {
      map.set(config.id, config.long)
      for (const backend of config.backend) {
        map.set(backend, config.long)
      }
    }
    return map
  }, [weekdayConfigs])

  const getDayLabel = useCallback(
    (value: string) => weekdayLabelMap.get(value) ?? value,
    [weekdayLabelMap]
  )

  const weekdayCanonicalMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const config of weekdayConfigs) {
      const primary = config.backend[0]!
      map.set(config.id, primary)
      for (const backend of config.backend) {
        map.set(backend, primary)
      }
    }
    return map
  }, [weekdayConfigs])

  const normalizeLessons = useCallback(
    (lessons: Lesson[]) => {
      let changed = false
      const normalized = lessons.map((lesson) => {
        if (!lesson) return lesson
        const canonical = weekdayCanonicalMap.get(lesson.weekday)
        if (!canonical || canonical === lesson.weekday) return lesson
        changed = true
        return { ...lesson, weekday: canonical }
      })
      return changed ? normalized : lessons
    },
    [weekdayCanonicalMap]
  )

  // ============================================================================
  // LESSON TYPE CONFIGURATION
  // ============================================================================

  const lessonTypeConfigs = useMemo(() => {
    const items = asRecord(t("schedule:lessonTypes.items", { returnObjects: true }))
    const rawOrder = t("schedule:lessonTypes.order", { returnObjects: true })
    // Items missing from the configured order are appended below, in their own key order.
    const baseOrder = Array.isArray(rawOrder)
      ? rawOrder.filter((id): id is string => typeof id === "string" && id.length > 0)
      : []
    const configs: LessonTypeConfig[] = []
    const seen = new Set<string>()
    const toConfig = (id: string, value?: unknown): LessonTypeConfig => {
      const fallback = {
        id,
        backend: [id],
        label: id,
        color: defaultLessonTypeColor,
      }
      const entry =
        value && typeof value === "object" && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : undefined
      let backend: string[] = []
      if (Array.isArray(entry?.backend)) {
        backend = entry.backend.filter(
          (item): item is string => typeof item === "string" && item.length > 0
        )
      } else if (typeof entry?.backend === "string" && entry.backend.length > 0) {
        backend = [entry.backend]
      }
      if (backend.length === 0) backend = [...fallback.backend]
      const label =
        typeof entry?.label === "string" && entry.label.length > 0 ? entry.label : fallback.label
      const color =
        typeof entry?.color === "string" && entry.color.length > 0 ? entry.color : fallback.color
      return { id, backend, label, color }
    }
    for (const id of baseOrder) {
      seen.add(id)
      configs.push(toConfig(id, items[id]))
    }
    for (const [id, value] of Object.entries(items)) {
      if (seen.has(id)) continue
      configs.push(toConfig(id, value))
    }
    if (configs.length === 0) return [minimalLessonTypeFallback]
    return configs
  }, [t])

  const lessonTypeById = useMemo(
    () => new Map(lessonTypeConfigs.map((config) => [config.id, config])),
    [lessonTypeConfigs]
  )
  const lessonTypeByBackend = useMemo(() => {
    const map = new Map<string, LessonTypeConfig>()
    for (const config of lessonTypeConfigs) {
      for (const backend of config.backend) {
        map.set(backend, config)
      }
    }
    return map
  }, [lessonTypeConfigs])

  const lessonTypeLabels = useMemo(() => {
    const map = new Map<string, string>()
    for (const config of lessonTypeConfigs) {
      map.set(config.id, config.label)
      for (const backend of config.backend) {
        map.set(backend, config.label)
      }
    }
    return map
  }, [lessonTypeConfigs])

  const lessonTypeOptions = useMemo(
    () => lessonTypeConfigs.map((config) => ({ value: config.id, label: config.label })),
    [lessonTypeConfigs]
  )
  const defaultLessonType = lessonTypeOptions[0]!.value

  const getLessonTypeColor = useCallback(
    (value?: string | null) => {
      if (!value) return defaultLessonTypeColor
      const match = lessonTypeById.get(value) ?? lessonTypeByBackend.get(value)
      return match?.color ?? defaultLessonTypeColor
    },
    [lessonTypeByBackend, lessonTypeById]
  )

  const toBackendLessonType = useCallback(
    (value?: string | null) => {
      if (!value) return ""
      const match = lessonTypeById.get(value)
      if (match) return match.backend[0]!
      return value
    },
    [lessonTypeById]
  )

  const toLessonTypeId = useCallback(
    (value?: string | null) => {
      if (!value) return ""
      const match = lessonTypeById.get(value) ?? lessonTypeByBackend.get(value)
      return match?.id ?? value
    },
    [lessonTypeByBackend, lessonTypeById]
  )

  return {
    weekdayConfigs,
    weekdayBackend,
    weekdayLabels,
    weekdayShort,
    getDayLabel,
    normalizeLessons,
    lessonTypeConfigs,
    lessonTypeLabels,
    lessonTypeOptions,
    defaultLessonType,
    getLessonTypeColor,
    toBackendLessonType,
    toLessonTypeId,
  }
}
