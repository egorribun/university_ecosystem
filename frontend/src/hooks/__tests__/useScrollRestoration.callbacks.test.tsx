import { renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AppShellContextValue } from "@/contexts/AppShellContext"

const mockUseAppShell = vi.fn<() => AppShellContextValue>()

vi.mock("@/contexts/AppShellContext", () => ({
  useAppShell: () => mockUseAppShell(),
}))

import useScrollRestoration from "@/hooks/useScrollRestoration"

describe("useScrollRestoration context callback forwarding", () => {
  beforeEach(() => {
    mockUseAppShell.mockReset()
  })

  it("forwards scrollToTop and markScrollFromBottom to the latest AppShell callbacks after rerender", () => {
    const firstScrollToTop = vi.fn()
    const firstMarkScrollSnapshot = vi.fn()
    const secondScrollToTop = vi.fn()
    const secondMarkScrollSnapshot = vi.fn()

    let currentShell: AppShellContextValue = {
      setOverlayState: vi.fn(),
      scrollToTop: firstScrollToTop,
      markScrollSnapshot: firstMarkScrollSnapshot,
      restoreScrollIfNeeded: vi.fn(),
    }
    mockUseAppShell.mockImplementation(() => currentShell)

    const { result, rerender } = renderHook(
      ({ path }: { path: string }) => useScrollRestoration(path),
      { initialProps: { path: "/news" } }
    )

    result.current.scrollToTop("smooth")
    result.current.markScrollFromBottom()
    expect(firstScrollToTop).toHaveBeenCalledExactlyOnceWith("smooth")
    expect(firstMarkScrollSnapshot).toHaveBeenCalledOnce()

    currentShell = {
      setOverlayState: vi.fn(),
      scrollToTop: secondScrollToTop,
      markScrollSnapshot: secondMarkScrollSnapshot,
      restoreScrollIfNeeded: vi.fn(),
    }
    rerender({ path: "/events" })

    result.current.scrollToTop("auto")
    result.current.markScrollFromBottom()
    expect(secondScrollToTop).toHaveBeenCalledExactlyOnceWith("auto")
    expect(secondMarkScrollSnapshot).toHaveBeenCalledOnce()
    expect(firstScrollToTop).toHaveBeenCalledTimes(1)
    expect(firstMarkScrollSnapshot).toHaveBeenCalledTimes(1)
  })
})
