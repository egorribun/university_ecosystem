import { afterEach, describe, expect, it, vi } from "vitest"
import {
  DEFAULT_ICON,
  buildNotificationDetails,
  getDefaultNotificationBody,
  getDefaultNotificationTitle,
  parsePushEventData,
} from "../notification-helpers"
import type { NotificationActionPayload } from "../notification-helpers"

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("parsePushEventData", () => {
  it("returns empty payload when data is missing", () => {
    expect(parsePushEventData(undefined)).toEqual({})
    expect(parsePushEventData(null)).toEqual({})
  })

  it("parses JSON payloads", () => {
    const payload = { title: "Hello", body: "World" }
    const data = {
      json: () => payload,
      text: () => JSON.stringify(payload),
    }
    expect(parsePushEventData(data)).toEqual(payload)
  })

  it("falls back to text body when JSON parsing fails", () => {
    const data = {
      json: () => {
        throw new Error("bad json")
      },
      text: () => "raw-body",
    }
    expect(parsePushEventData(data)).toEqual({ body: "raw-body" })
  })

  it("returns an empty payload for non-object JSON, empty text, or text failures", () => {
    expect(parsePushEventData({ json: () => "not-an-object", text: () => "ignored" })).toEqual({})
    expect(
      parsePushEventData({
        json: () => {
          throw new Error("bad")
        },
        text: () => "",
      })
    ).toEqual({})
    expect(
      parsePushEventData({
        json: () => {
          throw new Error("bad")
        },
        text: () => {
          throw new Error("also bad")
        },
      })
    ).toEqual({})
    expect(parsePushEventData({ json: () => ["title"], text: () => "ignored" })).toEqual({})
  })

  it("lifts the backend's nested notification options into the payload", () => {
    // app/services/webpush.py sends {title, options, data}; the persisted
    // notification id travels as options.tag.
    const backendPayload = {
      title: "Sender",
      options: {
        body: "Message text",
        icon: "/icon.png",
        badge: "/badge.png",
        tag: "0b0d6c1e-6a52-4c39-9a0e-3c7d5b1f2a90",
        renotify: false,
        requireInteraction: false,
        silent: true,
        timestamp: 1700000000,
        vibrate: [],
        actions: [{ action: "open", title: "Open" }],
        unknown: "dropped",
      },
      data: { url: "/messenger", notificationId: "0b0d6c1e-6a52-4c39-9a0e-3c7d5b1f2a90" },
    }
    const parsed = parsePushEventData({
      json: () => backendPayload,
      text: () => JSON.stringify(backendPayload),
    })
    expect(parsed).toEqual({
      title: "Sender",
      body: "Message text",
      icon: "/icon.png",
      badge: "/badge.png",
      tag: "0b0d6c1e-6a52-4c39-9a0e-3c7d5b1f2a90",
      renotify: false,
      requireInteraction: false,
      silent: true,
      timestamp: 1700000000,
      vibrate: [],
      actions: [{ action: "open", title: "Open" }],
      data: backendPayload.data,
    })
    expect(buildNotificationDetails(parsed).options.tag).toBe(backendPayload.options.tag)
  })

  it("keeps flat fields over nested options and ignores non-object options", () => {
    expect(
      parsePushEventData({
        json: () => ({ title: "T", tag: "flat", options: { tag: "nested", body: "nested body" } }),
        text: () => "",
      })
    ).toEqual({ title: "T", tag: "flat", body: "nested body" })
    expect(
      parsePushEventData({ json: () => ({ title: "T", options: ["tag"] }), text: () => "" })
    ).toEqual({ title: "T" })
    expect(
      parsePushEventData({ json: () => ({ title: "T", options: null }), text: () => "" })
    ).toEqual({ title: "T" })
  })
})

describe("buildNotificationDetails", () => {
  it("applies defaults for title and icon", () => {
    const result = buildNotificationDetails({})
    expect(result.title).toBe(getDefaultNotificationTitle())
    expect(result.options.icon).toBe(DEFAULT_ICON)
    expect(result.options.badge).toBe(DEFAULT_ICON)
    expect(result.options.body).toBe(getDefaultNotificationBody())
    expect(result.data.url).toBe("/")
  })

  it("maps payload data and returns payload type", () => {
    const result = buildNotificationDetails({
      title: "Custom",
      body: "Message",
      icon: "/icon.png",
      badge: "/badge.png",
      tag: "tag-id",
      url: "/path",
      data: { foo: "bar", type: " system  " },
      vibrate: [100],
      timestamp: 123,
      renotify: true,
    })

    expect(result.title).toBe("Custom")
    expect(result.options.body).toBe("Message")
    expect(result.options.icon).toBe("/icon.png")
    expect(result.options.badge).toBe("/badge.png")
    expect(result.options.vibrate).toEqual([100])
    expect(result.options.timestamp).toBe(123)
    expect(result.options.renotify).toBe(true)
    expect(result.options.data).toMatchObject({ foo: "bar", type: " system  " })
    expect(result.payloadType).toBe("system")
    expect(result.data.url).toBe("/path")
  })

  it("normalizes actions and collects action URLs", () => {
    const result = buildNotificationDetails({
      actions: [
        { action: " open ", title: "Open", icon: "icon.svg", url: "/open" },
        { action: "", title: "", url: "" },
      ],
    })

    expect(result.options.actions).toEqual([{ action: "open", title: "Open", icon: "icon.svg" }])
    expect(result.data.actionUrls).toEqual({ open: "/open" })
  })

  it("uses Russian defaults and preserves optional payload flags", () => {
    const originalLanguage = navigator.language
    Object.defineProperty(navigator, "language", { configurable: true, value: "ru-RU" })
    try {
      expect(getDefaultNotificationTitle()).toBe("Новое уведомление")
      expect(getDefaultNotificationBody()).toBe("У вас есть новое уведомление.")

      const result = buildNotificationDetails({
        title: "  ",
        body: "  ",
        icon: "/icon.png",
        badge: "",
        url: "",
        data: null as unknown as Record<string, unknown>,
        renotify: false,
        timestamp: 0,
        actions: [{ action: "save", title: " Save " }],
      })

      expect(result.title).toBe("Новое уведомление")
      expect(result.options.body).toBe("У вас есть новое уведомление.")
      expect(result.options.icon).toBe("/icon.png")
      expect(result.options.badge).toBe("/icon.png")
      expect(result.options.renotify).toBe(false)
      expect(result.options.timestamp).toBe(0)
      expect(result.options.actions).toEqual([{ action: "save", title: "Save" }])
      expect(result.data.url).toBe("/")
      expect(result.payloadType).toBeUndefined()
    } finally {
      Object.defineProperty(navigator, "language", { configurable: true, value: originalLanguage })
    }
  })

  it("uses English defaults when navigator is unavailable", () => {
    vi.stubGlobal("navigator", undefined)

    expect(getDefaultNotificationTitle()).toBe("University Ecosystem")
    expect(getDefaultNotificationBody()).toBe("You have a new notification.")
  })

  it("filters invalid actions and omits optional action metadata when none is usable", () => {
    const result = buildNotificationDetails({
      actions: [
        null as unknown as NotificationActionPayload,
        { action: " ", title: "valid-looking" },
        { action: "ok", title: "" },
        { action: 42, title: 7 } as unknown as NotificationActionPayload,
      ],
    })
    expect(result.options.actions).toBeUndefined()
    expect(result.data.actionUrls).toBeUndefined()
  })

  it("rejects cross-origin/unsafe icons, badges, URLs, and prototype action keys", () => {
    const result = buildNotificationDetails({
      title: "Hi",
      icon: "https://tracker.evil/pixel.png",
      badge: "javascript:alert(1)",
      url: "https://evil.example/phish",
      data: {
        url: ["https://user", "acct@evil.example/x"].join(":"),
        actionUrls: { open: "https://evil.example/smuggled" },
      },
      actions: [
        { action: "constructor", title: "Go", url: "https://evil.example" },
        { action: "toString", title: "Proto", url: "/safe" },
        {
          action: "reply",
          title: "Reply",
          icon: "https://tracker.evil/btn.png",
          url: "https://evil.example/redirect",
        },
      ],
    })
    expect(result.options.icon).toBe(DEFAULT_ICON)
    expect(result.options.badge).toBe(DEFAULT_ICON)
    expect(result.data.url).toBe("/")
    expect(result.options.actions).toEqual([{ action: "reply", title: "Reply" }])
    expect(result.data.actionUrls).toBeUndefined()
  })

  it("falls back to the sentinel origin when self.location is unavailable", () => {
    vi.stubGlobal("self", undefined)
    const result = buildNotificationDetails({
      icon: "/icon.png",
      url: "/events/1",
    })
    expect(result.options.icon).toBe("/icon.png")
    expect(result.data.url).toBe("/events/1")
  })
})
