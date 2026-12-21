import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

type TestSearch = { tab?: string; q?: string; page?: number }

type NavigateArg = {
  search: (prev: Record<string, unknown>) => Record<string, unknown>
}

const mockSearch = vi.fn<() => Record<string, unknown>>(() => ({}))
const mockUseNavigate = vi.fn<() => (options: NavigateArg) => void>()

vi.mock("@tanstack/react-router", () => ({
  useSearch: () => mockSearch(),
  useNavigate: () => mockUseNavigate(),
}))

import { useURLState } from "../useURLState"

describe("useURLState edge cases", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSearch.mockReturnValue({})
  })

  it("deletes keys explicitly set to undefined in batch setParams updates", () => {
    const navigateFn = vi.fn<(options: NavigateArg) => void>()
    mockUseNavigate.mockReturnValue(navigateFn)

    const { result } = renderHook(() => useURLState<TestSearch>())

    act(() => {
      result.current.setParams({ q: undefined })
    })

    const navigateArg = navigateFn.mock.calls[0]?.[0]
    expect(navigateArg).toBeDefined()
    if (!navigateArg) {
      throw new Error("Expected navigate options")
    }
    const updated = navigateArg.search({ tab: "active", q: "physics" })

    expect(Object.hasOwn(updated, "q")).toBe(false)
    expect(updated).toStrictEqual({ tab: "active" })
  })

  it("uses the latest navigate function for setParam and setParams after rerender", () => {
    const firstNavigate = vi.fn()
    const secondNavigate = vi.fn()
    mockUseNavigate.mockReturnValue(firstNavigate)

    const { result, rerender } = renderHook(() => useURLState<TestSearch>())

    mockUseNavigate.mockReturnValue(secondNavigate)
    rerender()

    act(() => {
      result.current.setParam("tab", "archive")
    })
    expect(firstNavigate).not.toHaveBeenCalled()
    expect(secondNavigate).toHaveBeenCalledTimes(1)

    act(() => {
      result.current.setParams({ q: "calculus" })
    })
    expect(firstNavigate).not.toHaveBeenCalled()
    expect(secondNavigate).toHaveBeenCalledTimes(2)
  })
})
