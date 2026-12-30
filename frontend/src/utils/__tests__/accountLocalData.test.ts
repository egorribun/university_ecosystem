import { afterEach, describe, expect, it, vi } from "vitest"

import {
  bookmarksKey,
  chatReplayCheckpointKey,
  clearAccountLocalStorage,
  clearAccountSessionStorage,
  clearRetiredLocalStorage,
  eventRegistrationKey,
  eventsListLegacyKey,
  isStaleLessonNoteKey,
  newsListKey,
  pushEducationDismissKey,
  recentSearchesKey,
} from "../accountLocalData"

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  sessionStorage.clear()
})

const seed = (owner: string) => {
  localStorage.setItem(recentSearchesKey(owner), "[]")
  localStorage.setItem(bookmarksKey(owner), "{}")
  localStorage.setItem(newsListKey(owner, "en"), "[]")
  localStorage.setItem(newsListKey(owner, "ru"), "[]")
  localStorage.setItem(eventRegistrationKey("event-1", owner), "1")
  localStorage.setItem(`event:qr:event-1:${owner}`, "token")
}

const remainingKeys = () =>
  Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)).sort()

describe("account local storage keys", () => {
  it("builds the keys the writers and the wipe share", () => {
    expect(recentSearchesKey("a/b")).toBe("ue:recent-searches:a%2Fb")
    expect(bookmarksKey("A")).toBe("news:bookmarks:A")
    expect(bookmarksKey(null)).toBe("news:bookmarks")
    expect(newsListKey("12", "ru")).toBe("news:list:account:12:ru")
    expect(newsListKey("a:b/c", "en")).toBe("news:list:account:a%3Ab%2Fc:en")
    expect(eventRegistrationKey("e", 7)).toBe("event:reg:e:7")
    expect(eventsListLegacyKey("12", "ru", "active")).toBe("events:list:account:12:ru:active")
    expect(eventsListLegacyKey("a:b/c", "en", "all")).toBe("events:list:account:a%3Ab%2Fc:en:all")
    expect(pushEducationDismissKey(7)).toBe("ecosystem.push.education.dismissedAt:7")
  })
})

describe("clearAccountLocalStorage", () => {
  it("deletes every account's data when nobody stays, and leaves other keys", () => {
    seed("A")
    seed("B")
    localStorage.setItem("ue:recent-searches", "[]")
    localStorage.setItem("news:bookmarks", "[]")
    localStorage.setItem("spotify:now-playing:last", "{}")
    localStorage.setItem("event:qr:event-1:anon", "anon-token")
    localStorage.setItem("theme", "dark")

    clearAccountLocalStorage(null)

    expect(remainingKeys()).toEqual(["theme"])
  })

  it("leaves an unrelated free-text key in place", () => {
    seed("A")
    localStorage.setItem("Stryker was here", "kept")

    clearAccountLocalStorage(null)

    expect(remainingKeys()).toEqual(["Stryker was here"])
  })

  it("keeps only the staying account's data on a switch", () => {
    seed("A")
    seed("B")
    seed("12")
    seed("112")
    localStorage.setItem("news:bookmarks", "[]")

    clearAccountLocalStorage("12")

    expect(remainingKeys()).toEqual(
      [
        recentSearchesKey("12"),
        bookmarksKey("12"),
        newsListKey("12", "en"),
        newsListKey("12", "ru"),
        eventRegistrationKey("event-1", "12"),
        "event:qr:event-1:12",
      ].sort()
    )
  })

  describe("the offline news list snapshot", () => {
    it("removes another account's snapshots in every language and keeps the staying account's", () => {
      localStorage.setItem(newsListKey("A", "en"), '[{"is_liked":true}]')
      localStorage.setItem(newsListKey("A", "ru"), '[{"is_liked":true}]')
      localStorage.setItem(newsListKey("B", "en"), '[{"is_liked":false}]')
      localStorage.setItem(newsListKey("B", "ru"), '[{"is_liked":false}]')

      clearAccountLocalStorage("B")

      expect(remainingKeys()).toEqual([newsListKey("B", "en"), newsListKey("B", "ru")])
    })

    it("removes every account's snapshots on sign-out", () => {
      localStorage.setItem(newsListKey("A", "en"), "[]")
      localStorage.setItem(newsListKey("B", "ru"), "[]")

      clearAccountLocalStorage(null)

      expect(localStorage.length).toBe(0)
    })

    const lookAlikes = ["1", "12", "123", "1:2", "1%3A2"]
    it.each(lookAlikes)(
      "keeps only owner %s's snapshots among owners that are prefixes or spellings of each other",
      (staying) => {
        for (const owner of lookAlikes) {
          localStorage.setItem(newsListKey(owner, "en"), "[]")
          localStorage.setItem(newsListKey(owner, "ru"), "[]")
        }

        clearAccountLocalStorage(staying)

        expect(remainingKeys()).toEqual(
          [newsListKey(staying, "en"), newsListKey(staying, "ru")].sort()
        )
      }
    )

    it("keeps an owner apart from the owner whose encoded spelling it is", () => {
      localStorage.setItem(newsListKey("a/b", "en"), "[]")
      localStorage.setItem(newsListKey("a%2Fb", "en"), "[]")

      clearAccountLocalStorage("a/b")

      expect(remainingKeys()).toEqual([newsListKey("a/b", "en")])
    })

    it("treats a snapshot under the unresolved-owner namespace like any other account's", () => {
      localStorage.setItem("news:list:account:null:en", "[]")
      localStorage.setItem(newsListKey("A", "en"), "[]")

      clearAccountLocalStorage("A")
      expect(remainingKeys()).toEqual([newsListKey("A", "en")])

      localStorage.setItem("news:list:account:null:en", "[]")
      clearAccountLocalStorage(null)
      expect(localStorage.length).toBe(0)
    })

    it("leaves the bookmarks family to its own rule and the other news keys alone", () => {
      localStorage.setItem(newsListKey("A", "en"), "[]")
      localStorage.setItem(newsListKey("B", "en"), "[]")
      localStorage.setItem(bookmarksKey("A"), "{}")
      localStorage.setItem(bookmarksKey("B"), "{}")
      localStorage.setItem("news:list:en", "[]")
      localStorage.setItem("news:list:ru:12", "[]")
      localStorage.setItem("news:listing", "[]")

      clearAccountLocalStorage("A")

      expect(remainingKeys()).toEqual(
        [
          newsListKey("A", "en"),
          bookmarksKey("A"),
          "news:list:en",
          "news:list:ru:12",
          "news:listing",
        ].sort()
      )
    })
  })

  it("is idempotent", () => {
    seed("A")
    clearAccountLocalStorage(null)
    clearAccountLocalStorage(null)

    expect(localStorage.length).toBe(0)
  })

  it("skips a slot that reads as empty and still wipes the others", () => {
    seed("A")
    const realKey = Storage.prototype.key
    vi.spyOn(Storage.prototype, "key").mockImplementationOnce(() => null)
    vi.spyOn(Storage.prototype, "key").mockImplementation(realKey)

    expect(() => clearAccountLocalStorage(null)).not.toThrow()

    // Only the slot that read as empty is left; the five others were removed.
    expect(localStorage.length).toBe(1)
  })

  it("does nothing where storage is blocked", () => {
    localStorage.setItem("unrelated", "1")
    vi.spyOn(Storage.prototype, "key").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError")
    })

    expect(clearAccountLocalStorage(null)).toBe(false)
  })

  describe("push education dismissal key", () => {
    it("removes another account's dismissal while keeping the staying account's, then clears it on sign-out", () => {
      localStorage.setItem(pushEducationDismissKey("A"), "1700000000000")
      localStorage.setItem(pushEducationDismissKey("B"), "1700000000001")

      expect(clearAccountLocalStorage("B")).toBe(true)

      expect(localStorage.getItem(pushEducationDismissKey("A"))).toBeNull()
      expect(localStorage.getItem(pushEducationDismissKey("B"))).toBe("1700000000001")

      clearAccountLocalStorage(null)

      expect(localStorage.getItem(pushEducationDismissKey("B"))).toBeNull()
    })
  })

  describe("legacy events list snapshot", () => {
    const legacyEventsKey = (owner: string) => eventsListLegacyKey(owner, "ru", "active")

    it("removes another account's legacy events snapshot while keeping the staying account's", () => {
      localStorage.setItem(legacyEventsKey("A"), "[]")
      localStorage.setItem(legacyEventsKey("B"), "[]")

      clearAccountLocalStorage("B")

      expect(remainingKeys()).toEqual([legacyEventsKey("B")])
    })

    it.each(["1", "12", "a/b", "a%2Fb"])(
      "keeps only owner %s's legacy events snapshot among look-alike owners",
      (staying) => {
        for (const owner of ["1", "12", "a/b", "a%2Fb"]) {
          localStorage.setItem(legacyEventsKey(owner), "[]")
        }

        clearAccountLocalStorage(staying)

        expect(remainingKeys()).toEqual([legacyEventsKey(staying)])
      }
    )

    it("removes every legacy events snapshot on sign-out", () => {
      localStorage.setItem(legacyEventsKey("A"), "[]")
      localStorage.setItem(legacyEventsKey("B"), "[]")
      localStorage.setItem(legacyEventsKey("a/b"), "[]")
      localStorage.setItem(legacyEventsKey("a%2Fb"), "[]")

      clearAccountLocalStorage(null)

      expect(localStorage.length).toBe(0)
    })
  })

  describe("push last topics pruning", () => {
    const PUSH_TOPICS_KEY = "push:last_topics"

    it("drops other accounts and shared topics while keeping the staying account's topics", () => {
      localStorage.setItem(
        PUSH_TOPICS_KEY,
        JSON.stringify({
          version: 2,
          shared: ["news.published"],
          perUser: { A: ["news.published"], B: ["events.published"] },
        })
      )

      expect(clearAccountLocalStorage("B")).toBe(true)
      expect(JSON.parse(localStorage.getItem(PUSH_TOPICS_KEY) ?? "null")).toEqual({
        version: 2,
        perUser: { B: ["events.published"] },
      })
    })

    it("removes push last topics completely when nobody stays", () => {
      localStorage.setItem(
        PUSH_TOPICS_KEY,
        JSON.stringify({
          version: 2,
          shared: ["news.published"],
          perUser: { B: ["events.published"] },
        })
      )

      expect(clearAccountLocalStorage(null)).toBe(true)
      expect(localStorage.getItem(PUSH_TOPICS_KEY)).toBeNull()
    })

    it("reports nothing removed when push last topics is absent", () => {
      expect(clearAccountLocalStorage("B")).toBe(false)
      expect(localStorage.getItem(PUSH_TOPICS_KEY)).toBeNull()
    })

    it("prunes push last topics even when another key matches its name", () => {
      localStorage.setItem(
        PUSH_TOPICS_KEY,
        JSON.stringify({
          version: 2,
          shared: ["news.published"],
          perUser: { A: ["news.published"], B: ["events.published"] },
        })
      )

      expect(clearAccountLocalStorage("B", PUSH_TOPICS_KEY)).toBe(true)
      expect(JSON.parse(localStorage.getItem(PUSH_TOPICS_KEY) ?? "null")).toEqual({
        version: 2,
        perUser: { B: ["events.published"] },
      })
    })

    it("returns false when only the staying account's topics are present", () => {
      const raw = JSON.stringify({
        version: 2,
        perUser: { B: ["events.published"] },
      })
      localStorage.setItem(PUSH_TOPICS_KEY, raw)

      expect(clearAccountLocalStorage("B")).toBe(false)
      expect(localStorage.getItem(PUSH_TOPICS_KEY)).toBe(raw)
    })

    it("removes invalid JSON stored under push last topics", () => {
      localStorage.setItem(PUSH_TOPICS_KEY, "{invalid")

      expect(clearAccountLocalStorage("B")).toBe(true)
      expect(localStorage.getItem(PUSH_TOPICS_KEY)).toBeNull()
    })

    it("removes a legacy array stored under push last topics", () => {
      localStorage.setItem(PUSH_TOPICS_KEY, JSON.stringify(["news.published"]))

      expect(clearAccountLocalStorage("B")).toBe(true)
      expect(localStorage.getItem(PUSH_TOPICS_KEY)).toBeNull()
    })

    it.each([
      "null",
      "42",
      "{}",
      JSON.stringify({ perUser: null }),
      JSON.stringify({ perUser: "bad" }),
      JSON.stringify({ perUser: [] }),
    ])("removes malformed push last topics payload %s", (raw) => {
      localStorage.setItem(PUSH_TOPICS_KEY, raw)

      expect(clearAccountLocalStorage("B")).toBe(true)
      expect(localStorage.getItem(PUSH_TOPICS_KEY)).toBeNull()
    })

    it.each(["shared", "topics"])(
      "drops %s even when only the staying account's entry exists",
      (field) => {
        localStorage.setItem(
          PUSH_TOPICS_KEY,
          JSON.stringify({
            version: 2,
            [field]: ["news.published"],
            perUser: { B: ["events.published"] },
          })
        )

        expect(clearAccountLocalStorage("B")).toBe(true)
        expect(JSON.parse(localStorage.getItem(PUSH_TOPICS_KEY) ?? "null")).toEqual({
          version: 2,
          perUser: { B: ["events.published"] },
        })
      }
    )

    it("removes push last topics when the staying account has no entry", () => {
      localStorage.setItem(
        PUSH_TOPICS_KEY,
        JSON.stringify({
          version: 2,
          perUser: { A: ["news.published"] },
        })
      )

      expect(clearAccountLocalStorage("B")).toBe(true)
      expect(localStorage.getItem(PUSH_TOPICS_KEY)).toBeNull()
    })

    it("returns false without throwing when reading push last topics is blocked", () => {
      localStorage.setItem(
        PUSH_TOPICS_KEY,
        JSON.stringify({
          version: 2,
          perUser: { A: ["news.published"] },
        })
      )
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new DOMException("blocked", "SecurityError")
      })

      expect(clearAccountLocalStorage("B")).toBe(false)
    })
  })
})

describe("what removed features stored: the Spotify track and the live push pop-up buffers", () => {
  const retiredKeys = [
    "spotify:now-playing:last",
    "spotify:now-playing:last:account:A",
    "spotify:now-playing:last:account:B",
    "livePushToastBuffer",
    "livePushToastBuffer:A",
    "livePushToastBuffer:B",
  ]
  const store = () => {
    for (const key of retiredKeys) localStorage.setItem(key, "{}")
  }

  it("goes at sign-out, when no account stays", () => {
    store()
    localStorage.setItem("theme", "dark")

    clearAccountLocalStorage(null)

    expect(remainingKeys()).toEqual(["theme"])
  })

  it("goes in a wipe even for the account that stays", () => {
    store()
    localStorage.setItem("theme", "dark")

    clearAccountLocalStorage("A")

    expect(remainingKeys()).toEqual(["theme"])
  })

  it("goes at start while the account data and other keys stay", () => {
    store()
    localStorage.setItem(bookmarksKey("A"), "{}")
    localStorage.setItem("theme", "dark")

    clearRetiredLocalStorage()

    expect(remainingKeys()).toEqual([bookmarksKey("A"), "theme"])
  })

  it("still goes when another slot reads as empty", () => {
    localStorage.setItem("theme", "dark")
    store()
    const realKey = Storage.prototype.key
    vi.spyOn(Storage.prototype, "key").mockImplementationOnce(() => null)
    vi.spyOn(Storage.prototype, "key").mockImplementation(realKey)

    expect(() => clearRetiredLocalStorage()).not.toThrow()

    expect(localStorage.length).toBeLessThan(retiredKeys.length + 1)
  })

  it("is left alone where storage is blocked", () => {
    store()
    vi.spyOn(Storage.prototype, "key").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError")
    })

    expect(() => clearRetiredLocalStorage()).not.toThrow()
  })
})

describe("isStaleLessonNoteKey", () => {
  const noteKey = (owner: string, lesson: string) =>
    `schedule:notes:v2:${JSON.stringify([owner, lesson])}`

  it("flags every lesson note, including notes saved before they were scoped, when nobody stays", () => {
    expect(isStaleLessonNoteKey(noteKey("A", "l1"), null)).toBe(true)
    expect(isStaleLessonNoteKey("schedule:notes:l1", null)).toBe(true)
  })

  it("spares only the staying account's notes", () => {
    expect(isStaleLessonNoteKey(noteKey("A", "l1"), "A")).toBe(false)
    expect(isStaleLessonNoteKey(noteKey("AB", "l1"), "A")).toBe(true)
    expect(isStaleLessonNoteKey(noteKey("B", "l1"), "A")).toBe(true)
    expect(isStaleLessonNoteKey("schedule:notes:l1", "A")).toBe(true)
  })

  it("ignores keys that are not lesson notes", () => {
    expect(isStaleLessonNoteKey("reactQuery:v2:A", null)).toBe(false)
    expect(isStaleLessonNoteKey(7, null)).toBe(false)
  })
})

describe("clearAccountSessionStorage", () => {
  it("encodes the owner segment in chatReplayCheckpointKey", () => {
    expect(chatReplayCheckpointKey("a:b/c")).toBe("university.chat.replay.v2:a%3Ab%2Fc")
  })

  it("clears all checkpoint keys and returns true when keepOwner is null while leaving unrelated keys intact", () => {
    sessionStorage.setItem(chatReplayCheckpointKey("user-a"), '{"entries":[]}')
    sessionStorage.setItem(chatReplayCheckpointKey("user-b"), '{"entries":[]}')
    sessionStorage.setItem("unrelated-key", "keep")

    expect(clearAccountSessionStorage(null)).toBe(true)

    expect(sessionStorage.getItem(chatReplayCheckpointKey("user-a"))).toBeNull()
    expect(sessionStorage.getItem(chatReplayCheckpointKey("user-b"))).toBeNull()
    expect(sessionStorage.getItem("unrelated-key")).toBe("keep")
  })

  it("keeps only keepOwner's key and returns true when stale keys exist, then false when nothing is stale", () => {
    sessionStorage.setItem(chatReplayCheckpointKey("user-a"), '{"entries":[["c1",1,"t1"]]}')
    sessionStorage.setItem(chatReplayCheckpointKey("user-b"), '{"entries":[["c2",2,"t2"]]}')
    sessionStorage.setItem("unrelated-key", "keep")

    expect(clearAccountSessionStorage("user-b")).toBe(true)
    expect(sessionStorage.getItem(chatReplayCheckpointKey("user-a"))).toBeNull()
    expect(sessionStorage.getItem(chatReplayCheckpointKey("user-b"))).toBe(
      '{"entries":[["c2",2,"t2"]]}'
    )
    expect(sessionStorage.getItem("unrelated-key")).toBe("keep")

    expect(clearAccountSessionStorage("user-b")).toBe(false)
  })

  it("ignores a slot that reads as null and still clears the other checkpoint keys", () => {
    sessionStorage.setItem(chatReplayCheckpointKey("user-a"), '{"entries":[]}')
    sessionStorage.setItem(chatReplayCheckpointKey("user-b"), '{"entries":[]}')
    const realKey = Storage.prototype.key
    vi.spyOn(Storage.prototype, "key").mockImplementationOnce(() => null)
    vi.spyOn(Storage.prototype, "key").mockImplementation(realKey)

    expect(clearAccountSessionStorage(null)).toBe(true)
    expect(sessionStorage.length).toBe(1)
  })

  it("returns false without throwing when sessionStorage throws", () => {
    sessionStorage.setItem(chatReplayCheckpointKey("user-a"), '{"entries":[]}')
    vi.spyOn(Storage.prototype, "key").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError")
    })

    expect(clearAccountSessionStorage(null)).toBe(false)
  })
})
