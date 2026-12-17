import { createEvent, fireEvent, render, screen } from "@testing-library/react"
import postcss from "postcss"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import compiledCss from "@/styles/tailwind.css?inline"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { AccordionSection, Tab, Tabs, tabStripScrollLeft } from "@/components/settings/ui/Layout"

const compiledStylesheet = postcss.parse(compiledCss)

function collectHoverBackgroundSelectors(): string[] {
  const baseSelectors: string[] = []
  compiledStylesheet.walkRules((rule) => {
    let setsBackground = false
    rule.walkDecls("background-color", () => {
      setsBackground = true
    })
    if (!setsBackground) return
    for (const selector of rule.selectors) {
      if (selector.endsWith(":hover")) {
        baseSelectors.push(selector.slice(0, -":hover".length))
      }
    }
  })
  return baseSelectors
}

const hoverBackgroundSelectors = collectHoverBackgroundSelectors()

function hasHoverBackgroundRule(element: HTMLElement): boolean {
  return hoverBackgroundSelectors.some((selector) => {
    try {
      return element.matches(selector)
    } catch {
      return false
    }
  })
}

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
  it("applies hover background and full chevron opacity only when an accordion can toggle", () => {
    const style = document.createElement("style")
    style.textContent = compiledCss
    document.head.append(style)

    try {
      render(
        <>
          <AccordionSection title="Available section">
            <span>Available body</span>
          </AccordionSection>
          <AccordionSection title="Unavailable section" disableExpansion>
            <span>Unavailable body</span>
          </AccordionSection>
          <AccordionSection title="Expanded locked section" defaultExpanded disableExpansion>
            <span>Expanded locked body</span>
          </AccordionSection>
        </>
      )

      const inspectAccordion = (title: string) => {
        const button = screen.getByRole("button", { name: title })
        const header = button.closest("h3")?.parentElement
        const chevron = button.querySelector("svg")
        expect(header).not.toBeNull()
        expect(chevron).not.toBeNull()
        return {
          hasHoverBackground: hasHoverBackgroundRule(header!),
          chevronOpacity: getComputedStyle(chevron!).opacity,
        }
      }

      const available = inspectAccordion("Available section")
      const unavailable = inspectAccordion("Unavailable section")
      const expandedLocked = inspectAccordion("Expanded locked section")

      expect(available.hasHoverBackground).toBe(true)
      expect(available.chevronOpacity).not.toBe("0.5")
      expect(available.chevronOpacity).not.toBe("50%")

      expect(unavailable.hasHoverBackground).toBe(false)
      expect(["0.5", "50%"]).toContain(unavailable.chevronOpacity)

      expect(expandedLocked.hasHoverBackground).toBe(true)
      expect(expandedLocked.chevronOpacity).not.toBe("0.5")
      expect(expandedLocked.chevronOpacity).not.toBe("50%")
    } finally {
      style.remove()
    }
  })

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

    expect(firstPanelId).toMatch(/^.+-tabpanel$/u)
    expect(secondPanelId).toMatch(/^.+-tabpanel$/u)
    expect(firstPanelId).not.toBe(secondPanelId)
    expect(beta).toHaveAttribute("aria-controls", firstPanelId!)
    expect(alpha).toHaveAttribute("id", `${firstPanelId}-tab-0`)
    expect(beta).toHaveAttribute("id", `${firstPanelId}-tab-1`)
    expect(gamma).toHaveAttribute("id", `${secondPanelId}-tab-0`)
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
})
