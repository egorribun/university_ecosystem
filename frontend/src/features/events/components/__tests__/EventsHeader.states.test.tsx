import { cleanup, render, screen, within } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import enEvents from "@/i18n/locales/en/events.json"
import { useSlidingIndicator } from "@/hooks/ui/useSlidingIndicator"
import { mockReducedMotionMatchMedia } from "@/tests/helpers/matchMedia"
import type { EventCategory } from "@/features/events/categories"
import { EventsHeader } from "../EventsHeader"

vi.mock("@/hooks/ui/useSlidingIndicator", () => ({
  useSlidingIndicator: vi.fn(() => null),
}))

function makeProps(
  overrides: Partial<{ activeCategory: EventCategory | "all"; dateRange: "" | "today" }> = {}
) {
  return {
    onAddClick: vi.fn(),
    isAdmin: false,
    eventsCount: 3,
    eventsTotal: 3,
    searchQuery: "",
    onSearchChange: vi.fn(),
    activeCategory: "all" as const,
    onCategoryChange: vi.fn(),
    sortMode: "newest" as const,
    onSortChange: vi.fn(),
    tab: "active" as const,
    onTabChange: vi.fn(),
    dateRange: "" as const,
    onDateRangeChange: vi.fn(),
    locationFilter: "",
    onLocationChange: vi.fn(),
    ...overrides,
  }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.mocked(useSlidingIndicator).mockReturnValue(null)
})

describe("EventsHeader selection states", () => {
  it("marks exactly the selected category chip as current and active", () => {
    const { rerender } = render(<EventsHeader {...makeProps({ activeCategory: "all" })} />)
    const toolbar = screen.getByRole("toolbar", { name: enEvents.aria.categoryFilter })
    const allChip = within(toolbar).getByRole("button", { name: enEvents.categories.all })
    const lectureChip = within(toolbar).getByRole("button", { name: enEvents.categories.lecture })
    const seminarChip = within(toolbar).getByRole("button", { name: enEvents.categories.seminar })

    expect(allChip).toHaveAttribute("aria-current", "page")
    expect(allChip).toHaveAttribute("data-active", "true")
    for (const chip of [lectureChip, seminarChip]) {
      expect(chip).not.toHaveAttribute("aria-current")
      expect(chip).not.toHaveAttribute("data-active")
    }

    rerender(<EventsHeader {...makeProps({ activeCategory: "lecture" })} />)

    expect(lectureChip).toHaveAttribute("aria-current", "page")
    expect(lectureChip).toHaveAttribute("data-active", "true")
    for (const chip of [allChip, seminarChip]) {
      expect(chip).not.toHaveAttribute("aria-current")
      expect(chip).not.toHaveAttribute("data-active")
    }
  })

  it("adds the active-filter dot to the filter button only while a filter is applied", () => {
    const { rerender } = render(<EventsHeader {...makeProps()} />)
    const filterButton = screen.getByRole("button", { name: enEvents.aria.openFilters })
    expect(filterButton.querySelector("span")).toBeNull()

    rerender(<EventsHeader {...makeProps({ dateRange: "today" })} />)
    const dot = filterButton.querySelector("span")
    expect(dot).not.toBeNull()
    expect(dot).toHaveAttribute("aria-hidden", "true")

    rerender(<EventsHeader {...makeProps()} />)
    expect(filterButton.querySelector("span")).toBeNull()
  })
})

describe("EventsHeader sliding tab indicator motion", () => {
  const indicatorRect = { left: 4, top: 2, width: 80, height: 32 }

  function renderIndicator() {
    vi.mocked(useSlidingIndicator).mockReturnValue(indicatorRect)
    const { container } = render(<EventsHeader {...makeProps()} />)
    const indicator = container.querySelector<HTMLElement>('[aria-hidden="true"].z-negative')
    expect(indicator).not.toBeNull()
    return indicator!
  }

  it("slides the indicator while the user has not asked for reduced motion", () => {
    const { transition } = renderIndicator().style
    expect(transition).not.toBe("")
    expect(transition).not.toBe("none")
  })

  it("moves the indicator without a transition when the user prefers reduced motion", () => {
    mockReducedMotionMatchMedia()
    expect(renderIndicator().style.transition).toBe("none")
  })
})
