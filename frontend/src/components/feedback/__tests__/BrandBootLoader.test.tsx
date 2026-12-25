import { StrictMode } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { APP_HYDRATED_EVENT } from "@/app/hydration"
import {
  BRAND_BOOT_LOADER_EXIT_TIMEOUT_MS,
  BrandBootLoader,
  commitLoaderTimeout,
  getDocumentHidden,
  getServerDocumentHidden,
  getStableSnapshot,
  resolveHydrationPhase,
  shouldUseLhciHandOff,
} from "../BrandBootLoader"

describe("BrandBootLoader", () => {
  let hidden = false

  beforeEach(() => {
    vi.useFakeTimers()
    delete window.__APP_HYDRATED
    delete window.__UE_SELECTED_LANG__
    hidden = false
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("keeps hydration, Lighthouse, and visibility contracts explicit", () => {
    expect(resolveHydrationPhase("active")).toBe("exiting")
    expect(resolveHydrationPhase("exiting")).toBe("exiting")
    expect(resolveHydrationPhase("hidden")).toBe("hidden")
    expect(getStableSnapshot()).toBeNull()

    hidden = false
    expect(getDocumentHidden()).toBe(false)
    hidden = true
    expect(getDocumentHidden()).toBe(true)
    expect(getServerDocumentHidden()).toBe(false)

    expect(shouldUseLhciHandOff("true")).toBe(true)
    expect(shouldUseLhciHandOff("false")).toBe(false)
    expect(shouldUseLhciHandOff(undefined)).toBe(false)
  })

  it("keeps the SSR visibility guard and timeout commit strategy explicit", () => {
    vi.stubGlobal("document", undefined)
    expect(getDocumentHidden()).toBe(false)

    const concurrentCommit = vi.fn()
    const synchronousCommit = vi.fn()
    commitLoaderTimeout(true, concurrentCommit, synchronousCommit)
    expect(concurrentCommit).toHaveBeenCalledTimes(1)
    expect(synchronousCommit).not.toHaveBeenCalled()

    commitLoaderTimeout(false, concurrentCommit, synchronousCommit)
    expect(concurrentCommit).toHaveBeenCalledTimes(1)
    expect(synchronousCommit).toHaveBeenCalledTimes(1)
  })

  it("renders one accessible persistent status and decorative mark", () => {
    render(<BrandBootLoader />)

    const loader = screen.getByRole("status", { name: "Загрузка" })
    expect(loader).toHaveAttribute("data-state", "active")
    expect(loader).toHaveAttribute("aria-live", "polite")
    expect(loader).toHaveAttribute("aria-atomic", "true")
    expect(loader).toHaveAttribute("aria-busy", "true")
    expect(loader).not.toHaveAttribute("aria-hidden")
    expect(screen.getByText("Загрузка")).toBeVisible()
    expect(loader).not.toHaveAttribute("data-paused")
    expect(loader.querySelector("svg")).toHaveAttribute("aria-hidden", "true")
    expect(loader.querySelector(".brand-boot-loader__dots")).toHaveAttribute("aria-hidden", "true")
    // jsdom 30 cannot match an equality selector against camel-cased SVG
    // attributes, even though getAttribute() exposes the correct value.
    const paths = [...loader.querySelectorAll("path")].filter(
      (path) => path.getAttribute("pathLength") === "1000"
    )
    expect(paths).toHaveLength(6)
    expect(paths.map((path) => path.getAttribute("d"))).toEqual([
      "M 432.53,279.03 A 102.77 102.77 0 0 0 356.91,313.10 L 184.73,504.69 A 20.43 20.43 0 0 0 215.20,532.06 L 384.10,343.81 A 68.71 68.71 0 0 1 434.70,320.99 L 813.00,318.00 A 46.0 46.0 0 0 1 823.00,405.00 L 458.17,405.16 A 23.73 23.73 0 0 0 440.53,413.02 L 358.13,504.69 A 22.39 22.39 0 0 0 374.96,542.05 L 761.598,539.011 A 2 2 0 0 0 763.069,538.349 L 870.501,419.037 A 85.7985 85.7985 0 0 0 806.844,276.072 Z",
      "M 260.0,528.7 L 392.6,373.0 Q 413.0,349.0 444.5,349.2 L 804.0,351.0",
      "M 312.9,515.8 L 409.8,400.1 Q 427.5,379.0 455.0,379.1 L 804.0,381.0",
      "M 432.53,279.03 A 102.77 102.77 0 0 0 356.91,313.10 L 184.73,504.69 A 20.43 20.43 0 0 0 215.20,532.06 L 384.10,343.81 A 68.71 68.71 0 0 1 434.70,320.99 L 813.00,318.00 A 46.0 46.0 0 0 1 823.00,405.00 L 458.17,405.16 A 23.73 23.73 0 0 0 440.53,413.02 L 358.13,504.69 A 22.39 22.39 0 0 0 374.96,542.05 L 761.598,539.011 A 2 2 0 0 0 763.069,538.349 L 870.501,419.037 A 85.7985 85.7985 0 0 0 806.844,276.072 Z",
      "M 260.0,528.7 L 392.6,373.0 Q 413.0,349.0 444.5,349.2 L 804.0,351.0",
      "M 312.9,515.8 L 409.8,400.1 Q 427.5,379.0 455.0,379.1 L 804.0,381.0",
    ])
    expect(loader.querySelector(".brand-boot-loader__red-group")).toHaveAttribute(
      "transform",
      "rotate(180 540.6 544.9)"
    )
  })

  it("starts one shared exit on the hydration event and unmounts on opacity transition", () => {
    render(<BrandBootLoader />)
    const loader = screen.getByRole("status", { name: "Загрузка" })

    fireEvent.transitionEnd(loader, { propertyName: "opacity" })
    expect(loader).toHaveAttribute("data-state", "active")

    act(() => window.dispatchEvent(new Event(APP_HYDRATED_EVENT)))
    expect(loader).toHaveAttribute("data-state", "exiting")
    expect(loader).toHaveAttribute("aria-busy", "false")
    expect(loader).toHaveAttribute("aria-hidden", "true")
    expect(screen.queryByRole("status", { name: "Загрузка" })).not.toBeInTheDocument()
    expect(loader.querySelector(".brand-boot-loader__status")).not.toBeNull()

    fireEvent.transitionEnd(loader, { propertyName: "opacity" })
    expect(document.querySelector("[data-brand-boot-loader]")).toBeNull()
  })

  it("ignores unrelated transition events while exiting", () => {
    render(<BrandBootLoader />)
    const loader = screen.getByRole("status", { name: "Загрузка" })
    act(() => window.dispatchEvent(new Event(APP_HYDRATED_EVENT)))

    fireEvent.transitionEnd(loader, { propertyName: "transform" })
    fireEvent.transitionEnd(loader.querySelector(".brand-boot-loader__content")!, {
      propertyName: "opacity",
    })

    expect(loader).toHaveAttribute("data-state", "exiting")
    expect(loader).toHaveAttribute("aria-hidden", "true")
  })

  it("uses the timeout fallback when transitionend is unavailable", () => {
    render(<BrandBootLoader />)
    act(() => window.dispatchEvent(new Event(APP_HYDRATED_EVENT)))

    act(() => vi.advanceTimersByTime(BRAND_BOOT_LOADER_EXIT_TIMEOUT_MS))
    expect(document.querySelector("[data-brand-boot-loader]")).toBeNull()
  })

  it("does not schedule an exit timeout before hydration", () => {
    render(<BrandBootLoader />)

    act(() => vi.advanceTimersByTime(BRAND_BOOT_LOADER_EXIT_TIMEOUT_MS * 2))

    expect(screen.getByRole("status", { name: "Загрузка" })).toHaveAttribute("data-state", "active")
  })

  it("keeps the active phase when hydration is dispatched more than once", () => {
    render(<BrandBootLoader />)
    const loader = screen.getByRole("status", { name: "Загрузка" })
    act(() => window.dispatchEvent(new Event(APP_HYDRATED_EVENT)))

    act(() => window.dispatchEvent(new Event(APP_HYDRATED_EVENT)))

    expect(loader).toHaveAttribute("data-state", "exiting")
    expect(loader).toHaveAttribute("aria-hidden", "true")
  })

  it("commits the timeout fallback when the browser timer fires", () => {
    render(<BrandBootLoader />)
    act(() => window.dispatchEvent(new Event(APP_HYDRATED_EVENT)))

    act(() => vi.advanceTimersByTime(BRAND_BOOT_LOADER_EXIT_TIMEOUT_MS))

    expect(document.querySelector("[data-brand-boot-loader]")).toBeNull()
  })

  it("uses a concurrent timeout hand-off for Lighthouse runs", () => {
    vi.stubEnv("VITE_LHCI", "true")
    render(<BrandBootLoader />)
    act(() => window.dispatchEvent(new Event(APP_HYDRATED_EVENT)))

    act(() => vi.advanceTimersByTime(BRAND_BOOT_LOADER_EXIT_TIMEOUT_MS))
    expect(document.querySelector("[data-brand-boot-loader]")).toBeNull()
  })

  it("cancels the timeout fallback when the exiting loader unmounts", () => {
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout")
    const { unmount } = render(<BrandBootLoader />)
    act(() => window.dispatchEvent(new Event(APP_HYDRATED_EVENT)))

    unmount()
    expect(clearTimeoutSpy).toHaveBeenCalled()

    act(() => vi.advanceTimersByTime(BRAND_BOOT_LOADER_EXIT_TIMEOUT_MS))
  })

  it("does not miss hydration that completed before its effect subscribed", () => {
    window.__APP_HYDRATED = true
    render(<BrandBootLoader />)
    const loader = document.querySelector<HTMLElement>("[data-brand-boot-loader]")

    expect(loader).not.toBeNull()
    expect(loader).toHaveAttribute("data-state", "exiting")
    expect(loader).toHaveAttribute("aria-hidden", "true")
    expect(screen.queryByRole("status", { name: "Загрузка" })).not.toBeInTheDocument()
  })

  it("reflects an initially hidden document without waiting for an event", () => {
    hidden = true
    render(<BrandBootLoader />)

    expect(screen.getByRole("status", { name: "Загрузка" })).toHaveAttribute("data-paused", "true")
  })

  it("removes the hydration listener when unmounted", () => {
    const removeEventListener = vi.spyOn(window, "removeEventListener")
    const removeDocumentListener = vi.spyOn(document, "removeEventListener")
    const { unmount } = render(<BrandBootLoader />)

    unmount()

    expect(removeEventListener).toHaveBeenCalledWith(APP_HYDRATED_EVENT, expect.any(Function))
    expect(removeDocumentListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function))
  })

  it("keeps global listeners stable when unrelated renders occur", () => {
    const addWindowListener = vi.spyOn(window, "addEventListener")
    const addDocumentListener = vi.spyOn(document, "addEventListener")
    const { rerender } = render(<BrandBootLoader />)

    // Vitest preserves the overloaded DOM listener signature in `mock.calls`,
    // which narrows the event name to DedicatedWorkerGlobalScope keys. The
    // component subscribes through the generic Window API, so inspect the
    // recorded calls as the runtime tuples they actually are.
    const windowListenerCalls = addWindowListener.mock.calls as unknown as Array<
      [
        string,
        EventListenerOrEventListenerObject | null | undefined,
        AddEventListenerOptions | boolean | undefined,
      ]
    >
    const documentListenerCalls = addDocumentListener.mock.calls as unknown as Array<
      [
        string,
        EventListenerOrEventListenerObject | null | undefined,
        AddEventListenerOptions | boolean | undefined,
      ]
    >

    const hydrationSubscriptions = windowListenerCalls.filter(
      ([eventName]) => eventName === APP_HYDRATED_EVENT
    ).length
    const visibilitySubscriptions = documentListenerCalls.filter(
      ([eventName]) => eventName === "visibilitychange"
    ).length

    rerender(<BrandBootLoader />)

    expect(
      windowListenerCalls.filter(([eventName]) => eventName === APP_HYDRATED_EVENT)
    ).toHaveLength(hydrationSubscriptions)
    expect(
      documentListenerCalls.filter(([eventName]) => eventName === "visibilitychange")
    ).toHaveLength(visibilitySubscriptions)
  })

  it("remains idempotent under StrictMode and duplicate completion events", () => {
    render(
      <StrictMode>
        <BrandBootLoader />
      </StrictMode>
    )

    const loader = screen.getByRole("status", { name: "Загрузка" })
    act(() => {
      window.dispatchEvent(new Event(APP_HYDRATED_EVENT))
      window.dispatchEvent(new Event(APP_HYDRATED_EVENT))
    })

    expect(loader).toHaveAttribute("data-state", "exiting")
    expect(loader).toHaveAttribute("aria-hidden", "true")

    act(() => {
      vi.advanceTimersByTime(BRAND_BOOT_LOADER_EXIT_TIMEOUT_MS)
    })

    expect(document.querySelector("[data-brand-boot-loader]")).toBeNull()
  })

  it("pauses and resumes the logo timeline with document visibility", () => {
    render(<BrandBootLoader />)
    const loader = screen.getByRole("status", { name: "Загрузка" })

    hidden = true
    act(() => document.dispatchEvent(new Event("visibilitychange")))
    expect(loader).toHaveAttribute("data-paused", "true")

    hidden = false
    act(() => document.dispatchEvent(new Event("visibilitychange")))
    expect(loader).not.toHaveAttribute("data-paused")
  })

  it("reads a regional language hint with stray spaces and capitals as English", () => {
    Object.assign(window, { __UE_SELECTED_LANG__: " EN-us " })
    render(<BrandBootLoader />)
    expect(screen.getByRole("status", { name: "Loading" })).toBeInTheDocument()
  })

  it("uses the pre-hydration language hint for English and Russian boot labels", () => {
    window.__UE_SELECTED_LANG__ = "en"
    const { unmount } = render(<BrandBootLoader />)
    expect(screen.getByRole("status", { name: "Loading" })).toBeInTheDocument()
    expect(screen.getByText("Loading")).toBeVisible()
    unmount()

    window.__UE_SELECTED_LANG__ = "ru"
    render(<BrandBootLoader />)
    expect(screen.getByRole("status", { name: "Загрузка" })).toBeInTheDocument()
    expect(screen.getByText("Загрузка")).toBeVisible()
  })

  it("renders the SSR request language when window is unavailable and falls back to Russian", async () => {
    vi.stubGlobal("window", undefined)
    vi.resetModules()
    try {
      const { BrandBootLoader: ServerBrandBootLoader } = await import("../BrandBootLoader")

      vi.stubGlobal("__ssrI18nGetter__", () => ({ language: "en" }))
      const enHtml = renderToString(<ServerBrandBootLoader />)
      expect(enHtml).toContain('aria-label="Loading"')
      expect(enHtml).toContain("<span>Loading</span>")

      vi.stubGlobal("__ssrI18nGetter__", () => undefined)
      const fallbackHtml = renderToString(<ServerBrandBootLoader />)
      expect(fallbackHtml).toContain('aria-label="Загрузка"')
      expect(fallbackHtml).toContain("<span>Загрузка</span>")

      vi.stubGlobal("__ssrI18nGetter__", undefined)
      const defaultHtml = renderToString(<ServerBrandBootLoader />)
      expect(defaultHtml).toContain('aria-label="Загрузка"')
      expect(defaultHtml).toContain("<span>Загрузка</span>")
    } finally {
      vi.unstubAllGlobals()
      vi.resetModules()
    }
  })
})
