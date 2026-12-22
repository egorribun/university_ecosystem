import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { MapCategoryFilter } from "@/components/map/MapCategoryFilter"

describe("MapCategoryFilter keyboard navigation", () => {
  it("prevents default on ArrowRight, moves focus to Study, and leaves Tab unprevented", () => {
    const onChange = vi.fn()
    render(<MapCategoryFilter active="all" onChange={onChange} />)

    const allRadio = screen.getByRole("radio", { name: "All" })
    const studyRadio = screen.getByRole("radio", { name: "Study" })
    allRadio.focus()

    const arrowRight = new KeyboardEvent("keydown", {
      key: "ArrowRight",
      bubbles: true,
      cancelable: true,
    })
    fireEvent(allRadio, arrowRight)

    expect(arrowRight.defaultPrevented).toBe(true)
    expect(onChange).toHaveBeenCalledExactlyOnceWith("study")
    expect(studyRadio).toHaveFocus()

    const tabKey = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    })
    fireEvent(studyRadio, tabKey)

    expect(tabKey.defaultPrevented).toBe(false)
    expect(onChange).toHaveBeenCalledTimes(1)
  })
})
