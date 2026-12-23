import { renderHook, act } from "@testing-library/react"
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"

import { mockBrowserTimeZone } from "@/tests/helpers/browserTimeZone"

const { idbGet, idbSet, idbKeys, idbDel, logError, campus } = vi.hoisted(() => ({
  idbGet: vi.fn(),
  idbSet: vi.fn(),
  idbKeys: vi.fn(),
  idbDel: vi.fn(),
  logError: vi.fn(),
  campus: { timeZone: "UTC" as string | null },
}))
vi.mock("idb-keyval", () => ({ get: idbGet, set: idbSet, keys: idbKeys, del: idbDel }))
vi.mock("@/app/logger", () => ({ logError }))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}))
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => campus.timeZone,
}))

import { useScheduleReminders, type ReminderPrefs } from "@/hooks/useScheduleReminders"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"

const notifications: Array<{ title: string; options?: NotificationOptions }> = []
let requestPermissionMock: Mock<() => Promise<NotificationPermission>>

class MockNotification {
  static permission: NotificationPermission = "default"
  static requestPermission = () => requestPermissionMock()
  title: string
  options?: NotificationOptions
  constructor(title: string, options?: NotificationOptions) {
    this.title = title
    this.options = options
    notifications.push({ title, options })
  }
}

const lesson = (over: Partial<Lesson> = {}): Lesson => ({
  id: "l1",
  weekday: "monday",
  parity: "both",
  start_time: "12:00",
  end_time: "13:30",
  subject: "Linear Algebra",
  teacher: "Dr. Ivanova",
  room: "ГУК-305",
  lesson_type: "lecture",
  ...over,
})

const flush = () =>
  act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })

let browser: ReturnType<typeof mockBrowserTimeZone> | undefined

/** The browser's own zone; reminders must not depend on it. */
function setBrowserZone(timeZone: string) {
  browser = mockBrowserTimeZone(timeZone)
}

beforeEach(() => {
  idbGet.mockReset().mockResolvedValue(undefined)
  idbSet.mockReset().mockResolvedValue(undefined)
  idbKeys.mockReset().mockResolvedValue([])
  idbDel.mockReset().mockResolvedValue(undefined)
  logError.mockReset()
  notifications.length = 0
  requestPermissionMock = vi.fn<() => Promise<NotificationPermission>>(async () => "granted")
  MockNotification.permission = "default"
  vi.stubGlobal("Notification", MockNotification)
  campus.timeZone = "UTC"
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  browser?.restore()
  browser = undefined
})

describe("useScheduleReminders", () => {
  it("follows the campus day to the next one exactly at campus midnight", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T23:59:20.300Z"))
    const reminderDays = () =>
      idbGet.mock.calls.flatMap(([key]) =>
        typeof key === "string" ? (key.match(/\d{4}-\d{2}-\d{2}$/) ?? []) : []
      )

    const { unmount } = renderHook(() => useScheduleReminders([]))
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(39_699)
      })
      expect(new Set(reminderDays())).toEqual(new Set(["2026-06-15"]))

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(new Set(reminderDays())).toEqual(new Set(["2026-06-15", "2026-06-16"]))
    } finally {
      unmount()
    }
  })

  it("defaults to 15-minutes-before and disabled when permission is default", async () => {
    const { result } = renderHook(() => useScheduleReminders([]))
    await flush()
    expect(result.current.prefs.minutesBefore).toBe(15)
    expect(result.current.permission).toBe("default")
    expect(result.current.isEnabled).toBe(false)
  })

  it("loads stored prefs from IndexedDB on mount", async () => {
    const stored: ReminderPrefs = { minutesBefore: 30, overrides: {} }
    idbGet.mockImplementation((key: string) =>
      Promise.resolve(key === "schedule:reminder-prefs" ? stored : undefined)
    )
    const { result } = renderHook(() => useScheduleReminders([]))
    await flush()
    expect(result.current.prefs.minutesBefore).toBe(30)
  })

  it("reports enabled reminders when notification permission is not granted", async () => {
    renderHook(() => useScheduleReminders([lesson()]))
    await flush()

    expect(logError).toHaveBeenCalledWith(
      "[schedule:reminders] Reminders enabled but notification permission denied"
    )
  })

  it("reflects granted permission from the Notification API", async () => {
    MockNotification.permission = "granted"
    const { result } = renderHook(() => useScheduleReminders([]))
    await flush()
    expect(result.current.permission).toBe("granted")
    expect(result.current.isEnabled).toBe(true)
  })

  it("requestPermission returns true immediately when already granted", async () => {
    MockNotification.permission = "granted"
    const { result } = renderHook(() => useScheduleReminders([]))
    await flush()
    let granted: boolean | undefined
    await act(async () => {
      granted = await result.current.requestPermission()
    })
    expect(granted).toBe(true)
    expect(requestPermissionMock).not.toHaveBeenCalled()
  })

  it("requestPermission asks the Notification API when permission is default", async () => {
    const { result } = renderHook(() => useScheduleReminders([]))
    await flush()
    let granted: boolean | undefined
    await act(async () => {
      granted = await result.current.requestPermission()
    })
    expect(requestPermissionMock).toHaveBeenCalledOnce()
    expect(granted).toBe(true)
    expect(result.current.permission).toBe("granted")
  })

  it("reports a denied permission result without enabling reminders", async () => {
    requestPermissionMock.mockResolvedValueOnce("denied" as NotificationPermission)
    const { result } = renderHook(() => useScheduleReminders([]))
    await flush()

    let granted: boolean | undefined
    await act(async () => {
      granted = await result.current.requestPermission()
    })

    expect(granted).toBe(false)
    expect(result.current.permission).toBe("denied")
    expect(result.current.isEnabled).toBe(false)
  })

  it("setPrefs updates state and persists to IndexedDB", async () => {
    const { result } = renderHook(() => useScheduleReminders([]))
    await flush()
    await act(async () => {
      await result.current.setPrefs({ minutesBefore: 5 })
    })
    expect(result.current.prefs.minutesBefore).toBe(5)
    expect(idbSet).toHaveBeenCalledWith(
      "schedule:reminder-prefs",
      expect.objectContaining({ minutesBefore: 5 })
    )
  })

  it("keeps updated preferences and reports an IndexedDB write failure", async () => {
    const writeError = new Error("preferences unavailable")
    idbSet.mockRejectedValueOnce(writeError)
    const { result } = renderHook(() => useScheduleReminders([]))
    await flush()

    await act(async () => {
      await result.current.setPrefs({ minutesBefore: 30 })
      await Promise.resolve()
    })

    expect(result.current.prefs.minutesBefore).toBe(30)
    expect(logError).toHaveBeenCalledWith("[schedule:reminders]", writeError)
  })

  it("does not emit development diagnostics in production mode", async () => {
    vi.stubEnv("DEV", false)

    renderHook(() => useScheduleReminders([lesson()]))
    await flush()

    expect(logError).not.toHaveBeenCalledWith(
      "[schedule:reminders] Reminders enabled but notification permission denied"
    )
  })

  it("schedules and fires a reminder notification for an upcoming lesson", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"))
    MockNotification.permission = "granted"
    renderHook(() => useScheduleReminders([lesson({ start_time: "12:00" })]))
    // Flush the mount effect (permission read + IDB loads) under fake timers
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    // remindAt = 720 (12:00) - 15 = 705 min; now = 600 (10:00) → delay 105 min
    await act(async () => {
      await vi.advanceTimersByTimeAsync(105 * 60_000 + 100)
    })
    expect(notifications.length).toBeGreaterThanOrEqual(1)
    expect(notifications[0]!.title).toBe("schedule:reminder.title")
  })

  it("uses the campus calendar date for reminded storage", async () => {
    vi.useFakeTimers()
    // 00:30 on 16 June in Moscow while a UTC browser is still on 15 June.
    vi.setSystemTime(new Date("2026-06-15T21:30:00.000Z"))
    setBrowserZone("UTC")
    campus.timeZone = "Europe/Moscow"

    const { unmount } = renderHook(() => useScheduleReminders([]))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(idbGet).toHaveBeenCalledWith("schedule:reminded-today:2026-06-16")
    expect(idbGet).not.toHaveBeenCalledWith("schedule:reminded-today:2026-06-15")
    unmount()
  })

  it("uses the actual campus date when the midnight timer fires late", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T23:58:00.000Z"))

    const { unmount } = renderHook(() => useScheduleReminders([]))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(idbGet).toHaveBeenCalledWith("schedule:reminded-today:2026-06-15")

    vi.setSystemTime(new Date("2026-06-18T10:00:00.000Z"))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * 60_000)
    })

    expect(idbGet).toHaveBeenCalledWith("schedule:reminded-today:2026-06-18")
    expect(idbGet).not.toHaveBeenCalledWith("schedule:reminded-today:2026-06-16")
    unmount()
  })

  it("rehydrates reminded IDs and reschedules lessons after campus midnight", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T23:58:00.000Z"))
    MockNotification.permission = "granted"
    idbGet.mockImplementation((key: string) => {
      if (key === "schedule:reminder-prefs") return Promise.resolve(undefined)
      if (key === "schedule:reminded-today:2026-06-15") return Promise.resolve(["carry-over"])
      if (key === "schedule:reminded-today:2026-06-16") {
        return Promise.resolve(["already-new-day"])
      }
      return Promise.resolve(undefined)
    })

    const descriptor = Object.getOwnPropertyDescriptor(navigator, "serviceWorker")
    const showNotification = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { ready: Promise.resolve({ showNotification }) },
    })

    const { unmount } = renderHook(() =>
      useScheduleReminders([
        lesson({ id: "carry-over", start_time: "00:20" }),
        lesson({ id: "already-new-day", start_time: "00:20" }),
      ])
    )

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(idbGet).toHaveBeenCalledWith("schedule:reminded-today:2026-06-15")

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2 * 60_000)
      })
      expect(idbGet).toHaveBeenCalledWith("schedule:reminded-today:2026-06-16")

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60_000 + 100)
      })

      expect(showNotification).toHaveBeenCalledOnce()
      expect(showNotification).toHaveBeenCalledWith(
        "schedule:reminder.title",
        expect.objectContaining({ tag: "lesson-carry-over" })
      )
      expect(idbSet).toHaveBeenCalledOnce()
      expect(idbSet).toHaveBeenCalledWith(
        "schedule:reminded-today:2026-06-16",
        expect.arrayContaining(["already-new-day", "carry-over"])
      )
    } finally {
      unmount()
      if (descriptor) {
        Object.defineProperty(navigator, "serviceWorker", descriptor)
      } else {
        Reflect.deleteProperty(navigator, "serviceWorker")
      }
    }
  })

  it("schedules and persists duplicate lesson IDs only once", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"))
    MockNotification.permission = "granted"
    const descriptor = Object.getOwnPropertyDescriptor(navigator, "serviceWorker")
    const showNotification = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { ready: Promise.resolve({ showNotification }) },
    })

    try {
      renderHook(() =>
        useScheduleReminders([
          lesson({ id: "duplicate", start_time: "10:20" }),
          lesson({ id: "duplicate", start_time: "10:20" }),
        ])
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60_000 + 100)
      })

      expect(idbSet).toHaveBeenCalledOnce()
      expect(idbSet).toHaveBeenCalledWith("schedule:reminded-today:2026-06-15", ["duplicate"])
      expect(showNotification).toHaveBeenCalledOnce()
    } finally {
      if (descriptor) {
        Object.defineProperty(navigator, "serviceWorker", descriptor)
      } else {
        Reflect.deleteProperty(navigator, "serviceWorker")
      }
    }
  })

  it("waits for reminded IDs hydration before scheduling notifications", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"))
    MockNotification.permission = "granted"

    let resolveReminded!: (ids: string[]) => void
    const reminded = new Promise<string[]>((resolve) => {
      resolveReminded = resolve
    })
    idbGet.mockImplementation((key: string) => {
      if (key === "schedule:reminder-prefs") return Promise.resolve(undefined)
      if (key === "schedule:reminded-today:2026-06-15") return reminded
      return Promise.resolve(undefined)
    })

    const descriptor = Object.getOwnPropertyDescriptor(navigator, "serviceWorker")
    const showNotification = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { ready: Promise.resolve({ showNotification }) },
    })

    try {
      renderHook(() => useScheduleReminders([lesson({ id: "already-reminded" })]))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(105 * 60_000 + 100)
      })

      expect(showNotification).not.toHaveBeenCalled()
      expect(notifications).toHaveLength(0)

      await act(async () => {
        resolveReminded(["already-reminded"])
        await Promise.resolve()
      })
      await act(async () => {
        await vi.runOnlyPendingTimersAsync()
      })

      expect(showNotification).not.toHaveBeenCalled()
      expect(notifications).toHaveLength(0)
    } finally {
      if (descriptor) {
        Object.defineProperty(navigator, "serviceWorker", descriptor)
      } else {
        Reflect.deleteProperty(navigator, "serviceWorker")
      }
    }
  })

  it("waits for stored preferences before scheduling notifications", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"))
    MockNotification.permission = "granted"

    let resolvePrefs!: (prefs: ReminderPrefs) => void
    const storedPrefs = new Promise<ReminderPrefs>((resolve) => {
      resolvePrefs = resolve
    })
    idbGet.mockImplementation((key: string) =>
      key === "schedule:reminder-prefs" ? storedPrefs : Promise.resolve(undefined)
    )

    const descriptor = Object.getOwnPropertyDescriptor(navigator, "serviceWorker")
    const showNotification = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { ready: Promise.resolve({ showNotification }) },
    })

    try {
      renderHook(() =>
        useScheduleReminders([lesson({ id: "disabled-by-stored-prefs", start_time: "10:20" })])
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60_000 + 100)
      })

      expect(showNotification).not.toHaveBeenCalled()
      expect(notifications).toHaveLength(0)

      await act(async () => {
        resolvePrefs({ minutesBefore: 0, overrides: {} })
        await Promise.resolve()
      })
      await act(async () => {
        await vi.runOnlyPendingTimersAsync()
      })

      expect(showNotification).not.toHaveBeenCalled()
      expect(notifications).toHaveLength(0)
    } finally {
      if (descriptor) {
        Object.defineProperty(navigator, "serviceWorker", descriptor)
      } else {
        Reflect.deleteProperty(navigator, "serviceWorker")
      }
    }
  })

  it("continues scheduling after both storage hydration reads fail", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"))
    MockNotification.permission = "granted"
    const prefsError = new Error("preferences unavailable")
    const remindedError = new Error("reminded IDs unavailable")
    idbGet.mockImplementation((key: string) =>
      Promise.reject(key === "schedule:reminder-prefs" ? prefsError : remindedError)
    )

    renderHook(() => useScheduleReminders([lesson({ id: "after-read-error" })]))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(105 * 60_000 + 100)
    })

    expect(logError).toHaveBeenCalledWith("[schedule:reminders]", prefsError)
    expect(logError).toHaveBeenCalledWith("[schedule:reminders]", remindedError)
    expect(notifications).toEqual([
      expect.objectContaining({
        title: "schedule:reminder.title",
        options: expect.objectContaining({ tag: "lesson-after-read-error" }),
      }),
    ])
  })

  it("ignores pending IndexedDB hydration after unmount", async () => {
    MockNotification.permission = "granted"
    let resolvePrefs!: (prefs: ReminderPrefs | undefined) => void
    let resolveReminded!: (ids: string[] | undefined) => void
    const storedPrefs = new Promise<ReminderPrefs | undefined>((resolve) => {
      resolvePrefs = resolve
    })
    const reminded = new Promise<string[] | undefined>((resolve) => {
      resolveReminded = resolve
    })
    idbGet.mockImplementation((key: string) =>
      key === "schedule:reminder-prefs" ? storedPrefs : reminded
    )

    const { unmount } = renderHook(() => useScheduleReminders([lesson()]))
    unmount()
    await act(async () => {
      resolvePrefs({ minutesBefore: 30, overrides: {} })
      resolveReminded(["l1"])
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(notifications).toHaveLength(0)
  })

  it("falls back to the Notification constructor without a service worker", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"))
    MockNotification.permission = "granted"
    const descriptor = Object.getOwnPropertyDescriptor(navigator, "serviceWorker")
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: undefined,
    })

    try {
      renderHook(() => useScheduleReminders([lesson({ id: "no-sw" })]))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(105 * 60_000 + 100)
      })

      expect(notifications).toEqual([
        expect.objectContaining({
          title: "schedule:reminder.title",
          options: expect.objectContaining({ tag: "lesson-no-sw" }),
        }),
      ])
    } finally {
      if (descriptor) Object.defineProperty(navigator, "serviceWorker", descriptor)
    }
  })

  it("shows a reminder through an available service worker", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"))
    MockNotification.permission = "granted"
    const descriptor = Object.getOwnPropertyDescriptor(navigator, "serviceWorker")
    const showNotification = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { ready: Promise.resolve({ showNotification }) },
    })

    try {
      renderHook(() => useScheduleReminders([lesson({ id: "sw-success" })]))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(105 * 60_000 + 100)
      })

      expect(showNotification).toHaveBeenCalledWith(
        "schedule:reminder.title",
        expect.objectContaining({ tag: "lesson-sw-success" })
      )
      expect(notifications).toHaveLength(0)
    } finally {
      if (descriptor) {
        Object.defineProperty(navigator, "serviceWorker", descriptor)
      } else {
        Reflect.deleteProperty(navigator, "serviceWorker")
      }
    }
  })

  it("uses the service worker and tolerates persistence and display failures", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"))
    MockNotification.permission = "granted"
    idbSet.mockRejectedValue(new Error("persistence failed"))
    const showNotification = vi.fn().mockRejectedValue(new Error("display failed"))
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { ready: Promise.resolve({ showNotification }) },
    })

    renderHook(() => useScheduleReminders([lesson({ id: "sw-lesson", subject: null })]))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(105 * 60_000 + 100)
    })

    expect(showNotification).toHaveBeenCalledWith(
      "schedule:reminder.title",
      expect.objectContaining({ tag: "lesson-sw-lesson", body: "schedule:reminder.body" })
    )
    expect(notifications).toHaveLength(0)
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: undefined,
    })
  })

  it("skips disabled, invalid, past, overridden, and already-reminded lessons", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"))
    MockNotification.permission = "granted"
    const stored: ReminderPrefs = {
      minutesBefore: 15,
      overrides: { disabled: 0, remembered: 15, overridden: 0 },
    }
    idbGet.mockImplementation((key: string) =>
      Promise.resolve(key === "schedule:reminder-prefs" ? stored : ["remembered"])
    )

    renderHook(() =>
      useScheduleReminders([
        lesson({ id: "disabled", start_time: "12:00" }),
        lesson({ id: "invalid", start_time: "not-a-time" }),
        lesson({ id: "past", start_time: "10:10" }),
        lesson({ id: "remembered", start_time: "12:00" }),
        lesson({ id: "overridden", start_time: "12:00" }),
      ])
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(105 * 60_000 + 100)
    })

    expect(notifications).toHaveLength(0)
  })

  it("stops scheduling when reminders are disabled", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"))
    MockNotification.permission = "granted"
    const { result } = renderHook(() => useScheduleReminders([lesson({ start_time: "12:00" })]))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    await act(async () => {
      await result.current.setPrefs({ minutesBefore: 0 })
    })

    expect(result.current.isEnabled).toBe(false)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(105 * 60_000 + 100)
    })
    expect(notifications).toHaveLength(0)
  })

  it("returns false when the browser has no Notification API", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "Notification")
    Reflect.deleteProperty(window, "Notification")
    Reflect.deleteProperty(globalThis, "Notification")

    try {
      const { result } = renderHook(() => useScheduleReminders([]))
      await flush()

      await expect(result.current.requestPermission()).resolves.toBe(false)
      expect(result.current.permission).toBe("default")
    } finally {
      if (descriptor) Object.defineProperty(window, "Notification", descriptor)
    }
  })
})

describe("useScheduleReminders on the campus clock", () => {
  it.each([
    // The browser clock reads 14:10, long past the campus reminder moment.
    {
      campusZone: "America/St_Johns",
      browserZone: "Europe/Helsinki",
      now: "2026-12-01T12:10:00.000Z",
    },
    // The browser clock reads 05:40, three hours before the campus reminder moment.
    { campusZone: "Europe/Moscow", browserZone: "UTC", now: "2026-12-01T05:40:00.000Z" },
  ])(
    "fires at 08:45 campus time for a 09:00 lesson: campus $campusZone, browser $browserZone",
    async ({ campusZone, browserZone, now }) => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date(now))
      setBrowserZone(browserZone)
      campus.timeZone = campusZone
      MockNotification.permission = "granted"

      renderHook(() => useScheduleReminders([lesson({ id: "campus-0900", start_time: "09:00" })]))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(idbGet).toHaveBeenCalledWith("schedule:reminded-today:2026-12-01")

      // It is 08:40 on the campus clock: the reminder is exactly five minutes away.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60_000 - 1)
      })
      expect(notifications).toHaveLength(0)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(notifications).toEqual([
        expect.objectContaining({
          title: "schedule:reminder.title",
          options: expect.objectContaining({ tag: "lesson-campus-0900" }),
        }),
      ])
      expect(idbSet).toHaveBeenCalledWith("schedule:reminded-today:2026-12-01", ["campus-0900"])

      // Nothing fires again when the browser's clock reaches 08:45.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4 * 60 * 60_000)
      })
      expect(notifications).toHaveLength(1)
    }
  )

  it("rolls the reminder day at campus midnight, not at the browser's", async () => {
    vi.useFakeTimers()
    // 23:58 in Moscow; a UTC browser reaches its own midnight three hours later.
    vi.setSystemTime(new Date("2026-12-01T20:58:00.000Z"))
    setBrowserZone("UTC")
    campus.timeZone = "Europe/Moscow"
    MockNotification.permission = "granted"

    renderHook(() => useScheduleReminders([lesson({ id: "after-midnight", start_time: "00:20" })]))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(idbGet).toHaveBeenCalledWith("schedule:reminded-today:2026-12-01")
    expect(idbGet).not.toHaveBeenCalledWith("schedule:reminded-today:2026-12-02")

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * 60_000)
    })
    expect(idbGet).toHaveBeenCalledWith("schedule:reminded-today:2026-12-02")
    expect(notifications).toHaveLength(0)

    // The 00:20 lesson is reminded at 00:05 on the new campus day.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000)
    })
    expect(notifications).toHaveLength(1)
    expect(idbSet).toHaveBeenCalledWith("schedule:reminded-today:2026-12-02", ["after-midnight"])
  })

  it("restores and schedules nothing until the campus zone is known", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-01T08:40:00.000Z"))
    campus.timeZone = null
    MockNotification.permission = "granted"
    const stored: ReminderPrefs = { minutesBefore: 5, overrides: {} }
    idbGet.mockImplementation((key: string) =>
      Promise.resolve(key === "schedule:reminder-prefs" ? stored : undefined)
    )

    const { result, rerender } = renderHook(() =>
      useScheduleReminders([lesson({ id: "zone-late", start_time: "09:00" })])
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000)
    })

    // Preferences still load, but there is no campus day to restore or remind on.
    expect(result.current.prefs.minutesBefore).toBe(5)
    expect(idbGet.mock.calls).toEqual([["schedule:reminder-prefs"]])
    expect(notifications).toHaveLength(0)

    // 08:50 when the zone arrives: the 09:00 lesson is reminded at 08:55.
    campus.timeZone = "UTC"
    rerender()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(idbGet).toHaveBeenCalledWith("schedule:reminded-today:2026-12-01")
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1)
    })
    expect(notifications).toHaveLength(0)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(notifications).toHaveLength(1)
  })

  it("scopes reminded keys per authenticated user and prunes only stale keys for that scope", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"))
    useAuthStore.setState({ user: { id: "user-42" } as User })
    idbKeys.mockResolvedValueOnce([
      42,
      "schedule:reminder-prefs",
      "schedule:reminded-today:other-user:2020-01-01",
      "schedule:reminded-today:user-42:2026-06-15",
      "schedule:reminded-today:user-42:2020-01-01",
    ])

    try {
      const { unmount } = renderHook(() => useScheduleReminders([]))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })

      expect(idbGet).toHaveBeenCalledWith("schedule:reminded-today:user-42:2026-06-15")
      expect(idbDel).toHaveBeenCalledExactlyOnceWith("schedule:reminded-today:user-42:2020-01-01")
      unmount()
    } finally {
      useAuthStore.setState({ user: null })
    }
  })

  it("prunes only unscoped day keys while auth is loading, never an account's keys", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"))
    idbKeys.mockResolvedValueOnce([
      "schedule:reminded-today:user-42:2026-06-15",
      "schedule:reminded-today:user-42:2020-01-01",
      "schedule:reminded-today:2026-06-15",
      "schedule:reminded-today:2020-01-01",
    ])

    const { unmount } = renderHook(() => useScheduleReminders([]))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(idbGet).toHaveBeenCalledWith("schedule:reminded-today:2026-06-15")
    expect(idbDel).toHaveBeenCalledExactlyOnceWith("schedule:reminded-today:2020-01-01")
    unmount()
  })

  it("ignores IndexedDB key enumeration failures while pruning stale reminder keys", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"))
    idbKeys.mockRejectedValueOnce(new Error("keys unavailable"))

    const { result, unmount } = renderHook(() => useScheduleReminders([]))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(result.current.prefs.minutesBefore).toBe(15)
    expect(idbDel).not.toHaveBeenCalled()
    unmount()
  })

  it("keeps reminders enabled and schedules lessons with positive overrides when default minutesBefore is 0", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"))
    MockNotification.permission = "granted"
    const stored: ReminderPrefs = {
      minutesBefore: 0,
      overrides: { muted: 0, boosted: 10 },
    }
    idbGet.mockImplementation((key: string) =>
      Promise.resolve(key === "schedule:reminder-prefs" ? stored : undefined)
    )

    const { result, unmount } = renderHook(() =>
      useScheduleReminders([
        lesson({ id: "muted", start_time: "10:15" }),
        lesson({ id: "boosted", start_time: "10:15" }),
      ])
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(result.current.isEnabled).toBe(true)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 100)
    })

    expect(notifications).toEqual([
      expect.objectContaining({
        title: "schedule:reminder.title",
        options: expect.objectContaining({ tag: "lesson-boosted" }),
      }),
    ])
    unmount()
  })

  it("rolls the campus day at exact midnight accounting for current seconds and milliseconds", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T23:59:20.300Z"))

    const { unmount } = renderHook(() => useScheduleReminders([]))
    expect(idbGet).toHaveBeenCalledWith("schedule:reminded-today:2026-06-15")

    act(() => {
      vi.advanceTimersToNextTimer()
    })

    expect(Date.now()).toBe(new Date("2026-06-16T00:00:00.000Z").getTime())
    expect(idbGet).toHaveBeenCalledWith("schedule:reminded-today:2026-06-16")
    unmount()
  })

  it("fires lesson reminders with sub-second accuracy relative to the campus clock", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T11:44:20.300Z"))
    MockNotification.permission = "granted"

    const { unmount } = renderHook(() =>
      useScheduleReminders([lesson({ id: "precise-timing", start_time: "12:00" })])
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(39_699)
    })
    expect(notifications).toHaveLength(0)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(notifications).toHaveLength(1)
    unmount()
  })

  it("cancels the previous timezone midnight rollover timer when the campus timezone becomes unavailable", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T23:59:00.000Z"))
    campus.timeZone = "UTC"

    const { rerender, unmount } = renderHook(() => useScheduleReminders([]))
    await act(async () => {
      await Promise.resolve()
    })
    idbGet.mockClear()

    campus.timeZone = null
    rerender()
    await act(async () => {
      await Promise.resolve()
    })
    idbGet.mockClear()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000)
    })

    expect(
      idbGet.mock.calls.some(([key]) => typeof key === "string" && key.includes("2026-06-16"))
    ).toBe(false)
    unmount()
  })

  it("waits for the incoming user's reminded IDs before scheduling after an account switch", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"))
    MockNotification.permission = "granted"

    let resolveSecondUser!: (ids: string[]) => void
    const secondUserReminded = new Promise<string[]>((resolve) => {
      resolveSecondUser = resolve
    })
    idbGet.mockImplementation((key: string) => {
      if (key === "schedule:reminded-today:user-1:2026-06-15") return Promise.resolve(["shared"])
      if (key === "schedule:reminded-today:user-2:2026-06-15") return secondUserReminded
      return Promise.resolve(undefined)
    })
    useAuthStore.setState({ user: { id: "user-1" } as User })

    try {
      const { unmount } = renderHook(() =>
        useScheduleReminders([lesson({ id: "shared", start_time: "10:20" })])
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })

      act(() => {
        useAuthStore.setState({ user: { id: "user-2" } as User })
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60_000 + 100)
      })
      expect(notifications).toHaveLength(0)

      await act(async () => {
        resolveSecondUser(["shared"])
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60_000)
      })
      expect(notifications).toHaveLength(0)
      unmount()
    } finally {
      act(() => {
        useAuthStore.setState({ user: null })
      })
    }
  })

  it("ignores stale hydration responses when the active account changes mid-load", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"))
    MockNotification.permission = "granted"

    let resolveStalePrefs!: (prefs: ReminderPrefs) => void
    let resolveStaleReminded!: (ids: string[]) => void
    const stalePrefs = new Promise<ReminderPrefs>((resolve) => {
      resolveStalePrefs = resolve
    })
    const staleReminded = new Promise<string[]>((resolve) => {
      resolveStaleReminded = resolve
    })

    let prefsReadCount = 0
    idbGet.mockImplementation((key: string) => {
      if (key === "schedule:reminder-prefs") {
        prefsReadCount += 1
        return prefsReadCount === 1
          ? stalePrefs
          : Promise.resolve({ minutesBefore: 10, overrides: {} } satisfies ReminderPrefs)
      }
      if (key === "schedule:reminded-today:user-a:2026-06-15") return staleReminded
      if (key === "schedule:reminded-today:user-b:2026-06-15") return Promise.resolve([])
      return Promise.resolve(undefined)
    })
    useAuthStore.setState({ user: { id: "user-a" } as User })

    try {
      const { result, unmount } = renderHook(() =>
        useScheduleReminders([lesson({ id: "race-lesson", start_time: "10:15" })])
      )

      act(() => {
        useAuthStore.setState({ user: { id: "user-b" } as User })
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(result.current.prefs.minutesBefore).toBe(10)

      await act(async () => {
        resolveStalePrefs({ minutesBefore: 30, overrides: {} })
        resolveStaleReminded(["race-lesson"])
      })

      expect(result.current.prefs.minutesBefore).toBe(10)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60_000)
      })
      expect(notifications).toHaveLength(1)
      unmount()
    } finally {
      act(() => {
        useAuthStore.setState({ user: null })
      })
    }
  })

  it("does not enumerate or prune daily reminder keys while the campus timezone is unknown", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"))
    campus.timeZone = null
    idbKeys.mockResolvedValue(["schedule:reminded-today:2026-06-15"])

    const { unmount } = renderHook(() => useScheduleReminders([]))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(idbKeys).not.toHaveBeenCalled()
    expect(idbDel).not.toHaveBeenCalled()
    unmount()
  })

  it("treats all-zero reminder settings and empty lesson lists as quiet when permission is not granted", async () => {
    const disabledPrefs: ReminderPrefs = {
      minutesBefore: 0,
      overrides: { "muted-lesson": 0 },
    }
    idbGet.mockImplementation((key: string) =>
      Promise.resolve(key === "schedule:reminder-prefs" ? disabledPrefs : undefined)
    )

    const { result, unmount } = renderHook(() =>
      useScheduleReminders([lesson({ id: "muted-lesson", start_time: "12:00" })])
    )
    await flush()

    expect(logError).not.toHaveBeenCalled()
    expect(result.current.isEnabled).toBe(false)
    unmount()

    MockNotification.permission = "granted"
    const granted = renderHook(() =>
      useScheduleReminders([lesson({ id: "muted-lesson", start_time: "12:00" })])
    )
    await flush()
    expect(granted.result.current.isEnabled).toBe(false)
    granted.unmount()

    MockNotification.permission = "default"
    idbGet.mockResolvedValue(undefined)
    const emptyDay = renderHook(() => useScheduleReminders([]))
    await flush()
    expect(logError).not.toHaveBeenCalled()
    emptyDay.unmount()

    const overrideOnlyPrefs: ReminderPrefs = {
      minutesBefore: 0,
      overrides: { "override-lesson": 10 },
    }
    idbGet.mockImplementation((key: string) =>
      Promise.resolve(key === "schedule:reminder-prefs" ? overrideOnlyPrefs : undefined)
    )
    const withOverride = renderHook(() =>
      useScheduleReminders([lesson({ id: "override-lesson", start_time: "12:00" })])
    )
    await flush()
    expect(logError).toHaveBeenCalledWith(
      "[schedule:reminders] Reminders enabled but notification permission denied"
    )
    withOverride.unmount()
  })

  it("never fires a muted lesson override even after the lesson start time arrives", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"))
    MockNotification.permission = "granted"
    const stored: ReminderPrefs = {
      minutesBefore: 15,
      overrides: { "muted-at-start": 0 },
    }
    idbGet.mockImplementation((key: string) =>
      Promise.resolve(key === "schedule:reminder-prefs" ? stored : undefined)
    )

    const { unmount } = renderHook(() =>
      useScheduleReminders([lesson({ id: "muted-at-start", start_time: "10:15" })])
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20 * 60_000)
    })

    expect(notifications).toHaveLength(0)
    unmount()
  })

  it("skips a lesson whose reminder instant matches the exact current timestamp", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T11:45:00.000Z"))
    MockNotification.permission = "granted"

    const { unmount } = renderHook(() =>
      useScheduleReminders([lesson({ id: "exact-boundary", start_time: "12:00" })])
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })

    expect(notifications).toHaveLength(0)
    unmount()
  })

  it("logs both reminder persistence and notification display errors with explicit contexts", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"))
    MockNotification.permission = "granted"
    const persistError = new Error("quota exceeded")
    const displayError = new Error("sw show failed")
    idbSet.mockRejectedValueOnce(persistError)
    const descriptor = Object.getOwnPropertyDescriptor(navigator, "serviceWorker")
    const showNotification = vi.fn().mockRejectedValueOnce(displayError)
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { ready: Promise.resolve({ showNotification }) },
    })

    try {
      const { unmount } = renderHook(() =>
        useScheduleReminders([lesson({ id: "err-lesson", start_time: "10:20" })])
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60_000)
      })

      expect(logError).toHaveBeenCalledWith("[schedule:reminders]", persistError)
      expect(logError).toHaveBeenCalledWith(
        "[schedule:reminders] Notification failed",
        displayError
      )
      unmount()
    } finally {
      if (descriptor) {
        Object.defineProperty(navigator, "serviceWorker", descriptor)
      } else {
        Reflect.deleteProperty(navigator, "serviceWorker")
      }
    }
  })

  it("does not schedule reminders when stored IndexedDB preferences contain negative or missing minutesBefore", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T09:55:00.000Z"))
    MockNotification.permission = "granted"
    idbGet.mockImplementation((key: string) =>
      Promise.resolve(
        key === "schedule:reminder-prefs" ? { minutesBefore: -10, overrides: {} } : undefined
      )
    )

    const { result, unmount } = renderHook(() =>
      useScheduleReminders([lesson({ id: "corrupted-prefs", start_time: "10:00" })])
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.isEnabled).toBe(false)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20 * 60_000)
    })
    expect(notifications).toHaveLength(0)
    expect(idbSet).not.toHaveBeenCalled()
    unmount()
  })
})
