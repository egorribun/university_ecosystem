import type { ReactNode } from "react"
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AppShellProvider, useAppShell } from "@/contexts/AppShellContext"

const wrapper = ({ children }: { children: ReactNode }) => (
  <AppShellProvider>{children}</AppShellProvider>
)

/** A scroll root whose native smooth scrolling is unavailable, so the frame animation runs. */
const createAnimatedScrollRoot = (scrollTop: number) => {
  const element = document.createElement("div")
  element.setAttribute("data-scroll-root", "")
  element.style.overflowY = "auto"
  Object.defineProperty(element, "scrollHeight", { value: 3000, configurable: true })
  Object.defineProperty(element, "clientHeight", { value: 500, configurable: true })
  Object.defineProperty(element, "scrollTop", {
    value: scrollTop,
    writable: true,
    configurable: true,
  })
  Object.defineProperty(element, "scrollTo", {
    value: () => {
      throw new Error("smooth scroll unavailable")
    },
    configurable: true,
  })
  document.body.appendChild(element)
  return element
}

/** Animation frames that only run when the test says so, and that can really be cancelled. */
const installFrameQueue = () => {
  let nextId = 1
  const queue = new Map<number, FrameRequestCallback>()
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    const id = nextId++
    queue.set(id, callback)
    return id
  })
  const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    queue.delete(id)
  })
  const runNext = (timestamp: number) => {
    const first = queue.entries().next()
    if (first.done) throw new Error("no animation frame is waiting")
    const [id, callback] = first.value
    queue.delete(id)
    act(() => callback(timestamp))
  }
  return { queue, cancel, runNext }
}

describe("AppShellContext — scroll animation frames", () => {
  beforeEach(() => {
    document.body.removeAttribute("class")
    document.body.style.overflow = ""
    window.sessionStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    document.querySelectorAll("[data-scroll-root]").forEach((element) => element.remove())
    document.body.removeAttribute("class")
    document.body.style.overflow = ""
    window.sessionStorage.clear()
  })

  it("eases the scroll position to the top over 420 ms and then stops asking for frames", () => {
    const root = createAnimatedScrollRoot(1000)
    const { queue, cancel, runNext } = installFrameQueue()
    const { result, unmount } = renderHook(() => useAppShell(), { wrapper })

    act(() => result.current.scrollToTop("smooth"))
    expect(queue.size).toBe(1)

    // The first frame only fixes the start time of the animation.
    runNext(5000)
    expect(root.scrollTop).toBe(1000)
    expect(queue.size).toBe(1)

    // Halfway through the duration the remaining distance is (1 - 0.5)^3 of the start.
    runNext(5210)
    expect(root.scrollTop).toBe(125)
    expect(queue.size).toBe(1)

    runNext(5420)
    expect(root.scrollTop).toBe(0)
    expect(queue.size).toBe(0)

    // Nothing is left to cancel once the animation has finished.
    unmount()
    expect(cancel).not.toHaveBeenCalled()
  })

  it("stops the running animation when a new scroll to top starts", () => {
    createAnimatedScrollRoot(1000)
    const { queue, cancel } = installFrameQueue()
    const { result } = renderHook(() => useAppShell(), { wrapper })

    act(() => result.current.scrollToTop("smooth"))
    expect([...queue.keys()]).toEqual([1])

    act(() => result.current.scrollToTop("smooth"))

    expect(cancel).toHaveBeenCalledWith(1)
    expect([...queue.keys()]).toEqual([2])
  })

  it("replaces the running animation with the deferred restore after navigating back to the bottom", () => {
    const root = createAnimatedScrollRoot(2500)
    const { queue, cancel, runNext } = installFrameQueue()
    const { result, unmount } = renderHook(() => useAppShell(), { wrapper })

    act(() => result.current.scrollToTop("smooth"))
    expect([...queue.keys()]).toEqual([1])

    // Scrolled to the bottom: the next page should open at its top.
    act(() => result.current.markScrollSnapshot())
    act(() => result.current.restoreScrollIfNeeded())

    expect(cancel).toHaveBeenCalledWith(1)
    expect([...queue.keys()]).toEqual([2])

    // Two frames later the restore starts its own animation, which unmounting must cancel.
    runNext(100)
    expect([...queue.keys()]).toEqual([3])
    runNext(200)
    expect([...queue.keys()]).toEqual([4])

    runNext(300)
    expect(root.scrollTop).toBe(2500)
    expect([...queue.keys()]).toEqual([5])

    unmount()
    expect(queue.size).toBe(0)
  })
})
