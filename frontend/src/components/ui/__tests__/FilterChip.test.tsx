import { createEvent, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { FilterChip } from "@/components/ui/FilterChip"
import { FilterChipBar } from "@/components/ui/FilterChipBar"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

describe("FilterChip", () => {
  it("renders an idle 44px pill with a 1px subtle border", () => {
    const onClick = vi.fn()
    render(<FilterChip onClick={onClick}>Sport</FilterChip>)

    const chip = screen.getByRole("button", { name: "Sport" })
    expect(chip).toHaveAttribute("type", "button")
    expect(chip).not.toHaveAttribute("data-active")
    expect(chip).toHaveClass(
      "min-h-[44px]",
      "min-w-[44px]",
      "shrink-0",
      "rounded-full",
      "border",
      "text-sm",
      "font-medium",
      "border-border-subtle",
      "bg-surface-mix",
      "text-text-secondary"
    )
    expectBaseUtility(chip, "min-height", "44px")
    expectBaseUtility(chip, "flex-shrink", "0")
    fireEvent.click(chip)
    expect(onClick).toHaveBeenCalledOnce()
  })

  it("fills the selected chip with the brand colour and keeps its border width", () => {
    render(
      <FilterChip active aria-current="page" icon={<svg data-testid="chip-icon" />}>
        All
      </FilterChip>
    )

    const chip = screen.getByRole("button", { name: "All" })
    expect(chip).toHaveAttribute("data-active", "true")
    expect(chip).toHaveAttribute("aria-current", "page")
    // A transparent border keeps the selected chip the same size as idle ones.
    expect(chip).toHaveClass("border", "border-transparent", "bg-brand-solid", "text-on-brand")
    expect(chip).not.toHaveClass("bg-surface-mix", "border-border-subtle")
    expectBaseUtility(chip, "color", "var(--color-on-brand)")
    expect(chip.firstElementChild).toBe(screen.getByTestId("chip-icon"))
  })
})

describe("FilterChipBar", () => {
  const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo")

  afterEach(() => {
    if (originalScrollTo) Object.defineProperty(HTMLElement.prototype, "scrollTo", originalScrollTo)
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollTo")
  })

  const Row = ({ initial = "all" }: { initial?: string }) => {
    const [active, setActive] = useState(initial)
    return (
      <FilterChipBar
        label="Categories"
        activeKey={active}
        className="feed-row"
        trailing={<FilterChip aria-label="Sort: newest">Newest</FilterChip>}
      >
        {["all", "sport", "science"].map((key) => (
          <FilterChip key={key} active={active === key} onClick={() => setActive(key)}>
            {key}
          </FilterChip>
        ))}
      </FilterChipBar>
    )
  }

  it("lays out a sideways-scrolling chip toolbar with the trailing control outside it", () => {
    const { container } = render(<Row />)

    const row = container.firstElementChild as HTMLElement
    const toolbar = screen.getByRole("toolbar", { name: "Categories" })
    const sort = screen.getByRole("button", { name: "Sort: newest" })
    expect(row).toHaveClass("feed-row", "flex", "items-start")
    expect(row).toContainElement(sort)
    expect(toolbar).not.toContainElement(sort)
    expect(toolbar).toHaveClass(
      "min-w-0",
      "flex-1",
      "max-sm:flex-nowrap",
      "max-sm:overflow-x-auto",
      "max-sm:scrollbar-none",
      "sm:flex-wrap"
    )
    // Inner padding keeps focus rings unclipped by the scroller; the matching
    // negative margin keeps the chips aligned with the page gutter.
    expect(toolbar).toHaveClass("-m-1", "p-1")
    expect(toolbar).not.toHaveClass("max-sm:-mx-4", "max-sm:px-4")
  })

  it("moves focus between chips with the arrow keys and wraps at both ends", async () => {
    render(<Row />)
    const toolbar = screen.getByRole("toolbar")
    const [all, sport, science] = screen
      .getAllByRole("button")
      .filter((button) => toolbar.contains(button))

    all!.focus()
    fireEvent.keyDown(toolbar, { key: "ArrowRight" })
    expect(sport).toHaveFocus()
    fireEvent.keyDown(toolbar, { key: "ArrowLeft" })
    fireEvent.keyDown(toolbar, { key: "ArrowLeft" })
    expect(science).toHaveFocus()
    fireEvent.keyDown(toolbar, { key: "ArrowRight" })
    expect(all).toHaveFocus()

    const enter = createEvent.keyDown(toolbar, { key: "Enter" })
    fireEvent(toolbar, enter)
    expect(enter.defaultPrevented).toBe(false)
    expect(all).toHaveFocus()

    const outside = document.createElement("button")
    document.body.appendChild(outside)
    outside.focus()
    const arrow = createEvent.keyDown(toolbar, { key: "ArrowRight" })
    fireEvent(toolbar, arrow)
    expect(arrow.defaultPrevented).toBe(false)
    expect(outside).toHaveFocus()
    outside.remove()
  })

  it("focuses a pressed chip without scrolling the page and ignores other presses", () => {
    render(<Row />)
    const toolbar = screen.getByRole("toolbar")
    const sport = screen.getByRole("button", { name: "sport" })
    const focus = vi.spyOn(sport, "focus")

    const secondary = createEvent.mouseDown(sport, { button: 2 })
    fireEvent(sport, secondary)
    expect(secondary.defaultPrevented).toBe(false)
    expect(focus).not.toHaveBeenCalled()

    const onGap = createEvent.mouseDown(toolbar, { button: 0 })
    fireEvent(toolbar, onGap)
    expect(onGap.defaultPrevented).toBe(false)

    const primary = createEvent.mouseDown(sport, { button: 0 })
    fireEvent(sport, primary)
    expect(primary.defaultPrevented).toBe(true)
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(sport).toHaveFocus()
  })

  it("centres a newly selected chip inside an overflowing row", async () => {
    const scrollTo = vi.fn()
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: scrollTo,
    })
    const rect = (left: number, width: number) =>
      ({ left, width, top: 0, height: 44, right: left + width, bottom: 44 }) as DOMRect

    render(<Row />)
    // jsdom has no layout: a row that fits never scrolls.
    expect(scrollTo).not.toHaveBeenCalled()

    const toolbar = screen.getByRole("toolbar")
    Object.defineProperties(toolbar, {
      scrollWidth: { configurable: true, value: 600 },
      clientWidth: { configurable: true, value: 300 },
      scrollLeft: { configurable: true, writable: true, value: 20 },
    })
    toolbar.getBoundingClientRect = () => rect(0, 300)
    const science = screen.getByRole("button", { name: "science" })
    science.getBoundingClientRect = () => rect(240, 80)
    await userEvent.click(science)
    expect(scrollTo).toHaveBeenCalledWith({ left: 150, top: 0, behavior: "instant" })

    // A chip already at the centre needs no scroll.
    scrollTo.mockClear()
    const sport = screen.getByRole("button", { name: "sport" })
    sport.getBoundingClientRect = () => rect(110, 80)
    await userEvent.click(sport)
    expect(sport).toHaveAttribute("data-active", "true")
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it("leaves the row alone when no chip is selected", () => {
    const scrollTo = vi.fn()
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: scrollTo,
    })
    render(<Row initial="none" />)
    expect(screen.getByRole("toolbar").querySelector("[data-active]")).toBeNull()
    expect(scrollTo).not.toHaveBeenCalled()
  })
})
