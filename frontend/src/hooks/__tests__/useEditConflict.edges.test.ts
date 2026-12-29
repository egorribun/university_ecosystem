import { act, renderHook } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("@/app/logger", () => ({ logError: vi.fn() }))

import { useEditConflict } from "@/hooks/useEditConflict"

type Latest = { version?: string | null; title: string }

const NEWER: Latest = { version: "v2", title: "Theirs" }

describe("useEditConflict edges", () => {
  it("lets the person try again after the server returns the refused version", async () => {
    const load = vi
      .fn<() => Promise<Latest>>()
      .mockResolvedValueOnce({ version: "v1", title: "Cached" })
      .mockResolvedValueOnce(NEWER)
    const { result } = renderHook(() => useEditConflict(load))

    act(() => result.current.report("v1"))
    await act(() => result.current.show())
    expect(result.current.state).toEqual({ status: "failed", refused: "v1" })

    await act(() => result.current.show())
    expect(load).toHaveBeenCalledTimes(2)
    expect(result.current.state).toEqual({ status: "shown", latest: NEWER })
  })
})
