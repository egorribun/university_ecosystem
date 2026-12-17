// Behavioral tests for useClassReminders scheduling, permissions, and URL validation.
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest"
import { renderHook } from "@testing-library/react"

import { useClassReminders, type RemindItem } from "../useClassReminders"

const NOW = new Date("2026-05-15T12:00:00Z")
const tPlus = (mins: number) => new Date(NOW.getTime() + mins * 60_000).toISOString()

let notificationCtor: Mock<(title: string, options?: NotificationOptions) => void>
let requestPermissionMock: Mock<() => Promise<NotificationPermission>>
let lastNotificationClick: (() => void) | null
let getRegistrationMock: Mock<() => Promise<unknown>>

class FakeNotification {
  static permission: NotificationPermission = "granted"
  static requestPermission = () => requestPermissionMock()

  get onclick(): (() => void) | null {
    return lastNotificationClick
  }

  set onclick(handler: (() => void) | null) {
    lastNotificationClick = handler
  }

  constructor(title: string, options?: NotificationOptions) {
    notificationCtor(title, options)
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)

  FakeNotification.permission = "granted"
  notificationCtor = vi.fn<(title: string, options?: NotificationOptions) => void>()
  requestPermissionMock = vi
    .fn<() => Promise<NotificationPermission>>()
    .mockResolvedValue("granted")
  lastNotificationClick = null
  getRegistrationMock = vi.fn<() => Promise<unknown>>().mockResolvedValue(null)

  vi.stubGlobal("Notification", FakeNotification)
  vi.stubGlobal("navigator", {
    ...navigator,
    serviceWorker: { getRegistration: getRegistrationMock },
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("useClassReminders behavioral contracts", () => {
  it("fires at the configured defaultMinutesBefore offset with localized reminder copy", async () => {
    const items: RemindItem[] = [{ id: 101, title: "Calculus", when: tPlus(15) }]
    renderHook(() => useClassReminders(items, { defaultMinutesBefore: 5 }))

    await vi.advanceTimersByTimeAsync(9 * 60_000)
    expect(notificationCtor).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(60_000)
    expect(notificationCtor).toHaveBeenCalledOnce()
    expect(notificationCtor).toHaveBeenCalledWith("Calculus", {
      body: "In 5 min.",
      tag: "reminder:101",
      data: { url: "/", id: 101, type: "reminder" },
    })
  })

  it("uses the 10-minute default offset and interpolates minutes when options are omitted", async () => {
    const items: RemindItem[] = [{ id: 102, title: "Algebra", when: tPlus(20) }]
    renderHook(() => useClassReminders(items))

    await vi.advanceTimersByTimeAsync(9 * 60_000)
    expect(notificationCtor).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(60_000)
    expect(notificationCtor).toHaveBeenCalledOnce()
    expect(notificationCtor).toHaveBeenCalledWith("Algebra", {
      body: "In 10 min.",
      tag: "reminder:102",
      data: { url: "/", id: 102, type: "reminder" },
    })
  })

  it("skips reminders whose trigger timestamp equals the current instant", async () => {
    const items: RemindItem[] = [
      { id: 103, title: "Starting Now", when: tPlus(10), minutesBefore: 10 },
    ]
    renderHook(() => useClassReminders(items))

    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(notificationCtor).not.toHaveBeenCalled()
  })

  it("returns granted without invoking browser permission prompt when already granted", async () => {
    FakeNotification.permission = "granted"
    requestPermissionMock.mockResolvedValue("denied")
    const { result } = renderHook(() => useClassReminders([]))

    await expect(result.current.requestPermission()).resolves.toBe("granted")
    expect(requestPermissionMock).not.toHaveBeenCalled()
  })

  it("passes full icon, badge, renotify, and localized body options to service worker notifications", async () => {
    const showNotification = vi.fn().mockResolvedValue(undefined)
    getRegistrationMock.mockResolvedValue({ showNotification })

    const items: RemindItem[] = [{ id: 7, title: "Physics", when: tPlus(15), minutesBefore: 5 }]
    renderHook(() => useClassReminders(items))

    await vi.runAllTimersAsync()

    expect(showNotification).toHaveBeenCalledOnce()
    expect(showNotification).toHaveBeenCalledWith("Physics", {
      body: "In 5 min.",
      tag: "reminder:7",
      data: { url: "/", id: 7, type: "reminder" },
      icon: "/icons/icon-192.png",
      badge: "/icons/badge-72.png",
      renotify: true,
    })
    expect(notificationCtor).not.toHaveBeenCalled()
  })

  it("falls back to page Notification when navigator.serviceWorker is unavailable", async () => {
    vi.stubGlobal("navigator", {
      ...navigator,
      serviceWorker: undefined,
    })

    const items: RemindItem[] = [{ id: 104, title: "History", when: tPlus(15), minutesBefore: 5 }]
    renderHook(() => useClassReminders(items))

    await vi.runAllTimersAsync()

    expect(notificationCtor).toHaveBeenCalledOnce()
    expect(notificationCtor).toHaveBeenCalledWith("History", {
      body: "In 5 min.",
      tag: "reminder:104",
      data: { url: "/", id: 104, type: "reminder" },
    })
  })

  it("opens same-origin https reminder URLs when running on an https origin", async () => {
    vi.stubGlobal("location", { origin: "https://campus.example" })
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null)

    const items: RemindItem[] = [
      { id: 105, title: "Secure Seminar", when: tPlus(15), minutesBefore: 5, url: "/events/105" },
    ]
    renderHook(() => useClassReminders(items))

    await vi.runAllTimersAsync()
    lastNotificationClick?.()

    expect(openSpy).toHaveBeenCalledOnce()
    expect(openSpy).toHaveBeenCalledWith(
      "https://campus.example/events/105",
      "_blank",
      "noopener,noreferrer"
    )
  })

  it("blocks same-origin non-http(s) reminder URLs even when origins match", async () => {
    vi.stubGlobal("location", { origin: "ftp://campus.example" })
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null)

    const items: RemindItem[] = [
      { id: 106, title: "Non-HTTP Origin", when: tPlus(15), minutesBefore: 5, url: "/events/106" },
    ]
    renderHook(() => useClassReminders(items))

    await vi.runAllTimersAsync()
    lastNotificationClick?.()

    expect(openSpy).not.toHaveBeenCalled()
  })
})
