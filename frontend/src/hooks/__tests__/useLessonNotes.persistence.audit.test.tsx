import "fake-indexeddb/auto"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { clear } from "idb-keyval"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { useLessonNotesMap } from "../useLessonNotes"

const database = vi.hoisted(() => ({ open: vi.fn() }))
// Bounded: a load that restarts without end stops at an open that never settles.
const databaseOpens = vi.hoisted(() => ({ count: 0 }))
vi.mock("@/db/lazy", () => {
  return {
    getDatabaseLazily: (): unknown =>
      ++databaseOpens.count > 1000 ? new Promise(() => {}) : database.open(),
  }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

let previousAuthState: ReturnType<typeof useAuthStore.getState>

beforeEach(async () => {
  databaseOpens.count = 0
  await clear()
  previousAuthState = useAuthStore.getState()
  useAuthStore.setState({
    user: { id: "user-a" } as NonNullable<ReturnType<typeof useAuthStore.getState>["user"]>,
    loading: false,
  })
  database.open.mockReset()
  database.open.mockRejectedValue(new Error("RxDB unavailable"))
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  useAuthStore.setState(previousAuthState, true)
})

describe("lesson notes React lifecycle with IndexedDB", () => {
  it("reloads note indicators after discarding a previous session epoch", async () => {
    const reading = deferred<Array<{ lesson_id: string; text: string }>>()
    const freshReading = deferred<Array<{ lesson_id: string; text: string }>>()
    const find = vi
      .fn()
      .mockImplementationOnce(() => ({ exec: () => reading.promise }))
      .mockImplementationOnce(() => ({ exec: () => freshReading.promise }))
    database.open.mockResolvedValue({ notes: { find } })

    try {
      const { result } = renderHook(() => useLessonNotesMap(["indicator-epoch"]))
      await waitFor(() => expect(find).toHaveBeenCalledOnce())
      act(() => invalidateSessionEpoch())
      await act(async () => {
        reading.resolve([{ lesson_id: "indicator-epoch", text: "old note" }])
        await reading.promise
      })
      await waitFor(() => expect(find).toHaveBeenCalledTimes(2))
      expect(result.current.size).toBe(0)
      await act(async () => {
        freshReading.resolve([])
        await freshReading.promise
      })
      await waitFor(() => expect(result.current.get("indicator-epoch")).toBe(false))
    } finally {
      cleanup()
      reading.resolve([])
      freshReading.resolve([])
      await Promise.all([reading.promise, freshReading.promise])
    }
  })
})
