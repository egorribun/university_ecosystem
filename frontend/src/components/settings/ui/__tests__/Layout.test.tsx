import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import {
  AccordionSection,
  Divider,
  SectionCard,
  SectionSubtitle,
  SectionTitle,
  SessionItem,
  Tab,
  Tabs,
  tabStripScrollLeft,
} from "@/components/settings/ui/Layout"

describe("settings layout primitives", () => {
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

  it("renders cards, titles, subtitles, sessions, and dividers with their variants", () => {
    render(
      <>
        <SectionCard component="article" className="custom-card" data-testid="card">
          card content
        </SectionCard>
        <SectionCard data-testid="default-card">default card</SectionCard>
        <SectionTitle data-testid="default-title">Default heading</SectionTitle>
        <SectionTitle component="h3" variant="subtitle2" data-testid="subtitle2">
          Small heading
        </SectionTitle>
        <SectionTitle variant="h6" data-testid="h6">
          Large heading
        </SectionTitle>
        <SectionTitle variant="unknown" data-testid="fallback-title">
          Fallback heading
        </SectionTitle>
        <SectionSubtitle variant="caption" data-testid="caption">
          Caption
        </SectionSubtitle>
        <SectionSubtitle data-testid="default-subtitle">Default subtitle</SectionSubtitle>
        <SectionSubtitle variant="unknown" data-testid="fallback-subtitle">
          Fallback subtitle
        </SectionSubtitle>
        <SessionItem data-testid="active-session">Active</SessionItem>
        <SessionItem revoked data-testid="revoked-session">
          Revoked
        </SessionItem>
        <Divider />
        <Divider flexItem />
      </>
    )

    expect(screen.getByTestId("card").tagName).toBe("ARTICLE")
    expect(screen.getByTestId("card")).toHaveClass("custom-card")
    expect(screen.getByTestId("default-card")).toHaveClass(
      "rounded-xl",
      "border",
      "border-border-subtle",
      "bg-surface"
    )
    expect(screen.getByTestId("default-card").className).not.toMatch(/glass|blur|gradient/u)
    expect(screen.getByTestId("default-title")).toHaveClass("font-semibold")
    expect(screen.getByTestId("default-title")).toHaveClass("text-base")
    expect(screen.getByTestId("subtitle2")).toHaveClass("text-sm")
    expect(screen.getByTestId("h6")).toHaveClass("text-lg")
    expect(screen.getByTestId("fallback-title")).toHaveClass("text-base")
    expect(screen.getByTestId("caption")).toHaveClass("text-xs", "leading-relaxed")
    expect(screen.getByTestId("default-subtitle")).toHaveClass("text-sm", "leading-relaxed")
    expect(screen.getByTestId("fallback-subtitle")).toHaveClass("text-sm", "leading-relaxed")
    expect(screen.getByTestId("active-session")).toHaveClass("data-revoked")
    expect(screen.getByTestId("active-session")).toHaveAttribute("data-revoked", "false")
    expect(screen.getByTestId("revoked-session")).toHaveClass("data-revoked")
    expect(screen.getByTestId("revoked-session")).toHaveAttribute("data-revoked", "true")
    expect(screen.getByTestId("revoked-session")).toHaveStyle({ transform: "translateY(0)" })
    const separators = screen.getAllByRole("separator")
    expect(separators[0]).not.toHaveClass("self-stretch")
    expect(separators[1]).toHaveClass("self-stretch")
  })

  it("sizes a subtitle at text-sm by default and for body2, and at text-xs only for a caption", () => {
    render(
      <>
        <SectionSubtitle data-testid="implicit">Implicit body</SectionSubtitle>
        <SectionSubtitle variant="body2" data-testid="body2">
          Body two
        </SectionSubtitle>
        <SectionSubtitle variant="caption" data-testid="small-print">
          Small print
        </SectionSubtitle>
      </>
    )

    for (const id of ["implicit", "body2"]) {
      expect(screen.getByTestId(id)).toHaveClass("text-sm")
      expect(screen.getByTestId(id)).not.toHaveClass("text-xs")
    }
    expect(screen.getByTestId("small-print")).toHaveClass("text-xs")
    expect(screen.getByTestId("small-print")).not.toHaveClass("text-sm")
  })

  it("keeps the flex-item stretch off a divider unless it is a flex item", () => {
    render(
      <>
        <Divider />
        <Divider flexItem />
      </>
    )

    const [plain, flexItem] = screen.getAllByRole("separator")
    const plainClasses = [...plain!.classList].sort()
    expect(plainClasses).not.toContain("self-stretch")
    // The flex item differs from the plain divider by the stretch alone.
    expect([...flexItem!.classList].sort()).toEqual([...plainClasses, "self-stretch"].sort())
  })

  it("washes the accordion header on hover and dims its chevron only while expansion is blocked", () => {
    render(
      <>
        <AccordionSection title="Open section">
          <span>Open body</span>
        </AccordionSection>
        <AccordionSection title="Locked section" disableExpansion>
          <span>Locked body</span>
        </AccordionSection>
        <AccordionSection title="Locked but open" disableExpansion defaultExpanded>
          <span>Opened body</span>
        </AccordionSection>
      </>
    )
    const header = (name: string) =>
      screen.getByRole("button", { name }).closest("h3")!.parentElement!
    const chevron = (name: string) => screen.getByRole("button", { name }).querySelector("svg")!

    for (const name of ["Open section", "Locked but open"]) {
      expect(header(name)).toHaveClass("hover:bg-surface-hover")
      expect(chevron(name)).not.toHaveClass("opacity-50")
    }
    expect(header("Locked section")).not.toHaveClass("hover:bg-surface-hover")
    expect(chevron("Locked section")).toHaveClass("opacity-50")
  })

  it("shows the selected tab at full strength and the inactive tabs muted with a hover lift", () => {
    render(
      <Tabs value={1} onChange={vi.fn()} panelId="tones">
        <Tab label="General" />
        <Tab label="Security" />
        <Tab label="Sessions" />
      </Tabs>
    )

    const [general, security, sessions] = screen.getAllByRole("tab")
    expect(security).toHaveClass("text-text-primary")
    expect(security).not.toHaveClass("text-text-secondary")
    expect(security).not.toHaveClass("hover:text-text-primary")
    expect(security).not.toHaveClass("hover:bg-surface-hover")
    for (const inactive of [general, sessions]) {
      expect(inactive).toHaveClass(
        "text-text-secondary",
        "hover:text-text-primary",
        "hover:bg-surface-hover"
      )
      expect(inactive).not.toHaveClass("text-text-primary")
    }
  })

  it("expands and collapses accordion sections with optional subtitles", async () => {
    const user = userEvent.setup()
    render(
      <>
        <AccordionSection title="Collapsed" subtitle="Details">
          <span>Collapsed body</span>
        </AccordionSection>
        <AccordionSection title="Expanded" defaultExpanded>
          <span>Expanded body</span>
        </AccordionSection>
      </>
    )

    const panelOf = (button: HTMLElement) =>
      document.getElementById(button.getAttribute("aria-controls") ?? "")
    const collapsedButton = screen.getByRole("button", { name: "Collapsed" })
    expect(collapsedButton).toHaveAccessibleDescription("Details")
    // The name is the visible text (axe label-content-name-mismatch): the
    // button holds the title alone and names itself from its content.
    expect(collapsedButton).toHaveTextContent(/^Collapsed$/u)
    expect(collapsedButton).not.toHaveAttribute("aria-label")
    expect(collapsedButton).not.toHaveAttribute("aria-labelledby")
    // The heading holds the button; the subtitle follows the heading, and the
    // panel follows the header.
    const heading = screen.getByRole("heading", { level: 3, name: "Collapsed" })
    expect(collapsedButton.parentElement).toBe(heading)
    const subtitle = screen.getByText("Details")
    expect(subtitle.tagName).toBe("P")
    expect(heading.nextElementSibling).toBe(subtitle)
    expect(heading.parentElement?.nextElementSibling).toBe(panelOf(collapsedButton))
    expect(collapsedButton.querySelector("div, p, h3")).toBeNull()
    // The button's overlay spans the positioned header, subtitle included.
    expect(heading.parentElement).toHaveClass("relative")
    expect(collapsedButton).toHaveClass("after:absolute", "after:inset-0")
    expect(collapsedButton).toHaveAttribute("aria-expanded", "false")
    expect(panelOf(collapsedButton)).toHaveAttribute("hidden")
    await user.click(collapsedButton)
    expect(collapsedButton).toHaveAttribute("aria-expanded", "true")
    expect(panelOf(collapsedButton)).not.toHaveAttribute("hidden")
    await user.click(collapsedButton)
    expect(collapsedButton).toHaveAttribute("aria-expanded", "false")
    expect(panelOf(collapsedButton)).toHaveAttribute("hidden")

    const expandedButton = screen.getByRole("button", { name: "Expanded" })
    expect(expandedButton).toHaveAttribute("aria-expanded", "true")
    expect(panelOf(expandedButton)).not.toHaveAttribute("hidden")
  })

  it("does not create an empty subtitle element", () => {
    render(
      <AccordionSection title="No subtitle" subtitle="">
        <span>Body</span>
      </AccordionSection>
    )

    const button = screen.getByRole("button", { name: "No subtitle" })
    expect(button.closest("h3")?.parentElement?.querySelector("p")).toBeNull()
    expect(button).not.toHaveAttribute("aria-describedby")
  })

  it("blocks expansion when disableExpansion is set on a collapsed accordion", async () => {
    const user = userEvent.setup()
    render(
      <AccordionSection title="Locked section" disableExpansion>
        <span>Hidden body</span>
      </AccordionSection>
    )
    const button = screen.getByRole("button", { name: "Locked section" })
    expect(button).toHaveAttribute("aria-disabled", "true")
    await user.click(button)
    expect(button).toHaveAttribute("aria-expanded", "false")
  })

  it("supports tab clicks, roving focus, and all ARIA keyboard directions", async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(
      <Tabs value={0} onChange={onChange} panelId="settings" ariaLabel="Settings sections">
        <Tab label="General" />
        <Tab label="Security" />
        <Tab label="Sessions" />
      </Tabs>
    )

    const tablist = screen.getByRole("tablist", { name: "Settings sections" })
    const tabs = screen.getAllByRole("tab")
    for (const tab of tabs) expect(tab).toHaveClass("min-h-11", "min-w-11")
    expect(tabs[0]).toHaveAttribute("aria-selected", "true")
    expect(tabs[0]).toHaveAttribute("aria-controls", "settings")
    expect(tabs[0]).toHaveAttribute("tabindex", "0")
    expect(tabs[1]).toHaveAttribute("tabindex", "-1")
    expect(tabs[0]).toHaveTextContent("General")

    await user.click(tabs[1]!)
    expect(onChange).toHaveBeenLastCalledWith(null, 1)

    fireEvent.keyDown(tablist, { key: "ArrowRight" })
    fireEvent.keyDown(tablist, { key: "ArrowLeft" })
    fireEvent.keyDown(tablist, { key: "Home" })
    fireEvent.keyDown(tablist, { key: "End" })
    fireEvent.keyDown(tablist, { key: "PageDown" })
    expect(onChange.mock.calls).toEqual([
      [null, 1],
      [null, 1],
      [null, 2],
      [null, 0],
      [null, 2],
    ])
    await waitFor(() => expect(document.activeElement).toBe(tabs[2]))
  })

  it("uses a generated panel id, handles single/non-element children, and ignores keys", () => {
    const onChange = vi.fn()
    const invalidChildView = render(
      <Tabs value={0} onChange={onChange}>
        {"not a tab"}
      </Tabs>
    )

    const tablist = invalidChildView.getByRole("tablist")
    fireEvent.keyDown(tablist, { key: "ArrowRight" })
    expect(onChange).not.toHaveBeenCalled()

    invalidChildView.unmount()
    render(
      <Tabs value={0} onChange={onChange}>
        <Tab label="Only" />
      </Tabs>
    )
    const tab = screen.getByRole("tab", { name: "Only" })
    expect(tab).toHaveAttribute("aria-controls")

    const missingTargetView = render(
      <Tabs value={0} onChange={onChange} panelId="missing-target">
        <Tab label="Present" />
        {null}
      </Tabs>
    )
    fireEvent.keyDown(missingTargetView.container.querySelector('[role="tablist"]')!, {
      key: "ArrowRight",
    })
    expect(onChange).toHaveBeenCalledWith(null, 1)
    onChange.mockClear()

    render(<Tab label="Standalone" selected={false} onClick={onChange} />)
    const standalone = screen.getByRole("tab", { name: "Standalone" })
    expect(standalone).toHaveAttribute("aria-selected", "false")
    expect(standalone).toHaveAttribute("tabindex", "-1")
    fireEvent.click(standalone)
    expect(onChange).toHaveBeenCalledOnce()
  })

  it("ignores a deferred focus request after the tablist unmounts", async () => {
    const view = render(
      <Tabs value={0} onChange={vi.fn()} panelId="unmounted">
        <Tab label="First" />
        <Tab label="Second" />
      </Tabs>
    )
    const tablist = view.container.querySelector('[role="tablist"]')!
    await act(async () => {
      fireEvent.keyDown(tablist, { key: "ArrowRight" })
      view.unmount()
      await new Promise<void>((resolve) => queueMicrotask(resolve))
    })

    expect(tablist.isConnected).toBe(false)
    expect(document.activeElement).not.toBe(tablist)
    expect(document.activeElement).toBe(document.body)
  })

  it("safely ignores deferred focus when the target tab is absent", async () => {
    const view = render(
      <Tabs value={0} onChange={vi.fn()} panelId="missing-target">
        <Tab label="Present" />
        {null}
      </Tabs>
    )
    const tablist = view.container.querySelector('[role="tablist"]')!

    await act(async () => {
      fireEvent.keyDown(tablist, { key: "ArrowRight" })
      await new Promise<void>((resolve) => queueMicrotask(resolve))
    })

    expect(screen.getByRole("tab", { name: "Present" })).toBeInTheDocument()
    view.unmount()
  })
})

describe("settings tab strip scrolling", () => {
  const strip = (scrollLeft: number) => ({ scrollLeft, clientWidth: 390 })

  it.each([
    ["already visible", strip(0), { offsetLeft: 120, offsetWidth: 80 }, 20, null],
    // A tab cut off at the end is aligned to its own start (its snap point).
    ["cut off at the end", strip(0), { offsetLeft: 330, offsetWidth: 120 }, 20, 310],
    ["cut off at the start", strip(200), { offsetLeft: 150, offsetWidth: 80 }, 20, 130],
    ["the first tab, kept at the gutter", strip(60), { offsetLeft: 20, offsetWidth: 80 }, 20, 0],
    ["exactly at the gutter", strip(0), { offsetLeft: 20, offsetWidth: 350 }, 20, null],
  ] as const)("scrolls a tab %s", (_case, metrics, tab, inset, expected) => {
    expect(tabStripScrollLeft(metrics, tab, inset)).toBe(expected)
  })

  it("is a snapping scroller and keeps the selected tab in view on load and on change", () => {
    const scrollPositions = new WeakMap<Element, number>()
    const tabIndex = (element: Element) => Number(/-tab-(\d+)$/u.exec(element.id)?.[1] ?? 0)
    const spies = [
      vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (
        this: HTMLElement
      ) {
        return this.getAttribute("role") === "tab" ? tabIndex(this) * 100 : 0
      }),
      vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (
        this: HTMLElement
      ) {
        return this.getAttribute("role") === "tab" ? 100 : 0
      }),
      vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (
        this: Element
      ) {
        return this.getAttribute("role") === "tablist" ? 350 : 0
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
      const tabs = (value: number) => (
        <Tabs value={value} onChange={vi.fn()} panelId="strip">
          {["Account", "General", "Security", "Notifications", "Sessions", "Integrations"].map(
            (label) => (
              <Tab key={label} label={label} />
            )
          )}
        </Tabs>
      )
      // A `?tab=notifications` deep link opens with its tab scrolled into view.
      const view = render(tabs(3))
      const tablist = screen.getByRole("tablist")
      expect(tablist).toHaveClass("overflow-x-auto", "snap-x", "snap-proximity")
      for (const tab of screen.getAllByRole("tab")) expect(tab).toHaveClass("snap-start")
      expect(scrollPositions.get(tablist)).toBe(300)

      view.rerender(tabs(0))
      expect(scrollPositions.get(tablist)).toBe(0)

      // A visible tab leaves the strip where it is.
      scrollPositions.set(tablist, 30)
      view.rerender(tabs(1))
      expect(scrollPositions.get(tablist)).toBe(30)
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })
})
