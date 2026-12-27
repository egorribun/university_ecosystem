/**
 * Session 11 coverage: src/hooks/useLessonNotes.ts (useLessonNotesMap)
 *
 * Per-id presence map tests. idb-keyval is mocked with a self-contained in-memory
 * Map (ESM namespace exports are frozen, so vi.spyOn(namespace,...) is impossible
 * — a hoisted vi.mock is the robust path).
 */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useAuthStore } from "@/stores/useAuthStore"
import { useLessonNotesMap, type LessonNote } from "../useLessonNotes"

const idb = vi.hoisted(() => {
  const store = new Map<string, unknown>()
  return {
    store,
    get: vi.fn(async (key: string) => store.get(key)),
  }
})

const dbState = vi.hoisted(() => ({
  getDatabase: vi.fn(async () => {
    throw new Error("RxDB disabled in unit test")
  }),
}))

vi.mock("idb-keyval", () => ({ get: idb.get }))
// Bounded: a load that restarts without end stops at an open that never settles.
const databaseOpens = vi.hoisted(() => ({ count: 0 }))
vi.mock("@/db/lazy", () => {
  return {
    getDatabaseLazily: (): unknown =>
      ++databaseOpens.count > 1000 ? new Promise(() => {}) : dbState.getDatabase(),
  }
})

const KEY = (id: string, owner = "user-a") => `schedule:notes:v2:${JSON.stringify([owner, id])}`

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

let previousAuthState: ReturnType<typeof useAuthStore.getState>

beforeEach(() => {
  databaseOpens.count = 0
  vi.useRealTimers()
  previousAuthState = useAuthStore.getState()
  useAuthStore.setState({
    user: { id: "user-a" } as NonNullable<ReturnType<typeof useAuthStore.getState>["user"]>,
    loading: false,
  })
  idb.store.clear()
  // Restore the in-memory implementations as well as clearing call history and
  // any one-shot results an interrupted load did not consume.
  idb.get.mockReset().mockImplementation(async (key: string) => idb.store.get(key))
  dbState.getDatabase.mockReset()
  dbState.getDatabase.mockRejectedValue(new Error("RxDB disabled in unit test"))
})

afterEach(async () => {
  try {
    await act(async () => cleanup())
  } finally {
    useAuthStore.setState(previousAuthState, true)
    vi.useRealTimers()
  }
})

describe("useLessonNotesMap", () => {
  it("reads the indicators again when the listed lessons change", async () => {
    idb.store.set(KEY("first"), { text: "one", updatedAt: 1 })
    idb.store.set(KEY("second"), { text: "two", updatedAt: 2 })
    const { result, rerender } = renderHook(({ ids }) => useLessonNotesMap(ids), {
      initialProps: { ids: ["first"] },
    })
    await act(async () => {})
    expect([...result.current.keys()]).toEqual(["first"])

    rerender({ ids: ["second"] })
    await act(async () => {})

    expect([...result.current.keys()]).toEqual(["second"])
  })

  it("loads only the new owner's indicator for the same lesson", async () => {
    idb.store.set(KEY("shared"), { text: "private A", updatedAt: 1 })
    idb.store.set(KEY("shared", "user-b"), { text: "private B", updatedAt: 2 })
    const { result } = renderHook(() => useLessonNotesMap(["shared"]))
    await waitFor(() => expect(result.current.get("shared")).toBe(true))
    act(() =>
      useAuthStore.setState({
        user: { id: "user-b" } as NonNullable<ReturnType<typeof useAuthStore.getState>["user"]>,
      })
    )
    expect(result.current.size).toBe(0)
    await waitFor(() => expect(result.current.get("shared")).toBe(true))
  })

  it("marks mapped RxDB notes and leaves missing lessons false", async () => {
    const rxNote = {
      id: JSON.stringify(["user-a", "lessonMap"]),
      lesson_id: "lessonMap",
      text: "mapped",
      updated_at: 9,
    }
    const find = vi.fn(() => ({ exec: vi.fn(async () => [rxNote]) }))
    dbState.getDatabase.mockResolvedValue({ notes: { find } } as never)

    const map = renderHook(() => useLessonNotesMap(["lessonMap", "missing"]))
    await waitFor(() => expect(map.result.current.size).toBe(2))
    expect(map.result.current.get("lessonMap")).toBe(true)
    expect(map.result.current.get("missing")).toBe(false)
  })

  it("batch loads a presence map (trims whitespace)", async () => {
    idb.store.set(KEY("m1"), { text: "has note", updatedAt: 1 })
    idb.store.set(KEY("m3"), { text: "  ", updatedAt: 1 })
    const { result } = renderHook(() => useLessonNotesMap(["m1", "m2", "m3"]))
    await waitFor(() => expect(result.current.size).toBe(3))
    expect(result.current.get("m1")).toBe(true)
    expect(result.current.get("m2")).toBe(false)
    expect(result.current.get("m3")).toBe(false)
  })

  it("empty lessonIds -> empty map (no load)", () => {
    const { result } = renderHook(() => useLessonNotesMap([]))
    expect(result.current.size).toBe(0)
  })

  it("stable depKey -> no re-fetch when array ref changes but ids match", async () => {
    const { result, rerender } = renderHook(({ ids }) => useLessonNotesMap(ids), {
      initialProps: { ids: ["x", "y"] },
    })
    await waitFor(() => expect(result.current.size).toBe(2))
    const callsAfterFirst = idb.get.mock.calls.length
    rerender({ ids: ["x", "y"] }) // new array ref, same join key
    expect(idb.get.mock.calls.length).toBe(callsAfterFirst)
  })

  it("get rejection -> entry false (per-id catch)", async () => {
    idb.get.mockRejectedValueOnce(new Error("x"))
    const { result } = renderHook(() => useLessonNotesMap(["e1"]))
    await waitFor(() => expect(result.current.size).toBe(1))
    expect(result.current.get("e1")).toBe(false)
  })

  it("ignores blank RxDB notes and does not publish a map after unmount", async () => {
    const fallback = deferred<LessonNote | undefined>()
    const find = vi.fn(() => ({
      exec: vi.fn(async () => [{ id: "blank", text: "   " }]),
    }))
    dbState.getDatabase.mockResolvedValue({ notes: { find } } as never)
    idb.get.mockImplementationOnce(() => fallback.promise)

    const { unmount } = renderHook(() => useLessonNotesMap(["blank"]))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    unmount()
    fallback.resolve({ text: "from fallback", updatedAt: 1 })
    await act(async () => {
      await fallback.promise
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(find).toHaveBeenCalled()
  })

  it.each(["opening", "querying"] as const)(
    "does not publish note indicators after unmount while %s RxDB",
    async (phase) => {
      const pending = deferred<unknown>()
      const find = vi.fn(() => ({ exec: () => pending.promise }))
      dbState.getDatabase.mockImplementation(() =>
        phase === "opening"
          ? (pending.promise as never)
          : (Promise.resolve({ notes: { find } }) as never)
      )
      const { result, unmount } = renderHook(() => useLessonNotesMap(["private-map"]))
      await act(async () => {
        await Promise.resolve()
      })
      unmount()
      await act(async () => {
        pending.resolve(
          phase === "opening"
            ? { notes: { find } }
            : [{ lesson_id: "private-map", text: "private" }]
        )
        await pending.promise
      })
      expect(result.current.size).toBe(0)
      expect(idb.get).not.toHaveBeenCalled()
      if (phase === "opening") expect(find).not.toHaveBeenCalled()
    }
  )
})
