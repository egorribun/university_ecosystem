import { StrictMode } from "react"
import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useScrollToElement } from "@/hooks/useScrollToElement"

type Reading = {
  /** Fraction of the target inside the observed area; 1 means fully visible. */
  ratio: number
  /** Viewport offset and height of the target's box. */
  top?: number
  height?: number
  /** The free area below the navbar; null models an unavailable root rectangle. */
  area?: { top: number; height: number } | null
}

/** A 720 px tall viewport under a 64 px sticky navbar. */
const freeArea = { top: 64, height: 656 }

type ObserverRecord = {
  callback: IntersectionObserverCallback
  options: IntersectionObserverInit | undefined
  targets: Element[]
  disconnected: boolean
  instance: IntersectionObserver
}

describe("useScrollToElement", () => {
  // Pending frames keyed by their scheduler id; cancelling removes only that frame.
  let frames: Map<number, FrameRequestCallback>
  let nextFrameId: number
  let targets: HTMLDivElement[]
  let observers: ObserverRecord[]

  function targetWithId(id: string) {
    const target = document.createElement("div")
    target.id = id
    target.scrollIntoView = vi.fn()
    targets.push(target)
    return target
  }

  function flushFrame() {
    const callbacks = [...frames.values()]
    frames.clear()
    const errors: unknown[] = []
    try {
      act(() => {
        for (const callback of callbacks) {
          try {
            callback(0)
          } catch (error) {
            errors.push(error)
          }
        }
      })
    } catch (error) {
      errors.push(error)
    }
    if (errors.length) throw new AggregateError(errors, "Owned frame callbacks failed")
  }

  function entry({ ratio, top = 680, height = 100, area = freeArea }: Reading) {
    return {
      intersectionRatio: ratio,
      boundingClientRect: { top, bottom: top + height, height },
      rootBounds: area && { top: area.top, bottom: area.top + area.height, height: area.height },
    } as IntersectionObserverEntry
  }

  /** Deliver the browser's visibility reading to the most recent observer. */
  function report(...readings: Reading[]) {
    const observer = observers.at(-1)
    if (!observer) throw new Error("No IntersectionObserver was created")
    act(() => observer.callback(readings.map(entry), observer.instance))
  }

  /** Below the fold: only the top 40 px of the target are in the free area. */
  const outOfView: Reading = { ratio: 0.4 }

  beforeEach(() => {
    frames = new Map()
    nextFrameId = 0
    targets = []
    observers = []
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      nextFrameId += 1
      frames.set(nextFrameId, callback)
      return nextFrameId
    })
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id)
    })
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          const record: ObserverRecord = {
            callback,
            options,
            targets: [],
            disconnected: false,
            instance: this as unknown as IntersectionObserver,
          }
          observers.push(record)
          this.observe = (target: Element) => {
            record.targets.push(target)
          }
          this.disconnect = () => {
            record.disconnected = true
          }
        }
        observe: (target: Element) => void
        disconnect: () => void
      }
    )
  })

  afterEach(() => {
    const errors: unknown[] = []
    // Attempt each stage even if unmounting or a queued callback fails.
    // Flush remaining frames before restoring the scheduler spies.
    const steps = [
      cleanup,
      flushFrame,
      ...targets.map((target) => () => target.remove()),
      () => vi.restoreAllMocks(),
      () => vi.unstubAllGlobals(),
    ]
    for (const step of steps) {
      try {
        step()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length) throw new AggregateError(errors, "useScrollToElement fixture cleanup failed")
  })

  it.each([
    { name: "omitted options", useScroll: (id: string) => useScrollToElement(id) },
    { name: "undefined options", useScroll: (id: string) => useScrollToElement(id, undefined) },
    { name: "empty options", useScroll: (id: string) => useScrollToElement(id, {}) },
    {
      name: "undefined option properties",
      useScroll: (id: string) => useScrollToElement(id, { behavior: undefined, block: undefined }),
    },
  ])("scrolls an out-of-view target smoothly to the center with $name", ({ useScroll }) => {
    const target = targetWithId("current-lesson")
    const other = targetWithId("other-lesson")
    document.body.appendChild(other)
    const { rerender } = renderHook(({ id }) => useScroll(id), {
      initialProps: { id: target.id },
    })

    // Layout can insert the target between the effect and the next frame.
    expect(frames.size).toBe(1)
    expect(observers).toHaveLength(0)
    document.body.appendChild(target)
    flushFrame()
    expect(observers).toHaveLength(1)
    expect(observers[0]!.targets).toEqual([target])
    expect(target.scrollIntoView).not.toHaveBeenCalled()

    report(outOfView)
    expect(observers[0]!.disconnected).toBe(true)
    expect(target.scrollIntoView).toHaveBeenCalledExactlyOnceWith({
      behavior: "smooth",
      block: "center",
    })
    expect(other.scrollIntoView).not.toHaveBeenCalled()

    rerender({ id: target.id })
    expect(frames.size).toBe(0)
    expect(observers).toHaveLength(1)
    expect(target.scrollIntoView).toHaveBeenCalledTimes(1)
  })

  it("leaves a target that is already fully visible where it is", () => {
    const target = targetWithId("visible-lesson")
    document.body.append(target)
    const { rerender } = renderHook(({ id }) => useScrollToElement(id), {
      initialProps: { id: target.id },
    })
    flushFrame()

    report({ ratio: 1 })
    expect(observers[0]!.disconnected).toBe(true)
    expect(target.scrollIntoView).not.toHaveBeenCalled()

    // The reading is final for this target: no second frame or observer.
    rerender({ id: target.id })
    expect(frames.size).toBe(0)
    expect(observers).toHaveLength(1)
  })

  it("judges visibility by the latest queued reading", () => {
    const target = targetWithId("settled-lesson")
    document.body.append(target)
    renderHook(() => useScrollToElement(target.id))
    flushFrame()

    report(outOfView, { ratio: 1 })
    expect(target.scrollIntoView).not.toHaveBeenCalled()
  })

  it("treats an empty delivery as final without scrolling", () => {
    const target = targetWithId("silent-lesson")
    document.body.append(target)
    const { rerender } = renderHook(({ id }) => useScrollToElement(id), {
      initialProps: { id: target.id },
    })
    flushFrame()

    report()
    expect(observers[0]!.disconnected).toBe(true)
    expect(target.scrollIntoView).not.toHaveBeenCalled()
    rerender({ id: target.id })
    expect(frames.size).toBe(0)
  })

  it("observes only the area left free by the target's scroll margins", () => {
    const target = targetWithId("inset-lesson")
    document.body.append(target)
    // The sticky navbar and the phone bottom bar become scroll margins in CSS.
    vi.spyOn(window, "getComputedStyle").mockReturnValue({
      scrollMarginTop: "64px",
      scrollMarginBottom: "80px",
    } as CSSStyleDeclaration)
    renderHook(() => useScrollToElement(target.id))
    flushFrame()

    expect(window.getComputedStyle).toHaveBeenCalledWith(target)
    expect(observers[0]!.options).toEqual({
      rootMargin: "-64px 0px -80px 0px",
      threshold: 1,
    })
  })

  it.each([
    { name: "no scroll margins", style: { scrollMarginTop: "0px", scrollMarginBottom: "0px" } },
    { name: "unreported scroll margins", style: {} },
  ])("observes the whole viewport with $name", ({ style }) => {
    const target = targetWithId("plain-lesson")
    document.body.append(target)
    vi.spyOn(window, "getComputedStyle").mockReturnValue(style as CSSStyleDeclaration)
    renderHook(() => useScrollToElement(target.id))
    flushFrame()

    expect(observers[0]!.options).toEqual({ rootMargin: "0px 0px 0px 0px", threshold: 1 })
  })

  it.each([
    { name: "lies under the navbar", reading: { ratio: 0.7, top: 34 }, block: "center" },
    {
      name: "is as tall as the free area but not inside it",
      reading: { ratio: 0.9, top: 100, height: 656 },
      block: "center",
    },
    {
      name: "has no reported free area",
      reading: { ratio: 0.5, top: 100, area: null },
      block: "center",
    },
    {
      name: "is taller than the free area",
      reading: { ratio: 0.5, top: 0, height: 900 },
      block: "start",
    },
    // Inside the free area only a clipping container, such as the horizontally
    // scrolling timetable, can hide the target: reveal it there, keep the page.
    {
      name: "is clipped by a container inside the free area",
      reading: { ratio: 0.6, top: 385, height: 142 },
      block: "nearest",
    },
    {
      name: "is clipped by a container and fills the free area exactly",
      reading: { ratio: 0.5, top: 64, height: 656 },
      block: "nearest",
    },
  ] as const)("uses $block alignment when the target $name", ({ reading, block }) => {
    const target = targetWithId("sized-lesson")
    document.body.append(target)
    renderHook(() => useScrollToElement(target.id))
    flushFrame()

    report(reading)
    expect(target.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ behavior: "smooth", block })
  })

  it.each([
    { name: "out of view", reading: outOfView, block: "center" },
    { name: "clipped inside the free area", reading: { ratio: 0.6, top: 385 }, block: "nearest" },
  ] as const)("keeps reduced motion for a target $name", ({ reading, block }) => {
    const target = targetWithId("reduced-lesson")
    document.body.append(target)
    renderHook(() => useScrollToElement(target.id, { behavior: "instant", block: "center" }))
    flushFrame()

    report(reading)
    expect(target.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ behavior: "instant", block })
  })

  it("scrolls each new target once with configured alignment", () => {
    const first = targetWithId("lesson-1")
    const second = targetWithId("lesson-2")
    document.body.append(first, second)

    const { rerender } = renderHook(
      ({ id, behavior }) => useScrollToElement(id, { behavior, block: "start" }),
      { initialProps: { id: null as string | null, behavior: "auto" as ScrollBehavior } }
    )
    expect(frames.size).toBe(0)

    rerender({ id: first.id, behavior: "auto" })
    expect(frames.size).toBe(1)
    flushFrame()
    report(outOfView)
    expect(first.scrollIntoView).toHaveBeenCalledExactlyOnceWith({
      behavior: "auto",
      block: "start",
    })

    rerender({ id: first.id, behavior: "smooth" })
    expect(frames.size).toBe(0)

    rerender({ id: second.id, behavior: "smooth" })
    expect(frames.size).toBe(1)
    flushFrame()
    report(outOfView)
    expect(second.scrollIntoView).toHaveBeenCalledExactlyOnceWith({
      behavior: "smooth",
      block: "start",
    })
    expect(first.scrollIntoView).toHaveBeenCalledTimes(1)

    // A missing target ends the attempt without an observer or a retry.
    rerender({ id: "missing", behavior: "smooth" })
    expect(frames.size).toBe(1)
    flushFrame()
    expect(observers).toHaveLength(2)
    rerender({ id: "missing", behavior: "instant" })
    expect(frames.size).toBe(0)
    expect(first.scrollIntoView).toHaveBeenCalledTimes(1)
    expect(second.scrollIntoView).toHaveBeenCalledTimes(1)
  })

  it("cancels the old target before a replacement frame and on unmount", () => {
    const first = targetWithId("old-lesson")
    const second = targetWithId("new-lesson")
    document.body.append(first, second)
    const { rerender, unmount } = renderHook(({ id }) => useScrollToElement(id), {
      initialProps: { id: first.id },
    })
    rerender({ id: second.id })
    expect(window.cancelAnimationFrame).toHaveBeenCalledWith(1)
    flushFrame()
    expect(observers.map((observer) => observer.targets)).toEqual([[second]])
    report(outOfView)
    expect(first.scrollIntoView).not.toHaveBeenCalled()
    expect(second.scrollIntoView).toHaveBeenCalledOnce()

    rerender({ id: first.id })
    unmount()
    flushFrame()
    expect(observers).toHaveLength(1)
    expect(first.scrollIntoView).not.toHaveBeenCalled()
  })

  it("disconnects a pending reading on unmount", () => {
    const target = targetWithId("leaving-lesson")
    document.body.append(target)
    const { unmount } = renderHook(() => useScrollToElement(target.id))
    flushFrame()
    expect(observers[0]!.disconnected).toBe(false)

    unmount()
    expect(observers[0]!.disconnected).toBe(true)
    expect(target.scrollIntoView).not.toHaveBeenCalled()
  })

  it("scrolls once after StrictMode replays setup and cleanup", () => {
    const target = targetWithId("strict-lesson")
    document.body.append(target)
    renderHook(() => useScrollToElement(target.id), { wrapper: StrictMode })
    flushFrame()
    expect(observers).toHaveLength(1)
    report(outOfView)
    expect(target.scrollIntoView).toHaveBeenCalledOnce()
  })

  it("uses the latest motion option when it changes before the frame", () => {
    const target = targetWithId("motion-lesson")
    document.body.append(target)
    const { rerender } = renderHook(({ behavior }) => useScrollToElement(target.id, { behavior }), {
      initialProps: { behavior: "smooth" as ScrollBehavior },
    })
    rerender({ behavior: "instant" })
    flushFrame()
    report(outOfView)
    expect(target.scrollIntoView).toHaveBeenCalledExactlyOnceWith({
      behavior: "instant",
      block: "center",
    })
  })

  it("re-reads visibility with the latest motion option when it changes before the reading", () => {
    const target = targetWithId("late-motion-lesson")
    document.body.append(target)
    const { rerender } = renderHook(({ behavior }) => useScrollToElement(target.id, { behavior }), {
      initialProps: { behavior: "smooth" as ScrollBehavior },
    })
    flushFrame()
    rerender({ behavior: "instant" })
    expect(observers[0]!.disconnected).toBe(true)
    expect(frames.size).toBe(1)

    flushFrame()
    expect(observers).toHaveLength(2)
    report(outOfView)
    expect(target.scrollIntoView).toHaveBeenCalledExactlyOnceWith({
      behavior: "instant",
      block: "center",
    })
  })
})
