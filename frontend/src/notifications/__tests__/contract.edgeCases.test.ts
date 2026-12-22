import { describe, expect, it } from "vitest"

import {
  normalizeNotificationTopic,
  resolveNotificationAppPath,
  resolveNotificationDeepLink,
  resolveOptionalSameOriginUrl,
} from "../contract"

const ORIGIN = "https://campus.example"

describe("notification contract URL and topic edge cases", () => {
  it("falls back to the origin root even when the base origin string includes a path and query", () => {
    expect(
      resolveNotificationDeepLink(
        "https://evil.example/phish",
        "https://campus.example/app/inbox?tab=unread#top"
      )
    ).toBe("https://campus.example/")
  })

  it.each(["/news/%10", "/news/%1a", "/news/%1F", "/news/%00", "/news/%7f", "/news/%7F"])(
    "rejects same-origin paths carrying percent-encoded control character %s",
    (path) => {
      expect(resolveOptionalSameOriginUrl(path, ORIGIN)).toBeNull()
    }
  )

  it("allows non-hex sequences after %1 that are not encoded control characters", () => {
    expect(resolveOptionalSameOriginUrl("/news/%1z", ORIGIN)).toBe(
      "https://campus.example/news/%1z"
    )
  })

  it.each([
    ["/files/%2freport", "https://campus.example/files/%2freport"],
    ["/files/%5creport", "https://campus.example/files/%5creport"],
    ["/files/%252freport", "https://campus.example/files/%252freport"],
  ])(
    "allows encoded slash or backslash sequences outside the leading pathname segment (%s)",
    (path, expected) => {
      expect(resolveOptionalSameOriginUrl(path, ORIGIN)).toBe(expected)
    }
  )

  it.each([
    ["NUL (0x00)", "/news/\u0000item"],
    ["TAB (0x09)", "/news/\titem"],
    ["LF (0x0a)", "/news/\nitem"],
    ["US (0x1f)", "/news/\u001fitem"],
    ["DEL (0x7f)", "/news/\u007fitem"],
    ["embedded backslash", "/news\\item"],
  ])("rejects same-origin URLs containing unsafe raw character %s", (_label, path) => {
    expect(resolveOptionalSameOriginUrl(path, ORIGIN)).toBeNull()
    expect(resolveNotificationAppPath(path)).toBeUndefined()
  })

  it("allows printable ASCII boundary characters including space (0x20) and tilde (0x7e)", () => {
    expect(resolveOptionalSameOriginUrl("/news/spring event", ORIGIN)).toBe(
      "https://campus.example/news/spring%20event"
    )
    expect(resolveOptionalSameOriginUrl("/news/~latest", ORIGIN)).toBe(
      "https://campus.example/news/~latest"
    )
  })

  it.each(["", "   ", null, 42])("returns null for empty or non-string topics (%j)", (value) => {
    expect(normalizeNotificationTopic(value)).toBeNull()
  })

  it("serves a plain-http origin its own pages but never another scheme's", () => {
    expect(resolveOptionalSameOriginUrl("/schedule?day=1", "http://localhost:3000")).toBe(
      "http://localhost:3000/schedule?day=1"
    )
    expect(resolveOptionalSameOriginUrl("/file", "ftp://campus.example")).toBeNull()
  })

  it("rejects a same-origin url whose path begins with a second slash but keeps a trailing one", () => {
    expect(resolveOptionalSameOriginUrl("https://campus.example//evil/path", ORIGIN)).toBeNull()
    expect(resolveOptionalSameOriginUrl("/news//", ORIGIN)).toBe("https://campus.example/news//")
  })

  it.each([undefined, "", "   ", "unknown.topic"])(
    "does not take %j for a notification topic",
    (value) => {
      expect(normalizeNotificationTopic(value)).toBeNull()
    }
  )
})
