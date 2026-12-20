// Behavioral tests for StaggerChildren browser-capability fallbacks (missing IntersectionObserver / matchMedia).
import { render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { StaggerChildren } from "@/components/ui/motion/StaggerChildren"
import { collectWindowErrors } from "@/tests/helpers/windowErrors"

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)"
const originalMatchMedia = window.matchMedia
const originalIntersectionObserver = window.IntersectionObserver

function installNonReducedMatchMedia(): void {
  Reflect.set(window, "matchMedia", (query: string) => {
    const target = new EventTarget()
    return Object.assign(target, {
      matches: query === REDUCED_MOTION_QUERY ? false : false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
    }) as MediaQueryList
  })
}

function createRect(): DOMRectReadOnly {
  return {
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    toJSON: () => ({}),
  }
}

function createIntersectionEntry(
  target: Element,
  isIntersecting: boolean
): IntersectionObserverEntry {
  const rect = createRect()
  return {
    boundingClientRect: rect,
    intersectionRatio: isIntersecting ? 1 : 0,
    intersectionRect: rect,
    isIntersecting,
    rootBounds: rect,
    target,
    time: 0,
  }
}

interface IntersectionHarness {
  readonly observe: ReturnType<typeof vi.fn<(target: Element) => void>>
  readonly disconnect: ReturnType<typeof vi.fn<() => void>>
  readonly getOptions: () => IntersectionObserverInit | undefined
  readonly trigger: (target: Element, isIntersecting: boolean) => void
}

function installIntersectionObserver(): IntersectionHarness {
  let capturedOptions: IntersectionObserverInit | undefined
  const observe = vi.fn<(target: Element) => void>()
  const disconnect = vi.fn<() => void>()
  const instances: StubIntersectionObserver[] = []

  class StubIntersectionObserver implements IntersectionObserver {
    readonly root: Element | Document | null
    readonly rootMargin: string
    readonly scrollMargin = ""
    readonly thresholds: ReadonlyArray<number> = []
    private readonly callback: IntersectionObserverCallback

    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.callback = callback
      capturedOptions = options
      this.root = options?.root ?? null
      this.rootMargin = options?.rootMargin ?? ""
      instances.push(this)
    }

    observe(target: Element): void {
      observe(target)
    }

    unobserve(): void {
      // No-op stub
    }

    disconnect(): void {
      disconnect()
    }

    takeRecords(): IntersectionObserverEntry[] {
      return []
    }

    emit(target: Element, isIntersecting: boolean): void {
      this.callback([createIntersectionEntry(target, isIntersecting)], this)
    }
  }

  Reflect.set(window, "IntersectionObserver", StubIntersectionObserver)

  return {
    observe,
    disconnect,
    getOptions: () => capturedOptions,
    trigger: (target: Element, isIntersecting: boolean) => {
      for (const instance of instances) {
        instance.emit(target, isIntersecting)
      }
    },
  }
}

afterEach(() => {
  Reflect.set(window, "matchMedia", originalMatchMedia)
  Reflect.set(window, "IntersectionObserver", originalIntersectionObserver)
  vi.restoreAllMocks()
})

describe("StaggerChildren fallback behavior", () => {
  it("immediately reveals all .stagger-item elements when IntersectionObserver is undefined and leaves siblings untouched", () => {
    installNonReducedMatchMedia()
    Reflect.set(window, "IntersectionObserver", undefined)

    let unmount: (() => void) | undefined
    const errors = collectWindowErrors(() => {
      const rendered = render(
        <StaggerChildren>
          <div className="stagger-item" data-testid="stagger-first">
            First card
          </div>
          <div data-testid="plain-sibling">Static heading</div>
          <section>
            <article className="stagger-item" data-testid="stagger-nested">
              Nested card
            </article>
          </section>
        </StaggerChildren>
      )
      unmount = rendered.unmount
    })

    expect(errors).toEqual([])
    expect(screen.getByTestId("stagger-first")).toHaveAttribute("data-visible", "true")
    expect(screen.getByTestId("stagger-nested")).toHaveAttribute("data-visible", "true")
    expect(screen.getByTestId("plain-sibling")).not.toHaveAttribute("data-visible")
    expect(collectWindowErrors(() => unmount?.())).toEqual([])
  })

  it("proceeds to IntersectionObserver when window.matchMedia is not a function and reveals multiple .stagger-item descendants on intersection", () => {
    Reflect.set(window, "matchMedia", undefined)
    const observer = installIntersectionObserver()

    let container!: HTMLElement
    const errors = collectWindowErrors(() => {
      const rendered = render(
        <StaggerChildren>
          <div className="stagger-item" data-testid="stagger-alpha">
            Alpha
          </div>
          <div data-testid="untouched-sibling">Untouched</div>
          <div>
            <div className="stagger-item" data-testid="stagger-beta">
              Beta
            </div>
          </div>
        </StaggerChildren>
      )
      container = rendered.container
    })

    expect(errors).toEqual([])
    const root = container.firstElementChild
    if (!root) {
      throw new Error("Expected StaggerChildren to render its container element")
    }
    expect(observer.getOptions()).toEqual({ rootMargin: "0px 0px -80px 0px" })
    expect(observer.observe).toHaveBeenCalledWith(root)

    const alpha = screen.getByTestId("stagger-alpha")
    const beta = screen.getByTestId("stagger-beta")
    const sibling = screen.getByTestId("untouched-sibling")

    expect(alpha).not.toHaveAttribute("data-visible")
    expect(beta).not.toHaveAttribute("data-visible")
    expect(sibling).not.toHaveAttribute("data-visible")

    observer.trigger(root, false)
    expect(alpha).not.toHaveAttribute("data-visible")
    expect(beta).not.toHaveAttribute("data-visible")
    expect(observer.disconnect).not.toHaveBeenCalled()

    observer.trigger(root, true)
    expect(alpha).toHaveAttribute("data-visible", "true")
    expect(beta).toHaveAttribute("data-visible", "true")
    expect(sibling).not.toHaveAttribute("data-visible")
    expect(observer.disconnect).toHaveBeenCalledOnce()
  })
})
