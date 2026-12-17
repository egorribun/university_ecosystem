import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { ScheduleSkeleton } from "@/components/schedule/ScheduleSkeleton"

const PLACEHOLDER_SELECTOR = '[aria-busy="true"][aria-hidden="true"]'

describe("ScheduleSkeleton", () => {
  it("renders a busy root with desktop header and 6x7 schedule grid placeholders", () => {
    const { container } = render(<ScheduleSkeleton />)

    const root = container.firstElementChild
    expect(root).toHaveAttribute("aria-busy", "true")

    const sections = Array.from(root?.firstElementChild?.children ?? [])
    expect(sections).toHaveLength(6)

    const desktopCard = sections[4]?.firstElementChild
    const desktopChildren = Array.from(desktopCard?.children ?? [])
    expect(desktopChildren).toHaveLength(2)

    const [headerRow, dataRowsContainer] = desktopChildren
    expect(headerRow?.querySelectorAll(PLACEHOLDER_SELECTOR)).toHaveLength(7)

    const dataRows = Array.from(dataRowsContainer?.children ?? [])
    expect(dataRows).toHaveLength(6)
    for (const row of dataRows) {
      expect(row.querySelectorAll(PLACEHOLDER_SELECTOR)).toHaveLength(7)
    }
    expect(dataRowsContainer?.querySelectorAll(PLACEHOLDER_SELECTOR)).toHaveLength(42)
  })

  it("renders 6 mobile day chip placeholders and 3 mobile day column cards", () => {
    const { container } = render(<ScheduleSkeleton />)

    const sections = Array.from(container.firstElementChild?.firstElementChild?.children ?? [])
    const mobileChildren = Array.from(sections[5]?.children ?? [])
    expect(mobileChildren).toHaveLength(4)

    const [dayChipsRow, ...dayCards] = mobileChildren
    expect(dayChipsRow?.querySelectorAll(PLACEHOLDER_SELECTOR)).toHaveLength(6)
    expect(dayCards).toHaveLength(3)
    for (const card of dayCards) {
      expect(card.querySelectorAll(PLACEHOLDER_SELECTOR)).toHaveLength(3)
    }
  })
})
