import { afterEach, describe, expect, it } from "vitest"

import { bookmarksKey, clearAccountLocalStorage } from "../accountLocalData"

const PUSH_TOPICS_KEY = "push:last_topics"

afterEach(() => {
  localStorage.clear()
})

describe("accountLocalData edge guarantees", () => {
  it("drops other accounts from push last topics even when shared and topics are absent", () => {
    localStorage.setItem(
      PUSH_TOPICS_KEY,
      JSON.stringify({
        version: 2,
        perUser: { A: ["news.published"], B: ["events.published"] },
      })
    )

    expect(clearAccountLocalStorage("B")).toBe(true)
    expect(JSON.parse(localStorage.getItem(PUSH_TOPICS_KEY) ?? "null")).toEqual({
      version: 2,
      perUser: { B: ["events.published"] },
    })
  })

  it("removes push last topics when perUser is a string even if keepOwner is an index", () => {
    localStorage.setItem(PUSH_TOPICS_KEY, JSON.stringify({ perUser: "b" }))

    expect(clearAccountLocalStorage("0")).toBe(true)
    expect(localStorage.getItem(PUSH_TOPICS_KEY)).toBeNull()
  })

  it("removes push last topics when perUser is an array even if keepOwner is an index", () => {
    localStorage.setItem(PUSH_TOPICS_KEY, JSON.stringify({ perUser: ["events.published"] }))

    expect(clearAccountLocalStorage("0")).toBe(true)
    expect(localStorage.getItem(PUSH_TOPICS_KEY)).toBeNull()
  })

  it("keeps a matching stale family key passed as keepKey while removing other stale keys", () => {
    localStorage.setItem(bookmarksKey("A"), "{}")
    localStorage.setItem(bookmarksKey("B"), "{}")

    expect(clearAccountLocalStorage(null, bookmarksKey("A"))).toBe(true)
    expect(localStorage.getItem(bookmarksKey("A"))).toBe("{}")
    expect(localStorage.getItem(bookmarksKey("B"))).toBeNull()
  })
})
