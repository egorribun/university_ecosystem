import { afterEach, describe, expect, it, vi } from "vitest"

import {
  bookmarksKey,
  clearAccountLocalStorage,
  eventQrKey,
  eventRegistrationKey,
  isStaleLessonNoteKey,
  lessonNoteId,
  lessonNoteKey,
  newsListKey,
  nowPlayingKey,
  recentSearchesKey,
} from "../accountLocalData"

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

const seed = (owner: string) => {
  localStorage.setItem(recentSearchesKey(owner), "[]")
  localStorage.setItem(bookmarksKey(owner), "{}")
  localStorage.setItem(nowPlayingKey(owner), "{}")
  localStorage.setItem(newsListKey(owner, "en"), "[]")
  localStorage.setItem(newsListKey(owner, "ru"), "[]")
  localStorage.setItem(eventRegistrationKey("event-1", owner), "1")
  localStorage.setItem(eventQrKey("event-1", owner), "token")
}

const remainingKeys = () =>
  Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)).sort()

describe("account local storage keys", () => {
  it("builds the keys the writers and the wipe share", () => {
    expect(recentSearchesKey("a/b")).toBe("ue:recent-searches:a%2Fb")
    expect(bookmarksKey("A")).toBe("news:bookmarks:A")
    expect(bookmarksKey(null)).toBe("news:bookmarks")
    expect(nowPlayingKey("a/b")).toBe("spotify:now-playing:last:account:a%2Fb")
    expect(newsListKey("12", "ru")).toBe("news:list:account:12:ru")
    expect(newsListKey("a:b/c", "en")).toBe("news:list:account:a%3Ab%2Fc:en")
    expect(eventRegistrationKey("e", 7)).toBe("event:reg:e:7")
    expect(eventQrKey("e", 7)).toBe("event:qr:e:7")
    expect(eventQrKey("e", undefined)).toBe("event:qr:e:anon")
    expect(lessonNoteKey(lessonNoteId("A", "lesson"))).toBe(
      `schedule:notes:v2:${JSON.stringify(["A", "lesson"])}`
    )
  })
})

describe("clearAccountLocalStorage", () => {
  it("deletes every account's data when nobody stays, and leaves other keys", () => {
    seed("A")
    seed("B")
    localStorage.setItem("ue:recent-searches", "[]")
    localStorage.setItem("news:bookmarks", "[]")
    localStorage.setItem("spotify:now-playing:last", "{}")
    localStorage.setItem(eventQrKey("event-1", undefined), "anon-token")
    localStorage.setItem("theme", "dark")

    clearAccountLocalStorage(null)

    expect(remainingKeys()).toEqual(["theme"])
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
        nowPlayingKey("12"),
        newsListKey("12", "en"),
        newsListKey("12", "ru"),
        eventRegistrationKey("event-1", "12"),
        eventQrKey("event-1", "12"),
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

  it("removes each stale key once and asks storage to remove nothing else", () => {
    seed("A")
    seed("B")
    localStorage.setItem("theme", "dark")
    const removeItem = vi.spyOn(Storage.prototype, "removeItem")

    clearAccountLocalStorage("B")

    expect(removeItem.mock.calls.map(([key]) => key).sort()).toEqual(
      [
        recentSearchesKey("A"),
        bookmarksKey("A"),
        nowPlayingKey("A"),
        newsListKey("A", "en"),
        newsListKey("A", "ru"),
        eventRegistrationKey("event-1", "A"),
        eventQrKey("event-1", "A"),
      ].sort()
    )
  })

  it("asks storage to remove nothing when no account data is stored", () => {
    localStorage.setItem("theme", "dark")
    const removeItem = vi.spyOn(Storage.prototype, "removeItem")

    clearAccountLocalStorage(null)

    expect(removeItem).not.toHaveBeenCalled()
  })

  it("is idempotent", () => {
    seed("A")
    clearAccountLocalStorage(null)
    clearAccountLocalStorage(null)

    expect(localStorage.length).toBe(0)
  })

  it("skips a slot that reads as empty", () => {
    seed("A")
    const realKey = Storage.prototype.key
    vi.spyOn(Storage.prototype, "key").mockImplementationOnce(() => null)
    vi.spyOn(Storage.prototype, "key").mockImplementation(realKey)

    expect(() => clearAccountLocalStorage(null)).not.toThrow()
  })

  it("does nothing where storage is blocked", () => {
    vi.spyOn(Storage.prototype, "key").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError")
    })

    expect(() => clearAccountLocalStorage(null)).not.toThrow()
  })
})

describe("isStaleLessonNoteKey", () => {
  const noteKey = (owner: string, lesson: string) => lessonNoteKey(lessonNoteId(owner, lesson))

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
