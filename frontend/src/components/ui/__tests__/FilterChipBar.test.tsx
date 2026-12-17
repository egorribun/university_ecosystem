import { createEvent, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { FilterChip } from "@/components/ui/FilterChip"
import { FilterChipBar } from "@/components/ui/FilterChipBar"

const makeRect = (left: number, width: number): DOMRect => ({
  x: left,
  y: 0,
  left,
  top: 0,
  width,
  height: 44,
  right: left + width,
  bottom: 44,
  toJSON: () => ({
    x: left,
    y: 0,
    left,
    top: 0,
    width,
    height: 44,
    right: left + width,
    bottom: 44,
  }),
})

const ChipBarHarness = ({ initial = "all" }: { initial?: string }) => {
  const [active, setActive] = useState(initial)
  return (
    <FilterChipBar label="Categories" activeKey={active}>
      {["all", "sport", "science", "music"].map((key) => (
        <FilterChip key={key} active={active === key} onClick={() => setActive(key)}>
          {key}
        </FilterChip>
      ))}
    </FilterChipBar>
  )
}

describe("FilterChipBar", () => {
  const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo")

  afterEach(() => {
    if (originalScrollTo) {
      Object.defineProperty(HTMLElement.prototype, "scrollTo", originalScrollTo)
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollTo")
    }
    vi.restoreAllMocks()
  })

  it("prevents default scrolling when moving chip focus with ArrowRight and ArrowLeft", () => {
    render(<ChipBarHarness />)
    const toolbar = screen.getByRole("toolbar", { name: "Categories" })
    const allChip = screen.getByRole("button", { name: "all" })
    const sportChip = screen.getByRole("button", { name: "sport" })

    allChip.focus()
    const rightEvent = createEvent.keyDown(toolbar, { key: "ArrowRight" })
    fireEvent(toolbar, rightEvent)
    expect(rightEvent.defaultPrevented).toBe(true)
    expect(sportChip).toHaveFocus()

    const leftEvent = createEvent.keyDown(toolbar, { key: "ArrowLeft" })
    fireEvent(toolbar, leftEvent)
    expect(leftEvent.defaultPrevented).toBe(true)
    expect(allChip).toHaveFocus()
  })

  it("does not scroll when scrollWidth equals clientWidth even if scrollLeft is non-zero", async () => {
    const scrollTo = vi.fn()
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: scrollTo,
    })

    render(<ChipBarHarness />)
    const toolbar = screen.getByRole("toolbar", { name: "Categories" })
    Object.defineProperties(toolbar, {
      scrollWidth: { configurable: true, value: 300 },
      clientWidth: { configurable: true, value: 300 },
      scrollLeft: { configurable: true, writable: true, value: 50 },
    })
    toolbar.getBoundingClientRect = () => makeRect(0, 300)

    const sportChip = screen.getByRole("button", { name: "sport" })
    sportChip.getBoundingClientRect = () => makeRect(0, 80)

    await userEvent.click(sportChip)
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it("clamps horizontal centering at scrollWidth minus clientWidth", async () => {
    const scrollTo = vi.fn()
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: scrollTo,
    })

    render(<ChipBarHarness />)
    const toolbar = screen.getByRole("toolbar", { name: "Categories" })
    Object.defineProperties(toolbar, {
      scrollWidth: { configurable: true, value: 600 },
      clientWidth: { configurable: true, value: 300 },
      scrollLeft: { configurable: true, writable: true, value: 200 },
    })
    toolbar.getBoundingClientRect = () => makeRect(0, 300)

    const musicChip = screen.getByRole("button", { name: "music" })
    musicChip.getBoundingClientRect = () => makeRect(350, 80)

    await userEvent.click(musicChip)
    expect(scrollTo).toHaveBeenCalledWith({ left: 300, top: 0, behavior: "instant" })
  })

  it("scrolls when the centering delta is exactly 1px and skips sub-pixel deltas", async () => {
    const scrollTo = vi.fn()
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: scrollTo,
    })

    render(<ChipBarHarness />)
    const toolbar = screen.getByRole("toolbar", { name: "Categories" })
    Object.defineProperties(toolbar, {
      scrollWidth: { configurable: true, value: 600 },
      clientWidth: { configurable: true, value: 300 },
      scrollLeft: { configurable: true, writable: true, value: 20 },
    })
    toolbar.getBoundingClientRect = () => makeRect(0, 300)

    const sportChip = screen.getByRole("button", { name: "sport" })
    sportChip.getBoundingClientRect = () => makeRect(111, 80)

    await userEvent.click(sportChip)
    expect(scrollTo).toHaveBeenCalledWith({ left: 21, top: 0, behavior: "instant" })

    scrollTo.mockClear()
    const scienceChip = screen.getByRole("button", { name: "science" })
    scienceChip.getBoundingClientRect = () => makeRect(110.5, 80)

    await userEvent.click(scienceChip)
    expect(scrollTo).not.toHaveBeenCalled()
  })
})
