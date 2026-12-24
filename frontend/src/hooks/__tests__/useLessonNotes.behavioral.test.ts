// Behavioral tests for lesson note persistence, session isolation, and debounced saves.
import { act, cleanup, renderHook } from "@testing-library/react"
import { useEffect, useLayoutEffect } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { lessonNoteId, lessonNoteKey } from "@/utils/accountLocalData"
import { useLessonNotes, useLessonNotesMap, type LessonNote } from "../useLessonNotes"
import { deferred } from "@/tests/helpers/testHarness"

const GENERATION_KEY = "ecosystem.session.generation.v1"

const idb = vi.hoisted(() => {
  const store = new Map<string, LessonNote>()
  return {
    store,
    get: vi.fn(async (key: string) => store.get(key)),
    set: vi.fn(async (key: string, value: LessonNote) => {
      store.set(key, value)
    }),
    del: vi.fn(async (key: string) => {
      store.delete(key)
    }),
  }
})

const database = vi.hoisted(() => ({
  open: vi.fn(),
}))

const logger = vi.hoisted(() => ({
  logError: vi.fn(),
}))

vi.mock("idb-keyval", () => ({
  get: idb.get,
  set: idb.set,
  del: idb.del,
}))

vi.mock("@/db/lazy", () => ({
  getDatabaseLazily: database.open,
}))

vi.mock("@/app/logger", () => ({
  logError: logger.logError,
}))

type AuthUser = NonNullable<ReturnType<typeof useAuthStore.getState>["user"]>

const storageKey = (lesson: string, owner = "user-a") => lessonNoteKey(lessonNoteId(owner, lesson))

function signIn(id: string) {
  useAuthStore.setState({ user: { id } as AuthUser, loading: false })
}

function signOut() {
  useAuthStore.setState({ user: null, loading: false })
}

function setGeneration(nonce: string | null) {
  if (nonce === null) {
    localStorage.removeItem(GENERATION_KEY)
  } else {
    localStorage.setItem(GENERATION_KEY, JSON.stringify({ nonce, hash: null }))
  }
  acceptBrowserSessionGeneration()
}

function setForeignGeneration(nonce: string) {
  localStorage.setItem(GENERATION_KEY, JSON.stringify({ nonce, hash: null }))
}

async function flushMicrotasks(turns = 8) {
  await act(async () => {
    for (let index = 0; index < turns; index += 1) {
      await Promise.resolve()
    }
  })
}

// RxDB is unavailable. A load that restarts without end then stops at an open
// that never settles, so it fails its assertions instead of spinning.
function boundedUnavailableDatabase() {
  let opens = 0
  return () => {
    opens += 1
    return opens > 20 ? new Promise<never>(() => {}) : Promise.reject(new Error("RxDB unavailable"))
  }
}

let previousAuthState: ReturnType<typeof useAuthStore.getState>

beforeEach(() => {
  vi.useRealTimers()
  setGeneration(null)
  previousAuthState = useAuthStore.getState()
  signIn("user-a")
  idb.store.clear()
  idb.get.mockReset().mockImplementation(async (key: string) => idb.store.get(key))
  idb.set.mockReset().mockImplementation(async (key: string, value: LessonNote) => {
    idb.store.set(key, value)
  })
  idb.del.mockReset().mockImplementation(async (key: string) => {
    idb.store.delete(key)
  })
  database.open.mockReset().mockImplementation(boundedUnavailableDatabase())
  logger.logError.mockClear()
})

afterEach(async () => {
  try {
    await act(async () => {
      cleanup()
    })
  } finally {
    setGeneration(null)
    useAuthStore.setState(previousAuthState, true)
    vi.useRealTimers()
  }
})

describe("useLessonNotes persistence, queue cleanup, and RxDB contract", () => {
  it("loads immediately when no write is in flight", async () => {
    idb.store.set(storageKey("fresh-load"), { text: "ready", updatedAt: 5 })
    const hook = renderHook(() => useLessonNotes("fresh-load"))
    try {
      expect(database.open).toHaveBeenCalledTimes(1)
      await flushMicrotasks(6)
      expect(hook.result.current.isLoading).toBe(false)
      expect(hook.result.current.note?.text).toBe("ready")
    } finally {
      hook.unmount()
    }
  })

  it("marks upserted RxDB notes as unsynced with the lesson id", async () => {
    const upsert = vi.fn(async () => ({ remove: vi.fn(async () => undefined) }))
    const findOne = vi.fn(() => ({ exec: vi.fn(async () => null) }))
    database.open.mockResolvedValue({ notes: { findOne, upsert } })

    const { result } = renderHook(() => useLessonNotes("rx-upsert"))
    await flushMicrotasks()

    vi.useFakeTimers()
    act(() => result.current.setNote("sync me"))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
    })

    expect(upsert).toHaveBeenCalledWith({
      id: lessonNoteId("user-a", "rx-upsert"),
      lesson_id: "rx-upsert",
      text: "sync me",
      updated_at: expect.any(Number),
      is_synced: false,
    })
  })

  it("skips opening RxDB when a queued write loses session ownership before starting", async () => {
    const firstEntered = deferred<void>()
    const firstRelease = deferred<{ remove: () => Promise<void> }>()
    const remove = vi.fn(async () => undefined)
    const upsert = vi.fn(() => {
      firstEntered.resolve()
      return firstRelease.promise
    })
    const findOne = vi.fn(() => ({ exec: vi.fn(async () => null) }))
    database.open.mockResolvedValue({ notes: { findOne, upsert } })

    const { result } = renderHook(() => useLessonNotes("queued-stale"))
    await flushMicrotasks()

    vi.useFakeTimers()
    act(() => result.current.setNote("first edit"))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
    })
    await firstEntered.promise

    database.open.mockClear()
    act(() => result.current.clearNote())
    act(() => signOut())

    await act(async () => {
      firstRelease.resolve({ remove })
      await firstRelease.promise
    })
    await flushMicrotasks()

    expect(remove).toHaveBeenCalledTimes(1)
    expect(database.open).not.toHaveBeenCalled()
  })

  it("releases the write queue entry once a flush completes so reopening loads immediately", async () => {
    const first = renderHook(() => useLessonNotes("reopen-after-flush"))
    await flushMicrotasks()
    act(() => first.result.current.setNote("saved draft"))
    first.unmount()
    await flushMicrotasks()
    expect(idb.store.get(storageKey("reopen-after-flush"))?.text).toBe("saved draft")

    database.open.mockClear()
    const reopened = renderHook(() => useLessonNotes("reopen-after-flush"))
    try {
      expect(database.open).toHaveBeenCalledTimes(1)
      await flushMicrotasks(6)
      expect(reopened.result.current.isLoading).toBe(false)
      expect(reopened.result.current.note?.text).toBe("saved draft")
    } finally {
      reopened.unmount()
    }
  })

  it("keeps waiting for a newer queued write after an earlier write completes", async () => {
    let stored: { text: string; updated_at: number } | null = null
    const firstEntered = deferred<void>()
    const firstRelease = deferred<void>()
    const secondEntered = deferred<void>()
    const secondRelease = deferred<void>()
    const upsert = vi.fn(async (doc: { text: string; updated_at: number }) => {
      if (doc.text === "v1") {
        firstEntered.resolve()
        await firstRelease.promise
      } else if (doc.text === "v2") {
        secondEntered.resolve()
        await secondRelease.promise
      }
      stored = { text: doc.text, updated_at: doc.updated_at }
      return { remove: async () => undefined }
    })
    const findOne = vi.fn(() => ({ exec: async () => stored }))
    database.open.mockResolvedValue({ notes: { findOne, upsert } })

    const first = renderHook(() => useLessonNotes("overlapping-writes"))
    await flushMicrotasks()

    vi.useFakeTimers()
    act(() => first.result.current.setNote("v1"))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
    })
    await firstEntered.promise

    act(() => first.result.current.setNote("v2"))
    first.unmount()

    await act(async () => {
      firstRelease.resolve()
      await firstRelease.promise
    })
    await secondEntered.promise

    database.open.mockClear()
    const reopened = renderHook(() => useLessonNotes("overlapping-writes"))
    try {
      await flushMicrotasks(4)
      expect(reopened.result.current.isLoading).toBe(true)
      expect(reopened.result.current.note).toBeNull()
      expect(database.open).not.toHaveBeenCalled()

      await act(async () => {
        secondRelease.resolve()
        await secondRelease.promise
      })
      await flushMicrotasks()
      expect(reopened.result.current.isLoading).toBe(false)
      expect(reopened.result.current.note?.text).toBe("v2")
    } finally {
      reopened.unmount()
      firstRelease.resolve()
      secondRelease.resolve()
    }
  })

  it("starts a later write of the same note only after the earlier write has finished", async () => {
    const firstRelease = deferred<{ remove: () => Promise<void> }>()
    const upsert = vi
      .fn()
      .mockImplementationOnce(() => firstRelease.promise)
      .mockResolvedValue({ remove: async () => undefined })
    const findOne = vi.fn(() => ({ exec: vi.fn(async () => null) }))
    database.open.mockResolvedValue({ notes: { findOne, upsert } })

    const first = renderHook(() => useLessonNotes("serialized-writes"))
    await flushMicrotasks()
    act(() => first.result.current.setNote("v1"))
    first.unmount()
    await flushMicrotasks()
    expect(upsert).toHaveBeenCalledTimes(1)

    const second = renderHook(() => useLessonNotes("serialized-writes"))
    act(() => second.result.current.setNote("v2"))
    second.unmount()
    await flushMicrotasks()
    expect(upsert).toHaveBeenCalledTimes(1)

    await act(async () => {
      firstRelease.resolve({ remove: async () => undefined })
      await firstRelease.promise
    })
    await flushMicrotasks()

    expect(upsert).toHaveBeenCalledTimes(2)
    expect(upsert).toHaveBeenLastCalledWith(expect.objectContaining({ text: "v2" }))
  })

  it("discards a pending edit when the owner switches away even if the original owner returns immediately", async () => {
    const { result } = renderHook(() => useLessonNotes("owner-bounce"))
    await flushMicrotasks()
    act(() => result.current.setNote("discarded draft"))

    act(() => signIn("user-b"))
    act(() => signIn("user-a"))
    await flushMicrotasks()

    expect(idb.store.get(storageKey("owner-bounce", "user-a"))).toBeUndefined()
    expect(result.current.note).toBeNull()
  })
})

describe("useLessonNotes load lifecycle, staleness guards, and unmount cancellation", () => {
  it("does not restart loading when another tab invalidates the browser session mid-load", async () => {
    const firstOpen = deferred<{ notes: { findOne: ReturnType<typeof vi.fn> } }>()
    const secondOpen = deferred<{ notes: { findOne: ReturnType<typeof vi.fn> } }>()
    const findOne = vi.fn(() => ({ exec: vi.fn(async () => null) }))
    database.open
      .mockImplementationOnce(() => firstOpen.promise)
      .mockImplementationOnce(() => secondOpen.promise)

    const { result } = renderHook(() => useLessonNotes("cross-tab-load"))
    expect(database.open).toHaveBeenCalledTimes(1)

    setForeignGeneration("other-tab-nonce")
    await act(async () => {
      firstOpen.resolve({ notes: { findOne } })
      await firstOpen.promise
    })
    await flushMicrotasks()

    expect(database.open).toHaveBeenCalledTimes(1)
    expect(findOne).not.toHaveBeenCalled()
    expect(result.current.note).toBeNull()
  })

  it("aborts loading before opening RxDB when unmounted while waiting on an in-flight write", async () => {
    const upsertEntered = deferred<void>()
    const upsertRelease = deferred<{ remove: () => Promise<void> }>()
    const upsert = vi.fn(() => {
      upsertEntered.resolve()
      return upsertRelease.promise
    })
    const findOne = vi.fn(() => ({ exec: vi.fn(async () => null) }))
    database.open.mockResolvedValue({ notes: { findOne, upsert } })

    const writer = renderHook(() => useLessonNotes("wait-write-unmount"))
    await flushMicrotasks()
    act(() => writer.result.current.setNote("writing"))
    writer.unmount()
    await upsertEntered.promise

    database.open.mockClear()
    const reader = renderHook(() => useLessonNotes("wait-write-unmount"))
    expect(database.open).not.toHaveBeenCalled()
    reader.unmount()

    await act(async () => {
      upsertRelease.resolve({ remove: async () => undefined })
      await upsertRelease.promise
    })
    await flushMicrotasks()

    expect(database.open).not.toHaveBeenCalled()
  })

  it("keeps the new account's note when the wait for the previous account's write ends after the switch", async () => {
    const upsertRelease = deferred<{ remove: () => Promise<void> }>()
    const upsert = vi.fn(() => upsertRelease.promise)
    const findOne = vi.fn(() => ({ exec: vi.fn(async () => null) }))
    database.open.mockResolvedValue({ notes: { findOne, upsert } })
    idb.store.set(storageKey("switch-while-waiting", "user-b"), { text: "b's note", updatedAt: 9 })

    const writer = renderHook(() => useLessonNotes("switch-while-waiting"))
    await flushMicrotasks()
    act(() => writer.result.current.setNote("a's draft"))
    writer.unmount()
    await flushMicrotasks()
    expect(upsert).toHaveBeenCalledTimes(1)

    // The reopened editor waits for that write, takes a newer edit, then loses its session.
    const reader = renderHook(() => useLessonNotes("switch-while-waiting"))
    act(() => reader.result.current.setNote("a's newer draft"))
    act(() => invalidateSessionEpoch())
    act(() => signIn("user-b"))
    await flushMicrotasks()
    expect(reader.result.current.note?.text).toBe("b's note")

    await act(async () => {
      upsertRelease.resolve({ remove: async () => undefined })
      await upsertRelease.promise
    })
    await flushMicrotasks()

    expect(reader.result.current.note?.text).toBe("b's note")
  })

  it("drops an invalidated draft once the write it waited on settles, even while a later write is queued", async () => {
    const firstRelease = deferred<{ remove: () => Promise<void> }>()
    const secondRelease = deferred<{ remove: () => Promise<void> }>()
    const upsert = vi
      .fn()
      .mockImplementationOnce(() => firstRelease.promise)
      .mockImplementationOnce(() => secondRelease.promise)
    const findOne = vi.fn(() => ({ exec: vi.fn(async () => null) }))
    database.open.mockResolvedValue({ notes: { findOne, upsert } })

    const first = renderHook(() => useLessonNotes("stale-draft"))
    await flushMicrotasks()
    act(() => first.result.current.setNote("v1"))
    first.unmount()
    await flushMicrotasks()

    // The reopened editor waits for that write and takes a draft its session then loses.
    const reader = renderHook(() => useLessonNotes("stale-draft"))
    act(() => reader.result.current.setNote("stale draft"))
    expect(reader.result.current.note?.text).toBe("stale draft")
    act(() => invalidateSessionEpoch())

    const second = renderHook(() => useLessonNotes("stale-draft"))
    act(() => second.result.current.setNote("v2"))
    second.unmount()
    await flushMicrotasks()

    await act(async () => {
      firstRelease.resolve({ remove: async () => undefined })
      await firstRelease.promise
    })
    await flushMicrotasks()

    expect(upsert).toHaveBeenCalledTimes(2)
    expect(reader.result.current.note).toBeNull()

    await act(async () => {
      secondRelease.resolve({ remove: async () => undefined })
      await secondRelease.promise
    })
  })

  it("does not query RxDB when unmounted while opening the database", async () => {
    const openDeferred = deferred<{ notes: { findOne: ReturnType<typeof vi.fn> } }>()
    const findOne = vi.fn(() => ({ exec: vi.fn(async () => null) }))
    database.open.mockImplementationOnce(() => openDeferred.promise)

    const { unmount } = renderHook(() => useLessonNotes("unmount-open"))
    unmount()

    await act(async () => {
      openDeferred.resolve({ notes: { findOne } })
      await openDeferred.promise
    })
    await flushMicrotasks()

    expect(findOne).not.toHaveBeenCalled()
    expect(idb.get).not.toHaveBeenCalled()
  })

  it("does not fall back to IndexedDB when unmounted while an RxDB query is pending", async () => {
    const queryDeferred = deferred<null>()
    const findOne = vi.fn(() => ({ exec: () => queryDeferred.promise }))
    database.open.mockResolvedValue({ notes: { findOne } })

    const { unmount } = renderHook(() => useLessonNotes("unmount-query"))
    await flushMicrotasks(4)
    expect(findOne).toHaveBeenCalledTimes(1)
    unmount()

    await act(async () => {
      queryDeferred.resolve(null)
      await queryDeferred.promise
    })
    await flushMicrotasks()

    expect(idb.get).not.toHaveBeenCalled()
  })

  it("discards a stale IndexedDB load result and reloads after session rotation", async () => {
    const firstRead = deferred<LessonNote | undefined>()
    const secondRead = deferred<LessonNote | undefined>()
    idb.get
      .mockImplementationOnce(() => firstRead.promise)
      .mockImplementationOnce(() => secondRead.promise)

    const { result } = renderHook(() => useLessonNotes("rotate-idb-read"))
    await flushMicrotasks(4)
    expect(idb.get).toHaveBeenCalledTimes(1)

    act(() => invalidateSessionEpoch())
    await act(async () => {
      firstRead.resolve({ text: "stale session note", updatedAt: 1 })
      await firstRead.promise
    })
    await flushMicrotasks(4)

    expect(result.current.note).toBeNull()
    expect(result.current.isLoading).toBe(true)
    expect(idb.get).toHaveBeenCalledTimes(2)

    await act(async () => {
      secondRead.resolve({ text: "fresh session note", updatedAt: 2 })
      await secondRead.promise
    })
    await flushMicrotasks()

    expect(result.current.note?.text).toBe("fresh session note")
    expect(result.current.isLoading).toBe(false)
  })

  it("clears a stale pending edit for the active lesson when a load restarts after generation change", async () => {
    setGeneration("gen-1")
    const openDeferred = deferred<Record<string, never>>()
    database.open.mockImplementationOnce(() => openDeferred.promise)

    const { result, unmount } = renderHook(() => useLessonNotes("gen-clear"))
    act(() => result.current.setNote("stale gen-1 edit"))

    setGeneration("gen-2")
    await act(async () => {
      openDeferred.resolve({})
      await openDeferred.promise
    })
    await flushMicrotasks()

    setGeneration("gen-1")
    unmount()
    await flushMicrotasks()

    expect(idb.store.get(storageKey("gen-clear"))).toBeUndefined()
  })

  it("keeps a pending edit for a different lesson when a restarted load clears stale state", async () => {
    setGeneration("gen-1")
    const { result, rerender } = renderHook(({ lesson }) => useLessonNotes(lesson), {
      initialProps: { lesson: "other-lesson" },
    })
    await flushMicrotasks()
    const setOtherNote = result.current.setNote

    const openDeferred = deferred<Record<string, never>>()
    database.open.mockImplementationOnce(() => openDeferred.promise)
    rerender({ lesson: "active-lesson" })

    act(() => setOtherNote("keep other lesson"))

    setGeneration("gen-2")
    await act(async () => {
      openDeferred.resolve({})
      await openDeferred.promise
    })
    await flushMicrotasks()

    setGeneration("gen-1")
    act(() => result.current.setNote("active edit"))
    await flushMicrotasks()

    expect(idb.store.get(storageKey("other-lesson"))).toEqual({
      text: "keep other lesson",
      updatedAt: expect.any(Number),
    })
  })
})

describe("useLessonNotes layout-effect edits, stale closures, and render-frame isolation", () => {
  it("rejects a layout-effect pending edit and skips loading if account ownership is lost before passive effects run", async () => {
    const flags = { pre: false, layout: false, post: false }
    const { result, unmount } = renderHook(() => {
      useEffect(() => {
        if (!flags.pre) {
          flags.pre = true
          signOut()
        }
      }, [])
      const notes = useLessonNotes("layout-owner-check")
      const { setNote } = notes
      useLayoutEffect(() => {
        if (!flags.layout) {
          flags.layout = true
          setNote("layout draft")
        }
      }, [setNote])
      useEffect(() => {
        if (!flags.post) {
          flags.post = true
          signIn("user-a")
        }
      }, [])
      return notes
    })

    try {
      expect(result.current.note).toBeNull()
      expect(result.current.isLoading).toBe(true)
      expect(database.open).not.toHaveBeenCalled()
      await flushMicrotasks()
      expect(result.current.isLoading).toBe(true)
      expect(idb.get).not.toHaveBeenCalled()
    } finally {
      unmount()
    }
  })

  it("restores a layout-effect pending edit if a stale clear callback overwrites state before passive effects", async () => {
    let staleClear: (() => void) | null = null
    const { result, rerender } = renderHook(
      ({ lesson }) => {
        const notes = useLessonNotes(lesson)
        const { setNote, clearNote } = notes
        useEffect(() => {
          if (lesson === "from-lesson") staleClear = clearNote
        }, [lesson, clearNote])
        useLayoutEffect(() => {
          if (lesson === "to-lesson") {
            setNote("keep layout edit")
            staleClear?.()
          }
        }, [lesson, setNote])
        return notes
      },
      { initialProps: { lesson: "from-lesson" } }
    )
    await flushMicrotasks()

    rerender({ lesson: "to-lesson" })
    expect(result.current.note?.text).toBe("keep layout edit")
    expect(result.current.isLoading).toBe(false)
    await flushMicrotasks()
  })

  it("clears loading state on layout-effect fast path so returning to a previously loading lesson is not stuck loading", async () => {
    const firstLoad = deferred<Record<string, never>>()
    database.open.mockImplementationOnce(() => firstLoad.promise)

    const { result, rerender } = renderHook(
      ({ lesson, phase }) => {
        const notes = useLessonNotes(lesson)
        const { setNote } = notes
        useLayoutEffect(() => {
          if (phase === 1 && lesson === "lesson-2") setNote("draft 2")
          if (phase === 2 && lesson === "lesson-1") setNote("draft 1")
        }, [lesson, phase, setNote])
        return notes
      },
      { initialProps: { lesson: "lesson-1", phase: 0 } }
    )

    try {
      expect(result.current.isLoading).toBe(true)
      rerender({ lesson: "lesson-2", phase: 1 })
      expect(result.current.isLoading).toBe(false)
      rerender({ lesson: "lesson-1", phase: 2 })
      expect(result.current.isLoading).toBe(false)
      expect(result.current.note?.text).toBe("draft 1")
    } finally {
      await act(async () => {
        firstLoad.resolve({})
        await firstLoad.promise
      })
      await flushMicrotasks()
    }
  })

  it("never exposes the previous lesson's note during the transition render before effects run", async () => {
    idb.store.set(storageKey("lesson-1"), { text: "lesson one note", updatedAt: 1 })
    const observedOnLessonTwo: Array<LessonNote | null> = []

    const { result, rerender } = renderHook(
      ({ lesson }) => {
        const notes = useLessonNotes(lesson)
        useLayoutEffect(() => {
          if (lesson === "lesson-2") observedOnLessonTwo.push(notes.note)
        }, [lesson, notes.note])
        return notes
      },
      { initialProps: { lesson: "lesson-1" } }
    )

    await flushMicrotasks()
    expect(result.current.note?.text).toBe("lesson one note")

    rerender({ lesson: "lesson-2" })
    await flushMicrotasks()

    expect(observedOnLessonTwo.length).toBeGreaterThan(0)
    expect(observedOnLessonTwo[0]).toBeNull()
  })
})

describe("useLessonNotes debounced save gating, edit revisions, and clearNote behavior", () => {
  it("holds debounced persistence while the active lesson is still loading, then saves once load completes", async () => {
    vi.useFakeTimers()
    const openDeferred = deferred<Record<string, never>>()
    database.open.mockImplementationOnce(() => openDeferred.promise)

    const { result } = renderHook(() => useLessonNotes("debounce-while-loading"))
    act(() => result.current.setNote("typed while loading"))

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
    })
    await flushMicrotasks()
    expect(idb.store.get(storageKey("debounce-while-loading"))).toBeUndefined()

    await act(async () => {
      openDeferred.resolve({})
      await openDeferred.promise
    })
    await flushMicrotasks()

    expect(result.current.isLoading).toBe(false)
    expect(idb.store.get(storageKey("debounce-while-loading"))).toEqual({
      text: "typed while loading",
      updatedAt: expect.any(Number),
    })
  })

  it("does not debounce-persist a stale setNote callback targeting a previous lesson", async () => {
    vi.useFakeTimers()
    const { result, rerender } = renderHook(({ lesson }) => useLessonNotes(lesson), {
      initialProps: { lesson: "lesson-a" },
    })
    await flushMicrotasks()
    const setNoteA = result.current.setNote

    rerender({ lesson: "lesson-b" })
    await flushMicrotasks()

    act(() => setNoteA("stale lesson A write"))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
    })
    await flushMicrotasks()

    expect(idb.store.get(storageKey("lesson-a"))).toBeUndefined()
    expect(idb.store.get(storageKey("lesson-b"))).toBeUndefined()
  })

  it("does not debounce-persist a snapshot once state has diverged from the debounced value", async () => {
    vi.useFakeTimers()
    const { result, rerender } = renderHook(({ lesson }) => useLessonNotes(lesson), {
      initialProps: { lesson: "other" },
    })
    await flushMicrotasks()
    const clearOther = result.current.clearNote

    const openDeferred = deferred<Record<string, never>>()
    database.open.mockImplementationOnce(() => openDeferred.promise)
    rerender({ lesson: "target" })

    act(() => result.current.setNote("pending target edit"))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
    })
    act(() => clearOther())

    await act(async () => {
      openDeferred.resolve({})
      await openDeferred.promise
    })
    await flushMicrotasks()

    expect(idb.store.get(storageKey("target"))).toBeUndefined()
  })

  it("ignores setNote and clearNote when another tab has invalidated the browser session", async () => {
    idb.store.set(storageKey("guarded-clear"), { text: "existing note", updatedAt: 1 })
    const { result } = renderHook(() => ({
      writer: useLessonNotes("guarded-set"),
      cleaner: useLessonNotes("guarded-clear"),
    }))
    await flushMicrotasks()
    expect(result.current.cleaner.note?.text).toBe("existing note")

    setForeignGeneration("other-tab-write-nonce")
    act(() => result.current.writer.setNote("blocked edit"))
    act(() => result.current.cleaner.clearNote())

    expect(result.current.writer.note).toBeNull()
    expect(result.current.cleaner.note?.text).toBe("existing note")
  })

  it("preserves an edit followed by clearNote made while an initial load is still pending", async () => {
    const readDeferred = deferred<LessonNote | undefined>()
    idb.get.mockImplementationOnce(() => readDeferred.promise)

    const { result } = renderHook(() => useLessonNotes("edit-then-clear"))
    await flushMicrotasks(4)
    expect(idb.get).toHaveBeenCalledTimes(1)

    act(() => {
      result.current.setNote("temporary")
      result.current.clearNote()
    })

    await act(async () => {
      readDeferred.resolve({ text: "older stored note", updatedAt: 1 })
      await readDeferred.promise
    })
    await flushMicrotasks()

    expect(result.current.note).toBeNull()
    expect(result.current.isLoading).toBe(false)
  })

  it("cancels pending flush on unmount after clearNote for the active lesson", async () => {
    const { result, unmount } = renderHook(() => useLessonNotes("clear-before-unmount"))
    await flushMicrotasks()

    act(() => {
      result.current.setNote("do not save")
      result.current.clearNote()
    })
    unmount()
    await flushMicrotasks()

    expect(idb.store.get(storageKey("clear-before-unmount"))).toBeUndefined()
  })

  it("preserves the active lesson's pending flush when a stale clearNote targets another lesson", async () => {
    const { result, rerender, unmount } = renderHook(({ lesson }) => useLessonNotes(lesson), {
      initialProps: { lesson: "lesson-x" },
    })
    await flushMicrotasks()
    const clearX = result.current.clearNote

    rerender({ lesson: "lesson-y" })
    await flushMicrotasks()

    act(() => {
      result.current.setNote("keep Y")
      clearX()
    })
    unmount()
    await flushMicrotasks()

    expect(idb.store.get(storageKey("lesson-y"))).toEqual({
      text: "keep Y",
      updatedAt: expect.any(Number),
    })
  })

  it("updates clearNote when lessonId changes so it clears the active lesson rather than the initial one", async () => {
    idb.store.set(storageKey("l1"), { text: "note 1", updatedAt: 1 })
    idb.store.set(storageKey("l2"), { text: "note 2", updatedAt: 2 })

    const { result, rerender } = renderHook(({ lesson }) => useLessonNotes(lesson), {
      initialProps: { lesson: "l1" },
    })
    await flushMicrotasks()
    expect(result.current.note?.text).toBe("note 1")

    rerender({ lesson: "l2" })
    await flushMicrotasks()
    expect(result.current.note?.text).toBe("note 2")

    act(() => result.current.clearNote())
    await flushMicrotasks()

    expect(result.current.note).toBeNull()
    expect(idb.store.get(storageKey("l2"))).toBeUndefined()
    expect(idb.store.get(storageKey("l1"))).toEqual({ text: "note 1", updatedAt: 1 })
  })

  it("reports hasNote as false for whitespace-only notes", async () => {
    const { result } = renderHook(() => useLessonNotes("whitespace-has-note"))
    await flushMicrotasks()

    act(() => result.current.setNote("   \t\n  "))
    expect(result.current.note?.text).toBe("   \t\n  ")
    expect(result.current.hasNote).toBe(false)
  })
})

describe("useLessonNotesMap scoping, RxDB queries, and staleness guards", () => {
  it("does not open storage when lessonIds is empty", async () => {
    const emptyHook = renderHook(() => useLessonNotesMap([]))
    try {
      await flushMicrotasks()
      expect(database.open).not.toHaveBeenCalled()
      expect(idb.get).not.toHaveBeenCalled()
      expect(emptyHook.result.current.size).toBe(0)
    } finally {
      await act(async () => {
        emptyHook.unmount()
      })
    }
  })

  it("does not open storage when no confirmed owner is signed in", async () => {
    signOut()
    const anonHook = renderHook(() => useLessonNotesMap(["m1"]))
    try {
      await flushMicrotasks()
      expect(database.open).not.toHaveBeenCalled()
      expect(idb.get).not.toHaveBeenCalled()
      expect(anonHook.result.current.size).toBe(0)
    } finally {
      await act(async () => {
        anonHook.unmount()
      })
    }
  })

  it("resolves presence indicators within bounded microtasks without restarting", async () => {
    const secondOpen = deferred<{ notes: { find: ReturnType<typeof vi.fn> } }>()
    const find = vi.fn(() => ({ exec: vi.fn(async () => []) }))
    database.open
      .mockRejectedValueOnce(new Error("RxDB unavailable"))
      .mockImplementationOnce(() => secondOpen.promise)

    idb.store.set(storageKey("fast-map"), { text: "present", updatedAt: 1 })
    const hook = renderHook(() => useLessonNotesMap(["fast-map"]))
    try {
      await flushMicrotasks(6)
      expect(database.open).toHaveBeenCalledTimes(1)
      expect(hook.result.current.get("fast-map")).toBe(true)
    } finally {
      hook.unmount()
      secondOpen.resolve({ notes: { find } })
    }
  })

  it("does not restart indicator loading after unmount while opening RxDB", async () => {
    const firstOpen = deferred<{ notes: { find: ReturnType<typeof vi.fn> } }>()
    const secondOpen = deferred<{ notes: { find: ReturnType<typeof vi.fn> } }>()
    const find = vi.fn(() => ({ exec: vi.fn(async () => []) }))
    database.open
      .mockImplementationOnce(() => firstOpen.promise)
      .mockImplementationOnce(() => secondOpen.promise)

    const hook = renderHook(() => useLessonNotesMap(["unmount-map"]))
    expect(database.open).toHaveBeenCalledTimes(1)
    hook.unmount()

    await act(async () => {
      firstOpen.resolve({ notes: { find } })
      await firstOpen.promise
    })
    await flushMicrotasks()

    expect(database.open).toHaveBeenCalledTimes(1)
    expect(find).not.toHaveBeenCalled()
  })

  it("does not restart indicator loading when another tab invalidates the session mid-open", async () => {
    const firstOpen = deferred<{ notes: { find: ReturnType<typeof vi.fn> } }>()
    const secondOpen = deferred<{ notes: { find: ReturnType<typeof vi.fn> } }>()
    const find = vi.fn(() => ({ exec: vi.fn(async () => []) }))
    database.open
      .mockImplementationOnce(() => firstOpen.promise)
      .mockImplementationOnce(() => secondOpen.promise)

    const { result } = renderHook(() => useLessonNotesMap(["cross-tab-map"]))
    expect(database.open).toHaveBeenCalledTimes(1)

    setForeignGeneration("other-tab-map-nonce")
    await act(async () => {
      firstOpen.resolve({ notes: { find } })
      await firstOpen.promise
    })
    await flushMicrotasks()

    expect(database.open).toHaveBeenCalledTimes(1)
    expect(find).not.toHaveBeenCalled()
    expect(result.current.size).toBe(0)
  })

  it("queries RxDB with account-scoped $in selector and skips whitespace or missing-text rows", async () => {
    const rows: Array<{ id: string; lesson_id: string; text?: string }> = [
      { id: lessonNoteId("user-a", "missing-text"), lesson_id: "missing-text", text: undefined },
      { id: lessonNoteId("user-a", "whitespace"), lesson_id: "whitespace", text: "   " },
      { id: lessonNoteId("user-a", "valid"), lesson_id: "valid", text: "real note" },
      { id: lessonNoteId("user-b", "other-owner"), lesson_id: "other-owner", text: "user B note" },
    ]
    const find = vi.fn((query?: { selector?: { id?: { $in?: string[] } } }) => ({
      exec: vi.fn(async () => {
        const wanted = query?.selector?.id?.$in
        if (!Array.isArray(wanted)) return []
        return rows.filter((row) => wanted.includes(row.id))
      }),
    }))
    database.open.mockResolvedValue({ notes: { find } })

    const { result } = renderHook(() =>
      useLessonNotesMap(["missing-text", "whitespace", "valid", "other-owner"])
    )
    await flushMicrotasks()

    expect(result.current.get("valid")).toBe(true)
    expect(result.current.get("whitespace")).toBe(false)
    expect(result.current.get("missing-text")).toBe(false)
    expect(result.current.get("other-owner")).toBe(false)
  })

  it("skips IndexedDB fallback when unmounted while an RxDB indicator query is pending", async () => {
    const queryDeferred = deferred<Array<{ id: string; lesson_id: string; text: string }>>()
    const find = vi.fn(() => ({ exec: () => queryDeferred.promise }))
    database.open.mockResolvedValue({ notes: { find } })

    const hook = renderHook(() => useLessonNotesMap(["unmount-map-query"]))
    await flushMicrotasks(4)
    expect(find).toHaveBeenCalledTimes(1)
    hook.unmount()

    await act(async () => {
      queryDeferred.resolve([])
      await queryDeferred.promise
    })
    await flushMicrotasks()

    expect(idb.get).not.toHaveBeenCalled()
  })

  it("discards a stale IndexedDB fallback map and reloads after session epoch rotation", async () => {
    const firstRead = deferred<LessonNote | undefined>()
    const secondRead = deferred<LessonNote | undefined>()
    idb.get
      .mockImplementationOnce(() => firstRead.promise)
      .mockImplementationOnce(() => secondRead.promise)

    const { result } = renderHook(() => useLessonNotesMap(["rotate-map"]))
    await flushMicrotasks(4)
    expect(idb.get).toHaveBeenCalledTimes(1)

    act(() => invalidateSessionEpoch())
    await act(async () => {
      firstRead.resolve({ text: "stale indicator", updatedAt: 1 })
      await firstRead.promise
    })
    await flushMicrotasks(4)

    expect(result.current.size).toBe(0)
    expect(idb.get).toHaveBeenCalledTimes(2)

    await act(async () => {
      secondRead.resolve(undefined)
      await secondRead.promise
    })
    await flushMicrotasks()

    expect(result.current.get("rotate-map")).toBe(false)
  })
})
