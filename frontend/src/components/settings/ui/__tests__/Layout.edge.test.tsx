import { createEvent, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { AccordionSection, Tab, Tabs, tabStripScrollLeft } from "@/components/settings/ui/Layout"

beforeEach(() => {
  const globalWithCss = globalThis as {
    CSS?: { escape?: (value: string) => string }
  }
  if (!globalWithCss.CSS) {
    globalWithCss.CSS = { escape: (value: string) => value }
  } else if (!globalWithCss.CSS.escape) {
    globalWithCss.CSS.escape = (value: string) => value
  }
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("settings layout edge behaviors", () => {
  it("scrolls a tab into view when its trailing edge enters the right gutter", () => {
    const strip = { scrollLeft: 0, clientWidth: 390 }
    // Tab ends at 380px, leaving only 10px before the 390px viewport edge instead of the 20px inset.
    expect(tabStripScrollLeft(strip, { offsetLeft: 300, offsetWidth: 80 }, 20)).toBe(280)
    // Tab ends at 370px, leaving the full 20px inset clear.
    expect(tabStripScrollLeft(strip, { offsetLeft: 290, offsetWidth: 80 }, 20)).toBeNull()
  })

  it("assigns unique non-empty generated panel ids when panelId is omitted", () => {
    render(
      <>
        <Tabs value={0} onChange={vi.fn()} ariaLabel="First settings group">
          <Tab label="Alpha" />
          <Tab label="Beta" />
        </Tabs>
        <Tabs value={0} onChange={vi.fn()} ariaLabel="Second settings group">
          <Tab label="Gamma" />
        </Tabs>
      </>
    )

    const alpha = screen.getByRole("tab", { name: "Alpha" })
    const beta = screen.getByRole("tab", { name: "Beta" })
    const gamma = screen.getByRole("tab", { name: "Gamma" })

    const firstPanelId = alpha.getAttribute("aria-controls")
    const secondPanelId = gamma.getAttribute("aria-controls")

    expect(firstPanelId).toBeTruthy()
    expect(secondPanelId).toBeTruthy()
    expect(firstPanelId).not.toBe(secondPanelId)
    expect(beta).toHaveAttribute("aria-controls", firstPanelId!)
    expect(alpha.id).toBeTruthy()
    expect(beta.id).toBeTruthy()
    expect(gamma.id).toBeTruthy()
    expect(new Set([alpha.id, beta.id, gamma.id]).size).toBe(3)
    expect(alpha.id).toContain(firstPanelId!)
    expect(gamma.id).toContain(secondPanelId!)
  })

  it("aligns the scrolled tab against the tablist padding-inline-start inset", () => {
    const scrollPositions = new WeakMap<Element, number>()
    const tabIndex = (element: Element) => Number(/-tab-(\d+)$/u.exec(element.id)?.[1] ?? 0)
    const offsetLeftMap = [20, 120, 220, 330]
    const style = document.createElement("style")
    style.textContent = '[role="tablist"] { padding-inline-start: 20px; }'
    document.head.append(style)

    const spies = [
      vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (
        this: HTMLElement
      ) {
        return this.getAttribute("role") === "tab" ? (offsetLeftMap[tabIndex(this)] ?? 0) : 0
      }),
      vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (
        this: HTMLElement
      ) {
        return this.getAttribute("role") === "tab" ? 120 : 0
      }),
      vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (
        this: Element
      ) {
        return this.getAttribute("role") === "tablist" ? 390 : 0
      }),
      vi.spyOn(Element.prototype, "scrollLeft", "get").mockImplementation(function (this: Element) {
        return scrollPositions.get(this) ?? 0
      }),
      vi.spyOn(Element.prototype, "scrollLeft", "set").mockImplementation(function (
        this: Element,
        value: number
      ) {
        scrollPositions.set(this, value)
      }),
    ]

    try {
      const { unmount } = render(
        <Tabs value={3} onChange={vi.fn()} panelId="padded-strip">
          <Tab label="Account" />
          <Tab label="General" />
          <Tab label="Security" />
          <Tab label="Notifications" />
        </Tabs>
      )

      const paddedTablist = screen.getByRole("tablist")
      expect(scrollPositions.get(paddedTablist)).toBe(310)
      unmount()

      style.textContent = ""
      render(
        <Tabs value={3} onChange={vi.fn()} panelId="unpadded-strip">
          <Tab label="Account" />
          <Tab label="General" />
          <Tab label="Security" />
          <Tab label="Notifications" />
        </Tabs>
      )

      const unpaddedTablist = screen.getByRole("tablist")
      expect(scrollPositions.get(unpaddedTablist)).toBe(330)
    } finally {
      style.remove()
      for (const spy of spies) spy.mockRestore()
    }
  })

  it("prevents default browser scrolling for arrow, Home, and End navigation keys only", () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <Tabs value={0} onChange={onChange} panelId="nav-tabs" ariaLabel="Navigation tabs">
        <Tab label="General" />
        <Tab label="Security" />
        <Tab label="Sessions" />
      </Tabs>
    )

    const tablist = screen.getByRole("tablist", { name: "Navigation tabs" })
    for (const key of ["ArrowRight", "ArrowLeft", "Home", "End"]) {
      const event = createEvent.keyDown(tablist, { key })
      fireEvent(tablist, event)
      expect(event.defaultPrevented).toBe(true)
    }

    const ignored = createEvent.keyDown(tablist, { key: "PageDown" })
    fireEvent(tablist, ignored)
    expect(ignored.defaultPrevented).toBe(false)

    rerender(
      <Tabs value={0} onChange={onChange} panelId="single-tab" ariaLabel="Single tab">
        <Tab label="Only" />
      </Tabs>
    )
    const singleKey = createEvent.keyDown(screen.getByRole("tablist", { name: "Single tab" }), {
      key: "ArrowRight",
    })
    fireEvent(screen.getByRole("tablist", { name: "Single tab" }), singleKey)
    expect(singleKey.defaultPrevented).toBe(false)
  })

  it("wraps ArrowRight from the last tab back to the first tab and allows collapsing an expanded disabled section", () => {
    const onChange = vi.fn()
    const tree = (disableExpansion: boolean) => (
      <>
        <Tabs value={2} onChange={onChange} panelId="wrap-tabs" ariaLabel="Wrap tabs">
          <Tab label="General" />
          <Tab label="Security" />
          <Tab label="Sessions" />
        </Tabs>
        <AccordionSection title="Security lock" disableExpansion={disableExpansion}>
          <p>Protected content</p>
        </AccordionSection>
      </>
    )
    const { rerender } = render(tree(false))

    fireEvent.keyDown(screen.getByRole("tablist", { name: "Wrap tabs" }), { key: "ArrowRight" })
    expect(onChange).toHaveBeenCalledWith(null, 0)

    const toggle = screen.getByRole("button", { name: "Security lock" })
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    rerender(tree(true))
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(toggle).not.toHaveAttribute("aria-disabled")

    // An already-expanded section can still be collapsed even when expansion is disabled.
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(toggle).toHaveAttribute("aria-disabled", "true")

    // Once collapsed, disableExpansion prevents reopening it.
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "false")
  })
})
