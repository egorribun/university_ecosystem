import { act, renderHook } from "@testing-library/react"
import { createInstance, type BackendModule } from "i18next"
import type { PropsWithChildren } from "react"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enSchedule from "@/i18n/locales/en/schedule.json"
import type { Lesson } from "@/components/schedule/scheduleUtils"

const { idbGet, idbSet, idbState, logError } = vi.hoisted(() => ({
  idbGet: vi.fn(),
  idbSet: vi.fn(),
  idbState: {
    keys: undefined as (() => Promise<unknown[]>) | undefined,
    del: undefined as ((key: unknown) => Promise<void>) | undefined,
  },
  logError: vi.fn(),
}))

vi.mock("idb-keyval", () => ({
  get: (...args: unknown[]) => idbGet(...args),
  set: (...args: unknown[]) => idbSet(...args),
  get keys() {
    return idbState.keys
  },
  get del() {
    return idbState.del
  },
}))
vi.mock("@/app/logger", () => ({ logError }))
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => "UTC",
}))

import { useScheduleReminders } from "@/hooks/useScheduleReminders"

const notifications: Array<{ title: string; options?: NotificationOptions }> = []

class CapturingNotification {
  static permission: NotificationPermission = "granted"
  static requestPermission = async (): Promise<NotificationPermission> => "granted"
  constructor(title: string, options?: NotificationOptions) {
    notifications.push({ title, options })
  }
}

function createScheduleNamespaceI18n() {
  const onDemandBackend: BackendModule = {
    type: "backend",
    init: () => undefined,
    read: (_language, namespace, callback) => {
      if (namespace === "schedule") {
        callback(null, enSchedule)
        return
      }
      callback(null, {})
    },
  }
  const instance = createInstance()
  void instance
    .use(onDemandBackend)
    .use(initReactI18next)
    .init({
      lng: "en",
      fallbackLng: "en",
      defaultNS: "common",
      ns: ["common"],
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
      initAsync: false,
    })
  return instance
}

function makeLesson(over: Partial<Lesson> = {}): Lesson {
  return {
    id: "l1",
    weekday: "monday",
    parity: "both",
    start_time: "10:20",
    end_time: "11:50",
    subject: "Linear Algebra",
    teacher: "Dr. Ivanova",
    room: "305",
    lesson_type: "lecture",
    ...over,
  }
}

describe("useScheduleReminders translation payload and optional storage pruning", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-15T10:00:00.000Z"))
    idbGet.mockReset().mockResolvedValue(undefined)
    idbSet.mockReset().mockResolvedValue(undefined)
    idbState.keys = undefined
    idbState.del = undefined
    logError.mockReset()
    notifications.length = 0
    CapturingNotification.permission = "granted"
    vi.stubGlobal("Notification", CapturingNotification)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("loads the schedule namespace and populates title, interpolated body, icon, badge, and empty subject fallback", async () => {
    const i18n = createScheduleNamespaceI18n()
    const wrapper = ({ children }: PropsWithChildren) => (
      <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
    )

    const { unmount } = renderHook(
      () =>
        useScheduleReminders([
          makeLesson({ id: "named", subject: "Linear Algebra", start_time: "10:20" }),
          makeLesson({ id: "untitled", subject: null, start_time: "10:25" }),
        ]),
      { wrapper }
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000)
    })

    expect(notifications).toEqual([
      {
        title: "Upcoming lesson",
        options: {
          body: "Linear Algebra — in 15 min",
          icon: "/assets/guu_logo.png",
          badge: "/assets/guu_logo.png",
          tag: "lesson-named",
        },
      },
      {
        title: "Upcoming lesson",
        options: {
          body: " — in 15 min",
          icon: "/assets/guu_logo.png",
          badge: "/assets/guu_logo.png",
          tag: "lesson-untitled",
        },
      },
    ])
    unmount()
  })

  it("skips pruning gracefully when idb-keyval lacks keys or del", async () => {
    const i18n = createScheduleNamespaceI18n()
    const wrapper = ({ children }: PropsWithChildren) => (
      <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
    )

    idbState.keys = undefined
    idbState.del = vi.fn().mockResolvedValue(undefined)
    const withoutKeys = renderHook(() => useScheduleReminders([]), { wrapper })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(idbState.del).not.toHaveBeenCalled()
    withoutKeys.unmount()

    const keysSpy = vi.fn().mockResolvedValue(["schedule:reminded-today:2020-01-01"])
    idbState.keys = keysSpy
    idbState.del = undefined
    const withoutDel = renderHook(() => useScheduleReminders([]), { wrapper })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(keysSpy).not.toHaveBeenCalled()
    withoutDel.unmount()
  })
})
