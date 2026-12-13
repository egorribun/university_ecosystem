import { afterEach, describe, expect, it, vi } from "vitest"

import { clearRecentSearches, readRecentSearches, saveRecentSearch } from "../recentSearches"

const SHARED_KEY = "ue:recent-searches"
const keyFor = (owner: string) => `${SHARED_KEY}:${encodeURIComponent(owner)}`

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

describe("recent searches per account", () => {
  it("keeps each account's queries apart", () => {
    saveRecentSearch("user-a", "grades of Ivan")
    saveRecentSearch("user-b", "campus map")

    expect(readRecentSearches("user-a")).toEqual(["grades of Ivan"])
    expect(readRecentSearches("user-b")).toEqual(["campus map"])
  })

  it("stores no history for an unconfirmed account and reads none", () => {
    saveRecentSearch(null, "anything")

    expect(localStorage.length).toBe(0)
    expect(readRecentSearches(null)).toEqual([])
  })

  it("moves a repeated query to the front and keeps the five latest", () => {
    for (const query of ["a", "b", "c", "d", "e", "f"]) saveRecentSearch("user-a", query)
    saveRecentSearch("user-a", "d")

    expect(readRecentSearches("user-a")).toEqual(["d", "f", "e", "c", "b"])
  })

  it("deletes the shared pre-account key instead of adopting it", () => {
    localStorage.setItem(SHARED_KEY, JSON.stringify(["typed by someone else"]))

    expect(readRecentSearches("user-a")).toEqual([])
    expect(localStorage.getItem(SHARED_KEY)).toBeNull()
  })

  it("ignores stored values that are not a list of strings", () => {
    localStorage.setItem(keyFor("user-a"), "not json")
    expect(readRecentSearches("user-a")).toEqual([])

    localStorage.setItem(keyFor("user-a"), JSON.stringify([1, 2]))
    expect(readRecentSearches("user-a")).toEqual([])

    localStorage.setItem(keyFor("user-a"), JSON.stringify(["1", "2", "3", "4", "5", "6", "7"]))
    expect(readRecentSearches("user-a")).toEqual(["1", "2", "3", "4", "5"])
  })

  it("survives storage that throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError")
    })
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError")
    })

    expect(readRecentSearches("user-a")).toEqual([])
    expect(() => saveRecentSearch("user-a", "query")).not.toThrow()
  })
})

describe("clearing recent searches", () => {
  it("deletes every account's history and the shared key except the kept account's", () => {
    saveRecentSearch("user-a", "a query")
    saveRecentSearch("user-b", "b query")
    localStorage.setItem(SHARED_KEY, "[]")
    localStorage.setItem("unrelated", "kept")

    clearRecentSearches("user-b")

    expect(localStorage.getItem(keyFor("user-a"))).toBeNull()
    expect(localStorage.getItem(SHARED_KEY)).toBeNull()
    expect(readRecentSearches("user-b")).toEqual(["b query"])
    expect(localStorage.getItem("unrelated")).toBe("kept")
  })

  it("deletes all history when nobody is kept", () => {
    saveRecentSearch("user-a", "a query")
    saveRecentSearch("user-b", "b query")

    clearRecentSearches(null)

    expect(localStorage.length).toBe(0)
  })

  it("skips a storage slot that reads as empty", () => {
    saveRecentSearch("user-a", "a query")
    const realKey = Storage.prototype.key
    vi.spyOn(Storage.prototype, "key").mockImplementationOnce(() => null)
    vi.spyOn(Storage.prototype, "key").mockImplementation(realKey)

    expect(() => clearRecentSearches(null)).not.toThrow()
  })

  it("survives storage that throws", () => {
    vi.spyOn(Storage.prototype, "key").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError")
    })

    expect(() => clearRecentSearches(null)).not.toThrow()
  })
})
