/**
 * useScheduleReminders — Notification reminders for schedule lessons.
 * Wave 66 (Idea #11). Uses Notification API + Service Worker.
 * Reminder preferences stored in IndexedDB via idb-keyval.
 * Lesson times and the reminder day follow the campus zone, as the schedule grid does.
 */
import { useState, useEffect, useCallback, useRef } from "react"
import { useTranslation } from "react-i18next"
import * as idbKeyval from "idb-keyval"
import { type Lesson, parseMinutes } from "@/components/schedule/scheduleUtils"
import { logError } from "@/app/logger"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { useAuthStore } from "@/stores/useAuthStore"
import { getCampusClockParts, getCampusDateKey } from "@/utils/campusTimezone"

const REMINDER_PREFS_KEY = "schedule:reminder-prefs"
const REMINDED_TODAY_KEY = "schedule:reminded-today"
const DAY_MS = 24 * 60 * 60 * 1000

type ReminderTiming = 0 | 5 | 10 | 15 | 30

export interface ReminderPrefs {
  /** Minutes before lesson start. 0 = disabled */
  minutesBefore: ReminderTiming
  /** Per-lesson overrides (lessonId → minutesBefore). 0 = disabled for that lesson */
  overrides: Record<string, ReminderTiming>
}

const DEFAULT_PREFS: ReminderPrefs = {
  minutesBefore: 15,
  overrides: {},
}

/** The campus calendar day and wall-clock milliseconds since campus midnight. */
function readCampusClock(now: Date, timeZone: string | null) {
  const clock = getCampusClockParts(now, timeZone)
  if (clock === null) return null
  const wallSeconds = (clock.hour * 60 + clock.minute) * 60 + clock.second
  return { dayKey: clock.dateKey, msOfDay: wallSeconds * 1000 + (now.getTime() % 1000) }
}

export function useScheduleReminders(todayLessons: Lesson[]) {
  const { t } = useTranslation(["schedule"])
  const timeZone = useCampusTimezone()
  const userId = useAuthStore((s) => s.user?.id ?? null)
  const remindedPrefix = userId ? `${REMINDED_TODAY_KEY}:${userId}` : REMINDED_TODAY_KEY
  const [prefs, setPrefsState] = useState<ReminderPrefs>(DEFAULT_PREFS)
  const [permission, setPermission] = useState<NotificationPermission>("default")
  const [dayKey, setDayKey] = useState(() => getCampusDateKey(new Date(), timeZone))
  const [hydratedDay, setHydratedDay] = useState<string | null>(null)
  const timersRef = useRef<ReturnType<typeof setTimeout>[]>([])
  const remindedRef = useRef<Set<string>>(new Set())

  // Follow the campus calendar day. Each check re-reads the campus clock, so a
  // newly known zone, a late timer (sleep) or a DST-length day that fires the
  // midnight timer early never leaves a stale day scope.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const followCampusDay = () => {
      const campusNow = readCampusClock(new Date(), timeZone)
      if (campusNow === null || campusNow.dayKey !== dayKey) {
        setDayKey(campusNow === null ? null : campusNow.dayKey)
        return
      }
      timer = setTimeout(followCampusDay, DAY_MS - campusNow.msOfDay)
    }
    followCampusDay()

    return () => clearTimeout(timer)
  }, [dayKey, timeZone])

  // Load prefs and the current campus day's reminded IDs from IndexedDB.
  useEffect(() => {
    let cancelled = false
    setHydratedDay(null)
    remindedRef.current = new Set()

    const storedPrefs = idbKeyval.get<ReminderPrefs>(REMINDER_PREFS_KEY).catch((err) => {
      logError("[schedule:reminders]", err)
      return undefined
    })
    // Without the campus zone there is no campus day whose reminders to restore.
    const todayKey = dayKey === null ? null : `${remindedPrefix}:${dayKey}`
    const remindedIds =
      todayKey === null
        ? undefined
        : idbKeyval.get<string[]>(todayKey).catch((err) => {
            logError("[schedule:reminders]", err)
            return undefined
          })

    // Prune stale historical daily reminder keys for this scope so IDB stays bounded.
    // A scope's day keys are `<prefix>:<day>`: requiring no further colon keeps the
    // unscoped prefix (auth still loading) off every account's `<prefix>:<user>:<day>`.
    if (
      todayKey !== null &&
      typeof idbKeyval.keys === "function" &&
      typeof idbKeyval.del === "function"
    ) {
      const prefixWithColon = `${remindedPrefix}:`
      void idbKeyval
        .keys()
        .then((allKeys) =>
          Promise.all(
            allKeys
              .filter(
                (key): key is string =>
                  typeof key === "string" &&
                  key.startsWith(prefixWithColon) &&
                  !key.includes(":", prefixWithColon.length) &&
                  key !== todayKey
              )
              .map((staleKey) => idbKeyval.del(staleKey))
          )
        )
        .catch(() => undefined)
    }

    void Promise.all([storedPrefs, remindedIds]).then(([stored, ids]) => {
      if (cancelled) return
      if (stored) setPrefsState(stored)
      remindedRef.current = new Set(ids ?? [])
      setHydratedDay(dayKey)
    })

    return () => {
      cancelled = true
    }
  }, [dayKey, remindedPrefix])

  // Check notification permission
  useEffect(() => {
    if ("Notification" in window) {
      setPermission(Notification.permission)
    }
  }, [])

  // Update prefs
  const setPrefs = useCallback(async (update: Partial<ReminderPrefs>) => {
    setPrefsState((prev) => {
      const next = { ...prev, ...update }
      idbKeyval.set(REMINDER_PREFS_KEY, next).catch((err) => logError("[schedule:reminders]", err))
      return next
    })
  }, [])

  // Request notification permission
  const requestPermission = useCallback(async (): Promise<boolean> => {
    if (!("Notification" in window)) return false
    if (Notification.permission === "granted") {
      setPermission("granted")
      return true
    }
    const result = await Notification.requestPermission()
    setPermission(result)
    return result === "granted"
  }, [])

  // Schedule reminders for today's lessons.
  // Timer lifecycle: when deps change (prefs, lessons, permission), the cleanup
  // function clears ALL pending timers before the effect re-runs and schedules
  // new ones. This prevents the race condition where old timers fire after a
  // preference change (FIX-68-04).
  useEffect(() => {
    // Lesson times are campus wall-clock times: measure "now" on the campus
    // clock, like the schedule grid, never in the browser's own zone. Remind
    // only for the campus day whose reminded IDs are loaded; none without the
    // campus zone, and none until the day scope has caught up with midnight.
    const campusNow = readCampusClock(new Date(), timeZone)
    if (campusNow === null || hydratedDay !== campusNow.dayKey) return
    const campusDay = campusNow.dayKey
    const hasAnyActiveReminder =
      prefs.minutesBefore > 0 || Object.values(prefs.overrides).some((minutes) => minutes > 0)
    if (!hasAnyActiveReminder) return
    if (permission !== "granted") {
      if (hasAnyActiveReminder && todayLessons.length > 0) {
        if (import.meta.env.DEV)
          logError("[schedule:reminders] Reminders enabled but notification permission denied")
      }
      return
    }
    if (todayLessons.length === 0) return

    const scheduledIds = new Set<string>()

    for (const lesson of todayLessons) {
      const lessonMinutesBefore = prefs.overrides[lesson.id] ?? prefs.minutesBefore
      if (lessonMinutesBefore === 0) continue

      const startMin = parseMinutes(lesson.start_time)
      if (startMin == null) continue

      const remindAtMs = (startMin - lessonMinutesBefore) * 60_000
      const delayMs = remindAtMs - campusNow.msOfDay

      // Skip if already past or already reminded
      if (delayMs <= 0) continue
      if (remindedRef.current.has(lesson.id)) continue
      if (scheduledIds.has(lesson.id)) continue
      scheduledIds.add(lesson.id)

      const timer = setTimeout(async () => {
        // Mark as reminded
        remindedRef.current.add(lesson.id)
        idbKeyval
          .set(`${remindedPrefix}:${campusDay}`, [...remindedRef.current])
          .catch((err) => logError("[schedule:reminders]", err))

        // Show notification
        const title = t("schedule:reminder.title")
        const body = t("schedule:reminder.body", {
          subject: lesson.subject ?? "",
          minutes: lessonMinutesBefore,
        })
        const options: NotificationOptions = {
          body,
          icon: "/assets/guu_logo.png",
          badge: "/assets/guu_logo.png",
          tag: `lesson-${lesson.id}`,
        }

        try {
          const reg = await navigator.serviceWorker?.ready
          if (reg) {
            await reg.showNotification(title, options)
          } else {
            new Notification(title, options)
          }
        } catch (err) {
          logError("[schedule:reminders] Notification failed", err)
        }
      }, delayMs)

      timersRef.current.push(timer)
    }

    return () => {
      for (const timer of timersRef.current) clearTimeout(timer)
      timersRef.current = []
    }
  }, [todayLessons, prefs, permission, hydratedDay, timeZone, t, remindedPrefix])

  return {
    prefs,
    setPrefs,
    permission,
    requestPermission,
    isEnabled:
      (prefs.minutesBefore > 0 || Object.values(prefs.overrides).some((minutes) => minutes > 0)) &&
      permission === "granted",
  }
}
