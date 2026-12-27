import { afterEach, describe, expect, it, vi } from "vitest"

import {
  DEFAULT_ICON,
  buildNotificationDetails,
  getDefaultNotificationBody,
  getDefaultNotificationTitle,
  parsePushEventData,
} from "../notification-helpers"

const originalLanguageDescriptor = Object.getOwnPropertyDescriptor(navigator, "language")

afterEach(() => {
  vi.unstubAllGlobals()
  if (originalLanguageDescriptor) {
    Object.defineProperty(navigator, "language", originalLanguageDescriptor)
  } else {
    Object.defineProperty(navigator, "language", {
      configurable: true,
      value: "en-US",
    })
  }
})

describe("notification-helpers edge cases", () => {
  it("returns English fallback title and body for non-Russian navigator languages", () => {
    Object.defineProperty(navigator, "language", { configurable: true, value: "en-US" })
    expect(getDefaultNotificationTitle()).toBe("University Ecosystem")
    expect(getDefaultNotificationBody()).toBe("You have a new notification.")

    Object.defineProperty(navigator, "language", { configurable: true, value: "fr-FR" })
    expect(getDefaultNotificationTitle()).toBe("University Ecosystem")
    expect(getDefaultNotificationBody()).toBe("You have a new notification.")
  })

  it("exports the canonical maskable default icon and falls back to it when icon and badge are omitted", () => {
    expect(DEFAULT_ICON).toBe("/maskable-icon-192.png")

    const result = buildNotificationDetails({})
    expect(result.options.icon).toBe("/maskable-icon-192.png")
    expect(result.options.badge).toBe("/maskable-icon-192.png")
  })

  it("ignores callable options objects and omits undefined keys when normalizing partial nested options", () => {
    const callableOptions = Object.assign(() => undefined, {
      body: "from-callable",
      tag: "fn-tag",
    })

    expect(
      parsePushEventData({
        json: () => ({ title: "Notice", options: callableOptions }),
        text: () => "",
      })
    ).toStrictEqual({ title: "Notice" })

    const partialNested = parsePushEventData({
      json: () => ({ title: "Notice", options: { body: "Nested only" } }),
      text: () => "",
    })
    expect(partialNested).toStrictEqual({ title: "Notice", body: "Nested only" })
    expect(Object.keys(partialNested)).toEqual(["title", "body"])
  })

  it("accepts absolute same-origin URLs using self.location.origin and handles missing self.location safely", () => {
    const origin = self.location.origin
    const sameOriginUrl = `${origin}/events/42`
    const sameOriginIcon = `${origin}/icons/bell.png`

    const sameOriginResult = buildNotificationDetails({
      url: sameOriginUrl,
      icon: sameOriginIcon,
    })
    expect(sameOriginResult.data.url).toBe(sameOriginUrl)
    expect(sameOriginResult.options.icon).toBe(sameOriginIcon)

    vi.stubGlobal("self", {})
    const fallbackResult = buildNotificationDetails({
      url: "/events/1",
      icon: "/icons/bell.png",
    })
    expect(fallbackResult.data.url).toBe("/events/1")
    expect(fallbackResult.options.icon).toBe("/icons/bell.png")
  })

  it("trims surrounding whitespace from valid same-origin notification URLs and icons", () => {
    const result = buildNotificationDetails({
      url: "  /events/42  ",
      icon: "  /icons/a.png  ",
      badge: "  /icons/b.png  ",
    })

    expect(result.data.url).toBe("/events/42")
    expect(result.options.icon).toBe("/icons/a.png")
    expect(result.options.badge).toBe("/icons/b.png")
  })

  it("rejects prototype and __proto__ action keys while keeping safe sibling actions", () => {
    const result = buildNotificationDetails({
      actions: [
        { action: "prototype", title: "Prototype", url: "/safe" },
        { action: "__proto__", title: "Proto", url: "/safe" },
        { action: "open", title: "Open", url: "/inbox" },
      ],
    })

    expect(result.options.actions).toStrictEqual([{ action: "open", title: "Open" }])
    expect(result.data.actionUrls).toBeDefined()
    expect({ ...result.data.actionUrls }).toStrictEqual({ open: "/inbox" })
    expect(Object.keys(result.data.actionUrls ?? {})).toEqual(["open"])
  })

  it("ignores non-object primitive payload.data instead of spreading string characters into notification data", () => {
    const payload = parsePushEventData({
      json: () => ({ title: "Hi", data: "abc" }),
      text: () => "",
    })
    const result = buildNotificationDetails(payload)

    expect(result.data).toStrictEqual({ url: "/" })
    expect(result.payloadType).toBeUndefined()
  })

  it("omits optional renotify, timestamp, vibrate, and action icon keys when not present", () => {
    const result = buildNotificationDetails({
      actions: [{ action: "reply", title: "Reply" }],
    })

    expect(Object.hasOwn(result.options, "renotify")).toBe(false)
    expect(Object.hasOwn(result.options, "timestamp")).toBe(false)
    expect(Object.hasOwn(result.options, "vibrate")).toBe(false)
    expect(result.options.actions).toStrictEqual([{ action: "reply", title: "Reply" }])
    const firstAction = result.options.actions?.[0]
    expect(firstAction).toBeDefined()
    if (firstAction) {
      expect(Object.hasOwn(firstAction, "icon")).toBe(false)
    }
  })

  it("skips callable action entries and actions with a single non-string key or title", () => {
    const callableAction = Object.assign(() => undefined, {
      action: "callable",
      title: "Callable",
    })
    const payload = parsePushEventData({
      json: () => ({
        actions: [
          callableAction,
          { action: 42, title: "Valid title" },
          { action: "open", title: 123 },
        ],
      }),
      text: () => "",
    })
    const result = buildNotificationDetails(payload)

    expect(result.options.actions).toBeUndefined()
    expect(result.data.actionUrls).toBeUndefined()
  })

  it("preserves a valid same-origin payload.data.url from canonical backend push payloads", () => {
    const payload = parsePushEventData({
      json: () => ({
        title: "New message",
        options: { body: "You have a reply", tag: "msg-42" },
        data: { url: "/messenger/42?tab=inbox", type: "chat" },
      }),
      text: () => "",
    })

    const result = buildNotificationDetails(payload)

    expect(result.data.url).toBe("/messenger/42?tab=inbox")
    expect(result.options.data).toMatchObject({ url: "/messenger/42?tab=inbox", type: "chat" })
    expect(result.payloadType).toBe("chat")

    const withFallbackUrl = buildNotificationDetails({
      url: "/fallback",
      data: { url: "/messenger/42?tab=inbox" },
    })
    expect(withFallbackUrl.data.url).toBe("/messenger/42?tab=inbox")
  })

  it("falls back to sanitized data.actionUrls for declared safe actions without action.url", () => {
    const payload = parsePushEventData({
      json: () => ({
        title: "Campus update",
        options: {
          actions: [
            { action: "open-event", title: "Open event" },
            { action: "open-map", title: "Open map", url: "/map" },
          ],
        },
        data: {
          url: "/events",
          actionUrls: {
            "open-event": "/events/42",
            "open-map": "/ignored-fallback",
            undeclared: "/secret",
            "bad-url": "https://evil.example/phish",
            prototype: "/proto",
          },
        },
      }),
      text: () => "",
    })

    const result = buildNotificationDetails(payload)

    expect(result.options.actions).toStrictEqual([
      { action: "open-event", title: "Open event" },
      { action: "open-map", title: "Open map" },
    ])
    expect(result.data.actionUrls).toBeDefined()
    expect({ ...result.data.actionUrls }).toStrictEqual({
      "open-event": "/events/42",
      "open-map": "/map",
    })
  })

  it("rejects unsafe, inherited, or malformed data.actionUrls fallback values", () => {
    const unsafeUrlsResult = buildNotificationDetails({
      actions: [
        { action: "evil", title: "Evil" },
        { action: "script", title: "Script" },
      ],
      data: {
        actionUrls: {
          evil: "https://evil.example/x",
          script: "javascript:alert(1)",
        },
      },
    })
    expect(unsafeUrlsResult.data.actionUrls).toBeUndefined()

    const inheritedActionUrls: Record<string, string> = {}
    Object.setPrototypeOf(inheritedActionUrls, { open: "/inherited" })
    // The action "0" names a property that a string and an array really own, so
    // only the type guard keeps their values out; the plain object is the control.
    const actions = [
      { action: "open", title: "Open" },
      { action: "0", title: "Zero" },
    ]
    const plain = buildNotificationDetails({ actions, data: { actionUrls: { "0": "/events/1" } } })
    expect({ ...plain.data.actionUrls }).toStrictEqual({ "0": "/events/1" })

    const callable = Object.assign(() => undefined, { open: "/fn" })
    for (const actionUrls of ["/events/1", ["/events/1"], callable, inheritedActionUrls]) {
      const malformedResult = buildNotificationDetails({ actions, data: { actionUrls } })
      expect(malformedResult.data.actionUrls).toBeUndefined()
    }

    const prototypeActionUrls: Record<string, string> = {}
    const prototypeEntries: Array<[string, string]> = [
      ["constructor", "/ctor"],
      ["__proto__", "/proto-dunder"],
      ["prototype", "/proto"],
    ]
    for (const [key, value] of prototypeEntries) {
      Object.defineProperty(prototypeActionUrls, key, {
        value,
        enumerable: true,
        configurable: true,
      })
    }
    const prototypeKeysResult = buildNotificationDetails({
      actions: [
        { action: "constructor", title: "Constructor" },
        { action: "__proto__", title: "Proto" },
        { action: "prototype", title: "Prototype" },
      ],
      data: { actionUrls: prototypeActionUrls },
    })
    expect(prototypeKeysResult.options.actions).toBeUndefined()
    expect(prototypeKeysResult.data.actionUrls).toBeUndefined()
  })
})
