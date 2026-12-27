// Behavioral tests for lesson note indicator scoping, RxDB queries, and session isolation.
import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { lessonNoteId, lessonNoteKey } from "@/utils/accountLocalData"
import { useLessonNotesMap, type LessonNote } from "../useLessonNotes"
import { deferred } from "@/tests/helpers/testHarness"

const GENERATION_KEY = "ecosystem.session.generation.v1"

const idb = vi.hoisted(() => {
  const store = new Map<string, LessonNote>()
  return {
    store,
    get: vi.fn(async (key: string) => store.get(key)),
  }
})

const database = vi.hoisted(() => ({
  open: vi.fn(),
}))

vi.mock("idb-keyval", () => ({
  get: idb.get,
}))

// Bounded: a load that restarts without end stops at an open that never settles.
const databaseOpens = vi.hoisted(() => ({ count: 0 }))
vi.mock("@/db/lazy", () => {
  return {
    getDatabaseLazily: (): unknown =>
      ++databaseOpens.count > 1000 ? new Promise(() => {}) : database.open(),
  }
})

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

let previousAuthState: ReturnType<typeof useAuthStore.getState>

beforeEach(() => {
  databaseOpens.count = 0
  vi.useRealTimers()
  setGeneration(null)
  previousAuthState = useAuthStore.getState()
  signIn("user-a")
  idb.store.clear()
  idb.get.mockReset().mockImplementation(async (key: string) => idb.store.get(key))
  database.open.mockReset().mockRejectedValue(new Error("RxDB unavailable"))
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
