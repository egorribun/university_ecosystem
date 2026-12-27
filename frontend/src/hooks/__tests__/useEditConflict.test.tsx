import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const logError = vi.hoisted(() => vi.fn())
vi.mock("@/app/logger", () => ({ logError }))

import { blocksSaving, useEditConflict } from "@/hooks/useEditConflict"

type Latest = { version?: string | null; title: string }

const NEWER: Latest = { version: "v2", title: "Theirs" }

function deferred() {
  let resolve!: (value: Latest) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<Latest>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

const setup = (load: () => Promise<Latest>) => renderHook(() => useEditConflict(load))

describe("useEditConflict", () => {
  beforeEach(() => {
    logError.mockReset()
  })

  it("starts with nothing to decide and loads only after a refusal", async () => {
    const load = vi.fn(async () => NEWER)
    const { result } = setup(load)

    await act(() => result.current.show())

    expect(result.current.state).toEqual({ status: "none" })
    expect(load).not.toHaveBeenCalled()
    expect(blocksSaving(result.current.state)).toBe(false)
  })

  it("walks from the refusal to the new version and on to a filled form", async () => {
    const pending = deferred()
    const load = vi.fn(() => pending.promise)
    const { result } = setup(load)

    act(() => result.current.report("v1"))
    expect(result.current.state).toEqual({ status: "refused", refused: "v1" })

    let shown!: Promise<void>
    act(() => {
      shown = result.current.show()
    })
    expect(result.current.state).toEqual({ status: "loading", refused: "v1" })
    // A second request while one is running starts nothing.
    await act(() => result.current.show())
    expect(load).toHaveBeenCalledTimes(1)

    await act(async () => {
      pending.resolve(NEWER)
      await shown
    })
    expect(result.current.state).toEqual({ status: "shown", latest: NEWER })
    expect(blocksSaving(result.current.state)).toBe(true)

    act(() => result.current.accept())
    expect(result.current.state).toEqual({ status: "replaced" })
    expect(blocksSaving(result.current.state)).toBe(false)

    act(() => result.current.clear())
    expect(result.current.state).toEqual({ status: "none" })
  })

  it.each([
    ["the refused version again", { version: "v1", title: "Cached" }],
    ["no version", { title: "Old answer" }],
  ])("does not offer to save over %s", async (_name, stale) => {
    const load = vi.fn(async (): Promise<Latest> => stale)
    const { result } = setup(load)

    act(() => result.current.report("v1"))
    await act(() => result.current.show())

    expect(result.current.state).toEqual({ status: "failed", refused: "v1" })
  })

  it("reports a failed load and lets the person try again", async () => {
    const failure = new Error("offline")
    const load = vi.fn<() => Promise<Latest>>().mockRejectedValueOnce(failure)
    load.mockResolvedValue(NEWER)
    const { result } = setup(load)

    act(() => result.current.report("v1"))
    await act(() => result.current.show())
    expect(result.current.state).toEqual({ status: "failed", refused: "v1" })
    expect(logError).toHaveBeenCalledWith(
      "[useEditConflict] Could not load the new version:",
      failure
    )

    await act(() => result.current.show())
    expect(result.current.state).toEqual({ status: "shown", latest: NEWER })
  })

  it("ignores a second show call started before the loading state renders", async () => {
    const pending = deferred()
    const load = vi.fn(() => pending.promise)
    const { result } = setup(load)

    act(() => result.current.report("v1"))
    let first!: Promise<void>
    let second!: Promise<void>
    act(() => {
      first = result.current.show()
      second = result.current.show()
    })
    expect(load).toHaveBeenCalledTimes(1)

    await act(async () => {
      pending.resolve(NEWER)
      await Promise.all([first, second])
    })
    expect(result.current.state).toEqual({ status: "shown", latest: NEWER })
  })

  it.each(["resolve", "reject"] as const)(
    "drops a late answer (%s) after the form was closed",
    async (outcome) => {
      const pending = deferred()
      const { result } = setup(() => pending.promise)

      act(() => result.current.report("v1"))
      let shown!: Promise<void>
      act(() => {
        shown = result.current.show()
      })
      act(() => result.current.clear())
      await act(async () => {
        if (outcome === "resolve") pending.resolve(NEWER)
        else pending.reject(new Error("offline"))
        await shown
      })

      expect(result.current.state).toEqual({ status: "none" })
      expect(logError).not.toHaveBeenCalled()
    }
  )
})
