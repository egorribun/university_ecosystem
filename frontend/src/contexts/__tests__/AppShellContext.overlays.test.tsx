import type { ReactNode } from "react"
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { AppShellProvider, useAppShell } from "@/contexts/AppShellContext"

const wrapper = ({ children }: { children: ReactNode }) => (
  <AppShellProvider>{children}</AppShellProvider>
)

describe("AppShellContext — overlay state", () => {
  beforeEach(() => {
    document.body.removeAttribute("class")
    document.body.removeAttribute("style")
  })

  afterEach(() => {
    document.body.removeAttribute("class")
    document.body.removeAttribute("style")
  })

  it("does not blur the page before any overlay asks for it", () => {
    renderHook(() => useAppShell(), { wrapper })

    expect(document.body).not.toHaveClass("blurred")
    expect(document.body.style.overflow).toBe("")
  })

  it("leaves the page untouched when an overlay reports the state it already has", () => {
    const { result } = renderHook(() => useAppShell(), { wrapper })
    const observer = new MutationObserver(() => undefined)
    observer.observe(document.body, { attributes: true })

    try {
      act(() => result.current.setOverlayState("menu", { blurred: true, scrollLocked: true }))
      expect(document.body).toHaveClass("blurred")
      expect(document.body.style.overflow).toBe("hidden")
      expect(observer.takeRecords().length).toBeGreaterThan(0)

      act(() => result.current.setOverlayState("menu", { blurred: true, scrollLocked: true }))
      act(() => result.current.setOverlayState("dialog", { blurred: true, scrollLocked: false }))

      expect(observer.takeRecords()).toHaveLength(0)
    } finally {
      observer.disconnect()
    }
  })

  it("restores the page once the last overlay is gone", () => {
    document.body.style.overflow = "scroll"
    const { result } = renderHook(() => useAppShell(), { wrapper })

    act(() => result.current.setOverlayState("menu", { blurred: true, scrollLocked: true }))
    act(() => result.current.setOverlayState("dialog", { blurred: false, scrollLocked: true }))
    act(() => result.current.setOverlayState("menu", null))

    expect(document.body).not.toHaveClass("blurred")
    expect(document.body.style.overflow).toBe("hidden")

    act(() => result.current.setOverlayState("dialog", null))

    expect(document.body.style.overflow).toBe("scroll")
  })
})
