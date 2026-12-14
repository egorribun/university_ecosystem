import { afterEach, describe, expect, it, vi } from "vitest"

import {
  bookmarksKey,
  clearAccountLocalStorage,
  eventQrKey,
  eventRegistrationKey,
  isStaleLessonNoteKey,
  lessonNoteId,
  lessonNoteKey,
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
        eventRegistrationKey("event-1", "12"),
        eventQrKey("event-1", "12"),
      ].sort()
    )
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
